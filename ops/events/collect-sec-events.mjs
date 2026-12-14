#!/usr/bin/env node
/**
 * SEC EDGAR 공시 이벤트 수집기 — 미국 종목의 과거 공시 이력을 한 번 적재한다.
 *
 * 왜 SEC 인가:
 *  - 무료·무키이고 10년 이상 이력이 안정적으로 공개된다(data.sec.gov submissions).
 *  - DART 는 현재 키가 비어 있어 국내 공시를 못 가져온다(키 입력 시 collect-dart-events.mjs 사용).
 *
 * 예절(중요):
 *  - SEC 는 User-Agent 에 연락처를 요구한다. 없으면 403 이다.
 *  - 초당 10회 미만으로 호출한다(여기서는 150ms 간격).
 *
 * 저장: /opt/stock-app/data/events/sec-{TICKER}.jsonl
 *   {"date":"YYYY-MM-DD","form":"8-K","type":"MATERIAL","accession":"..."}
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const OUT_DIR = process.env.SEC_EVENTS_DIR ?? '/opt/stock-app/data/events';
// SEC EDGAR 는 User-Agent 에 연락처가 없거나 비어 있으면 403 을 준다.
//  /etc/stock-app.env 에 `SEC_USER_AGENT=" "` 처럼 공백만 들어 있는 경우가 실제로 있었고,
//  `??` 연산자는 빈 문자열을 걸러내지 못해 헤더가 ' ' 가 되면서 30종목 전부 403 이 났다(실측 2026-12-14).
const USER_AGENT = (process.env.SEC_USER_AGENT ?? '').trim() || 'seungjae-stock research (contact: lsj119.com)';
const TICKERS = (process.env.SEC_EVENT_TICKERS
  ?? 'AAPL,MSFT,NVDA,AMD,TSLA,META,AMZN,GOOGL,NFLX,AVGO,INTC,QCOM,MU,ORCL,CRM,ADBE,PYPL,SHOP,UBER,PLTR,COIN,JPM,BAC,XOM,CVX,WMT,COST,DIS,NKE,BA')
  .split(',').map((value) => value.trim().toUpperCase()).filter(Boolean);

function classify(form) {
  if (/^(10-K|10-Q|20-F|40-F|6-K)$/u.test(form)) return 'EARNINGS';
  if (/^(S-1|S-3|S-8|424B\d?|424A|F-1|F-3)$/u.test(form)) return 'CAPITAL_RAISE';
  if (/^(3|4|5|SC 13D|SC 13D\/A|SC 13G|SC 13G\/A|DEF 14A|PRE 14A)$/u.test(form)) return 'OWNERSHIP';
  if (form.startsWith('8-K')) return 'MATERIAL';
  return 'OTHER';
}

async function fetchJson(url) {
  const response = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    signal: AbortSignal.timeout(25_000),
  });
  if (!response.ok) throw new Error(`HTTP_${response.status}`);
  return await response.json();
}

async function loadCikMap() {
  const cachePath = path.join(OUT_DIR, 'sec-cik-map.json');
  try {
    const cached = JSON.parse(await readFile(cachePath, 'utf8'));
    if (cached?.map && Object.keys(cached.map).length > 1000) return cached.map;
  } catch {
    // 캐시 없음
  }
  const body = await fetchJson('https://www.sec.gov/files/company_tickers.json');
  const map = {};
  for (const row of Object.values(body)) {
    if (!row?.ticker || !row?.cik_str) continue;
    map[String(row.ticker).toUpperCase()] = { cik: String(row.cik_str), title: row.title };
  }
  await mkdir(OUT_DIR, { recursive: true });
  await writeFile(cachePath, JSON.stringify({ fetchedAt: new Date().toISOString(), map }), 'utf8');
  return map;
}

async function main() {
  await mkdir(OUT_DIR, { recursive: true });
  const map = await loadCikMap();
  const summary = [];

  for (const ticker of TICKERS) {
    const entry = map[ticker];
    if (!entry) {
      summary.push({ ticker, ok: false, error: 'CIK_NOT_FOUND' });
      continue;
    }
    const cik = entry.cik.padStart(10, '0');
    try {
      const body = await fetchJson(`https://data.sec.gov/submissions/CIK${cik}.json`);
      const recent = body?.filings?.recent ?? {};
      const forms = recent.form ?? [];
      const dates = recent.filingDate ?? [];
      const accessions = recent.accessionNumber ?? [];
      const items = [];
      for (let index = 0; index < forms.length; index += 1) {
        const form = String(forms[index]);
        const date = String(dates[index] ?? '');
        if (!date) continue;
        items.push({ date, form, type: classify(form), accession: String(accessions[index] ?? '') });
      }
      // 공시일 오름차순(학습 as-of 조인에 유리).
      items.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
      const file = path.join(OUT_DIR, `sec-${ticker}.jsonl`);
      await writeFile(file, items.map((item) => JSON.stringify(item)).join('\n') + (items.length ? '\n' : ''), 'utf8');
      const byType = {};
      for (const item of items) byType[item.type] = (byType[item.type] ?? 0) + 1;
      summary.push({ ticker, name: entry.title, ok: true, events: items.length, byType, file });
    } catch (error) {
      summary.push({ ticker, ok: false, error: error instanceof Error ? error.message : 'UNKNOWN' });
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  // 전 종목 실패는 '정상 종료'가 아니다 — 조용히 0 으로 끝나면 파이프라인이 죽은 걸 아무도 모른다(실측 2026-12-14: SEC 30종목 전부 403 인데 exit 0).
  const okCount = summary.filter((row) => row.ok === true).length;
  if (okCount === 0 && summary.length > 0) {
    console.error('ALL_TICKERS_FAILED: 모든 종목 수집이 실패했습니다(종료코드 2).');
    process.exitCode = 2;
  }

  console.log(JSON.stringify({
    generatedAt: new Date().toISOString(),
    outDir: OUT_DIR,
    okCount: summary.filter((row) => row.ok === true).length,
    failedCount: summary.filter((row) => row.ok !== true).length,
    summary,
    note: 'SEC 공시 이벤트 이력입니다. 학습·검증 입력이며 주문 신호가 아닙니다.',
  }, null, 2));
}

void main();
