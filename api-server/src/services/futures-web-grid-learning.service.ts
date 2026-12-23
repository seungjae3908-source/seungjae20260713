/**
 * 코인선물 거미줄 자동매매 학습 데이터(1단계) — 진입·청산 스냅샷을 한 레코드로 축적한다.
 *
 * 목적: AI 13인 판단(확신도·추세유형·근거)과 시장 지표, 실제 결과(손익·보유시간·청산사유)를
 * 연결해 두어 이후 확신도 캘리브레이션·패턴 회피·파라미터 재검증에 쓸 수 있게 한다.
 * 원칙: 저장 실패가 매매 루프를 막지 않는다(best-effort). 값이 없으면 null 로 둔다(지어내지 않음).
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { webGridDataDir } from './futures-web-grid-store';
import type { GridPosition, WebGridRiskState } from './futures-web-grid-engine';
import { readPipelineRuns, type AgentPipelineRun } from './futures-web-grid-agent-pipeline';

export const LEARNING_RECORDS_FILE = 'learning_records.json';
/** 학습 정책 변경 이력(append-only) — 기준이 바뀐 시점·근거를 남긴다. */
export const POLICY_CHANGES_FILE = 'policy_changes.json';
export const POLICY_CHANGES_MAX = 300;
/** 보유 중 가격 최고·최저 추적 파일 — MFE/MAE 계산용(작은 파일, 틱마다 갱신). */
export const POSITION_EXTREMES_FILE = 'position_extremes.json';
export const LEARNING_MAX_RECORDS = 5000;

export type WebGridLearningRecord = {
  /** 포지션 id — 진입/청산이 같은 레코드를 갱신한다. */
  id: string;
  mode: 'paper' | 'live';
  symbol: string;
  side: 'long' | 'short';
  gridType: string | null;
  status: 'open' | 'closed';
  openedAt: string;
  closedAt: string | null;
  holdMinutes: number | null;
  leverage: number;
  slotCount: number;
  marginUsdt: number;
  averageEntryPrice: number;
  exitPrice: number | null;
  exitReason: string | null;
  pnlUsdt: number | null;
  pnlPctMargin: number | null;
  signal: {
    id: string;
    source: string;
    decision: string | null;
    confidence: number | null;
    gridType: string | null;
    side: string | null;
    rationale: string | null;
    entryPrice: number | null;
    stopLoss: number | null;
    takeProfit: number | null;
    agentBiases?: Record<string, string | null>;
  } | null;
  market: {
    price: number | null;
    atrPct: number | null;
    change24hPct: number | null;
    btcChange24hPct: number | null;
    ema20: number | null;
    ema60: number | null;
    rsi14: number | null;
    macdHistogram: number | null;
    trend: string | null;
    high52w: number | null;
    low52w: number | null;
    fearGreedIndex: number | null;
    newsCount: number | null;
  } | null;
  /** 청산 시점의 AI 관리 판단(조기청산이면 action=CLOSE). */
  exitAi: {
    action: string | null;
    side: string | null;
    confidence: number | null;
    source: string | null;
    reason: string | null;
  } | null;
  /** 진입 시점 파생 피처(추세·이격·시간대 등) — 규칙 학습·필터 검증용(대표 지시 2026-12-19). */
  features?: {
    lane: 'crypto_futures';
    kstHour: number | null;
    ema20DistPct: number | null;
    ema60DistPct: number | null;
    rsiZone: 'overbought' | 'oversold' | 'neutral' | null;
    trend: string | null;
    atrPct: number | null;
    change24hPct: number | null;
    btcChange24hPct: number | null;
    gridType: string | null;
    /** 진입 시점 시장 레짐(risk_on/neutral/risk_off) — 레짐별 학습 표본 분리용. */
    marketRegime?: string | null;
  } | null;
  /** 보유 중 최대 유리/불리 폭(MFE/MAE) — 실제 가격 추적 샘플이 있을 때만 값이 있다(지어내지 않음). */
  excursions?: {
    maxPrice: number | null;
    minPrice: number | null;
    samples: number;
    mfePricePct: number | null;
    maePricePct: number | null;
    mfePctMargin: number | null;
    maePctMargin: number | null;
    mfeUsdt: number | null;
    maeUsdt: number | null;
  } | null;
  /** 비용(수수료·슬리피지) — 비용표 기준 추정치. 펀딩은 확인 불가 시 null. */
  costs?: {
    feeRatePct: number | null;
    slippagePct: number | null;
    feeUsdt: number | null;
    slippageUsdt: number | null;
    fundingUsdt: number | null;
    totalCostUsdt: number | null;
    netPnlUsdt: number | null;
  } | null;
  updatedAt: string;
};

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function str(value: unknown, max = 500): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

function asObj(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function agentBiases(run: AgentPipelineRun | null): Record<string, string | null> | undefined {
  if (!run) return undefined;
  const pick = (key: string, field: string) => str(asObj((run as unknown as Record<string, unknown>)[key])?.[field], 60);
  return {
    taro: pick('taro_json', 'bias'),
    diana: pick('diana_json', 'bias'),
    nova: pick('nova_json', 'bias'),
    vibe: pick('vibe_json', 'bias'),
    bull: pick('bull_json', 'stance') ?? pick('bull_json', 'bias'),
    bear: pick('bear_json', 'stance') ?? pick('bear_json', 'bias'),
    ace: pick('ace_json', 'decision'),
    risky: pick('risky_json', 'verdict') ?? pick('risky_json', 'stance'),
    safe: pick('safe_json', 'verdict') ?? pick('safe_json', 'stance'),
    neutral: pick('neutral_json', 'verdict') ?? pick('neutral_json', 'stance'),
    pm: pick('pm_json', 'decision') ?? pick('pm_json', 'approval') ?? pick('pm_json', 'verdict'),
  };
}

function readRecords(dir: string): WebGridLearningRecord[] {
  try {
    const raw = JSON.parse(readFileSync(path.join(dir, LEARNING_RECORDS_FILE), 'utf-8'));
    return Array.isArray(raw) ? raw as WebGridLearningRecord[] : [];
  } catch {
    return [];
  }
}

function writeRecords(records: WebGridLearningRecord[], dir: string): void {
  try {
    mkdirSync(dir, { recursive: true });
    const trimmed = records.length > LEARNING_MAX_RECORDS
      ? records.slice(records.length - LEARNING_MAX_RECORDS)
      : records;
    const file = path.join(dir, LEARNING_RECORDS_FILE);
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(trimmed, null, 2), 'utf-8');
    renameSync(tmp, file);
  } catch (error) {
    console.warn('[futures-web-grid] learning write failed', error instanceof Error ? error.message : 'UNKNOWN');
  }
}

