/**
 * AGENT CONSOLE — LLM 해설 한 콜.
 *
 * - 새 공급자를 만들지 않고 기존 `/api/ai/chat`(Gemini 우선 → Groq 폴백)을 쓴다.
 * - 숫자는 서버가 계산한 요약을 그대로 넣고, 모델에는 해설만 요청한다.
 * - 같은 조건(종목·시간봉·마지막 봉·신호)이면 캐시를 재사용해 무료 쿼터를 아낀다.
 * - 실패하면 예외를 던지지 않고 사유를 돌려준다(화면은 규칙 기반 로그로 계속 동작).
 */
import type { ChartBoardSummary } from './chart-summary.ts';
import type { AnalysisMarket } from './analysis-selection';
import { formatAssetLabel } from './chart-display.ts';
import { directionSignalLabel, type TradeDirection } from './chart-direction.ts';

export type AgentExplanation = {
  lines: string[];
  provider: string | null;
  model: string | null;
  cached: boolean;
};

export type AgentExplanationFailure = {
  code: string;
  message: string;
};

const SIGNAL_LABEL: Record<ChartBoardSummary['signal'], string> = {
  WATCH: '관찰',
  HOLD: '유지',
  EXIT: '이탈',
};


function moneyText(value: number): string {
  // 소수점 정리 — 1,000 이상(주식 지지·저항 등)은 정수, 그 미만은 필요한 만큼만 남긴다.
  const digits = Math.abs(value) >= 1000 ? 0 : Math.abs(value) >= 1 ? 2 : 6;
  return value.toLocaleString('ko-KR', { maximumFractionDigits: digits });
}

function ratioText(value: number | null): string {
  return value == null || !Number.isFinite(value) ? '—' : `${Number(value.toFixed(1))}배`;
}

/** 보조지표 소수점 정리 — RSI는 정수, MACD는 1 이상이면 정수. */
function rsiText(value: number | null): string {
  return value == null || !Number.isFinite(value) ? '—' : String(Math.round(value));
}

function macdText(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs >= 1) return `${value > 0 ? '+' : '-'}${Math.round(abs)}`;
  return `${value > 0 ? '+' : ''}${value.toFixed(abs >= 0.01 ? 2 : 4)}`;
}

/**
 * 해설 갱신 구간 — 대표 지시("차트·분석 내용을 1분마다 최신 업데이트")에 맞춰
 * 모든 시간봉에서 1분 단위로 새로 묻는다. 값(종가·지표)은 항상 서버 요약에서 오고,
 * 구간은 "언제 다시 물을지"만 정한다.
 */
export function explanationRefreshBucket(_timeframe: string, nowMs = Date.now()): number {
  return Math.floor(nowMs / 60_000);
}

export function explanationSignature(input: {
  market: AnalysisMarket;
  symbol: string;
  timeframe: string;
  lastCandleTime: number | null;
  summary: ChartBoardSummary;
  refreshBucket?: number;
  direction?: TradeDirection;
}): string {
  return [
    input.market,
    input.symbol,
    input.timeframe,
    input.lastCandleTime ?? 'na',
    input.summary.signal,
    input.summary.trend,
    input.summary.rsi14 == null ? 'na' : input.summary.rsi14.toFixed(0),
    input.refreshBucket ?? 'na',
    ...(input.direction === 'short' ? ['short'] : []),
  ].join('|');
}

/** 모델에 보내는 메시지 — 사실(숫자)만 넣고 해설만 요청한다. */
/** /api/ai/chat 서버가 허용하는 시간봉(ai-chat.service.ts cleanContext와 동일). */
const AI_CHAT_CONTEXT_TIMEFRAMES = new Set(['1m', '3m', '5m', '15m', '30m', '60m', '1H', '4H', '1D']);

/** 서버 허용 시간봉만 전달하고, 월봉(1M)·주봉(1W)·전체(ALL) 등은 보내지 않는다. */
export function aiChatContextTimeframe(timeframe: string): string | undefined {
  return AI_CHAT_CONTEXT_TIMEFRAMES.has(timeframe) ? timeframe : undefined;
}

