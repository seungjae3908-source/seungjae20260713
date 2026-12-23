import { getSupabase, isSupabaseConfigured } from './supabase.ts';
import { getActiveQuerySignal } from './query-abort-signal.ts';
import {
  APP_API_REQUEST_TIMEOUT_MS,
  APP_API_SESSION_TIMEOUT_MS,
  withFiniteDeadline,
} from './auth-bootstrap.ts';
import {
  INVALID_ACCOUNT_READONLY_RESPONSE,
  isAccountReadonlySnapshotPath,
  requireAccountReadonlySnapshotResponse,
} from './account-readonly-response.ts';
import {
  INVALID_BACKUP_RESPONSE,
  isBackupSuccessResponsePath,
  requireBackupSuccessResponse,
} from './backup-response-truth.ts';
import { requireSpotCryptoTickerResponse } from './crypto-ticker-response.ts';
import {
  INVALID_LEGACY_STOCK_SEARCH_RESPONSE,
  isLegacyStockSearchResponsePath,
  requireLegacyStockSearchResponse,
} from './legacy-stock-search-response.ts';
import { requireMarketMoversResponse } from './market-movers-response.ts';
import { parsePortfolioQuoteSnapshot } from './portfolio-market-truth.ts';
import {
  INVALID_PRICE_ALERT_RESPONSE,
  isPriceAlertResponsePath,
  normalizePriceAlertSuccessPayload,
} from './price-alert-response.ts';
import {
  INVALID_STOCK_INFO_RESPONSE,
  isStockInfoResponsePath,
  requireStockInfoSuccessResponse,
} from './stock-detail-response.ts';

// The stock Market Information backend intentionally returns a bounded partial
// first paint after 4 seconds. Keep the client transport guard outside that
// server budget so the browser cannot abort before the fail-closed fallback.
const MARKET_INFORMATION_REQUEST_TIMEOUT_MS = 6_000;

// The stock scanner route budget (8s) starts only after authentication, which
// may spend two bounded 3.5s Supabase read attempts, and result shaping follows
// the scan. Staging aborted scans at the generic 12s guard while the server was
// still inside that worst case, so keep the scanner transport guard outside it.
const STOCK_SCANNER_REQUEST_TIMEOUT_MS = 20_000;

// 코인 스캐너 서버 데드라인은 10초지만 호가 프리페치·정밀도 정렬·시장 인텔리전스
// 후처리까지 합치면 12초를 넘길 수 있다. 브라우저가 먼저 끊어 "로딩 타임아웃"으로
// 보이지 않도록 서버 예산 밖(25초)에서 기다린다.
const CRYPTO_SCANNER_REQUEST_TIMEOUT_MS = 25_000;

let pageReadLifecycleController: AbortController | null = null;
let pageReadLifecycleListenersBound = false;

