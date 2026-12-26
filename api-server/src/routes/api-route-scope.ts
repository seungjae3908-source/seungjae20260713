/**
 * api-route-scope — 인증 가드보다 먼저 "존재하지 않는 /api 경로"를 404 로 돌려보내는 순수 판정.
 *
 * 왜 필요한가(P2-API-UNKNOWN-ROUTE-401):
 *   `router.use(requireAuthenticated)` 가 모든 후속 경로를 감싸기 때문에, 오타/미구현 경로도
 *   401 LOGIN_REQUIRED 로 응답해 "로그인 필요"와 "그런 API 없음"이 구분되지 않았다.
 *   (라운드46 실측: GET /api/definitely-not-a-route → 401)
 *
 * 규칙:
 *   - 첫 세그먼트가 알려진 API 표면이면 그대로 진행(인증/권한은 기존 경로가 판단).
 *   - 알려진 표면이 아니면 404 API_ROUTE_NOT_FOUND 로 즉시 종료.
 *   - 알려진 표면 내부의 없는 하위 경로는 기존과 동일하게 401 을 유지한다(권한 정보 노출 방지).
 */

/** /api 아래에서 실제로 마운트되어 있는 첫 세그먼트. 새 라우터를 추가하면 여기에도 추가한다. */
export const KNOWN_API_SEGMENTS_V1: ReadonlySet<string> = new Set([
  'account',
  'account-connections',
  'accounts',
  'admin',
  'ai',
  'ai-chat',
  'auth',
  'backtests',
  'backup',
  'bottom-hunter',
  'config',
  'crypto',
  'debug',
  'futures',
  'grid-auto-trade',
  'health',
  'healthz',
  'kiwoom',
  'market',
  'market-information',
  'member-watchlist',
  'news',
  'notifications',
  'orderbook',
  'paper-journal',
  'paper-trading',
  'portfolio',
  'preview',
  'push',
  'quotes',
  'research',
  'scanner',
  'search',
  'signal-performance',
  'sec',
  'stocks',
  'strategy-promotion',
  'telegram',
  'trade-automation',
  'trading',
  'trading-risk',
  'user-integrations',
  'watchlist',
]);

export type ApiRouteScopeV1 = 'KNOWN' | 'UNKNOWN';

/** 요청 경로의 첫 세그먼트만 본다. 쿼리스트링·후행 슬래시·대소문자는 정규화한다. */
export function apiRouteScopeV1(path: string): ApiRouteScopeV1 {
  const raw = String(path ?? '');
  const withoutQuery = raw.split(/[?#]/u)[0] ?? '';
  const segments = withoutQuery.split('/').filter(Boolean);
  const first = String(segments[0] ?? '').trim().toLowerCase();
  if (!first) return 'KNOWN'; // '/api' 자체(루트 정보)는 기존 핸들러가 처리한다.
  return KNOWN_API_SEGMENTS_V1.has(first) ? 'KNOWN' : 'UNKNOWN';
}

/** 미들웨어용 판정 결과. UNKNOWN 이면 라우터가 404 로 응답한다. */
export function unknownApiRoutePayloadV1() {
  return Object.freeze({ ok: false, error: 'API_ROUTE_NOT_FOUND' });
}
