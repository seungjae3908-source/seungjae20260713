/**
 * 코인선물 자동매매 엔진 — 거미줄 4칸 분할 진입 · 10배 고정 · 증거금 기준 익절/손절.
 *
 * 2026-12-18 백테스트(ETHUSDT 5m 90일, 10배 고정) 결과 반영:
 *  - 10배 고정(leverageMin=leverageMax=10), 변동성(ATR%) 0.5% 미만이면 신규 진입 보류
 *  - 익절 증거금 +40% / 손절 -12% / 최대 보유 1440분(24시간)
 *  - 4칸 분할(1차 50% + 추가 3칸 각 16.67%, 60분 간격), 1회 리스크 2%(1차 진입 시 실질 1%), 일 손실한도 6%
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
/**
 * 그리드 유형 — AI가 확인한 추세에 따라 선택한다.
 *  - up(상승형): 상승추세 확인 → 롱 그리드(하락 시 분할 매수)
 *  - sideways(횡보형): 박스권 확인 → 현재가 위치 기준 방향 그리드
 *  - down(하락형): 하락추세 확인 → 숏 그리드(반등 시 분할 매도)
 */
export type WebGridType = 'up' | 'sideways' | 'down';

export function normalizeGridType(value: unknown): WebGridType | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim().toLowerCase();
  if (raw === 'up' || raw === 'bull' || raw === 'bullish' || raw === 'uptrend' || raw === '상승형' || raw === '상승') return 'up';
  if (raw === 'down' || raw === 'bear' || raw === 'bearish' || raw === 'downtrend' || raw === '하락형' || raw === '하락') return 'down';
  if (raw === 'sideways' || raw === 'side' || raw === 'range' || raw === 'flat' || raw === '횡보형' || raw === '횡보') return 'sideways';
  return null;
}

export const WEB_GRID_TYPE_LABEL: Record<WebGridType, string> = {
  up: '상승형',
  sideways: '횡보형',
  down: '하락형',
};

/** 그리드 유형과 방향 일치 검증 — 상승형은 롱, 하락형은 숏만 허용한다. */
export function gridTypeAllowsSide(gridType: WebGridType | null | undefined, side: WebGridSide): boolean {
  if (!gridType || gridType === 'sideways') return true;
  return gridType === 'up' ? side === 'long' : side === 'short';
}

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
  /** 추가 칸 최소 역방향 변동(직전 체결가 대비 %) — 0 이면 미사용(기존 동작) */
  minAddStepPct?: number;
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
  /** 트레일링 스톱 활성화 기준(증거금 수익률 %). 이만큼 이익이 나면 고점 추적을 시작한다. 0 이하면 비활성. */
  trailArmMarginPct: number;
  /** 트레일링 스톱 되돌림 한도(증거금 %). 고점에서 이만큼 되돌리면 청산한다. */
  trailGapMarginPct: number;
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
  /** 거래소 주문 수량 단위(예: ETHUSDT 0.01). 기본 1e-8 */
  quantityStep?: number;
  /** 거래소 최소 주문 수량(예: ETHUSDT 0.01). 기본 0 */
  minQuantity?: number;
};

