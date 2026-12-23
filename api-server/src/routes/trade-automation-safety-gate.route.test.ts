import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import router, { setTradeAutomationRepositoryFactoryForTests } from './trade-automation';
import type { AuthenticatedRequest } from '../middleware/auth';
import { InMemoryTradingRepository } from '../services/trade-automation.repository';

/**
 * P2-1 — 자동매매 안전 게이트 5대 항목 라우트 실제 호출 검증.
 * 실제 HTTP 로 호출해 응답 스키마와 fail-closed 를 확인한다.
 * 이 테스트는 주문/승인/게이트 해제를 실행하지 않는다.
 */

const USER = '22222222-2222-2222-2222-222222222222';

async function startServer(authenticated: boolean) {
  const app = express();
  app.use(express.json());
  if (authenticated) {
    app.use((req, _res, next) => {
      const row = req as AuthenticatedRequest;
      row.member = {
        id: USER, login_name: 'safety', display_name: 'safety', role: 'admin',
        membership_level: 'admin', status: 'approved', is_active: true,
      };
      row.membershipLevel = 'admin';
      row.accessToken = 'test';
      next();
    });
  }
  app.use('/api/trade-automation', router);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ ok: false, error: error instanceof Error ? error.message : 'ERROR' });
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, baseUrl };
}

test('GET /safety-gate 는 5대 항목을 실제 HTTP 로 돌려주고 실행권한을 주지 않는다', async (t) => {
  setTradeAutomationRepositoryFactoryForTests(() => new InMemoryTradingRepository());
  const { server, baseUrl } = await startServer(true);
  t.after(() => { server.close(); setTradeAutomationRepositoryFactoryForTests(null); });

  const response = await fetch(`${baseUrl}/api/trade-automation/safety-gate`);
  assert.equal(response.status, 200);
  const body = await response.json() as Record<string, unknown>;

  assert.equal(body.ok, true);
  assert.equal(body.readOnlyStatusRequest, true);

  // 1) 차단 사유
  assert.ok(Array.isArray(body.blockedReasons));
  assert.ok((body.blockedReasons as Array<{ code: string; label: string; scope: string; severity: string }>)
    .every((b) => typeof b.code === 'string' && typeof b.label === 'string' && typeof b.scope === 'string'));
  // 2) 미충족 전제조건
  assert.ok(Array.isArray(body.preconditions));
  assert.ok((body.preconditions as Array<{ met: boolean }>).some((p) => p.met === false), '기본 정책은 자동매매가 꺼져 있어 미충족이 존재해야 한다');
  // 3) 정상/주의/위험
  assert.ok(Array.isArray(body.areas));
  assert.ok((body.areas as Array<{ severity: string }>).every((a) => ['OK', 'CAUTION', 'DANGER'].includes(a.severity)));
  // 4) 필요한 승인·자격증명·설정
  assert.ok(Array.isArray(body.requirements));
  assert.ok((body.requirements as Array<{ kind: string }>).some((r) => r.kind === 'APPROVAL'));
  // 5) 활성 보호장치
  assert.ok(Array.isArray(body.protections));
  assert.ok((body.protections as Array<{ code: string }>).some((p) => p.code === 'GATE_OVERRIDE_DISABLED'));

  const guardrails = body.guardrails as Record<string, unknown>;
  assert.equal(guardrails.executionAuthority, 'NONE');
  assert.equal(guardrails.liveTrading, false);
  assert.equal(guardrails.promoted, false);
  assert.equal(guardrails.orderSubmittedByThisRequest, false);
  assert.equal(guardrails.gateOverrideAvailable, false);
});

test('인증이 없으면 안전 게이트 응답은 fail-closed 로 거부된다', async (t) => {
  setTradeAutomationRepositoryFactoryForTests(() => new InMemoryTradingRepository());
  const { server, baseUrl } = await startServer(false);
  t.after(() => { server.close(); setTradeAutomationRepositoryFactoryForTests(null); });

  const response = await fetch(`${baseUrl}/api/trade-automation/safety-gate`);
  assert.ok([401, 403, 500].includes(response.status), `unauthenticated status=${response.status}`);
  const body = await response.json() as Record<string, unknown>;
  assert.notEqual(body.ok, true);
});

test('게이트를 강제로 해제하는 쓰기 경로는 존재하지 않는다(POST 404)', async (t) => {
  setTradeAutomationRepositoryFactoryForTests(() => new InMemoryTradingRepository());
  const { server, baseUrl } = await startServer(true);
  t.after(() => { server.close(); setTradeAutomationRepositoryFactoryForTests(null); });

  for (const path of ['/api/trade-automation/safety-gate', '/api/trade-automation/safety-gate/override', '/api/trade-automation/safety-gate/unlock']) {
    const response = await fetch(`${baseUrl}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(response.status, 404, `${path} must not accept POST`);
  }
});
