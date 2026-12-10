/**
 * 거래소 연결 상태 정직성 헬퍼.
 *
 * 문제: 계좌/포지션 조회가 실패해도 화면은 "실시간"으로 표시하거나,
 * 캐시만 남아 있는데 최신 값처럼 보여 주고, 심지어 빈 배열을 "포지션 0개"로
 * 단정했다. 연결 오류·인증 오류·권한 오류·요청 한도·응답 지연·stale 캐시·
 * 확인 불가(UNKNOWN)를 구분하고, 어떤 경우에도 0으로 초기화하지 않는다.
 */

export type ExchangeConnectionState =
  | 'LIVE'
  | 'DELAYED'
  | 'UNKNOWN'
  | 'NETWORK_ERROR'
  | 'AUTH_ERROR'
  | 'PERMISSION_ERROR'
  | 'RATE_LIMITED'
  | 'EXCHANGE_UNAVAILABLE'
  | 'DISABLED'
  | 'ERROR';

export type ExchangeRequestError = Error & { status?: number | null; code?: string | null };

export function createExchangeRequestError(status: number, payload: unknown, fallback: string): ExchangeRequestError {
  const body = (payload ?? {}) as Record<string, unknown>;
  const message = typeof body.message === 'string' && body.message.trim()
    ? body.message
    : typeof body.error === 'string' && body.error.trim()
      ? body.error
      : fallback;
  const error = new Error(message) as ExchangeRequestError;
  error.name = 'ExchangeRequestError';
  error.status = Number.isFinite(status) ? status : null;
  error.code = typeof body.error === 'string' ? body.error : null;
  return error;
}

export type ExchangeErrorClass = {
  state: ExchangeConnectionState;
  retryable: boolean;
  status: number | null;
  code: string | null;
};

type ErrorLike = { status?: unknown; code?: unknown; message?: unknown; name?: unknown } | null | undefined;

const statusOf = (error: ErrorLike) => {
  const value = Number((error as { status?: unknown })?.status);
  return Number.isFinite(value) && value > 0 ? value : null;
};
const textOf = (error: ErrorLike) => {
  const parts = [(error as { code?: unknown })?.code, (error as { message?: unknown })?.message, (error as { name?: unknown })?.name]
    .filter((value): value is string => typeof value === 'string');
  return parts.join(' ').toUpperCase();
};

/** 오류 객체(HTTP 상태 + 공급자 코드)를 사용자에게 보여 줄 원인으로 분류한다. */
export function classifyExchangeError(error: ErrorLike): ExchangeErrorClass | null {
  if (!error) return null;
  const status = statusOf(error);
  const text = textOf(error);
  const base = { status, code: typeof (error as { code?: unknown })?.code === 'string' ? String((error as { code?: unknown }).code) : null };
  // 기능 자체가 차단된 경우는 "연결 오류"가 아니다.
  if (/PRIVATE_EXCHANGE_API_DISABLED|PRIVATE_API_DISABLED/.test(text)) {
    return { ...base, state: 'DISABLED', retryable: false };
  }
  if (status === 401 || /AUTH_FAILED|UNAUTHORIZED|INVALID_API_KEY|INVALID_SIGNATURE|SIGNATURE_INVALID/.test(text)) {
    return { ...base, state: 'AUTH_ERROR', retryable: false };
  }
  if (status === 403 || /AUTH_OR_IP_REJECTED|FORBIDDEN|IP_REJECTED|PERMISSION_DENIED/.test(text)) {
    return { ...base, state: 'PERMISSION_ERROR', retryable: false };
  }
  if (status === 429 || /RATE_LIMITED|RATE_LIMIT|TOO_MANY_REQUESTS|LIMIT_EXCEEDED/.test(text)) {
    return { ...base, state: 'RATE_LIMITED', retryable: true };
  }
  if (status === 408 || status === 504 || /TIMEOUT|ETIMEDOUT|NETWORK_ERROR|ECONNREFUSED|ECONNRESET|ENOTFOUND|FAILED TO FETCH|FETCH FAILED/.test(text)) {
    return { ...base, state: 'NETWORK_ERROR', retryable: true };
  }
  if ((status != null && status >= 500) || /UNAVAILABLE|BAD_GATEWAY|SERVICE_UNAVAILABLE/.test(text)) {
    return { ...base, state: 'EXCHANGE_UNAVAILABLE', retryable: true };
  }
  return { ...base, state: 'ERROR', retryable: true };
}

const STATE_LABELS: Record<ExchangeConnectionState, string> = {
  LIVE: '실시간 반영',
  DELAYED: '지연',
  UNKNOWN: '확인 필요',
  NETWORK_ERROR: '연결 오류',
  AUTH_ERROR: '인증 오류',
  PERMISSION_ERROR: '권한 오류',
  RATE_LIMITED: '요청 한도 초과',
  EXCHANGE_UNAVAILABLE: '거래소 일시 오류',
  DISABLED: '비활성(차단)',
  ERROR: '조회 오류',
};

