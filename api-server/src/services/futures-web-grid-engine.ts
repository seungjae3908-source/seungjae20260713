/**
 * 코인선물 자동매매 엔진 — 거미줄 4칸 분할 진입 · 10배 고정 · 증거금 기준 익절/손절.
 *
 * 2026-12-18 백테스트(ETHUSDT 5m 90일, 10배 고정) 결과 반영:
 *  - 10배 고정(leverageMin=leverageMax=10), 변동성(ATR%) 0.5% 미만이면 신규 진입 보류
 *  - 익절 증거금 +40% / 손절 -12% / 최대 보유 1440분(24시간)
 *  - 4칸 분할(1차 50% + 추가 3칸 각 16.67%, 60분 간격), 1회 리스크 3%(1차 진입 시 실질 1.5%), 일 손실한도 10%
 *  - 3연패 시 60분 쿨다운
 *
 * 원칙:
 *  - 코인선물 전용이다. 주식·현물 로직은 건드리지 않는다.
 *  - 값이 없으면 지어내지 않는다(ATR 미확인 → 배율 미산출 → 진입 보류).
 *  - 모든 계산은 순수 함수다. 주문 전송·저장은 런타임/스토어가 맡는다.
 *  - 이 엔진의 판단은 참고용이며 수익을 보장하지 않는다.
 */

export type WebGridSide = 'long' | 'short';
export type WebGridMode = 'paper' | 'live';

export type WebGridConfig = {
  symbol: string;
  /** 계좌 자본(USDT) */
  capitalUsdt: number;
  /** 동시 포지션 최대 종목 수 */
  maxPositions: number;
  /** 거미줄 최대 칸 수 */
  maxSlots: number;
  /** 1차 진입 = 총 필요증거금 × 60% */
  firstSlotFraction: number;
  /** 추가 칸 각각 = 총 필요증거금 × 8% */
  addSlotFraction: number;
  /** 추가 칸 최소 간격(분) */
  addIntervalMinutes: number;
  /** 배율 하한/상한 — 10배 고정이면 둘 다 10 */
  leverageMin: number;
  leverageMax: number;
  /** 진입 최소 변동성(ATR/종가 %). 0이면 필터 미사용. 미달이면 신규 진입 보류 */
  entryAtrMinPct: number;
  /** ATR/종가(%)가 이 이하면 최대 배율 */
  atrPctLow: number;
  /** ATR/종가(%)가 이 이상이면 최소 배율 */
  atrPctHigh: number;
  /** 증거금 기준 익절(+%) */
  tpMarginPct: number;
  /** 증거금 기준 손절(-%) */
  slMarginPct: number;
  /** 최대 보유 시간(분) */
  maxHoldMinutes: number;
  /** 1회 리스크 = 총자본 × % */
  riskPerTradePct: number;
  /** 일일 손실 한도(-%) */
  dailyLossLimitPct: number;
  /** 연속 손실 N회 → 쿨다운 */
  consecutiveLossCooldown: number;
  cooldownMinutes: number;
  /** BTC 24h 급락 임계값(%), 이하이면 신규 LONG 차단 */
  crash24hPct: number;
  /** 유지해야 하는 여유 증거금 비율(%) */
  marginBufferPct: number;
  /** 왕복 비용 계산용: 편도 수수료(%) */
  feeRatePct: number;
  /** 편도 슬리피지(%) */
  slippagePct: number;
  /** 거래소 최소 주문 금액(USDT) */
  minOrderUsdt: number;
  /** 신호 유효시간(분) */
  signalTtlMinutes: number;
  /** 청산가 추정용 유지증거금률 */
  maintenanceMarginRate: number;
};

