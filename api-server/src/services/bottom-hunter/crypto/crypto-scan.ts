/**
 * Bottom Hunter CRYPTO ULTIMATE — 신호 품질 게이트 + 신호 생성.
 *
 * 게이트 순서(고정): 1) 유동성 필터 → 2) 필수 데이터 완전성 → 3) 전략별 필수조건 →
 * 4) 추가 확인조건 → 5) 위험 게이트 → 6) 신호 생성.
 * - 점수만 높다고 필수조건 미충족을 통과시키지 않는다.
 * - UNKNOWN 은 통과가 아니다. 데이터 결측은 DATA_INCOMPLETE 로 기록하고 신호·모의진입을 차단한다.
 * - TYPE A 와 TYPE B 는 신호 ID·점수·버전이 완전히 분리된다.
 */
import path from 'node:path';
import fsp from 'node:fs/promises';
import {
  CRYPTO_MARKET_CONFIG, CRYPTO_PARAMS_VERSION, CRYPTO_RISK_GATE, CRYPTO_SPEC_VERSION,
  CRYPTO_STRATEGY_PARAMS, CRYPTO_TF_MS,
  type CryptoMarket, type CryptoStrategyType, type Tri,
} from './crypto-config';
import {
  aggregateFlowBars, closedCandles, closedFullFlowBars, maxBarAgeSecFor, readCryptoCandles,
  readCryptoDerivatives, readCryptoFlows, readCryptoOrderbooks, readCryptoUniverse,
  resolveCryptoStateDir,
  type CryptoCandle, type CryptoDerivativesSnapshot, type CryptoFlowBar, type CryptoOrderbookSnapshot,
  type CryptoUniverseEntry,
} from './crypto-data';
import {
  atrValues, lastNumber, rollingVwap, snapshotAgeSec,
} from './crypto-indicators';
import { evaluateTypeA, TYPE_A_STRATEGY_VERSION } from './crypto-strategy-a';
import { evaluateTypeB, TYPE_B_STRATEGY_VERSION } from './crypto-strategy-b';
import type { StrategyContext, StrategyEvaluation } from './crypto-types';

export const CRYPTO_LEDGER_VERSION = 'cu-ledger-v1';
export const CRYPTO_GATE_VERSION = 'CU-GATE-2026-12-27';

export interface CryptoSignalRecord {
  signal_id: string;
  ledger_version: string;
  spec_version: string;
  params_version: string;
  gate_version: string;
  market: CryptoMarket;
  symbol: string;
  name: string;
  strategy_type: CryptoStrategyType;
  strategy_version: string;
  direction: 'LONG' | 'SHORT';
  direction_basis: string;
  timeframe: '15m';
  higher_timeframes: ['4H', '60m'];
  bar_time: number;
  bar_time_kst: string;
  bar_close_time: number;
  detected_at: string;
  detected_at_kst: string;
  reference_price: number;
  score: number;
  score_basis: string;
  required_results: { id: string; status: Tri; detail: string }[];
  confirm_results: { id: string; status: Tri; detail: string }[];
  data_completeness: CryptoDataCompleteness;
  risk_verdict: { blocked: boolean; reasons: string[]; notes: string[]; gate_version: string };
  invalidation_price: number;
  invalidation_summary: string;
  exit_policy_version: string;
  liquidity_metrics: Record<string, number | null>;
  created_at: string;
}

export interface CryptoDataCompleteness {
  status: 'COMPLETE' | 'DATA_INCOMPLETE';
  missing: string[];
  candles: Record<'4H' | '60m' | '15m' | '5m', { bars: number; lastBarTime: number | null; ageSec: number | null; fresh: boolean }>;
  flow: { full15mBars: number; lastFlowBarTime: number | null; source: string; required: true };
  orderbook: { present: boolean; ageSec: number | null; spreadBps: number | null; estBuySlippageBps: number | null; estBuyFillRatio: number | null };
  derivatives: {
    required: boolean; present: boolean; ageSec: number | null;
    openInterest: number | null; fundingRate: number | null; liquidation: null; liquidationNote: string;
  };
}

