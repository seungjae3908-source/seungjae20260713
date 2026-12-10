/** directive-inbox 테스트 — 대화 흐름 → 작업 흐름 지시 전달(append-only + ack). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { appendDirective, readPendingDirectives, acknowledgeDirectives, priorityOverrides, pendingNewGoal } from './directive-inbox.mjs';

function root() { return mkdtempSync(join(tmpdir(), 'gwctl-dir-')); }

test('지시는 append 되고, 확인 전까지 pending 으로 남는다', () => {
  const dir = root();
  appendDirective(dir, { kind: 'note', text: '차트 먼저 해줘', by: 'telegram:1' });
  appendDirective(dir, { kind: 'priority', text: 'P0 올려', by: 'telegram:1', meta: { taskId: 'T-7', rank: 0 } });
  const pending = readPendingDirectives(dir);
  assert.equal(pending.length, 2);
  assert.equal(pending[0].kind, 'note');
});

test('ack 한 지시는 pending 에서 사라진다(작업 흐름이 중복 반영하지 않음)', () => {
  const dir = root();
  const one = appendDirective(dir, { kind: 'note', text: 'a' });
  appendDirective(dir, { kind: 'note', text: 'b' });
  acknowledgeDirectives(dir, [one.id]);
  const pending = readPendingDirectives(dir);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].text, 'b');
});

test('우선순위 지시는 작업 선택용 순위표로 변환된다', () => {
  const dir = root();
  appendDirective(dir, { kind: 'priority', text: 'P1 을 먼저', meta: { taskId: 'T-9', rank: -5 } });
  const overrides = priorityOverrides(dir);
  assert.equal(overrides.get('T-9'), -5);
});

test('작업 전환 지시를 감지한다', () => {
  const dir = root();
  assert.equal(pendingNewGoal(dir), null);
  appendDirective(dir, { kind: 'new-goal', text: '리서치 화면부터' });
  assert.equal(pendingNewGoal(dir).text, '리서치 화면부터');
});

test('손상된 줄이 있어도 나머지 지시는 읽힌다(전체 실패 금지)', () => {
  const dir = root();
  appendDirective(dir, { kind: 'note', text: 'ok' });
  appendFileSync(join(dir, 'ai-dev-loop', 'control', 'directives.jsonl'), '{broken\n');
  assert.equal(readPendingDirectives(dir).length, 1);
});