export const DEFAULT_WEB_GRID_CONFIG: WebGridConfig = {
  symbol: 'BTCUSDT',
  capitalUsdt: 100,
  maxPositions: 2,
  maxSlots: 4,
  firstSlotFraction: 0.5,
  addSlotFraction: 0.1667,
  addIntervalMinutes: 60,
  leverageMin: 10,
  leverageMax: 10,
  entryAtrMinPct: 0.5,
  atrPctLow: 0.3,
  atrPctHigh: 1.2,
  tpMarginPct: 40,
  slMarginPct: 12,
  maxHoldMinutes: 1440,
  riskPerTradePct: 3,
  dailyLossLimitPct: 10,
  consecutiveLossCooldown: 3,
  cooldownMinutes: 60,
  crash24hPct: -5,
  marginBufferPct: 20,
  feeRatePct: 0.06,
  slippagePct: 0.02,
  minOrderUsdt: 5,
  signalTtlMinutes: 15,
  maintenanceMarginRate: 0.005,
};

export const WEB_GRID_WARNINGS = Object.freeze([
  '1회 리스크 3% — 10연패 시 약 -26%',
  '10배 레버리지 — 가격 1.2% 역행 시 손절',
]);

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function round(value: number, digits = 8): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** 1회 거래에 필요한 총 증거금 = (자본 × 리스크%) ÷ 손절%. 백테스트: 100×3%÷12% = 25 USDT */
export function requiredMarginForTrade(config: WebGridConfig): number {
  if (config.capitalUsdt <= 0 || config.slMarginPct <= 0 || config.riskPerTradePct <= 0) return 0;
  return (config.capitalUsdt * config.riskPerTradePct) / 100 / (config.slMarginPct / 100);
}

/** 칸별 증거금 — 기본 [1차(50%), 추가 3칸(각 16.67%)] */
export function slotMargins(config: WebGridConfig): number[] {
  const total = requiredMarginForTrade(config);
  const slots: number[] = [];
  slots.push(round(total * config.firstSlotFraction, 8));
  for (let i = 1; i < config.maxSlots; i += 1) slots.push(round(total * config.addSlotFraction, 8));
  return slots;
}

/**
 * 변동성(ATR/종가 %) → 배율. 기본 설정은 10배 고정(leverageMin=leverageMax=10).
 * 구간 설정이 다르면 고변동성 → 낮은 배율, 저변동성 → 높은 배율. ATR을 모르면 null(지어내지 않는다).
 */
export function leverageForVolatility(atrPct: number | null | undefined, config: WebGridConfig = DEFAULT_WEB_GRID_CONFIG): number | null {
  if (!finite(atrPct) || atrPct <= 0) return null;
  const low = Math.min(config.atrPctLow, config.atrPctHigh);
  const high = Math.max(config.atrPctLow, config.atrPctHigh);
  const clamped = Math.min(Math.max(atrPct, low), high);
  const t = high > low ? (clamped - low) / (high - low) : 0;
  const raw = config.leverageMax - t * (config.leverageMax - config.leverageMin);
  return Math.min(config.leverageMax, Math.max(config.leverageMin, Math.round(raw)));
}

export type GridEntry = {
  slot: number;
  at: string;
  price: number;
  marginUsdt: number;
  quantity: number;
};

export type GridPosition = {
  id: string;
  mode: WebGridMode;
  symbol: string;
  side: WebGridSide;
  leverage: number;
  averageEntryPrice: number;
  quantity: number;
  marginUsdt: number;
  entries: GridEntry[];
  openedAt: string;
  lastEntryAt: string;
  timeStopAt: string;
  signalId: string;
  signalAt: string;
  status: 'open' | 'closed';
};

export function weightedAverageEntry(entries: readonly { price: number; quantity: number }[]): number | null {
  let notional = 0;
  let quantity = 0;
  for (const entry of entries) {
    if (!finite(entry.price) || !finite(entry.quantity) || entry.price <= 0 || entry.quantity <= 0) continue;
    notional += entry.price * entry.quantity;
    quantity += entry.quantity;
  }
  if (quantity <= 0) return null;
  return notional / quantity;
}

export function positionSlotCount(position: Pick<GridPosition, 'entries'>): number {
  return position.entries.length;
}

