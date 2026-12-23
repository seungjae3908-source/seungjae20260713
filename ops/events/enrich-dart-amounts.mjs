#!/usr/bin/env node
/**
 * DART 공시 '규모' 수집기 — 유상증자·자사주 공시 원문에서 금액과 주식수를 뽑는다.
 *
 * 왜 필요한가:
 *  - 이벤트 스터디는 지금 '유형'만 안다. 같은 유상증자라도 4,000억과 40억은 시장 충격이 다르다.
 *  - 금액을 뽑아 두면 "큰 유상증자만 회피" 처럼 규칙을 좁힐 수 있고, 그게 실제로 더 나은지 측정할 수 있다.
 *
 * 원칙:
 *  - 원문(document.xml)은 ZIP+XML 이다. 표 구조가 공시마다 달라서 **정규식으로 후보를 찾고,
 *    못 찾으면 null 로 남긴다**(0 이나 추정값으로 채우지 않는다).
 *  - 실패한 건은 errors 에 남긴다. '금액 없음'과 '추출 실패'를 구분한다.
 *  - 어떤 경우에도 주문 경로를 건드리지 않는다.
 *
 * 실행 예:
 *   node ops/events/enrich-dart-amounts.mjs 005930,000660
 *   DART_ENRICH_TYPES=CAPITAL_RAISE,BUYBACK node ops/events/enrich-dart-amounts.mjs
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

const OUT_DIR = process.env.DART_EVENTS_DIR ?? '/opt/stock-app/data/events';
const API_KEY = String(process.env.DART_API_KEY ?? '').trim();
const TYPES = String(process.env.DART_ENRICH_TYPES ?? 'CAPITAL_RAISE,BUYBACK')
  .split(',').map((value) => value.trim()).filter(Boolean);
const REQUEST_DELAY_MS = Number(process.env.DART_ENRICH_DELAY_MS ?? 180);

function stripToText(raw) {
  let text = raw;
  // 스타일/스크립트/주석 제거 후 태그를 구분자로 바꾼다(표 셀 경계 보존).
  text = text.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/giu, ' ');
  text = text.replace(/<!--[\s\S]*?-->/gu, ' ');
  text = text.replace(/<[^>]+>/gu, '|');
  text = text.replace(/&nbsp;/gu, ' ').replace(/&amp;/gu, '&').replace(/&lt;/gu, '<').replace(/&gt;/gu, '>');
  return text.replace(/\|+/gu, '|').replace(/\s+/gu, ' ');
}

function toNumber(raw) {
  const digits = String(raw ?? '').replace(/[^\d]/gu, '');
  if (!digits) return null;
  const value = Number(digits);
  return Number.isFinite(value) && value > 0 ? value : null;
}

const AMOUNT_LABELS = [
  '발행예정금액', '실제발행금액', '모집총액', '모집 또는 매출총액',
  '취득예정금액', '처분예정금액', '소각예정금액',
  '사채의 권면총액', '권면총액', '발행가액총액',
];
const SHARE_LABELS = [
  '발행예정주식수', '실제발행주식수', '취득예정주식수', '처분예정주식수',
  '소각할 주식의 종류와 수', '취득할 주식의 종류와 수', '발행주식수',
];

/**
 * 라벨 뒤 숫자를 뽑는다.
 *  - 같은 라벨이 여러 번 나오면(정정공시의 '정정전/정정후') **마지막 값**을 쓴다.
 *  - 어떤 라벨로도 못 찾으면 null. 추정·보간하지 않는다.
 */
function pickFirst(text, labels) {
  for (const label of labels) {
    const pattern = new RegExp(`${label}[^\\d]{0,24}([\\d,]{4,})`, 'gu');
    let value = null;
    for (const match of text.matchAll(pattern)) {
      const parsed = toNumber(match[1]);
      if (parsed != null) value = parsed;
    }
    if (value != null) return value;
  }
  return null;
}

