/**
 * 신호 그림자 학습 틱 — 후보 기록을 결산하고, 4시장별 메타 필터를 재학습·검증한다.
 *
 * 실행:
 *   node scripts/signal-shadow-tick.mjs --action resolve
 *   node scripts/signal-shadow-tick.mjs --action train
 *   node scripts/signal-shadow-tick.mjs --action resolve,train
 *
 * 원칙(정직성):
 *  - 주문 API를 호출하지 않는다. 봉 조회 + 파일 읽기/쓰기만 한다.
 *  - 실거래 플래그·자동매매 설정을 바꾸지 않는다. 여기서 만드는 파일은 '관찰 후보를
 *    거절 방향으로만 낮추는' 학습 필터이며, 게이트를 통과한 경우에만 활성화된다.
 *  - 표본이 부족하거나 검증 게이트를 통과하지 못하면 활성 필터를 내리고 이전 버전으로
 *    롤백한다. 성과를 지어내지 않는다.
 *  - 비용은 수수료+세금+스프레드+슬리피지+펀딩+FX 전부 반영한다(signal-quality.ts).
 */
import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, rename, writeFile, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { trainLogistic, predictProbability, modelHash, type LogisticModel } from '../research/ml-model';
import { computePbo } from '../research/pbo';
import { computeRegimeDiagnostics, negativeRegimes } from '../research/regime-diagnostics';
import {
  NOISE_FEATURE_NAMES, aucScore, closedQualityCandles, deflatedSharpeProbability,
  maxDrawdownFromReturns, settleShadowTrade, shadowHorizonBars, type QualityCandle, type SignalDirection, type SignalLane,
} from '../research/signal-quality';

type ShadowRecord = {
  id: string;
  at: string;
  lane: SignalLane;
  symbol: string;
  timeframe: string;
  direction: SignalDirection;
  signalId?: string;
  barAt: string;
  price: number;
  pass: boolean;
  reasons: string[];
  qualityScore: number;
  htfScore: number;
  targetPct: number | null;
  minTargetPct: number;
  atrPct?: number | null;
  costBps: number;
  features: number[];
  featureNames: string[];
  mlProbability: number | null;
};

type ShadowLabel = {
  id: string;
  lane: SignalLane;
  symbol: string;
  timeframe: string;
  direction: SignalDirection;
  barAt: string;
  outcome: 'TAKE' | 'STOP' | 'TIMEOUT' | 'NO_ENTRY' | 'EXPIRED';
  exitTs: string | null;
  exitPrice: number | null;
  grossPct: number | null;
  netPct: number | null;
  costBps: number;
  targetPct: number;
  stopPct: number;
  barsHeld: number | null;
  label: 0 | 1 | null;
  barrier?: 'ATR' | 'COST';
  resolvedAt: string;
  note: string;
};

const LANES: SignalLane[] = ['KR', 'US', 'SPOT', 'FUTURES'];
const LANE_API: Record<SignalLane, 'KR' | 'US' | 'UPBIT' | 'BITGET'> = { KR: 'KR', US: 'US', SPOT: 'UPBIT', FUTURES: 'BITGET' };

const GATES = {
  minLabels: 200,
  minSelectedTrades: 30,
  minOosAuc: 0.55,
  minAvgNetPct: 0.0001,
  minProfitFactor: 1.15,
  maxDrawdownPct: 15,
  maxPbo: 0.5,
  minDsr: 0.95,
};

function readArg(name: string, fallback: string): string {
  const prefix = `--${name}=`;
  const inline = process.argv.find((arg) => arg.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1];
  return process.env[`SIGNAL_LEARNING_${name.toUpperCase().replace(/-/gu, '_')}`] ?? fallback;
}

function normalizeTimeframe(tf: string): string {
  if (tf === '60m') return '1H';
  if (tf === '1H' || tf === '4H' || tf === '1D' || tf === '5m' || tf === '15m' || tf === '1m' || tf === '3m') return tf;
  return tf;
}

