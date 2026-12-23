/**
 * 리치트레이딩(richtrading) 실행 규칙 — 참고 이식본.
 *
 * 출처: https://richtrading.github.io/j/#office 의 **공개 프론트엔드 파일**에서 확인된 값만 옮겼다.
 * 확인된 것은 "신호를 받은 뒤 얼마로 · 몇 배로 · 언제 거절할지"라는 실행 규칙이다.
 * 방향(롱/숏)을 정하는 판단 로직은 그쪽 서버 안에 있어서 공개 파일에 없으므로 이 파일에도 없다.
 *
 * 정직 규칙:
 * - 여기 있는 숫자는 우리가 만든 값이 아니라 원본 상수를 그대로 옮긴 것이다.
 * - 적용할 때는 이 앱 서버가 강제하는 상한(레버리지·보유비중)에 맞춰 **깎아서** 쓴다.
 *   깎인 항목은 `buildRichtradePreset` 의 notes 로 돌려주고 화면에 그대로 표시한다.
 * - 이 모듈은 주문을 내지 않는다. 실거래 여부는 서버 게이트가 정한다.
 * - 원본에는 하루 손실한도·연속 손실 차단이 **없다**(주석에 삭제했다고 적혀 있다).
 *   우리 앱의 리스크 엔진은 지우지 않고 그대로 유지한다.
 */

export const RICHTRADE_SOURCE_URL = 'https://richtrading.github.io/j/#office';
export const RICHTRADE_SOURCE_NOTE =
  '공개 프론트엔드에서 확인된 실행 규칙. 방향 판단(두뇌)은 비공개라 옮길 수 없음.';

export type RichtradeWeather = 'clear' | 'cloudy' | 'storm';

export const RICHTRADE_RULES = {
  /** 신호 유효시간 — 넘으면 폐기 */
  signalTtlMs: 10 * 60 * 1000,
  /** 신호 후 이만큼 넘게 움직였으면 "늦은 진입" */
  lateEntryMovePercent: 1,
  /** 늦은 진입 허용 폭 — 배율 구간에 따라 다르다 */
  lateEntryMaxDriftPercent: { highLeverage: 8, lowLeverage: 30 },
  /** 위 구간을 가르는 배율 */
  leverageBands: { high: 21, low: 5 },
  /** 신호가 ↔ 실제가 차이 이 값을 넘으면 주문 거부(bad_signal) */
  slippageRejectPercent: 2,
  /** 기준 잔고 미만이면 진입하지 않는다 */
  minBalanceUsdt: 10,
  /** 사용 가능 잔고 중 실제로 쓰는 비율 */
  usableBalancePercent: 95,
  /** 1차 진입 증거금 비중 */
  firstEntryMarginPercent: 13,
  /** 익절 — 증거금 기준 */
  takeProfitMarginPercent: 10,
  /** 추가 진입(물타기) 단계별 비중 — 남은 운용금액 대비 */
  addOnAllocationPercent: [15, 33, 100],
  /** 시장 "날씨"별 레버리지 */
  weatherLeverage: { clear: 50, cloudy: 40, storm: 30 },
  /** 원본 허용 배율 구간 */
  leverageRange: { min: 5, max: 50 },
  /** 신호 판단에 쓰는 봉 */
  candleTimeframe: '5m',
} as const;

/** 변동성(봉 평균 변동 %)으로 시장 날씨를 정한다 — 원본 기준: 0.15% 이하 맑음, 0.6% 초과 폭풍 */
export function weatherForVolatility(volatilityPercent: number | null | undefined): RichtradeWeather | null {
  if (volatilityPercent == null || !Number.isFinite(volatilityPercent) || volatilityPercent < 0) return null;
  if (volatilityPercent <= 0.15) return 'clear';
  if (volatilityPercent > 0.6) return 'storm';
  return 'cloudy';
}

/** 원본 배율을 이 앱의 서버 상한까지 깎는다. 0 이하/비정상 값은 상한으로 본다. */
export function capLeverage(requested: number, maximum: number): number {
  const max = Number.isFinite(maximum) && maximum > 0 ? maximum : 1;
  const value = Number.isFinite(requested) && requested > 0 ? requested : max;
  return Math.min(max, Math.max(1, Math.round(value)));
}