async function readDocumentText(rceptNo) {
  const url = `https://opendart.fss.or.kr/api/document.xml?crtc_key=${encodeURIComponent(API_KEY)}&rcept_no=${encodeURIComponent(rceptNo)}`;
  const response = await fetch(url.replace('crtc_key', 'crtfc_key'), { signal: AbortSignal.timeout(25_000) });
  if (!response.ok) throw new Error(`DOC_HTTP_${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.subarray(0, 2).toString('latin1') !== 'PK') throw new Error('DOC_NOT_ZIP');
  const directory = await mkdtemp(path.join(tmpdir(), 'dart-doc-'));
  const zipPath = path.join(directory, 'doc.zip');
  try {
    await writeFile(zipPath, bytes);
    const text = execFileSync('python3', ['-c', [
      'import sys, zipfile, re, html',
      'z = zipfile.ZipFile(sys.argv[1])',
      'out = []',
      'for name in z.namelist():',
      '    if not name.lower().endswith((".xml", ".html", ".htm")): continue',
      '    raw = z.read(name)',
      '    for enc in ("utf-8", "euc-kr", "cp949"):',
      '        try:',
      '            text = raw.decode(enc); break',
      '        except Exception: text = None',
      '    if text is None: continue',
      '    out.append(text)',
      'sys.stdout.write("\\n".join(out))',
    ].join('\n'), zipPath], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 30_000 });
    return stripToText(text);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function main() {
  if (!API_KEY) {
    console.log(JSON.stringify({ ok: false, error: 'DART_API_KEY_MISSING' }, null, 2));
    process.exitCode = 1;
    return;
  }
  const tickers = (process.argv[2] ?? process.env.DART_EVENT_TICKERS ?? '')
    .split(',').map((value) => value.trim()).filter(Boolean);
  if (!tickers.length) {
    console.log(JSON.stringify({ ok: false, error: 'TICKERS_REQUIRED' }, null, 2));
    process.exitCode = 1;
    return;
  }
  await mkdir(OUT_DIR, { recursive: true });
  const summary = [];

  for (const ticker of tickers) {
    let events = [];
    try {
      events = (await readFile(path.join(OUT_DIR, `dart-${ticker}.jsonl`), 'utf8'))
        .split(/\r?\n/u).filter(Boolean)
        .map((line) => { try { return JSON.parse(line); } catch { return null; } })
        .filter(Boolean);
    } catch {
      summary.push({ ticker, ok: false, error: 'EVENT_FILE_MISSING' });
      continue;
    }
    const targets = events.filter((event) => TYPES.includes(String(event.type)));
    const rows = [];
    const errors = [];
    for (const event of targets) {
      try {
        const text = await readDocumentText(String(event.rceptNo));
        const amountKrw = pickFirst(text, AMOUNT_LABELS);
        const shares = pickFirst(text, SHARE_LABELS);
        rows.push({
          rceptNo: event.rceptNo,
          date: event.date,
          type: event.type,
          report: event.report,
          amountKrw,
          shares,
        });
        if (amountKrw == null) errors.push({ rceptNo: event.rceptNo, reason: 'AMOUNT_NOT_FOUND' });
      } catch (error) {
        errors.push({ rceptNo: event.rceptNo, reason: error instanceof Error ? error.message : 'UNKNOWN' });
      }
      await new Promise((resolve) => setTimeout(resolve, REQUEST_DELAY_MS));
    }
    const file = path.join(OUT_DIR, `dart-amounts-${ticker}.jsonl`);
    await writeFile(file, rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : ''), 'utf8');
    const withAmount = rows.filter((row) => row.amountKrw != null).length;
    summary.push({
      ticker, ok: true, targets: targets.length, rows: rows.length, withAmount, errors: errors.slice(0, 20), file,
    });
  }

  console.log(JSON.stringify({
    generatedAt: new Date().toISOString(),
    types: TYPES,
    outDir: OUT_DIR,
    summary,
    note: '공시 금액·주식수 추출 결과입니다. 추출 실패는 null 로 두었고 추정값을 넣지 않았습니다.',
  }, null, 2));
}

void main();
