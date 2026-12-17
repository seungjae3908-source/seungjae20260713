/**
 * AGENT CONSOLE — LLM 해설 한 콜.
 *
 * - 새 공급자를 만들지 않고 기존 `/api/ai/chat`(Gemini 우선 → Groq 폴백)을 쓴다.
 * - 숫자는 서버가 계산한 요약을 그대로 넣고, 모델에는 해설만 요청한다.
 * - 같은 조건(종목·시간봉·마지막 봉·신호)이면 캐시를 재사용해 무료 쿼터를 아낀다.
 * - 실패하면 예외를 던지지 않고 사유를 돌려준다(화면은 규칙 기반 로그로 계속 동작).
 */
import { authorizedFetch } from './auth-fetch.ts';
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

const CACHE_TTL_MS = 60_000;
const MIN_REQUEST_INTERVAL_MS = 45_000;
const MAX_CACHE_ENTRIES = 60;

const SIGNAL_LABEL: Record<ChartBoardSummary['signal'], string> = {
  WATCH: '관찰',
  HOLD: '유지',
  EXIT: '이탈',
};

const cache = new Map<string, { at: number; value: AgentExplanation }>();
const lastRequestAt = new Map<string, number>();

function moneyText(value: number): string {
  return value.toLocaleString('ko-KR', { maximumFractionDigits: 4 });
}

function ratioText(value: number | null): string {
  return value == null || !Number.isFinite(value) ? '—' : `${value.toFixed(2)}배`;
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
    `현재가: ${moneyText(summary.latestClose)} · 직전 봉 대비: ${summary.changePercent == null ? '—' : `${summary.changePercent.toFixed(2)}%`}`,
    `추세: ${summary.trend} · 신호: ${summary.signal}${short ? ` (숏 관점 ${directionSignalLabel(summary.signal, 'short')})` : ''}`,
    `RSI14: ${summary.rsi14 == null ? '—' : summary.rsi14.toFixed(1)} · MACD hist: ${summary.macdHistogram == null ? '—' : summary.macdHistogram.toFixed(2)} · 거래량(20): ${ratioText(summary.volumeRatio20)}`,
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
  const rsi = summary.rsi14 == null ? '—' : summary.rsi14.toFixed(1);
  const macd = summary.macdHistogram == null
    ? '—'
    : `${summary.macdHistogram >= 0 ? '+' : ''}${summary.macdHistogram.toFixed(2)}`;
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
  signal: AbortSignal;
}): Promise<{ ok: true; value: AgentExplanation } | { ok: false; failure: AgentExplanationFailure }> {
  const key = explanationSignature(input);
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return { ok: true, value: { ...cached.value, cached: true } };
  }
  if (Date.now() - (lastRequestAt.get(key) ?? 0) < MIN_REQUEST_INTERVAL_MS) {
    return { ok: false, failure: { code: 'AI_CONSOLE_COOLDOWN', message: '해설 요청 간격 대기 중' } };
  }
  lastRequestAt.set(key, Date.now());

  try {
    // 서버(/api/ai/chat)는 1m~1D만 받는다. 월봉(1M)·주봉(1W) 등 차트 전용 시간봉을
    // 그대로 보내면 400(AI_CHAT_INVALID_CONTEXT)이 나므로, 시간봉만 비워 보낸다.
    const contextTimeframe = aiChatContextTimeframe(input.timeframe);
    const response = await authorizedFetch('/api/ai/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: buildExplanationMessage(input),
        context: {
          market: input.market,
          symbol: input.symbol,
          displayName: input.displayName,
          ticker: input.symbol,
          ...(contextTimeframe ? { timeframe: contextTimeframe } : {}),
        },
      }),
      signal: input.signal,
    });
    const payload = await response.json().catch(() => null) as {
      ok?: boolean;
      answer?: string;
      provider?: string | null;
      model?: string | null;
      error?: string;
      message?: string;
    } | null;
    if (!response.ok || !payload?.ok) {
      const code = payload?.error ?? `HTTP_${response.status}`;
      return {
        ok: false,
        failure: {
          code,
          message: code === 'AI_CHAT_RATE_LIMITED'
            ? '해설 요청이 많아 잠시 대기합니다'
            : payload?.message ?? 'AI 해설을 받지 못했습니다',
        },
      };
    }
    const lines = splitExplanationAnswer(payload.answer ?? '');
    if (lines.length === 0) {
      return { ok: false, failure: { code: 'AI_CONSOLE_EMPTY', message: 'AI 해설이 비어 있습니다' } };
    }
    const reconciled = reconcileExplanationLines(lines, input.summary, input.timeframeLabel, input.direction);
    const value: AgentExplanation = {
      lines: reconciled,
      provider: payload.provider ?? null,
      model: payload.model ?? null,
      cached: false,
    };
    if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 20);
      for (const [oldKey] of oldest) cache.delete(oldKey);
    }
    cache.set(key, { at: Date.now(), value });
    return { ok: true, value };
  } catch (cause) {
    if (input.signal.aborted) {
      return { ok: false, failure: { code: 'AI_CONSOLE_ABORTED', message: '요청 취소' } };
    }
    return {
      ok: false,
      failure: {
        code: 'AI_CONSOLE_FAILED',
        message: cause instanceof Error ? cause.message : 'AI 해설을 받지 못했습니다',
      },
    };
  }
}

/** 테스트용 — 캐시/간격 상태를 비운다. */
export function resetAgentExplanationCache(): void {
  cache.clear();
  lastRequestAt.clear();
}