export function buildExplanationMessage(input: {
  market: AnalysisMarket;
  symbol: string;
  displayName: string;
  timeframeLabel: string;
  summary: ChartBoardSummary;
  dataStatusLabel: string;
  direction?: TradeDirection;
}): string {
  const { summary } = input;
  const short = input.direction === 'short';
  return [
    '[에이전트 콘솔 해설 요청]',
    `종목: ${formatAssetLabel(input.displayName, input.symbol)} · 시장: ${input.market} · 시간봉: ${input.timeframeLabel}`,
    short ? '관점: 숏 전용(가격 하락이 유리한 근거와 리스크 중심으로 해설)' : '관점: 롱 전용(가격 상승이 유리한 근거와 리스크 중심으로 해설)',
    `현재가: ${moneyText(summary.latestClose)} · 직전 봉 대비: ${summary.changePercent == null ? '—' : `${Number(summary.changePercent.toFixed(1))}%`}`,
    `추세: ${summary.trend} · 신호: ${summary.signal}${short ? ` (숏 관점 ${directionSignalLabel(summary.signal, 'short')})` : ''}`,
    `RSI14: ${rsiText(summary.rsi14)} · MACD hist: ${macdText(summary.macdHistogram)} · 거래량(20): ${ratioText(summary.volumeRatio20)}`,
    `지지: ${moneyText(summary.support)} · 저항: ${moneyText(summary.resistance)} · 무효화: ${moneyText(summary.invalidationReference)}`,
    `데이터 상태: ${input.dataStatusLabel}`,
    '요청: 위 수치만 근거로 3줄 이내로 해설하세요. 각 줄은 "추세:", "리스크:", "반대의견:"로 시작하고 40자 이내로 쓰세요.',
    '새 숫자를 만들지 말고, 매수·매도 지시나 수익 보장·목표가 단정 표현은 쓰지 마세요.',
  ].join('\n');
}

/** 모델 응답을 콘솔 줄로 자른다. 목록 기호/번호는 제거하고 3줄까지만 남긴다. */
export function splitExplanationAnswer(answer: string): string[] {
  return answer
    .split(/\r?\n/u)
    .map((line) => line.replace(/^\s*(?:[-*•·]|\d+[.)])\s*/u, '').trim())
    .filter((line) => line.length > 0)
    .slice(0, 3)
    .map((line) => (line.length > 90 ? `${line.slice(0, 88)}…` : line));
}

/** 규칙 요약에서 만드는 고정 추세 줄 — AI 문장이 규칙 판정과 어긋나지 않게 항상 이 줄을 쓴다. */
export function deterministicTrendLine(
  summary: ChartBoardSummary,
  timeframeLabel: string,
  direction: TradeDirection = 'long',
): string {
  const rsi = rsiText(summary.rsi14);
  const macd = macdText(summary.macdHistogram);
  if (direction === 'short') {
    const len = summary.trend === '중립' ? '중립' : summary.trend === '하락' ? '하락(숏 순풍)' : '상승(숏 역풍)';
    return `숏 관점: ${timeframeLabel} ${len} 추세 · 숏 신호 ${directionSignalLabel(summary.signal, 'short')} · RSI ${rsi} · MACD ${macd}`;
  }
  return `추세: ${timeframeLabel} ${summary.trend} 추세 · 신호 ${SIGNAL_LABEL[summary.signal]} · RSI ${rsi} · MACD ${macd}`;
}

function contradictsSummaryTrend(line: string, trend: ChartBoardSummary['trend']): boolean {
  if (/^반대\s*의견\s*[:：]/.test(line)) return false;
  if (trend === '상승') return /(하락|약세)\s*(추세|구조|세|전환|반전)/.test(line);
  if (trend === '하락') return /(상승|강세)\s*(추세|구조|세|전환|반전)/.test(line);
  return false;
}

/**
 * AI 문장 정합성 보정 — 종합분석과 실시간분석이 같은 규칙 요약을 말하도록
 * 추세 줄은 규칙 값으로 고정하고, 규칙 추세와 반대 방향을 단정하는 AI 줄은 버린다.
 */
export function reconcileExplanationLines(
  lines: string[],
  summary: ChartBoardSummary,
  timeframeLabel: string,
  direction: TradeDirection = 'long',
): string[] {
  const trendLine = deterministicTrendLine(summary, timeframeLabel, direction);
  const kept = lines
    .filter((line) => !/^추세\s*[:：]/.test(line))
    .filter((line) => !contradictsSummaryTrend(line, summary.trend))
    .slice(0, 2);
  return [trendLine, ...kept].slice(0, 3);
}

