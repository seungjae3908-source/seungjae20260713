import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runAiDevLoopV1 } from './loop-runner.mjs';
import { kstWallClockMsV1 } from './peak-window.mjs';

// P2-LOOP-PATCH-NOT-ROLLED-BACK-ON-FAILURE 회귀 테스트:
// 패치가 적용된 뒤 실패(테스트/검토/명령 거부)하면 원본으로 되돌리고, 그 사실을 원장·체크포인트에 남긴다.
const NOW = () => kstWallClockMsV1({ year: 2026, month: 12, day: 7, hour: 20, minute: 0 });
const ORIGINAL = 'export const value = 0;\n';
const PATCHED = 'export const value = 1;\n';

async function runScenario({ tests = 'ok', review = 'agreed', apply = 'ok' } = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'rb-repo-'));
  const stateRoot = mkdtempSync(join(tmpdir(), 'rb-state-'));
  const target = join(repo, 'fixture.mjs');
  writeFileSync(target, ORIGINAL);
  const task = {
    id: 'T-RB', title: '롤백 검증용 작업', priority: 'P2', status: 'OPEN', approvalRequired: false,
    evidenceRefs: ['stock-analyzer/src/pages/dashboard.tsx'], acceptance: ['a'],
  };
  const deps = {
    deepseek: { available: true, model: null, reason: 'ENABLED', async proposePatch() { return { files: ['fixture.mjs'], changedLines: 1, diffText: '--- a/fixture.mjs\n+++ b/fixture.mjs\n@@ -1 +1 @@\n-export const value = 0;\n+export const value = 1;\n', commands: [] }; } },
    applyPatch: async () => {
      if (apply === 'throw') { const error = new Error('PATCH_REJECTED:PATCH_CONTEXT_MISMATCH'); error.code = 'PATCH_REJECTED'; throw error; }
      writeFileSync(target, PATCHED);
      return { applied: true, originals: [{ path: 'fixture.mjs', absolute: target, before: ORIGINAL }] };
    },
    runTests: async () => (tests === 'ok' ? { ok: true, passed: 3, failed: 0 } : { ok: false, reason: 'TEST_FAILED', passed: 2, failed: 1 }),
    reReview: async () => {
      if (review === 'conflict') return { gemini: { ok: true, decision: 'ADOPT', model: 'gemini-3.1-flash-lite' }, groq: { ok: true, decision: 'REJECT', model: 'openai/gpt-oss-20b' }, aiCallCount: 2 };
      if (review === 'incomplete') return { gemini: { ok: true, decision: 'PILOT', model: 'gemini-3.1-flash-lite' }, groq: { ok: false, errorCode: 'GROQ_HTTP_503' }, aiCallCount: 1 };
      return { gemini: { ok: true, decision: 'PILOT', model: 'gemini-3.1-flash-lite' }, groq: { ok: true, decision: 'PILOT', model: 'openai/gpt-oss-20b' }, aiCallCount: 2 };
    },
  };
  const result = await runAiDevLoopV1({ repoRoot: repo, stateRoot, loopId: 'rb', owner: `rb:${process.pid}`, nowMs: NOW(), queueItems: [task], deps, env: {}, notifyDryRun: true });
  const checkpointFile = join(stateRoot, 'ai-dev-loop', 'rb.checkpoint.json');
  const ledgerFile = join(stateRoot, 'ai-dev-loop', 'ledger.jsonl');
  const checkpoint = existsSync(checkpointFile) ? JSON.parse(readFileSync(checkpointFile, 'utf8')) : null;
  const events = existsSync(ledgerFile)
    ? readFileSync(ledgerFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line).event)
    : [];
  return { result, content: readFileSync(target, 'utf8'), checkpoint, events };
}

for (const scenario of [
  { label: '테스트 실패', deps: { tests: 'fail' }, code: 'TEST_FAILED' },
  { label: '교차검토 CONFLICTING', deps: { review: 'conflict' }, code: 'CROSS_REVIEW_CONFLICTING' },
  { label: '교차검토 REVIEW_INCOMPLETE', deps: { review: 'incomplete' }, code: 'REVIEW_INCOMPLETE' },
]) {
  test(`패치 적용 후 ${scenario.label} 이면 원본으로 되돌리고 원장·체크포인트에 남긴다`, async () => {
    const { result, content, checkpoint, events } = await runScenario(scenario.deps);
    assert.equal(result.tasksIsolated[0]?.errorCode, scenario.code);
    assert.equal(content, ORIGINAL, '미검증 패치가 작업 트리에 남으면 안 된다');
    assert.equal(checkpoint.patchRollbacks['T-RB'].restoredOk, true);
    assert.ok(events.includes('TASK_PATCH_ROLLED_BACK'), `원장 이벤트: ${events.join(',')}`);
    assert.ok(!events.includes('TASK_PATCH_ROLLBACK_FAILED'));
  });
}

test('패치 적용 자체가 실패하면 되돌릴 것이 없고 파일도 그대로다', async () => {
  const { result, content, checkpoint, events } = await runScenario({ apply: 'throw' });
  assert.equal(result.tasksIsolated[0]?.errorCode, 'PATCH_REJECTED');
  assert.equal(content, ORIGINAL);
  assert.equal(checkpoint.patchRollbacks ?? null, null);
  assert.ok(events.includes('TASK_ISOLATED_FAILURE'));
});

test('교차검토 AGREED 로 끝난 작업은 되돌리지 않고 그대로 둔다', async () => {
  const { result, content, events } = await runScenario({});
  assert.equal(result.tasksExecuted.length, 1);
  assert.equal(content, PATCHED);
  assert.ok(events.includes('TASK_DONE'));
  assert.ok(!events.includes('TASK_PATCH_ROLLED_BACK'));
});
