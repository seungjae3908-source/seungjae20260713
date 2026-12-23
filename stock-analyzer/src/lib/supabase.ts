// Supabase browser client (stock-analyzer frontend).
//
// Uses VITE_SUPABASE_URL + VITE_SUPABASE_ANON_KEY, injected by Vite at
// build/dev time. The anon (publishable) key is designed to be public; data
// access is protected by Supabase Row Level Security policies.
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { AUTH_SESSION_BOOTSTRAP_TIMEOUT_MS } from './auth-bootstrap.ts';
import { deviceTrustRequestHeaders } from './device-trust.ts';
import { validatePortfolioHoldingRows } from './portfolio-holding-truth.ts';
import { missingSupabaseEnvKeys, type SupabaseEnvKey } from './supabase-env-requirements.ts';

// `import.meta.env` only exists under Vite. Outside the bundler (node unit
// tests, prerender tooling, SSR smoke checks) reading it directly throws a
// TypeError before the module can report "not configured", which turned a
// configuration gap into a hard crash. Read it defensively so every runtime
// degrades to `isSupabaseConfigured === false`.
const viteEnv = (import.meta.env ?? {}) as Record<string, string | undefined>;

const url = viteEnv.VITE_SUPABASE_URL;
const anonKey = viteEnv.VITE_SUPABASE_ANON_KEY;

export const isSupabaseConfigured = Boolean(url && anonKey);

/** 설정 누락 항목의 "이름"만 노출한다(진단용). 값은 절대 노출하지 않는다. */
export const missingSupabaseEnv: SupabaseEnvKey[] = missingSupabaseEnvKeys(viteEnv);

let client: SupabaseClient | null = null;

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

