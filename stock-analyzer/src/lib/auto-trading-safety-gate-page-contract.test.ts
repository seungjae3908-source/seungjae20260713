import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * 화면-API 연결 계약: 안전 게이트 패널이 /auto-trading 에 실제로 마운트되어 있고,
 * 패널이 주문·승인·게이트 해제 액션을 호출하지 않는지 소스로 고정한다.
 * (UI_ONLY 로 남거나, 누군가 해제 버튼을 넣는 회귀를 막는다.)
 */
function resolveRepositoryRoot(): string {
  let dir = process.cwd();
  for (let depth = 0; depth < 6; depth += 1) {
    if (existsSync(path.join(dir, 'stock-analyzer/package.json')) && existsSync(path.join(dir, 'api-server/package.json'))) return dir;
    dir = path.dirname(dir);
  }
  throw new Error(`repository root not found from ${process.cwd()}`);
}

const repositoryRoot = resolveRepositoryRoot();
const read = (relative: string) => readFileSync(path.join(repositoryRoot, relative), 'utf8');

test('안전 게이트 패널이 자동매매 화면에 마운트되어 있다', () => {
  const page = read('stock-analyzer/src/pages/auto-trading.tsx');
  assert.match(page, /<AutoTradingSafetyGatePanel \/>/);
  assert.match(page, /from '@\/components\/auto-trading-safety-gate-panel'/);
});

test('패널은 읽기 전용 GET 만 호출하고 쓰기/해제 액션이 없다', () => {
  const panel = read('stock-analyzer/src/components/auto-trading-safety-gate-panel.tsx');
  assert.match(panel, /authorizedFetch\('\/api\/trade-automation\/safety-gate'/);
  for (const forbidden of ['method: \'POST\'', 'method: "POST"', 'method: \'PUT\'', 'method: \'DELETE\'', '/emergency-stop', '/resume', '/plans']) {
    assert.equal(panel.includes(forbidden), false, `패널에 쓰기 경로가 있으면 안 된다: ${forbidden}`);
  }
});

test('패널은 401/403 에서 폴링을 멈추는 헬퍼를 사용한다', () => {
  const panel = read('stock-analyzer/src/components/auto-trading-safety-gate-panel.tsx');
  assert.match(panel, /shouldHaltPolling\(response\.status\)/);
  assert.match(panel, /authFailureMessage\(response\.status\)/);
});
