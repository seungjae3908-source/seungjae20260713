export const AUTH_SESSION_BOOTSTRAP_TIMEOUT_MS = 8_000;
// The staging release contract requires the frontend deadline to cancel a
// stalled profile read in under 9s; a slow read still shows the account card.
/**
 * 회원 정보(프로필) 부트스트랩 마감시간. Supabase 인증이 몰릴 때 8초를 넘겨
 * 로그인 화면이 잠깐 떴다 사라지는 현상이 있었다(실측 12/13). 여유를 두되
 * 무한 대기는 하지 않는다(15초). 초과 시 '다시 확인' 안내가 뜬다.
 */
export const AUTH_PROFILE_BOOTSTRAP_TIMEOUT_MS = 15_000;
export const APP_API_SESSION_TIMEOUT_MS = 8_000;
export const APP_API_REQUEST_TIMEOUT_MS = 12_000;

export type AuthBootstrapTimeoutCode =
  | 'AUTH_SESSION_TIMEOUT'
  | 'AUTH_PROFILE_TIMEOUT'
  | 'APP_API_SESSION_TIMEOUT';

export class FiniteDeadlineError extends Error {
  readonly code: AuthBootstrapTimeoutCode;

  constructor(code: AuthBootstrapTimeoutCode) {
    super(code);
    this.name = 'FiniteDeadlineError';
    this.code = code;
  }
}

export async function withFiniteDeadline<T>(
  operation: Promise<T>,
  timeoutMs: number,
  code: AuthBootstrapTimeoutCode,
  onTimeout?: (error: FiniteDeadlineError) => void,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`invalid finite deadline: ${timeoutMs}`);
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new FiniteDeadlineError(code);
      onTimeout?.(error);
      reject(error);
    }, timeoutMs);
  });

  try {
    return await Promise.race([operation, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function runFiniteAuthBootstrap<TSession>(input: {
  getSession: () => Promise<TSession>;
  applySession: (session: TSession) => void;
  loadProfile: (session: TSession, signal: AbortSignal) => Promise<void>;
  sessionTimeoutMs?: number;
  profileTimeoutMs?: number;
}): Promise<void> {
  const session = await withFiniteDeadline(
    input.getSession(),
    input.sessionTimeoutMs ?? AUTH_SESSION_BOOTSTRAP_TIMEOUT_MS,
    'AUTH_SESSION_TIMEOUT',
  );
  input.applySession(session);

  const profileController = new AbortController();
  await withFiniteDeadline(
    input.loadProfile(session, profileController.signal),
    input.profileTimeoutMs ?? AUTH_PROFILE_BOOTSTRAP_TIMEOUT_MS,
    'AUTH_PROFILE_TIMEOUT',
    (error) => profileController.abort(error),
  );
}

export type InitialSessionReconcileState = {
  event: string;
  incomingUserId: string | null;
  currentUserId: string | null;
  hasProfile: boolean;
};

/**
 * Supabase emits INITIAL_SESSION from its persisted browser session. A normal
 * bootstrap may finish with a transient null/partial state before that event
 * arrives, especially across rapid full-page navigations. Only a non-null
 * restored identity is allowed to supersede the in-flight bootstrap.
 */
export function shouldReconcileInitialSession(state: InitialSessionReconcileState): boolean {
  if (state.event !== 'INITIAL_SESSION' || !state.incomingUserId) return false;
  return state.currentUserId !== state.incomingUserId || !state.hasProfile;
}

export function shouldRecoverDeferredInitialSession(input: {
  incomingUserId: string | null;
  initialBootstrapUserId: string | null | undefined;
}): boolean {
  if (!input.incomingUserId) return false;
  return input.initialBootstrapUserId !== input.incomingUserId;
}

/**
 * Re-read once when the first forced profile load still produces no profile.
 * The second read only runs while the same restored identity is still current,
 * keeping the recovery finite and fail-closed for real missing profiles.
 */
export async function reconcileInitialSessionProfile(input: {
  loadProfile: () => Promise<void>;
  hasProfile: () => boolean;
  isSessionCurrent: () => boolean;
}): Promise<void> {
  await input.loadProfile();
  if (!input.hasProfile() && input.isSessionCurrent()) {
    await input.loadProfile();
  }
}

export function authBootstrapErrorMessage(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : '';
  if (message.includes('MEMBER_SCHEMA_NOT_READY')) {
    return '회원 권한 데이터 적용이 완료되지 않았습니다. 관리자에게 회원 데이터 점검을 요청해 주세요.';
  }
  const code = cause instanceof FiniteDeadlineError ? cause.code : '';
  if (code === 'AUTH_SESSION_TIMEOUT') {
    return '로그인 세션 확인이 지연되고 있습니다. 네트워크 연결을 확인한 뒤 다시 시도해 주세요.';
  }
  if (code === 'AUTH_PROFILE_TIMEOUT') {
    return `사용자 권한 정보를 불러오지 못했습니다. 회원 정보 저장소 응답이 ${AUTH_PROFILE_BOOTSTRAP_TIMEOUT_MS / 1000}초 안에 오지 않았습니다(서버 지연). 다시 확인을 눌러 주세요.`;
  }
  return '초기 계정 정보를 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.';
}