/** 익절가까지의 가격 변동 % — 증거금 +10% 를 배율로 나눈 값 */
export function takeProfitPricePercent(leverage: number): number | null {
  if (!Number.isFinite(leverage) || leverage <= 0) return null;
  return Number((RICHTRADE_RULES.takeProfitMarginPercent / leverage).toFixed(4));
}

/**
 * 청산까지의 대략적 가격 여유 % — isolated · 유지증거금 무시한 근사값.
 * 실제 청산가는 거래소 계산식이 우선이며 이 값은 참고용이다.
 */
export function approximateLiquidationDistancePercent(leverage: number): number | null {
  if (!Number.isFinite(leverage) || leverage <= 0) return null;
  return Number((100 / leverage).toFixed(2));
}

export type EntryGateCode = 'OK' | 'STALE_SIGNAL' | 'BAD_SIGNAL' | 'LATE_ENTRY';

export interface EntryGateInput {
  signalGeneratedAtMs: number | null;
  nowMs: number;
  signalPrice: number | null;
  currentPrice: number | null;
  leverage: number;
}

export interface EntryGateResult {
  allowed: boolean;
  code: EntryGateCode;
  /** 화면에 그대로 쓸 수 있는 한국어 사유 */
  reason: string;
  /** 신호가 대비 움직인 % (계산 불가면 null) */
  movePercent: number | null;
  /** 이 배율에서 허용되는 늦은 진입 폭 % */
  allowedDriftPercent: number;
}

/** 신호를 받은 뒤 실제로 진입해도 되는지 — 원본의 3중 게이트를 그대로 옮긴 것 */
export function evaluateEntryGate(input: EntryGateInput): EntryGateResult {
  const band = input.leverage >= RICHTRADE_RULES.leverageBands.high
    ? RICHTRADE_RULES.lateEntryMaxDriftPercent.highLeverage
    : RICHTRADE_RULES.lateEntryMaxDriftPercent.lowLeverage;

  const moved = input.signalPrice != null && input.currentPrice != null
    && Number.isFinite(input.signalPrice) && Number.isFinite(input.currentPrice)
    && input.signalPrice > 0
    ? Math.abs((input.currentPrice - input.signalPrice) / input.signalPrice) * 100
    : null;

  if (input.signalGeneratedAtMs == null || !Number.isFinite(input.signalGeneratedAtMs)) {
    return { allowed: false, code: 'STALE_SIGNAL', reason: '신호 발생 시각이 없어 폐기했습니다.', movePercent: moved, allowedDriftPercent: band };
  }
  const ageMs = input.nowMs - input.signalGeneratedAtMs;
  if (ageMs > RICHTRADE_RULES.signalTtlMs) {
    const minutes = Math.floor(ageMs / 60000);
    return {
      allowed: false,
      code: 'STALE_SIGNAL',
      reason: `신호가 ${minutes}분 지나 유효시간(10분)을 넘었습니다.`,
      movePercent: moved,
      allowedDriftPercent: band,
    };
  }
  if (moved == null) {
    return { allowed: false, code: 'BAD_SIGNAL', reason: '신호가 또는 현재가가 없어 차이를 확인할 수 없습니다.', movePercent: null, allowedDriftPercent: band };
  }
  if (moved > RICHTRADE_RULES.slippageRejectPercent) {
    return {
      allowed: false,
      code: 'BAD_SIGNAL',
      reason: `신호가와 현재가 차이가 ${moved.toFixed(2)}% (허용 2%)로 벌어져 주문을 거부합니다.`,
      movePercent: moved,
      allowedDriftPercent: band,
    };
  }
  if (moved > RICHTRADE_RULES.lateEntryMovePercent) {
    const allowed = moved <= band;
    return {
      allowed,
      code: allowed ? 'OK' : 'LATE_ENTRY',
      reason: allowed
        ? `늦은 진입이지만 ${band}% 이내(${moved.toFixed(2)}%)라 허용합니다.`
        : `늦은 진입 한도(${band}%)를 넘었습니다(${moved.toFixed(2)}%).`,
      movePercent: moved,
      allowedDriftPercent: band,
    };
  }
  return { allowed: true, code: 'OK', reason: `신호 대비 ${moved.toFixed(2)}% 움직임 — 즉시 진입 가능 구간입니다.`, movePercent: moved, allowedDriftPercent: band };
}