function candleUrl(base: string, api: 'KR' | 'US' | 'UPBIT' | 'BITGET', symbol: string, timeframe: string): string {
  const tf = normalizeTimeframe(timeframe);
  if (api === 'UPBIT') {
    const unitMap: Record<string, string> = { '1m': '1', '5m': '5', '15m': '15', '1H': '60', '4H': '240' };
    const unit = unitMap[tf];
    const marketCode = symbol.startsWith('KRW-') ? symbol : `KRW-${symbol}`;
    return unit
      ? `${base}/api/crypto/spot/candles?symbol=${encodeURIComponent(marketCode)}&unit=${unit}&count=200`
      : `${base}/api/crypto/spot/candles?symbol=${encodeURIComponent(marketCode)}&count=200`;
  }
  if (api === 'BITGET') {
    return `${base}/api/crypto/futures/candles?symbol=${encodeURIComponent(symbol)}&granularity=${encodeURIComponent(tf)}&limit=1000`;
  }
  return `${base}/api/stocks/${encodeURIComponent(symbol)}/candles?tf=${encodeURIComponent(tf)}`;
}

function normalizeCandles(payload: unknown): QualityCandle[] {
  const rows = (payload as { candles?: unknown[] } | null)?.candles;
  if (!Array.isArray(rows)) return [];
  const out: QualityCandle[] = [];
  for (const raw of rows) {
    const row = raw as Record<string, unknown>;
    const stamp = row.time ?? row.ts ?? row.candleTime ?? row.openTime ?? row.timestamp;
    const ms = typeof stamp === 'number' ? (stamp < 1e12 ? stamp * 1000 : stamp) : typeof stamp === 'string' ? Date.parse(stamp) : Number.NaN;
    const open = Number(row.open); const high = Number(row.high);
    const low = Number(row.low); const close = Number(row.close);
    const volume = Number(row.volume ?? row.baseVolume ?? 0);
    if (!Number.isFinite(ms) || ![open, high, low, close].every((value) => Number.isFinite(value) && value > 0)) continue;
    out.push({ ts: new Date(ms).toISOString(), open, high, low, close, volume: Number.isFinite(volume) ? volume : 0 });
  }
  const seen = new Map<string, QualityCandle>();
  for (const candle of out) seen.set(String(candle.ts), candle);
  return [...seen.values()].sort((a, b) => Date.parse(String(a.ts)) - Date.parse(String(b.ts)));
}

function internalEmailFor(loginName: string): string {
  const normalized = loginName.trim().normalize('NFKC').toLowerCase();
  const digest = createHash('sha256').update(`seungjae-stock-account:${normalized}`).digest('hex');
  return `${digest.slice(0, 40)}@accounts.seungjae-stock.com`;
}

