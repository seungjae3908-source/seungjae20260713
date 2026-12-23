/**
 * AGENT CONSOLE 피드 — 선택 종목의 차트 요약이 "실제로 바뀔 때만" 한 줄씩 쌓는다.
 *
 * 정직 규칙:
 * - 값이 그대로면 줄을 만들지 않는다(가짜 진행/추임새 금지).
 * - 새 숫자를 지어내지 않는다. 요약에 들어 있는 값만 인용한다.
 * - 데이터가 지연/오류면 분석 대신 점검 줄('데이터 지연 · 분석 보류')만 남긴다.
 */
import type { ChartBoardSignal, ChartBoardSummary } from './chart-summary.ts';
import { formatAssetLabel, type ChartDataStatus } from './chart-display.ts';
import type { RoomId } from './pixel-floor.ts';
import {
  directionSignalLabel,
  directionSignalTone,
  directionTrendNote,
  type TradeDirection,
} from './chart-direction.ts';

export type AgentFeedKind = '분석' | '점검';
export type AgentFeedTone = 'ok' | 'warn' | 'error' | 'idle';

export type AgentFeedLine = {
  id: number;
  /** null 이면 시각 없는 상태 줄(서버 상태 등). */
  at: number | null;
  dept: RoomId;
  kind: AgentFeedKind;
  text: string;
  tone: AgentFeedTone;
};

export type AgentFeedDraft = {
  dept: RoomId;
  kind: AgentFeedKind;
  text: string;
  tone: AgentFeedTone;
};

export type AgentFeedContext = {
  displayName: string;
  symbol: string;
  timeframeLabel: string;
};

export const SIGNAL_TEXT: Record<ChartBoardSignal, string> = { WATCH: '관찰', HOLD: '유지', EXIT: '이탈' };

const SIGNAL_TONE: Record<ChartBoardSignal, AgentFeedTone> = { WATCH: 'warn', HOLD: 'ok', EXIT: 'error' };

export const DATA_STATUS_TEXT: Record<ChartDataStatus, string> = {
  ok: '정상',
  delayed: '지연',
  stale: '오래된 데이터',
  insufficient: '데이터 부족',
  unavailable: '연결 오류',
  loading: '확인 중',
};

export const DATA_STATUS_TONE: Record<ChartDataStatus, AgentFeedTone> = {
  ok: 'ok',
  delayed: 'warn',
  stale: 'warn',
  insufficient: 'idle',
  unavailable: 'error',
  loading: 'idle',
};

/**
 * 분석 줄을 만들 수 있는 상태.
 * stale(오래된 데이터)은 마지막 완료봉 기준 분석을 계속 하되 상태 줄로 정직하게
 * 남긴다. 휴장·공급자 지연 때 분석이 통째로 멈춰 화면이 굳는 것을 막는다.
 */
export function analysisAllowed(status: ChartDataStatus): boolean {
  return status === 'ok' || status === 'delayed' || status === 'stale';
}

/** 기준(종목·시간봉)이 바뀌었을 때의 첫 줄. */
export function contextLine(context: AgentFeedContext): AgentFeedDraft {
  return {
    dept: 'market',
    kind: '점검',
    text: `기준 변경 · ${formatAssetLabel(context.displayName, context.symbol)} · ${context.timeframeLabel}`,
    tone: 'idle',
  };
}

export function dataStatusLine(previous: ChartDataStatus | null, next: ChartDataStatus): AgentFeedDraft | null {
  if (previous === next) return null;
  // 정상·데이터 부족·확인 중은 점검 줄로 남기지 않는다(화면에는 실제 값만 보여준다).
  if (next === 'ok' || next === 'insufficient' || next === 'loading') return null;
  return {
    dept: 'market',
    kind: '점검',
    text: previous == null || previous === 'loading'
      ? `데이터 상태 ${DATA_STATUS_TEXT[next]}`
      : `데이터 상태 ${DATA_STATUS_TEXT[previous]} → ${DATA_STATUS_TEXT[next]}`,
    tone: DATA_STATUS_TONE[next],
  };
}

function percentText(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return `${value >= 0 ? '+' : ''}${Number(value.toFixed(1))}%`;
}

function rsiText(value: number | null): string {
  return value == null || !Number.isFinite(value) ? '—' : String(Math.round(value));
}

function rsiBucket(value: number | null): 'low' | 'mid' | 'high' | null {
  if (value == null || !Number.isFinite(value)) return null;
  if (value <= 30) return 'low';
  if (value >= 70) return 'high';
  return 'mid';
}

