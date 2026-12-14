/**
 * 수급 피처 A/B — 같은 표본·같은 폴드에서 '가격피처 23개' vs '가격피처 + 수급 6개'를 비교한다.
 *
 * 왜: 수급을 피처로 넣는 것이 실제로 OOS AUC·상위 정밀도를 올리는지 확인해야 한다.
 *     올리지 않으면 넣지 않는다(피처 수만 늘리는 것은 과적합 위험만 키운다).
 *
 * 경계: 학습·검증만 한다. 주문 없음. 표본이 부족하면 판정하지 않는다(SKIP).
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { FEATURE_NAMES, buildFeatureMatrix, labeledRows } from '../research/ml-features';
import { runWalkForward } from '../research/ml-walkforward';
import { FLOW_FEATURE_NAMES, appendFlowFeatures, buildFlowIndex, type FlowRow } from '../research/flow-features';
import { REGIME_FEATURE_NAMES, appendRegimeFeatures, buildRegimeIndex, type IndexBar } from '../research/regime-features';
import type { Candle } from '../research/ml-split';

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
    return ((await response.json()) as { access_token?: string }).access_token ?? null;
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
    if (!Number.isFinite(ms) || ![open, high, low, close].every((v) => Number.isFinite(v) && v > 0)) continue;
    const ts = new Date(ms).toISOString();
    seen.set(ts, { ts, open, high, low, close, volume: Number(row.volume ?? 0) });
  }
  return [...seen.values()].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
}

async function loadIndexSeries(file: string): Promise<IndexBar[]> {
  try {
    const cached = JSON.parse(await readFile(file, 'utf8')) as { bars?: IndexBar[]; fetchedAt?: string };
    if (Array.isArray(cached.bars) && cached.bars.length > 200
      && cached.fetchedAt && Date.now() - Date.parse(cached.fetchedAt) < 12 * 3600 * 1000) {
      return cached.bars;
    }
  } catch { /* 캐시 없음 */ }
  try {
    const response = await fetch('https://query1.finance.yahoo.com/v8/finance/chart/%5EKS11?range=10y&interval=1d', {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) return [];
    const body = await response.json() as {
      chart?: { result?: Array<{ timestamp?: number[]; indicators?: { quote?: Array<{ close?: Array<number | null> }> } }> };
    };
    const result = body.chart?.result?.[0];
    const stamps = result?.timestamp ?? [];
    const closes = result?.indicators?.quote?.[0]?.close ?? [];
    const bars: IndexBar[] = [];
    for (let i = 0; i < stamps.length; i += 1) {
      const close = closes[i];
      if (typeof close !== 'number' || !(close > 0)) continue;
      bars.push({ ts: new Date(stamps[i] * 1000).toISOString(), close });
    }
    if (bars.length) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify({ fetchedAt: new Date().toISOString(), symbol: '^KS11', bars }), 'utf8');
    }
    return bars;
  } catch {
    return [];
  }
}

async function readFlows(dir: string, symbol: string): Promise<FlowRow[]> {
  try {
    const text = await readFile(path.join(dir, `${symbol}.jsonl`), 'utf8');
    return text.split('\n').filter(Boolean).map((line) => {
      const row = JSON.parse(line) as { dt?: string; instNetDaily?: number | null; foreignNetDaily?: number | null };
      return {
        dt: String(row.dt ?? ''),
        instNetDaily: typeof row.instNetDaily === 'number' ? row.instNetDaily : null,
        foreignNetDaily: typeof row.foreignNetDaily === 'number' ? row.foreignNetDaily : null,
      };
    });
  } catch {
    return [];
  }
}

interface ModelResult {
  pooledAuc: number | null;
  liftTop10: number | null;
  baseRate: number | null;
  samples: number;
  worstAuc: number | null;
  positiveFolds: number;
}

function evaluate(rows: Array<{ x: number[]; y: number; ts: string }>, names: string[]): ModelResult {
  if (rows.length < 120) {
    return { pooledAuc: null, liftTop10: null, baseRate: null, samples: rows.length, worstAuc: null, positiveFolds: 0 };
  }
  const result = runWalkForward(rows, names, { folds: 4, embargo: 12, blocks: [] });
  return {
    pooledAuc: result.aggregate.pooledAuc,
    liftTop10: result.aggregate.pooledLiftTop10,
    baseRate: result.aggregate.pooledBaseRate,
    samples: result.aggregate.pooledSamples,
    worstAuc: result.aggregate.worstAuc,
    positiveFolds: result.aggregate.positiveFolds,
  };
}