async function resolveToken(): Promise<string | null> {
  const bearer = readArg('bearer', '');
  if (bearer) return bearer;
  const loginId = readArg('login-id', '') || process.env.ML_LOGIN_ID || '';
  const loginPw = readArg('login-pw', '') || process.env.ML_LOGIN_PW || '';
  const url = process.env.SUPABASE_URL ?? '';
  const anonKey = process.env.SUPABASE_ANON_KEY ?? '';
  if (!loginId || !loginPw || !url || !anonKey) return null;
  try {
    const response = await fetch(`${url}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: anonKey },
      body: JSON.stringify({ email: internalEmailFor(loginId), password: loginPw }),
    });
    if (!response.ok) return null;
    const body = await response.json() as { access_token?: string };
    return body.access_token ?? null;
  } catch {
    return null;
  }
}

async function readJsonl<T>(file: string): Promise<T[]> {
  try {
    const text = await readFile(file, 'utf8');
    return text.split('\n').filter(Boolean).flatMap((line) => {
      try { return [JSON.parse(line) as T]; } catch { return []; }
    });
  } catch {
    return [];
  }
}

async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

async function actionResolve(dir: string, apiBase: string, token: string | null): Promise<Record<string, unknown>> {
  const records = await readJsonl<ShadowRecord>(path.join(dir, 'candidates.jsonl'));
  const labels = await readJsonl<ShadowLabel>(path.join(dir, 'labels.jsonl'));
  const labeledIds = new Set(labels.map((row) => row.id));
  const recordById = new Map<string, ShadowRecord>();
  for (const record of records) {
    if (!record?.id || !LANES.includes(record.lane)) continue;
    if (!recordById.has(record.id)) recordById.set(record.id, record);
  }
  const nowMs = Date.now();
  const pending = [...recordById.values()].filter((record) => (
    !labeledIds.has(record.id)
    && (record.direction === 'LONG' || record.direction === 'SHORT')
    && Number.isFinite(Date.parse(record.barAt))
  ));
  const candleCache = new Map<string, QualityCandle[]>();
  const newLabels: ShadowLabel[] = [];
  let pendingCount = 0;
  const failures: Array<{ symbol: string; reason: string }> = [];

  for (const record of pending) {
    const ageMs = nowMs - Date.parse(record.barAt);
    if (ageMs > 7 * 86_400_000) continue; // 오래된 미결 후보는 제외(봉 조회 낭비 방지)
    const api = LANE_API[record.lane];
    const tf = normalizeTimeframe(record.timeframe);
    const key = `${api}:${record.symbol}:${tf}`;
    let candles = candleCache.get(key);
    if (!candles) {
      try {
        const response = await fetch(candleUrl(apiBase, api, record.symbol, tf), {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          signal: AbortSignal.timeout(20_000),
        });
        if (!response.ok) {
          failures.push({ symbol: record.symbol, reason: `HTTP_${response.status}` });
          candleCache.set(key, []);
          continue;
        }
        candles = closedQualityCandles(normalizeCandles(await response.json()), tf, nowMs);
        candleCache.set(key, candles);
      } catch (error) {
        failures.push({ symbol: record.symbol, reason: error instanceof Error ? error.message.slice(0, 80) : 'FETCH_FAILED' });
        candleCache.set(key, []);
        continue;
      }
    }
    if (!candles.length) continue;
    // 장벽은 변동성(ATR) 기반으로 잡는다. 비용 하한(목표=왕복비용×3, 손절=목표/2)만 쓰면
    // 15분봉처럼 변동성이 큰 시장에서 손절이 몇 봉 안에 먼저 맞아 라벨이 전멸한다.
    // ATR 은 신호 시점 피처(features[atrPct])로 고정되어 미래 참조가 없다.
    const atrFromRecord = Number(record.atrPct);
    const atrFeatureIndex = NOISE_FEATURE_NAMES.indexOf('atrPct');
    const atrRaw = Number.isFinite(atrFromRecord) && atrFromRecord > 0
      ? atrFromRecord
      : Array.isArray(record.features) ? Number(record.features[atrFeatureIndex]) : Number.NaN;
    const atrPct = Number.isFinite(atrRaw) && atrRaw > 0 ? atrRaw : 0;
    const planTarget = record.targetPct != null && record.targetPct > 0 ? record.targetPct : 0;
    const costTarget = record.minTargetPct > 0 ? record.minTargetPct : 0;
    let targetPct: number;
    let stopPct: number;
    let barrier: 'ATR' | 'COST';
    if (atrPct > 0) {
      barrier = 'ATR';
      stopPct = Math.max(0.2, Math.round(atrPct * 1.25 * 1000) / 1000);
      targetPct = Math.max(planTarget, costTarget, Math.round(atrPct * 2.5 * 1000) / 1000, stopPct * 2);
    } else {
      barrier = 'COST';
      targetPct = Math.max(planTarget, costTarget);
      stopPct = Math.max(0.2, targetPct / 2);
    }
    if (!(targetPct > 0)) continue;
    const settled = settleShadowTrade({
      candles,
      signalBarTs: record.barAt,
      direction: record.direction,
      targetPct,
      stopPct,
      costBps: record.costBps,
      maxBars: shadowHorizonBars(tf),
      nowMs,
    });
    if (settled.outcome === 'PENDING') { pendingCount += 1; continue; }
    if (settled.outcome === 'NO_ENTRY') continue;
    const netPct = settled.netPct;
    newLabels.push({
      id: record.id, lane: record.lane, symbol: record.symbol, timeframe: tf, direction: record.direction,
      barAt: record.barAt, outcome: settled.outcome, exitTs: settled.exitTs, exitPrice: settled.exitPrice,
      grossPct: settled.grossPct, netPct, costBps: record.costBps, targetPct, stopPct,
      barsHeld: settled.barsHeld,
      label: netPct == null ? null : netPct > 0 ? 1 : 0,
      barrier,
      resolvedAt: new Date(nowMs).toISOString(),
      note: '다음 봉 시가 진입 · 전 비용(수수료+세금+스프레드+슬리피지+펀딩+FX) 차감 · 관측용',
    });
  }
  if (newLabels.length) {
    await mkdir(dir, { recursive: true });
    await appendFile(path.join(dir, 'labels.jsonl'), `${newLabels.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
  }
  const byLane: Record<string, { open: number; resolved: number }> = {};
  for (const lane of LANES) {
    byLane[lane] = {
      open: pending.filter((record) => record.lane === lane).length,
      resolved: newLabels.filter((row) => row.lane === lane).length,
    };
  }
  return {
    at: new Date(nowMs).toISOString(),
    action: 'resolve',
    records: recordById.size,
    labelsExisting: labels.length,
    resolvedNow: newLabels.length,
    pending: pendingCount,
    byLane,
    failures: failures.slice(0, 10),
    note: '그림자 결산입니다. 주문 없음.',
  };
}

interface TrainingRow {
  ts: string;
  x: number[];
  y: number;
  netPct: number;
}

function evaluateSelected(rows: TrainingRow[], probabilities: number[], threshold: number) {
  const selected: number[] = [];
  let wins = 0;
  for (let i = 0; i < rows.length; i += 1) {
    if (probabilities[i] < threshold) continue;
    selected.push(rows[i].netPct);
    if (rows[i].netPct > 0) wins += 1;
  }
  const trades = selected.length;
  const avg = trades ? selected.reduce((a, b) => a + b, 0) / trades : null;
  const gains = selected.filter((value) => value > 0).reduce((a, b) => a + b, 0);
  const losses = Math.abs(selected.filter((value) => value <= 0).reduce((a, b) => a + b, 0));
  const profitFactor = trades === 0 ? null : losses > 0 ? gains / losses : gains > 0 ? 99 : 0;
  const dsr = deflatedSharpeProbability(selected, Math.max(1, 7));
  return {
    trades,
    winRate: trades ? wins / trades : null,
    avgNetPct: avg,
    profitFactor,
    maxDrawdownPct: maxDrawdownFromReturns(selected),
    deflatedSharpe: dsr?.dsr ?? null,
    sharpe: dsr?.sharpe ?? null,
  };
}

function quantile(values: number[], q: number): number {
  if (!values.length) return 0.5;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(q * (sorted.length - 1))));
  return sorted[idx];
}