function pageReadLifecycleSignal(): AbortSignal | undefined {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined;
  if (!pageReadLifecycleController) pageReadLifecycleController = new AbortController();
  if (!pageReadLifecycleListenersBound) {
    window.addEventListener('pagehide', () => {
      if (!pageReadLifecycleController?.signal.aborted) {
        pageReadLifecycleController?.abort(
          new DOMException('Document navigation aborted read request.', 'AbortError'),
        );
      }
    }, { capture: true });
    window.addEventListener('pageshow', () => {
      if (pageReadLifecycleController?.signal.aborted) {
        pageReadLifecycleController = new AbortController();
      }
    }, { capture: true });
    pageReadLifecycleListenersBound = true;
  }
  return pageReadLifecycleController.signal;
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

function requestUrl(input: RequestInfo | URL): URL | null {
  const raw = typeof input === 'string'
    ? input
    : input instanceof URL
      ? input.toString()
      : input.url;
  try {
    return new URL(raw, window.location.origin);
  } catch {
    return null;
  }
}

function requestPath(input: RequestInfo | URL): string {
  return requestUrl(input)?.pathname ?? '';
}

function requestMethod(input: RequestInfo | URL, init: RequestInit): string {
  if (init.method) return init.method.toUpperCase();
  if (typeof Request !== 'undefined' && input instanceof Request) return input.method.toUpperCase();
  return 'GET';
}

function marketMoversRequestedMarket(input: RequestInfo | URL): 'KR' | 'US' | null {
  const url = requestUrl(input);
  if (!url) return null;
  const market = (url.searchParams.get('market') ?? '').toUpperCase();
  return market === 'KR' || market === 'US' ? market : null;
}

function portfolioRequestedTickers(input: RequestInfo | URL): string[] {
  const url = requestUrl(input);
  if (!url) return [];
  const raw = url.searchParams.get('tickers')
    ?? url.searchParams.get('symbols')
    ?? url.searchParams.get('symbol')
    ?? url.searchParams.get('ticker')
    ?? '';
  return Array.from(new Set(
    raw.split(',')
      .map((ticker) => ticker.trim().toUpperCase().replace(/^(KR|US)[:.]/, ''))
      .filter(Boolean),
  ));
}

function jsonResponseFrom(response: Response, payload: unknown): Response {
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  return new Response(JSON.stringify(payload), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function validateInvestmentResponse(
  input: RequestInfo | URL,
  init: RequestInit,
  response: Response,
): Promise<Response> {
  if (!response.ok) return response;

  const path = requestPath(input);
  if (path.endsWith('/crypto/spot/tickers')) {
    try {
      requireSpotCryptoTickerResponse(await response.clone().json());
    } catch {
      throw new Error('INVALID_SPOT_CRYPTO_TICKER_RESPONSE');
    }
  }

  const method = requestMethod(input, init);
  if (isBackupSuccessResponsePath(path, method)) {
    try {
      await requireBackupSuccessResponse(method, await response.clone().json(), init.body);
    } catch {
      throw new Error(INVALID_BACKUP_RESPONSE);
    }
  }

  if (isLegacyStockSearchResponsePath(path, method)) {
    try {
      const url = requestUrl(input);
      if (!url) throw new Error('INVALID_LEGACY_STOCK_SEARCH_URL');
      requireLegacyStockSearchResponse(url.toString(), await response.clone().json());
    } catch {
      throw new Error(INVALID_LEGACY_STOCK_SEARCH_RESPONSE);
    }
  }

  if (path === '/api/market/movers' && method === 'GET') {
    const market = marketMoversRequestedMarket(input);
    if (market) {
      try {
        requireMarketMoversResponse(await response.clone().json(), market);
      } catch {
        throw new Error('INVALID_MARKET_MOVERS_RESPONSE');
      }
    }
  }

  if (isAccountReadonlySnapshotPath(path, method)) {
    try {
      requireAccountReadonlySnapshotResponse(path, method, await response.clone().json());
    } catch {
      throw new Error(INVALID_ACCOUNT_READONLY_RESPONSE);
    }
  }

  if (path === '/api/quotes' && method === 'GET') {
    try {
      parsePortfolioQuoteSnapshot(
        await response.clone().json(),
        portfolioRequestedTickers(input),
      );
    } catch {
      throw new Error('INVALID_PORTFOLIO_QUOTE_RESPONSE');
    }
  }

  if (method === 'GET' && isStockInfoResponsePath(path)) {
    try {
      const url = requestUrl(input);
      if (!url) throw new Error('INVALID_STOCK_INFO_URL');
      requireStockInfoSuccessResponse(url.toString(), await response.clone().json());
    } catch {
      throw new Error(INVALID_STOCK_INFO_RESPONSE);
    }
  }

  if (isPriceAlertResponsePath(path, method)) {
    try {
      const payload = await response.clone().json();
      const normalized = normalizePriceAlertSuccessPayload(path, method, payload);
      return normalized === payload ? response : jsonResponseFrom(response, normalized);
    } catch {
      throw new Error(INVALID_PRICE_ALERT_RESPONSE);
    }
  }

  return response;
}

export type AuthorizedFetchOptions = {
  /**
   * Access token already resolved by the owning auth context. Supplying it
   * avoids putting another Supabase session lookup in a tighter caller budget.
   */
  accessToken?: string | null;
  /**
   * Transport-level abort deadline. `undefined` preserves the normal app API
   * deadline; `null` deliberately leaves transport lifetime to the owning
   * request lifecycle. Authentication/session resolution has its own finite
   * deadline and does not consume this transport budget.
   */
  timeoutMs?: number | null;
};

/**
 * Calls an app API with the current Supabase access token.
 * Public/external URLs should continue to use the browser fetch directly.
 */
export async function authorizedFetch(
  input: RequestInfo | URL,
  init: RequestInit = {},
  options: AuthorizedFetchOptions = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  const resolvedAccessToken = options.accessToken?.trim();
  if (!headers.has('Authorization') && resolvedAccessToken) {
    headers.set('Authorization', `Bearer ${resolvedAccessToken}`);
  }
  const signal = init.signal ?? getActiveQuerySignal();
  if (signal?.aborted) throw abortReason(signal);

  const method = requestMethod(input, init);
  const pageReadSignal = method === 'GET' ? pageReadLifecycleSignal() : undefined;
  if (pageReadSignal?.aborted) throw abortReason(pageReadSignal);

  const path = requestPath(input);
  const marketInformationRequest = path.startsWith('/api/market-information/');
  const stockScannerRequest = method === 'GET' && path === '/api/market/scan';
  const cryptoScannerRequest = method === 'GET'
    && (path === '/api/scanner/crypto/spot' || path === '/api/scanner/crypto/futures');
  const timeoutMs = options.timeoutMs === undefined
    ? marketInformationRequest
      ? MARKET_INFORMATION_REQUEST_TIMEOUT_MS
      : stockScannerRequest
        ? STOCK_SCANNER_REQUEST_TIMEOUT_MS
        : cryptoScannerRequest
          ? CRYPTO_SCANNER_REQUEST_TIMEOUT_MS
          : APP_API_REQUEST_TIMEOUT_MS
    : options.timeoutMs;
  if (timeoutMs !== null && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    throw new Error(`invalid app API request timeout: ${timeoutMs}`);
  }

  const controller = new AbortController();
  let timedOut = false;
  let timeout: number | null = null;
  const handleParentAbort = () => controller.abort(signal ? abortReason(signal) : undefined);
  const handlePageReadAbort = () => controller.abort(
    pageReadSignal ? abortReason(pageReadSignal) : undefined,
  );
  signal?.addEventListener('abort', handleParentAbort, { once: true });
  pageReadSignal?.addEventListener('abort', handlePageReadAbort, { once: true });

  try {
    if (isSupabaseConfigured && !headers.has('Authorization')) {
      const token = await resolveSessionAccessToken();
      if (token) headers.set('Authorization', `Bearer ${token}`);
    }

    if (controller.signal.aborted) throw abortReason(controller.signal);
    timeout = timeoutMs === null
      ? null
      : window.setTimeout(
        () => {
          timedOut = true;
          controller.abort(new DOMException('App API request timed out.', 'TimeoutError'));
        },
        timeoutMs,
      );

    try {
      const response = await fetch(input, { ...init, headers, signal: controller.signal });
      return await validateInvestmentResponse(input, init, response);
    } catch (error) {
      if (marketInformationRequest && timedOut && !signal?.aborted && !pageReadSignal?.aborted) {
        return new Response(JSON.stringify({
          errorCode: 'MARKET_INFORMATION_TIMEOUT',
          retryable: false,
          message: '시장정보 요청이 6초 내 완료되지 않았습니다.',
        }), {
          status: 408,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
        });
      }
      throw error;
    }
  } finally {
    if (timeout !== null) window.clearTimeout(timeout);
    signal?.removeEventListener('abort', handleParentAbort);
    pageReadSignal?.removeEventListener('abort', handlePageReadAbort);
  }
}

/**
 * 액세스 토큰 조회 캐시 — 화면 한 장이 API 를 10~20번 부르면 supabase-js 의 getSession() 이
 * 매번 navigator lock 을 잡고, 그 락이 밀리면 요청이 8초 예산을 넘겨
 * '회원 정보 저장소 응답이 ...' 로 실패했다(실측 12/13). 토큰 자체는 브라우저 메모리에만 있고,
 * 만료 60초 전까지만 최대 20초 재사용하며 동시 호출은 한 번의 조회를 공유한다.
 */
const SESSION_TOKEN_CACHE_MS = 20_000;
let cachedSessionToken: { token: string; reusableUntil: number } | null = null;
let pendingSessionToken: Promise<string | null> | null = null;

/** 로그아웃·계정 전환 시 이전 토큰이 남지 않게 비운다. */
export function clearSessionAccessTokenCache(): void {
  cachedSessionToken = null;
  pendingSessionToken = null;
}

async function resolveSessionAccessToken(): Promise<string | null> {
  const now = Date.now();
  if (cachedSessionToken && cachedSessionToken.reusableUntil > now) return cachedSessionToken.token;
  if (pendingSessionToken) return pendingSessionToken;
  pendingSessionToken = (async () => {
    try {
      const { data, error } = await withFiniteDeadline(
        getSupabase().auth.getSession(),
        APP_API_SESSION_TIMEOUT_MS,
        'APP_API_SESSION_TIMEOUT',
      );
      if (error) throw error;
      const session = data.session;
      const token = session?.access_token;
      if (!token) {
        cachedSessionToken = null;
        return null;
      }
      const expiresAtMs = Number(session?.expires_at ?? 0) * 1000;
      const cacheUntil = expiresAtMs > now + 60_000
        ? Math.min(now + SESSION_TOKEN_CACHE_MS, expiresAtMs - 60_000)
        : now;
      cachedSessionToken = cacheUntil > now ? { token, reusableUntil: cacheUntil } : null;
      return token;
    } finally {
      pendingSessionToken = null;
    }
  })();
  return pendingSessionToken;
}