function numberText(value: number, digits = 2): string {
  const max = Math.abs(value) >= 1000 ? 0 : digits;
  return value.toLocaleString('ko-KR', { maximumFractionDigits: max });
}

/**
 * 직전 요약과 새 요약을 비교해 바뀐 것만 줄로 만든다.
 * 첫 요약(prev == null)이면 현재 상태 한 줄만 만든다.
 */
export function chartDiffLines(
  previous: ChartBoardSummary | null,
  next: ChartBoardSummary | null,
  direction: TradeDirection = 'long',
): AgentFeedDraft[] {
  if (!next) return [];
  const short = direction === 'short';
  const sigText = (signal: ChartBoardSummary['signal']) => (short ? directionSignalLabel(signal, 'short') : SIGNAL_TEXT[signal]);
  const sigTone = (signal: ChartBoardSummary['signal']) => (short ? directionSignalTone(signal, 'short') : SIGNAL_TONE[signal]);
  const trendTone = (trend: ChartBoardSummary['trend']): AgentFeedTone => {
    if (trend === '중립') return 'idle';
    if (!short) return trend === '상승' ? 'ok' : 'error';
    return trend === '하락' ? 'ok' : 'error';
  };
  if (!previous) {
    return [{
      dept: 'market',
      kind: '분석',
      text: short
        ? `숏 분석 시작 · 추세 ${next.trend}(${directionTrendNote(next.trend, 'short')}) · 숏 신호 ${sigText(next.signal)} · RSI ${rsiText(next.rsi14)}`
        : `분석 시작 · 추세 ${next.trend} · 신호 ${sigText(next.signal)} · RSI ${rsiText(next.rsi14)}`,
      tone: sigTone(next.signal),
    }];
  }

  const drafts: AgentFeedDraft[] = [];

  if (previous.signal !== next.signal) {
    drafts.push({
      dept: 'market',
      kind: '분석',
      text: short
        ? `숏 신호 ${sigText(previous.signal)} → ${sigText(next.signal)} (추세 ${next.trend})`
        : `신호 ${SIGNAL_TEXT[previous.signal]} → ${SIGNAL_TEXT[next.signal]} (추세 ${next.trend})`,
      tone: sigTone(next.signal),
    });
  } else if (previous.trend !== next.trend) {
    drafts.push({
      dept: 'market',
      kind: '분석',
      text: short
        ? `추세 ${previous.trend} → ${next.trend} · 숏 신호 ${sigText(next.signal)}`
        : `추세 ${previous.trend} → ${next.trend} · 신호 ${SIGNAL_TEXT[next.signal]}`,
      tone: trendTone(next.trend),
    });
  }

  if (previous.latestClose <= previous.resistance && next.latestClose > next.resistance) {
    drafts.push({
      dept: 'market',
      kind: '분석',
      text: short
        ? `저항 ${numberText(next.resistance)} 돌파(숏 관점 불리) · 종가 ${numberText(next.latestClose)}`
        : `저항 ${numberText(next.resistance)} 돌파 · 종가 ${numberText(next.latestClose)}`,
      tone: short ? 'warn' : 'ok',
    });
  } else if (previous.latestClose >= previous.support && next.latestClose < next.support) {
    drafts.push({
      dept: 'market',
      kind: '분석',
      text: short
        ? `지지 ${numberText(next.support)} 이탈(숏 관점 유리) · 종가 ${numberText(next.latestClose)}`
        : `지지 ${numberText(next.support)} 이탈 · 종가 ${numberText(next.latestClose)}`,
      tone: short ? 'ok' : 'error',
    });
  }

  const previousRsi = rsiBucket(previous.rsi14);
  const nextRsi = rsiBucket(next.rsi14);
  if (next.rsi14 != null && previousRsi !== nextRsi) {
    drafts.push({
      dept: 'market',
      kind: '분석',
      text: nextRsi === 'low'
        ? `RSI14 ${rsiText(next.rsi14)} · 과매도 구간(30 이하)`
        : nextRsi === 'high'
          ? `RSI14 ${rsiText(next.rsi14)} · 과열 구간(70 이상)`
          : `RSI14 ${rsiText(next.rsi14)} · 중립 구간 복귀`,
      tone: nextRsi === 'low' ? 'warn' : nextRsi === 'high' ? 'warn' : 'idle',
    });
  }

  const previousMacd = previous.macdHistogram;
  const nextMacd = next.macdHistogram;
  if (previousMacd != null && nextMacd != null && (previousMacd < 0) !== (nextMacd < 0)) {
    drafts.push({
      dept: 'market',
      kind: '분석',
      text: `MACD hist ${nextMacd >= 0 ? '양전환' : '음전환'} (${Math.abs(nextMacd) >= 1 ? Math.round(nextMacd) : Number(nextMacd.toFixed(2))})`,
      tone: nextMacd >= 0 ? 'ok' : 'error',
    });
  }

  if ((previous.pattern?.label ?? '') !== (next.pattern?.label ?? '')) {
    drafts.push({
      dept: 'market',
      kind: '분석',
      text: next.pattern
        ? `패턴 ${next.pattern.label} · ${next.pattern.status === 'confirmed' ? '확인됨' : next.pattern.status === 'invalidated' ? '무효' : '형성 중'}`
        : '패턴 없음으로 복귀',
      tone: 'idle',
    });
  }

  if (previous.closedCandles !== next.closedCandles) {
    drafts.push({
      dept: 'market',
      kind: '점검',
      text: `봉 마감 반영 · 직전 봉 대비 ${percentText(next.changePercent)}`,
      tone: 'idle',
    });
  }

  return drafts;
}