async function activePath(dir: string, lane: SignalLane): Promise<string> {
  return path.join(dir, `active-filter-${lane}.json`);
}

async function previousPath(dir: string, lane: SignalLane): Promise<string> {
  return path.join(dir, `previous-filter-${lane}.json`);
}

async function rollbackLane(dir: string, lane: SignalLane, reason: string): Promise<{ rolledBack: boolean; active: boolean }> {
  const active = await activePath(dir, lane);
  const previous = await previousPath(dir, lane);
  const historyDir = path.join(dir, 'history');
  await mkdir(historyDir, { recursive: true });
  let hadActive = false;
  try {
    const stat = await readFile(active, 'utf8');
    hadActive = true;
    await writeFile(path.join(historyDir, `rolled-back-${lane}-${Date.now()}.json`), stat, 'utf8');
    const prev = await readFile(previous, 'utf8');
    await writeFile(active, prev, 'utf8');
    return { rolledBack: true, active: true };
  } catch {
    if (hadActive) {
      try { await rename(active, path.join(historyDir, `deactivated-${lane}-${Date.now()}.json`)); } catch { /* ignore */ }
    }
    return { rolledBack: hadActive, active: false };
  }
}

async function actionTrain(dir: string): Promise<Record<string, unknown>> {
  const records = await readJsonl<ShadowRecord>(path.join(dir, 'candidates.jsonl'));
  const labels = await readJsonl<ShadowLabel>(path.join(dir, 'labels.jsonl'));
  const recordById = new Map<string, ShadowRecord>();
  for (const record of records) {
    if (record?.id && !recordById.has(record.id)) recordById.set(record.id, record);
  }
  const report: Record<string, unknown> = { at: new Date().toISOString(), action: 'train', gates: GATES, lanes: {} };
  const laneReports: Record<string, unknown> = {};

  for (const lane of LANES) {
    const rows: TrainingRow[] = [];
    for (const label of labels) {
      if (label.lane !== lane || label.label == null || !Number.isFinite(label.netPct)) continue;
      const record = recordById.get(label.id);
      if (!record || !Array.isArray(record.features) || record.features.length !== NOISE_FEATURE_NAMES.length) continue;
      if (!record.features.every((value) => Number.isFinite(value))) continue;
      rows.push({ ts: record.barAt, x: record.features, y: label.label, netPct: Number(label.netPct) });
    }
    rows.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
    const labeledCount = rows.length;
    const regimeDiagnostics = computeRegimeDiagnostics(rows);
    const blockedRegimes = negativeRegimes(regimeDiagnostics);
    const base = {
      lane,
      labels: labeledCount,
      regimeDiagnostics,
      regimeNote: '국면별 진단입니다. 표본 30건 이상에서 평균 순손익 음수·PF<1인 국면은 학습 필터를 통과할 수 없습니다.',
    };
    if (labeledCount < GATES.minLabels) {
      laneReports[lane] = {
        ...base, verdict: 'INSUFFICIENT',
        reasons: [`LABELS_INSUFFICIENT: ${labeledCount} < ${GATES.minLabels}`],
        note: '표본이 부족해 학습하지 않습니다. 기존 활성 필터는 유지합니다(만료 시 비활성).',
        active: false,
      };
      continue;
    }
    const trainEnd = Math.floor(labeledCount * 0.6);
    const validEnd = Math.floor(labeledCount * 0.8);
    const trainRows = rows.slice(0, trainEnd);
    const validRows = rows.slice(trainEnd, validEnd);
    const testRows = rows.slice(validEnd);
    if (testRows.length < 30 || trainRows.length < 30) {
      laneReports[lane] = { ...base, verdict: 'INSUFFICIENT', reasons: [`SPLIT_TOO_SMALL: train ${trainRows.length} / valid ${validRows.length} / test ${testRows.length}`] };
      continue;
    }
    if (new Set(trainRows.map((row) => row.y)).size < 2) {
      laneReports[lane] = { ...base, verdict: 'INSUFFICIENT', reasons: ['TRAIN_SINGLE_CLASS: 학습 구간 라벨이 한 종류뿐입니다.'] };
      continue;
    }
    const { model } = trainLogistic(trainRows, { featureNames: [...NOISE_FEATURE_NAMES], epochs: 300, learningRate: 0.15, l2: 0.01 });
    const validProbs = validRows.map((row) => predictProbability(model, row.x));
    const testProbs = testRows.map((row) => predictProbability(model, row.x));
    const thresholds = [0.45, 0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8]
      .filter((value, index, arr) => arr.indexOf(value) === index)
      .sort((a, b) => a - b);
    // 임계값은 검증 구간에서 고른다. 표본이 너무 적게 남는 높은 임계값은
    // OOS 표본 부족으로 이어지므로 최소 검증 표본(25%)을 요구한다.
    let bestThreshold = 0.5;
    let bestScore = -Infinity;
    const minValidTrades = Math.max(15, Math.ceil(validRows.length * 0.25));
    for (const threshold of thresholds) {
      const valid = evaluateSelected(validRows, validProbs, threshold);
      if (valid.avgNetPct == null || valid.trades < minValidTrades) continue;
      const score = Number(valid.avgNetPct) - Number(valid.maxDrawdownPct) * 0.02;
      if (score > bestScore) { bestScore = score; bestThreshold = threshold; }
    }
    const oos = evaluateSelected(testRows, testProbs, bestThreshold);
    const oosAuc = aucScore(testRows.map((row) => row.y), testProbs);
    const reasons: string[] = [];
    if (labeledCount < GATES.minLabels) reasons.push(`LABELS_INSUFFICIENT: ${labeledCount} < ${GATES.minLabels}`);
    if (oos.trades < GATES.minSelectedTrades) reasons.push(`TRADES_TOO_FEW: ${oos.trades} < ${GATES.minSelectedTrades}`);
    if (oosAuc == null || oosAuc < GATES.minOosAuc) reasons.push(`OOS_AUC_LOW: ${oosAuc == null ? 'null' : oosAuc.toFixed(3)} < ${GATES.minOosAuc}`);
    if (oos.avgNetPct == null || oos.avgNetPct <= GATES.minAvgNetPct) reasons.push(`OOS_NET_NOT_POSITIVE: ${oos.avgNetPct == null ? 'null' : oos.avgNetPct.toFixed(3)}%`);
    if (oos.profitFactor == null || oos.profitFactor < GATES.minProfitFactor) reasons.push(`PROFIT_FACTOR_LOW: ${oos.profitFactor == null ? 'null' : oos.profitFactor.toFixed(2)}`);
    if (oos.maxDrawdownPct > GATES.maxDrawdownPct) reasons.push(`MDD_EXCEEDED: ${oos.maxDrawdownPct.toFixed(2)}% > ${GATES.maxDrawdownPct}%`);
    if (oos.deflatedSharpe == null || oos.deflatedSharpe < GATES.minDsr) reasons.push(`DSR_LOW: ${oos.deflatedSharpe == null ? 'null' : oos.deflatedSharpe.toFixed(3)} < ${GATES.minDsr}`);

    // PBO — 임계값 변형(전략)별 테스트 구간 수익 시계열. 표본이 부족하면 INSUFFICIENT → 승격 불가.
    const pboStrategies = thresholds.slice(0, 6).map((threshold) => ({
      name: `threshold-${threshold}`,
      returns: testRows.map((row, index) => (testProbs[index] >= threshold ? row.netPct : 0)),
    }));
    const pbo = computePbo(pboStrategies, { blocks: 6 });
    if (pbo.pbo == null || pbo.verdict === 'INSUFFICIENT') {
      reasons.push(`PBO_INSUFFICIENT: ${pbo.reasons[0] ?? '표본 부족'}`);
    } else if (pbo.pbo > GATES.maxPbo) {
      reasons.push(`PBO_HIGH: ${pbo.pbo.toFixed(3)} > ${GATES.maxPbo} (${pbo.verdict})`);
    }

    for (const diag of blockedRegimes) {
      reasons.push(`REGIME_NEGATIVE: ${diag.regime} 거래 ${diag.trades}건 평균 ${diag.avgNetPct}% · PF ${diag.profitFactor} < 1`);
    }

    const verdict = reasons.length === 0 ? 'PASS' : 'FAIL';
    const summary = {
      ...base, verdict, reasons, threshold: bestThreshold,
      split: { train: trainRows.length, valid: validRows.length, test: testRows.length },
      oosAuc, oos: { ...oos, avgNetPct: oos.avgNetPct != null ? Math.round(oos.avgNetPct * 1000) / 1000 : null, maxDrawdownPct: Math.round(oos.maxDrawdownPct * 1000) / 1000 },
      pbo: { pbo: pbo.pbo, verdict: pbo.verdict, strategies: pbo.strategies, samples: pbo.samples },
      modelHash: modelHash(model),
      note: '관측용 학습 필터입니다. 게이트를 통과해야만 활성화되며 실거래 플래그는 바꾸지 않습니다.',
    };

    const active = await activePath(dir, lane);
    const previous = await previousPath(dir, lane);
    if (verdict === 'PASS') {
      const current = await readJson<{ version?: number }>(active, {});
      const version = (Number(current.version) || 0) + 1;
      try {
        const existing = await readFile(active, 'utf8');
        await copyFile(active, previous);
        const historyDir = path.join(dir, 'history');
        await mkdir(historyDir, { recursive: true });
        await writeFile(path.join(historyDir, `active-filter-${lane}-v${Number(current.version) || 1}.json`), existing, 'utf8');
      } catch { /* 첫 활성화 */ }
      const bundle = {
        status: 'ACTIVE',
        version,
        market: lane,
        model: model as LogisticModel,
        featureNames: [...NOISE_FEATURE_NAMES],
        threshold: bestThreshold,
        trainedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        validation: summary,
        note: '검증 게이트 통과. 관찰 후보를 거절 방향으로만 낮추는 필터입니다. 주문 지시 아님.',
      };
      await mkdir(dir, { recursive: true });
      await writeFile(active, JSON.stringify(bundle, null, 2), 'utf8');
      laneReports[lane] = { ...summary, active: true, version };
    } else {
      const rollback = await rollbackLane(dir, lane, reasons.join('; '));
      laneReports[lane] = { ...summary, active: rollback.active, rollback, note: '게이트 미통과 — 이전 버전으로 롤백했습니다.' };
    }
  }

  report.lanes = laneReports;
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'model-report.json'), JSON.stringify(report, null, 2), 'utf8');
  return report;
}

