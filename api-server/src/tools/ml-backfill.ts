/**
 * 코인 봉 이력 백필 — 학습 표본을 늘리기 위해 공개 시세 API에서 과거 봉을 페이지로 받아 저장한다.
 *
 * 배경: /api/crypto/spot/candles 는 업비트 제한(1회 200봉) 때문에 4H·1H 학습에 필요한
 * 이력을 못 준다(실측: KRW-BTC 1H/1D → HTTP_502, BITGET 1D → INSUFFICIENT_CANDLES(90)).
 * 여기서는 'to'(업비트) / 'endTime'(비트겟)로 과거로 거슬러 가며 모아 **파일 캐시**를 만든다.
 *
 * 규칙:
 *  - 확정 봉만 저장한다(마지막 진행 중 봉은 버린다 — 미확정 값을 학습에 넣지 않는다).
 *  - 중복 제거 + 시간 오름차순. 실패한 페이지는 조용히 넘기지 않고 로그에 남긴다.
 *  - 캐시 파일은 학습 입력일 뿐이며, 어떤 주문 경로와도 연결되지 않는다.
 */
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Candle } from '../research/ml-split';

const UPBIT = 'https://api.upbit.com';
const BITGET = 'https://api.bitget.com';

function readArg(name: string, fallback: string): string {
  const prefix = `--${name}=`;
  const inline = process.argv.find((arg) => arg.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1];
  return fallback;
}

interface RawCandle { ts: string; open: number; high: number; low: number; close: number; volume: number }

function normalize(rows: RawCandle[]): Candle[] {
  const seen = new Map<string, Candle>();
  for (const row of rows) {
    if (![row.open, row.high, row.low, row.close].every((value) => Number.isFinite(value) && value > 0)) continue;
    const ts = new Date(row.ts).toISOString();
    seen.set(ts, { ts, open: row.open, high: row.high, low: row.low, close: row.close, volume: Number.isFinite(row.volume) ? row.volume : 0 });
  }
  return [...seen.values()].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 업비트는 짧은 시간에 몰아 호출하면 429 를 준다. 재시도 + 간격으로 예의를 지킨다. */
async function fetchJson<T>(url: string, attempt = 0): Promise<T> {
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000), headers: { Accept: 'application/json' } });
  if (response.status === 429 && attempt < 4) {
    await sleep(800 * (attempt + 1));
    return await fetchJson<T>(url, attempt + 1);
  }
  if (!response.ok) throw new Error(`HTTP_${response.status}`);
  const body = await response.json() as T;
  await sleep(120); // 페이지 사이 간격
  return body;
}

/** 업비트: 1회 200봉, 'to' 로 과거 페이지를 이어붙인다. */
async function backfillUpbit(symbol: string, timeframe: string, target: number): Promise<{ candles: Candle[]; pages: number; error: string | null }> {
  const tfPath = timeframe === '1D' ? 'days' : timeframe === '1W' ? 'weeks' : timeframe === '1M' ? 'months' : null;
  const unitMap: Record<string, number> = { '1m': 1, '5m': 5, '15m': 15, '1H': 60, '4H': 240 };
  const unit = unitMap[timeframe];
  if (!tfPath && !unit) throw new Error(`UNSUPPORTED_TIMEFRAME(${timeframe})`);
  const market = symbol.startsWith('KRW-') ? symbol : `KRW-${symbol}`;
  const rows: RawCandle[] = [];
  let cursor: string | null = null;
  let pages = 0;
  let error: string | null = null;
  while (rows.length < target && pages < 40) {
    const base = tfPath
      ? `${UPBIT}/v1/candles/${tfPath}?market=${encodeURIComponent(market)}&count=200`
      : `${UPBIT}/v1/candles/minutes/${unit}?market=${encodeURIComponent(market)}&count=200`;
    const url = cursor ? `${base}&to=${encodeURIComponent(cursor)}` : base;
    let payload: Array<Record<string, unknown>>;
    try {
      payload = await fetchJson<Array<Record<string, unknown>>>(url);
    } catch (fetchError) {
      error = fetchError instanceof Error ? fetchError.message : 'UNKNOWN';
      break;
    }
    if (!Array.isArray(payload) || payload.length === 0) break;
    pages += 1;
    let oldest: number | null = null;
    for (const item of payload) {
      const stamp = String(item.candle_date_time_utc ?? '').endsWith('Z')
        ? String(item.candle_date_time_utc)
        : `${String(item.candle_date_time_utc ?? '')}Z`;
      const ms = Date.parse(stamp);
      if (!Number.isFinite(ms)) continue;
      if (oldest == null || ms < oldest) oldest = ms;
      rows.push({
        ts: new Date(ms).toISOString(),
        open: Number(item.opening_price),
        high: Number(item.high_price),
        low: Number(item.low_price),
        close: Number(item.trade_price),
        volume: Number(item.candle_acc_trade_volume),
      });
    }
    if (oldest == null) break;
    // 다음 페이지는 '가장 오래된 봉보다 1분 이전'부터.
    cursor = new Date(oldest - 60_000).toISOString();
    if (payload.length < 200) break; // 더 과거가 없음
  }
  const candles = normalize(rows);
  // 진행 중인 마지막 봉은 확정 전이므로 버린다.
  return { candles: candles.slice(0, Math.max(0, candles.length - 1)), pages, error };
}

