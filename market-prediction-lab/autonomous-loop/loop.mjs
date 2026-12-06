/**
 * P1-1 — 자율 연구 루프 (엔진 + CLI)
 *
 * 목적: 사람이 Stage/가설을 지정하지 않아도 스스로 다음 가설을 골라 실행하고,
 *       실패하면 다음 후보로 넘어가며, 예산·실패 한도에서 멈추고, 재시작 후 체크포인트에서 복구한다.
 *
 * 안전 불변식(코드로 강제)
 *  1) Virgin Holdout(2026-09-01~2026-10-09) 구간은 실험 대상이 될 수 없다 → HOLDOUT_GUARD 예외.
 *  2) 1H 연구(research_hold)는 대상이 아니다.
 *  3) 결과는 promoted=false, executionAuthority=NONE 고정.
 *  4) 원장은 append-only(JSONL). 상태 파일은 tmp+rename 원자적 교체.
 *  5) 실패/기각 시 예외를 삼키지 않고 원장에 기록한 뒤 다음 가설로 넘어간다.
 *
 * 실험 실행기(executor)
 *  - 기본 executor 는 "smoke-trend": 공개 캔들(Bitget) 구간을 캐시에 받아 EMA 교차 진입 +
 *    ATR 기반 TP/SL 을 적용하고 비용 18bps 를 차감해 Net EV / fold / 표본을 계산한다.
 *    실제 시장 데이터에 대한 실제 계산이며, 합성 데이터가 아니다.
 *  - 표본이 작으므로 대부분 REJECT 된다. 그것이 정상 동작이며 다음 가설로 자동 전환된다.
 *
 * 실행:
 *   node loop.mjs --max-cycles 3
 *   node loop.mjs --resume
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync, renameSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_DIR = resolve(HERE, "state");

/* ---------------------------------------------------------------- 상수 */

export const HOLDOUT_WINDOW = Object.freeze({
  from: Date.parse("2026-09-01T00:00:00Z"),
  to: Date.parse("2026-10-09T23:45:00Z"),
});
export const TRAIN_WINDOW = Object.freeze({
  from: Date.parse("2025-10-28T00:00:00Z"),
  to: Date.parse("2026-06-30T23:45:00Z"),
});
export const COST_BPS = 18;
export const DEFAULT_BUDGET = Object.freeze({
  maxCycles: 5,
  maxWallClockMs: 10 * 60 * 1000,
  maxFailures: 2,
});

/** 실험 실행기가 지켜야 하는 불변식 — holdout 접근을 코드로 차단. */
export function assertExperimentWindowAllowed(window) {
  if (!window || !Number.isFinite(window.from) || !Number.isFinite(window.to)) {
    throw new Error("EXPERIMENT_WINDOW_REQUIRED");
  }
  const overlapsHoldout = window.from <= HOLDOUT_WINDOW.to && window.to >= HOLDOUT_WINDOW.from;
  if (overlapsHoldout) {
    throw new Error("HOLDOUT_GUARD: virgin holdout window is sealed and cannot be used for experiments");
  }
  const insideTrain = window.from >= TRAIN_WINDOW.from && window.to <= TRAIN_WINDOW.to;
  if (!insideTrain) {
    throw new Error("EXPERIMENT_WINDOW_OUTSIDE_TRAIN: only the train region is allowed for autonomous experiments");
  }
  return true;
}

/* ---------------------------------------------------------------- 상태 저장 */

const paths = (dir) => ({
  dir,
  state: resolve(dir, "loop-state.json"),
  history: resolve(dir, "history.jsonl"),
  hypotheses: resolve(dir, "hypotheses.json"),
  cache: resolve(dir, "cache"),
});

export function readJsonFile(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

/** 원자적 상태 기록(tmp + rename) — 중단 시 반쯤 쓰인 상태를 남기지 않는다. */
export function writeStateAtomic(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, path);
}

