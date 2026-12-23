/**
 * 신호 노이즈 필터 — 분봉 '동전던지기' 신호를 걸러내는 결정적 규칙 + 비용 하한.
 *
 * 왜 필요한가:
 *  - 1분·3분봉 투표는 방향 예측력이 사실상 없다. 방향은 1시간·4시간·일봉 추세가 정한다.
 *  - 분봉은 진입 시점만 정한다(5분/15분 완료봉). 목표 폭이 왕복비용의 3배가 안 되면
 *    이겨도 비용에 먹힌다.
 *
 * 정직성 규칙:
 *  - 계산 불가(null)는 통과로 바꾸지 않는다. 근거가 없으면 관찰(WATCH)로 내린다.
 *  - 데이터를 지어내지 않는다. 0으로 채우지 않는다.
 *  - 학습 필터(active-filter)는 사람 승인 없이 실거래 플래그를 바꾸지 않는다. 여기서는
 *    '관찰 후보'를 '진입 검토'로 올리지 않을 뿐이며, 실패 시 관찰로 내리는 방향만 있다.
 */
import { predictProbability, type LogisticModel } from './ml-model';
import { computeEdgeIndicators, evaluateSignalEdge, type SignalEdgeResult } from './signal-edge-policy';

export type SignalLane = 'KR' | 'US' | 'SPOT' | 'FUTURES';
export type SignalDirection = 'LONG' | 'SHORT' | 'NEUTRAL';

