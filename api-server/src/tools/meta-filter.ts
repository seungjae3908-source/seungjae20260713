/**
 * 메타 필터 CLI — 1차 OOS 확률 상위 신호만 모아 2차 모델이 '지금 걸 신호'를 골라낼 수 있는지 검증한다.
 *
 * 실행 예:
 *   node scripts/meta-filter.mjs --symbols US:AAPL,US:MSFT,US:NVDA --timeframe 1D --horizon 5
 *
 * 하지 않는 것: 주문. 브로커 API 호출 없음.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Candle } from '../research/ml-split';
import { trainModel } from '../research/ml-pipeline';
import { buildMetaSignals, evaluateMetaFilter, type MetaSignal } from '../research/meta-label';

type Market = 'KR' | 'US' | 'UPBIT' | 'BITGET';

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

function candleUrl(base: string, market: Market, symbol: string, timeframe: string): string {
  if (market === 'UPBIT') {
    const unitMap: Record<string, string> = { '1m': '1', '5m': '5', '15m': '15', '1H': '60', '4H': '240' };
    const unit = unitMap[timeframe];
    const marketCode = symbol.startsWith('KRW-') ? symbol : `KRW-${symbol}`;
    return unit
      ? `${base}/api/crypto/spot/candles?symbol=${encodeURIComponent(marketCode)}&unit=${unit}&count=200`
      : `${base}/api/crypto/spot/candles?symbol=${encodeURIComponent(marketCode)}&count=200`;
  }
  if (market === 'BITGET') {
    return `${base}/api/crypto/futures/candles?symbol=${encodeURIComponent(symbol)}&granularity=${encodeURIComponent(timeframe)}&limit=1000`;
  }
  return `${base}/api/stocks/${encodeURIComponent(symbol)}/candles?tf=${encodeURIComponent(timeframe)}`;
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

async function loadCandles(input: {
  api: Market; symbol: string; timeframe: string; apiBase: string; candlesDir: string; token: string | null;
}): Promise<Candle[]> {
  try {
    const body = JSON.parse(await readFile(path.join(input.candlesDir, `${input.api}-${input.symbol}-${input.timeframe}.json`), 'utf8')) as { candles?: Candle[] };
    if (Array.isArray(body.candles) && body.candles.length) return normalizeCandles({ candles: body.candles });
  } catch {
    // 캐시 없으면 API 로.
  }
  try {
    const response = await fetch(candleUrl(input.apiBase, input.api, input.symbol, input.timeframe), {
      headers: input.token ? { Authorization: `Bearer ${input.token}` } : {},
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) return [];
    return normalizeCandles(await response.json());
  } catch {
    return [];
  }
}

async function loadCostBps(costsPath: string, costKey: string, fallback: number): Promise<number> {
  try {
    const body = JSON.parse(await readFile(costsPath, 'utf8')) as { markets?: Record<string, { roundTripBps?: number }> };
    const bps = body.markets?.[costKey]?.roundTripBps;
    return typeof bps === 'number' ? bps : fallback;
  } catch {
    return fallback;
  }
}

function quantile(values: readonly number[], q: number): number {
  if (!values.length) return 0.9;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * (sorted.length - 1))))];
}

async function main(): Promise<void> {
  const symbols = readArg('symbols', 'US:AAPL,US:MSFT,US:NVDA,US:TSLA,US:META,US:GOOGL')
    .split(',').map((value) => value.trim()).filter(Boolean);
  const timeframe = readArg('timeframe', '1D');
  const horizon = Number(readArg('horizon', '5'));
  const thresholdQuantile = Number(readArg('threshold-quantile', '0.9'));
  const apiBase = readArg('api-base', 'http://127.0.0.1:8080').replace(/\/$/u, '');
  const candlesDir = readArg('candles-dir', 'data/ml/candles');
  const costsPath = readArg('costs', '../market-prediction-lab/docs/research-loop/costs.json');
  const costKey = readArg('cost-key', 'us-stock-1d');
  const outPath = readArg('out', '');
  const costBps = await loadCostBps(costsPath, costKey, 6);
  const eventsDir = readArg('events-dir', '/opt/stock-app/data/events');

  const token = await resolveToken();
  const allSignals: MetaSignal[] = [];
  const perSymbol: Array<Record<string, unknown>> = [];

  for (const entry of symbols) {
    const [marketRaw, symbolRaw] = entry.split(':');
    const market = marketRaw as Market;
    if (!['KR', 'US', 'UPBIT', 'BITGET'].includes(market) || !symbolRaw) continue;
    const candles = await loadCandles({ api: market, symbol: symbolRaw, timeframe, apiBase, candlesDir, token });
    if (candles.length < 250) {
      perSymbol.push({ symbol: entry, reason: `INSUFFICIENT_CANDLES(${candles.length})` });
      continue;
    }
    try {
      const trained = trainModel({
        market, symbol: symbolRaw, timeframe, candles,
        direction: 'long', featureOptions: { direction: 'long', horizon: 12 },
      });
      if (!trained.oos.timestamps.length) {
        perSymbol.push({ symbol: entry, reason: 'NO_OOS' });
        continue;
      }
      const threshold = quantile(trained.oos.probabilities, thresholdQuantile);
      // 시장별 이벤트 소스: 국내는 DART(dart-), 해외는 SEC(sec-)
      const eventFile = market === 'KR' ? `dart-${symbolRaw}.jsonl` : `sec-${symbolRaw}.jsonl`;
      let events: Array<{ date: string; type: string }> = [];
      try {
        events = (await readFile(path.join(eventsDir, eventFile), 'utf8'))
          .split(/\r?\n/u).filter(Boolean)
          .map((line) => {
            try { const row = JSON.parse(line) as { date?: string; type?: string }; return { date: String(row.date ?? ''), type: String(row.type ?? 'OTHER') }; } catch { return { date: '', type: 'OTHER' }; }
          })
          .filter((row) => row.date);
      } catch {
        events = [];
      }
      const signals = buildMetaSignals({
        symbol: `${market}:${symbolRaw}`,
        candles,
        timestamps: trained.oos.timestamps,
        probabilities: trained.oos.probabilities,
        threshold,
        horizon,
        costRoundTripBps: costBps,
        events,
      });
      allSignals.push(...signals);
      perSymbol.push({
        symbol: entry,
        threshold: Math.round(threshold * 1000) / 1000,
        signals: signals.length,
        positives: signals.filter((signal) => signal.label === 1).length,
        events: events.length,
      });
    } catch (error) {
      perSymbol.push({ symbol: entry, reason: error instanceof Error ? error.message : 'TRAIN_FAILED' });
    }
  }

  allSignals.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  const result = evaluateMetaFilter(allSignals);
  const payload = {
    generatedAt: new Date().toISOString(),
    timeframe,
    horizon,
    thresholdQuantile,
    costBps,
    universe: symbols,
    perSymbol,
    ...result,
    note: '관측값입니다. 메타 필터 통과는 실주문 근거가 아니며, 승격 게이트를 별도로 통과해야 합니다.',
  };
  if (outPath) {
    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(outPath, JSON.stringify(payload, null, 2), 'utf8');
  }
  console.log(JSON.stringify(payload, null, 2));
}

void main();
