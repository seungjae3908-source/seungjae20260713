import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createPatchExecutorV1, resolveAllowedTestCommandV1, ALLOWED_TEST_COMMAND_RULES_V2, TEST_CONTRACT_V2 } from './patch-executor.mjs';

test('테스트 계약 v2: 기존 node --test 단일 경로는 그대로 허용한다', () => {
  for (const command of [
    'node --test tools/app-audit/lib/ai-dev-loop/loop-runner.test.mjs',
    'node --test tools/app-audit/lib/ai-dev-loop/*.test.mjs',
  ]) {
    const resolved = resolveAllowedTestCommandV1(command);
    assert.equal(resolved.allowed, true, command);
    assert.equal(resolved.kind, 'node');
  }
});

test('테스트 계약 v2: TypeScript 단일 파일 테스트만 추가 허용한다', () => {
  const ts = resolveAllowedTestCommandV1('node --test stock-analyzer/src/lib/dashboard-home-contract.test.ts');
  assert.equal(ts.allowed, true);
  assert.equal(ts.rule, 'NODE_TEST_TS_SINGLE');
  assert.equal(resolveAllowedTestCommandV1('node --test api-server/src/routes/market.ts').allowed, true);
});

test('테스트 계약 v2: tsc --noEmit 프로젝트 검사만 이진 경로로 허용한다', () => {
  const tsc = resolveAllowedTestCommandV1('stock-analyzer/node_modules/.bin/tsc --noEmit -p stock-analyzer/tsconfig.json');
  assert.equal(tsc.allowed, true);
  assert.equal(tsc.kind, 'binary');
  assert.equal(tsc.binary, 'stock-analyzer/node_modules/.bin/tsc');
  assert.equal(resolveAllowedTestCommandV1('random/bin/tsc --noEmit -p tsconfig.json').allowed, false);
  assert.equal(resolveAllowedTestCommandV1('stock-analyzer/node_modules/.bin/tsc --noEmit -p tsconfig.json --watch').allowed, false);
});

test('테스트 계약 v2: 다중 경로·임의 셸·상위 경로·절대 경로는 거부한다', () => {
  const rejected = [
    'node --test a.test.mjs b.test.mjs',
    'node --test a.test.mjs; rm -rf /',
    'node --test a.test.mjs && curl http://x',
    'node --test $(whoami)',
    'node --test `id`',
    'npx vitest run stock-analyzer',
    'npm run test',
    'node --test ../outside.test.mjs',
    'node --test /etc/passwd',
    'sh -c node --test a.test.mjs',
  ];
  for (const command of rejected) {
    const resolved = resolveAllowedTestCommandV1(command);
    assert.equal(resolved.allowed, false, command);
    assert.ok(['TEST_COMMAND_NOT_ALLOWED', 'TEST_COMMAND_UNSAFE_SHAPE', 'TEST_COMMAND_PATH_ESCAPE', 'TEST_COMMAND_ABSOLUTE_PATH'].includes(resolved.reason), command);
  }
  assert.equal(ALLOWED_TEST_COMMAND_RULES_V2.length, 3, '허용 규칙은 3개로 고정');
  assert.equal(TEST_CONTRACT_V2, 'ai-dev-loop-test-contract/v2');
});

test('runTests 는 허용 목록 밖 명령을 실행하지 않고 거부한다', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'exec-repo-'));
  const executor = createPatchExecutorV1({ repoRoot: repo });
  await assert.rejects(
    () => executor.runTests({ task: { runCommand: 'node -e "process.exit(0)"' } }),
    (error) => error.code === 'TEST_COMMAND_NOT_ALLOWED' || error.code === 'TEST_COMMAND_UNSAFE_SHAPE',
  );
});

test('runTests 는 TypeScript 단일 파일 테스트를 실제로 실행한다', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'exec-repo-'));
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ type: 'module' }));
  writeFileSync(join(repo, 'sample.test.ts'), 'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("ok", () => { const n: number = 1; assert.equal(n, 1); });\n');
  // 중첩 테스트 러너에서는 NODE_TEST_CONTEXT 가 상속되어 자식 러너 출력이 달라진다 — 실제 실행 환경과 같게 제거한다.
  const cleanEnv = { ...process.env };
  delete cleanEnv.NODE_TEST_CONTEXT;
  const executor = createPatchExecutorV1({ repoRoot: repo, env: cleanEnv });
  const result = await executor.runTests({ task: { runCommand: 'node --test sample.test.ts' } });
  assert.equal(result.ok, true, JSON.stringify(result).slice(0, 300));
  assert.equal(result.passed, 1);
  assert.equal(result.contract, TEST_CONTRACT_V2);
});