/** 새 포지션 열기(1차 칸). 최소 주문 금액을 못 채우면 null. */
export function openGridPosition(input: {
  mode: WebGridMode;
  symbol: string;
  side: WebGridSide;
  price: number;
  leverage: number;
  config: WebGridConfig;
  nowMs: number;
  signalId: string;
  signalAt: string;
  id?: string;
}): { position: GridPosition | null; reason: string | null } {
  const { config, price, leverage, side, nowMs } = input;
  if (!finite(price) || price <= 0) return { position: null, reason: 'PRICE_UNAVAILABLE' };
  if (!finite(leverage) || leverage < config.leverageMin || leverage > config.leverageMax) {
    return { position: null, reason: 'LEVERAGE_OUT_OF_RANGE' };
  }
  const margins = slotMargins(config);
  const marginUsdt = margins[0];
  if (!finite(marginUsdt) || marginUsdt <= 0) return { position: null, reason: 'MARGIN_UNAVAILABLE' };
  const notional = marginUsdt * leverage;
  if (notional < config.minOrderUsdt) return { position: null, reason: 'MIN_ORDER_NOT_MET' };
  const quantity = round(notional / price, 8);
  if (!finite(quantity) || quantity <= 0) return { position: null, reason: 'QUANTITY_TOO_SMALL' };
  const at = new Date(nowMs).toISOString();
  const position: GridPosition = {
    id: input.id ?? `${input.mode}-${input.symbol}-${nowMs}`,
    mode: input.mode,
    symbol: input.symbol,
    side,
    leverage,
    averageEntryPrice: price,
    quantity,
    marginUsdt: round(marginUsdt, 8),
    entries: [{ slot: 1, at, price, marginUsdt: round(marginUsdt, 8), quantity }],
    openedAt: at,
    lastEntryAt: at,
    timeStopAt: new Date(nowMs + config.maxHoldMinutes * 60_000).toISOString(),
    signalId: input.signalId,
    signalAt: input.signalAt,
    status: 'open',
  };
  return { position, reason: null };
}

/**
 * 거미줄 추가 칸 판정.
 * 조건: 6칸 미만 · 직전 체결 후 5분 경과 · 가격이 역방향(직전 체결보다 불리) · 평단보다 유리.
 */
export function evaluateGridAdd(input: {
  position: GridPosition;
  price: number;
  nowMs: number;
  config: WebGridConfig;
}): { add: boolean; reason: string; marginUsdt: number | null; quantity: number | null } {
  const { position, price, nowMs, config } = input;
  const slots = position.entries.length;
  if (position.status !== 'open') return { add: false, reason: 'POSITION_CLOSED', marginUsdt: null, quantity: null };
  if (!finite(price) || price <= 0) return { add: false, reason: 'PRICE_UNAVAILABLE', marginUsdt: null, quantity: null };
  if (slots >= config.maxSlots) return { add: false, reason: 'MAX_SLOTS', marginUsdt: null, quantity: null };
  const elapsedMs = nowMs - Date.parse(position.lastEntryAt);
  if (!Number.isFinite(elapsedMs) || elapsedMs < config.addIntervalMinutes * 60_000) {
    return { add: false, reason: 'INTERVAL_NOT_ELAPSED', marginUsdt: null, quantity: null };
  }
  const lastEntry = position.entries[position.entries.length - 1];
  const adverse = position.side === 'long' ? price < lastEntry.price : price > lastEntry.price;
  if (!adverse) return { add: false, reason: 'NOT_ADVERSE', marginUsdt: null, quantity: null };
  const favorableVsAverage = position.side === 'long'
    ? price < position.averageEntryPrice
    : price > position.averageEntryPrice;
  if (!favorableVsAverage) return { add: false, reason: 'NOT_BETTER_THAN_AVERAGE', marginUsdt: null, quantity: null };
  const margins = slotMargins(config);
  const marginUsdt = margins[Math.min(slots, margins.length - 1)];
  const notional = marginUsdt * position.leverage;
  if (notional < config.minOrderUsdt) return { add: false, reason: 'MIN_ORDER_NOT_MET', marginUsdt: null, quantity: null };
  const quantity = round(notional / price, 8);
  if (!finite(quantity) || quantity <= 0) return { add: false, reason: 'QUANTITY_TOO_SMALL', marginUsdt: null, quantity: null };
  return { add: true, reason: 'OK', marginUsdt: round(marginUsdt, 8), quantity };
}