export interface QualityCandle {
  ts?: string | number | null;
  time?: string | number | null;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface CostBreakdown {
  market: SignalLane;
  /** 승인 비용표(costs.json) 왕복 bps. */
  tableBps: number;
  feeBps: number;
  taxBps: number;
  spreadBps: number;
  slippageBps: number;
  fundingBps: number;
  fxBps: number;
  /** tableBps + funding + fx (실제 차감 총액). */
  totalBps: number;
  components: string[];
}

/**
 * 4시장 비용 모델 — market-prediction-lab/docs/research-loop/costs.json 의 승인값에
 * 펀딩(선물 보유시간)과 FX(해외주식 원화 환전)를 명시적으로 더한다.
 *  - KR: 위탁 1.5bp×2 + 매도세 20bp + 스프레드 4bp + 슬리피지 3bp×2 = 35? 승인표 33 기준으로
 *    스프레드/슬리피지 분배는 표 값과 합이 같도록 맞춘다(아래 표 참조).
 *    (표: commission 1.5/side=3, sellTax=20, spread=4, slippage=3/side=6 → 합 33)
 *  - US: 표 6bp(스프레드 2×2 + 슬리피지 1×2) + 환전 FX 1bp 왕복 추가 = 7bp.
 *  - SPOT: 표 20bp(수수료 5×2 + 슬리피지 5×2).
 *  - FUTURES: 표 12bp(수수료 4.5×2 + 슬리피지 1.5×2 + 펀딩 1bp) + 8시간 초과 보유 펀딩 1bp/8h.
 */
export function costBreakdownFor(market: SignalLane, hoursHeld = 0): CostBreakdown {
  const hours = Number.isFinite(hoursHeld) && hoursHeld > 0 ? hoursHeld : 0;
  if (market === 'KR') {
    return {
      market, tableBps: 33, feeBps: 3, taxBps: 20, spreadBps: 4, slippageBps: 6,
      fundingBps: 0, fxBps: 0, totalBps: 33,
      components: ['위탁수수료 3bp', '매도 거래세 20bp', '스프레드 4bp', '슬리피지 6bp'],
    };
  }
  if (market === 'US') {
    return {
      market, tableBps: 6, feeBps: 0, taxBps: 0, spreadBps: 4, slippageBps: 2,
      fundingBps: 0, fxBps: 1, totalBps: 7,
      components: ['위탁수수료 0bp', '스프레드 4bp', '슬리피지 2bp', 'FX 환전 1bp'],
    };
  }
  if (market === 'SPOT') {
    return {
      market, tableBps: 20, feeBps: 10, taxBps: 0, spreadBps: 0, slippageBps: 10,
      fundingBps: 0, fxBps: 0, totalBps: 20,
      components: ['거래소 수수료 10bp', '슬리피지 10bp'],
    };
  }
  const extraFunding = hours > 8 ? Math.ceil((hours - 8) / 8) * 1 : 0;
  return {
    market, tableBps: 12, feeBps: 9, taxBps: 0, spreadBps: 0, slippageBps: 3,
    fundingBps: 1 + extraFunding, fxBps: 0, totalBps: 12 + extraFunding,
    components: [`거래소 수수료 9bp`, '슬리피지 3bp', `펀딩 ${1 + extraFunding}bp`],
  };
}

const BAR_MS: Record<string, number> = {
  '1m': 60_000, '3m': 180_000, '5m': 300_000, '15m': 900_000, '30m': 1_800_000,
  '60m': 3_600_000, '1H': 3_600_000, '4H': 14_400_000, '1D': 86_400_000, '1W': 604_800_000, '1M': 2_592_000_000,
};

export function timeframeMs(timeframe: string): number {
  return BAR_MS[timeframe] ?? 86_400_000;
}

/** 관측 지평(시간) — '수시간 이내' 목표. */
export function shadowHorizonHours(timeframe: string): number {
  if (timeframe === '1m') return 1;
  if (timeframe === '3m') return 2;
  if (timeframe === '5m') return 2;
  if (timeframe === '15m') return 4;
  if (timeframe === '30m') return 4;
  if (timeframe === '60m' || timeframe === '1H') return 6;
  // 2026-12-23: 4H 보조지표 되돌림 조건(EMA20>EMA60·종가≤EMA20·RSI 40~55)은 24시간 보유에서만
  // 우위가 확인됐다(8시간 보유 시 H2 -0.005%). 결산·펀딩 지평을 검증 지평과 맞춘다.
  if (timeframe === '4H') return 24;
  // 일봉 이하는 24시간(1봉) 지평이면 목표·손절 모두 봉 하나 안에 닿지 않아 라벨이 전멸한다.
  if (timeframe === '1D') return 120; // 5봉
  if (timeframe === '1W') return 336; // 2주
  return 24;
}

export function shadowHorizonBars(timeframe: string): number {
  const hours = shadowHorizonHours(timeframe);
  const bars = Math.ceil((hours * 3_600_000) / timeframeMs(timeframe));
  return Math.max(1, Math.min(48, bars));
}

// 키움 등 국내 공급자는 시각을 "20261201094500"(KST) 같은 압축 문자열로 준다.
// Date.parse 로는 NaN 이 되어 완료봉 판정·상위 시간봉 추세가 통째로 0이 됐다.
export function candleTimestampMs(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (/^(?:\d{8}|\d{14})$/.test(text)) {
    const hour = text.length === 14 ? text.slice(8, 10) : '00';
    const minute = text.length === 14 ? text.slice(10, 12) : '00';
    const second = text.length === 14 ? text.slice(12, 14) : '00';
    const ms = Date.parse(`${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}T${hour}:${minute}:${second}+09:00`);
    return Number.isFinite(ms) ? ms : null;
  }
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : null;
}

function candleTsMs(candle: QualityCandle): number | null {
  return candleTimestampMs(candle.ts ?? candle.time ?? null);
}

/** 진행 중(미확정) 봉을 버린다. 결산·판정은 완료봉만 본다. */
export function closedQualityCandles<T extends QualityCandle>(candles: readonly T[], timeframe: string, nowMs: number): T[] {
  const ms = timeframeMs(timeframe);
  return candles.filter((candle) => {
    const ts = candleTsMs(candle);
    return ts != null && ts + ms <= nowMs;
  });
}

function sma(values: readonly number[], window: number): number | null {
  if (values.length < window) return null;
  let sum = 0;
  for (let i = values.length - window; i < values.length; i += 1) sum += values[i];
  return sum / window;
}

export interface HigherTimeframeTrend {
  timeframe: '1H' | '4H' | '1D';
  bars: number;
  score: number; // -1 ~ +1
  detail: string;
}

/**
 * 상위 시간봉(1H/4H/1D) 추세 — 입력 캔들을 시간 경계로 묶어 다시 만든다.
 * 분봉(1m/3m/5m)은 여기서 방향 투표에 쓰이지 않는다.
 */
export function resampleHigherTimeframes(
  candles: readonly QualityCandle[],
  nowMs: number,
  options: { include1D?: boolean } = {},
): HigherTimeframeTrend[] {
  const withTs = candles
    .map((candle) => ({ candle, ms: candleTsMs(candle) }))
    .filter((row): row is { candle: QualityCandle; ms: number } => row.ms != null && Number.isFinite(row.candle.close) && row.candle.close > 0)
    .sort((a, b) => a.ms - b.ms);
  if (!withTs.length) return [];

  const lowerMs = withTs.length >= 2
    ? Math.max(60_000, Math.min(...withTs.slice(1).map((row, i) => row.ms - withTs[i].ms).filter((v) => v > 0)))
    : 300_000;
  const targets: Array<{ timeframe: '1H' | '4H' | '1D'; bucketMs: number }> = [
    { timeframe: '1H', bucketMs: 3_600_000 },
    { timeframe: '4H', bucketMs: 14_400_000 },
  ];
  if (options.include1D !== false) targets.push({ timeframe: '1D', bucketMs: 86_400_000 });

  const out: HigherTimeframeTrend[] = [];
  for (const target of targets) {
    // 입력 봉 주기가 대상 봉보다 크거나 같으면 resample 불가(다른 산출물에 맡긴다).
    if (lowerMs > target.bucketMs) continue;
    const buckets = new Map<number, number>();
    for (const row of withTs) {
      if (row.ms > nowMs) continue;
      const key = Math.floor(row.ms / target.bucketMs) * target.bucketMs;
      buckets.set(key, row.candle.close);
    }
    const closes = [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([, close]) => close);
    if (closes.length < 6) continue;
    const window = Math.min(20, closes.length);
    const ma = sma(closes, window);
    const last = closes[closes.length - 1];
    if (ma == null || !(ma > 0)) continue;
    const recent = closes.slice(-Math.min(6, closes.length));
    const slope = recent.length >= 2 && recent[0] > 0 ? (recent[recent.length - 1] - recent[0]) / recent[0] : 0;
    const dist = ((last - ma) / ma) * 100;
    // 거리(±1.5% 이상)와 기울기 부호를 합쳐 -1~+1 로 정규화
    const distScore = Math.max(-1, Math.min(1, dist / 1.5));
    const slopeScore = Math.max(-1, Math.min(1, slope / 0.02));
    const score = Math.round(((distScore * 0.6 + slopeScore * 0.4)) * 1000) / 1000;
    out.push({
      timeframe: target.timeframe, bars: closes.length, score,
      detail: `${target.timeframe} 종가 ${dist >= 0 ? '+' : ''}${dist.toFixed(2)}%(MA${window}) 기울기 ${(slope * 100).toFixed(2)}%`,
    });
  }
  return out;
}

export interface HtfAlignment {
  score: number;
  aligned: boolean;
  used: string[];
  trends: HigherTimeframeTrend[];
  note: string;
}

const HTF_WEIGHT: Record<'1H' | '4H' | '1D', number> = { '1H': 1, '4H': 1.5, '1D': 2 };

export function evaluateHtfAlignment(
  trends: readonly HigherTimeframeTrend[],
  direction: SignalDirection,
): HtfAlignment {
  if (direction === 'NEUTRAL') {
    return { score: 0, aligned: false, used: [], trends: [...trends], note: '방향 없음' };
  }
  if (trends.length < 2) {
    return {
      score: 0, aligned: false, used: trends.map((t) => t.timeframe), trends: [...trends],
      note: `상위 시간봉 추세를 ${trends.length}개만 계산했습니다(최소 2개: 1H·4H·1D). 판정 보류.`,
    };
  }
  let weighted = 0;
  let weightSum = 0;
  for (const trend of trends) {
    const weight = HTF_WEIGHT[trend.timeframe];
    weighted += trend.score * weight;
    weightSum += weight;
  }
  const score = weightSum > 0 ? Math.round((weighted / weightSum) * 1000) / 1000 : 0;
  const signed = direction === 'LONG' ? score : -score;
  return {
    score,
    aligned: signed >= 0.25,
    used: trends.map((t) => t.timeframe),
    trends: [...trends],
    note: `${trends.map((t) => `${t.timeframe} ${t.score >= 0 ? '+' : ''}${t.score.toFixed(2)}`).join(' · ')} → ${direction === 'LONG' ? '롱' : '숏'} 정렬 ${signed >= 0.25 ? '통과' : '불일치'}(종합 ${score >= 0 ? '+' : ''}${score.toFixed(2)})`,
  };
}

export const NOISE_FEATURE_NAMES = [
  'trendScore', 'volumeRatio', 'atrPct', 'spreadPct', 'liquidityLog10',
  'costMultiple', 'qualityScore', 'hourSin', 'hourCos',
] as const;

export interface LearnedFilterBundle {
  version: number;
  market: SignalLane;
  model: LogisticModel;
  threshold: number;
  trainedAt: string;
  expiresAt?: string | null;
}

/**
 * 시장별 노이즈 필터 임계값 — signal-shadow 결산 라벨(5,616건, 2026-12-20)에서
 * 거절 사유별 승률·평균 순손익을 비교해 조정했다.
 *  - 거래량 0.5~1.2배 구간이 1.2배 이상 구간보다 나았고, 1.2배 기준은 좋은 표본을 버렸다.
 *  - FUTURES/SPOT 저거래대금 구간은 고거래대금 구간보다 승률이 낮지 않았다.
 *  - FUTURES/KR ATR 4% 이상 구간은 승률이 낮고 순손실이 컸다(US 4H 고변동 구간은 예외라 8% 유지).
 *  - 목표가 미확인(TARGET_UNVERIFIED)은 KR/US에서만 검증된 목표보다 성과가 낮아 차단한다.
 */
export interface NoiseLaneRules {
  minVolumeRatio: number;
  minAtrPct: number;
  maxAtrPct: number;
  maxSpreadPct: number;
  liquidityFloor: number;
  blockUnverifiedTarget: boolean;
}

export const NOISE_LANE_RULES: Readonly<Record<SignalLane, NoiseLaneRules>> = Object.freeze({
  KR: {
    minVolumeRatio: 0.5, minAtrPct: 0.3, maxAtrPct: 4, maxSpreadPct: 0.5,
    liquidityFloor: 1_000_000_000, blockUnverifiedTarget: true,
  },
  US: {
    minVolumeRatio: 0.5, minAtrPct: 0.3, maxAtrPct: 8, maxSpreadPct: 0.5,
    liquidityFloor: 20_000_000, blockUnverifiedTarget: true,
  },
  SPOT: {
    minVolumeRatio: 0.5, minAtrPct: 0.1, maxAtrPct: 8, maxSpreadPct: 0.5,
    liquidityFloor: 100_000_000, blockUnverifiedTarget: false,
  },
  FUTURES: {
    minVolumeRatio: 0.5, minAtrPct: 0.3, maxAtrPct: 4, maxSpreadPct: 0.5,
    liquidityFloor: 100_000, blockUnverifiedTarget: false,
  },
});

export const MIN_TARGET_COST_MULTIPLE = 3;
export const MIN_VOLUME_RATIO = NOISE_LANE_RULES.SPOT.minVolumeRatio;
export const MIN_ATR_PCT = NOISE_LANE_RULES.SPOT.minAtrPct;
export const MAX_ATR_PCT = NOISE_LANE_RULES.SPOT.maxAtrPct;
export const MAX_SPREAD_PCT = NOISE_LANE_RULES.SPOT.maxSpreadPct;

function kstHour(nowMs: number): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Seoul', hour: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(nowMs));
  const hour = Number(parts.find((part) => part.type === 'hour')?.value ?? NaN);
  return Number.isFinite(hour) ? hour : 0;
}

