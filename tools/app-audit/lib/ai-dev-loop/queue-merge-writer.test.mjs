import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  QUEUE_MERGE_WRITER_CONTRACT_V1, REPO_ROOT_V1, assertLegacyWriterFrozenV1, assertNoForbiddenQueueCommandV1,
  backupQueueV1, countQueueV1, deriveDedupeKeyV1, planMergeV1, queueStatsV1, readQueueDocSync, validateQueueDocV1,
  validateQueueItemV1, writeJsonAtomicV1, applyMergeV1, queuePathIn, sha256FileSync,
} from './queue-merge-writer.mjs';

function baseDoc() {
  return {
    generatedAtIso: '2026-12-04T05:00:00.000Z',
    counts: { total: 2, open: 1, done: 1, blocked: 0 },
    nextQueue: [
      { id: 'OLD-1', title: 'old done', priority: 'P2', status: 'DONE', approvalRequired: false, evidenceRefs: ['a.js'], acceptance: ['x'] },
      { id: 'OLD-2', title: 'old open', priority: 'P1', status: 'OPEN', approvalRequired: true, approvalReason: '보호 파일', evidenceRefs: ['b.js'], acceptance: ['y'] },
    ],
  };
}

function item(overrides = {}) {
  return {
    id: 'NEW-1', title: '새 결함', priority: 'P2', status: 'OPEN', approvalRequired: false,
    evidenceRefs: ['stock-analyzer/src/pages/desk.tsx'], acceptance: ['테스트 통과'], ...overrides,
  };
}

test('queue item schema: 필수 필드가 없으면 등록하지 않는다', () => {
  assert.equal(validateQueueItemV1(item()).ok, true);
  const cases = [
    [item({ id: '' }), 'ID_REQUIRED'],
    [item({ priority: 'P9' }), 'PRIORITY_INVALID'],
    [item({ status: 'WIP' }), 'STATUS_INVALID'],
    [item({ approvalRequired: 'no' }), 'APPROVAL_REQUIRED_NOT_BOOLEAN'],
    [item({ evidenceRefs: [] }), 'EVIDENCE_REFS_REQUIRED'],
    [item({ acceptance: [] }), 'ACCEPTANCE_REQUIRED'],
    [item({ status: 'BLOCKED' }), 'BLOCKED_REASON_REQUIRED'],
    [item({ approvalRequired: true }), 'APPROVAL_REASON_REQUIRED'],
  ];
  for (const [broken, code] of cases) {
    const result = validateQueueItemV1(broken);
    assert.equal(result.ok, false, `${code} 는 거부되어야 한다`);
    assert.ok(result.errors.includes(code), `${code} 누락: ${result.errors.join(',')}`);
  }
});

test('merge 는 기존 항목을 절대 덮어쓰지 않고 append 만 한다', () => {
  const doc = baseDoc();
  const plan = planMergeV1({ doc, incoming: [item(), item({ id: 'NEW-2', title: '다른 결함' })] });
  assert.equal(plan.allowed, true, plan.errors.join(','));
  assert.equal(plan.newDoc.nextQueue.length, 4);
  assert.deepEqual(plan.newDoc.nextQueue.slice(0, 2), doc.nextQueue, '기존 2건은 순서/내용 그대로');
  assert.equal(plan.newDoc.counts.total, 4);
  assert.equal(plan.newDoc.counts.open, 3, 'old open 1건 + 신규 OPEN 2건');
  assert.equal(plan.newDoc.generatedAtIso, doc.generatedAtIso, 'generatedAtIso 는 원본 생성 시각이므로 유지');
  assert.equal(plan.newDoc.mergeHistory.length, 1);
});

test('같은 id 가 오면 기존 항목을 덮어쓰지 않고 skip 한다', () => {
  const doc = baseDoc();
  const plan = planMergeV1({ doc, incoming: [item({ id: 'OLD-2', title: '덮어쓰기 시도', approvalRequired: false })] });
  assert.equal(plan.allowed, true);
  assert.equal(plan.added.length, 0);
  assert.deepEqual(plan.skipped[0], { id: 'OLD-2', reason: 'EXISTING_ID_NEVER_OVERWRITTEN' });
  assert.equal(plan.newDoc.nextQueue.find((entry) => entry.id === 'OLD-2').title, 'old open');
});