export const DEFAULT_WEB_GRID_CONFIG: WebGridConfig = {
  symbol: 'BTCUSDT',
  capitalUsdt: 600,
  maxPositions: 2,
  maxSlots: 4,
  firstSlotFraction: 0.5,
  addSlotFraction: 0.1667,
  addIntervalMinutes: 60,
  minAddStepPct: 0,
  // 레버리지는 환경설정 입력값을 따른다(기본 5배 · 10배 고정 정책 제거).
  leverageMin: 5,
  leverageMax: 5,
  // 10배 고정 시절 백테스트 필터(0.5%) 제거 — 5배·설정 배율에서는 AI 추세 확인 신호로 진입한다.
  entryAtrMinPct: 0,
  atrPctLow: 0.3,
  atrPctHigh: 1.2,
  // A안: 익절 증거금 +20%(5배 기준 가격 +4%) / 손절 -8%(가격 -1.6%), 손익비 2.5:1
  tpMarginPct: 20,
  slMarginPct: 8,
  // 2026-12-20 실측: 이긴 거래는 2~6시간 추세 보유(+5~17% 증거금), AI 조기청산 패배는 +1~2.5% 증거금까지
  // 갔다가 되돌림. 고정 익절 대신 고점 추적(1.2% 증거금 도달 시 활성, 고점 대비 1.0% 되돌림 청산)으로 바꾼다.
  trailArmMarginPct: 1.2,
  trailGapMarginPct: 1.0,
  maxHoldMinutes: 1440,
  riskPerTradePct: 2,
  dailyLossLimitPct: 6,
  consecutiveLossCooldown: 3,
  // 24/7 자동매매(대표 지시 2026-12-19): 연속 손실 뒤에도 오래 멈추지 않도록 쿨다운을 10분으로 줄인다.
  // 일일 손실 한도(dailyLossLimitPct)와 거래소 보호주문은 그대로 유지한다.
  cooldownMinutes: 10,
  crash24hPct: -5,
  marginBufferPct: 20,
  feeRatePct: 0.06,
  slippagePct: 0.02,
  minOrderUsdt: 5,
  signalTtlMinutes: 15,
  maintenanceMarginRate: 0.005,
  quantityStep: 0.00000001,
  minQuantity: 0,
};

export const WEB_GRID_WARNINGS = Object.freeze([
  '1회 리스크 2% — 10연패 시 약 -18%',
  '레버리지·운용금액은 환경설정 입력값을 따릅니다',
]);

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function round(value: number, digits = 8): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** 수량을 거래소 주문 단위(step)에 맞춰 내림 정렬한다. 최소 수량 미달이면 null. */
export function alignGridQuantity(rawQuantity: number, config: Pick<WebGridConfig, 'quantityStep' | 'minQuantity'> = {}): number | null {
  if (!finite(rawQuantity) || rawQuantity <= 0) return null;
  const step = finite(config.quantityStep) && config.quantityStep > 0 ? config.quantityStep : 0.00000001;
  const digits = Math.min(8, Math.max(0, Math.round(-Math.log10(step))));
  const aligned = round(Math.floor(rawQuantity / step + 1e-9) * step, digits);
  const minQuantity = finite(config.minQuantity) && config.minQuantity > 0 ? config.minQuantity : 0;
  if (!finite(aligned) || aligned <= 0 || aligned < minQuantity - 1e-12) return null;
  return aligned;
}

/** 1회 거래에 필요한 총 증거금 = (자본 × 리스크%) ÷ 손절%. 예: 600×2%÷8% = 150 USDT */
export function requiredMarginForTrade(config: WebGridConfig): number {
  if (config.capitalUsdt <= 0 || config.slMarginPct <= 0 || config.riskPerTradePct <= 0) return 0;
  return (config.capitalUsdt * config.riskPerTradePct) / 100 / (config.slMarginPct / 100);
}