/** 추가 칸 체결 반영 — 가중평균 평단·수량·증거금 갱신 */
export function applyGridAdd(input: {
  position: GridPosition;
  price: number;
  marginUsdt: number;
  quantity: number;
  nowMs: number;
}): GridPosition {
  const { position, price, marginUsdt, quantity, nowMs } = input;
  const at = new Date(nowMs).toISOString();
  const entries: GridEntry[] = [
    ...position.entries,
    { slot: position.entries.length + 1, at, price, marginUsdt: round(marginUsdt, 8), quantity },
  ];
  const average = weightedAverageEntry(entries) ?? position.averageEntryPrice;
  const totalQty = entries.reduce((sum, entry) => sum + entry.quantity, 0);
  const totalMargin = entries.reduce((sum, entry) => sum + entry.marginUsdt, 0);
  return {
    ...position,
    entries,
    averageEntryPrice: average,
    quantity: round(totalQty, 8),
    marginUsdt: round(totalMargin, 8),
    lastEntryAt: at,
  };
}

/** 평단 대비 증거금 수익률(%) — 레버리지·방향 반영(숏은 가격 하락이 이익) */
export function positionMarginPnlPercent(position: Pick<GridPosition, 'side' | 'leverage' | 'averageEntryPrice'>, price: number): number | null {
  const avg = position.averageEntryPrice;
  if (!finite(avg) || avg <= 0 || !finite(price) || price <= 0 || !finite(position.leverage) || position.leverage <= 0) return null;
  const priceMovePct = position.side === 'short' ? ((avg - price) / avg) * 100 : ((price - avg) / avg) * 100;
  return priceMovePct * position.leverage;
}

/** 증거금 손익(USDT) */
export function positionMarginPnlUsdt(position: Pick<GridPosition, 'side' | 'leverage' | 'averageEntryPrice' | 'marginUsdt'>, price: number): number | null {
  const pct = positionMarginPnlPercent(position, price);
  if (pct == null) return null;
  return (position.marginUsdt * pct) / 100;
}

/** 청산가 추정(격리 기준 근사). 실제 거래소 값과 다를 수 있음을 UI에 표기한다. */
export function estimateLiquidationPrice(position: Pick<GridPosition, 'side' | 'leverage' | 'averageEntryPrice'>, config: WebGridConfig = DEFAULT_WEB_GRID_CONFIG): number | null {
  const avg = position.averageEntryPrice;
  if (!finite(avg) || avg <= 0 || !finite(position.leverage) || position.leverage <= 1) return null;
  const move = 1 / position.leverage - config.maintenanceMarginRate;
  const factor = position.side === 'long' ? 1 - move : 1 + move;
  if (factor <= 0) return null;
  return avg * factor;
}

/** 익절/손절 가격(증거금 기준 %) */
export function exitPrices(position: Pick<GridPosition, 'side' | 'leverage' | 'averageEntryPrice'>, config: WebGridConfig = DEFAULT_WEB_GRID_CONFIG): { takeProfitPrice: number | null; stopLossPrice: number | null } {
  const avg = position.averageEntryPrice;
  if (!finite(avg) || avg <= 0 || !finite(position.leverage) || position.leverage <= 0) {
    return { takeProfitPrice: null, stopLossPrice: null };
  }
  const tpMove = config.tpMarginPct / (position.leverage * 100);
  const slMove = config.slMarginPct / (position.leverage * 100);
  return {
    takeProfitPrice: position.side === 'long' ? avg * (1 + tpMove) : avg * (1 - tpMove),
    stopLossPrice: position.side === 'long' ? avg * (1 - slMove) : avg * (1 + slMove),
  };
}