export function readWebGridLearningRecords(dir = webGridDataDir()): WebGridLearningRecord[] {
  return readRecords(dir);
}

function upsertRecord(record: WebGridLearningRecord, dir: string): void {
  const records = readRecords(dir);
  const index = records.findIndex((row) => row.id === record.id);
  if (index >= 0) records[index] = record;
  else records.push(record);
  writeRecords(records, dir);
}

type PositionExtreme = { max: number; min: number; samples: number; updatedAt: string };

function extremesPath(dir: string): string { return path.join(dir, POSITION_EXTREMES_FILE); }

function readExtremeMap(dir: string): Record<string, PositionExtreme> {
  try {
    const raw = JSON.parse(readFileSync(extremesPath(dir), 'utf-8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, PositionExtreme> : {};
  } catch {
    return {};
  }
}

function writeExtremeMap(map: Record<string, PositionExtreme>, dir: string): void {
  try {
    mkdirSync(dir, { recursive: true });
    const file = extremesPath(dir);
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(map), 'utf-8');
    renameSync(tmp, file);
  } catch { /* best-effort — 추적 실패가 매매를 막지 않는다 */ }
}

/** 보유 포지션의 가격 최고·최저를 틱마다 갱신한다(MFE/MAE 원천 데이터). */
export function trackWebGridPositionExtreme(input: { id: string; price: number; dir?: string }): void {
  if (!input.id || !Number.isFinite(input.price) || input.price <= 0) return;
  try {
    const dir = input.dir ?? webGridDataDir();
    const map = readExtremeMap(dir);
    const prev = map[input.id];
    // 이미 기록된 고가·저가 범위 안이면 파일 쓰기를 건너뛴다(틱마다 쓰기 최소화).
    if (prev && input.price <= prev.max && input.price >= prev.min) return;
    const nowIso = new Date().toISOString();
    map[input.id] = prev
      ? { max: Math.max(prev.max, input.price), min: Math.min(prev.min, input.price), samples: prev.samples + 1, updatedAt: nowIso }
      : { max: input.price, min: input.price, samples: 1, updatedAt: nowIso };
    // 오래된(3일 이상) 추적 항목은 정리해 파일이 무한히 커지지 않게 한다.
    const cutoff = Date.now() - 3 * 86_400_000;
    for (const [key, row] of Object.entries(map)) {
      const ms = Date.parse(row.updatedAt);
      if (Number.isFinite(ms) && ms < cutoff) delete map[key];
    }
    writeExtremeMap(map, dir);
  } catch { /* ignore */ }
}

/** 보유 중 추적된 가격 극단을 읽기 전용으로 돌려준다(트레일링 스톱 판정용). */
export function readWebGridPositionExtreme(
  id: string,
  dir: string = webGridDataDir(),
): { max: number; min: number; samples: number; updatedAt: string } | null {
  try {
    return readExtremeMap(dir)[id] ?? null;
  } catch {
    return null;
  }
}

/** 청산 시 추적값을 꺼내고 항목을 정리한다. */
function takeExtreme(id: string, dir: string): PositionExtreme | null {
  try {
    const map = readExtremeMap(dir);
    const found = map[id] ?? null;
    if (found) {
      delete map[id];
      writeExtremeMap(map, dir);
    }
    return found;
  } catch { return null; }
}

function r2(value: number): number { return Math.round(value * 100) / 100; }
function r4(value: number): number { return Math.round(value * 10000) / 10000; }

function entryFeaturesOf(
  market: WebGridLearningRecord['market'],
  position: Pick<GridPosition, 'openedAt' | 'gridType'>,
  marketRegime: string | null = null,
): WebGridLearningRecord['features'] {
  if (!market) return null;
  const price = market.price;
  const dist = (value: number | null) => (value != null && price != null && price > 0 ? r2(((price - value) / price) * 100) : null);
  const openedMs = Date.parse(position.openedAt);
  const kstHour = Number.isFinite(openedMs) ? new Date(openedMs + 9 * 3600_000).getUTCHours() : null;
  const rsiZone = market.rsi14 == null ? null : market.rsi14 >= 70 ? 'overbought' : market.rsi14 <= 30 ? 'oversold' : 'neutral';
  return {
    lane: 'crypto_futures',
    kstHour,
    ema20DistPct: dist(market.ema20),
    ema60DistPct: dist(market.ema60),
    rsiZone,
    trend: market.trend,
    atrPct: market.atrPct,
    change24hPct: market.change24hPct,
    btcChange24hPct: market.btcChange24hPct,
    gridType: position.gridType ?? null,
    marketRegime: str(marketRegime, 20),
  };
}

/** 진입 시점 스냅샷 기록 — AI 13인 판단·시장 지표·진입 조건을 남긴다. */
export function recordWebGridLearningEntry(input: {
  position: GridPosition;
  signal: {
    signalId: string;
    source: string;
    decision?: string | null;
    confidence?: number | null;
    gridType?: string | null;
    side?: string | null;
  };
  pipelineRun?: AgentPipelineRun | null;
  btcChange24hPct?: number | null;
  /** 진입 시점 시장 레짐(risk_on/neutral/risk_off). */
  marketRegime?: string | null;
  dir?: string;
  nowMs?: number;
}): void {
  try {
    const { position, signal } = input;
    const dir = input.dir ?? webGridDataDir();
    const run = input.pipelineRun ?? null;
    const ctx = run?.market_context ?? null;
    const existing = readRecords(dir).find((row) => row.id === position.id);
    const record: WebGridLearningRecord = existing ?? {
      id: position.id,
      mode: position.mode,
      symbol: position.symbol,
      side: position.side,
      gridType: position.gridType ?? null,
      status: 'open',
      openedAt: position.openedAt,
      closedAt: null,
      holdMinutes: null,
      leverage: position.leverage,
      slotCount: position.entries.length,
      marginUsdt: position.marginUsdt,
      averageEntryPrice: position.averageEntryPrice,
      exitPrice: null,
      exitReason: null,
      pnlUsdt: null,
      pnlPctMargin: null,
      signal: null,
      market: null,
      exitAi: null,
      updatedAt: new Date(input.nowMs ?? Date.now()).toISOString(),
    };
    record.signal = {
      id: signal.signalId,
      source: signal.source,
      decision: str(signal.decision, 20) ?? run?.final_decision ?? null,
      confidence: num(signal.confidence) ?? run?.confidence ?? null,
      gridType: str(signal.gridType, 20) ?? run?.grid_type ?? null,
      side: str(signal.side, 10) ?? position.side,
      rationale: str(run?.rationale),
      entryPrice: num(run?.entry_price),
      stopLoss: num(run?.stop_loss),
      takeProfit: num(run?.take_profit),
      agentBiases: agentBiases(run),
    };
    record.market = {
      price: ctx?.price ?? position.averageEntryPrice,
      atrPct: num(ctx?.atrPct),
      change24hPct: num(ctx?.change24hPct),
      btcChange24hPct: num(input.btcChange24hPct),
      ema20: num(ctx?.indicators?.ema20),
      ema60: num(ctx?.indicators?.ema60),
      rsi14: num(ctx?.indicators?.rsi14),
      macdHistogram: num(ctx?.indicators?.macdHistogram),
      trend: str(ctx?.indicators?.trend, 20),
      high52w: num(ctx?.indicators?.high52w),
      low52w: num(ctx?.indicators?.low52w),
      fearGreedIndex: num(ctx?.sentiment?.fearGreedIndex),
      newsCount: typeof ctx?.newsCount === 'number' ? ctx.newsCount : null,
    };
    record.features = entryFeaturesOf(record.market, position, input.marketRegime ?? null);
    record.updatedAt = new Date(input.nowMs ?? Date.now()).toISOString();
    upsertRecord(record, dir);
  } catch (error) {
    console.warn('[futures-web-grid] learning entry failed', error instanceof Error ? error.message : 'UNKNOWN');
  }
}

/** 청산 시점 결과 기록 — 기존 진입 스냅샷에 결과·청산사유·AI 관리 판단을 붙인다. */
export function recordWebGridLearningExit(input: {
  position: GridPosition;
  exitPrice: number;
  exitReason: string;
  pnlUsdt: number | null;
  exitAi?: { action?: string | null; side?: string | null; confidence?: number | null; source?: string | null; reason?: string | null } | null;
  /** 비용표(수수료·슬리피지 %) — 비용 추정치 계산에 쓴다. */
  config?: { feeRatePct: number; slippagePct: number } | null;
  dir?: string;
  nowMs?: number;
}): void {
  try {
    const { position } = input;
    const dir = input.dir ?? webGridDataDir();
    const nowMs = input.nowMs ?? Date.now();
    const records = readRecords(dir);
    const existing = records.find((row) => row.id === position.id);
    // 기능 도입 이전에 진입한 포지션도 청산 시 진입 신호 스냅샷을 최대한 채운다.
    const fallbackRun = existing?.signal ? null : (() => {
      try { return readPipelineRuns(dir).find((row) => row.id === position.signalId) ?? null; } catch { return null; }
    })();
    const base: WebGridLearningRecord = existing ?? {
      id: position.id,
      mode: position.mode,
      symbol: position.symbol,
      side: position.side,
      gridType: position.gridType ?? null,
      status: 'open',
      openedAt: position.openedAt,
      closedAt: null,
      holdMinutes: null,
      leverage: position.leverage,
      slotCount: position.entries.length,
      marginUsdt: position.marginUsdt,
      averageEntryPrice: position.averageEntryPrice,
      exitPrice: null,
      exitReason: null,
      pnlUsdt: null,
      pnlPctMargin: null,
      signal: null,
      market: null,
      exitAi: null,
      updatedAt: new Date(nowMs).toISOString(),
    };
    if (!base.signal && fallbackRun) {
      const ctx = fallbackRun.market_context ?? null;
      base.signal = {
        id: fallbackRun.id,
        source: fallbackRun.source === 'rule_fallback' ? 'pipeline:rule_fallback' : 'pipeline:ai13',
        decision: fallbackRun.final_decision ?? null,
        confidence: num(fallbackRun.confidence),
        gridType: fallbackRun.grid_type ?? null,
        side: position.side,
        rationale: str(fallbackRun.rationale),
        entryPrice: num(fallbackRun.entry_price),
        stopLoss: num(fallbackRun.stop_loss),
        takeProfit: num(fallbackRun.take_profit),
        agentBiases: agentBiases(fallbackRun),
      };
      if (!base.market && ctx) {
        base.market = {
          price: ctx.price ?? position.averageEntryPrice,
          atrPct: num(ctx.atrPct),
          change24hPct: num(ctx.change24hPct),
          btcChange24hPct: null,
          ema20: num(ctx.indicators?.ema20),
          ema60: num(ctx.indicators?.ema60),
          rsi14: num(ctx.indicators?.rsi14),
          macdHistogram: num(ctx.indicators?.macdHistogram),
          trend: str(ctx.indicators?.trend, 20),
          high52w: num(ctx.indicators?.high52w),
          low52w: num(ctx.indicators?.low52w),
          fearGreedIndex: num(ctx.sentiment?.fearGreedIndex),
          newsCount: null,
        };
      }
    }
    const openedMs = Date.parse(position.openedAt);
    base.status = 'closed';
    base.closedAt = new Date(nowMs).toISOString();
    base.holdMinutes = Number.isFinite(openedMs) ? Math.max(0, Math.round((nowMs - openedMs) / 60_000)) : null;
    base.slotCount = position.entries.length;
    base.averageEntryPrice = position.averageEntryPrice;
    base.marginUsdt = position.marginUsdt;
    base.exitPrice = input.exitPrice;
    base.exitReason = input.exitReason;
    base.pnlUsdt = input.pnlUsdt;
    base.pnlPctMargin = input.pnlUsdt != null && position.marginUsdt > 0
      ? Math.round((input.pnlUsdt / position.marginUsdt) * 1000) / 10
      : null;
    base.exitAi = input.exitAi ? {
      action: str(input.exitAi.action, 20),
      side: str(input.exitAi.side, 10),
      confidence: num(input.exitAi.confidence),
      source: str(input.exitAi.source, 60),
      reason: str(input.exitAi.reason, 400),
    } : null;
    if (!base.features) base.features = entryFeaturesOf(base.market, position);

    // MFE/MAE — 보유 중 실제로 추적한 가격 최고·최저가 있을 때만 계산한다(없으면 null).
    const extreme = takeExtreme(position.id, dir);
    const entryPx = position.averageEntryPrice;
    const sign = position.side === 'long' ? 1 : -1;
    if (extreme && entryPx > 0) {
      const maxPrice = Math.max(extreme.max, input.exitPrice);
      const minPrice = Math.min(extreme.min, input.exitPrice);
      const favorablePrice = position.side === 'long' ? maxPrice : minPrice;
      const adversePrice = position.side === 'long' ? minPrice : maxPrice;
      const mfePricePct = sign * ((favorablePrice - entryPx) / entryPx) * 100;
      const maePricePct = sign * ((adversePrice - entryPx) / entryPx) * 100;
      const mfePctMargin = mfePricePct * position.leverage;
      const maePctMargin = maePricePct * position.leverage;
      base.excursions = {
        maxPrice, minPrice, samples: extreme.samples,
        mfePricePct: r4(mfePricePct), maePricePct: r4(maePricePct),
        mfePctMargin: r2(mfePctMargin), maePctMargin: r2(maePctMargin),
        mfeUsdt: r4((position.marginUsdt * mfePctMargin) / 100),
        maeUsdt: r4((position.marginUsdt * maePctMargin) / 100),
      };
    } else {
      base.excursions = null;
    }

    // 비용(수수료·슬리피지) — 왕복(진입+청산) 기준 추정. 펀딩은 확인 불가라 null.
    const feeRatePct = num(input.config?.feeRatePct);
    const slippagePct = num(input.config?.slippagePct);
    const notional = entryPx * position.quantity;
    base.costs = {
      feeRatePct,
      slippagePct,
      feeUsdt: feeRatePct != null && notional > 0 ? r4(notional * (feeRatePct / 100) * 2) : null,
      slippageUsdt: slippagePct != null && notional > 0 ? r4(notional * (slippagePct / 100) * 2) : null,
      fundingUsdt: null,
      totalCostUsdt: (feeRatePct != null || slippagePct != null) && notional > 0
        ? r4(notional * (((feeRatePct ?? 0) + (slippagePct ?? 0)) / 100) * 2)
        : null,
      netPnlUsdt: input.pnlUsdt,
    };
    base.updatedAt = new Date(nowMs).toISOString();
    if (existing) records[records.indexOf(existing)] = base;
    else records.push(base);
    writeRecords(records, dir);
  } catch (error) {
    console.warn('[futures-web-grid] learning exit failed', error instanceof Error ? error.message : 'UNKNOWN');
  }
}

export type WebGridAiCloseStats = {
  samples: number;
  wins: number;
  losses: number;
  winRatePct: number | null;
  avgPnlUsdt: number | null;
  avgHoldMinutes: number | null;
  totalPnlUsdt: number;
};

/** AI 조기청산(ai_close/ai_reversal) 성과만 따로 집계 — 청산 기준 캘리브레이션 근거. */
export function summarizeWebGridAiCloses(records: readonly WebGridLearningRecord[]): WebGridAiCloseStats {
  const rows = records.filter((row) => row.status === 'closed'
    && (row.exitReason === 'ai_close' || row.exitReason === 'ai_reversal'));
  const wins = rows.filter((row) => (row.pnlUsdt ?? 0) > 0).length;
  const losses = rows.filter((row) => (row.pnlUsdt ?? 0) < 0).length;
  const totalPnlUsdt = Math.round(rows.reduce((sum, row) => sum + (row.pnlUsdt ?? 0), 0) * 100) / 100;
  const holds = rows.map((row) => row.holdMinutes).filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  return {
    samples: rows.length,
    wins,
    losses,
    winRatePct: rows.length > 0 ? Math.round((wins / rows.length) * 1000) / 10 : null,
    avgPnlUsdt: rows.length > 0 ? Math.round((totalPnlUsdt / rows.length) * 100) / 100 : null,
    avgHoldMinutes: holds.length > 0 ? Math.round((holds.reduce((a, b) => a + b, 0) / holds.length) * 10) / 10 : null,
    totalPnlUsdt,
  };
}

export type WebGridAiClosePolicy = {
  minCloseConfidence: number;
  minHoldMinutes: number;
  samples: number;
  winRatePct: number | null;
  avgPnlUsdt: number | null;
  note: string;
};

export const WEB_GRID_AI_CLOSE_BASE_CONFIDENCE = 75;
export const WEB_GRID_AI_CLOSE_BASE_MIN_HOLD_MINUTES = 5;

/**
 * AI 학습 기록으로 조기청산 기준을 조정한다.
 * - AI 청산이 실제로 손실을 내면(표본 5+, 승률 45% 미만 또는 평균손익 음수) 확신도·최소보유 기준을 올린다.
 * - 반대로 충분한 표본에서 성과가 좋으면(표본 10+, 승률 55%+, 평균 플러스) 기준을 조금 완화한다.
 * 표본이 부족하면 기본값(확신도 75+, 보유 5분+)을 유지한다(과적합 방지).
 */
export function deriveWebGridAiClosePolicy(records: readonly WebGridLearningRecord[]): WebGridAiClosePolicy {
  const stats = summarizeWebGridAiCloses(records);
  let minCloseConfidence = WEB_GRID_AI_CLOSE_BASE_CONFIDENCE;
  let minHoldMinutes = WEB_GRID_AI_CLOSE_BASE_MIN_HOLD_MINUTES;
  let note = `기본 기준(확신도 ${minCloseConfidence}+, 보유 ${minHoldMinutes}분+)`;
  if (stats.samples >= 5 && ((stats.winRatePct ?? 100) < 45 || (stats.avgPnlUsdt ?? 0) < 0)) {
    minCloseConfidence = 80;
    minHoldMinutes = 30;
    note = `AI 조기청산 ${stats.samples}건 승률 ${stats.winRatePct}%·평균 ${stats.avgPnlUsdt}USDT — 기준 상향(${minCloseConfidence}+, ${minHoldMinutes}분+)`;
  }
  // 승률이 35% 미만이면 평균손익이 플러스여도(소수 큰 익절이 평균을 가린 경우) 기준을 강하게 올린다.
  // 실측(2026-12-20): AI 조기청산 12건 0승·중간보유 50분 vs 규칙 익절 승리 거래 중간보유 약 3시간.
  // 강한 상향 구간에서는 최소보유를 60분으로 올려 추세가 무르익기 전 청산을 막는다.
  if (stats.samples >= 10 && (stats.winRatePct ?? 100) < 35) {
    minCloseConfidence = 85;
    minHoldMinutes = 60;
    note = `AI 조기청산 ${stats.samples}건 승률 ${stats.winRatePct}%·평균 ${stats.avgPnlUsdt}USDT — 강한 상향(${minCloseConfidence}+, ${minHoldMinutes}분+)`;
  }
  if (stats.samples >= 10 && (stats.winRatePct ?? 0) >= 55 && (stats.avgPnlUsdt ?? 0) > 0) {
    minCloseConfidence = 70;
    minHoldMinutes = WEB_GRID_AI_CLOSE_BASE_MIN_HOLD_MINUTES;
    note = `AI 조기청산 ${stats.samples}건 승률 ${stats.winRatePct}%·평균 ${stats.avgPnlUsdt}USDT — 기준 완화(${minCloseConfidence}+, ${minHoldMinutes}분+)`;
  }
  return {
    minCloseConfidence, minHoldMinutes,
    samples: stats.samples, winRatePct: stats.winRatePct, avgPnlUsdt: stats.avgPnlUsdt, note,
  };
}

export const WEB_GRID_ENTRY_BASE_CONFIDENCE = 70;

export type WebGridEntryPolicy = {
  minEntryConfidence: number;
  samples: number;
  lowBucketWinRatePct: number | null;
  lowBucketPnlUsdt: number;
  /** 규칙 폴백(pipeline:rule_fallback) 진입의 실적 표본·승률·합계. */
  fallbackSamples?: number;
  fallbackWinRatePct?: number | null;
  fallbackPnlUsdt?: number;
  /** 규칙 폴백 진입이 반복 손실이면 true — 런타임이 폴백 진입을 차단한다. */
  fallbackBlocked?: boolean;
  /** 피처 기반 진입 필터(2026-12-21): KST 20~23시·RSI neutral 구간 표본·성과·차단 판정. */
  featureSamples?: number;
  lateNightSamples?: number;
  lateNightWinRatePct?: number | null;
  lateNightPnlUsdt?: number;
  lateNightBlocked?: boolean;
  rsiNeutralSamples?: number;
  rsiNeutralWinRatePct?: number | null;
  rsiNeutralPnlUsdt?: number;
  rsiNeutralBlocked?: boolean;
  /** paper 완화(70~79) 구간 표본 추적: 목표 표본 수, 현재 표본 수, 승률, 합계 손익. */
  paperLowBucketTarget?: number;
  paperLowBucketSamples?: number;
  paperLowBucketWinRatePct?: number | null;
  paperLowBucketPnlUsdt?: number;
  /** paper 완화 구간 표본이 목표치에 도달해 live 기준 재조정 검토가 가능한 상태. */
  paperLowBucketReady?: boolean;
  /** paper shadow 검증 판정 — 표본 부족 / 완화 근거 있음 / 완화 근거 없음. */
  paperLowBucketVerdict?: 'INSUFFICIENT' | 'PAPER_SUPPORTS_LOWER_LIVE' | 'PAPER_DOES_NOT_SUPPORT_LOWER_LIVE';
  /** paper 검증으로 권고하는 live 최소 확신도(자동 적용 아님 — 운영 판단용). */
  paperRecommendedLiveConfidence?: number | null;
  note: string;
};

/** paper 70~79 완화 구간 표본 목표 수 — 도달하면 live 확신도 기준을 재조정한다. */
export const WEB_GRID_PAPER_LOW_BUCKET_TARGET = 20;

/** 피처 기반 진입 필터 기준(KST 20~23시 야간, RSI neutral) — 표본 미달 시 적용하지 않는다. */
export const WEB_GRID_LATE_NIGHT_KST_HOURS = [20, 21, 22, 23] as const;
export const WEB_GRID_LATE_NIGHT_MIN_SAMPLES = 10;
export const WEB_GRID_RSI_NEUTRAL_MIN_SAMPLES = 30;

/**
 * AI 13인 진입 신호의 최소 확신도 기준을 학습 기록으로 조정한다.
 * - 저확신(70~79) 구간이 표본 8건 이상에서 승률 25% 미만 또는 합계 손실이면 최소 80으로 올린다.
 * - 중확신(80~84) 구간도 표본 8건 이상에서 승률 30% 미만 또는 합계 손실이면 최소 85로 올린다.
 * 표본이 부족하면 기본값 70을 유지한다(과적합 방지).
 */
export function deriveWebGridEntryPolicy(records: readonly WebGridLearningRecord[]): WebGridEntryPolicy {
  const aiRows = records.filter((row) => row.status === 'closed'
    && (row.signal?.source ?? '') === 'pipeline:ai13'
    && typeof row.signal?.confidence === 'number' && Number.isFinite(row.signal.confidence));
  // live 확신도 기준은 live 표본만으로 산정한다(paper 완화 구간 표본이 live 기준을 오염시키지 않도록 분리).
  const rows = aiRows.filter((row) => row.mode !== 'paper');
  const statsOfRows = (list: readonly WebGridLearningRecord[]) => {
    const wins = list.filter((row) => (row.pnlUsdt ?? 0) > 0).length;
    return {
      count: list.length,
      winRatePct: list.length > 0 ? Math.round((wins / list.length) * 1000) / 10 : null,
      pnlUsdt: Math.round(list.reduce((sum, row) => sum + (row.pnlUsdt ?? 0), 0) * 100) / 100,
    };
  };
  const bucket = (min: number, max: number) => {
    const list = rows.filter((row) => (row.signal?.confidence ?? 0) >= min && (row.signal?.confidence ?? 0) < max);
    return statsOfRows(list);
  };
  const low = bucket(70, 80);
  const mid = bucket(80, 85);
  // paper 완화(70~79) 구간 표본은 별도로 누적해 목표치(20건) 도달 여부를 추적한다.
  const paperLow = statsOfRows(aiRows.filter((row) => row.mode === 'paper'
    && (row.signal?.confidence ?? 0) >= 70 && (row.signal?.confidence ?? 0) < 80));
  const paperLowBucketReady = paperLow.count >= WEB_GRID_PAPER_LOW_BUCKET_TARGET;
  let minEntryConfidence = WEB_GRID_ENTRY_BASE_CONFIDENCE;
  let note = `기본 기준(확신도 ${minEntryConfidence}+)`;
  if (low.count >= 8 && ((low.winRatePct ?? 100) < 25 || low.pnlUsdt < 0)) {
    minEntryConfidence = 80;
    note = `저확신(70~79) ${low.count}건 승률 ${low.winRatePct}%·합계 ${low.pnlUsdt}USDT — 진입 기준 80+로 상향`;
  }
  if (minEntryConfidence >= 80 && mid.count >= 8 && ((mid.winRatePct ?? 100) < 30 || mid.pnlUsdt < 0)) {
    minEntryConfidence = 85;
    note = `저확신·중확신 구간 부진(중확신 ${mid.count}건 승률 ${mid.winRatePct}%·합계 ${mid.pnlUsdt}USDT) — 진입 기준 85+로 상향`;
  }
  // 규칙 폴백 진입도 별도 표본으로 추적한다 — 표본 5건 이상에서 승률 30% 미만 또는 합계 손실이면 차단.
  const fallbackRows = records.filter((row) => row.status === 'closed'
    && (row.signal?.source ?? '') === 'pipeline:rule_fallback');
  const fallbackWins = fallbackRows.filter((row) => (row.pnlUsdt ?? 0) > 0).length;
  const fallbackWinRatePct = fallbackRows.length > 0
    ? Math.round((fallbackWins / fallbackRows.length) * 1000) / 10 : null;
  const fallbackPnlUsdt = Math.round(fallbackRows.reduce((sum, row) => sum + (row.pnlUsdt ?? 0), 0) * 100) / 100;
  const fallbackBlocked = fallbackRows.length >= 5
    && ((fallbackWinRatePct ?? 100) < 30 || fallbackPnlUsdt < 0);
  if (fallbackBlocked) {
    note = `${note} · 규칙 폴백 ${fallbackRows.length}건 승률 ${fallbackWinRatePct}%·합계 ${fallbackPnlUsdt}USDT — 폴백 진입 차단`;
  }
  // 피처 기반 진입 필터 — 진입 시점 피처(시간대·RSI 구간)가 기록된 AI13 표본만 집계한다.
  // 2026-12-21 실측: KST 20~23시 23건 승률 0%·합계 -89.81, RSI neutral 46건 승률 19.6%·합계 -111.55.
  const featureRows = aiRows.filter((row) => row.features && row.features.kstHour != null);
  const lateNight = statsOfRows(featureRows.filter((row) =>
    (WEB_GRID_LATE_NIGHT_KST_HOURS as readonly number[]).includes(row.features?.kstHour as number)));
  const lateNightBlocked = lateNight.count >= WEB_GRID_LATE_NIGHT_MIN_SAMPLES
    && ((lateNight.winRatePct ?? 100) < 30 || lateNight.pnlUsdt < 0);
  const rsiNeutral = statsOfRows(featureRows.filter((row) => row.features?.rsiZone === 'neutral'));
  const rsiNeutralBlocked = rsiNeutral.count >= WEB_GRID_RSI_NEUTRAL_MIN_SAMPLES
    && (rsiNeutral.winRatePct ?? 100) < 25 && rsiNeutral.pnlUsdt < 0;
  if (lateNightBlocked) {
    note = `${note} · 야간(20~23시) ${lateNight.count}건 승률 ${lateNight.winRatePct}%·합계 ${lateNight.pnlUsdt}USDT — 야간 진입 차단`;
  }
  if (rsiNeutralBlocked) {
    note = `${note} · RSI neutral ${rsiNeutral.count}건 승률 ${rsiNeutral.winRatePct}%·합계 ${rsiNeutral.pnlUsdt}USDT — neutral 진입 차단`;
  }
  // paper 완화(70~79) shadow 검증: 목표 표본에 도달하면 승률 40% 이상이면서 합계 플러스일 때만
  // live 기준 완화(75)를 권고한다. 충족하지 못하면 현 기준 유지를 권고한다(자동 적용하지 않음).
  const paperSupportsLowerLive = paperLow.count >= WEB_GRID_PAPER_LOW_BUCKET_TARGET
    && (paperLow.winRatePct ?? 0) >= 40
    && paperLow.pnlUsdt > 0;
  const paperLowBucketVerdict: NonNullable<WebGridEntryPolicy['paperLowBucketVerdict']> = !paperLowBucketReady
    ? 'INSUFFICIENT'
    : paperSupportsLowerLive ? 'PAPER_SUPPORTS_LOWER_LIVE' : 'PAPER_DOES_NOT_SUPPORT_LOWER_LIVE';
  const paperRecommendedLiveConfidence = paperLowBucketVerdict === 'INSUFFICIENT'
    ? null
    : paperSupportsLowerLive ? 75 : minEntryConfidence;
  note = paperLowBucketReady
    ? `${note} · paper 70~79 표본 ${paperLow.count}/${WEB_GRID_PAPER_LOW_BUCKET_TARGET} 도달(승률 ${paperLow.winRatePct}%·합계 ${paperLow.pnlUsdt}USDT) — ${paperSupportsLowerLive ? '완화 근거 충족, live 75 권고' : `완화 근거 부족, live ${minEntryConfidence} 유지 권고`}`
    : `${note} · paper 70~79 표본 ${paperLow.count}/${WEB_GRID_PAPER_LOW_BUCKET_TARGET}${paperLow.count > 0 ? `(승률 ${paperLow.winRatePct}%·합계 ${paperLow.pnlUsdt}USDT)` : ''}`;
  return {
    minEntryConfidence,
    samples: low.count + mid.count,
    lowBucketWinRatePct: low.winRatePct,
    lowBucketPnlUsdt: low.pnlUsdt,
    fallbackSamples: fallbackRows.length,
    fallbackWinRatePct,
    fallbackPnlUsdt,
    fallbackBlocked,
    featureSamples: featureRows.length,
    lateNightSamples: lateNight.count,
    lateNightWinRatePct: lateNight.winRatePct,
    lateNightPnlUsdt: lateNight.pnlUsdt,
    lateNightBlocked,
    rsiNeutralSamples: rsiNeutral.count,
    rsiNeutralWinRatePct: rsiNeutral.winRatePct,
    rsiNeutralPnlUsdt: rsiNeutral.pnlUsdt,
    rsiNeutralBlocked,
    paperLowBucketTarget: WEB_GRID_PAPER_LOW_BUCKET_TARGET,
    paperLowBucketSamples: paperLow.count,
    paperLowBucketWinRatePct: paperLow.winRatePct,
    paperLowBucketPnlUsdt: paperLow.pnlUsdt,
    paperLowBucketReady,
    paperLowBucketVerdict,
    paperRecommendedLiveConfidence,
    note,
  };
}

/** 학습 레코드 요약 통계(확신도 구간별 승률 등) — 조회용. */
export function summarizeWebGridLearning(records: WebGridLearningRecord[]): {
  total: number;
  closed: number;
  wins: number;
  losses: number;
  winRatePct: number | null;
  totalPnlUsdt: number;
  avgMfePctMargin: number | null;
  avgMaePctMargin: number | null;
  byConfidence: Array<{ bucket: string; count: number; winRatePct: number | null; pnlUsdt: number }>;
  byGridType: Array<{ gridType: string; count: number; winRatePct: number | null; pnlUsdt: number }>;
  byExitReason: Array<{ reason: string; count: number; pnlUsdt: number }>;
  /** 에이전트별 의견(bias/stance)과 결과의 적중 관계 — 가중치 보정·캘리브레이션 근거. */
  byAgent: Array<{ agent: string; bias: string; count: number; winRatePct: number | null; pnlUsdt: number }>;
  /** AI 조기청산 성과와 학습 기반 청산 기준(다음 판단에 적용). */
  aiClosePolicy: WebGridAiClosePolicy;
  /** 학습 기반 진입 기준(최소 확신도·규칙 폴백 차단·paper shadow 검증). */
  entryPolicy: WebGridEntryPolicy;
} {
  const closed = records.filter((row) => row.status === 'closed');
  const wins = closed.filter((row) => (row.pnlUsdt ?? 0) > 0).length;
  const losses = closed.filter((row) => (row.pnlUsdt ?? 0) < 0).length;
  const totalPnlUsdt = Math.round(closed.reduce((sum, row) => sum + (row.pnlUsdt ?? 0), 0) * 100) / 100;
  const buckets: Array<{ key: string; min: number; max: number }> = [
    { key: '70-74', min: 70, max: 75 },
    { key: '75-79', min: 75, max: 80 },
    { key: '80-84', min: 80, max: 85 },
    { key: '85-100', min: 85, max: 101 },
  ];
  const byConfidence = buckets.map((bucket) => {
    const rows = closed.filter((row) => {
      const c = row.signal?.confidence ?? null;
      return c != null && c >= bucket.min && c < bucket.max;
    });
    const w = rows.filter((row) => (row.pnlUsdt ?? 0) > 0).length;
    return {
      bucket: bucket.key,
      count: rows.length,
      winRatePct: rows.length > 0 ? Math.round((w / rows.length) * 1000) / 10 : null,
      pnlUsdt: Math.round(rows.reduce((sum, row) => sum + (row.pnlUsdt ?? 0), 0) * 100) / 100,
    };
  });
  const groupRows = (keyOf: (row: WebGridLearningRecord) => string | null) => {
    const map = new Map<string, WebGridLearningRecord[]>();
    for (const row of closed) {
      const key = keyOf(row);
      if (!key) continue;
      const list = map.get(key) ?? [];
      list.push(row);
      map.set(key, list);
    }
    return map;
  };
  const statsOf = (rows: WebGridLearningRecord[]) => ({
    count: rows.length,
    winRatePct: rows.length > 0 ? Math.round((rows.filter((row) => (row.pnlUsdt ?? 0) > 0).length / rows.length) * 1000) / 10 : null,
    pnlUsdt: Math.round(rows.reduce((sum, row) => sum + (row.pnlUsdt ?? 0), 0) * 100) / 100,
  });
  const byGridType = [...groupRows((row) => row.gridType ?? null).entries()]
    .map(([gridType, rows]) => ({ gridType, ...statsOf(rows) }));
  const byExitReason = [...groupRows((row) => row.exitReason ?? null).entries()]
    .map(([reason, rows]) => ({ reason, count: rows.length, pnlUsdt: Math.round(rows.reduce((sum, row) => sum + (row.pnlUsdt ?? 0), 0) * 100) / 100 }))
    .sort((a, b) => b.count - a.count);
  const agentMap = new Map<string, WebGridLearningRecord[]>();
  for (const row of closed) {
    for (const [agent, bias] of Object.entries(row.signal?.agentBiases ?? {})) {
      if (!bias) continue;
      const key = `${agent}|${bias}`;
      const list = agentMap.get(key) ?? [];
      list.push(row);
      agentMap.set(key, list);
    }
  }
  const byAgent = [...agentMap.entries()]
    .map(([key, rows]) => {
      const [agent, bias] = key.split('|');
      return { agent: agent ?? '', bias: bias ?? '', ...statsOf(rows) };
    })
    .sort((a, b) => b.count - a.count);
  const excursionRows = closed.filter((row) => row.excursions?.mfePctMargin != null);
  const avgOf = (pick: (row: WebGridLearningRecord) => number) => excursionRows.length > 0
    ? Math.round((excursionRows.reduce((sum, row) => sum + pick(row), 0) / excursionRows.length) * 100) / 100
    : null;
  return {
    total: records.length,
    closed: closed.length,
    wins,
    losses,
    winRatePct: closed.length > 0 ? Math.round((wins / closed.length) * 1000) / 10 : null,
    totalPnlUsdt,
    avgMfePctMargin: avgOf((row) => row.excursions?.mfePctMargin ?? 0),
    avgMaePctMargin: avgOf((row) => row.excursions?.maePctMargin ?? 0),
    byConfidence,
    byGridType,
    byExitReason,
    byAgent,
    aiClosePolicy: deriveWebGridAiClosePolicy(records),
    entryPolicy: deriveWebGridEntryPolicy(records),
  };
}

export type WebGridPolicyChangeEntry = {
  at: string;
  aiClose: Pick<WebGridAiClosePolicy, 'minCloseConfidence' | 'minHoldMinutes' | 'samples' | 'winRatePct' | 'avgPnlUsdt'>;
  entry: Pick<WebGridEntryPolicy, 'minEntryConfidence' | 'samples' | 'lowBucketWinRatePct' | 'lowBucketPnlUsdt' | 'fallbackSamples' | 'fallbackBlocked' | 'lateNightSamples' | 'lateNightWinRatePct' | 'lateNightPnlUsdt' | 'lateNightBlocked' | 'rsiNeutralSamples' | 'rsiNeutralWinRatePct' | 'rsiNeutralPnlUsdt' | 'rsiNeutralBlocked' | 'paperLowBucketSamples' | 'paperLowBucketReady' | 'paperLowBucketVerdict' | 'paperRecommendedLiveConfidence'>;
  changed: string[];
  note: string;
};

function policySnapshot(aiPolicy: WebGridAiClosePolicy, entryPolicy: WebGridEntryPolicy): WebGridPolicyChangeEntry {
  return {
    at: '',
    aiClose: {
      minCloseConfidence: aiPolicy.minCloseConfidence,
      minHoldMinutes: aiPolicy.minHoldMinutes,
      samples: aiPolicy.samples,
      winRatePct: aiPolicy.winRatePct,
      avgPnlUsdt: aiPolicy.avgPnlUsdt,
    },
    entry: {
      minEntryConfidence: entryPolicy.minEntryConfidence,
      samples: entryPolicy.samples,
      lowBucketWinRatePct: entryPolicy.lowBucketWinRatePct,
      lowBucketPnlUsdt: entryPolicy.lowBucketPnlUsdt,
      fallbackSamples: entryPolicy.fallbackSamples ?? 0,
      fallbackBlocked: Boolean(entryPolicy.fallbackBlocked),
      lateNightSamples: entryPolicy.lateNightSamples ?? 0,
      lateNightWinRatePct: entryPolicy.lateNightWinRatePct ?? null,
      lateNightPnlUsdt: entryPolicy.lateNightPnlUsdt ?? 0,
      lateNightBlocked: Boolean(entryPolicy.lateNightBlocked),
      rsiNeutralSamples: entryPolicy.rsiNeutralSamples ?? 0,
      rsiNeutralWinRatePct: entryPolicy.rsiNeutralWinRatePct ?? null,
      rsiNeutralPnlUsdt: entryPolicy.rsiNeutralPnlUsdt ?? 0,
      rsiNeutralBlocked: Boolean(entryPolicy.rsiNeutralBlocked),
      paperLowBucketSamples: entryPolicy.paperLowBucketSamples ?? 0,
      paperLowBucketReady: Boolean(entryPolicy.paperLowBucketReady),
      paperLowBucketVerdict: entryPolicy.paperLowBucketVerdict ?? 'INSUFFICIENT',
      paperRecommendedLiveConfidence: entryPolicy.paperRecommendedLiveConfidence ?? null,
    },
    changed: [],
    note: `${aiPolicy.note} · ${entryPolicy.note}`,
  };
}

/** 정책 이력 조회(최신이 뒤). */
export function readWebGridPolicyChanges(dir = webGridDataDir()): WebGridPolicyChangeEntry[] {
  try {
    const raw = JSON.parse(readFileSync(path.join(dir, POLICY_CHANGES_FILE), 'utf-8'));
    return Array.isArray(raw) ? raw as WebGridPolicyChangeEntry[] : [];
  } catch {
    return [];
  }
}

/**
 * 학습 정책 변경 이력 기록 — 기준 값(최소 확신도·최소 보유·폴백 차단·paper shadow 판정)이
 * 이전 기록과 달라졌을 때만 append 한다. append-only 라 감사 근거가 사라지지 않는다.
 */
export function syncWebGridPolicyLedger(
  learningRecords: readonly WebGridLearningRecord[],
  options: { dir?: string; nowMs?: number } = {},
): WebGridPolicyChangeEntry | null {
  const dir = options.dir ?? webGridDataDir();
  const aiPolicy = deriveWebGridAiClosePolicy(learningRecords);
  const entryPolicy = deriveWebGridEntryPolicy(learningRecords);
  const next = policySnapshot(aiPolicy, entryPolicy);
  const changes = readWebGridPolicyChanges(dir);
  const prev = changes.at(-1) ?? null;
  const changed: string[] = [];
  if (prev) {
    if (prev.aiClose.minCloseConfidence !== next.aiClose.minCloseConfidence) changed.push('aiClose.minCloseConfidence');
    if (prev.aiClose.minHoldMinutes !== next.aiClose.minHoldMinutes) changed.push('aiClose.minHoldMinutes');
    if (prev.entry.minEntryConfidence !== next.entry.minEntryConfidence) changed.push('entry.minEntryConfidence');
    if (prev.entry.fallbackBlocked !== next.entry.fallbackBlocked) changed.push('entry.fallbackBlocked');
    if (Boolean(prev.entry.lateNightBlocked) !== Boolean(next.entry.lateNightBlocked)) changed.push('entry.lateNightBlocked');
    if (Boolean(prev.entry.rsiNeutralBlocked) !== Boolean(next.entry.rsiNeutralBlocked)) changed.push('entry.rsiNeutralBlocked');
    if (prev.entry.paperLowBucketReady !== next.entry.paperLowBucketReady) changed.push('entry.paperLowBucketReady');
    if (prev.entry.paperLowBucketVerdict !== next.entry.paperLowBucketVerdict) changed.push('entry.paperLowBucketVerdict');
    if (changed.length === 0) return null;
  } else {
    changed.push('initial');
  }
  const entry: WebGridPolicyChangeEntry = {
    ...next,
    at: new Date(options.nowMs ?? Date.now()).toISOString(),
    changed,
  };
  try {
    mkdirSync(dir, { recursive: true });
    const trimmed = [...changes, entry].slice(-POLICY_CHANGES_MAX);
    const file = path.join(dir, POLICY_CHANGES_FILE);
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(trimmed, null, 2), 'utf-8');
    renameSync(tmp, file);
  } catch (error) {
    console.warn('[futures-web-grid] policy ledger write failed', error instanceof Error ? error.message : 'UNKNOWN');
  }
  return entry;
}

// WebGridRiskState 타입 import 유지용(향후 리스크 상태 스냅샷 확장 예정)
export type LearningRiskSnapshot = WebGridRiskState | null;