/** 칸별 증거금 — 기본 [1차(50%), 추가 3칸(각 16.67%)] */
export function slotMargins(config: WebGridConfig): number[] {
  const total = requiredMarginForTrade(config);
  const slots: number[] = [];
  // 1칸 운용(maxSlots<=1, 물타기 OFF)에서는 추가칸이 없으므로 첫 칸에 필요증거금 전액을 배정한다.
  // 기존에는 0.5 를 배정해 설정금액의 절반만 운용되고 나머지 절반이 영구히 놀았다
  // (설정금액을 늘려도 체감 운용 규모가 그만큼 커지지 않던 원인).
  const firstFraction = config.maxSlots <= 1 ? 1 : config.firstSlotFraction;
  slots.push(round(total * firstFraction, 8));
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

export type WebGridLane = 'grid' | 'swing1h';

export type GridPosition = {
  id: string;
  mode: WebGridMode;
  symbol: string;
  side: WebGridSide;
  /** AI가 확인한 그리드 유형(상승형/횡보형/하락형). 기존 저장 행에는 없을 수 있다. */
  gridType?: WebGridType | null;
  /** 진입 레인 — 'grid'(5m 거미줄) | 'swing1h'(1H 스윙). 기존 저장 행에는 없을 수 있다(null=grid). */
  lane?: WebGridLane | null;
  /** 트레일링 스톱 비활성 — 고정 절대 TP/SL 을 쓰는 포지션(스윙·검증 숏)에 설정한다. */
  trailingDisabled?: boolean | null;
  /** 레인별 절대 익절/손절 가격(1H 스윙은 ATR 기반). 있으면 tpMarginPct/slMarginPct 보다 우선한다. */
  takeProfitPrice?: number | null;
  stopLossPrice?: number | null;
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
  gridType?: WebGridType | null;
  lane?: WebGridLane | null;
  takeProfitPrice?: number | null;
  stopLossPrice?: number | null;
  /** 트레일링 스톱 비활성(고정 절대 TP/SL 사용) */
  trailingDisabled?: boolean | null;
}): { position: GridPosition | null; reason: string | null } {
  const { config, price, leverage, side, nowMs } = input;
  if (!finite(price) || price <= 0) return { position: null, reason: 'PRICE_UNAVAILABLE' };
  if (!finite(leverage) || leverage < config.leverageMin || leverage > config.leverageMax) {
    return { position: null, reason: 'LEVERAGE_OUT_OF_RANGE' };
  }
  if (!gridTypeAllowsSide(input.gridType, side)) {
    return { position: null, reason: 'GRID_TYPE_SIDE_MISMATCH' };
  }
  const margins = slotMargins(config);
  const marginUsdt = margins[0];
  if (!finite(marginUsdt) || marginUsdt <= 0) return { position: null, reason: 'MARGIN_UNAVAILABLE' };
  const notional = marginUsdt * leverage;
  if (notional < config.minOrderUsdt) return { position: null, reason: 'MIN_ORDER_NOT_MET' };
  const quantity = alignGridQuantity(notional / price, config);
  if (quantity == null) return { position: null, reason: 'QUANTITY_TOO_SMALL' };
  const at = new Date(nowMs).toISOString();
  const position: GridPosition = {
    id: input.id ?? `${input.mode}-${input.symbol}-${nowMs}`,
    mode: input.mode,
    symbol: input.symbol,
    side,
    gridType: input.gridType ?? null,
    lane: input.lane ?? null,
    trailingDisabled: input.trailingDisabled === true ? true : null,
    takeProfitPrice: finite(input.takeProfitPrice) && (input.takeProfitPrice as number) > 0 ? input.takeProfitPrice as number : null,
    stopLossPrice: finite(input.stopLossPrice) && (input.stopLossPrice as number) > 0 ? input.stopLossPrice as number : null,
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
  // 최소 역방향 변동(직전 체결가 대비 %) — 잔변동마다 추가칸이 붙는 것을 막는다(설정 시에만).
  const minStepPct = finite(config.minAddStepPct) && (config.minAddStepPct as number) > 0 ? config.minAddStepPct as number : 0;
  if (minStepPct > 0) {
    const adverseMovePct = position.side === 'long'
      ? ((lastEntry.price - price) / lastEntry.price) * 100
      : ((price - lastEntry.price) / lastEntry.price) * 100;
    if (adverseMovePct < minStepPct - 1e-9) {
      return { add: false, reason: `STEP_BELOW_${minStepPct}PCT`, marginUsdt: null, quantity: null };
    }
  }
  const favorableVsAverage = position.side === 'long'
    ? price < position.averageEntryPrice
    : price > position.averageEntryPrice;
  if (!favorableVsAverage) return { add: false, reason: 'NOT_BETTER_THAN_AVERAGE', marginUsdt: null, quantity: null };
  // 손절가 0.5% 이내로 근접하면 추가칸(물타기) 금지 — 좁은 손절에서 연속 손실 방지.
  const stopLoss = exitPrices(position, config).stopLossPrice;
  if (stopLoss != null && stopLoss > 0) {
    const guard = stopLoss * 0.005;
    const nearStop = position.side === 'long' ? price <= stopLoss + guard : price >= stopLoss - guard;
    if (nearStop) return { add: false, reason: 'NEAR_STOP_LOSS', marginUsdt: null, quantity: null };
  }
  const margins = slotMargins(config);
  const marginUsdt = margins[Math.min(slots, margins.length - 1)];
  const notional = marginUsdt * position.leverage;
  if (notional < config.minOrderUsdt) return { add: false, reason: 'MIN_ORDER_NOT_MET', marginUsdt: null, quantity: null };
  const quantity = alignGridQuantity(notional / price, config);
  if (quantity == null) return { add: false, reason: 'QUANTITY_TOO_SMALL', marginUsdt: null, quantity: null };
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

/** 익절/손절 가격 — 포지션에 절대가격(1H 스윙 ATR 기준)이 있으면 그 가격을 우선 사용한다. */
export function exitPrices(position: Pick<GridPosition, 'side' | 'leverage' | 'averageEntryPrice' | 'takeProfitPrice' | 'stopLossPrice'>, config: WebGridConfig = DEFAULT_WEB_GRID_CONFIG): { takeProfitPrice: number | null; stopLossPrice: number | null } {
  const avg = position.averageEntryPrice;
  if (!finite(avg) || avg <= 0 || !finite(position.leverage) || position.leverage <= 0) {
    return { takeProfitPrice: null, stopLossPrice: null };
  }
  const tpMove = config.tpMarginPct / (position.leverage * 100);
  const slMove = config.slMarginPct / (position.leverage * 100);
  const computedTp = position.side === 'long' ? avg * (1 + tpMove) : avg * (1 - tpMove);
  const computedSl = position.side === 'long' ? avg * (1 - slMove) : avg * (1 + slMove);
  const absTp = finite(position.takeProfitPrice) && (position.takeProfitPrice as number) > 0 ? position.takeProfitPrice as number : null;
  const absSl = finite(position.stopLossPrice) && (position.stopLossPrice as number) > 0 ? position.stopLossPrice as number : null;
  return {
    takeProfitPrice: absTp ?? computedTp,
    stopLossPrice: absSl ?? computedSl,
  };
}

export type ExitReason = 'take_profit' | 'stop_loss' | 'trailing_stop' | 'time_exit';

export type WebGridTrailingStopLevel = { armed: boolean; stopPrice: number | null };

/**
 * 트레일링 스톱 수준 계산.
 * - 유리한 방향 가격 극단(favorableExtreme)이 활성 기준(증거금 %)을 넘으면 armed.
 * - 손절선은 (고점 - 되돌림 한도)와 (왕복 비용을 덮는 본전가) 중 더 유리한 쪽으로 올린다.
 */
export function trailingStopLevel(input: {
  position: Pick<GridPosition, 'side' | 'leverage' | 'averageEntryPrice'>;
  favorableExtreme: number | null | undefined;
  config: WebGridConfig;
}): WebGridTrailingStopLevel {
  const { position, favorableExtreme, config } = input;
  const avg = position.averageEntryPrice;
  const armPct = finite(config.trailArmMarginPct) ? config.trailArmMarginPct : 0;
  const gapPct = finite(config.trailGapMarginPct) ? config.trailGapMarginPct : 0;
  if (armPct <= 0 || gapPct <= 0) return { armed: false, stopPrice: null };
  if (!finite(avg) || avg <= 0 || !finite(position.leverage) || position.leverage <= 0) return { armed: false, stopPrice: null };
  if (!finite(favorableExtreme) || (favorableExtreme as number) <= 0) return { armed: false, stopPrice: null };
  const extreme = favorableExtreme as number;
  const favorableMovePct = position.side === 'long'
    ? ((extreme - avg) / avg) * 100
    : ((avg - extreme) / avg) * 100;
  const favorableMarginPct = favorableMovePct * position.leverage;
  if (favorableMarginPct < armPct) return { armed: false, stopPrice: null };
  const gapPricePct = gapPct / position.leverage;
  const costPricePct = ((finite(config.feeRatePct) ? config.feeRatePct : 0) + (finite(config.slippagePct) ? config.slippagePct : 0)) * 2;
  const breakeven = position.side === 'long' ? avg * (1 + costPricePct / 100) : avg * (1 - costPricePct / 100);
  const trail = position.side === 'long' ? extreme * (1 - gapPricePct / 100) : extreme * (1 + gapPricePct / 100);
  const stopPrice = position.side === 'long' ? Math.max(breakeven, trail) : Math.min(breakeven, trail);
  return { armed: true, stopPrice };
}

/**
 * 거래소 보호 예약주문 가격.
 * - 트레일링 활성 시 고정 익절 주문은 걸지 않는다(고점 추적을 막지 않도록).
 * - 유리한 가격 극단(favorableExtreme)을 알면 트레일링이 활성된 뒤의 손절선을 거래소 손절주문 가격으로 쓴다.
 *   (기존에는 거래소 손절이 진입가 -2% 원위치에 남아, 30초 틱 사이 급락 시 트레일링 대신 큰 손실로 체결됐다.)
 */
export function protectionOrderPrices(
  position: Pick<GridPosition, 'side' | 'leverage' | 'averageEntryPrice' | 'takeProfitPrice' | 'stopLossPrice'> & { trailingDisabled?: boolean | null },
  config: WebGridConfig = DEFAULT_WEB_GRID_CONFIG,
  favorableExtreme: number | null | undefined = null,
): { takeProfitPrice: number | null; stopLossPrice: number | null } {
  const prices = exitPrices(position, config);
  const trailingOn = position.trailingDisabled !== true
    && finite(config.trailArmMarginPct) && config.trailArmMarginPct > 0
    && finite(config.trailGapMarginPct) && config.trailGapMarginPct > 0;
  const trailing = trailingOn
    ? trailingStopLevel({ position, favorableExtreme, config })
    : { armed: false, stopPrice: null };
  const stopLossPrice = trailing.armed && finite(trailing.stopPrice) && (trailing.stopPrice as number) > 0
    ? trailing.stopPrice
    : prices.stopLossPrice;
  return { takeProfitPrice: trailingOn ? null : prices.takeProfitPrice, stopLossPrice };
}

/** 청산 판정: 증거금 +40% 익절 / -12% 손절 / 24시간 시간청산(기본 설정 기준) */
export function evaluateExit(input: {
  position: GridPosition;
  price: number;
  nowMs: number;
  config: WebGridConfig;
  /** 보유 중 유리한 방향 가격 극단(롱=max, 숏=min) — 트레일링 스톱 판정에 쓴다. */
  favorableExtreme?: number | null;
}): { exit: boolean; reason: ExitReason | 'hold' | 'UNAVAILABLE'; pnlPercent: number | null } {
  const { position, price, nowMs, config } = input;
  if (position.status !== 'open') return { exit: false, reason: 'UNAVAILABLE', pnlPercent: null };
  const pnlPercent = positionMarginPnlPercent(position, price);
  if (pnlPercent == null) return { exit: false, reason: 'UNAVAILABLE', pnlPercent: null };
  // 1H 스윙 레인·검증 숏(trailingDisabled)은 고정 장벽만 사용한다 — 호출측 config와 무관하게 추적손절 비활성.
  const trailing = position.lane === 'swing1h' || position.trailingDisabled === true
    ? { armed: false, stopPrice: null }
    : trailingStopLevel({ position, favorableExtreme: input.favorableExtreme, config });
  // 절대가격(1H 스윙 ATR 기준)이 있으면 가격 기준으로 판정한다. 없으면 기존 증거금% 판정.
  const absTake = finite(position.takeProfitPrice) && (position.takeProfitPrice as number) > 0 ? position.takeProfitPrice as number : null;
  const absStop = finite(position.stopLossPrice) && (position.stopLossPrice as number) > 0 ? position.stopLossPrice as number : null;
  if (trailing.armed && trailing.stopPrice != null) {
    // 활성화된 뒤에는 고정 익절 대신 고점 추적 손절선을 쓴다(추세를 끝까지 따라간다).
    const hit = position.side === 'long' ? price <= trailing.stopPrice : price >= trailing.stopPrice;
    if (hit) return { exit: true, reason: 'trailing_stop', pnlPercent };
  } else if (absTake != null) {
    const hit = position.side === 'long' ? price >= absTake : price <= absTake;
    if (hit) return { exit: true, reason: 'take_profit', pnlPercent };
  } else if (pnlPercent >= config.tpMarginPct) {
    // 트레일링 비활성·미활성 상태에서는 기존 고정 익절을 유지한다.
    return { exit: true, reason: 'take_profit', pnlPercent };
  }
  if (absStop != null) {
    const hit = position.side === 'long' ? price <= absStop : price >= absStop;
    if (hit) return { exit: true, reason: 'stop_loss', pnlPercent };
  } else if (pnlPercent <= -config.slMarginPct) {
    return { exit: true, reason: 'stop_loss', pnlPercent };
  }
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
  /**
   * 손실 기반 차단(쿨다운·일일 손실한도·급락 롱 차단·증거금 버퍼)을 건너뛴다.
   * paper 전용(대표 지시 2026-12-20): 모의매매는 손실차단 없이 24시간 계속 돌려 학습 표본을 쌓는다.
   * live 는 항상 false 로 호출해 기존 안전장치를 유지한다.
   */
  ignoreLossGuards?: boolean;
};

/** 신규 진입 전 리스크 점검. 통과하지 못하면 사유를 돌려준다(주문 거부). */
export function evaluateEntryRisk(input: EntryRiskInput): { allowed: boolean; reasons: string[]; freeMarginAfterUsdt: number | null } {
  const { config, risk, nowMs } = input;
  const reasons: string[] = [];
  if (input.openPositions >= config.maxPositions) reasons.push('MAX_POSITIONS');
  const signalAtMs = Date.parse(input.signalAt);
  if (!Number.isFinite(signalAtMs)) reasons.push('SIGNAL_TIME_UNKNOWN');
  else if (nowMs - signalAtMs > config.signalTtlMinutes * 60_000) reasons.push('SIGNAL_EXPIRED');
  const skipLossGuards = input.ignoreLossGuards === true;
  if (!skipLossGuards && risk.cooldownUntil) {
    const until = Date.parse(risk.cooldownUntil);
    if (Number.isFinite(until) && nowMs < until) reasons.push('COOLDOWN_ACTIVE');
  }
  const dayStart = risk.dayStartEquityUsdt > 0 ? risk.dayStartEquityUsdt : config.capitalUsdt;
  const dailyPnlPct = dayStart > 0 ? (risk.realizedPnlTodayUsdt / dayStart) * 100 : 0;
  if (!skipLossGuards && dailyPnlPct <= -config.dailyLossLimitPct) reasons.push('DAILY_LOSS_LIMIT');
  if (!skipLossGuards && finite(input.btcChange24hPct) && input.btcChange24hPct <= config.crash24hPct && input.side === 'long') {
    reasons.push('CRASH_LONG_BLOCK');
  }
  if (!finite(input.equityUsdt) || input.equityUsdt <= 0) reasons.push('EQUITY_UNAVAILABLE');
  if (!finite(input.newMarginUsdt) || input.newMarginUsdt <= 0) reasons.push('MARGIN_UNAVAILABLE');
  const totalMarginAfter = input.usedMarginUsdt + input.newMarginUsdt;
  const freeAfter = finite(input.equityUsdt) ? input.equityUsdt - totalMarginAfter : null;
  if (!skipLossGuards && freeAfter != null && totalMarginAfter > 0) {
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
  // 쿨다운이 이미 끝났으면 연패 카운트를 새로 시작한다(끝난 뒤 첫 거래에서 또 바로 쿨다운이 걸리는 것을 막는다).
  const cooldownMs = risk.cooldownUntil ? Date.parse(risk.cooldownUntil) : Number.NaN;
  const cooldownExpired = risk.cooldownUntil != null && (!Number.isFinite(cooldownMs) || nowMs >= cooldownMs);
  const baseLosses = cooldownExpired ? 0 : risk.consecutiveLosses;
  const consecutiveLosses = loss ? baseLosses + 1 : 0;
  let cooldownUntil = cooldownExpired ? null : risk.cooldownUntil;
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
