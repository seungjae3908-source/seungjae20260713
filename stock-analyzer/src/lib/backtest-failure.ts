/**
 * 백테스트 실패 분류(순수).
 *
 * 왜: 서버 계산이 25초 이상 걸리면 프록시/서버가 연결을 끊어 브라우저에는
 * "Failed to fetch" 같은 개발자 문구만 남았다(ROUND 90 모바일 실측). 사용자는
 * 기다리면 되는지, 기간을 줄여야 하는지, 로그인이 풀린 건지 구분할 수 없었다.
 *
 * 규칙: 전송 계층 오류를 사용자 안내 코드(BACKTEST_TIMEOUT / NETWORK_ERROR /
 * HTTP_<status>)로 정규화한다. 코드→한국어 문구 변환은 lib/error-reason.ts 가 맡는다.
 */

export type BacktestFailureCode =
  | 'BACKTEST_TIMEOUT'
  | 'BACKTEST_ABORTED'
  | 'NETWORK_ERROR'
  | 'HTTP_5xx'
  | 'HTTP_4xx'
  | 'BACKTEST_UNKNOWN';

export type BacktestFailure = {
  code: BacktestFailureCode;
  status: number | null;
  retryable: boolean;
  /** 기간/시간봉 조정이 도움이 되는 실패인지(시간 초과·5xx). */
  suggestRangeReduction: boolean;
  rawMessage: string | null;
};

export function isAbortLikeError(error: unknown): boolean {
  const name = String((error as { name?: string } | null)?.name ?? '');
  const message = String((error as { message?: string } | null)?.message ?? error ?? '');
  return name === 'AbortError' || name === 'TimeoutError' || /aborted|timeout|timed out/iu.test(message);
}

export function classifyBacktestFailure({ error = null, status = null, serverMessage = null }: {
  error?: unknown;
  status?: number | null;
  serverMessage?: string | null;
} = {}): BacktestFailure {
  const rawMessage = serverMessage ?? (error instanceof Error ? error.message : (error == null ? null : String(error)));
  if (isAbortLikeError(error)) {
    return { code: 'BACKTEST_TIMEOUT', status: Number.isFinite(Number(status)) ? Number(status) : null, retryable: true, suggestRangeReduction: true, rawMessage };
  }
  const code = Number(status);
  if (Number.isFinite(code) && code >= 500) {
    return { code: 'HTTP_5xx', status: code, retryable: true, suggestRangeReduction: true, rawMessage };
  }
  if (Number.isFinite(code) && code >= 400) {
    // 408/429 는 기다리면 풀린다. 그 외 4xx 는 입력/권한 문제라 재시도로 해결되지 않는다.
    const retryable = code === 408 || code === 429;
    return { code: 'HTTP_4xx', status: code, retryable, suggestRangeReduction: code === 504, rawMessage };
  }
  if (error instanceof TypeError || /failed to fetch|networkerror|load failed/iu.test(String(rawMessage ?? ''))) {
    return { code: 'NETWORK_ERROR', status: null, retryable: true, suggestRangeReduction: false, rawMessage };
  }
  if (/abort/iu.test(String(rawMessage ?? ''))) {
    return { code: 'BACKTEST_ABORTED', status: null, retryable: true, suggestRangeReduction: false, rawMessage };
  }
  return { code: 'BACKTEST_UNKNOWN', status: null, retryable: true, suggestRangeReduction: false, rawMessage };
}

/** 사용자에게 보여줄 한 줄 안내(코드→문구는 error-reason 이 담당하므로 코드 문자열만 만든다). */
export function backtestFailureCodeForDisplay(failure: BacktestFailure): string {
  if (failure.code === 'HTTP_5xx' && failure.status) return `HTTP_${failure.status}`;
  if (failure.code === 'HTTP_4xx' && failure.status) return `HTTP_${failure.status}`;
  return failure.code;
}
