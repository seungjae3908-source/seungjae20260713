import { test } from 'node:test';
import assert from 'node:assert/strict';
import apiRouter from './index';

/**
 * P2-UI-API-WIRING-AUDIT (32차) — 라우트 인벤토리 가드.
 *
 * 목적: UI가 의존하는 백엔드 라우트가 **조용히 사라지는 것**을 막는다.
 * Express 5의 router layer는 마운트 prefix를 노출하지 않으므로(`layer.path`/`layer.regexp` 없음)
 * 여기서는 prefix를 추정하지 않고, 등록된 **route 경로와 개수**만 고정한다.
 * prefix 기반의 프론트↔백엔드 완전 대조는 인증 세션 또는 라우터 계측이 필요해 BLOCKED다.
 */

type RouteLayer = { method: string; path: string };

function walk(stack: readonly any[], out: RouteLayer[], depth = 0): void {
  if (depth > 6) return;
  for (const layer of stack) {
    if (layer?.route) {
      const routePath = String(layer.route.path ?? '');
      const methods = layer.route.methods ? Object.keys(layer.route.methods) : ['get'];
      for (const method of methods) out.push({ method: method.toUpperCase(), path: routePath });
      continue;
    }
    if (layer?.handle?.stack) walk(layer.handle.stack, out, depth + 1);
  }
}

const routes = (() => {
  const out: RouteLayer[] = [];
  walk((apiRouter as any).stack ?? [], out);
  return out;
})();

test('the api router still registers a large route inventory', () => {
  assert.ok(routes.length >= 200, `route layers dropped to ${routes.length}`);
});

test('critical route paths are still registered (no silent removal)', () => {
  const paths = new Set(routes.map((row) => row.path));
  for (const required of ['/status', '/safety-gate', '/policy', '/resume']) {
    assert.ok(paths.has(required), `missing route path ${required}`);
  }
  assert.ok(routes.some((row) => row.method === 'GET' && row.path === '/paper-runtime-readiness'));
});

test('nested routers are still mounted (stack depth is not flattened away)', () => {
  let routers = 0;
  const count = (stack: readonly any[], depth = 0): void => {
    if (depth > 6) return;
    for (const layer of stack) {
      if (layer?.handle?.stack) { routers += 1; count(layer.handle.stack, depth + 1); }
    }
  };
  count((apiRouter as any).stack ?? []);
  assert.ok(routers >= 10, `nested routers dropped to ${routers}`);
});

test('prefix reconstruction is explicitly not claimed by this guard', () => {
  // 이 테스트는 '/api/trade-automation/status' 같은 완성 경로를 주장하지 않는다.
  // Express 5 layer 는 prefix 를 보관하지 않으므로, prefix 대조는 인증 세션 기반 probe 로만 가능하다.
  const fullPaths = routes.filter((row) => row.path.startsWith('/api/'));
  assert.deepEqual(fullPaths, [], 'route layer paths are relative to their mount; prefixes must not be guessed');
});