function requestMethod(input: RequestInfo | URL, init: RequestInit): string {
  return String(init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
}

function requestUrl(input: RequestInfo | URL): URL | null {
  const raw = input instanceof Request ? input.url : String(input);
  try {
    return new URL(raw, 'http://localhost');
  } catch {
    return null;
  }
}

function requestHeaders(input: RequestInfo | URL, init: RequestInit): Headers {
  const headers = input instanceof Request ? new Headers(input.headers) : new Headers();
  new Headers(init.headers).forEach((value, key) => headers.set(key, value));
  return headers;
}

function configuredSupabaseOrigin(): string | null {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function jwtSubject(authorization: string | null): string | null {
  if (!authorization?.toLowerCase().startsWith('bearer ')) return null;
  const token = authorization.slice(7).trim();
  const encoded = token.split('.')[1];
  if (!encoded || typeof globalThis.atob !== 'function') return null;
  try {
    const normalized = encoded.replace(/-/gu, '+').replace(/_/gu, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    const payload = JSON.parse(globalThis.atob(padded)) as { sub?: unknown };
    return typeof payload.sub === 'string' && payload.sub.length > 0 ? payload.sub : null;
  } catch {
    return null;
  }
}

function sameOriginSelfProfileHeaders(input: RequestInfo | URL, init: RequestInit): Headers | null {
  if (requestMethod(input, init) !== 'GET') return null;
  const parsed = requestUrl(input);
  const supabaseOrigin = configuredSupabaseOrigin();
  if (!parsed || !supabaseOrigin || parsed.origin !== supabaseOrigin) return null;
  if (parsed.pathname.replace(/\/+$/u, '') !== '/rest/v1/profiles') return null;
  if (parsed.searchParams.get('select') !== '*') return null;

  const headers = requestHeaders(input, init);
  const authorization = headers.get('authorization');
  const subject = jwtSubject(authorization);
  if (!subject || parsed.searchParams.get('id') !== `eq.${subject}`) return null;

  const proxyHeaders = new Headers();
  proxyHeaders.set('Authorization', authorization!);
  proxyHeaders.set('Accept', 'application/json');
  Object.entries(deviceTrustRequestHeaders()).forEach(([key, value]) => {
    proxyHeaders.set(key, value);
  });
  return proxyHeaders;
}

function isPortfolioHoldingsRead(input: RequestInfo | URL, init: RequestInit): boolean {
  if (requestMethod(input, init) !== 'GET') return false;
  const parsed = requestUrl(input);
  const pathname = parsed?.pathname.replace(/\/+$/u, '') ?? '';
  if (!pathname.endsWith('/rest/v1/portfolio_holdings')) return false;
  return parsed?.searchParams.get('select') === '*';
}

function portfolioHoldingDataErrorResponse(response: Response, code: string, rowIndex: number | null): Response {
  const headers = new Headers(response.headers);
  headers.set('content-type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify({
    code: 'PORTFOLIO_HOLDING_DATA_INVALID',
    message: '포트폴리오 원본 데이터의 시장·통화·수량·평단 중 누락되거나 잘못된 값이 있어 계산을 중단했습니다.',
    details: rowIndex == null ? code : `${code}:ROW_${rowIndex}`,
    hint: '원본 보유자산 데이터를 확인한 뒤 다시 시도해 주세요.',
  }), {
    status: 422,
    statusText: 'Unprocessable Entity',
    headers,
  });
}

async function enforcePortfolioHoldingTruth(
  input: RequestInfo | URL,
  init: RequestInit,
  response: Response,
): Promise<Response> {
  if (!response.ok || !isPortfolioHoldingsRead(input, init)) return response;

  let payload: unknown;
  try {
    payload = await response.clone().json() as unknown;
  } catch {
    return portfolioHoldingDataErrorResponse(response, 'INVALID_RESPONSE_SHAPE', null);
  }

  const validation = validatePortfolioHoldingRows(payload);
  if (validation.ok) return response;
  return portfolioHoldingDataErrorResponse(response, validation.code, validation.rowIndex);
}

function supabaseTimeoutError(): DOMException {
  return new DOMException('Supabase request timed out.', 'TimeoutError');
}

/**
 * 헤더가 먼저 도착하고 본문이 멈추는 소켓(모바일/중계 구간에서 흔함)까지 같은 마감 안에
 * 끝낸다. fetch 프로미스가 응답 헤더에서 resolve 되면 바깥 타이머가 해제되므로, 본문을
 * 마감 시각까지 버퍼링해서 읽어야 15초 프로필 타임아웃 화면이 생기지 않는다.
 */
async function bufferResponseWithinDeadline(
  response: Response,
  deadlineAt: number,
  controller: AbortController,
): Promise<Response> {
  const noBody = response.status === 204 || response.status === 205 || response.status === 304;
  if (noBody || !response.body || response.bodyUsed || response.type === 'opaque' || response.type === 'opaqueredirect') {
    return response;
  }
  const remainingMs = Math.max(1, deadlineAt - Date.now());
  const bodyPromise = response.arrayBuffer();
  bodyPromise.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<never>((_resolve, reject) => {
    timer = globalThis.setTimeout(() => {
      const error = supabaseTimeoutError();
      controller.abort(error);
      reject(error);
    }, remainingMs);
  });
  try {
    const buffer = await Promise.race([bodyPromise, guard]);
    const headers = new Headers(response.headers);
    headers.delete('content-encoding');
    headers.delete('content-length');
    headers.delete('transfer-encoding');
    return new Response(buffer, { status: response.status, statusText: response.statusText, headers });
  } finally {
    if (timer !== undefined) globalThis.clearTimeout(timer);
  }
}

async function boundedSupabaseFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const parentSignal = init.signal;
  if (parentSignal?.aborted) throw abortReason(parentSignal);

  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parentSignal ? abortReason(parentSignal) : undefined);
  parentSignal?.addEventListener('abort', onParentAbort, { once: true });
  const deadlineAt = Date.now() + AUTH_SESSION_BOOTSTRAP_TIMEOUT_MS;
  const timer = globalThis.setTimeout(
    () => controller.abort(supabaseTimeoutError()),
    AUTH_SESSION_BOOTSTRAP_TIMEOUT_MS,
  );

  try {
    const selfProfileHeaders = sameOriginSelfProfileHeaders(input, init);
    const response = selfProfileHeaders
      ? await fetch('/api/auth/profile', {
        method: 'GET',
        headers: selfProfileHeaders,
        signal: controller.signal,
      })
      : await fetch(input, { ...init, signal: controller.signal });
    const buffered = await bufferResponseWithinDeadline(response, deadlineAt, controller);
    return await enforcePortfolioHoldingTruth(input, init, buffered);
  } finally {
    globalThis.clearTimeout(timer);
    parentSignal?.removeEventListener('abort', onParentAbort);
  }
}

/**
 * Returns the shared Supabase client. Throws an honest error when the
 * environment is not configured instead of returning a broken client.
 */
export function getSupabase(): SupabaseClient {
  if (client) return client;

  if (!url || !anonKey) {
    throw new Error(
      'Supabase가 설정되지 않았습니다: VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY 환경변수가 필요합니다.',
    );
  }

  client = createClient(url, anonKey, {
    global: { fetch: boundedSupabaseFetch },
  });
  return client;
}