export function appendLedger(path, row) {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(row)}\n`, { encoding: "utf8", mode: 0o600 });
}

export class LedgerIntegrityError extends Error {
  constructor(report) {
    super(`LEDGER_CORRUPT: ${report.corruptLines.length} line(s) cannot be parsed`);
    this.name = "LedgerIntegrityError";
    this.detail = report;
  }
}

/**
 * 원장 무결성 검사(읽기 전용).
 * 손상 라인·순서 역전·중복 cycle 을 분리해 보고한다. 손상 라인은 조용히 버리지 않는다:
 * 0건으로 집계하면 "실험이 없었다"는 거짓 보고가 되고, 중복 실행 차단(dedupe)도 풀린다.
 */
export function inspectLedger(path) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { exists: false, rows: [], corruptLines: [], reversals: [], duplicateCycles: [] };
    throw error;
  }
  const rows = [];
  const corruptLines = [];
  text.split("\n").forEach((line, index) => {
    if (!line.trim()) return;
    try {
      const value = JSON.parse(line);
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("LEDGER_ROW_NOT_OBJECT");
      rows.push(value);
    } catch (error) {
      corruptLines.push({ line: index + 1, message: error instanceof Error ? error.message : String(error) });
    }
  });
  const reversals = [];
  const seenCycles = new Set();
  const duplicateCycles = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const previous = rows[index - 1];
    if (previous) {
      if (Number(row.cycle) <= Number(previous.cycle)) {
        reversals.push({ line: index + 1, kind: "cycle", cycle: row.cycle, previousCycle: previous.cycle });
      }
      const at = Date.parse(row.tsIso);
      const before = Date.parse(previous.tsIso);
      if (Number.isFinite(at) && Number.isFinite(before) && at < before) {
        reversals.push({ line: index + 1, kind: "timestamp", tsIso: row.tsIso, previousTsIso: previous.tsIso });
      }
    }
    if (row.cycle != null) {
      if (seenCycles.has(row.cycle)) duplicateCycles.push({ line: index + 1, cycle: row.cycle });
      seenCycles.add(row.cycle);
    }
  }
  return { exists: true, rows, corruptLines, reversals, duplicateCycles };
}

export function summarizeLedgerIntegrity(report) {
  return {
    ok: report.corruptLines.length === 0 && report.reversals.length === 0 && report.duplicateCycles.length === 0,
    exists: report.exists,
    rows: report.rows.length,
    corruptLines: report.corruptLines.slice(0, 20),
    reversals: report.reversals.slice(0, 20),
    duplicateCycles: report.duplicateCycles.slice(0, 20),
  };
}

/** 손상 라인이 있으면 예외로 멈춘다. 0건으로 되돌리지 않는다. */
export function readLedger(path) {
  const report = inspectLedger(path);
  if (report.corruptLines.length > 0) throw new LedgerIntegrityError(report);
  return report.rows;
}

/* ---------------------------------------------------------------- 가설 저장소 */

/**
 * 중복 실험 차단: dedupeKey 는 "가설 사양의 정규화 해시".
 * 이미 원장에 동일 키가 있으면 같은 실험을 두 번 돌리지 않는다.
 */
export function dedupeKeyOf(hypothesis) {
  const spec = hypothesis?.spec ?? {};
  // 같은 규칙이라도 실험 구간이 다르면 다른 실험이다 → window 를 키에 포함한다.
  const window = hypothesis?.window ?? {};
  const normalizedSpec = Object.keys(spec).sort().map((k) => `${k}=${JSON.stringify(spec[k])}`).join("&");
  return createHash("sha256")
    .update(`${hypothesis?.executor ?? "smoke-trend"}|${window.from ?? "-"}|${window.to ?? "-"}|${normalizedSpec}`)
    .digest("hex")
    .slice(0, 16);
}

export function selectNextHypothesis({ hypotheses, history, attemptedIds }) {
  const seenKeys = new Set(history.map((row) => row.dedupeKey).filter(Boolean));
  for (const hypothesis of hypotheses) {
    if (attemptedIds.includes(hypothesis.id)) continue;
    const key = dedupeKeyOf(hypothesis);
    if (seenKeys.has(key)) {
      return { hypothesis, dedupeKey: key, duplicate: true };
    }
    return { hypothesis, dedupeKey: key, duplicate: false };
  }
  return null;
}

/* ---------------------------------------------------------------- 예산/종료 */

export function budgetExceeded(state, budget, now = Date.now()) {
  if (state.cycle >= budget.maxCycles) return "MAX_CYCLES";
  if (now - state.startedAt >= budget.maxWallClockMs) return "MAX_WALL_CLOCK";
  if (state.failures >= budget.maxFailures) return "MAX_FAILURES";
  return null;
}

/* ---------------------------------------------------------------- 통계 */

const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);

export function foldPositivity(trades, folds = 4) {
  if (!trades.length) return { positive: 0, folds: 0 };
  const size = Math.ceil(trades.length / folds);
  let positive = 0;
  for (let i = 0; i < folds; i += 1) {
    const slice = trades.slice(i * size, (i + 1) * size);
    if (!slice.length) continue;
    if (mean(slice.map((t) => t.netBps)) > 0) positive += 1;
  }
  return { positive, folds };
}

/* ---------------------------------------------------------------- 실행기 (실데이터) */

function ema(values, period) {
  const k = 2 / (period + 1);
  const out = [];
  let prev = null;
  for (const v of values) {
    prev = prev === null ? v : v * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}

function atrSeries(candles, period = 14) {
  const out = [null];
  let atr = null;
  for (let i = 1; i < candles.length; i += 1) {
    const prevClose = candles[i - 1].close;
    const tr = Math.max(
      candles[i].high - candles[i].low,
      Math.abs(candles[i].high - prevClose),
      Math.abs(candles[i].low - prevClose),
    );
    atr = atr === null ? tr : (atr * (period - 1) + tr) / period;
    out.push(atr);
  }
  return out;
}

/** 캔들 캐시 — 같은 구간은 네트워크 없이 재사용해 재현성을 확보한다. */
export async function loadCandles({ dir, symbol, timeframe, window, fetcher }) {
  const key = `${symbol}-${timeframe}-${window.from}-${window.to}`;
  const path = resolve(paths(dir).cache, `${key}.json`);
  const cached = readJsonFile(path, null);
  if (cached?.candles?.length) return cached.candles;
  const candles = await fetcher({ symbol, timeframe, from: window.from, to: window.to });
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ symbol, timeframe, window, fetchedAtIso: new Date().toISOString(), candles })}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  return candles;
}

/**
 * 실제 계산: EMA 교차 진입 + ATR TP/SL + 비용 반영.
 * 미래참조 없음 — 신호는 i 봉 종가까지의 값으로만 만들고 i+1 시가에 진입한다.
 */
export function runTrendExperiment({ candles, spec, costBps = COST_BPS }) {
  const closes = candles.map((c) => c.close);
  const fast = ema(closes, spec.emaFast);
  const slow = ema(closes, spec.emaSlow);
  const atr = atrSeries(candles, 14);
  const trades = [];
  let busyUntil = -Infinity;
  for (let i = spec.emaSlow + 2; i < candles.length - 1; i += 1) {
    if (candles[i].timestamp < busyUntil) continue;
    const crossUp = fast[i] > slow[i] && fast[i - 1] <= slow[i - 1];
    const crossDown = fast[i] < slow[i] && fast[i - 1] >= slow[i - 1];
    if (!crossUp && !crossDown) continue;
    const side = crossUp ? 1 : -1;
    const entryIndex = i + 1;
    const entryPrice = candles[entryIndex].open;
    const atrPct = atr[i] ? (atr[i] / closes[i]) * 100 : null;
    if (!atrPct) continue;
    const tpPct = Math.min(3, Math.max(0.25, atrPct * spec.tpAtrMult));
    const slPct = Math.min(8, Math.max(1, atrPct * spec.slAtrMult));
    const tpPrice = side > 0 ? entryPrice * (1 + tpPct / 100) : entryPrice * (1 - tpPct / 100);
    const slPrice = side > 0 ? entryPrice * (1 - slPct / 100) : entryPrice * (1 + slPct / 100);
    const exitIndex = Math.min(candles.length - 1, entryIndex + spec.horizonBars);
    let exitPrice = null;
    let exitTs = null;
    for (let j = entryIndex; j <= exitIndex; j += 1) {
      const bar = candles[j];
      if (side > 0 ? bar.low <= slPrice : bar.high >= slPrice) {
        exitPrice = slPrice;
        exitTs = bar.timestamp;
        break;
      }
      if (side > 0 ? bar.high >= tpPrice : bar.low <= tpPrice) {
        exitPrice = tpPrice;
        exitTs = bar.timestamp;
        break;
      }
    }
    if (exitPrice === null) {
      exitPrice = candles[exitIndex].close;
      exitTs = candles[exitIndex].timestamp;
    }
    busyUntil = exitTs;
    const grossBps = (exitPrice / entryPrice - 1) * 1e4 * side;
    trades.push({ side: side > 0 ? "LONG" : "SHORT", entryIso: new Date(candles[entryIndex].timestamp).toISOString(), grossBps, netBps: grossBps - costBps });
  }
  return trades;
}

export function evaluateExperiment({ trades, spec, minTrades }) {
  const n = trades.length;
  if (n === 0) {
    return { outcome: "REJECT", reason: "NO_TRADES", metrics: { trades: 0, grossEvBps: null, netEvBps: null, foldsPositive: 0 } };
  }
  const grossEvBps = mean(trades.map((t) => t.grossBps));
  const netEvBps = mean(trades.map((t) => t.netBps));
  const { positive, folds } = foldPositivity(trades);
  const hitRate = trades.filter((t) => t.grossBps > 0).length / n;
  const metrics = {
    trades: n,
    grossEvBps: Number(grossEvBps.toFixed(2)),
    netEvBps: Number(netEvBps.toFixed(2)),
    hitRate: Number(hitRate.toFixed(4)),
    foldsPositive: positive,
    folds,
    costBps: COST_BPS,
  };
  let outcome = "ACCEPT";
  let reason = null;
  if (n < minTrades) {
    outcome = "REJECT";
    reason = `INSUFFICIENT_SAMPLE(${n}<${minTrades})`;
  } else if (grossEvBps <= 0) {
    outcome = "REJECT";
    reason = "GROSS_EV_NOT_POSITIVE";
  } else if (netEvBps <= 0) {
    outcome = "REJECT";
    reason = "COST_FLOOR_NOT_CLEARED";
  } else if (positive < Math.ceil(folds / 2) + 1) {
    outcome = "REJECT";
    reason = "FOLD_CONCENTRATION";
  }
  return { outcome, reason, metrics, spec };
}

/* ---------------------------------------------------------------- 루프 본체 */

export async function runLoop({
  dir = DEFAULT_DIR,
  hypotheses,
  budget = DEFAULT_BUDGET,
  executor,
  now = () => Date.now(),
  log = () => {},
}) {
  const p = paths(dir);
  mkdirSync(p.dir, { recursive: true });
  if (!existsSync(p.hypotheses)) {
    writeFileSync(p.hypotheses, `${JSON.stringify(hypotheses, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  }
  const registry = readJsonFile(p.hypotheses, hypotheses);
  // 상태 파일이 손상되면 기본값(cycle 0)으로 덮어써서 예산·중복차단 이력을 지우지 않는다.
  let state;
  try {
    state = JSON.parse(readFileSync(p.state, "utf8"));
  } catch (error) {
    if (error?.code !== "ENOENT") {
      return {
        state: { cycle: null, status: "STOPPED_STATE_CORRUPT", stopReason: "STATE_CORRUPT", failures: null, attemptedIds: [] },
        cycleResults: [],
        history: inspectLedger(p.history).rows,
        registry,
        ledgerIntegrity: summarizeLedgerIntegrity(inspectLedger(p.history)),
      };
    }
    state = {
      cycle: 0,
      startedAt: now(),
      elapsedMs: 0,
      failures: 0,
      attemptedIds: [],
      status: "IDLE",
      nextHypothesisId: null,
      lastOutcome: null,
    };
  }
  const ledgerReport = inspectLedger(p.history);
  if (ledgerReport.corruptLines.length > 0) {
    // 원장이 손상된 상태로 실험을 이어가면 dedupe 가 풀려 중복 실행·중복 append 가 발생한다.
    state.status = "STOPPED_LEDGER_CORRUPT";
    state.stopReason = "LEDGER_CORRUPT";
    state.ledgerIntegrity = summarizeLedgerIntegrity(ledgerReport);
    writeStateAtomic(p.state, state);
    return { state, cycleResults: [], history: [], registry, ledgerIntegrity: state.ledgerIntegrity };
  }
  const history = ledgerReport.rows;
  // 재개 시: 누적 경과시간은 유지하고 이번 실행의 wall-clock 시작점만 새로 잡는다.
  state.elapsedMs = Number.isFinite(state.elapsedMs) ? state.elapsedMs : 0;
  state.runStartedAt = now();

  const resumed = state.cycle > 0;
  state.status = "RUNNING";
  state.resumedFromCheckpoint = resumed;
  writeStateAtomic(p.state, state);

  const cycleResults = [];
  // 무한 루프 방지: 예산을 최대로 두 번 넘게 돌지 않는다.
  for (let guard = 0; guard < budget.maxCycles * 3 + 10; guard += 1) {
    const elapsedSoFar = state.elapsedMs + (now() - state.runStartedAt);
    const stopReason = budgetExceeded({ cycle: state.cycle, failures: state.failures, startedAt: now() - elapsedSoFar }, budget, now());
    if (stopReason) {
      state.status = "STOPPED_BUDGET";
      state.stopReason = stopReason;
      state.elapsedMs = state.elapsedMs + (now() - state.runStartedAt);
      state.runStartedAt = now();
      const queued = selectNextHypothesis({ hypotheses: registry, history: readLedger(p.history), attemptedIds: state.attemptedIds });
      state.nextHypothesisId = queued?.hypothesis?.id ?? null;
      state.nextRunAtIso = new Date(now() + 1).toISOString();
      writeStateAtomic(p.state, state);
      break;
    }

    const selection = selectNextHypothesis({ hypotheses: registry, history: readLedger(p.history), attemptedIds: state.attemptedIds });
    if (!selection) {
      state.status = "STOPPED_EXHAUSTED";
      state.stopReason = "NO_UNTRIED_HYPOTHESIS";
      state.elapsedMs = state.elapsedMs + (now() - state.runStartedAt);
      state.runStartedAt = now();
      state.nextHypothesisId = null;
      writeStateAtomic(p.state, state);
      break;
    }

    const { hypothesis, dedupeKey, duplicate } = selection;
    state.cycle += 1;
    state.currentHypothesisId = hypothesis.id;

    if (duplicate) {
      const row = {
        tsIso: new Date(now()).toISOString(),
        cycle: state.cycle,
        hypothesisId: hypothesis.id,
        dedupeKey,
        outcome: "SKIPPED_DUPLICATE",
        reason: "DEDUPE_KEY_ALREADY_EXECUTED",
        metrics: null,
      };
      appendLedger(p.history, row);
      state.attemptedIds.push(hypothesis.id);
      state.lastOutcome = "SKIPPED_DUPLICATE";
      writeStateAtomic(p.state, state);
      cycleResults.push(row);
      log(`cycle ${state.cycle}: ${hypothesis.id} SKIPPED(duplicate)`);
      continue;
    }

    let row;
    try {
      assertExperimentWindowAllowed(hypothesis.window);
      const evaluated = await executor({ hypothesis, dir, now });
      row = {
        tsIso: new Date(now()).toISOString(),
        cycle: state.cycle,
        hypothesisId: hypothesis.id,
        dedupeKey,
        executor: hypothesis.executor ?? "smoke-trend",
        outcome: evaluated.outcome,
        reason: evaluated.reason,
        metrics: evaluated.metrics,
        spec: hypothesis.spec,
        promoted: false,
        executionAuthority: "NONE",
      };
      if (evaluated.outcome !== "ACCEPT") state.failures += 1;
    } catch (error) {
      state.failures += 1;
      row = {
        tsIso: new Date(now()).toISOString(),
        cycle: state.cycle,
        hypothesisId: hypothesis.id,
        dedupeKey,
        executor: hypothesis.executor ?? "smoke-trend",
        outcome: "ERROR",
        reason: error instanceof Error ? error.message : String(error),
        metrics: null,
        spec: hypothesis.spec,
        promoted: false,
        executionAuthority: "NONE",
      };
    }
    appendLedger(p.history, row);
    state.attemptedIds.push(hypothesis.id);
    state.lastOutcome = row.outcome;
    state.elapsedMs = state.elapsedMs + (now() - state.runStartedAt);
    state.runStartedAt = now();
    state.updatedAtIso = new Date(now()).toISOString();
    state.nextHypothesisId = (selectNextHypothesis({
      hypotheses: registry,
      history: readLedger(p.history),
      attemptedIds: state.attemptedIds,
    }) ?? { hypothesis: null }).hypothesis?.id ?? null;
    writeStateAtomic(p.state, state);
    cycleResults.push(row);
    log(`cycle ${state.cycle}: ${hypothesis.id} ${row.outcome} ${row.reason ?? ""}`.trim());
  }

  const finalLedger = inspectLedger(p.history);
  state.ledgerIntegrity = summarizeLedgerIntegrity(finalLedger);
  writeStateAtomic(p.state, state);
  return { state, cycleResults, history: finalLedger.rows, registry, ledgerIntegrity: state.ledgerIntegrity };
}

