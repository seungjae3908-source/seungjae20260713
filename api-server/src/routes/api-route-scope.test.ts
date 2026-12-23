import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import express from 'express';

import { KNOWN_API_SEGMENTS_V1, apiRouteScopeV1, unknownApiRoutePayloadV1 } from './api-route-scope.ts';

// 번들(CJS) 실행에서는 import.meta.url 이 없어 경로 계산이 실패한다.
// cwd(루트 또는 api-server)에서 위로 올라가며 리포 파일을 찾는다.
function repoFile(relative: string): string {
  let dir = process.cwd();
  for (let depth = 0; depth < 5; depth += 1) {
    const candidate = path.join(dir, relative);
    if (existsSync(candidate)) return candidate;
    dir = path.dirname(dir);
  }
  throw new Error(`repository file not found: ${relative}`);
}

/** 실제 라우터와 같은 순서(미지 경로 404 → 인증)를 재현하는 최소 앱. */
function buildApp() {
  const router = express.Router();
  router.use((req, res, next) => {
    if (apiRouteScopeV1(req.path) === 'UNKNOWN') {
      res.status(404).json(unknownApiRoutePayloadV1());
      return;
    }
    next();
  });
  router.use((_req, res) => {
    res.status(401).json({ error: 'LOGIN_REQUIRED' });
  });
  const app = express();
  app.use('/api', router);
  return app;
}

async function withServer(run: (base: string) => Promise<void>) {
  const server = buildApp().listen(0, '127.0.0.1');
  await new Promise<void>((done, fail) => {
    server.once('listening', () => done());
    server.once('error', fail);
  });
  try {
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    await run(`http://127.0.0.1:${port}`);
  } finally {
    server.close();
  }
}

test('존재하지 않는 /api 경로는 404 API_ROUTE_NOT_FOUND 로 끝난다', async () => {
  await withServer(async (base) => {
    for (const path of ['/api/definitely-not-a-route-xyz', '/api/typoo', '/api/nope/child?x=1']) {
      const response = await fetch(`${base}${path}`);
      assert.equal(response.status, 404, `${path} must be 404`);
      assert.deepEqual(await response.json(), { ok: false, error: 'API_ROUTE_NOT_FOUND' });
    }
  });
});

test('존재하는 보호 경로는 기존처럼 401 LOGIN_REQUIRED 를 유지한다', async () => {
  await withServer(async (base) => {
    for (const path of ['/api/account', '/api/research', '/api/trade-automation/status', '/api/stocks/special-feed?asset=coin']) {
      const response = await fetch(`${base}${path}`);
      assert.equal(response.status, 401, `${path} must stay 401`);
      assert.deepEqual(await response.json(), { error: 'LOGIN_REQUIRED' });
    }
  });
});

test('경로 정규화: 후행 슬래시·쿼리·대소문자는 미지 판정을 흔들지 않는다', () => {
  assert.equal(apiRouteScopeV1('/typo/'), 'UNKNOWN');
  assert.equal(apiRouteScopeV1('/typo?q=1'), 'UNKNOWN');
  assert.equal(apiRouteScopeV1('/ACCOUNT'), 'KNOWN');
  assert.equal(apiRouteScopeV1('/account/'), 'KNOWN');
  assert.equal(apiRouteScopeV1('/'), 'KNOWN');
  assert.equal(apiRouteScopeV1(''), 'KNOWN');
});

test('watchlistRouter 가 자체 정의한 /member-watchlist 도 KNOWN 이어야 한다', () => {
  // watchlistRouter 는 router.use('/', ...) 로 마운트되어 세그먼트 스캔에 잡히지 않는다.
  // 2026-12-09 감사: /api/member-watchlist 가 404 API_ROUTE_NOT_FOUND 로 떨어졌다.
  assert.equal(apiRouteScopeV1('/member-watchlist'), 'KNOWN');
  assert.equal(apiRouteScopeV1('/member-watchlist/sync'), 'KNOWN');
});

test('index.ts 에 직접 마운트된 라우터가 KNOWN 목록에서 빠지지 않는다(드리프트 방지)', () => {
  const source = readFileSync(repoFile('api-server/src/routes/index.ts'), 'utf8');
  const mounted = new Set<string>();
  for (const match of source.matchAll(/router\.use\(\s*'\/([A-Za-z0-9._:-]+)/gu)) {
    const segment = String(match[1] ?? '').split('/')[0]?.toLowerCase();
    if (segment) mounted.add(segment);
  }
  assert.ok(mounted.size > 10, `마운트 추출 실패(${mounted.size})`);
  const missing = [...mounted].filter((segment) => !KNOWN_API_SEGMENTS_V1.has(segment));
  assert.deepEqual(missing, [], `KNOWN_API_SEGMENTS_V1 누락: ${missing.join(', ')}`);
});
