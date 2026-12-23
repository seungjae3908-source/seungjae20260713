// P2-AI-REVIEW-TO-TASK-PIPELINE: 검토 지적 → 작업 명세 변환 규칙 고정.
import assert from 'node:assert/strict';
import test from 'node:test';

import { validateQueueItemV1 } from './queue-merge-writer.mjs';
import {
  AI_REVIEW_TO_TASK_CONTRACT_V1,
  REVIEW_TASK_ID_PREFIX,
  buildReviewTaskSpecV1,
  deriveFindingDedupeKeyV1,
  normalizeReviewFindingV1,
  reviewReportToTaskSpecsV1,
  reviewToTaskSpecsV1,
} from './review-to-task.mjs';

const rejectLeg = (overrides = {}) => ({
  provider: 'gemini',
  ok: true,
  decision: 'REJECT',
  reasons: ['look-ahead bias in signal'],
  files: ['api-server/src/services/x.ts'],
  ...overrides,
});

test('지적이 없는 정상 ADOPT 검토는 작업을 만들지 않는다', () => {
  const out = reviewToTaskSpecsV1({
    findings: [
      { provider: 'gemini', ok: true, decision: 'ADOPT', reasons: [] },
      { provider: 'groq', ok: true, decision: 'ADOPT', reasons: [] },
    ],
  });
  assert.equal(out.tasks.length, 0);
  assert.equal(out.skipped.length, 0);
  assert.equal(out.invalidCount, 0);
});

test('공급자 실패(ok=false)와 REJECT 는 HIGH 심각도 작업이 된다', () => {
  const out = reviewToTaskSpecsV1({
    findings: [
      { provider: 'groq', ok: false, errorCode: 'GROQ_HTTP_429', reasons: [] },
      rejectLeg(),
    ],
  });
  assert.equal(out.tasks.length, 2);
  const failed = out.tasks.find((task) => task.evidenceRefs.some((ref) => ref.includes('groq')));
  assert.match(failed.title, /GROQ/iu);
  assert.match(failed.title, /HIGH|429/iu);
  const rejected = out.tasks.find((task) => task.title.includes('GEMINI'));
  assert.ok(rejected, 'REJECT 지적이 작업으로 변환된다');
});

test('같은 지적은 파일 순서가 달라도 같은 dedupeKey 로 한 번만 등록된다', () => {
  const a = normalizeReviewFindingV1(rejectLeg({ files: ['b.ts', 'a.ts'] }));
  const b = normalizeReviewFindingV1(rejectLeg({ files: ['./a.ts', 'b.ts'] }));
  assert.equal(a.dedupeKey, b.dedupeKey);
  const out = reviewToTaskSpecsV1({ findings: [a, b] });
  assert.equal(out.tasks.length, 1);
  assert.equal(out.skipped.length, 1);
  assert.equal(out.skipped[0].reason, 'DUPLICATE_FINDING');
});

test('이미 큐에 있는 dedupeKey 는 재등록하지 않는다', () => {
  const finding = normalizeReviewFindingV1(rejectLeg());
  const out = reviewToTaskSpecsV1({ findings: [finding], existingKeys: [finding.dedupeKey] });
  assert.equal(out.tasks.length, 0);
  assert.equal(out.skipped[0].reason, 'DUPLICATE_FINDING');
});

test('작업 명세는 승인 게이트를 통과해야만 존재한다(OPEN + approvalRequired + runCommand 없음)', () => {
  const finding = normalizeReviewFindingV1(rejectLeg());
  const task = buildReviewTaskSpecV1(finding);
  assert.equal(task.status, 'OPEN');
  assert.equal(task.approvalRequired, true);
  assert.equal(task.safety.runCommand, null);
  assert.equal(task.safety.autoExecution, false);
  assert.equal(task.safety.executionAuthority, 'NONE');
  assert.ok(task.id.startsWith(REVIEW_TASK_ID_PREFIX));
  assert.equal(task.dedupeKey, finding.dedupeKey);
});

test('생성된 작업은 큐 항목 스키마 검증을 통과한다(병합 가능한 형태)', () => {
  const task = buildReviewTaskSpecV1(normalizeReviewFindingV1(rejectLeg()));
  const check = validateQueueItemV1(task);
  assert.equal(check.ok, true, `스키마 위반: ${check.errors?.join(',')}`);
});

test('보호 파일 지적은 자동 작업이 아니라 오퍼레이터 승인 대기로 분류된다', () => {
  const finding = normalizeReviewFindingV1(rejectLeg({ files: ['/opt/stock-app/api-server/.env'] }));
  const task = buildReviewTaskSpecV1(finding);
  assert.equal(task.safety.protectedFileTouched, true);
  assert.equal(task.safety.requiresOperatorApproval, true);
  assert.equal(task.priority, 'P1');
  assert.match(task.approvalReason, /보호 파일/u);
});