/* ---------------------------------------------------------------- 기본 가설 세트 */

export const DEFAULT_HYPOTHESES = Object.freeze([
  {
    id: "H-ema-fast-cross",
    executor: "smoke-trend",
    window: { from: Date.parse("2026-03-02T00:00:00Z"), to: Date.parse("2026-03-23T00:00:00Z") },
    spec: { emaFast: 9, emaSlow: 21, tpAtrMult: 1.0, slAtrMult: 2.5, horizonBars: 32 },
  },
  {
    id: "H-ema-mid-cross",
    executor: "smoke-trend",
    window: { from: Date.parse("2026-03-02T00:00:00Z"), to: Date.parse("2026-03-23T00:00:00Z") },
    spec: { emaFast: 20, emaSlow: 50, tpAtrMult: 1.0, slAtrMult: 2.5, horizonBars: 32 },
  },
  {
    id: "H-ema-slow-cross",
    executor: "smoke-trend",
    window: { from: Date.parse("2026-03-02T00:00:00Z"), to: Date.parse("2026-03-23T00:00:00Z") },
    spec: { emaFast: 50, emaSlow: 100, tpAtrMult: 1.5, slAtrMult: 2.5, horizonBars: 48 },
  },
  {
    id: "H-ema-fast-tight-tp",
    executor: "smoke-trend",
    window: { from: Date.parse("2026-03-02T00:00:00Z"), to: Date.parse("2026-03-23T00:00:00Z") },
    spec: { emaFast: 9, emaSlow: 21, tpAtrMult: 0.75, slAtrMult: 1.5, horizonBars: 32 },
  },
]);