/**
 * 4시장 스캐너를 주기적으로 호출해 사용자 트래픽 없이도 그림자 후보 표본을 쌓는다.
 * 스캐너 응답 자체가 노이즈 필터를 태우므로 candidates.jsonl 기록은 서버 프로세스가 한다.
 * 주문/실거래 플래그 변경 없음. 조회(GET)만 수행한다.
 */
async function actionCollect(apiBase: string, token: string | null): Promise<Record<string, unknown>> {
  const at = new Date().toISOString();
  if (!token) return { at, action: 'collect', error: 'NO_TOKEN', lanes: {} };
  const slot = Math.floor(Date.now() / 1_800_000); // 30분 슬롯
  // 공급자 호출을 과하게 몰면 레이트리밋(provider_error)이 나므로 회당 6회로 제한하고
  // 슬롯마다 시간봉·커서를 번갈아 돌린다. (5m 는 결산 지평 2시간으로 라벨이 빨리 쌓임)
  const stockCursor = (slot % 4) * 10;
  const odd = slot % 2 === 1;
  const targets: Array<{ lane: SignalLane; url: string }> = [
    { lane: 'KR', url: odd
      ? `${apiBase}/api/market/scan?market=KR&strategy=swing&timeframe=1H&indicators=volume,trend&batchSize=10&cursor=${stockCursor}`
      : `${apiBase}/api/market/scan?market=KR&strategy=scalping&timeframe=15m&indicators=volume,trend&batchSize=10&cursor=${stockCursor}` },
    { lane: 'US', url: odd
      ? `${apiBase}/api/market/scan?market=US&strategy=swing&timeframe=1H&indicators=volume,trend&batchSize=10&cursor=${stockCursor}`
      : `${apiBase}/api/market/scan?market=US&strategy=scalping&timeframe=15m&indicators=volume,trend&batchSize=10&cursor=${stockCursor}` },
    // 업비트는 묶음을 크게 두 번 보내면 CAPACITY_EXHAUSTED 가 나므로 회당 1회, 슬롯마다 시간봉을 돌린다.
    { lane: 'SPOT', url: slot % 3 === 0
      ? `${apiBase}/api/scanner/crypto/spot?strategy=scalping&timeframe=15m&condition=trend&batchSize=25`
      : slot % 3 === 1
        ? `${apiBase}/api/scanner/crypto/spot?strategy=scalping&timeframe=5m&condition=trend&batchSize=15`
        : `${apiBase}/api/scanner/crypto/spot?strategy=swing&timeframe=1H&condition=trend&batchSize=20` },
    { lane: 'FUTURES', url: `${apiBase}/api/scanner/crypto/futures?strategy=swing&timeframe=1H&condition=trend&batchSize=30` },
    { lane: 'FUTURES', url: `${apiBase}/api/scanner/crypto/futures?strategy=scalping&timeframe=15m&condition=trend&batchSize=20` },
  ];
  const lanes: Record<string, {
    ok: boolean; calls: number; cards: number; alerts: number;
    completed: number | null; dataSuccess: number | null; providerErrors: number | null;
    error?: string; elapsedMs: number;
  }> = {};
  for (const target of targets) {
    const started = Date.now();
    const lane = lanes[target.lane] ?? { ok: true, calls: 0, cards: 0, alerts: 0, completed: null, dataSuccess: null, providerErrors: null, elapsedMs: 0 };
    lanes[target.lane] = lane;
    lane.calls += 1;
    try {
      const response = await fetch(target.url, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(45_000),
      });
      const body = await response.json().catch(() => null) as {
        ok?: boolean; error?: string; message?: string;
        cards?: unknown[]; alerts?: unknown[];
        execution?: { completedCount?: number; dataSuccessCount?: number; providerErrorCount?: number };
      } | null;
      const callOk = response.ok && body?.ok !== false;
      if (!callOk) lane.ok = false;
      lane.cards += Array.isArray(body?.cards) ? body.cards.length : 0;
      lane.alerts += Array.isArray(body?.alerts) ? body.alerts.length : 0;
      lane.completed = (lane.completed ?? 0) + (body?.execution?.completedCount ?? 0);
      lane.dataSuccess = (lane.dataSuccess ?? 0) + (body?.execution?.dataSuccessCount ?? 0);
      lane.providerErrors = (lane.providerErrors ?? 0) + (body?.execution?.providerErrorCount ?? 0);
      const error = body?.error ?? (response.ok ? undefined : `HTTP_${response.status}`);
      if (error && !lane.error) lane.error = error;
    } catch (error) {
      lane.ok = false;
      if (!lane.error) lane.error = error instanceof Error ? error.message.slice(0, 120) : 'FETCH_FAILED';
    }
    lane.elapsedMs += Date.now() - started;
    await new Promise((resolve) => setTimeout(resolve, 3_000)); // 동시성 제한(회원당 2) · 공급자 레이트리밋 회피
  }
  return { at, action: 'collect', cursorSlot: slot % 4, lanes, note: '4시장 스캐너 조회로 그림자 후보를 수집합니다. 주문 없음.' };
}

