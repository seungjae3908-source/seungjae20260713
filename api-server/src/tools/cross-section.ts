/**
 * 횡단면 랭킹 백테스트 CLI — 종목별 OOS 확률을 만들어 "상위 K 종목 담기"를 검증한다.
 *
 * 실행 예:
 *   node scripts/cross-section.mjs --symbols US:AAPL,US:MSFT,US:NVDA,US:TSLA,US:META,US:GOOGL \
 *     --timeframe 1D --top 3 --horizon 5 --out /opt/stock-app/data/ml/cross-section-US-1D.json
 *
 * 하지 않는 것: 주문. 어떤 경로로도 브로커 API를 호출하지 않는다.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Candle } from '../research/ml-split';
import { trainModel } from '../research/ml-pipeline';
import { crossSectionalBacktest, type CrossSeries } from '../research/cross-section';
import { computePbo } from '../research/pbo';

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
  api: 'KR' | 'US' | 'UPBIT' | 'BITGET'; symbol: string; timeframe: string;
  apiBase: string; candlesDir: string; token: string | null;
}): Promise<Candle[]> {
  try {
    const body = JSON.parse(await readFile(path.join(input.candlesDir, `${input.api}-${input.symbol}-${input.timeframe}.json`), 'utf8')) as { candles?: Candle[] };
    if (Array.isArray(body.candles) && body.candles.length) return normalizeCandles({ candles: body.candles });
  } catch {
    // 캐시 없으면 API 로 간다.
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

async function loadCostBps(costsPath: string, costKey: string, fallback: number): Promise<{ bps: number; approved: boolean }> {
  try {
    const raw = await readFile(costsPath, 'utf8');
    const sha = createHash('sha256').update(raw).digest('hex');
    const body = JSON.parse(raw) as { markets?: Record<string, { roundTripBps?: number }> };
    let approvedShas: string[] = [];
    try {
      approvedShas = (await readFile(costsPath.replace('costs.json', 'cost-table-approvals.jsonl'), 'utf8'))
        .split(/\r?\n/u).filter(Boolean)
        .map((line) => {
          try { const row = JSON.parse(line) as { sha256?: string; costTableSha256?: string }; return row.sha256 ?? row.costTableSha256 ?? ''; } catch { return ''; }
        }).filter(Boolean);
    } catch { approvedShas = []; }
    const bps = body.markets?.[costKey]?.roundTripBps;
    return { bps: typeof bps === 'number' ? bps : fallback, approved: approvedShas.includes(sha) };
  } catch {
    return { bps: fallback, approved: false };
  }
}

async function main(): Promise<void> {
  const symbols = readArg('symbols', 'US:AAPL,US:MSFT,US:NVDA,US:TSLA,US:META,US:GOOGL')
    .split(',').map((value) => value.trim()).filter(Boolean);
  const timeframe = readArg('timeframe', '1D');
  const topK = Number(readArg('top', '3'));
  const horizon = Number(readArg('horizon', '5'));
  const minUniverse = Number(readArg('min-universe', '4'));
  const weighting = readArg('weighting', 'volTarget') === 'equal' ? 'equal' as const : 'volTarget' as const;
  const targetVolRaw = readArg('target-vol', '');
  const targetVolAnnualPct = targetVolRaw ? Number(targetVolRaw) : null;
  const ddStartRaw = readArg('dd-start', '');
  const ddMinRaw = readArg('dd-min-scale', '0.3');
  const drawdownThrottle = ddStartRaw
    ? { startPct: Number(ddStartRaw), minScale: Number(ddMinRaw) }
    : null;
  const apiBase = readArg('api-base', 'http://127.0.0.1:8080').replace(/\/$/u, '');
  const candlesDir = readArg('candles-dir', 'data/ml/candles');
  const costsPath = readArg('costs', '../market-prediction-lab/docs/research-loop/costs.json');
  const outPath = readArg('out', '');
  const costKey = readArg('cost-key', timeframe === '1D' ? 'us-stock-1d' : 'us-stock-1d');

  const token = await resolveToken();
  const cost = await loadCostBps(costsPath, costKey, 6);
  const series: CrossSeries[] = [];
  const skipped: Array<{ symbol: string; reason: string }> = [];

  for (const entry of symbols) {
    const [marketRaw, symbolRaw] = entry.split(':');
    const market = marketRaw as Market;
    if (!['KR', 'US', 'UPBIT', 'BITGET'].includes(market) || !symbolRaw) {
      skipped.push({ symbol: entry, reason: 'INVALID_SYMBOL' });
      continue;
    }
    const candles = await loadCandles({ api: market, symbol: symbolRaw, timeframe, apiBase, candlesDir, token });
    if (candles.length < 250) {
      skipped.push({ symbol: entry, reason: `INSUFFICIENT_CANDLES(${candles.length})` });
      continue;
    }
    try {
      const trained = trainModel({
        market,
        symbol: symbolRaw,
        timeframe,
        candles,
        direction: 'long',
        featureOptions: { direction: 'long', horizon: 12 },
      });
      if (!trained.oos.timestamps.length) {
        skipped.push({ symbol: entry, reason: 'NO_OOS' });
        continue;
      }
      series.push({
        symbol: `${market}:${symbolRaw}`,
        timestamps: trained.oos.timestamps,
        probabilities: trained.oos.probabilities,
        candles,
      });
    } catch (error) {
      skipped.push({ symbol: entry, reason: error instanceof Error ? error.message : 'TRAIN_FAILED' });
    }
  }

  const sweep = readArg('sweep', '') === '1';
  const sizingOptions = { targetVolAnnualPct, drawdownThrottle };
  const result = crossSectionalBacktest(series, {
    topK, horizon, costRoundTripBps: cost.bps, minUniverse, weighting,
    ...sizingOptions,
  });

  // ── 변형 스윕 + PBO(과최적화 확률) ──────────────────────────────────────────
  let pbo: unknown = null;
  if (sweep) {
    const variants: Array<{ name: string; topK: number; horizon: number; weighting: 'equal' | 'volTarget' }> = [];
    for (const k of [1, 2, 3]) {
      for (const h of [3, 5, 10]) {
        for (const w of ['equal', 'volTarget'] as const) {
          variants.push({ name: `top${k}-h${h}-${w}`, topK: k, horizon: h, weighting: w });
        }
      }
    }
    const runs = variants.map((variant) => ({
      variant,
      outcome: crossSectionalBacktest(series, {
        topK: variant.topK,
        horizon: variant.horizon,
        costRoundTripBps: cost.bps,
        minUniverse,
        weighting: variant.weighting,
        includeTrades: true,
        ...sizingOptions,
      }),
    }));
    // 공통 시점만 남겨 변형 간 비교를 공정하게 만든다.
    const stampSets = runs.map((run) => new Set((run.outcome.tradesAll ?? []).map((trade) => trade.ts)));
    const common = stampSets.length
      ? [...stampSets[0]].filter((ts) => stampSets.every((set) => set.has(ts))).sort()
      : [];
    const strategySeries = runs.map((run) => {
      const byTs = new Map((run.outcome.tradesAll ?? []).map((trade) => [trade.ts, trade.netPct]));
      return { name: run.variant.name, returns: common.map((ts) => byTs.get(ts) ?? 0) };
    });
    const pboResult = computePbo(strategySeries, { blocks: 8 });
    pbo = {
      ...pboResult,
      variants: runs.map((run) => ({
        name: run.variant.name,
        days: run.outcome.days,
        avgNetPct: run.outcome.avgNetPct,
        alphaPct: run.outcome.alphaPct,
        sharpe: run.outcome.sharpe,
        maxDrawdownPct: run.outcome.maxDrawdownPct,
      })),
      commonSamples: common.length,
    };
  }

  const payload = {
    generatedAt: new Date().toISOString(),
    lane: symbols[0]?.split(':')[0] ?? 'US',
    timeframe,
    universe: series.map((item) => item.symbol),
    skipped: skipped.slice(0, 12),
    costBps: cost.bps,
    costApproved: cost.approved,
    weighting,
    ...result,
    pbo,
    note: '관측값입니다. 실주문 근거가 아니며, 100건·14일·구간 안정성 게이트를 통과해야 다음 단계입니다.',
  };

  if (outPath) {
    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(outPath, JSON.stringify(payload, null, 2), 'utf8');
  }
  console.log(JSON.stringify(payload, null, 2));
}

void main();