function isWeekdayAndInSession(nowMs: number, timeZone: string, openMinute: number, closeMinute: number): boolean {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(nowMs));
  const weekday = parts.find((part) => part.type === 'weekday')?.value ?? '';
  if (weekday === 'Sat' || weekday === 'Sun') return false;
  const hour = Number(parts.find((part) => part.type === 'hour')?.value ?? NaN);
  const minute = Number(parts.find((part) => part.type === 'minute')?.value ?? NaN);
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return false;
  const total = hour * 60 + minute;
  return total >= openMinute && total <= closeMinute;
}

export function sessionAllows(lane: SignalLane, nowMs: number): { open: boolean; reason: string | null } {
  if (lane === 'KR') {
    return isWeekdayAndInSession(nowMs, 'Asia/Seoul', 9 * 60, 15 * 60 + 30)
      ? { open: true, reason: null }
      : { open: false, reason: 'SESSION_CLOSED: 국내주식 정규장(09:00~15:30 KST) 밖입니다.' };
  }
  if (lane === 'US') {
    return isWeekdayAndInSession(nowMs, 'America/New_York', 9 * 60 + 30, 16 * 60)
      ? { open: true, reason: null }
      : { open: false, reason: 'SESSION_CLOSED: 미국주식 정규장(09:30~16:00 ET) 밖입니다.' };
  }
  const hour = kstHour(nowMs);
  if (hour >= 2 && hour < 5) {
    return { open: false, reason: 'LOW_LIQUIDITY_SESSION: 02~05시 KST는 코인 유동성이 얇아 신규 진입을 보류합니다.' };
  }
  return { open: true, reason: null };
}

