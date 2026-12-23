/**
 * mirror-log.test.mjs / work-lease 통합 회귀 — 채널 왕복 이력 + 실행자 단일화.
 *
 * 사용자 요구(2026-12-06):
 *   "PC에서 하다가 폰으로 하고, 돌아왔을 때 이전 기록이 다 남아 있어야 한다.
 *    한쪽에서 작업 중인 걸 깜빡하고 또 보내는 일이 없어야 한다."
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  MIRROR_CONTRACT, appendMirror, formatActivity, formatMirror, kstClock, mirrorPaths, readActivity, readMirror, setActivity,
} from './mirror-log.mjs';
import {
  LEASE_CONTRACT, acquireLease, isLeaseStale, leaseStatus, readLease, releaseLease,
} from './work-lease.mjs';

const dir = () => mkdtempSync(join(tmpdir(), 'gwmirror-'));

test('미러는 채널·시각과 함께 한 줄씩 쌓이고 tail 로 읽힌다', () => {
  const root = dir();
  appendMirror(root, { channel: 'telegram', kind: 'inbound', text: '지금 어디까지 했어?', atMs: Date.parse('2026-12-06T05:00:00Z') });
  appendMirror(root, { channel: 'cli', kind: 'task', text: 'npm test 실행', atMs: Date.parse('2026-12-06T05:01:00Z') });
  const records = readMirror(root, { limit: 10 });
  assert.equal(records.length, 2);
  assert.equal(records[0].contract, MIRROR_CONTRACT);
  assert.equal(records[0].channel, 'telegram');
  assert.equal(records[1].text, 'npm test 실행');
  const plain = readFileSync(mirrorPaths(root).log, 'utf8').trim().split('\n');
  assert.match(plain[0], /^14:00:00 \[TG\/inbound\] 지금 어디까지 했어\?$/u, 'KST 시각으로 보여준다');
  assert.deepEqual(formatMirror(records).length, 2);
  rmSync(root, { recursive: true, force: true });
});

test('미러는 --since 로 시간 구간을 잘라낸다(외출 중 이력만 보기)', () => {
  const root = dir();
  appendMirror(root, { channel: 'cli', kind: 'note', text: '아침 작업', atMs: Date.parse('2026-12-06T00:00:00Z') });
  appendMirror(root, { channel: 'telegram', kind: 'inbound', text: '외출 중 질문', atMs: Date.parse('2026-12-06T05:00:00Z') });
  const recent = readMirror(root, { sinceMs: Date.parse('2026-12-06T04:00:00Z') });
  assert.equal(recent.length, 1);
  assert.equal(recent[0].text, '외출 중 질문');
  rmSync(root, { recursive: true, force: true });
});

test('KST 시각은 UTC+9 로 표기된다', () => {
  assert.equal(kstClock(Date.parse('2026-12-06T05:00:00Z')), '14:00:00');
});

test('활동 상태: 진행 중이면 채널·경과가 보이고, 끝나면 마지막 작업이 남는다', () => {
  const root = dir();
  setActivity(root, { status: 'running', label: '차트 화면 정리', channel: 'cli', startedAtMs: Date.parse('2026-12-06T05:00:00Z') });
  const running = formatActivity(readActivity(root), { nowMs: Date.parse('2026-12-06T05:42:00Z') });
  assert.match(running, /🟢 진행 중/u);
  assert.match(running, /차트 화면 정리/u);
  assert.match(running, /PC/u, '어느 채널이 실행 중인지 보여준다');
  assert.match(running, /42분/u);

  setActivity(root, { status: 'idle', endedAtMs: Date.parse('2026-12-06T05:50:00Z') });
  const idle = formatActivity(readActivity(root));
  assert.match(idle, /⚪ 대기 중/u);
  assert.match(idle, /마지막: 차트 화면 정리/u, '대기로 돌아가도 마지막 작업은 보존한다');
  assert.match(idle, /14:50/u);
  rmSync(root, { recursive: true, force: true });
});

test('리스: 한 채널이 잡으면 다른 채널은 시작할 수 없다(중복 작업 차단)', () => {
  const root = dir();
  const first = acquireLease(root, { owner: 'cli', pid: process.pid, label: 'PC 작업', nowMs: 1_000 });
  assert.equal(first.ok, true);
  const second = acquireLease(root, { owner: 'telegram', pid: 4242, nowMs: 2_000, isAlive: () => true });
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'HELD_BY_OTHER');
  assert.equal(second.holder, 'cli');
  assert.equal(leaseStatus(root, { nowMs: 2_000, isAlive: () => true }).held, true);
  rmSync(root, { recursive: true, force: true });
});

test('리스: 같은 소유자는 재진입할 수 있다(heartbeat 갱신)', () => {
  const root = dir();
  acquireLease(root, { owner: 'telegram', pid: 7, nowMs: 1_000 });
  const again = acquireLease(root, { owner: 'telegram', pid: 7, nowMs: 5_000, isAlive: () => true });
  assert.equal(again.ok, true);
  assert.equal(again.renewed, true);
  assert.equal(readLease(root).heartbeatAtMs, 5_000);
  rmSync(root, { recursive: true, force: true });
});

test('리스: 프로세스가 죽었거나 heartbeat 가 오래되면 좀비 락이 되지 않는다', () => {
  const root = dir();
  acquireLease(root, { owner: 'telegram', pid: 999_999, nowMs: 1_000 });
  assert.equal(isLeaseStale(readLease(root), { nowMs: 2_000, isAlive: () => false }), true);
  // 기본 isAlive 는 /proc 확인 → 죽은 pid(999999) 는 stale 이므로 빼앗을 수 있어야 한다.
  const takeover = acquireLease(root, { owner: 'cli', pid: process.pid, nowMs: 3_000 });
  assert.equal(takeover.ok, true, '죽은 소유자의 리스는 빼앗을 수 있다');
  assert.equal(takeover.tookOver, true);

  // heartbeat 만료(ttl 90초) 도 같은 방식으로 회수된다.
  assert.equal(isLeaseStale({ contract: LEASE_CONTRACT, owner: 'x', pid: process.pid, heartbeatAtMs: 1_000, ttlMs: 90_000 }, { nowMs: 200_000, isAlive: () => true }), true);
  rmSync(root, { recursive: true, force: true });
});

test('리스 해제 후에는 다른 채널이 즉시 시작할 수 있다', () => {
  const root = dir();
  acquireLease(root, { owner: 'cli', pid: process.pid, nowMs: 1_000 });
  const released = releaseLease(root, { owner: 'cli', pid: process.pid });
  assert.equal(released.ok, true);
  const next = acquireLease(root, { owner: 'telegram', pid: 42, nowMs: 2_000, isAlive: () => true });
  assert.equal(next.ok, true, '해제된 리스는 즉시 넘어간다');
  rmSync(root, { recursive: true, force: true });
});

test('남의 리스를 함부로 해제하지 않는다(force 없이는 거부)', () => {
  const root = dir();
  acquireLease(root, { owner: 'cli', pid: process.pid, nowMs: 1_000 });
  const denied = releaseLease(root, { owner: 'telegram', pid: 42 });
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, 'NOT_OWNER');
  assert.equal(releaseLease(root, { force: true }).ok, true);
  rmSync(root, { recursive: true, force: true });
});
