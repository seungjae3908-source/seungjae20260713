/**
 * control-path.test.mjs — 요구 1(하나의 추적 가능한 제어 경로) 회귀 테스트.
 *
 * 실제 신호는 절대 보내지 않는다(fake /proc 테이블 + noSignal).
 * 검증:
 *   1) Gateway 직계 자식 + 탈출(detached/setsid) 작업이 같은 대상 집합에 들어온다.
 *   2) 텔레그램 제어 평면(controller.mjs poll/bridge/dispatch)은 절대 종료 대상이 아니다.
 *   3) 연속 메시지의 발송 순서가 뒤집히지 않는다.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ancestorPids, computeGroupRoots, discoverOrphanedWork, hasRealWork, protectedPidSet, resolveTargets, stopTasks,
} from './task-control.mjs';
import { createReceivePipeline } from './receive-loop.mjs';

const GATEWAY_PID = 700;
const TMUX_PID = 690;
const WORK_PID = 710;
const ORPHAN_PID = 720;

function proc(pid, ppid, pgid, cmdline, { state = 'S', starttime = pid * 10, session = pgid } = {}) {
  return { pid, ppid, pgid, session, starttime, state, comm: String(cmdline).split(' ')[0], cmdline, alive: state !== 'Z' };
}

function table() {
  return [
    proc(1, 0, 1, '/sbin/init', { starttime: 1 }),
    proc(TMUX_PID, 1, TMUX_PID, 'tmux new-session -d -s deepseek-goose goose gateway start', { starttime: 100 }),
    proc(GATEWAY_PID, TMUX_PID, GATEWAY_PID, '/root/.local/bin/goose gateway start --bot-token REDACTED telegram', { starttime: 110 }),
    // 실제 개발 작업(진행 중 턴의 자식)
    proc(WORK_PID, GATEWAY_PID, WORK_PID, 'bash -c node tools/app-audit/run-ai-dev-cycle.mjs --continuous', { starttime: 900 }),
    // 탈출한 작업: setsid 로 새 세션 리더 + ppid 1 (reparent)
    proc(ORPHAN_PID, 1, ORPHAN_PID, 'node /root/seungjae20260713/tools/app-audit/run-ai-dev-cycle.mjs --continuous', { starttime: 950 }),
    // 텔레그램 제어 평면 — 절대 죽이면 안 된다.
    proc(730, 1, 730, 'node /root/seungjae20260713/tools/app-audit/gateway-control/controller.mjs poll', { starttime: 130 }),
    proc(731, 1, 731, 'node /root/seungjae20260713/tools/app-audit/gateway-control/controller.mjs dispatch --send', { starttime: 131 }),
    proc(732, 1, 732, 'node /root/seungjae20260713/tools/app-audit/gateway-control/controller.mjs bridge --reset-cursor', { starttime: 132 }),
    // Gateway 이전부터 돌던 무관한 goose run(작업으로 오인하면 안 된다)
    proc(740, 1, 740, 'goose run --no-session -t 무관', { starttime: 50 }),
  ];
}

test('탈출한(detached/setsid) 작업은 Gateway 직계 자식이 아니어도 탐지된다', () => {
  const found = discoverOrphanedWork({ processes: table() });
  assert.ok(found.roots.includes(ORPHAN_PID), `orphan 미탐지: ${JSON.stringify(found.roots)}`);
  // Gateway 시작(110) 이전에 시작된 프로세스는 무관한 것으로 본다.
  assert.equal(found.roots.includes(740), false);
  // 제어 평면은 작업 후보가 아니다.
  assert.equal(found.roots.includes(730), false);
  assert.equal(found.roots.includes(731), false);
});

test('resolveTargets 는 Gateway 자식 + 탈출 작업 + 자손을 한 번에 계산한다', () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'gwctl-path-'));
  const resolved = resolveTargets({ stateRoot, loopId: 'app-dev', processes: table(), includeGatewayWork: true });
  const pids = resolved.tree.map((entry) => entry.pid);
  assert.ok(pids.includes(WORK_PID));
  assert.ok(pids.includes(ORPHAN_PID));
  assert.equal(pids.includes(GATEWAY_PID), false, 'Gateway 자신은 종료 대상이 아니다');
  assert.equal(pids.includes(TMUX_PID), false, 'tmux(게이트웨이 부모)는 종료 대상이 아니다');
});

test('텔레그램 제어 평면과 자기 조상은 보호 대상이다(제어 기능이 죽지 않는다)', () => {
  const set = protectedPidSet({ processes: table() });
  assert.equal(set.has(730), true, 'poller 가 보호되지 않으면 /stop 이후 명령을 받을 수 없다');
  assert.equal(set.has(731), true);
  assert.equal(set.has(732), true);
  assert.equal(set.has(GATEWAY_PID), true);
  assert.equal(set.has(process.pid), true);
  // 자기 조상(셸)도 포함된다.
  const ancestors = ancestorPids(process.pid);
  for (const pid of ancestors) assert.ok(set.has(pid), `조상 ${pid} 가 보호되지 않음`);
});

test('stopTasks 는 제어 평면을 건드리지 않고 작업/탈출 프로세스만 대상으로 삼는다', async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'gwctl-path-stop-'));
  const rows = table();
  const result = await stopTasks({
    stateRoot, loopId: 'app-dev', reason: 'USER_STOP', by: 'test',
    processes: rows, noSignal: true, stopDocker: false, finalState: 'STOPPED',
    protectedPids: protectedPidSet({ processes: rows }),
  });
  const targetPids = result.targets.map((entry) => entry.pid);
  assert.ok(targetPids.includes(WORK_PID));
  assert.equal(targetPids.includes(730), false, 'poller 를 죽이면 안 된다');
  assert.equal(targetPids.includes(731), false, 'dispatcher 를 죽이면 안 된다');
  assert.equal(targetPids.includes(GATEWAY_PID), false);
  // 제어 평면은 애초에 대상 집합에 들어오지 않는다(roots 가 아님).
  assert.equal(result.targets.some((entry) => entry.pid === 730), false);
});

test('연속 메시지의 접수/답변 발송 순서가 입력 순서와 같다(순서 역전 금지)', async () => {
  const sent = [];
  const delays = { m1: 60, m2: 5, m3: 30 };
  const pipeline = createReceivePipeline({
    handle: async ({ text }) => {
      const key = text.trim();
      await new Promise((done) => { setTimeout(done, delays[key] ?? 0); });
      return { kind: 'chat', ok: true, reply: `answer:${key}` };
    },
    send: async (_chatId, text) => {
      sent.push(text);
      return { ok: true, status: 200 };
    },
    transport: 'test',
  });
  const ingest = (id, text) => pipeline.ingest({ updateId: id, messageId: id, chatId: '1', userId: '1', text, receivedAtMs: Date.now() });
  await Promise.all([ingest(1, 'm1'), ingest(2, 'm2'), ingest(3, 'm3')]);
  await pipeline.drain(10_000);
  const ordered = sent.filter((line) => line.startsWith('answer:'));
  assert.deepEqual(ordered, ['answer:m1', 'answer:m2', 'answer:m3'], `발송 순서가 뒤집힘: ${JSON.stringify(sent)}`);
});

test('전환 문장은 답변 풀을 거치지 않고 즉시(제어 경로로) 처리된다', async () => {
  const events = [];
  const pipeline = createReceivePipeline({
    handle: async ({ text }) => {
      events.push(['handle', text]);
      return { kind: 'switch', ok: true, reply: '보류 후 새 작업 시작' };
    },
    send: async (_chatId, text) => { events.push(['send', text]); return { ok: true, status: 200 }; },
    transport: 'test',
  });
  await pipeline.ingest({
    updateId: 9, messageId: 9, chatId: '1', userId: '1', receivedAtMs: Date.now(),
    text: '지금 작업 중단하고 AI 연구센터부터 만들어',
  });
  await pipeline.drain(10_000);
  const stats = pipeline.stats();
  assert.equal(stats.commands, 1, '전환은 제어명령 경로로 즉시 실행되어야 한다');
  assert.equal(stats.instructions, 0, '전환을 일반 지시로 큐에 넣으면 즉시 반영되지 않는다');
  assert.ok(events.some(([kind]) => kind === 'handle'));
});

test('보호 pid 가 속한 프로세스 그룹에는 그룹 신호를 보내지 않는다(자기 셸/게이트웨이 보호)', () => {
  // 실제 사고: /new 가 자기 자신의 셸(게이트웨이 자식)에 SIGTERM 그룹 신호를 보내 CLI 가 죽었다.
  const eligible = [
    { pid: 800, pgid: 800, depth: 0, comm: 'bash' },
    { pid: 810, pgid: 810, depth: 0, comm: 'bash' },
    { pid: 811, pgid: 810, depth: 1, comm: 'sleep' },
  ];
  const protectedPgids = new Set([810]); // 810 그룹에 보호 pid 가 있다
  const groups = computeGroupRoots(eligible, protectedPgids);
  assert.deepEqual(groups, [800], `보호 그룹에 신호하면 안 된다: ${JSON.stringify(groups)}`);
});

test('일시적 채팅 셸은 "진행 중 작업"으로 오인하지 않고, 실제 작업은 인식한다', async () => {
  const { hasRealWork: realWorkFn } = await import('./task-control.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'gwctl-realwork-'));
  // Gateway 직계 자식이지만 일시적 셸(방금 생성) → 작업 아님
  const transient = [
    proc(1, 0, 1, '/sbin/init', { starttime: 1 }),
    proc(GATEWAY_PID, 1, GATEWAY_PID, '/root/.local/bin/goose gateway start --bot-token REDACTED telegram', { starttime: 100 }),
    proc(760, GATEWAY_PID, 760, 'bash -c node tools/app-audit/gateway-control/controller.mjs goal', { starttime: Math.round((Date.now() / 1000) * 100) }),
  ];
  const notWork = realWorkFn({ stateRoot: dir, loopId: 'app-dev', processes: transient, ownPids: [760] });
  assert.equal(notWork.real, false, `일시적 셸을 작업으로 오인: ${JSON.stringify(notWork)}`);

  const withWork = [...transient, proc(WORK_PID, GATEWAY_PID, WORK_PID, 'bash -c node tools/app-audit/run-ai-dev-cycle.mjs --continuous', { starttime: 900 })];
  const isWork = realWorkFn({ stateRoot: dir, loopId: 'app-dev', processes: withWork, ownPids: [760] });
  assert.equal(isWork.real, true);
  assert.equal(isWork.source, 'gateway-work-pattern');
});
