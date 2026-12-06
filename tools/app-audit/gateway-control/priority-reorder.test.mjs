/**
 * priority-reorder.test.mjs — 대기열 우선순위/순서 변경 회귀 테스트.
 *
 * 사용자 요구: 작업 중 "다른 작업을 먼저" / "순서 바꿔" 가 실제 실행 순서에 반영되어야 한다.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  enqueueInstruction, takeNextInstruction, finishInstruction,
  promoteInstruction, demoteInstruction, cancelInstruction, pendingOrder,
} from './instruction-queue.mjs';

function withState(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'gwctl-queue-'));
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('기본은 FIFO(접수 순서)로 꺼낸다', () => withState((stateRoot) => {
  enqueueInstruction(stateRoot, { text: '첫번째 작업' });
  enqueueInstruction(stateRoot, { text: '두번째 작업' });
  enqueueInstruction(stateRoot, { text: '세번째 작업' });
  assert.equal(takeNextInstruction(stateRoot).text, '첫번째 작업');
  assert.equal(takeNextInstruction(stateRoot).text, '두번째 작업');
}));

test('promote: 3번을 맨 앞으로 올리면 다음 실행이 3번이다', () => withState((stateRoot) => {
  enqueueInstruction(stateRoot, { text: 'A 작업' });
  enqueueInstruction(stateRoot, { text: 'B 작업' });
  enqueueInstruction(stateRoot, { text: 'C 작업' });

  const promoted = promoteInstruction(stateRoot, { position: 3, by: 'test' });
  assert.equal(promoted.ok, true);
  assert.equal(promoted.from, 3);
  assert.equal(promoted.to, 1);

  const order = pendingOrder(stateRoot);
  assert.deepEqual(order.map((item) => item.text), ['C 작업', 'A 작업', 'B 작업']);
  assert.equal(takeNextInstruction(stateRoot).text, 'C 작업');
}));

test('promote: 이미 맨 앞이면 변경하지 않는다(ALREADY_FIRST)', () => withState((stateRoot) => {
  enqueueInstruction(stateRoot, { text: 'A' });
  enqueueInstruction(stateRoot, { text: 'B' });
  const result = promoteInstruction(stateRoot, { position: 1 });
  assert.equal(result.ok, true);
  assert.equal(result.reason, 'ALREADY_FIRST');
  assert.equal(result.moved, 0);
}));

test('promote: 없는 번호는 TARGET_NOT_FOUND + 현재 목록을 돌려준다', () => withState((stateRoot) => {
  enqueueInstruction(stateRoot, { text: 'A' });
  const result = promoteInstruction(stateRoot, { position: 9 });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'TARGET_NOT_FOUND');
  assert.equal(result.pending.length, 1);
}));

test('demote: 맨 앞 작업을 뒤로 내린다', () => withState((stateRoot) => {
  enqueueInstruction(stateRoot, { text: 'A' });
  enqueueInstruction(stateRoot, { text: 'B' });
  const result = demoteInstruction(stateRoot, { position: 1 });
  assert.equal(result.ok, true);
  assert.deepEqual(pendingOrder(stateRoot).map((item) => item.text), ['B', 'A']);
  assert.equal(takeNextInstruction(stateRoot).text, 'B');
}));

test('cancel: 대기 작업을 실행하지 않고 취소한다', () => withState((stateRoot) => {
  enqueueInstruction(stateRoot, { text: '취소할 작업' });
  enqueueInstruction(stateRoot, { text: '남길 작업' });
  const result = cancelInstruction(stateRoot, { position: 1 });
  assert.equal(result.ok, true);
  assert.equal(result.item.text, '취소할 작업');
  assert.equal(takeNextInstruction(stateRoot).text, '남길 작업');
}));

test('priority 는 seq 를 이기고, 같은 priority 는 seq 순서를 지킨다', () => withState((stateRoot) => {
  enqueueInstruction(stateRoot, { text: '낮음1' });
  enqueueInstruction(stateRoot, { text: '높음', meta: { priority: 5 } });
  enqueueInstruction(stateRoot, { text: '낮음2' });
  const first = takeNextInstruction(stateRoot);
  assert.equal(first.text, '높음');
  const second = takeNextInstruction(stateRoot);
  assert.equal(second.text, '낮음1');
  finishInstruction(stateRoot, second.id, { status: 'DONE' });
}));