test('dedupeKey 로 같은 결함의 중복 등록을 막는다', () => {
  const shared = { text: '대시보드에서 /api/status 가 404 로 표시된다', files: ['stock-analyzer/src/pages/desk.tsx'], symbols: [] };
  // 큐 항목의 기본 dedupeKey 규칙: title + ' ' + acceptance.join(' ') (파일/심볼 포함)
  const existingKey = deriveDedupeKeyV1({ text: `${shared.text} 테스트 통과`, files: shared.files, symbols: [], loopVersion: 'v1' });
  const doc = { ...baseDoc(), nextQueue: [{ ...item({ id: 'EXIST-1' }), dedupeKey: existingKey }], counts: { total: 1, open: 1, done: 0, blocked: 0 } };
  const plan = planMergeV1({ doc, incoming: [item({ id: 'DUP-1', title: shared.text, evidenceRefs: shared.files })] });
  assert.equal(plan.added.length, 0);
  assert.equal(plan.skipped[0].reason, 'DUPLICATE_DEDUPE_KEY');
  assert.equal(plan.skipped[0].duplicateOf, 'EXIST-1');
});

test('dedupeKey 는 공백/대소문자/파일 순서에 흔들리지 않는다', () => {
  const a = deriveDedupeKeyV1({ text: 'UI   404  Error', files: ['a.tsx', 'b.tsx'], loopVersion: 'v1' });
  const b = deriveDedupeKeyV1({ text: 'ui 404 error', files: ['b.tsx', 'a.tsx'], loopVersion: 'v1' });
  const c = deriveDedupeKeyV1({ text: 'ui 404 error', files: ['a.tsx', 'c.tsx'], loopVersion: 'v1' });
  assert.equal(a, b);
  assert.notEqual(a, c);
});

test('빈 큐/카운트 불일치 문서는 병합을 거부한다', () => {
  const empty = { counts: { total: 0, open: 0, done: 0, blocked: 0 }, nextQueue: [] };
  const emptyPlan = planMergeV1({ doc: empty, incoming: [item()] });
  assert.equal(emptyPlan.allowed, false);
  assert.ok(emptyPlan.errors.includes('QUEUE_EMPTY_REFUSED'));

  const drift = { ...baseDoc(), counts: { total: 99, open: 1, done: 0, blocked: 0 } };
  const driftPlan = planMergeV1({ doc: drift, incoming: [item()] });
  assert.equal(driftPlan.allowed, false);
  assert.ok(driftPlan.errors.includes('COUNTS_TOTAL_MISMATCH'));
});

test('원자적 쓰기: 임시 파일을 남기지 않고 JSON 을 그대로 읽을 수 있다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'queue-writer-'));
  const path = join(dir, 'queue.json');
  writeFileSync(path, '{"nextQueue":[],"counts":{"total":0}}');
  const written = writeJsonAtomicV1(path, { nextQueue: [item()], counts: { total: 1 } });
  assert.ok(written.sha256.length === 64);
  assert.equal(readFileSync(path, 'utf8').includes('NEW-1'), true);
  assert.equal(existsSync(`${path}.tmp-1`), false);
});

test('applyMerge 는 dry-run 에서 파일을 바꾸지 않고, apply 에서만 백업 후 병합한다', () => {
  const repo = mkdtempSync(join(tmpdir(), 'queue-repo-'));
  mkdirSync(join(repo, 'docs'), { recursive: true });
  const path = join(repo, 'docs/app-audit-next-queue.json');
  writeFileSync(path, `${JSON.stringify(baseDoc(), null, 2)}\n`);
  const before = sha256FileSync(path);

  const dry = applyMergeV1({ repoRoot: repo, incoming: [item()], nowMs: 1764838800000, dryRun: true });
  assert.equal(dry.applied, false);
  assert.equal(dry.reason, 'DRY_RUN');
  assert.equal(sha256FileSync(path), before, 'dry-run 은 원본 해시를 바꾸지 않는다');
  assert.equal(dry.backup.sha256, before, '백업 해시가 원본과 일치해야 한다');

  const real = applyMergeV1({ repoRoot: repo, incoming: [item()], nowMs: 1764838800000, dryRun: false });
  assert.equal(real.applied, true);
  const after = readQueueDocSync(path);
  assert.equal(after.doc.nextQueue.length, 3);
  assert.deepEqual(after.doc.nextQueue.slice(0, 2), baseDoc().nextQueue);
  assert.equal(countQueueV1(after.doc.nextQueue).total, after.doc.counts.total);
});

