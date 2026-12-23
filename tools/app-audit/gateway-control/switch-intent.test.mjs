/**
 * switch-intent.test.mjs — 요구 1(/stop@bot 파싱) + 요구 3(자연어 우선순위 변경) + 우선순위 순서 검증.
 *
 * 실제 사용자 문장을 그대로 넣어 "접두 키워드 없이" 동작하는지 확인한다.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { detectSwitchIntent, parseCommand, handleMessage } from './commands.mjs';

function fakeDeps({ isBusy = async () => true, pending = [] } = {}) {
  const calls = { stop: 0, status: 0, resume: 0, chat: 0, enqueue: 0, switchGoal: 0, resumePrevious: 0, log: [] };
  const deps = {
    allowedUserIds: ['6174128992'],
    allowedChatIds: [],
    stop: async () => { calls.stop += 1; return { ok: true, state: 'STOPPED', stopSeq: 1, targets: [], terminated: [], survived: [], verification: { allGone: true } }; },
    status: async () => { calls.status += 1; return { state: 'RUNNING', stateLabel: '실행 중', task: { taskId: 'T1', phase: 'TEST' }, queue: { total: 1, open: 1, done: 0, blocked: 0 } }; },
    resume: async () => { calls.resume += 1; return { ok: true, pid: 123, taskId: 'T1', phase: 'TEST' }; },
    resumePrevious: async () => { calls.resumePrevious += 1; return { ok: true, pid: 789, taskId: 'T1', phase: 'PATCH' }; },
    switchGoal: async (args) => {
      calls.switchGoal += 1;
      calls.lastSwitch = args;
      return { ok: true, taskId: 'GOAL-2', goal: args.goal, pid: 456, pgid: 456, previousStopped: true, previousTaskId: 'T1', previousVerification: { allGone: true }, preservedCheckpointPath: '/x/control/preserved/app-dev.checkpoint.suspend.json' };
    },
    enqueue: async ({ text, kind }) => {
      calls.enqueue += 1;
      return { ok: true, duplicate: false, position: 1, item: { seq: 7, text, kind } };
    },
    goalForOrdinal: async (ordinal) => {
      const item = pending[Number(ordinal) - 1];
      return typeof item === 'string' ? item : (item?.text ?? null);
    },
    chat: async () => { calls.chat += 1; return { ok: true, reply: '답변', taskAlive: true, model: 'test' }; },
    isBusy,
    formatStatus: () => 'status',
    log: async (entry) => { calls.log.push(entry); },
  };
  return { deps, calls };
}

test('그룹 채팅의 /stop@봇이름 도 stop 으로 파싱된다(요구 1-3)', () => {
  for (const text of ['/stop@seungjae_goose_assistant_bot', '/stop@jisik_signal_bot now', '/중단@some_bot']) {
    const parsed = parseCommand(text);
    assert.equal(parsed.kind, 'stop', `파싱 실패: ${text}`);
  }
  // 일반 문장의 @ 는 건드리지 않는다.
  assert.equal(parseCommand('user@example.com 으로 보내줘').kind, 'chat');
});

test('자연어 우선순위 변경 문장 5종을 모두 전환으로 감지한다(접두 키워드 불필요)', () => {
  const sentences = [
    '2번 작업을 먼저 해.',
    '지금 작업 중단하고 AI 연구센터부터 만들어.',
    '이건 나중에 하고 차트 오류부터 고쳐.',
    '현재 작업 보류하고 이걸 우선해.',
    '다른 작업보다 이걸 먼저 처리해.',
  ];
  for (const text of sentences) {
    const intent = detectSwitchIntent(text);
    assert.equal(intent.isSwitch, true, `전환으로 감지되지 않음: ${text}`);
  }
});

test('순번만 말한 전환은 대기 지시에서 목표를 찾고, 못 찾으면 작업을 건드리지 않고 되묻는다', async () => {
  {
    const { deps, calls } = fakeDeps({ pending: ['AI 연구센터 모듈 구현', '차트 오류 수정'] });
    const result = await handleMessage({ text: '2번 작업을 먼저 해', userId: '6174128992', chatId: '1', deps });
    assert.equal(calls.switchGoal, 1);
    assert.equal(result.kind, 'switch');
    assert.equal(calls.lastSwitch.goal, '차트 오류 수정');
    assert.equal(calls.lastSwitch.mode, 'suspend');
  }
  {
    const { deps, calls } = fakeDeps({ pending: [] });
    const result = await handleMessage({ text: '2번 작업을 먼저 해', userId: '6174128992', chatId: '1', deps });
    assert.equal(calls.switchGoal, 0, '목표를 모르면 추측해서 전환하면 안 된다');
    assert.equal(result.kind, 'switch-unresolved');
    assert.match(result.reply, /확정하지 못했습니다/);
  }
});

test('작업 중 전환 문장은 보류(suspend) 모드로 switchGoal 을 호출하고 검증 결과를 보고한다', async () => {
  const { deps, calls } = fakeDeps({ isBusy: async () => true });
  const result = await handleMessage({ text: '지금 작업 중단하고 AI 연구센터부터 만들어', userId: '6174128992', chatId: '1', deps });
  assert.equal(calls.switchGoal, 1);
  assert.equal(calls.enqueue, 0, '실행 중 작업이 있으면 큐에 넣지 않고 즉시 전환한다');
  assert.match(calls.lastSwitch.goal, /AI 연구센터/u);
  assert.match(result.reply, /보류했습니다/);
  assert.match(result.reply, /전 프로세스 종료/);
});

test('실행 중 작업이 없으면 새 프로세스를 만들지 않고 FIFO 대기열에 우선 실행으로 넣는다', async () => {
  const { deps, calls } = fakeDeps({ isBusy: async () => false });
  const result = await handleMessage({ text: '차트 오류부터 고쳐', userId: '6174128992', chatId: '1', deps });
  assert.equal(calls.switchGoal, 0);
  assert.equal(calls.enqueue, 1);
  assert.equal(result.kind, 'queued');
});

test('우선순위: /stop 과 /resume 은 전환/지시/질문보다 먼저 처리된다', async () => {
  for (const [text, key] of [['/stop', 'stop'], ['/resume', 'resume']]) {
    const { deps, calls } = fakeDeps({ isBusy: async () => true });
    await handleMessage({ text, userId: '6174128992', chatId: '1', deps });
    assert.equal(calls[key], 1, `${text} 는 즉시 실행되어야 한다`);
    assert.equal(calls.enqueue, 0);
    assert.equal(calls.switchGoal, 0);
    assert.equal(calls.chat, 0);
  }
});

test('전환 의도가 없는 지시/질문은 기존 동작을 유지한다', async () => {
  {
    const { deps, calls } = fakeDeps({ isBusy: async () => true });
    const result = await handleMessage({ text: '백테스트 타임아웃 처리 구현해', userId: '6174128992', chatId: '1', deps });
    assert.equal(calls.enqueue, 1);
    assert.equal(result.kind, 'queued');
  }
  {
    const { deps, calls } = fakeDeps({ isBusy: async () => true });
    const result = await handleMessage({ text: '지금 뭐 하고 있어?', userId: '6174128992', chatId: '1', deps });
    assert.equal(calls.chat, 1);
    assert.equal(calls.switchGoal, 0);
    assert.equal(result.kind, 'chat');
  }
});

test('"이전 작업 이어서 해" 는 보류 체크포인트 재개 경로(resumePrevious)로 간다', async () => {
  for (const text of ['이전 작업 이어서 해', '보류한 작업 재개해줘', '아까 하던 작업 계속 진행해']) {
    const { deps, calls } = fakeDeps({ isBusy: async () => false });
    const result = await handleMessage({ text, userId: '6174128992', chatId: '1', deps });
    assert.equal(calls.resumePrevious, 1, `재개 경로로 가지 않음: ${text}`);
    assert.equal(calls.chat, 0);
    assert.equal(result.kind, 'resume');
  }
});
