/**
 * dispatch-hold.test.mjs — 운영 반영 중 발견한 안전 결함 회귀 테스트.
 *
 * 결함: controller.mjs 의 dispatch 루프가 `isHeld` 를 import 만 하고 사용하지 않아,
 *       보류(SUSPENDED)·중단(STOPPED) 상태에서도 대기 지시를 집어 실행했다.
 *       대기 지시가 'new-goal' 이면 자율 워커가 스폰되어 "자동 재개 금지"를 위반한다.
 *
 * 검증 방식: 임시 stateRoot 를 SUSPENDED + PENDING(new-goal) 로 만들고
 *            실제 controller.mjs dispatch 를 `--once` 로 실행해
 *            (a) HELD 로 멈추고 (b) 지시가 PENDING 그대로 (c) 워커가 스폰되지 않음을 확인한다.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTROLLER = resolve(HERE, 'controller.mjs');

function runDispatchOnce(stateRoot) {
  return new Promise((done) => {
    execFile(process.execPath, [CONTROLLER, '--state-root', stateRoot, 'dispatch', '--once'], {
      cwd: resolve(HERE, '../..'), timeout: 60_000, env: { ...process.env, GOOSE_GATEWAY_MAX_TURNS: '200' },
    }, (error, stdout, stderr) => done({ error, stdout: String(stdout), stderr: String(stderr) }));
  });
}

function makeState({ state, reason, withNewGoal }) {
  const dir = mkdtempSync(join(tmpdir(), 'gwctl-dispatch-hold-'));
  mkdirSync(resolve(dir, 'ai-dev-loop/control'), { recursive: true });
  writeFileSync(resolve(dir, 'ai-dev-loop/control/stop-state.json'), JSON.stringify({
    schemaVersion: 1, contract: 'goose-gateway-control-state/v1', loopId: 'app-dev',
    state, reason, stopSeq: 7, atIso: new Date().toISOString(),
  }));
  const items = withNewGoal ? [{
    id: 'I-TEST-1', seq: 1, kind: 'new-goal', status: 'PENDING',
    text: 'P1-TEST-DISPATCH-HOLD-작업 구현', by: 'test', receivedAtIso: new Date().toISOString(),
  }] : [];
  writeFileSync(resolve(dir, 'ai-dev-loop/control/instructions.json'), JSON.stringify({
    schemaVersion: 1, contract: 'goose-gateway-instruction-queue/v1', seq: items.length, items,
  }));
  return dir;
}

test('SUSPENDED 상태에서는 대기 new-goal 지시를 실행하지 않는다(DISPATCH_HELD)', async () => {
  const dir = makeState({ state: 'SUSPENDED', reason: 'RECONCILED_NO_LIVE_WORKER', withNewGoal: true });
  const { stdout } = await runDispatchOnce(dir);
  assert.match(stdout, /"reason":\s*"HELD"/, `dispatch 가 HELD 로 멈춰야 한다. 출력: ${stdout.slice(0, 300)}`);
  // 지시는 그대로 PENDING (소비되지 않음)
  const doc = JSON.parse(readFileSync(resolve(dir, 'ai-dev-loop/control/instructions.json'), 'utf8'));
  assert.equal(doc.items[0].status, 'PENDING');
  // 워커 스폰 없음 → registry 비어 있음
  let registry = { tasks: [] };
  try { registry = JSON.parse(readFileSync(resolve(dir, 'ai-dev-loop/control/registry.json'), 'utf8')); } catch { /* 파일 없음 = 스폰 없음 */ }
  assert.equal((registry.tasks ?? []).length, 0, '보류 상태에서 워커가 등록되면 자동 재개 위반');
  // 제어 로그에 DISPATCH_HELD 기록
  const log = readFileSync(resolve(dir, 'ai-dev-loop/control/commands.jsonl'), 'utf8');
  assert.match(log, /"event":"DISPATCH_HELD"/);
  assert.match(log, /"state":"SUSPENDED"/);
});

test('STOPPED 상태에서도 대기 지시를 실행하지 않는다', async () => {
  const dir = makeState({ state: 'STOPPED', reason: 'USER_STOP', withNewGoal: true });
  const { stdout } = await runDispatchOnce(dir);
  assert.match(stdout, /"reason":\s*"HELD"/);
  const doc = JSON.parse(readFileSync(resolve(dir, 'ai-dev-loop/control/instructions.json'), 'utf8'));
  assert.equal(doc.items[0].status, 'PENDING');
});

test('RUNNING 상태에서는 보류로 막히지 않는다(기능 유지)', async () => {
  const dir = makeState({ state: 'RUNNING', reason: 'TEST', withNewGoal: false });
  // RUNNING 이면 HELD 가 아니어야 한다. (지시 없음 → EMPTY, 실제 Gateway 작업 자손이 보이면 BUSY — 둘 다 정상)
  const { stdout } = await runDispatchOnce(dir);
  assert.match(stdout, /"reason":\s*"(EMPTY|BUSY)"/, `출력: ${stdout.slice(0, 300)}`);
  assert.doesNotMatch(stdout, /"reason":\s*"HELD"/);
});
