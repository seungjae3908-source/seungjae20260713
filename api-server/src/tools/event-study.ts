/**
 * 이벤트 스터디 CLI — 공시 유형별로 "다음 봉 시가 진입 → N봉 뒤 종가" 순수익을 측정한다.
 *
 * 실행 예:
 *   node scripts/event-study.mjs --market US --symbols AAPL,MSFT,...,NVDA --events-dir /opt/stock-app/data/events
 *   node scripts/event-study.mjs --market KR --symbols 005930,000660 --events-dir /opt/stock-app/data/events
 *
 * 하지 않는 것: 주문. 브로커 API 호출 없음.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Candle } from '../research/ml-split';
import { runEventStudy, type EventRecordInput } from '../research/event-study';

function readArg(name: string, fallback: string): string {
  const prefix = `--${name}=`;
  const inline = process.argv.find((arg) => arg.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1];
  return process.env[`ML_${name.toUpperCase().replace(/-/gu, '_')}`] ?? fallback;
}

function internalEmailFor(loginName: string): string {
  const normalized = loginName.trim().normalize('NFKC').toLowerCase();
  const digest = createHash('sha256').update(`seungjae-stock-account:${normalized}`).digest('hex');
  return `${digest.slice(0, 40)}@accounts.seungjae-stock.com`;
}

async function resolveToken(): Promise<string | null> {
  const bearer = readArg('bearer', '');
  if (bearer) return bearer;
  const loginId = readArg('login-id', '');
  const loginPw = readArg('login-pw', '');
  const url = process.env.SUPABASE_URL ?? null;
  const anon = process.env.SUPABASE_ANON_KEY ?? null;
  if (!loginId || !loginPw || !url || !anon) return null;
  try {
    const response = await fetch(`${url}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: anon },
      body: JSON.stringify({ email: internalEmailFor(loginId), password: loginPw }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) return null;
    const body = await response.json() as { access_token?: string };
    return body.access_token ?? null;
  } catch {
    return null;
  }
}

function normalizeCandles(payload: unknown): Candle[] {
  const rows = (payload as { candles?: unknown[] } | null)?.candles;
  if (!Array.isArray(rows)) return [];
  const seen = new Map<string, Candle>();
  for (const raw of rows) {
    const row = raw as Record<string, unknown>;
    const stamp = row.time ?? row.ts ?? row.candleTime ?? row.openTime ?? row.timestamp;
    const ms = typeof stamp === 'number' ? (stamp < 1e12 ? stamp * 1000 : stamp) : typeof stamp === 'string' ? Date.parse(stamp) : Number.NaN;
    const open = Number(row.open); const high = Number(row.high);
    const low = Number(row.low); const close = Number(row.close);
    const volume = Number(row.volume ?? row.baseVolume ?? 0);
    if (!Number.isFinite(ms) || ![open, high, low, close].every((value) => Number.isFinite(value) && value > 0)) continue;
    const ts = new Date(ms).toISOString();
    seen.set(ts, { ts, open, high, low, close, volume: Number.isFinite(volume) ? volume : 0 });
  }
  return [...seen.values()].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
}

async function loadCost(costsPath: string, costKey: string, fallback: number): Promise<number> {
  try {
    const body = JSON.parse(await readFile(costsPath, 'utf8')) as { markets?: Record<string, { roundTripBps?: number }> };
    const bps = body.markets?.[costKey]?.roundTripBps;
    return typeof bps === 'number' ? bps : fallback;
  } catch {
    return fallback;
  }
}

async function main(): Promise<void> {
  const market = readArg('market', 'US').toUpperCase();
  const symbols = readArg('symbols', '').split(',').map((value) => value.trim()).filter(Boolean);
  const timeframe = readArg('timeframe', '1D');
  const eventsDir = readArg('events-dir', '/opt/stock-app/data/events');
  const apiBase = readArg('api-base', 'http://127.0.0.1:8080').replace(/\/$/u, '');
  const costsPath = readArg('costs', '../market-prediction-lab/docs/research-loop/costs.json');
  const costKey = readArg('cost-key', market === 'KR' ? 'kr-stock-1d' : 'us-stock-1d');
  const horizons = readArg('horizons', '1,3,5,20').split(',').map((value) => Number(value)).filter((value) => value > 0);
  const minSamples = Number(readArg('min-samples', '30'));
  const dedupe = readArg('dedupe', '0') === '1';
  // 금액 규모 분할 — dart-amounts-{symbol}.jsonl 이 있으면 자동으로 붙인다.
  const magnitude = readArg('magnitude', '0') === '1';
  const outPath = readArg('out', '');

  const costBps = await loadCost(costsPath, costKey, market === 'KR' ? 33 : 6);
  const token = await resolveToken();
  const series = [];
  const skipped: Array<{ symbol: string; reason: string }> = [];

  for (const symbol of symbols) {
    let candles: Candle[] = [];
    // 재시도 2회 — 공급자 일시 실패(429·5xx)로 종목이 조용히 빠지면 표본이 줄어 판정이 흔들린다.
    for (let attempt = 0; attempt < 3 && candles.length === 0; attempt += 1) {
      try {
        const response = await fetch(`${apiBase}/api/stocks/${encodeURIComponent(symbol)}/candles?tf=${encodeURIComponent(timeframe)}`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          signal: AbortSignal.timeout(30_000),
        });
        if (response.ok) candles = normalizeCandles(await response.json());
      } catch {
        candles = [];
      }
      if (candles.length < 250) await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)));
    }
    if (candles.length < 250) {
      skipped.push({ symbol, reason: `INSUFFICIENT_CANDLES(${candles.length})` });
      continue;
    }
    const prefix = market === 'KR' ? 'dart' : 'sec';
    let events: EventRecordInput[] = [];
    try {
      events = (await readFile(path.join(eventsDir, `${prefix}-${symbol}.jsonl`), 'utf8'))
        .split(/\r?\n/u).filter(Boolean)
        .map((line) => {
          try {
            const row = JSON.parse(line) as { date?: string; type?: string; report?: string; form?: string; rceptNo?: string };
            return {
              date: String(row.date ?? ''), type: String(row.type ?? 'OTHER'),
              report: String(row.report ?? row.form ?? ''),
              ...(row.rceptNo ? { rceptNo: row.rceptNo } : {}),
            } as EventRecordInput & { rceptNo?: string };
          } catch {
            return { date: '', type: 'OTHER', report: '' };
          }
        })
        .filter((row) => row.date);
    } catch {
      skipped.push({ symbol, reason: 'EVENT_FILE_MISSING' });
      continue;
    }
    if (magnitude) {
      // 공시 금액(원)은 원문에서 따로 뽑아 둔 파일에서 붙인다. 없으면 금액 없이 진행.
      try {
        const amounts = new Map<string, number>();
        const text = await readFile(path.join(eventsDir, `dart-amounts-${symbol}.jsonl`), 'utf8');
        for (const line of text.split(/\r?\n/u)) {
          if (!line.trim()) continue;
          try {
            const row = JSON.parse(line) as { rceptNo?: string; amountKrw?: number | null };
            if (row.rceptNo && typeof row.amountKrw === 'number' && row.amountKrw > 0) amounts.set(row.rceptNo, row.amountKrw);
          } catch {
            continue;
          }
        }
        if (amounts.size) {
          events = events.map((event) => {
            const rceptNo = (event as { rceptNo?: string }).rceptNo;
            const amountKrw = rceptNo ? amounts.get(rceptNo) ?? null : null;
            return amountKrw == null ? event : { ...event, amountKrw };
          });
        }
      } catch {
        // 금액 파일이 없으면 유형 단위 결과만 낸다.
      }
    }
    series.push({ symbol, candles, events });
  }

  const result = runEventStudy(series, {
    horizons, costRoundTripBps: costBps, minSamples, dedupe, magnitudeSplit: magnitude,
  });
  const payload = {
    generatedAt: new Date().toISOString(),
    market,
    timeframe,
    symbolsIncluded: series.length,
    skipped,
    costBps,
    costApproved: true,
    dedupe,
    ...result,
    note: '관측값입니다. 공시 유형별 사후 수익률이며 실주문 근거가 아닙니다.',
  };
  if (outPath) {
    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(outPath, JSON.stringify(payload, null, 2), 'utf8');
  }
  console.log(JSON.stringify(payload, null, 2));
}

void main();
