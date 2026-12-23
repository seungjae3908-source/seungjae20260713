#!/usr/bin/env node
/**
 * DART 공시 이벤트 수집기 — 백테스트용 과거 공시 이력을 한 번 적재한다.
 *
 * 왜 한 번에 모으는가:
 *  - opendart 공시 목록은 기간 조회(최대 3개월 단위)라 학습 시점마다 호출하면 과금·한도·지연이 커진다.
 *  - 여기서는 최근 N년을 종목별 JSONL 로 저장하고, 이후 학습·검증은 파일만 읽는다.
 *
 * 원칙:
 *  - 실패한 종목은 비워두지 않고 errors 에 남긴다(공시 없음과 조회 실패를 구분).
 *  - 저장 형식: {"date":"YYYY-MM-DD","report":"...","type":"CAPITAL_RAISE|EARNINGS|BUYBACK|OWNERSHIP|LEGAL|OTHER","rceptNo":"..."}
 *  - 어떤 경우에도 주문 경로를 건드리지 않는다.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const OUT_DIR = process.env.DART_EVENTS_DIR ?? '/opt/stock-app/data/events';
const YEARS = Number(process.env.DART_EVENTS_YEARS ?? 3);
const API_KEY = String(process.env.DART_API_KEY ?? '').trim();

const TICKERS = (process.env.DART_EVENT_TICKERS ?? '005930,000660,035420,005380,051910,207940,005490,012330,006400,068270,035720,105560')
  .split(',').map((value) => value.trim()).filter(Boolean);

const TYPE_RULES = [
  { type: 'CAPITAL_RAISE', pattern: /유상증자|전환사채|신주인수권|교환사채|제3자배정|증권신고서/ },
  { type: 'EARNINGS', pattern: /실적|영업\(잠정\)|잠정실적|분기보고서|반기보고서|사업보고서|감사보고서/ },
  { type: 'BUYBACK', pattern: /자사주|주식소각|자기주식/ },
  { type: 'OWNERSHIP', pattern: /최대주주|임원|주요주주|지분|대량보유|의결권/ },
  { type: 'LEGAL', pattern: /소송|횡령|배임|불성실|관리종목|상장폐지|감사의견/ },
];

function classify(report) {
  for (const rule of TYPE_RULES) if (rule.pattern.test(report)) return rule.type;
  return 'OTHER';
}

function ymd(date) {
  return date.toISOString().slice(0, 10).replace(/-/g, '');
}

async function loadCorpMap() {
  const cachePath = path.join(OUT_DIR, 'dart-corp-map.json');
  try {
    const cached = JSON.parse(await readFile(cachePath, 'utf8'));
    if (cached?.map && Object.keys(cached.map).length > 100) return cached.map;
  } catch {
    // 캐시 없음
  }
  const response = await fetch(`https://opendart.fss.or.kr/api/corpCode.xml?crtfc_key=${encodeURIComponent(API_KEY)}`);
  if (!response.ok) throw new Error(`CORP_CODE_HTTP_${response.status}`);
  const zipBytes = Buffer.from(await response.arrayBuffer());
  const directory = await mkdtemp(path.join(tmpdir(), 'dart-corp-'));
  const zipPath = path.join(directory, 'corpCode.zip');
  try {
    await writeFile(zipPath, zipBytes);
    const xml = execFileSync('python3', ['-c', [
      'import sys, zipfile',
      'z = zipfile.ZipFile(sys.argv[1])',
      "name = next(n for n in z.namelist() if n.lower().endswith('.xml'))",
      'sys.stdout.buffer.write(z.read(name))',
    ].join('; '), zipPath], { encoding: 'utf8', maxBuffer: 120 * 1024 * 1024 });
    const map = {};
    for (const block of xml.match(/<list>[\s\S]*?<\/list>/g) ?? []) {
      const stockCode = (block.match(/<stock_code>([^<]*)<\/stock_code>/) ?? [])[1]?.trim();
      const corpCode = (block.match(/<corp_code>([^<]*)<\/corp_code>/) ?? [])[1]?.trim();
      const name = (block.match(/<corp_name>([^<]*)<\/corp_name>/) ?? [])[1]?.trim();
      if (stockCode && corpCode) map[stockCode] = { corpCode, name };
    }
    await mkdir(OUT_DIR, { recursive: true });
    await writeFile(cachePath, JSON.stringify({ fetchedAt: new Date().toISOString(), map }), 'utf8');
    return map;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function fetchFilings(corpCode, from, to) {
  const items = [];
  let pageNo = 1;
  let totalPage = 1;
  do {
    const query = new URLSearchParams({
      crtc_key: API_KEY,
      corp_code: corpCode,
      bgn_de: from,
      end_de: to,
      last_reprt_at: 'N',
      page_no: String(pageNo),
      page_count: '100',
      sort: 'date',
      sort_mth: 'desc',
    });
    // 실제 파라미터명은 crtfc_key 다(오타 방지).
    const url = `https://opendart.fss.or.kr/api/list.json?${query.toString().replace('crtc_key', 'crtfc_key')}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    if (!response.ok) throw new Error(`LIST_HTTP_${response.status}`);
    const body = await response.json();
    if (body.status && body.status !== '000') {
      if (body.status === '013') return items; // 조회 결과 없음
      throw new Error(`DART_STATUS_${body.status}:${body.message ?? ''}`);
    }
    totalPage = Number(body.total_page ?? 1);
    for (const row of body.list ?? []) {
      items.push({
        date: `${String(row.rcept_dt).slice(0, 4)}-${String(row.rcept_dt).slice(4, 6)}-${String(row.rcept_dt).slice(6, 8)}`,
        report: String(row.report_nm ?? '').replace(/\s+/gu, ' ').trim(),
        type: classify(String(row.report_nm ?? '')),
        rceptNo: String(row.rcept_no ?? ''),
      });
    }
    pageNo += 1;
    await new Promise((resolve) => setTimeout(resolve, 150));
  } while (pageNo <= totalPage && pageNo <= 40);
  return items;
}

async function main() {
  if (!API_KEY) {
    // 전 종목 실패는 '정상 종료'가 아니다 — 조용히 0 으로 끝나면 파이프라인이 죽은 걸 아무도 모른다(실측 2026-12-14: SEC 30종목 전부 403 인데 exit 0).
  const okCount = summary.filter((row) => row.ok === true).length;
  if (okCount === 0 && summary.length > 0) {
    console.error('ALL_TICKERS_FAILED: 모든 종목 수집이 실패했습니다(종료코드 2).');
    process.exitCode = 2;
  }

  console.log(JSON.stringify({ ok: false, error: 'DART_API_KEY_MISSING' }, null, 2));
    process.exitCode = 1;
    return;
  }
  await mkdir(OUT_DIR, { recursive: true });
  const map = await loadCorpMap();
  const now = new Date();
  const from = ymd(new Date(now.getTime() - YEARS * 365 * 24 * 3600 * 1000));
  const to = ymd(now);

  const MAX_EVENTS = Number(process.env.DART_EVENTS_MAX ?? 3000);

  /**
   * 구간을 최신부터 3개월씩 거꾸로 훑는다.
   *
   * 왜: opendart list.json 은 한 번에 최대 100건×페이지라, 3년을 한 번에 조회하면
   *     오래된 공시부터 상한에 걸려 '최근 1년'이 통째로 빠졌다(실측 2026-12-14:
   *     삼성전자 1000건이 2024-01~2025-10 에서 끊김). 회피 규칙은 최근 공시가 핵심이라
   *     최신 구간부터 모으고, 상한에 도달하면 멈춘다.
   */
  function windows(fromYmd, toYmd, months) {
    const out = [];
    const toDate = new Date(`${toYmd.slice(0, 4)}-${toYmd.slice(4, 6)}-${toYmd.slice(6, 8)}T00:00:00Z`);
    let end = toDate;
    const floor = new Date(`${fromYmd.slice(0, 4)}-${fromYmd.slice(4, 6)}-${fromYmd.slice(6, 8)}T00:00:00Z`);
    while (end > floor) {
      const start = new Date(end);
      start.setUTCMonth(start.getUTCMonth() - months);
      const startClamped = start < floor ? floor : start;
      out.push([ymd(startClamped), ymd(end)]);
      end = new Date(startClamped.getTime() - 86_400_000);
    }
    return out;
  }

  const summary = [];
  for (const ticker of TICKERS) {
    const corp = map[ticker];
    if (!corp) {
      summary.push({ ticker, ok: false, error: 'CORP_CODE_NOT_FOUND' });
      continue;
    }
    try {
      const collected = [];
      for (const [windowFrom, windowTo] of windows(from, to, 3)) {
        const chunk = await fetchFilings(corp.corpCode, windowFrom, windowTo);
        collected.push(...chunk);
        if (collected.length >= MAX_EVENTS) break;
      }
      const seen = new Set();
      const items = collected
        .filter((item) => {
          if (seen.has(item.rceptNo)) return false;
          seen.add(item.rceptNo);
          return true;
        })
        .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
        .slice(0, MAX_EVENTS);
      const file = path.join(OUT_DIR, `dart-${ticker}.jsonl`);
      await writeFile(file, items.map((item) => JSON.stringify(item)).join('\n') + (items.length ? '\n' : ''), 'utf8');
      const byType = {};
      for (const item of items) byType[item.type] = (byType[item.type] ?? 0) + 1;
      summary.push({ ticker, name: corp.name, ok: true, events: items.length, byType, file });
    } catch (error) {
      summary.push({ ticker, ok: false, error: error instanceof Error ? error.message : 'UNKNOWN' });
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  console.log(JSON.stringify({
    generatedAt: new Date().toISOString(),
    years: YEARS,
    from,
    to,
    outDir: OUT_DIR,
    okCount: summary.filter((row) => row.ok === true).length,
    failedCount: summary.filter((row) => row.ok !== true).length,
    summary,
    note: '공시 이벤트 이력입니다. 학습·검증 입력이며 주문 신호가 아닙니다.',
  }, null, 2));
}

void main();