export interface StrategyOutcome {
  outcome: 'SIGNAL' | 'BLOCKED_REQUIRED' | 'BLOCKED_CONFIRM' | 'BLOCKED_RISK' | 'VETO' | 'DATA_INCOMPLETE' | 'NO_BAR';
  blockedReasons: string[];
  evaluation: StrategyEvaluation;
}

export interface CryptoScanResult {
  market: CryptoMarket;
  symbol: string;
  name: string;
  asof: number;
  liquidityStatus: 'PASS' | 'EXCLUDED' | 'QUARANTINED' | 'NOT_IN_UNIVERSE';
  liquidityReasons: string[];
  dataStatus: 'COMPLETE' | 'DATA_INCOMPLETE';
  dataMissing: string[];
  dataCompleteness: CryptoDataCompleteness;
  risk: { blocked: boolean; reasons: string[]; notes: string[] };
  strategies: Partial<Record<CryptoStrategyType, StrategyOutcome>>;
  signals: CryptoSignalRecord[];
}

export function cryptoSignalId(market: CryptoMarket, symbol: string, strategy: CryptoStrategyType, barTime: number): string {
  return `CU:${market}:${symbol}:${strategy}:${barTime}`;
}

export function isoKst(ms: number): string {
  const offset = 9 * 3600_000;
  return new Date(ms + offset).toISOString().replace('Z', '+09:00');
}

function emptyCompleteness(status: 'COMPLETE' | 'DATA_INCOMPLETE', missing: string[]): CryptoDataCompleteness {
  return {
    status, missing,
    candles: {
      '4H': { bars: 0, lastBarTime: null, ageSec: null, fresh: false },
      '60m': { bars: 0, lastBarTime: null, ageSec: null, fresh: false },
      '15m': { bars: 0, lastBarTime: null, ageSec: null, fresh: false },
      '5m': { bars: 0, lastBarTime: null, ageSec: null, fresh: false },
    },
    flow: { full15mBars: 0, lastFlowBarTime: null, source: CRYPTO_MARKET_CONFIG.SPOT.flowSource, required: true },
    orderbook: { present: false, ageSec: null, spreadBps: null, estBuySlippageBps: null, estBuyFillRatio: null },
    derivatives: {
      required: false, present: false, ageSec: null, openInterest: null, fundingRate: null,
      liquidation: null, liquidationNote: 'NOT_APPLICABLE',
    },
  };
}

export interface CryptoScanInput {
  market: CryptoMarket;
  symbol: string;
  name?: string;
  asof: number;
  dataRoot: string;
  entry?: (CryptoUniverseEntry & { liquidity?: { status: string; reasons: string[]; metrics: Record<string, number | null> } }) | null;
  orderbook: CryptoOrderbookSnapshot | null;
  derivatives: CryptoDerivativesSnapshot | null;
  candles?: { d1: CryptoCandle[]; h4: CryptoCandle[]; h1: CryptoCandle[]; m15: CryptoCandle[]; m5: CryptoCandle[] };
  flows?: CryptoFlowBar[];
}