/**
 * 규칙 기반 해설 줄 — LLM을 호출하지 않고 서버가 계산한 지표 요약만으로 3줄을 만든다
 * (대표 지시 2026-12-19: AI 생중계 해설 문장도 규칙 기반으로, AI 호출 최소화).
 */
export function ruleExplanationLines(input: {
  timeframeLabel: string;
  summary: ChartBoardSummary;
  dataStatusLabel: string;
  direction?: TradeDirection;
}): string[] {
  const { summary } = input;
  const direction: TradeDirection = input.direction === 'short' ? 'short' : 'long';
  const trendLine = deterministicTrendLine(summary, input.timeframeLabel, direction);
  const rsiState = summary.rsi14 == null ? 'RSI —'
    : summary.rsi14 >= 70 ? `RSI ${rsiText(summary.rsi14)} 과열`
    : summary.rsi14 <= 30 ? `RSI ${rsiText(summary.rsi14)} 침체`
    : `RSI ${rsiText(summary.rsi14)} 중립`;
  const macdState = summary.macdHistogram == null ? 'MACD —' : `MACD ${macdText(summary.macdHistogram)}`;
  const riskLine = `리스크: 지지 ${moneyText(summary.support)} · 저항 ${moneyText(summary.resistance)} · 무효화 ${moneyText(summary.invalidationReference)} · ${rsiState} · ${macdState}`;
  const contra = direction === 'short'
    ? summary.trend === '하락'
      ? '반대의견: 숏 추격보다 저항 재확인 후 접근'
      : summary.trend === '상승'
        ? '반대의견: 숏 역풍 구간 — 반등 지속 시 손절 우선'
        : '반대의견: 방향 확인 전 숏 관망'
    : summary.trend === '상승'
      ? '반대의견: 추격 매수보다 지지 확인 후 접근'
      : summary.trend === '하락'
        ? '반대의견: 반등 시 저항 확인 필요'
        : '반대의견: 방향 확인 전 관망';
  const dataLine = input.dataStatusLabel && input.dataStatusLabel !== '정상'
    ? `${contra} · 데이터 ${input.dataStatusLabel}`
    : contra;
  return [trendLine, riskLine, dataLine].map((line) => (line.length > 110 ? `${line.slice(0, 108)}…` : line));
}

export async function fetchAgentExplanation(input: {
  market: AnalysisMarket;
  symbol: string;
  displayName: string;
  timeframe: string;
  timeframeLabel: string;
  summary: ChartBoardSummary;
  dataStatusLabel: string;
  lastCandleTime: number | null;
  /** 1분 갱신 구간 — 캐시 키에도 포함해 같은 분 안에서만 캐시를 재사용한다. */
  refreshBucket?: number;
  direction?: TradeDirection;
  /** 정밀분석 버튼: 캐시·간격 대기(45초)를 건너뛰고 지금 바로 새로 묻는다. */
  force?: boolean;
  signal: AbortSignal;
}): Promise<{ ok: true; value: AgentExplanation } | { ok: false; failure: AgentExplanationFailure }> {
  if (input.signal.aborted) {
    return { ok: false, failure: { code: 'AI_CONSOLE_ABORTED', message: '요청 취소' } };
  }
  // LLM 호출 없이 규칙 요약으로만 해설을 만든다(네트워크·쿼터 사용 0).
  const lines = ruleExplanationLines({
    timeframeLabel: input.timeframeLabel,
    summary: input.summary,
    dataStatusLabel: input.dataStatusLabel,
    direction: input.direction,
  });
  const reconciled = reconcileExplanationLines(lines, input.summary, input.timeframeLabel, input.direction);
  const value: AgentExplanation = { lines: reconciled, provider: '규칙 기반', model: null, cached: false };
  return { ok: true, value };
}

/** 테스트용 — 캐시/간격 상태를 비운다. */
export function resetAgentExplanationCache(): void {
  // 규칙 기반으로 바뀌어 캐시 상태가 없다(기존 호출부 호환용).
}
