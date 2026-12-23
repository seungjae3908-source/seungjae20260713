/** instruction-queue 테스트 — 접수·순서·중복방지·재시작 복구. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { writeJsonAtomic } from './state-store.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  enqueueInstruction, takeNextInstruction, finishInstruction, instructionStats,
  recoverInstructions, markSupersededDuplicates, normalizeInstructionText, dedupeKeyOf, readInstructionDoc,
} from './instruction-queue.mjs';

function root() { return mkdtempSync(join(tmpdir(), 'gwctl-iq-')); }

test('지시는 접수 순서(seq)대로 FIFO 처리된다', () => {
  const dir = root();
  const a = enqueueInstruction(dir, { text: '첫 번째 지시', kind: 'chat' });
  const b = enqueueInstruction(dir, { text: '두 번째 지시', kind: 'chat' });
  const c = enqueueInstruction(dir, { text: '세 번째 지시', kind: 'chat' });
  assert.deepEqual([a.item.seq, b.item.seq, c.item.seq], [1, 2, 3]);
  assert.equal(c.position, 3);

  const first = takeNextInstruction(dir);
  assert.equal(first.text, '첫 번째 지시');
  assert.equal(first.status, 'PROCESSING');
  finishInstruction(dir, first.id, { status: 'DONE', result: 'ok-1' });

  const second = takeNextInstruction(dir);
  assert.equal(second.text, '두 번째 지시');
  finishInstruction(dir, second.id, { status: 'DONE', result: 'ok-2' });

  const third = takeNextInstruction(dir);
  assert.equal(third.text, '세 번째 지시');

  const stats = instructionStats(dir);
  assert.equal(stats.DONE, 2);
  assert.equal(stats.PROCESSING, 1);
  assert.equal(stats.PENDING, 0);
});

test('동일 문장 중복 접수는 큐에 두 번 들어가지 않는다', () => {
  const dir = root();
  const first = enqueueInstruction(dir, { text: '차트 먼저 해줘' });
  const again = enqueueInstruction(dir, { text: '  차트   먼저 해줘 ' });
  assert.equal(again.duplicate, true);
  assert.equal(again.item.id, first.item.id);
  assert.equal(readInstructionDoc(dir).items.length, 1);
});

test('처리 완료된 동일 문장은 다시 접수할 수 있다(새 요청)', () => {
  const dir = root();
  const first = enqueueInstruction(dir, { text: '상태 알려줘' });
  const taken = takeNextInstruction(dir);
  finishInstruction(dir, taken.id, { status: 'DONE' });
  const second = enqueueInstruction(dir, { text: '상태 알려줘' });
  assert.equal(second.duplicate, false);
  assert.notEqual(second.item.id, first.item.id);
  assert.equal(readInstructionDoc(dir).items.length, 2);
});

test('재시작 복구: PROCESSING 으로 남은 지시는 PENDING 으로 되돌아가 유실되지 않는다', () => {
  const dir = root();
  enqueueInstruction(dir, { text: 'A' });
  enqueueInstruction(dir, { text: 'B' });
  const taken = takeNextInstruction(dir);
  assert.equal(taken.status, 'PROCESSING');
  // 프로세스가 죽은 상황을 모사 → 새 프로세스가 복구
  const recovered = recoverInstructions(dir);
  assert.equal(recovered.recovered, 1);
  const stats = instructionStats(dir);
  assert.equal(stats.PENDING, 2);
  assert.equal(stats.PROCESSING, 0);
  // 복구 후에도 순서 유지
  assert.equal(takeNextInstruction(dir).text, 'A');
});

test('대기열은 디스크에서 그대로 복원된다(순서 포함)', () => {
  const dir = root();
  enqueueInstruction(dir, { text: 'one' });
  enqueueInstruction(dir, { text: 'two' });
  const doc = readInstructionDoc(dir);
  assert.deepEqual(doc.items.map((item) => [item.seq, item.text, item.status]), [[1, 'one', 'PENDING'], [2, 'two', 'PENDING']]);
});

test('중복 대기 항목은 실행 없이 SUPERSEDED 로 정리된다', () => {
  const dir = root();
  enqueueInstruction(dir, { text: 'x' });
  // dedupe 를 우회해 강제로 같은 키를 두 번 넣은 상태를 만든다.
  const doc = readInstructionDoc(dir);
  writeJsonAtomic(join(dir, 'ai-dev-loop', 'control', 'instructions.json'), {
    ...doc,
    seq: 2,
    items: [...doc.items, { ...doc.items[0], id: 'dup-2', seq: 2 }],
  });
  const result = markSupersededDuplicates(dir);
  assert.equal(result.superseded, 1);
  assert.equal(instructionStats(dir).PENDING, 1);
});

test('정규화/중복키는 공백·대소문자를 무시한다', () => {
  assert.equal(normalizeInstructionText('  Abc   DEF '), 'abc def');
  assert.equal(dedupeKeyOf({ kind: 'chat', text: 'A  b' }), dedupeKeyOf({ kind: 'chat', text: 'a b' }));
  assert.notEqual(dedupeKeyOf({ kind: 'chat', text: 'a' }), dedupeKeyOf({ kind: 'new-goal', text: 'a' }));
});