/** 한 종목 평가(파일 읽기 없이 주입 가능 → 테스트 용이). */
export function evaluateCryptoSymbol(input: CryptoScanInput): CryptoScanResult {
  const cfg = CRYPTO_MARKET_CONFIG[input.market];
  const { market, symbol, asof } = input;

  // 1) 유동성 필터
  const liqStatus = input.entry?.liquidity?.status === 'PASS' ? 'PASS'
    : (input.entry?.liquidity?.status === 'QUARANTINED' ? 'QUARANTINED'
      : (input.entry?.liquidity?.status === 'EXCLUDED' ? 'EXCLUDED' : 'NOT_IN_UNIVERSE'));
  const liquidityReasons = input.entry?.liquidity?.reasons ?? ['NOT_IN_UNIVERSE_SNAPSHOT'];

  const d1 = input.candles?.d1 ?? [];
  const h4All = input.candles?.h4 ?? [];
  const h1All = input.candles?.h1 ?? [];
  const m15All = input.candles?.m15 ?? [];
  const m5All = input.candles?.m5 ?? [];
  const h4 = closedCandles(h4All, '4H', asof);
  const h1 = closedCandles(h1All, '60m', asof);
  const m15 = closedCandles(m15All, '15m', asof);
  const m5 = closedCandles(m5All, '5m', asof);

  // 2) 필수 데이터 완전성
  const missing: string[] = [];
  const candleCheck = (rows: CryptoCandle[], tf: '4H' | '60m' | '15m' | '5m', minBars: number) => {
    const lastBar = rows[rows.length - 1]?.time ?? null;
    const ageSec = lastBar === null ? null : Math.max(0, Math.floor((asof - (lastBar + CRYPTO_TF_MS[tf])) / 1000));
    const fresh = ageSec !== null && ageSec <= maxBarAgeSecFor(tf);
    const ok = rows.length >= minBars && fresh;
    if (!ok) missing.push(rows.length < minBars ? `CANDLE_${tf}_INSUFFICIENT` : `CANDLE_${tf}_STALE`);
    return { bars: rows.length, lastBarTime: lastBar, ageSec, fresh, ok };
  };
  const c4 = candleCheck(h4, '4H', 30);
  const c1 = candleCheck(h1, '60m', 50);
  const c15 = candleCheck(m15, '15m', 60);
  const c5 = candleCheck(m5, '5m', 12);

  // 15분 집계물의 마지막 봉은 구성 5분 봉이 덜 모인 PARTIAL 일 수 있다.
  // 신선도·정합성 판정과 전략 입력에는 확정(FULL) 15분 봉만 쓴다(미확정 봉으로 LAGGING 오판 금지).
  const flow15 = aggregateFlowBars(closedFullFlowBars(input.flows ?? [], cfg.flowBucketMinutes, asof), '15m')
    .filter((bar) => bar.coverage === 'FULL');
  const lastM15Time = m15[m15.length - 1]?.time ?? null;
  const lastFlowTime = flow15[flow15.length - 1]?.barTime ?? null;
  const lastFlowBarClose = lastFlowTime !== null ? lastFlowTime + CRYPTO_TF_MS['15m'] : null;
  const flowAgeSec = lastFlowBarClose === null ? null : Math.max(0, Math.floor((asof - lastFlowBarClose) / 1000));
  const flowFresh = flowAgeSec !== null && flowAgeSec <= maxBarAgeSecFor('15m');
  const flowOk = flow15.length >= cfg.minFlowBars && lastM15Time !== null && lastFlowTime === lastM15Time && flowFresh;
  if (!flowOk) {
    missing.push(flow15.length < cfg.minFlowBars ? `TAKER_FLOW_${market}_INSUFFICIENT` : `TAKER_FLOW_${market}_LAGGING`);
  }

  const ob = input.orderbook;
  const obAge = snapshotAgeSec(ob, asof);
  const obOk = Boolean(ob) && obAge !== null && obAge <= cfg.liquidity.maxSnapshotAgeSec;
  if (!ob) missing.push('ORDERBOOK_MISSING');
  else if (!obOk) missing.push('ORDERBOOK_STALE');

  let derivOk = true;
  if (cfg.derivativeRequired) {
    const d = input.derivatives;
    const dAge = d ? Math.max(0, Math.floor((asof - d.at) / 1000)) : null;
    if (!d) { derivOk = false; missing.push('DERIVATIVES_MISSING'); }
    else {
      if (dAge === null || dAge > 900) { derivOk = false; missing.push('DERIVATIVES_STALE'); }
      if (d.openInterest === null) { derivOk = false; missing.push('OPEN_INTEREST_MISSING'); }
      if (d.fundingRate === null) { derivOk = false; missing.push('FUNDING_RATE_MISSING'); }
    }
  }
  const dataStatus: 'COMPLETE' | 'DATA_INCOMPLETE' = missing.length === 0 ? 'COMPLETE' : 'DATA_INCOMPLETE';

  const completeness: CryptoDataCompleteness = {
    status: dataStatus, missing: [...missing],
    candles: {
      '4H': { bars: c4.bars, lastBarTime: c4.lastBarTime, ageSec: c4.ageSec, fresh: c4.fresh },
      '60m': { bars: c1.bars, lastBarTime: c1.lastBarTime, ageSec: c1.ageSec, fresh: c1.fresh },
      '15m': { bars: c15.bars, lastBarTime: c15.lastBarTime, ageSec: c15.ageSec, fresh: c15.fresh },
      '5m': { bars: c5.bars, lastBarTime: c5.lastBarTime, ageSec: c5.ageSec, fresh: c5.fresh },
    },
    flow: { full15mBars: flow15.length, lastFlowBarTime: lastFlowTime, source: cfg.flowSource, required: true },
    orderbook: {
      present: Boolean(ob), ageSec: obAge, spreadBps: ob?.spreadBps ?? null,
      estBuySlippageBps: ob?.estBuySlippageBps ?? null, estBuyFillRatio: ob?.estBuyFillRatio ?? null,
    },
    derivatives: {
      required: cfg.derivativeRequired, present: Boolean(input.derivatives),
      ageSec: input.derivatives ? Math.max(0, Math.floor((asof - input.derivatives.at) / 1000)) : null,
      openInterest: input.derivatives?.openInterest ?? null,
      fundingRate: input.derivatives?.fundingRate ?? null,
      liquidation: null,
      liquidationNote: input.derivatives?.liquidationNote
        ?? (cfg.derivativeRequired ? 'UNKNOWN — 청산 데이터 미확인' : 'NOT_APPLICABLE(현물)'),
    },
  };

  // 5) 위험 게이트(신호 생성 전)
  const riskReasons: string[] = [];
  const riskNotes: string[] = [];
  if (ob && ob.spreadBps !== null && ob.spreadBps > cfg.liquidity.maxSpreadBps * CRYPTO_RISK_GATE.spreadWidenMultiplier) {
    riskReasons.push(`SPREAD_WIDENED:${ob.spreadBps.toFixed(1)}bps`);
  }
  const closes = m15.map((r) => r.close);
  const vwap = lastNumber(rollingVwap(m15, 24));
  const atr = lastNumber(atrValues(m15, 14));
  const lastClose = closes[closes.length - 1] ?? null;
  if (lastClose !== null && vwap !== null && vwap > 0) {
    const extension = (lastClose - vwap) / vwap;
    if (extension > CRYPTO_RISK_GATE.maxPriceExtensionPct) {
      riskReasons.push(`PRICE_EXTENSION:${(extension * 100).toFixed(2)}%`);
    }
  }
  if (lastClose !== null && atr !== null && lastClose > 0) {
    const atrPct = atr / lastClose;
    if (atrPct > CRYPTO_RISK_GATE.maxAtrPct) riskReasons.push(`VOLATILITY_SPIKE:${(atrPct * 100).toFixed(2)}%`);
  }
  if (market === 'FUTURES') {
    const fr = input.derivatives?.fundingRate ?? null;
    if (fr === null) riskNotes.push('FUNDING_UNKNOWN');
    else if (fr > CRYPTO_RISK_GATE.fundingExtremeRate) riskReasons.push(`FUNDING_EXTREME_LONG_CROWDED:${fr}`);
    else if (fr < -CRYPTO_RISK_GATE.fundingExtremeRate) riskNotes.push(`FUNDING_EXTREME_NEGATIVE:${fr}`);
    riskNotes.push('LIQUIDATION_DATA_UNKNOWN(Bitget 공개 REST 미제공 — 0 아님)');
  }
  const riskBlocked = riskReasons.length > 0;

  const ctx: StrategyContext = {
    market, symbol, asof, d1, h4, h1, m15, m5,
    flow15m: flow15, flow5m: input.flows ?? [],
    orderbook: ob, derivatives: input.derivatives,
    risk: { blocked: riskBlocked, reasons: riskReasons, notes: riskNotes },
  };
  const evalA = evaluateTypeA(ctx);
  const evalB = evaluateTypeB(ctx);

  const strategies: Partial<Record<CryptoStrategyType, StrategyOutcome>> = {};
  const signals: CryptoSignalRecord[] = [];

  const decide = (evaluation: StrategyEvaluation): StrategyOutcome => {
    if (liqStatus !== 'PASS') return { outcome: 'BLOCKED_REQUIRED', blockedReasons: [`LIQUIDITY_${liqStatus}`, ...liquidityReasons], evaluation };
    if (dataStatus === 'DATA_INCOMPLETE') return { outcome: 'DATA_INCOMPLETE', blockedReasons: [...missing], evaluation };
    if (evaluation.vetoReason) return { outcome: 'VETO', blockedReasons: [evaluation.vetoReason], evaluation };
    if (!evaluation.requiredAllPassed) {
      return { outcome: 'BLOCKED_REQUIRED', blockedReasons: [...evaluation.failedRequired, ...evaluation.unknownRequired.map((id) => `${id}:UNKNOWN`)], evaluation };
    }
    const minConfirms = CRYPTO_STRATEGY_PARAMS[evaluation.strategy].minConfirms;
    if (evaluation.confirmPassedCount < minConfirms) {
      return { outcome: 'BLOCKED_CONFIRM', blockedReasons: [`CONFIRMS_${evaluation.confirmPassedCount}_LT_${minConfirms}`, ...evaluation.unknownConfirms.map((id) => `${id}:UNKNOWN`)], evaluation };
    }
    if (riskBlocked) return { outcome: 'BLOCKED_RISK', blockedReasons: [...riskReasons], evaluation };
    if (evaluation.score === null || evaluation.signalBarTime === null || evaluation.referencePrice === null || evaluation.invalidationPrice === null) {
      return { outcome: 'NO_BAR', blockedReasons: ['SIGNAL_FIELDS_INCOMPLETE'], evaluation };
    }
    const signal: CryptoSignalRecord = {
      signal_id: cryptoSignalId(market, symbol, evaluation.strategy, evaluation.signalBarTime),
      ledger_version: CRYPTO_LEDGER_VERSION,
      spec_version: CRYPTO_SPEC_VERSION,
      params_version: CRYPTO_PARAMS_VERSION,
      gate_version: CRYPTO_GATE_VERSION,
      market, symbol, name: input.name ?? symbol,
      strategy_type: evaluation.strategy,
      strategy_version: evaluation.strategyVersion,
      direction: evaluation.direction === 'SHORT' ? 'SHORT' : 'LONG',
      direction_basis: evaluation.directionBasis,
      timeframe: '15m', higher_timeframes: ['4H', '60m'],
      bar_time: evaluation.signalBarTime,
      bar_time_kst: isoKst(evaluation.signalBarTime),
      bar_close_time: evaluation.signalBarCloseTime ?? evaluation.signalBarTime + CRYPTO_TF_MS['15m'],
      detected_at: new Date(asof).toISOString(),
      detected_at_kst: isoKst(asof),
      reference_price: evaluation.referencePrice,
      score: evaluation.score,
      score_basis: evaluation.scoreBasis,
      required_results: evaluation.required,
      confirm_results: evaluation.confirms,
      data_completeness: completeness,
      risk_verdict: { blocked: false, reasons: [], notes: riskNotes, gate_version: CRYPTO_RISK_GATE.version },
      invalidation_price: evaluation.invalidationPrice,
      invalidation_summary: evaluation.invalidationSummary,
      exit_policy_version: evaluation.exitPolicyVersion,
      liquidity_metrics: input.entry?.liquidity?.metrics ?? {},
      created_at: new Date(asof).toISOString(),
    };
    signals.push(signal);
    return { outcome: 'SIGNAL', blockedReasons: [], evaluation };
  };

  strategies.TYPE_A = decide(evalA);
  strategies.TYPE_B = decide(evalB);

  return {
    market, symbol, name: input.name ?? symbol, asof,
    liquidityStatus: liqStatus, liquidityReasons,
    dataStatus, dataMissing: missing, dataCompleteness: completeness,
    risk: { blocked: riskBlocked, reasons: riskReasons, notes: riskNotes },
    strategies, signals,
  };
}