async function main(): Promise<void> {
  const apiBase = readArg('api-base', 'http://127.0.0.1:8080').replace(/\/$/u, '');
  const flowsDir = readArg('flows-dir', '/opt/stock-app/data/ml/flows');
  const candlesDir = readArg('candles-dir', 'data/ml/candles');
  const symbols = readArg('symbols', '005930,000660,035420,005380,051910,207940,005490,012330,006400,068270,035720,105560')
    .split(',').map((v) => v.trim()).filter(Boolean);
  const timeframe = readArg('timeframe', '1D');
  const horizon = Number(readArg('horizon', '12'));
  const outFile = readArg('out', '/opt/stock-app/data/ml/flow-ab.json');
  const token = await resolveToken();
  const indexFile = readArg('index-file', '/opt/stock-app/data/ml/index-KS11-1D.json');
  const indexBars = await loadIndexSeries(indexFile);
  const regime = indexBars.length ? buildRegimeIndex(indexBars) : null;

  const perSymbol: Array<Record<string, unknown>> = [];
  const baseRows: Array<{ x: number[]; y: number; ts: string }> = [];
  const flowRows: Array<{ x: number[]; y: number; ts: string }> = [];
  const regimeRows: Array<{ x: number[]; y: number; ts: string }> = [];
  const bothRows: Array<{ x: number[]; y: number; ts: string }> = [];

  for (const symbol of symbols) {
    const flows = await readFlows(flowsDir, symbol);
    if (flows.length < 10) {
      perSymbol.push({ symbol, verdict: 'NO_FLOW_HISTORY', flowRows: flows.length });
      continue;
    }
    let candles: Candle[] = [];
    try {
      const body = JSON.parse(await readFile(`${candlesDir}/KR-${symbol}-${timeframe}.json`, 'utf8')) as { candles?: Candle[] };
      candles = normalizeCandles({ candles: body.candles ?? [] });
    } catch { candles = []; }
    if (!candles.length) {
      try {
        const response = await fetch(`${apiBase}/api/stocks/${symbol}/candles?tf=${timeframe}`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          signal: AbortSignal.timeout(30_000),
        });
        if (response.ok) candles = normalizeCandles(await response.json());
      } catch { candles = []; }
      await new Promise((resolve) => setTimeout(resolve, 400)); // 조회 API 과호출 방지
    }
    if (candles.length < 250) {
      perSymbol.push({ symbol, verdict: 'INSUFFICIENT_CANDLES', candles: candles.length });
      continue;
    }
    const matrix = buildFeatureMatrix(candles, { labelMode: 'surge', horizon });
    const supervised = labeledRows(matrix).map((row) => ({ x: row.x, y: row.y, ts: row.ts }));
    const closeByTs = new Map(candles.map((candle) => [candle.ts, candle.close]));
    const enriched = appendFlowFeatures(supervised, closeByTs, buildFlowIndex(flows));
    // 종목별로는 짧아도 된다(수급 이력이 5개월). 판정 임계값은 '합친 표본'에 적용한다.
    if (enriched.length < 20) {
      perSymbol.push({ symbol, verdict: 'INSUFFICIENT_FLOW_OVERLAP', overlap: enriched.length, base: supervised.length });
      continue;
    }
    // 수급이 붙은 행만 남긴 상태에서, 레짐까지 붙은 공통 행을 다시 계산해 네 팔을 같은 표본으로 맞춘다.
    const withRegime = regime
      ? appendRegimeFeatures(enriched.map((row) => ({ ts: row.ts, x: row.x.slice(0, FEATURE_NAMES.length), y: row.y })), closeByTs, regime)
      : [];
    const finalRows = withRegime.length ? withRegime : enriched.map((row) => ({ ts: row.ts, x: row.x.slice(0, FEATURE_NAMES.length), y: row.y }));
    const flowByTs = new Map(enriched.map((row) => [row.ts, row.x]));

    baseRows.push(...finalRows.map((row) => ({ x: row.x.slice(0, FEATURE_NAMES.length), y: row.y, ts: row.ts })));
    flowRows.push(...finalRows.map((row) => ({ x: flowByTs.get(row.ts) ?? row.x, y: row.y, ts: row.ts })));
    regimeRows.push(...finalRows.map((row) => ({ x: row.x, y: row.y, ts: row.ts })));
    bothRows.push(...finalRows.map((row) => ({ x: [...(flowByTs.get(row.ts) ?? row.x.slice(0, FEATURE_NAMES.length)), ...row.x.slice(FEATURE_NAMES.length)], y: row.y, ts: row.ts })));
    perSymbol.push({ symbol, verdict: 'OK', base: supervised.length, overlap: enriched.length, flows: flows.length });
  }

  const base = evaluate(baseRows, [...FEATURE_NAMES]);
  const withFlow = evaluate(flowRows, [...FEATURE_NAMES, ...FLOW_FEATURE_NAMES]);
  const withRegime = regimeRows.length ? evaluate(regimeRows, [...FEATURE_NAMES, ...REGIME_FEATURE_NAMES]) : null;
  const withBoth = bothRows.length ? evaluate(bothRows, [...FEATURE_NAMES, ...FLOW_FEATURE_NAMES, ...REGIME_FEATURE_NAMES]) : null;
  const delta = base.pooledAuc != null && withFlow.pooledAuc != null
    ? Math.round((withFlow.pooledAuc - base.pooledAuc) * 10000) / 10000
    : null;
  const verdict = delta == null
    ? 'INSUFFICIENT'
    : delta >= 0.01 ? 'FLOW_ADDS_EDGE'
      : delta <= -0.01 ? 'FLOW_HURTS'
        : 'NO_DIFFERENCE';

  const report = {
    generatedAt: new Date().toISOString(),
    schemaVersion: 'flow-ab-v1',
    timeframe,
    horizon,
    symbols: symbols.length,
    flowFeatureNames: FLOW_FEATURE_NAMES,
    base,
    withFlow,
    withRegime,
    withBoth,
    regimeFeatureNames: regime ? REGIME_FEATURE_NAMES : [],
    deltaAuc: delta,
    deltaRegimeAuc: base.pooledAuc != null && withRegime?.pooledAuc != null
      ? Math.round((withRegime.pooledAuc - base.pooledAuc) * 10000) / 10000 : null,
    verdict,
    perSymbol,
    note: '수급 피처 A/B 입니다. 같은 표본·같은 폴드에서만 비교합니다. 주문 없음. 표본 부족이면 INSUFFICIENT.',
  };
  await mkdir(path.dirname(outFile), { recursive: true });
  await writeFile(outFile, JSON.stringify(report, null, 2), 'utf8');
  console.log(JSON.stringify({ verdict, deltaAuc: delta, base, withFlow, withRegime, withBoth, perSymbol }, null, 2));
}

void main();
