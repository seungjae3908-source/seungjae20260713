// 8차 E2E-AUTOMATION-WORKER-STATE: 화면 표시 ↔ 실제 워커 하트비트/작업/오류 상태.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  describeWorkerRuntime,
  resolveEffectiveRunLabel,
  workerHeartbeatFresh,
  WORKER_HEARTBEAT_MAX_AGE_MS,
} from './auto-trading-worker-state.ts';

const NOW = Date.parse('2026-12-02T10:00:00.000Z');
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

function healthy(overrides: Record<string, unknown> = {}) {
  return {
    enabled: true,
    liveModeRequested: true,
    lastTickAt: iso(-30_000),
    lastSuccessfulTickAt: iso(-30_000),
    lastActivityAt: iso(-60_000),
    lastActivity: { evaluated: 2, filledOrders: 1, createdPlans: 0, paperExitOrders: 0, liveExitOrders: 0 },
    tickOk: true,
    handoffReady: true,
    newEntriesFailClosed: false,
    errorCode: null,
    ...overrides,
  };
}

test('하트비트 정상 + 깨끗한 틱 + 핸드오프 준비면 실행 중', () => {
  const summary = describeWorkerRuntime(healthy(), NOW);
  assert.equal(summary.state, 'RUNNING');
  assert.equal(summary.label, '실행 중');
  assert.equal(summary.tone, 'ok');
  assert.match(summary.detail, /마지막 성공/);
  assert.match(summary.detail, /평가 2/);
});

test('워커 상태 미수신은 정상으로 간주하지 않는다', () => {
  for (const value of [null, undefined]) {
    const summary = describeWorkerRuntime(value, NOW);
    assert.equal(summary.state, 'UNKNOWN');
    assert.equal(summary.tone, 'warn');
    assert.match(summary.detail, /정상으로 간주하지 않습니다/);
  }
});

test('프로세스가 꺼졌으면 정책과 무관하게 중단', () => {
  const summary = describeWorkerRuntime(healthy({ enabled: false, errorCode: 'BACKGROUND_WORKER_STOPPED' }), NOW);
  assert.equal(summary.state, 'STOPPED');
  assert.equal(summary.label, '중단');
  assert.match(summary.detail, /BACKGROUND_WORKER_STOPPED/);
});

test('하트비트 지연/미래/누락은 지연으로 표시한다', () => {
  const stale = describeWorkerRuntime(healthy({ lastTickAt: iso(-(WORKER_HEARTBEAT_MAX_AGE_MS + 60_000)) }), NOW);
  assert.equal(stale.state, 'STALE');
  assert.equal(stale.label, '지연');
  assert.equal(stale.fresh, false);

  const future = describeWorkerRuntime(healthy({ lastTickAt: iso(60_000) }), NOW);
  assert.equal(future.state, 'STALE', '미래 시각을 신선한 하트비트로 인정하지 않는다');

  const missing = describeWorkerRuntime(healthy({ lastTickAt: null }), NOW);
  assert.equal(missing.state, 'STALE');
  assert.equal(missing.label, '하트비트 없음');
});

test('최근 틱 오류는 오류로, 실패 틱은 차단으로 표시하고 원인을 남긴다', () => {
  const failed = describeWorkerRuntime(healthy({ errorCode: 'BACKGROUND_AUTOMATION_TICK_PARTIAL_FAILURE' }), NOW);
  assert.equal(failed.state, 'ERROR');
  assert.match(failed.detail, /BACKGROUND_AUTOMATION_TICK_PARTIAL_FAILURE/);
  assert.equal(failed.lastSuccessfulAt, iso(-30_000), '마지막 성공 시각은 보존된다');

  const blocked = describeWorkerRuntime(healthy({ tickOk: false }), NOW);
  assert.equal(blocked.state, 'BLOCKED');
  assert.match(blocked.detail, /실패/);
});