/* ---------------------------------------------------------------- CLI */

async function defaultExecutor({ hypothesis, dir }) {
  const { BitgetPublicClient } = await import("../src/bitget-public-client.js");
  const { collectBitgetCandles } = await import("../src/bitget-candle-collector.js");
  const client = new BitgetPublicClient({ minIntervalMs: 170, maxRetries: 4, timeoutMs: 15_000 });
  const candles = await loadCandles({
    dir,
    symbol: "BTCUSDT",
    timeframe: "15m",
    window: hypothesis.window,
    fetcher: async ({ symbol, timeframe, from, to }) => {
      const result = await collectBitgetCandles({ client, market: "CRYPTO_FUTURES", symbol, timeframe, startTime: from, endTime: to });
      return result.candles
        .map((c) => ({ timestamp: c.timestamp, open: Number(c.open), high: Number(c.high), low: Number(c.low), close: Number(c.close), volume: Number(c.volume) }))
        .sort((a, b) => a.timestamp - b.timestamp);
    },
  });
  const trades = runTrendExperiment({ candles, spec: hypothesis.spec });
  return evaluateExperiment({ trades, spec: hypothesis.spec, minTrades: 30 });
}

if (process.argv[1] && process.argv[1].endsWith("loop.mjs")) {
  const args = process.argv.slice(2);
  const budget = { ...DEFAULT_BUDGET };
  for (const key of ["max-cycles", "max-wall-clock-ms", "max-failures"]) {
    const at = args.indexOf(`--${key}`);
    if (at >= 0) budget[key.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = Number(args[at + 1]);
  }
  const result = await runLoop({
    hypotheses: DEFAULT_HYPOTHESES,
    budget,
    executor: defaultExecutor,
    log: (line) => process.stdout.write(`${line}\n`),
  });
  process.stdout.write(`\nstatus=${result.state.status} reason=${result.state.stopReason ?? "-"} cycles=${result.state.cycle} failures=${result.state.failures} next=${result.state.nextHypothesisId ?? "-"}\n`);
  for (const row of result.cycleResults) {
    process.stdout.write(`  ${row.cycle}. ${row.hypothesisId} → ${row.outcome} ${row.reason ?? ""} ${row.metrics ? JSON.stringify(row.metrics) : ""}\n`);
  }
}