/** 추가 진입(물타기) 단계별 금액 — 남은 운용금액 기준 */
export function addOnPlan(remainingCapital: number, steps = RICHTRADE_RULES.addOnAllocationPercent): number[] {
  if (!Number.isFinite(remainingCapital) || remainingCapital <= 0) return [];
  return steps.map((percent) => Math.floor(remainingCapital * percent / 100));
}

/** 화면 표시용 규칙 요약 — 숫자를 지어내지 않고 상수에서만 만든다 */
export function richtradeRuleRows(): Array<{ label: string; value: string; note: string }> {
  const { high, low } = RICHTRADE_RULES.leverageBands;
  const { highLeverage, lowLeverage } = RICHTRADE_RULES.lateEntryMaxDriftPercent;
  const tp2 = takeProfitPricePercent(2);
  return [
    { label: '신호 유효시간', value: '10분', note: '넘으면 폐기' },
    { label: '늦은 진입', value: `1% 초과 시 검사`, note: `${high}~50배는 ${highLeverage}% 이내 · ${low}~20배는 ${lowLeverage}% 이내만 허용` },
    { label: '슬리피지 거부', value: '2% 초과', note: '신호가 ↔ 실제가 차이' },
    { label: '1차 진입', value: '증거금 13%', note: '사용 가능 잔고의 95% 한도 안에서' },
    { label: '익절', value: '증거금 +10%', note: `가격으로는 10÷배율 (2배면 ${tp2}%)` },
    { label: '추가 진입', value: '15 · 33 · 100%', note: '남은 운용금액 대비 단계 비중' },
    { label: '날씨별 배율', value: '맑음 50 · 흐림 40 · 폭풍 30', note: '변동성 0.15% 이하 상향 · 0.6% 초과 제한' },
    { label: '최소 잔고', value: '10 USDT', note: '미만이면 진입하지 않음' },
    { label: '기준 봉', value: '5분 완료봉', note: '진행 중 봉은 쓰지 않음' },
  ];
}

/** 이 앱에 반영할 설정값 — 서버 상한에 맞춰 깎고, 깎인 항목은 notes 로 남긴다 */
export function buildRichtradePreset(input: {
  totalCapitalKrw: number;
  maximumBitgetLeverage: number;
  initialMaxOrderKrw?: number;
}): {
  bitgetLeverage: number;
  maxOrderKrw: number;
  maxOpenPositions: number;
  maxAssetPercent: number;
  notes: string[];
} {
  const notes: string[] = [];
  const leverage = capLeverage(RICHTRADE_RULES.weatherLeverage.clear, input.maximumBitgetLeverage);
  if (leverage < RICHTRADE_RULES.weatherLeverage.clear) {
    notes.push(`배율 ${RICHTRADE_RULES.weatherLeverage.clear}배 → 이 앱 서버 상한 ${leverage}배로 제한`);
  }

  const capital = Number.isFinite(input.totalCapitalKrw) && input.totalCapitalKrw > 0 ? input.totalCapitalKrw : 0;
  const rawOrder = Math.floor(capital * RICHTRADE_RULES.firstEntryMarginPercent / 100);
  const hardCap = Number.isFinite(input.initialMaxOrderKrw) && (input.initialMaxOrderKrw ?? 0) > 0
    ? input.initialMaxOrderKrw as number
    : rawOrder;
  const maxOrderKrw = Math.min(rawOrder, hardCap) || rawOrder;
  notes.push(`1회 주문 = 총 운용금액의 ${RICHTRADE_RULES.firstEntryMarginPercent}% → ${maxOrderKrw.toLocaleString('ko-KR')}원`);
  if (rawOrder > hardCap) notes.push(`초기 최대 주문 한도 ${hardCap.toLocaleString('ko-KR')}원에 맞춰 깎음`);

  const maxOpenPositions = 3;
  notes.push('동시 보유 3종목 (원본과 동일)');

  const requestedAssetPercent = RICHTRADE_RULES.usableBalancePercent;
  const maxAssetPercent = Math.min(requestedAssetPercent, 30);
  notes.push(`사용 가능 잔고 ${requestedAssetPercent}% → 이 앱 보유비중 상한 ${maxAssetPercent}%로 제한`);

  notes.push('일일 손실한도·연속 손실 차단은 원본에 없지만 이 앱 리스크 엔진은 유지');

  return { bitgetLeverage: leverage, maxOrderKrw, maxOpenPositions, maxAssetPercent, notes };
}
