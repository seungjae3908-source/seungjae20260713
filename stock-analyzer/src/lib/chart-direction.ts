/**
 * 코인 선물 롱/숏 전용 관점.
 *
 * 원칙:
 * - 지표 숫자(RSI·MACD·지지·저항·추세)는 바꾸지 않는다. 실제 계산값 그대로 둔다.
 * - '숏 모드'는 같은 값을 숏 포지션(=가격 하락이 유리) 기준으로 해석만 바꾼다.
 *   예: 상승 추세는 숏에 역풍, 하락 추세는 숏에 순풍.
 * - 값이 없으면 만들어내지 않는다.
 */
import type { ChartBoardSignal, ChartBoardSummary, ChartBoardTrend } from './chart-summary.ts';

export type TradeDirection = 'long' | 'short';

export type DirectionTone = 'ok' | 'warn' | 'error' | 'idle';

/** 신호 라벨 — 롱 기준 신호를 방향 관점의 표현으로 바꾼다. */
export function directionSignalLabel(signal: ChartBoardSignal, direction: TradeDirection): string {
  if (direction === 'long') {
    return signal === 'WATCH' ? '관찰' : signal === 'HOLD' ? '유지' : '이탈';
  }
  // 숏 관점: 롱 '유지'(상승 지속)는 숏에 역풍, 롱 '이탈'(하락 지속)은 숏에 유지.
  return signal === 'WATCH' ? '관찰' : signal === 'HOLD' ? '역풍' : '유지';
}

export function directionSignalTone(signal: ChartBoardSignal, direction: TradeDirection): DirectionTone {
  if (direction === 'long') {
    return signal === 'HOLD' ? 'ok' : signal === 'EXIT' ? 'error' : 'idle';
  }
  return signal === 'EXIT' ? 'ok' : signal === 'HOLD' ? 'error' : 'idle';
}

/** 추세 색 — 숏 관점에서는 하락이 유리(초록), 상승이 불리(빨강). */
export function directionTrendTone(trend: ChartBoardTrend, direction: TradeDirection): DirectionTone {
  if (trend === '중립') return 'idle';
  const favorable = direction === 'long' ? trend === '상승' : trend === '하락';
  return favorable ? 'ok' : 'error';
}

/** 숏 관점에서 상승/하락이 유리한지 한 단어로. 값이 중립이면 중립. */
export function directionBiasLabel(trend: ChartBoardTrend, direction: TradeDirection): { label: string; tone: DirectionTone } {
  if (trend === '중립') return { label: '중립', tone: 'idle' };
  const favorable = direction === 'long' ? trend === '상승' : trend === '하락';
  if (direction === 'long') {
    return { label: favorable ? '상승 우위' : '하락 우위', tone: favorable ? 'ok' : 'error' };
  }
  return { label: favorable ? '숏 유리' : '숏 불리', tone: favorable ? 'ok' : 'error' };
}

/** 다중 시간봉 종합판정 라벨 — 같은 점수를 방향 관점으로 표현한다. */
export function directionVerdictLabel(
  verdict: '상승 우위' | '하락 우위' | '혼조' | '판정 불가',
  direction: TradeDirection,
): string {
  if (direction === 'long' || verdict === '혼조' || verdict === '판정 불가') return verdict;
  if (verdict === '하락 우위') return '숏 유리';
  return '숏 불리';
}

export function directionVerdictTone(
  verdict: '상승 우위' | '하락 우위' | '혼조' | '판정 불가',
  direction: TradeDirection,
): DirectionTone {
  if (verdict === '판정 불가') return 'idle';
  if (verdict === '혼조') return 'warn';
  if (direction === 'long') return verdict === '상승 우위' ? 'ok' : 'error';
  return verdict === '하락 우위' ? 'ok' : 'error';
}

export function directionLabel(direction: TradeDirection): string {
  return direction === 'long' ? '롱 모드' : '숏 모드';
}

/** 종합분석 상단 한 줄 요약 — 방향 관점 문구. */
export function directionTrendNote(trend: ChartBoardTrend, direction: TradeDirection): string {
  if (trend === '중립') return '방향 미결 · 관찰';
  if (direction === 'long') return trend === '상승' ? '롱 순풍' : '롱 역풍';
  return trend === '하락' ? '숏 순풍' : '숏 역풍';
}

/** 종합분석 상단 판정 — 신호를 방향 관점으로 표현한다. */
export function directionVerdictChip(
  summary: Pick<ChartBoardSummary, 'signal' | 'trend'> | null,
  dataStatus: 'ok' | 'insufficient' | 'unavailable' | 'stale' | 'delayed' | 'loading',
  staleBecauseClosed: boolean,
  direction: TradeDirection,
): { label: string; tone: DirectionTone } {
  if (dataStatus === 'unavailable') return { label: '연결 오류', tone: 'error' };
  if (staleBecauseClosed) return { label: '장 마감', tone: 'idle' };
  if (dataStatus === 'stale' || dataStatus === 'insufficient') return { label: '판정 대기', tone: 'warn' };
  if (dataStatus === 'loading') return { label: '판정 대기', tone: 'idle' };
  if (!summary) return { label: '판정 대기', tone: 'idle' };
  const label = directionSignalLabel(summary.signal, direction);
  const tone = directionSignalTone(summary.signal, direction);
  if (direction === 'long') {
    return { label: summary.signal === 'HOLD' ? '유지 판정' : summary.signal === 'EXIT' ? '이탈 판정' : '관찰 중', tone };
  }
  return { label: summary.signal === 'EXIT' ? '숏 유지' : summary.signal === 'HOLD' ? '숏 역풍' : '숏 관찰', tone };
}