async function actionStatus(dir: string): Promise<Record<string, unknown>> {
  const records = await readJsonl<ShadowRecord>(path.join(dir, 'candidates.jsonl'));
  const labels = await readJsonl<ShadowLabel>(path.join(dir, 'labels.jsonl'));
  const lanes: Record<string, unknown> = {};
  for (const lane of LANES) {
    const active = await readJson<{ status?: string; version?: number; threshold?: number; trainedAt?: string; expiresAt?: string } | null>(await activePath(dir, lane), null);
    const laneLabels = labels.filter((row) => row.lane === lane && row.label != null);
    const wins = laneLabels.filter((row) => row.label === 1).length;
    const nets = laneLabels.map((row) => Number(row.netPct)).filter((value) => Number.isFinite(value));
    lanes[lane] = {
      candidates: records.filter((row) => row.lane === lane).length,
      labels: laneLabels.length,
      winRate: laneLabels.length ? Math.round((wins / laneLabels.length) * 1000) / 1000 : null,
      avgNetPct: nets.length ? Math.round((nets.reduce((a, b) => a + b, 0) / nets.length) * 1000) / 1000 : null,
      activeFilter: active && active.status === 'ACTIVE'
        ? { version: active.version, threshold: active.threshold, trainedAt: active.trainedAt, expiresAt: active.expiresAt }
        : null,
    };
  }
  return { at: new Date().toISOString(), action: 'status', lanes, note: '그림자 학습 현황입니다. 주문 없음.' };
}

