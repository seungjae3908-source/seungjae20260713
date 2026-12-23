import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import apiRouter from './index';
import { requireAuthenticated } from '../middleware/auth';

type AuthDependencies = Parameters<typeof requireAuthenticated>[3];

/**
 * 인증 경계 통합 가드 (세션 없이 수행 가능한 검증).
 * - 공개 프로브(health/root)만 200
 * - 데이터·주문·자동매매·백업 등 보호 경로는 세션 없이 2xx 가 될 수 없고 데이터도 반환하지 않는다
 *   · Supabase 가 구성된 환경: 401 LOGIN_REQUIRED / 구성되지 않은 환경: 503 AUTH_NOT_CONFIGURED (fail-closed)
 * - 인증 없는 쓰기 요청은 어떤 경우에도 2xx 가 아니다
 * 인증된 사용자의 403(권한 부족)은 실제 세션이 필요하므로 여기서 다루지 않는다(BLOCKED).
 */
const WRITE_PATHS = [
  '/api/backup/latest',
  '/api/paper-trading/orders',
  '/api/trade-automation/arm',
  '/api/watchlist',
  '/api/stocks/005930/orderbook',
];

const READ_PATHS = [
  '/api/backtests/history',
  '/api/paper-trading/summary',
  '/api/trade-automation/status',
  '/api/account-connections',
  '/api/admin/members',
  '/api/backup/latest',
  '/api/stocks/special-feed?asset=coin',
];

const AUTH_ERRORS = new Set(['LOGIN_REQUIRED', 'INVALID_SESSION', 'AUTH_NOT_CONFIGURED']);

async function withServer(run: (base: string) => Promise<void>) {
  const app = express();
  app.use(express.json());
  app.use('/api', apiRouter);
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    const { port } = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${port}`);
  } finally {
    server.close();
  }
}

test('public probes stay public', async () => {
  await withServer(async (base) => {
    const health = await fetch(`${base}/api/healthz`);
    assert.equal(health.status, 200);
    const root = await fetch(`${base}/api`);
    assert.equal(root.status, 200);
    const payload = await root.json() as { ok?: unknown; service?: unknown };
    assert.equal(payload.ok, true);
    assert.equal(typeof payload.service, 'string');
  });
});

test('protected reads cannot return data without a session', async () => {
  await withServer(async (base) => {
    for (const path of READ_PATHS) {
      const response = await fetch(`${base}${path}`);
      assert.ok(
        response.status === 401 || response.status === 503,
        `${path} must fail closed without a session (got ${response.status})`,
      );
      const payload = await response.json() as { error?: unknown };
      assert.ok(AUTH_ERRORS.has(String(payload.error)), `${path} must explain the auth boundary, got ${String(payload.error)}`);
    }
  });
});

test('unknown api paths are 404 (not 401) so typos are distinguishable', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/api/definitely-not-a-route-xyz`);
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { ok: false, error: 'API_ROUTE_NOT_FOUND' });
  });
});

test('unauthenticated writes never succeed', async () => {
  await withServer(async (base) => {
    for (const path of WRITE_PATHS) {
      const response = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      assert.notEqual(Math.floor(response.status / 100), 2, `${path} returned ${response.status} without a session`);
    }
  });
});

test('requireAuthenticated fails closed with explicit codes', async () => {
  const dependencies = (configured: boolean): AuthDependencies => ({
    isSupabaseConfigured: () => configured,
    getSupabase: () => { throw new Error('must not be called without a token'); },
    getUserSupabase: () => { throw new Error('must not be called without a token'); },
  } as unknown as NonNullable<AuthDependencies>);

  const run = async (configured: boolean, headers: Record<string, string>) => {
    let status = 0;
    let body: unknown = null;
    const req = { headers, header: (name: string) => headers[name.toLowerCase()] } as never;
    const res = {
      status(code: number) { status = code; return this; },
      json(payload: unknown) { body = payload; return this; },
    } as never;
    let nextCalled = false;
    await requireAuthenticated(req, res, () => { nextCalled = true; }, dependencies(configured) as NonNullable<AuthDependencies>);
    return { status, body, nextCalled };
  };

  const notConfigured = await run(false, {});
  assert.equal(notConfigured.status, 503);
  assert.deepEqual(notConfigured.body, { error: 'AUTH_NOT_CONFIGURED' });
  assert.equal(notConfigured.nextCalled, false);

  const noToken = await run(true, {});
  assert.equal(noToken.status, 401);
  assert.deepEqual(noToken.body, { error: 'LOGIN_REQUIRED' });
  assert.equal(noToken.nextCalled, false);
});