test('프로세스 생존 + 핸드오프 미준비는 정상 실행이 아니다', () => {
  const summary = describeWorkerRuntime(healthy({ handoffReady: false }), NOW);
  assert.equal(summary.state, 'BLOCKED');
  assert.equal(summary.label, '차단');
  assert.match(summary.detail, /핸드오프/);
});

test('하트비트 신선도 경계(6분)와 미래 5초 허용', () => {
  assert.equal(workerHeartbeatFresh(iso(-WORKER_HEARTBEAT_MAX_AGE_MS), NOW), true);
  assert.equal(workerHeartbeatFresh(iso(-(WORKER_HEARTBEAT_MAX_AGE_MS + 1)), NOW), false);
  assert.equal(workerHeartbeatFresh(iso(4_000), NOW), true);
  assert.equal(workerHeartbeatFresh(iso(6_000), NOW), false);
  assert.equal(workerHeartbeatFresh('not-a-date', NOW), false);
  assert.equal(workerHeartbeatFresh(null, NOW), false);
});

test('정책 RUNNING만으로는 작동 중 배지를 유지하지 않는다', () => {
  const runningWorker = describeWorkerRuntime(healthy(), NOW);
  const ok = resolveEffectiveRunLabel('RUNNING', '작동 중 자동 실행', runningWorker);
  assert.equal(ok.label, '작동 중 자동 실행');
  assert.equal(ok.mismatch, false);

  for (const worker of [
    describeWorkerRuntime(healthy({ enabled: false }), NOW),
    describeWorkerRuntime(healthy({ lastTickAt: iso(-999_999) }), NOW),
    describeWorkerRuntime(healthy({ errorCode: 'BACKGROUND_EXECUTION_PROJECTION_UNAVAILABLE' }), NOW),
    describeWorkerRuntime(healthy({ handoffReady: false }), NOW),
    describeWorkerRuntime(null, NOW),
  ]) {
    const effective = resolveEffectiveRunLabel('RUNNING', '작동 중 자동 실행', worker);
    assert.equal(effective.mismatch, true, `${worker.state} 상태에서 불일치로 판정해야 한다`);
    assert.equal(effective.tone, 'warn');
    assert.match(effective.label, /정책 ON · 워커/);
    assert.ok(effective.detail);
  }
});

test('정책이 정지면 워커 상태와 무관하게 정지 라벨을 유지한다', () => {
  const stopped = resolveEffectiveRunLabel('STOPPED', '정지됨', describeWorkerRuntime(healthy(), NOW));
  assert.equal(stopped.label, '정지됨');
  assert.equal(stopped.mismatch, false);
  assert.equal(stopped.tone, 'neutral');
});

function resolveRepoFile(relative: string) {
  for (const base of [process.cwd(), join(process.cwd(), 'stock-analyzer'), join(process.cwd(), '..', 'stock-analyzer')]) {
    const candidate = join(base, relative);
    if (existsSync(candidate)) return readFileSync(candidate, 'utf8');
  }
  throw new Error(`missing ${relative}`);
}

test('자동매매 화면 계약: 배지는 워커 판정 결과를 쓰고 불일치 사유를 노출한다', () => {
  const page = resolveRepoFile('src/pages/auto-trading.tsx');
  assert.match(page, /describeWorkerRuntime/);
  assert.match(page, /resolveEffectiveRunLabel/);
  assert.match(page, /auto-trading-execution-badge/);
  assert.match(page, /auto-trading-worker-mismatch/);
  assert.match(page, /data-worker-state=\{workerRuntime\.state\}/);
  assert.doesNotMatch(page, /runState === 'RUNNING' \? '작동 중' : '정지'/,
    '정책 상태만으로 작동 중을 표시하면 안 된다');

  const control = resolveRepoFile('src/components/auto-trading-run-control.tsx');
  assert.match(control, /describeWorkerRuntime/);
  assert.match(control, /auto-trading-run-worker-mismatch/);
  assert.match(control, /data-worker-state=\{workerRuntime\.state\}/);
});