async function main(): Promise<void> {
  const actions = readArg('action', 'resolve').split(',').map((value) => value.trim().toLowerCase()).filter(Boolean);
  const dir = readArg('data-dir', process.env.SIGNAL_LEARNING_DIR?.trim() || '/opt/stock-app/data/ml/signal-shadow');
  const apiBase = readArg('api-base', 'http://127.0.0.1:8080').replace(/\/$/u, '');
  const outputs: Record<string, unknown> = {};
  for (const action of actions) {
    if (action === 'resolve') {
      const token = await resolveToken();
      outputs.resolve = await actionResolve(dir, apiBase, token);
    } else if (action === 'collect') {
      const token = await resolveToken();
      outputs.collect = await actionCollect(apiBase, token);
    } else if (action === 'train') {
      outputs.train = await actionTrain(dir);
    } else if (action === 'rollback') {
      const lane = readArg('lane', 'KR').toUpperCase() as SignalLane;
      outputs.rollback = { lane, ...(await rollbackLane(dir, lane, 'manual')) };
    } else if (action === 'status') {
      outputs.status = await actionStatus(dir);
    } else {
      outputs[action] = { error: `UNKNOWN_ACTION:${action}` };
    }
  }
  console.log(JSON.stringify(outputs, null, 2));
}

void main();