const STATE_CAUSES: Record<ExchangeConnectionState, string> = {
  LIVE: '실시간으로 갱신된 값입니다.',
  DELAYED: '마지막 갱신이 지연되고 있습니다.',
  UNKNOWN: '아직 확인된 값이 없습니다. 0으로 간주하지 않습니다.',
  NETWORK_ERROR: '거래소에 연결하지 못했습니다(네트워크·시간 초과).',
  AUTH_ERROR: 'API Key 인증에 실패했습니다. 키 설정을 확인해야 합니다.',
  PERMISSION_ERROR: '거래소가 이 요청 권한을 거부했습니다(IP 허용·권한 설정 확인).',
  RATE_LIMITED: '요청 한도(HTTP 429)를 초과했습니다. 잠시 후 다시 시도해야 합니다.',
  EXCHANGE_UNAVAILABLE: '거래소가 일시적으로 응답하지 않습니다(5xx).',
  DISABLED: '이 계정/포지션 조회 기능은 현재 비활성화되어 있습니다(연결 오류 아님).',
  ERROR: '조회에 실패했습니다.',
};

const SUBJECT_LABELS = {
  account: '비트겟 실제 계좌',
  positions: '비트겟 포지션',
  chart: '차트',
} as const;

export type ExchangeSubject = keyof typeof SUBJECT_LABELS;

export type ExchangeConnectionSummary = {
  state: ExchangeConnectionState;
  label: string;
  detail: string;
  retryable: boolean;
  /** 오류/지연 상태에서 마지막 성공 값을 보여 주고 있는지. */
  showsLastKnownValue: boolean;
  isLive: boolean;
};

function formatAgo(ageMs: number) {
  if (!Number.isFinite(ageMs) || ageMs < 0) return '시각 확인 불가';
  const minutes = Math.floor(ageMs / 60_000);
  if (minutes >= 1) return `${minutes}분 전`;
  return `${Math.max(0, Math.round(ageMs / 1_000))}초 전`;
}

/**
 * 쿼리 결과를 화면 문구로 변환한다.
 * - 오류: 원인별 문구 + (캐시가 있으면) "마지막 확인 값 · 실시간 아님"
 * - 오류 없음: 데이터 없으면 UNKNOWN, 3주기 초과면 DELAYED, 그때만 LIVE
 */
/** 세션 로그인 문제와 거래소 API Key 인증 문제를 같은 "인증 오류" 안에서 구분한다. */
function authCause(error: ExchangeErrorClass): string {
  const code = (error.code ?? '').toUpperCase();
  if (/LOGIN_REQUIRED|SESSION|TOKEN_EXPIRED|NOT_AUTHENTICATED/.test(code)) {
    return '로그인 세션이 필요합니다. 다시 로그인해 주세요(거래소 API Key 문제가 아닙니다).';
  }
  return STATE_CAUSES[error.state];
}

export function describeExchangeConnection(input: {
  subject: ExchangeSubject;
  error?: ExchangeErrorClass | null;
  hasData: boolean;
  dataUpdatedAt: number;
  now?: number;
  intervalMs: number;
  isLoading?: boolean;
}): ExchangeConnectionSummary {
  const subjectKo = SUBJECT_LABELS[input.subject];
  const now = input.now ?? Date.now();
  const ageMs = now - input.dataUpdatedAt;
  const lastKnown = input.hasData && Number.isFinite(input.dataUpdatedAt) && input.dataUpdatedAt > 0
    ? `마지막 확인 ${formatAgo(ageMs)} · 실시간 아님`
    : '확인된 값 없음 · 0으로 간주하지 않음';

  if (input.error) {
    const state = input.error.state;
    return {
      state,
      label: `${subjectKo} ${STATE_LABELS[state]}${input.hasData ? ' · 마지막 확인 값' : ' · 값 없음'}`,
      detail: `${authCause(input.error)} ${lastKnown}`,
      retryable: input.error.retryable,
      showsLastKnownValue: input.hasData,
      isLive: false,
    };
  }

  if (!input.hasData || !Number.isFinite(input.dataUpdatedAt) || input.dataUpdatedAt <= 0) {
    return {
      state: 'UNKNOWN',
      label: `${subjectKo} 확인 필요`,
      detail: input.isLoading ? '조회 중입니다. 아직 확인된 값이 아닙니다.' : STATE_CAUSES.UNKNOWN,
      retryable: true,
      showsLastKnownValue: false,
      isLive: false,
    };
  }

  if (!Number.isFinite(ageMs) || ageMs < 0) {
    return {
      state: 'UNKNOWN',
      label: `${subjectKo} 확인 필요`,
      detail: '갱신 시각이 올바르지 않아 실시간으로 표시하지 않습니다.',
      retryable: true,
      showsLastKnownValue: true,
      isLive: false,
    };
  }

  if (ageMs > Math.max(input.intervalMs, 1_000) * 3) {
    return {
      state: 'DELAYED',
      label: `${subjectKo} 지연 · 마지막 값`,
      detail: `마지막 확인 ${formatAgo(ageMs)} · 실시간 아님`,
      retryable: true,
      showsLastKnownValue: true,
      isLive: false,
    };
  }

  return {
    state: 'LIVE',
    label: `${subjectKo} ${STATE_LABELS.LIVE}`,
    detail: STATE_CAUSES.LIVE,
    retryable: false,
    showsLastKnownValue: false,
    isLive: true,
  };
}