test('build-next-queue.mjs 실행/큐 덮어쓰기 명령은 즉시 거부한다', () => {
  for (const command of [
    'node tools/app-audit/build-next-queue.mjs',
    'node ./build-next-queue.mjs --round 40',
    'cat x > docs/app-audit-next-queue.json',
    'rm -f docs/app-audit-next-queue.json',
  ]) {
    assert.throws(() => assertNoForbiddenQueueCommandV1(command), /FORBIDDEN_QUEUE_COMMAND/, command);
  }
  assert.equal(assertNoForbiddenQueueCommandV1('node --test tools/app-audit/lib/ai-dev-loop/'), true);
});

test('실제 큐는 백업 해시가 일치하고 build-next-queue.mjs 는 동결 상태다', () => {
  const stats = queueStatsV1(REPO_ROOT_V1);
  // 라운드마다 승인된 병합으로 항목이 "추가"되므로 총계를 상수로 고정하지 않는다(고정하면 라운드마다 거짓 실패).
  // 대신 큐 무결성 불변식을 검사한다: 합계 일치 + 기존 완료 63건 보존 + 삭제 0.
  assert.equal(stats.counts.open + stats.counts.done + stats.counts.blocked, stats.counts.total, '상태별 합이 총계와 같아야 한다');
  assert.ok(stats.counts.done >= 63, `기존 완료 63건은 줄면 안 된다(현재 ${stats.counts.done})`);
  assert.ok(stats.counts.total >= 82, `기존 82건은 줄면 안 된다(현재 ${stats.counts.total})`);

  const backup = backupQueueV1({ nowMs: Date.parse('2026-12-04T06:30:00Z'), backupDir: join(REPO_ROOT_V1, 'tools/app-audit/out/queue-backups') });
  assert.equal(backup.sha256, stats.sha256, '백업 파일 해시가 현재 큐와 같아야 한다');
  assert.equal(backup.counts.total, stats.counts.total);

  const legacy = assertLegacyWriterFrozenV1({});
  assert.equal(legacy.exists, true);
  assert.equal(legacy.frozen, true, `동결 기록과 해시가 일치해야 한다: ${legacy.reason}`);
  assert.equal(legacy.executable, false);
});

test('실제 큐 문서는 병합 전 무결성 검사를 통과한다', () => {
  const { doc } = readQueueDocSync(queuePathIn(REPO_ROOT_V1));
  const check = validateQueueDocV1(doc);
  assert.equal(check.ok, true, check.errors.join(','));
  assert.equal(doc.nextQueue.length, doc.counts.total, '배열 길이와 counts.total 이 일치해야 한다');
  assert.ok(doc.nextQueue.length >= 82);
  assert.ok(Number(doc.round) >= 49);
  assert.ok(doc.mergeHistory.length >= 1, '병합 이력이 남아야 한다');
  // 과거 백업에 있던 항목은 id 기준으로 "그대로" 남아 있어야 한다(추가만 허용, 변형/삭제 0).
  const legacyBackup = JSON.parse(readFileSync(queuePathIn(REPO_ROOT_V1).replace('docs/app-audit-next-queue.json','tools/app-audit/out/queue-backups/app-audit-next-queue.2026-12-04T06-41-06-356Z.json'), 'utf8'));
  const currentById = new Map(doc.nextQueue.map((item) => [String(item.id), item]));
  for (const item of legacyBackup.nextQueue) {
    const now = currentById.get(String(item.id));
    assert.ok(now, `기존 ${item.id} 항목이 삭제됨`);
    assert.equal(now.title, item.title, `기존 ${item.id} 제목이 변형됨`);
    assert.equal(now.status, item.status, `기존 ${item.id} 상태가 변형됨`);
  }
  assert.equal(QUEUE_MERGE_WRITER_CONTRACT_V1, 'ai-dev-loop-queue-merge-writer/v1');
  assert.equal(resolve(REPO_ROOT_V1).endsWith('seungjae20260713'), true);
});