export type ExitReason = 'take_profit' | 'stop_loss' | 'time_exit';

/** 청산 판정: 증거금 +40% 익절 / -12% 손절 / 24시간 시간청산(기본 설정 기준) */
export function evaluateExit(input: {
  position: GridPosition;
  price: number;
  nowMs: number;
  config: WebGridConfig;
}): { exit: boolean; reason: ExitReason | 'hold' | 'UNAVAILABLE'; pnlPercent: number | null } {
  const { position, price, nowMs, config } = input;
  if (position.status !== 'open') return { exit: false, reason: 'UNAVAILABLE', pnlPercent: null };
  const pnlPercent = positionMarginPnlPercent(position, price);
  if (pnlPercent == null) return { exit: false, reason: 'UNAVAILABLE', pnlPercent: null };
  if (pnlPercent >= config.tpMarginPct) return { exit: true, reason: 'take_profit', pnlPercent };
  if (pnlPercent <= -config.slMarginPct) return { exit: true, reason: 'stop_loss', pnlPercent };
  const timeStopMs = Date.parse(position.timeStopAt);
  if (Number.isFinite(timeStopMs) && nowMs >= timeStopMs) return { exit: true, reason: 'time_exit', pnlPercent };
  return { exit: false, reason: 'hold', pnlPercent };
}

/** 실현 손익(USDT) — 증거금 수익률에서 왕복 비용(수수료+슬리피지)을 뺀다. */
export function realizedPnlUsdt(input: {
  position: Pick<GridPosition, 'side' | 'leverage' | 'averageEntryPrice' | 'marginUsdt' | 'quantity'>;
  exitPrice: number;
  config: WebGridConfig;
}): number | null {
  const { position, exitPrice, config } = input;
  const pnlPercent = positionMarginPnlPercent(position, exitPrice);
  if (pnlPercent == null) return null;
  const gross = (position.marginUsdt * pnlPercent) / 100;
  const notional = position.averageEntryPrice * position.quantity;
  const costRate = (config.feeRatePct + config.slippagePct) / 100;
  const costs = notional * costRate * 2;
  return round(gross - costs, 8);
}

export type WebGridRiskState = {
  /** KST 날짜(YYYY-MM-DD) */
  day: string;
  dayStartEquityUsdt: number;
  realizedPnlTodayUsdt: number;
  consecutiveLosses: number;
  cooldownUntil: string | null;
  lastTradeAt: string | null;
};

export function emptyRiskState(nowMs: number, capitalUsdt: number, day: string): WebGridRiskState {
  return {
    day,
    dayStartEquityUsdt: capitalUsdt,
    realizedPnlTodayUsdt: 0,
    consecutiveLosses: 0,
    cooldownUntil: null,
    lastTradeAt: null,
  };
}

/** KST(UTC+9) 날짜 키 */
export function kstDayKey(nowMs: number): string {
  return new Date(nowMs + 9 * 60 * 60_000).toISOString().slice(0, 10);
}

/** 날짜가 바뀌면 일일 손실·시작 자본을 새로 잡는다(연속손실·쿨다운은 유지). */
export function rollRiskDay(state: WebGridRiskState, nowMs: number, equityUsdt: number): WebGridRiskState {
  const day = kstDayKey(nowMs);
  if (state.day === day) return state;
  return {
    ...state,
    day,
    dayStartEquityUsdt: finite(equityUsdt) && equityUsdt > 0 ? equityUsdt : state.dayStartEquityUsdt,
    realizedPnlTodayUsdt: 0,
  };
}

export type EntryRiskInput = {
  config: WebGridConfig;
  risk: WebGridRiskState;
  nowMs: number;
  side: WebGridSide;
  equityUsdt: number;
  usedMarginUsdt: number;
  openPositions: number;
  newMarginUsdt: number;
  signalAt: string;
  btcChange24hPct: number | null;
};