test('실주문/배포 경로 지적은 실행 권한을 갖지 못한다', () => {
  const finding = normalizeReviewFindingV1(rejectLeg({ reasons: ['place order without duplicate suppression'], files: ['api-server/src/services/order.ts'] }));
  const task = buildReviewTaskSpecV1(finding);
  assert.equal(task.safety.executionPathTouched, true);
  assert.equal(task.safety.orderAllowed, false);
  assert.equal(task.safety.deployAllowed, false);
  assert.equal(task.safety.executionAuthority, 'NONE');
  assert.equal(task.safety.requiresOperatorApproval, true);
});

test('형식이 잘못된 지적 1건은 전체 파이프라인을 멈추지 않고 invalidCount 로 센다', () => {
  const out = reviewToTaskSpecsV1({ findings: [null, 42, { provider: 'gemini' }, rejectLeg()] });
  assert.equal(out.invalidCount, 3);
  assert.equal(out.tasks.length, 1);
});

test('cross-review 보고서 → 작업 명세 변환은 두 다리를 모두 본다', () => {
  const out = reviewReportToTaskSpecsV1({
    taskId: 'T-1',
    review: {
      gemini: { ok: true, decision: 'REJECT', reasons: ['missing cost model'] },
      groq: { ok: false, errorCode: 'GROQ_HTTP_500' },
    },
    existingKeys: [],
  });
  assert.equal(out.tasks.length, 2);
  assert.ok(out.tasks.every((task) => task.evidenceRefs.some((ref) => ref.startsWith('review:'))));
});

test('dedupe 키는 결정적이며 공급자/지적 내용이 다르면 달라진다', () => {
  const base = normalizeReviewFindingV1(rejectLeg());
  const same = normalizeReviewFindingV1(rejectLeg());
  const otherProvider = normalizeReviewFindingV1(rejectLeg({ provider: 'groq' }));
  const otherSummary = normalizeReviewFindingV1(rejectLeg({ reasons: ['survivorship bias'] }));
  assert.equal(base.dedupeKey, same.dedupeKey);
  assert.equal(base.dedupeKey, deriveFindingDedupeKeyV1(base));
  assert.notEqual(base.dedupeKey, otherProvider.dedupeKey);
  assert.notEqual(base.dedupeKey, otherSummary.dedupeKey);
  assert.match(base.dedupeKey, /^[0-9a-f]{64}$/u);
});

test('계약 상수가 고정되어 있다(원장·스테이징 간 불일치 방지)', () => {
  assert.equal(AI_REVIEW_TO_TASK_CONTRACT_V1, 'AI_REVIEW_TO_TASK_V1');
});

// --- 스테이징(승인 대기 파일) — 큐 직접 쓰기 금지, dedupe 유지 ---
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readReviewTaskStagingV1, stageReviewTasksV1 } from './review-task-staging.mjs';

test('스테이징은 같은 지적을 두 번 쌓지 않고, 큐에 있는 키도 다시 넣지 않는다', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rev-stage-'));
  const filePath = join(dir, 'pending.json');
  const spec = buildReviewTaskSpecV1(normalizeReviewFindingV1(rejectLeg()));
  const other = buildReviewTaskSpecV1(normalizeReviewFindingV1(rejectLeg({ reasons: ['survivorship bias'] })));

  const first = await stageReviewTasksV1({ filePath, specs: [spec, other] });
  assert.equal(first.added.length, 2);

  const second = await stageReviewTasksV1({ filePath, specs: [spec] });
  assert.equal(second.added.length, 0);
  assert.equal(second.skipped[0].reason, 'DUPLICATE_IN_STAGING_OR_QUEUE');

  const inQueue = buildReviewTaskSpecV1(normalizeReviewFindingV1(rejectLeg({ reasons: ['missing cost model'] })));
  const third = await stageReviewTasksV1({ filePath, specs: [inQueue], queueKeys: [inQueue.dedupeKey] });
  assert.equal(third.added.length, 0);

  const doc = await readReviewTaskStagingV1({ filePath });
  assert.equal(doc.tasks.length, 2);
  assert.match(await readFile(filePath, 'utf8'), /AI_REVIEW_TASK_STAGING_V1/u);
});

test('스테이징 파일이 없으면 빈 문서로 시작한다(예외 없음)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rev-stage-empty-'));
  const doc = await readReviewTaskStagingV1({ filePath: join(dir, 'none.json') });
  assert.deepEqual(doc.tasks, []);
});

test('스테이징 파일이 깨졌으면 조용히 덮어쓰지 않고 실패한다', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rev-stage-bad-'));
  const filePath = join(dir, 'bad.json');
  const { writeFile } = await import('node:fs/promises');
  await writeFile(filePath, '{not json', 'utf8');
  await assert.rejects(() => readReviewTaskStagingV1({ filePath }));
});