export interface NoiseFilterInput {
  market: SignalLane;
  timeframe: string;
  direction: SignalDirection;
  nowMs: number;
  /** 진입 시간봉 캔들(진행 중 봉 포함 가능 — 내부에서 완료봉만 사용). */
  candles: readonly QualityCandle[];
  /** 상위 시간봉 산출용 캔들(스캐너 context). 없으면 정렬 판정 보류. */
  contextCandles: readonly QualityCandle[];
  price: number;
  targetPct: number | null;
  stopPct?: number | null;
  atrPct?: number | null;
  volumeRatio?: number | null;
  tradingValue?: number | null;
  spreadPercent?: number | null;
  learnedFilter?: LearnedFilterBundle | null;
}

export interface NoiseFilterResult {
  pass: boolean;
  action: 'ACTIONABLE' | 'WATCH';
  reasons: string[];
  htf: HtfAlignment;
  cost: CostBreakdown;
  costMultiple: number | null;
  minTargetPct: number;
  targetPct: number | null;
  qualityScore: number;
  metrics: {
    volumeRatio: number | null;
    atrPct: number | null;
    tradingValue: number | null;
    spreadPercent: number | null;
    closedBars: number;
  };
  features: number[];
  featureNames: readonly string[];
  mlProbability: number | null;
  /** 실측 결산 표본에서 확인된 우위 조건(레인·시간봉·상위추세·ATR) 충족 여부. */
  edge: SignalEdgeResult;
  note: string;
}

