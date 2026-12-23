/**
 * 타우릭 에이전트 잡 계약.
 *
 * 검증:
 *  - 엔진 이벤트가 "에이전트가 일하는 과정" 으로 번역된다.
 *  - 실패는 빈 답변이 아니라 FAILED + reason.
 *  - 동시 실행 상한과 소유자 격리.
 *  - 권한은 항상 NONE.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  TAURIC_AGENT_JOB_AUTHORITY,
  TauricAgentJobBusy,
  createTauricAgentJobs,
  mapEngineEventToStep,
  readRunnerResult,
  type SpawnLike,
} from './tauric-agent-job.service';

type Emitter = {
  stdoutCb: ((chunk: { toString(): string }) => void) | null;
  stderrCb: ((chunk: { toString(): string }) => void) | null;
  listeners: Record<string, ((arg: unknown) => void)[]>;
  killed: boolean;
  out(text: string): void;
  err(text: string): void;
  emit(event: string, arg?: unknown): void;
};

function fakeSpawn() {
  const children: Emitter[] = [];
  const spawnFn = (() => {
    const child: Emitter = {
      stdoutCb: null,
      stderrCb: null,
      listeners: {},
      killed: false,
      out(text: string) { child.stdoutCb?.({ toString: () => text }); },
      err(text: string) { child.stderrCb?.({ toString: () => text }); },
      emit(event: string, arg?: unknown) { for (const fn of child.listeners[event] ?? []) fn(arg); },
    };
    const proxy = {
      stdout: { on: (_event: string, cb: (chunk: { toString(): string }) => void) => { child.stdoutCb = cb; } },
      stderr: { on: (_event: string, cb: (chunk: { toString(): string }) => void) => { child.stderrCb = cb; } },
      on: (event: string, cb: (arg: unknown) => void) => { (child.listeners[event] ??= []).push(cb); },
      kill: () => { child.killed = true; },
    };
    children.push(child);
    return proxy;
  }) as unknown as SpawnLike;
  return { spawnFn, children };
}

const line = (event: unknown) => `${JSON.stringify({ event })}\n`;

test('엔진 이벤트는 사람이 읽는 단계 문장으로 번역된다', () => {
  assert.deepEqual(mapEngineEventToStep({ type: 'agent.started', agent: 'risk' }), { kind: 'agent', label: 'risk 시작' });
  assert.deepEqual(mapEngineEventToStep({ type: 'tool.called', name: 'calc' }), { kind: 'tool', label: '도구 calc 호출' });
  assert.deepEqual(mapEngineEventToStep({ type: 'agent.completed', agent: 'quant' }), { kind: 'agent-done', label: 'quant 보고 완료' });
  assert.equal(mapEngineEventToStep({ type: 'model.text.delta', text: 'a' }), null, '토큰 델타는 잡음이라 버린다');
  assert.equal(mapEngineEventToStep(null), null);
});

test('실행기 결과 마커를 파싱하고, 없으면 null 이다', () => {
  const parsed = readRunnerResult('warning: x\n__RUNNER_RESULT__{"ok":true,"answer":"a"}\n');
  assert.equal(parsed?.ok, true);
  assert.equal(parsed?.answer, 'a');
  assert.equal(readRunnerResult('no marker here'), null);
  assert.equal(readRunnerResult('__RUNNER_RESULT__not-json'), null);
});

test('질문 → 단계 스트리밍 → 출처 붙은 완료', () => {
  const fake = fakeSpawn();
  const jobs = createTauricAgentJobs({ spawnFn: fake.spawnFn, root: '/repo', now: () => new Date('2026-12-07T03:00:00Z') });
  const started = jobs.start({ question: 'SK하이닉스 리스크는?', provider: 'gemini', userId: 'u1' });
  assert.equal(started.state, 'RUNNING');
  assert.equal(started.authority.executionAuthority, 'NONE');

  const child = fake.children[0];
  child.out(line({ type: 'agent.started', agent: 'main' }));
  child.out(line({ type: 'tool.called', name: 'calc' }));
  child.out(line({ type: 'turn.completed', answer: 'a', sources: [] }));
  child.err('__RUNNER_RESULT__{"ok":true,"answer":"공급 과잉 리스크","sources":[{"n":1,"tool":"calc"}],"engineElapsedMs":7000,"engine":{"model":"google/gemini-3.5-flash-lite","providerLabel":"gemini"}}\n');
  child.emit('close', 0);

  const job = jobs.get(started.id, 'u1');
  assert.ok(job);
  assert.equal(job!.state, 'COMPLETED');
  assert.equal(job!.answer, '공급 과잉 리스크');
  assert.equal(job!.model, 'google/gemini-3.5-flash-lite');
  assert.equal(job!.durationMs, 7000);
  assert.ok(job!.steps.some((step) => step.label === 'risk' || step.label === 'main 시작'));
  assert.ok(job!.steps.some((step) => step.label === '도구 calc 호출'));
  assert.ok(job!.steps.some((step) => step.kind === 'answered'));
});

test('실행기가 결과를 남기지 않으면 0건이 아니라 FAILED 다', () => {
  const fake = fakeSpawn();
  const jobs = createTauricAgentJobs({ spawnFn: fake.spawnFn, root: '/repo' });
  const started = jobs.start({ question: 'q', userId: 'u1' });
  const child = fake.children[0];
  child.emit('close', 1);
  const job = jobs.get(started.id, 'u1')!;
  assert.equal(job.state, 'FAILED');
  assert.match(job.reason ?? '', /TAURIC_RUNNER_NO_RESULT/u);
  assert.equal(job.answer, null);
});

test('실패 결과는 사유를 보존한다', () => {
  const fake = fakeSpawn();
  const jobs = createTauricAgentJobs({ spawnFn: fake.spawnFn, root: '/repo' });
  const started = jobs.start({ question: 'q', userId: 'u1' });
  const child = fake.children[0];
  child.err('__RUNNER_RESULT__{"ok":false,"code":"TAURIC_PROVIDER_PROMPT_TOO_LARGE"}\n');
  child.emit('close', 1);
  const job = jobs.get(started.id, 'u1')!;
  assert.equal(job.state, 'FAILED');
  assert.equal(job.reason, 'TAURIC_PROVIDER_PROMPT_TOO_LARGE');
});

test('동시 실행 상한과 소유자 격리를 지킨다', () => {
  const fake = fakeSpawn();
  const jobs = createTauricAgentJobs({ spawnFn: fake.spawnFn, root: '/repo', maxRunningPerUser: 1, maxRunningGlobal: 2 });
  const first = jobs.start({ question: 'q1', userId: 'u1' });
  assert.throws(() => jobs.start({ question: 'q2', userId: 'u1' }), (error) => {
    assert.ok(error instanceof TauricAgentJobBusy);
    assert.equal((error as TauricAgentJobBusy).code, 'TAURIC_RESEARCH_ALREADY_RUNNING');
    return true;
  });
  jobs.start({ question: 'q3', userId: 'u2' });
  assert.throws(() => jobs.start({ question: 'q4', userId: 'u3' }), (error) => {
    assert.equal((error as TauricAgentJobBusy).code, 'TAURIC_RESEARCH_BUSY');
    return true;
  });
  assert.equal(jobs.get(first.id, 'u2'), null, '다른 사용자의 잡은 보이지 않는다');
});

test('빈 질문과 500자 초과는 접수하지 않는다', () => {
  const fake = fakeSpawn();
  const jobs = createTauricAgentJobs({ spawnFn: fake.spawnFn, root: '/repo' });
  assert.throws(() => jobs.start({ question: '   ', userId: 'u1' }), /TAURIC_QUESTION_REQUIRED|question is required/u);
  assert.throws(() => jobs.start({ question: 'x'.repeat(501), userId: 'u1' }), /TAURIC_QUESTION_TOO_LONG|too long/u);
});

test('권한 불변식: 잡은 주문·숫자 권한을 갖지 않는다', () => {
  assert.equal(TAURIC_AGENT_JOB_AUTHORITY.executionAuthority, 'NONE');
  assert.equal(TAURIC_AGENT_JOB_AUTHORITY.orderAllowed, false);
  assert.equal(TAURIC_AGENT_JOB_AUTHORITY.numericPerformanceAuthority, false);
  assert.equal(TAURIC_AGENT_JOB_AUTHORITY.researchProposalOnly, true);
});