/** 1분 갱신 줄에 쓰는 가격 표기 — 값 크기에 따라 소수 자리를 정한다. */
function clockPriceText(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const digits = Math.abs(value) >= 1000 ? 0 : Math.abs(value) >= 100 ? 1 : Math.abs(value) >= 1 ? 2 : Math.abs(value) >= 0.01 ? 4 : 6;
  return value.toLocaleString('ko-KR', { maximumFractionDigits: digits });
}

/**
 * 1분마다 남기는 현재 상태 한 줄 — "AI · 5분봉 MA20 47,592 아래로 눌려 있어요" 형태.
 * 값은 요약과 MA20 실값만 인용하고, 없으면 '확인 불가'로 쓴다(0으로 지어내지 않음).
 */
export function minuteSnapshotLine(input: {
  timeframeLabel: string;
  latestClose: number;
  changePercent: number | null;
  sma20: number | null;
  rsi14?: number | null;
}): AgentFeedDraft {
  const closeText = clockPriceText(input.latestClose);
  const percent = input.changePercent == null ? null : percentText(input.changePercent);
  const ma20 = input.sma20;
  const suffix = percent ? ` · 직전 봉 대비 ${percent}` : '';
  if (ma20 == null || !Number.isFinite(ma20)) {
    return {
      dept: 'market',
      kind: '분석',
      text: `${input.timeframeLabel} MA20 확인 불가 · 현재 ${closeText}${suffix}`,
      tone: 'idle',
    };
  }
  const maText = clockPriceText(ma20);
  if (input.latestClose > ma20) {
    return {
      dept: 'market',
      kind: '분석',
      text: `${input.timeframeLabel} MA20 ${maText} 위에서 버티는 중 · 현재 ${closeText}${suffix}`,
      tone: 'ok',
    };
  }
  if (input.latestClose < ma20) {
    return {
      dept: 'market',
      kind: '분석',
      text: `${input.timeframeLabel} MA20 ${maText} 아래로 눌려 있어요 · 현재 ${closeText}${suffix}`,
      tone: 'warn',
    };
  }
  return {
    dept: 'market',
    kind: '분석',
    text: `${input.timeframeLabel} MA20 ${maText} 부근에서 횡보 중 · 현재 ${closeText}${suffix}`,
    tone: 'idle',
  };
}

/** 같은 줄이 연속으로 쌓이지 않게 막는다. */
export function appendFeedLines(
  state: AgentFeedLine[],
  drafts: AgentFeedDraft[],
  at: number,
  nextId: () => number,
  limit = 40,
  options?: { skipDedupe?: boolean },
): AgentFeedLine[] {
  if (drafts.length === 0) return state;
  const next = [...state];
  let added = false;
  for (const draft of drafts) {
    const last = next[next.length - 1];
    if (!options?.skipDedupe && last && last.text === draft.text) continue;
    next.push({ id: nextId(), at, dept: draft.dept, kind: draft.kind, text: draft.text, tone: draft.tone });
    added = true;
  }
  // 새 줄이 하나도 없으면 상태를 그대로 돌려준다(불필요한 리렌더 방지).
  if (!added) return state;
  return next.length > limit ? next.slice(next.length - limit) : next;
}
