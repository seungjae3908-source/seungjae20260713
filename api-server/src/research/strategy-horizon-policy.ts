/**
 * 전략 모드(단타/스윙/포지션)별 보유 지평과 확률 정책.
 *
 * 원칙
 *  - "몇 시간 보유"는 그림자 결산 지평(shadowHorizonHours)과 같은 값을 쓴다. 화면·텔레그램·결산이
 *    서로 다른 지평을 말하면 검증이 무의미해지기 때문이다(5m=2시간, 15m=4시간, 60m=6시간, 4H=24시간, 1D=5거래일).
 *  - 승률·목표 도달 확률은 실측 재계산 표본만 적는다. 표본이 없으면 null 로 두고 "관찰 전용"이라고 말한다.
 *    (숫자를 지어내지 않는다.)
 *  - 확률의 기준: 신호 다음 봉 시가 진입, 손절=1.25 ATR(최소 가격 0.8%), 목표=1.5R(1차), 2.2R(2차),
 *    지평 안에 먼저 닿는 쪽. 같은 봉에서 손절·목표가 겹치면 손절 우선(보수적).
 *    (2026-12-23 목표 도달률 개선 + 워크포워드 검증: 1.0 ATR 안은 US_BULL_VOLUME LODO -0.00,
 *     F_BEAR_SHORT t 1.22 로 기대값이 무너져 1.25 ATR 채택. 도달률 21.8/25.4/34.0/24.4%,
 *     t 1.06/1.83/6.69/3.31, LODO 0.38/0.11/0.88/0.16 — 네 규칙 모두 표본외 안정.)
 *  - 유효 표본이 없는 레인(KR·SPOT)은 통계를 붙이지 않는다.
 */
import { shadowHorizonBars, shadowHorizonHours } from './signal-quality';
import type { SignalEdgeRule } from './signal-edge-policy';

export type StrategyHorizonLane = 'KR' | 'US' | 'SPOT' | 'FUTURES';
export type StrategyHorizonMode = 'scalping' | 'swing' | 'position';

export interface StrategyHorizonStats {
  sampleN: number;
  /** 지평 안에 목표/손절/시간종료 중 하나로 청산했을 때 비용 후 순손익 > 0 비율(%) */
  winRatePct: number | null;
  /** 1차 목표(1.5R)에 먼저 닿은 비율(%) */
  target1HitPct: number | null;
  /** 손절에 먼저 닿은 비율(%) */
  stopPct: number | null;
  /** 지평 종료까지 아무것도 닿지 않아 종가 청산한 비율(%) */
  timeoutPct: number | null;
  /** 거래당 평균 순손익(%) */
  netPct: number | null;
  /** 실증 검증 규칙 표본 여부 */
  verified: boolean;
  /** 채택한 청산 규칙 설명 */
  exitRule?: string;
  source: string;
}

export interface StrategyHorizonPolicy {
  mode: StrategyHorizonMode;
  modeLabel: '단타' | '스윙' | '포지션';
  timeframe: string;
  horizonHours: number;
  horizonBars: number;
  horizonLabel: string;
  stats: StrategyHorizonStats | null;
  note: string;
}

const MODE_LABEL: Readonly<Record<StrategyHorizonMode, StrategyHorizonPolicy['modeLabel']>> = Object.freeze({
  scalping: '단타', swing: '스윙', position: '포지션',
});

/** 시간봉 → 전략 모드(스캐너 규칙과 동일). */
export function horizonModeForTimeframe(timeframe: string): StrategyHorizonMode {
  if (['1m', '3m', '5m', '15m'].includes(timeframe)) return 'scalping';
  if (timeframe === '1D') return 'position';
  return 'swing';
}

function timeframeLabel(timeframe: string): string {
  if (timeframe === '1D') return '일봉';
  const minutes = timeframe.match(/^(\d+)m$/u);
  if (minutes) return `${minutes[1]}분봉`;
  const hours = timeframe.match(/^(\d+)H$/u);
  if (hours) return `${hours[1]}시간봉`;
  return timeframe;
}

export function horizonLabelFor(timeframe: string): string {
  const hours = shadowHorizonHours(timeframe);
  const bars = shadowHorizonBars(timeframe);
  if (timeframe === '1D') return `최대 ${Math.round(hours / 24)}거래일(${hours}시간)`;
  return `최대 ${hours}시간(${timeframeLabel(timeframe)} ${bars}봉)`;
}

/**
 * 실증 검증 규칙별 재계산 표본(2026-12-23).
 *  - 선물 4H 되돌림/하락추세 숏: Bitget 4H 35종목 × 1,217봉, 왕복비용 12bp.
 *  - 미국주식 1D: Yahoo 1D 58종목 × 1,252봉, 왕복비용 7bp.
 *  - US 4H HTF·FUTURES HTF: 그림자 결산 표본(EDGE 정책 observed 값).
 */
