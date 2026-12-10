import test from 'node:test';
import assert from 'node:assert/strict';

import { verifiableCommandOf, splitVerifiableV1, TASK_VERIFIABILITY_CONTRACT_V1 } from './task-verifiability.mjs';

test('RUN_COMMAND 누락 작업은 실행 전에 걸러진다 (ROUND 91 실측 결함)', () => {
  const check = verifiableCommandOf({ id: 'X', title: 't' });
  assert.equal(check.ok, false);
  assert.equal(check.reason, 'RUN_COMMAND_MISSING');
  assert.equal(check.contract, TASK_VERIFIABILITY_CONTRACT_V1);
});

test('허용 목록 밖 셸 명령은 검증 명령으로 인정하지 않는다', () => {
  for (const bad of ['bash -lc "echo hi"', 'node --test ../escape.test.mjs', 'npm run test', 'node --test /abs/path.test.mjs', '']) {
    const check = verifiableCommandOf({ runCommand: bad });
    assert.equal(check.ok, false, `허용되면 안 됨: ${bad}`);
  }
});

test('허용 목록 안의 node --test / tsc 명령은 실행 가능으로 판정한다', () => {
  assert.equal(verifiableCommandOf({ runCommand: 'node --test tools/app-audit/sandbox/r91/task-a.test.mjs' }).ok, true);
  assert.equal(verifiableCommandOf({ runCommand: 'node --test tools/app-audit/lib/ai-dev-loop/*.test.mjs' }).ok, true);
  assert.equal(verifiableCommandOf({ runCommand: 'api-server/node_modules/.bin/tsc --noEmit -p api-server/tsconfig.json' }).ok, true);
  const list = verifiableCommandOf({ runCommand: ['node --test a.test.mjs', 'node --test b.test.mjs'] });
  assert.equal(list.ok, true);
  assert.deepEqual([...list.commands], ['node --test a.test.mjs', 'node --test b.test.mjs']);
});

test('splitVerifiableV1 은 실행 가능/검증 불가를 정확히 나눈다', () => {
  const split = splitVerifiableV1([
    { id: 'A', runCommand: 'node --test a.test.mjs' },
    { id: 'B' },
    { id: 'C', runCommand: 'bash -c nope' },
  ]);
  assert.deepEqual(split.runnable.map((item) => item.id), ['A']);
  assert.deepEqual(split.unverifiable.map((entry) => entry.id), ['B', 'C']);
});