/** 신규 진입 전 리스크 점검. 통과하지 못하면 사유를 돌려준다(주문 거부). */
export function evaluateEntryRisk(input: EntryRiskInput): { allowed: boolean; reasons: string[]; freeMarginAfterUsdt: number | null } {
  const { config, risk, nowMs } = input;
  const reasons: string[] = [];
  if (input.openPositions >= config.maxPositions) reasons.push('MAX_POSITIONS');
  const signalAtMs = Date.parse(input.signalAt);
  if (!Number.isFinite(signalAtMs)) reasons.push('SIGNAL_TIME_UNKNOWN');
  else if (nowMs - signalAtMs > config.signalTtlMinutes * 60_000) reasons.push('SIGNAL_EXPIRED');
  if (risk.cooldownUntil) {
    const until = Date.parse(risk.cooldownUntil);
    if (Number.isFinite(until) && nowMs < until) reasons.push('COOLDOWN_ACTIVE');
  }
  const dayStart = risk.dayStartEquityUsdt > 0 ? risk.dayStartEquityUsdt : config.capitalUsdt;
  const dailyPnlPct = dayStart > 0 ? (risk.realizedPnlTodayUsdt / dayStart) * 100 : 0;
  if (dailyPnlPct <= -config.dailyLossLimitPct) reasons.push('DAILY_LOSS_LIMIT');
  if (finite(input.btcChange24hPct) && input.btcChange24hPct <= config.crash24hPct && input.side === 'long') {
    reasons.push('CRASH_LONG_BLOCK');
  }
  if (!finite(input.equityUsdt) || input.equityUsdt <= 0) reasons.push('EQUITY_UNAVAILABLE');
  if (!finite(input.newMarginUsdt) || input.newMarginUsdt <= 0) reasons.push('MARGIN_UNAVAILABLE');
  const totalMarginAfter = input.usedMarginUsdt + input.newMarginUsdt;
  const freeAfter = finite(input.equityUsdt) ? input.equityUsdt - totalMarginAfter : null;
  if (freeAfter != null && totalMarginAfter > 0) {
    const bufferNeeded = totalMarginAfter * (config.marginBufferPct / 100);
    if (freeAfter < bufferNeeded) reasons.push('MARGIN_BUFFER_INSUFFICIENT');
  }
  return { allowed: reasons.length === 0, reasons, freeMarginAfterUsdt: freeAfter };
}

/** 거래 결과를 리스크 상태에 반영: 연속손실 3회 → 60분 쿨다운 */
export function registerTradeOutcome(input: {
  risk: WebGridRiskState;
  pnlUsdt: number;
  nowMs: number;
  config: WebGridConfig;
}): WebGridRiskState {
  const { risk, pnlUsdt, nowMs, config } = input;
  const loss = pnlUsdt < 0;
  const consecutiveLosses = loss ? risk.consecutiveLosses + 1 : 0;
  let cooldownUntil = risk.cooldownUntil;
  if (consecutiveLosses >= config.consecutiveLossCooldown) {
    cooldownUntil = new Date(nowMs + config.cooldownMinutes * 60_000).toISOString();
  }
  return {
    ...risk,
    realizedPnlTodayUsdt: round(risk.realizedPnlTodayUsdt + pnlUsdt, 8),
    consecutiveLosses,
    cooldownUntil,
    lastTradeAt: new Date(nowMs).toISOString(),
  };
}

/** 증거금 비율(%) = 사용 증거금 / 평가 자본 */
export function marginRatioPercent(usedMarginUsdt: number, equityUsdt: number): number | null {
  if (!finite(usedMarginUsdt) || !finite(equityUsdt) || equityUsdt <= 0) return null;
  return (usedMarginUsdt / equityUsdt) * 100;
}

export function minutesUntilTimeStop(position: Pick<GridPosition, 'timeStopAt'>, nowMs: number): number | null {
  const stop = Date.parse(position.timeStopAt);
  if (!Number.isFinite(stop)) return null;
  return Math.max(0, Math.round((stop - nowMs) / 60_000));
}