const RULE_STATS: Readonly<Partial<Record<SignalEdgeRule, StrategyHorizonStats>>> = Object.freeze({
  FUTURES_4H_PULLBACK: Object.freeze({
    sampleN: 696, winRatePct: 48.9, target1HitPct: 21.8, stopPct: 26.6, timeoutPct: 51.6, netPct: 0.58,
    verified: true, exitRule: '1차 목표(1.5R)에서 50% 익절 후 나머지 손절을 진입가로 이동', source: '선물 4H 되돌림 재계산(손절 1.25 ATR·목표 1.5R·24시간·12bp·분할청산)',
  }),
  FUTURES_4H_BEAR_TREND_SHORT: Object.freeze({
    sampleN: 5169, winRatePct: 47.6, target1HitPct: 25.4, stopPct: 38.3, timeoutPct: 36.3, netPct: 0.19,
    verified: true, exitRule: '1차 목표(1.5R)에서 50% 익절 후 나머지 손절을 진입가로 이동', source: '선물 4H 하락추세 숏 재계산(손절 1.25 ATR·목표 1.5R·24시간·12bp·분할청산)',
  }),
  US_1D_OVERSOLD_BOUNCE: Object.freeze({
    sampleN: 526, winRatePct: 62.5, target1HitPct: 34.0, stopPct: 26.2, timeoutPct: 39.7, netPct: 1.53,
    verified: true, exitRule: '1차 목표(1.5R) 전량 익절 (분할청산은 이 규칙에서 열위)', source: '미국주식 1D 과매도(RSI<25) 재계산(손절 1.25 ATR·목표 1.5R·5거래일·7bp)',
  }),
  US_1D_BULL_VOLUME: Object.freeze({
    sampleN: 2873, winRatePct: 48.1, target1HitPct: 24.4, stopPct: 37.0, timeoutPct: 38.6, netPct: 0.36,
    verified: true, exitRule: '1차 목표(1.5R)에서 50% 익절 후 나머지 손절을 진입가로 이동', source: '미국주식 1D 상승배열+거래량 재계산(손절 1.25 ATR·목표 1.5R·5거래일·7bp·분할청산)',
  }),
  US_4H_HTF: Object.freeze({
    sampleN: 33, winRatePct: 87.9, target1HitPct: null, stopPct: null, timeoutPct: null, netPct: 1.13,
    verified: true, source: '그림자 결산 US 4H 롱·상위추세≥0.8 (n=33·5종목)',
  }),
  FUTURES_HTF: Object.freeze({
    sampleN: 81, winRatePct: 42.0, target1HitPct: null, stopPct: null, timeoutPct: null, netPct: 0.71,
    verified: true, source: '그림자 결산 선물 상위추세 정렬 롱 (n=81·21종목)',
  }),
});

/** 단타(5분봉) 그림자 합격 표본 — 검증 표본이라기엔 너무 작아 관찰 전용으로만 표시한다. */
const SCALPING_SHADOW: Readonly<Partial<Record<StrategyHorizonLane, StrategyHorizonStats>>> = Object.freeze({
  FUTURES: Object.freeze({
    sampleN: 16, winRatePct: 44.0, target1HitPct: null, stopPct: null, timeoutPct: null, netPct: -0.27,
    verified: false, source: '그림자 5분봉 합격 표본 n=16(2026-12-15~23)',
  }),
});

function noteFor(input: { lane: StrategyHorizonLane; mode: StrategyHorizonMode; stats: StrategyHorizonStats | null }): string {
  const { lane, mode, stats } = input;
  if (lane === 'KR') return '국내주식은 비용 후 우위가 확인된 규칙이 없어 관찰 전용입니다(결산 n=938, 평균 -0.35%).';
  if (lane === 'SPOT') return '코인 현물은 비용 후 우위가 확인된 규칙이 없어 관찰 전용입니다(결산 n=1,304, 평균 -0.41%).';
  if (stats?.verified) return `검증 규칙 표본 기준입니다(${stats.source}).`;
  if (mode === 'scalping') return '단타는 아직 실증 검증 표본이 부족합니다 — 관찰 전용입니다.';
  return '이 조합은 실증 검증 표본이 없습니다 — 관찰 전용입니다.';
}

export function describeStrategyHorizon(input: {
  lane: StrategyHorizonLane;
  timeframe: string;
  mode?: StrategyHorizonMode | string | null;
  edgeRule?: SignalEdgeRule | null;
}): StrategyHorizonPolicy {
  const mode: StrategyHorizonMode = input.mode === 'scalping' || input.mode === 'swing' || input.mode === 'position'
    ? input.mode
    : horizonModeForTimeframe(input.timeframe);
  const rule = input.edgeRule ?? null;
  let stats: StrategyHorizonStats | null = rule ? (RULE_STATS[rule] ?? null) : null;
  if (!stats && mode === 'scalping') stats = SCALPING_SHADOW[input.lane] ?? null;
  return {
    mode,
    modeLabel: MODE_LABEL[mode],
    timeframe: input.timeframe,
    horizonHours: shadowHorizonHours(input.timeframe),
    horizonBars: shadowHorizonBars(input.timeframe),
    horizonLabel: horizonLabelFor(input.timeframe),
    stats,
    note: noteFor({ lane: input.lane, mode, stats }),
  };
}

/** 웹·텔레그램 공용 한 줄 요약. 확률이 없으면 "확률 미확인"으로 남긴다. */
export function formatStrategyHorizonLine(policy: StrategyHorizonPolicy): string {
  const head = `${policy.modeLabel} · ${policy.horizonLabel} 보유`;
  const s = policy.stats;
  if (!s || s.winRatePct == null) return `${head} · 확률 미확인(관찰 전용)`;
  const parts = [`승률 ${s.winRatePct.toFixed(0)}%`];
  if (s.target1HitPct != null) parts.push(`1차 목표(1.5R) 도달 ${s.target1HitPct.toFixed(0)}%`);
  if (s.stopPct != null) parts.push(`손절 ${s.stopPct.toFixed(0)}%`);
  if (s.timeoutPct != null) parts.push(`시간종료 ${s.timeoutPct.toFixed(0)}%`);
  return `${head} · ${parts.join(' · ')} (n=${s.sampleN})`;
}
