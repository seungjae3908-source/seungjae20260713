import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import stocksRouter from './stocks';

/**
 * 코인 특이정보 피드는 두 곳(routes/index.ts, routes/stocks.ts)에 핸들러가 있다.
 * 미연결 상태는 "실패"가 아니라 "비어 있지만 정상"이므로 두 곳 모두 200 ok:false 여야 한다.
 */
test('coin special-feed keeps the 200 ok:false contract on the stocks router', async () => {
  const app = express();
  app.use('/api/stocks', stocksRouter);
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    const { port } = server.address() as AddressInfo;
    for (const market of ['spot', 'futures']) {
      const response = await fetch(`http://127.0.0.1:${port}/api/stocks/special-feed?asset=coin&market=${market}`);
      assert.equal(response.status, 200, `${market}: 미연결 코인 피드는 501 이 아니라 200 이어야 한다`);
      const payload = await response.json() as { ok?: unknown; items?: unknown; count?: unknown; market?: unknown; message?: unknown };
      assert.equal(payload.ok, false);
      assert.deepEqual(payload.items, []);
      assert.equal(payload.count, 0);
      assert.equal(payload.market, market);
      assert.match(String(payload.message), /연결되지 않았습니다/);
    }
  } finally {
    server.close();
  }
});

test('the index router coin handler advertises the same non-fatal empty state', () => {
  // 테스트 러너가 번들(.cjs)로 옮겨 실행되므로 import.meta.url 을 쓸 수 없다.
  // 실행 cwd 가 저장소 루트일 수도, api-server 일 수도 있어 두 후보를 순서대로 시도한다.
  const candidates = [resolve(process.cwd(), 'src/routes/index.ts'), resolve(process.cwd(), 'api-server/src/routes/index.ts')];
  const found = candidates.find((candidate) => existsSync(candidate));
  assert.ok(found, 'index.ts route source must be locatable from the test runner cwd');
  const source = readFileSync(found as string, 'utf8');
  const start = source.indexOf("router.get('/stocks/special-feed'");
  const block = source.slice(start, start + 900);
  assert.ok(start > 0, 'index.ts coin special-feed handler must stay registered');
  assert.ok(block.includes('status(200)'), 'index handler must answer 200, not an error status');
  assert.equal(block.includes('status(501)'), false);
});