export interface CryptoScanSummary {
  market: CryptoMarket;
  asof: number;
  universeEvaluated: number;
  liquidityPassed: number;
  scanned: number;
  dataIncomplete: number;
  signalsCreated: number;
  byStrategy: Record<CryptoStrategyType, { signals: number; blockedRequired: number; blockedConfirm: number; blockedRisk: number; veto: number; dataIncomplete: number }>;
  signals: CryptoSignalRecord[];
  incompleteSymbols: { symbol: string; missing: string[] }[];
  liquidityBlockedSkips: number;
  nonCryptoSkipped: number;
  nonCryptoClasses: Record<string, number>;
  errors: { symbol: string; error: string }[];
}

export async function readCryptoSignals(stateDir: string): Promise<{ records: CryptoSignalRecord[]; corruptLines: number }> {
  const file = path.join(stateDir, 'signals.jsonl');
  let raw: string;
  try { raw = await fsp.readFile(file, 'utf8'); } catch { return { records: [], corruptLines: 0 }; }
  const records: CryptoSignalRecord[] = [];
  let corruptLines = 0;
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try { records.push(JSON.parse(t) as CryptoSignalRecord); } catch { corruptLines += 1; }
  }
  return { records, corruptLines };
}

export async function appendCryptoSignalsOnce(stateDir: string, signals: readonly CryptoSignalRecord[]): Promise<CryptoSignalRecord[]> {
  if (!signals.length) return [];
  const existing = new Set((await readCryptoSignals(stateDir)).records.map((r) => r.signal_id));
  const fresh = signals.filter((s) => !existing.has(s.signal_id));
  if (!fresh.length) return [];
  await fsp.mkdir(stateDir, { recursive: true });
  await fsp.appendFile(path.join(stateDir, 'signals.jsonl'), fresh.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');
  return fresh;
}

/** 유니버스(유동성 PASS) 전체 스캔. 파일에서 데이터를 읽어 TYPE A/B 를 평가하고 신호를 원장에 남긴다. */
export async function scanCryptoMarket(options: {
  market: CryptoMarket; nowMs: number; dataRoot: string; stateDir?: string; persist?: boolean; symbolLimit?: number;
}): Promise<CryptoScanSummary> {
  const { market, nowMs, dataRoot } = options;
  const stateDir = options.stateDir ?? resolveCryptoStateDir();
  const persist = options.persist !== false;
  const universe = await readCryptoUniverse(dataRoot);
  const marketSnap = universe?.markets?.[market];
  const entries = (marketSnap?.entries ?? []);
  const obFile = await readCryptoOrderbooks(dataRoot);
  const passed = entries.filter((e) => e.liquidity?.status === 'PASS');
  // 코인 전략은 승인된 암호화폐 계약만 실행한다. RWA·스테이블코인은 평가(유동성)만 하고 전략에서 제외한다.
  const nonCryptoPassed = passed.filter((e) => (e.contractClass ?? 'CRYPTO') !== 'CRYPTO');
  const cryptoPassed = passed.filter((e) => (e.contractClass ?? 'CRYPTO') === 'CRYPTO');
  const nonCryptoClasses: Record<string, number> = {};
  for (const e of nonCryptoPassed) {
    const cls = e.contractClass ?? 'UNKNOWN';
    nonCryptoClasses[cls] = (nonCryptoClasses[cls] ?? 0) + 1;
  }
  const targets = options.symbolLimit ? cryptoPassed.slice(0, options.symbolLimit) : cryptoPassed;
  const byStrategy: CryptoScanSummary['byStrategy'] = {
    TYPE_A: { signals: 0, blockedRequired: 0, blockedConfirm: 0, blockedRisk: 0, veto: 0, dataIncomplete: 0 },
    TYPE_B: { signals: 0, blockedRequired: 0, blockedConfirm: 0, blockedRisk: 0, veto: 0, dataIncomplete: 0 },
  };
  const signals: CryptoSignalRecord[] = [];
  const incompleteSymbols: { symbol: string; missing: string[] }[] = [];
  const errors: { symbol: string; error: string }[] = [];
  let dataIncomplete = 0;

  for (const entry of targets) {
    try {
      const [d1, h4, h1, m15, m5, flows] = await Promise.all([
        readCryptoCandles(dataRoot, market, entry.symbol, '1D'),
        readCryptoCandles(dataRoot, market, entry.symbol, '4H'),
        readCryptoCandles(dataRoot, market, entry.symbol, '60m'),
        readCryptoCandles(dataRoot, market, entry.symbol, '15m'),
        readCryptoCandles(dataRoot, market, entry.symbol, '5m'),
        readCryptoFlows(dataRoot, market, entry.symbol),
      ]);
      const derivatives = market === 'FUTURES' ? await readCryptoDerivatives(dataRoot, market, entry.symbol) : null;
      const result = evaluateCryptoSymbol({
        market, symbol: entry.symbol, name: entry.name, asof: nowMs, dataRoot, entry,
        orderbook: obFile?.entries?.[market]?.[entry.symbol] ?? null,
        derivatives, candles: { d1, h4, h1, m15, m5 }, flows,
      });
      if (result.dataStatus === 'DATA_INCOMPLETE') { dataIncomplete += 1; incompleteSymbols.push({ symbol: entry.symbol, missing: result.dataMissing }); }
      for (const strategy of ['TYPE_A', 'TYPE_B'] as CryptoStrategyType[]) {
        const outcome = result.strategies[strategy];
        if (!outcome) continue;
        if (outcome.outcome === 'SIGNAL') byStrategy[strategy].signals += 1;
        else if (outcome.outcome === 'BLOCKED_REQUIRED') byStrategy[strategy].blockedRequired += 1;
        else if (outcome.outcome === 'BLOCKED_CONFIRM') byStrategy[strategy].blockedConfirm += 1;
        else if (outcome.outcome === 'BLOCKED_RISK') byStrategy[strategy].blockedRisk += 1;
        else if (outcome.outcome === 'VETO') byStrategy[strategy].veto += 1;
        else if (outcome.outcome === 'DATA_INCOMPLETE') byStrategy[strategy].dataIncomplete += 1;
      }
      signals.push(...result.signals);
    } catch (error) {
      errors.push({ symbol: entry.symbol, error: error instanceof Error ? error.message.slice(0, 100) : 'SCAN_FAILED' });
    }
  }

  let created: CryptoSignalRecord[] = [];
  if (persist) {
    created = await appendCryptoSignalsOnce(stateDir, signals);
    const incompleteFile = path.join(stateDir, 'incomplete.jsonl');
    await fsp.mkdir(stateDir, { recursive: true });
    await fsp.appendFile(incompleteFile, `${JSON.stringify({
      at: new Date(nowMs).toISOString(), market, dataIncomplete,
      symbols: incompleteSymbols.slice(0, 200),
    })}\n`, 'utf8');
  }

  return {
    market, asof: nowMs,
    universeEvaluated: entries.length,
    liquidityPassed: passed.length,
    scanned: targets.length,
    dataIncomplete,
    signalsCreated: created.length,
    byStrategy,
    signals: created,
    incompleteSymbols: incompleteSymbols.slice(0, 50),
    liquidityBlockedSkips: entries.length - passed.length,
    nonCryptoSkipped: nonCryptoPassed.length,
    nonCryptoClasses,
    errors,
  };
}

export const STRATEGY_VERSION_BY_TYPE: Record<CryptoStrategyType, string> = {
  TYPE_A: TYPE_A_STRATEGY_VERSION,
  TYPE_B: TYPE_B_STRATEGY_VERSION,
};