/** 비트겟: 1회 최대 1000봉. 부족하면 history-candles + endTime 으로 더 받는다. */
async function backfillBitget(symbol: string, timeframe: string, target: number): Promise<{ candles: Candle[]; pages: number; error: string | null }> {
  const rows: RawCandle[] = [];
  let pages = 0;
  let error: string | null = null;
  let endTime: number | null = null;
  while (rows.length < target && pages < 40) {
    const url = endTime == null
      ? `${BITGET}/api/v2/mix/market/candles?symbol=${encodeURIComponent(symbol)}&productType=USDT-FUTURES&granularity=${encodeURIComponent(timeframe)}&limit=1000`
      : `${BITGET}/api/v2/mix/market/history-candles?symbol=${encodeURIComponent(symbol)}&productType=USDT-FUTURES&granularity=${encodeURIComponent(timeframe)}&limit=200&endTime=${endTime}`;
    let payload: { code?: string; data?: Array<Array<string>> };
    try {
      payload = await fetchJson<{ code?: string; data?: Array<Array<string>> }>(url);
    } catch (fetchError) {
      error = fetchError instanceof Error ? fetchError.message : 'UNKNOWN';
      break;
    }
    if (String(payload?.code ?? '') !== '00000' || !Array.isArray(payload.data) || payload.data.length === 0) {
      error = `BITGET_${String(payload?.code ?? 'EMPTY')}`;
      break;
    }
    pages += 1;
    let oldest: number | null = null;
    for (const item of payload.data) {
      const ms = Number(item[0]);
      if (!Number.isFinite(ms)) continue;
      if (oldest == null || ms < oldest) oldest = ms;
      rows.push({ ts: new Date(ms).toISOString(), open: Number(item[1]), high: Number(item[2]), low: Number(item[3]), close: Number(item[4]), volume: Number(item[5]) });
    }
    if (payload.data.length < 200 || oldest == null) break;
    endTime = oldest - 1;
  }
  const candles = normalize(rows);
  return { candles: candles.slice(0, Math.max(0, candles.length - 1)), pages, error };
}

async function main(): Promise<void> {
  const targets = readArg('targets', 'UPBIT:KRW-BTC:1H,UPBIT:KRW-ETH:1H,UPBIT:KRW-SOL:1H,BITGET:BTCUSDT:1H,BITGET:ETHUSDT:1H,BITGET:SOLUSDT:1H')
    .split(',').map((value) => value.trim()).filter(Boolean);
  const target = Math.max(200, Math.min(6000, Number(readArg('bars', '2000')) || 2000));
  const outDir = readArg('out-dir', 'data/ml/candles');
  await mkdir(outDir, { recursive: true });

  const summary: Array<Record<string, unknown>> = [];
  for (const label of targets) {
    const [market, symbol, timeframe] = label.split(':');
    const startedAt = Date.now();
    try {
      const result = market === 'UPBIT'
        ? await backfillUpbit(symbol, timeframe, target)
        : market === 'BITGET'
          ? await backfillBitget(symbol, timeframe, target)
          : { candles: [], pages: 0, error: `UNSUPPORTED_MARKET(${market})` };
      const file = path.join(outDir, `${market}-${symbol}-${timeframe}.json`);
      await writeFile(file, JSON.stringify({ market, symbol, timeframe, fetchedAt: new Date().toISOString(), count: result.candles.length, candles: result.candles }), 'utf8');
      summary.push({
        label,
        ok: result.candles.length >= 200,
        count: result.candles.length,
        pages: result.pages,
        from: result.candles[0]?.ts ?? null,
        to: result.candles.at(-1)?.ts ?? null,
        file,
        error: result.error,
        elapsedMs: Date.now() - startedAt,
      });
    } catch (error) {
      summary.push({ label, ok: false, error: error instanceof Error ? error.message : 'UNKNOWN' });
    }
  }
  console.log(JSON.stringify({ generatedAt: new Date().toISOString(), target, summary }, null, 2));
}

void main();

/** 저장된 캐시를 읽는다(ml-train --candles-file). 없으면 null. */
export async function readCandleCache(filePath: string): Promise<Candle[] | null> {
  try {
    const body = JSON.parse(await readFile(filePath, 'utf8')) as { candles?: Candle[] };
    if (!Array.isArray(body.candles) || body.candles.length === 0) return null;
    return body.candles;
  } catch {
    return null;
  }
}