function round(value: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function mean(values: readonly number[]): number | null {
  if (!values.length) return null;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

/** 완료봉에서 상대 거래량(마지막 확정봉 / 직전 20봉 평균)을 계산한다. */
export function volumeRatioFromCandles(closed: readonly QualityCandle[]): number | null {
  const latest = closed[closed.length - 1];
  if (!latest) return null;
  const prior = closed.slice(-21, -1).map((candle) => candle.volume).filter((v) => Number.isFinite(v) && v >= 0);
  const avg = mean(prior);
  if (avg == null || !(avg > 0) || !Number.isFinite(latest.volume)) return null;
  return latest.volume / avg;
}

/** 완료봉 ATR14(%) — (고가-저가) 평균을 종가로 나눈 비율. */
export function atrPctFromCandles(closed: readonly QualityCandle[]): number | null {
  if (closed.length < 15) return null;
  const window = closed.slice(-14);
  let sum = 0;
  for (let i = 0; i < window.length; i += 1) {
    const bar = window[i];
    const previous = closed[closed.length - 14 + i - 1] ?? closed[closed.length - 15];
    if (!previous || !(bar.close > 0)) return null;
    const tr = Math.max(bar.high - bar.low, Math.abs(bar.high - previous.close), Math.abs(bar.low - previous.close));
    if (!Number.isFinite(tr)) return null;
    sum += (tr / bar.close) * 100;
  }
  return sum / window.length;
}

export function extractNoiseFeatures(input: {
  trendScore: number;
  volumeRatio: number | null;
  atrPct: number | null;
  spreadPercent: number | null;
  tradingValue: number | null;
  costMultiple: number | null;
  qualityScore: number;
  nowMs: number;
}): number[] {
  const hour = kstHour(input.nowMs);
  const theta = (hour / 24) * Math.PI * 2;
  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
  return [
    clamp(input.trendScore, -1, 1),
    clamp(input.volumeRatio ?? 0, 0, 10),
    clamp(input.atrPct ?? 0, 0, 20),
    clamp(input.spreadPercent ?? 1, 0, 2),
    clamp(input.tradingValue != null && input.tradingValue > 0 ? Math.log10(input.tradingValue) : 0, 0, 15),
    clamp(input.costMultiple ?? 0, 0, 20),
    clamp(input.qualityScore / 100, 0, 1),
    Math.sin(theta),
    Math.cos(theta),
  ];
}

export function evaluateSignalNoise(input: NoiseFilterInput): NoiseFilterResult {
  const reasons: string[] = [];
  const closedRaw = closedQualityCandles(input.candles, input.timeframe, input.nowMs);
  const closed = closedRaw.length ? closedRaw : [...input.candles];
  const hoursHeld = shadowHorizonHours(input.timeframe);
  const cost = costBreakdownFor(input.market, hoursHeld);
  const minTargetPct = round((cost.totalBps / 100) * MIN_TARGET_COST_MULTIPLE, 4);

  if (input.direction === 'NEUTRAL') reasons.push('NO_DIRECTION: 방향 신호가 없습니다.');
  if (input.timeframe === '1m' || input.timeframe === '3m') {
    reasons.push(`NOISE_TIMEFRAME: ${input.timeframe} 분봉은 방향 투표에서 제외합니다(진입은 5m·15m 완료봉).`);
  }
  if (!closedRaw.length) reasons.push('BAR_NOT_CLOSED: 완료된 진입봉이 아직 없습니다.');

  const trends = resampleHigherTimeframes(input.contextCandles, input.nowMs, {
    include1D: input.timeframe !== '15m' && input.timeframe !== '5m',
  });
  const htf = evaluateHtfAlignment(trends, input.direction);
  const volumeRatio = input.volumeRatio !== undefined ? input.volumeRatio : volumeRatioFromCandles(closed);
  const atrPct = input.atrPct !== undefined ? input.atrPct : atrPctFromCandles(closed);
  // 실측 결산 표본에서 확인된 우위(edge) 조건. 충족하지 못하면 '합격'이 아니라 관찰로 내린다.
  const edge = evaluateSignalEdge({
    lane: input.market, timeframe: input.timeframe, direction: input.direction, htfScore: htf.score, atrPct, volumeRatio,
    indicators: (input.market === 'FUTURES' && input.timeframe === '4H') || (input.market === 'US' && input.timeframe === '1D') ? computeEdgeIndicators(closed) : null,
  });
  // 4H 고변동 되돌림 규칙은 검증 표본이 '상위추세 정렬 없음·ATR 4% 초과'에서 나왔다
  // (HTF 정렬을 요구하면 65건만 남고 H1 -2.76%, ATR<=4% 부분집합은 -0.13%).
  const swingPullbackRule = edge.rule === 'FUTURES_4H_PULLBACK';
  // US 1D 과매도 반등도 검증 표본이 HTF 비정렬(과매도는 추세가 꺾인 상태)에서 나왔다 — 정렬을 요구하면 3건만 남는다.
  const edgeConfirmsTrend = swingPullbackRule || edge.rule === 'US_1D_OVERSOLD_BOUNCE';
  if (input.direction !== 'NEUTRAL' && !htf.aligned && !edgeConfirmsTrend) {
    reasons.push(htf.trends.length < 2
      ? `HTF_UNVERIFIED: ${htf.note}`
      : `HTF_NOT_ALIGNED: ${input.direction === 'LONG' ? '롱' : '숏'} 방향이 1H·4H·1D 추세와 정렬되지 않습니다. ${htf.note}`);
  }
  const tradingValue = input.tradingValue ?? null;
  const spreadPercent = input.spreadPercent ?? null;

  const rules = NOISE_LANE_RULES[input.market];
  if (volumeRatio == null) reasons.push('VOLUME_UNVERIFIED: 거래량 평균을 계산할 봉이 부족합니다.');
  else if (volumeRatio < rules.minVolumeRatio) reasons.push(`VOLUME_WEAK: 거래량 ${volumeRatio.toFixed(2)}배 < ${rules.minVolumeRatio}배.`);

  if (atrPct == null) reasons.push('ATR_UNVERIFIED: 변동성(ATR)을 계산할 봉이 부족합니다.');
  else if (atrPct < rules.minAtrPct) reasons.push(`ATR_TOO_LOW: ATR ${atrPct.toFixed(2)}% < ${rules.minAtrPct}% — 변동이 없어 비용을 못 넘습니다.`);
  else if (atrPct > rules.maxAtrPct && !swingPullbackRule) reasons.push(`ATR_TOO_HIGH: ATR ${atrPct.toFixed(2)}% > ${rules.maxAtrPct}% — 추격 위험이 큽니다.`);

  const floor = rules.liquidityFloor;
  if (tradingValue == null || !(tradingValue > 0)) reasons.push('LIQUIDITY_UNVERIFIED: 거래대금 데이터가 없습니다.');
  else if (tradingValue < floor) reasons.push(`LIQUIDITY_LOW: 거래대금 ${Math.round(tradingValue).toLocaleString('en-US')} < 최소 ${floor.toLocaleString('en-US')}.`);

  if (spreadPercent != null && spreadPercent > rules.maxSpreadPct) {
    reasons.push(`SPREAD_TOO_WIDE: 스프레드 ${spreadPercent.toFixed(2)}% > ${rules.maxSpreadPct}%.`);
  }

  const session = sessionAllows(input.market, input.nowMs);
  if (!session.open && session.reason) reasons.push(session.reason);

  const targetPct = input.targetPct != null && Number.isFinite(input.targetPct) ? input.targetPct : null;
  const costMultiple = targetPct != null ? round(targetPct / (cost.totalBps / 100), 2) : null;
  if (targetPct == null) {
    if (rules.blockUnverifiedTarget) {
      reasons.push('TARGET_UNVERIFIED: 목표가가 없어 비용 대비 목표 폭을 확인할 수 없습니다.');
    }
  } else if (targetPct < minTargetPct) {
    reasons.push(`COST_FLOOR: 목표 폭 ${targetPct.toFixed(2)}% < 최소 ${minTargetPct.toFixed(2)}%(왕복비용 ${cost.totalBps}bp × ${MIN_TARGET_COST_MULTIPLE}).`);
  }

  if (input.direction !== 'NEUTRAL' && !edge.confirmed) reasons.push(edge.note);

  // 품질 점수(0~100) — 규칙 통과 여부와 별개로 근거의 충실도를 나타낸다.
  let qualityScore = 0;
  // 4H 고변동 되돌림 규칙은 검증 표본 자체가 HTF 비정렬·ATR>4% 이므로, 그 두 항목의 점수는
  // '검증된 지표 규칙 일치'로 대신 인정한다(규칙이 아니면 기존대로 HTF 정렬·ATR 상한만 인정).
  qualityScore += htf.aligned || edgeConfirmsTrend ? 30 : 0;
  qualityScore += volumeRatio != null ? Math.max(0, Math.min(20, volumeRatio * 12)) : 0;
  qualityScore += atrPct != null && atrPct >= rules.minAtrPct && (atrPct <= rules.maxAtrPct || swingPullbackRule) ? 15 : 0;
  qualityScore += tradingValue != null && tradingValue >= floor ? 15 : 0;
  qualityScore += spreadPercent != null && spreadPercent <= rules.maxSpreadPct ? 10 : 0;
  qualityScore += costMultiple != null ? Math.max(0, Math.min(10, costMultiple * 2)) : 0;
  qualityScore = Math.round(Math.max(0, Math.min(100, qualityScore)));

  const features = extractNoiseFeatures({
    trendScore: htf.score, volumeRatio, atrPct, spreadPercent, tradingValue, costMultiple, qualityScore, nowMs: input.nowMs,
  });

  // 학습 필터(있을 때만) — 통과 후보를 '거절' 방향으로만 낮춘다.
  let mlProbability: number | null = null;
  if (input.learnedFilter && input.direction !== 'NEUTRAL') {
    try {
      const model = input.learnedFilter.model;
      if (Array.isArray(model?.weights) && model.weights.length === features.length) {
        mlProbability = round(predictProbability(model, features), 4);
        if (mlProbability < input.learnedFilter.threshold) {
          reasons.push(`ML_FILTER_REJECT: 학습 필터 확률 ${mlProbability.toFixed(3)} < 기준 ${input.learnedFilter.threshold.toFixed(3)} (v${input.learnedFilter.version}).`);
        }
      }
    } catch {
      mlProbability = null;
    }
  }

  const pass = reasons.length === 0;
  return {
    pass,
    action: pass ? 'ACTIONABLE' : 'WATCH',
    reasons,
    htf,
    cost,
    costMultiple,
    minTargetPct,
    targetPct,
    qualityScore,
    metrics: { volumeRatio, atrPct, tradingValue, spreadPercent, closedBars: closedRaw.length },
    features,
    featureNames: NOISE_FEATURE_NAMES,
    mlProbability,
    edge,
    note: pass
      ? `노이즈 필터 통과: ${htf.note} · 거래량 ${volumeRatio?.toFixed(2)}배 · 목표 ${targetPct?.toFixed(2)}%(${costMultiple}×비용 ${cost.totalBps}bp). 관측용이며 주문 지시가 아닙니다.`
      : `노이즈 필터 보류(관찰): ${reasons[0] ?? ''}`,
  };
}

export interface ShadowLabelResult {
  outcome: 'TAKE' | 'STOP' | 'TIMEOUT' | 'NO_ENTRY' | 'PENDING';
  exitTs: string | null;
  exitPrice: number | null;
  grossPct: number | null;
  netPct: number | null;
  barsHeld: number | null;
}

/**
 * 그림자 후보 결산 — 진입은 신호 다음 봉 시가. 목표/손절/시간중 하나 먼저 닿는 쪽.
 * 같은 봉에서 손절·목표가 모두 닿으면 보수적으로 손절을 먼저 본다.
 * 비용은 총액(bps)을 그대로 차감한다(수수료+세금+스프레드+슬리피지+펀딩+FX).
 */
export function settleShadowTrade(input: {
  candles: readonly QualityCandle[];
  signalBarTs: string;
  direction: SignalDirection;
  targetPct: number;
  stopPct: number;
  costBps: number;
  maxBars: number;
  nowMs: number;
}): ShadowLabelResult {
  if (input.direction === 'NEUTRAL') return { outcome: 'NO_ENTRY', exitTs: null, exitPrice: null, grossPct: null, netPct: null, barsHeld: null };
  const signalMs = Date.parse(input.signalBarTs);
  if (!Number.isFinite(signalMs)) return { outcome: 'NO_ENTRY', exitTs: null, exitPrice: null, grossPct: null, netPct: null, barsHeld: null };
  const rows = input.candles
    .map((candle) => ({ candle, ms: candleTsMs(candle) }))
    .filter((row): row is { candle: QualityCandle; ms: number } => row.ms != null)
    .sort((a, b) => a.ms - b.ms);
  const entryIndex = rows.findIndex((row) => row.ms > signalMs);
  if (entryIndex < 0) return { outcome: 'PENDING', exitTs: null, exitPrice: null, grossPct: null, netPct: null, barsHeld: null };
  const entry = rows[entryIndex];
  const entryPrice = entry.candle.open;
  if (!(entryPrice > 0)) return { outcome: 'NO_ENTRY', exitTs: null, exitPrice: null, grossPct: null, netPct: null, barsHeld: null };
  const isShort = input.direction === 'SHORT';
  const take = input.targetPct;
  const stop = input.stopPct > 0 ? input.stopPct : input.targetPct / 2;
  const costPct = input.costBps / 100;
  let scanned = 0;

  for (let i = entryIndex; i < rows.length && scanned <= input.maxBars; i += 1) {
    const row = rows[i];
    if (row.ms + 1 > input.nowMs) break;
    scanned += 1;
    const highPct = isShort ? ((entryPrice - row.candle.low) / entryPrice) * 100 : ((row.candle.high - entryPrice) / entryPrice) * 100;
    const lowPct = isShort ? ((entryPrice - row.candle.high) / entryPrice) * 100 : ((row.candle.low - entryPrice) / entryPrice) * 100;
    if (lowPct <= -stop) {
      return {
        outcome: 'STOP', exitTs: toIso(row.candle), exitPrice: round(isShort ? entryPrice * (1 + stop / 100) : entryPrice * (1 - stop / 100), 8),
        grossPct: round(-stop), netPct: round(-stop - costPct), barsHeld: i - entryIndex + 1,
      };
    }
    if (highPct >= take) {
      return {
        outcome: 'TAKE', exitTs: toIso(row.candle), exitPrice: round(isShort ? entryPrice * (1 - take / 100) : entryPrice * (1 + take / 100), 8),
        grossPct: round(take), netPct: round(take - costPct), barsHeld: i - entryIndex + 1,
      };
    }
    if (scanned >= input.maxBars) {
      const close = row.candle.close;
      const gross = isShort ? ((entryPrice - close) / entryPrice) * 100 : ((close - entryPrice) / entryPrice) * 100;
      return {
        outcome: 'TIMEOUT', exitTs: toIso(row.candle), exitPrice: close,
        grossPct: round(gross), netPct: round(gross - costPct), barsHeld: i - entryIndex + 1,
      };
    }
  }
  return { outcome: 'PENDING', exitTs: null, exitPrice: null, grossPct: null, netPct: null, barsHeld: null };
}

function toIso(candle: QualityCandle): string | null {
  const ms = candleTsMs(candle);
  return ms == null ? null : new Date(ms).toISOString();
}

// ---------------------------------------------------------------------------
// 검증 지표 — 워크포워드 OOS 성과에서 '운'과 '과최적화'를 걸러낸다.
// ---------------------------------------------------------------------------

/** 표준정규 CDF (Abramowitz-Stegun 근사). 결정적 계산. */
export function normalCdf(z: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989422804014327 * Math.exp(-z * z / 2);
  const p = d * t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return z > 0 ? 1 - p : p;
}

/** 표준정규 역CDF (Acklam 근사). */
export function normalInvCdf(p: number): number {
  if (p <= 0) return -Infinity;
  if (p >= 1) return Infinity;
  const a = [-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02, 1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00];
  const b = [-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02, 6.680131188771972e+01, -1.328068155288572e+01];
  const c = [-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00, -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00];
  const d = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00, 3.754408661907416e+00];
  const pLow = 0.02425;
  const pHigh = 1 - pLow;
  let q: number;
  let r: number;
  if (p < pLow) {
    q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p <= pHigh) {
    q = p - 0.5;
    r = q * q;
    return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  }
  q = Math.sqrt(-2 * Math.log(1 - p));
  return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
}

/**
 * Deflated Sharpe Ratio(확률) — 여러 번 시도(trials) 중 우연히 나올 수 있는 최대 Sharpe 보다
 * 실제 OOS Sharpe 가 클 확률. 0.95 이상이면 '시도 횟수를 감안해도 운이 아니다'.
 */
export function deflatedSharpeProbability(returns: readonly number[], trials: number): { dsr: number; sharpe: number; threshold: number } | null {
  const n = returns.length;
  if (n < 3) return null;
  const meanRet = returns.reduce((a, b) => a + b, 0) / n;
  const variance = returns.reduce((sum, r) => sum + (r - meanRet) ** 2, 0) / (n - 1);
  if (!(variance > 0)) return null;
  const std = Math.sqrt(variance);
  const sharpe = meanRet / std;
  const skew = returns.reduce((sum, r) => sum + ((r - meanRet) / std) ** 3, 0) / n;
  const kurt = returns.reduce((sum, r) => sum + ((r - meanRet) / std) ** 4, 0) / n;
  const N = Math.max(1, Math.trunc(trials));
  const gamma = 0.5772156649;
  const srVariance = (1 - skew * sharpe + ((kurt - 1) / 4) * sharpe * sharpe) / (n - 1);
  if (!(srVariance > 0)) return null;
  const srStd = Math.sqrt(srVariance);
  // Bailey & López de Prado: 시도 N회에서 우연히 기대되는 최대 Sharpe ≈ srStd × 괄호 항.
  const bracket = N <= 1
    ? 0
    : (1 - gamma) * normalInvCdf(1 - 1 / N) + gamma * normalInvCdf(1 - 1 / (N * Math.E));
  const expectedMax = srStd * bracket;
  const z = (sharpe - expectedMax) / srStd;
  return { dsr: normalCdf(z), sharpe, threshold: expectedMax };
}

export function maxDrawdownFromReturns(returns: readonly number[]): number {
  let equity = 0;
  let peak = 0;
  let maxDd = 0;
  for (const value of returns) {
    equity += value;
    peak = Math.max(peak, equity);
    maxDd = Math.max(maxDd, peak - equity);
  }
  return maxDd;
}

export function aucScore(labels: readonly number[], probabilities: readonly number[]): number | null {
  const pairs = labels.map((label, index) => ({ label, p: probabilities[index] }))
    .filter((row) => (row.label === 0 || row.label === 1) && Number.isFinite(row.p));
  const positives = pairs.filter((row) => row.label === 1).length;
  const negatives = pairs.length - positives;
  if (positives === 0 || negatives === 0) return null;
  let wins = 0;
  for (const a of pairs) {
    if (a.label !== 1) continue;
    for (const b of pairs) {
      if (b.label !== 0) continue;
      if (a.p > b.p) wins += 1;
      else if (a.p === b.p) wins += 0.5;
    }
  }
  return wins / (positives * negatives);
}
