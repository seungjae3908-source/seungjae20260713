/** commands 단위 테스트 — "응답만 하고 실제로 중단하지 않는" 동작을 구조적으로 차단. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCommand, isAllowedIdentity, handleMessage } from './commands.mjs';

const ALLOWED = { allowedUserIds: ['6174128992'], allowedChatIds: [] };

function fakeDeps(overrides = {}) {
  const calls = { stop: 0, status: 0, resume: 0, switchGoal: 0, chat: 0, enqueue: 0, log: [] };
  const deps = {
    ...ALLOWED,
    log: (entry) => { calls.log.push(entry); },
    stop: async () => {
      calls.stop += 1;
      return { ok: true, state: 'STOPPED', stopSeq: 1, targets: [{ pid: 100 }, { pid: 101 }], terminated: [{ pid: 100, comm: 'node' }, { pid: 101, comm: 'bash' }], survived: [], skippedProtected: [{ pid: 400616 }], docker: [], verification: { allGone: true } };
    },
    status: async () => {
      calls.status += 1;
      return { state: 'STOPPED', stateLabel: '중단됨', task: { taskId: 'T1', goal: 'g', model: 'deepseek-flash', sessionId: 's' }, processes: { taskPids: [], services: {}, gateway: null }, docker: { available: false, containers: [] }, checkpoint: { found: true, phase: 'TEST', status: 'STOPPED', updatedAtIso: 'x' }, stop: null, queue: { total: 1, open: 0, done: 1, blocked: 0 } };
    },
    resume: async () => {
      calls.resume += 1;
      return { ok: true, reason: 'RESUME_STARTED', pid: 555, pgid: 555, taskId: 'T1', phase: 'TEST' };
    },
    isBusy: async () => false,
    enqueue: async ({ text, kind = 'chat' }) => {
      calls.enqueue += 1;
      return { ok: true, duplicate: false, item: { id: 'I-1', seq: 1, kind, text }, position: 1, pendingCount: 1 };
    },
    chat: async ({ text }) => {
      calls.chat += 1;
      return { ok: true, reply: `작업은 계속 진행 중입니다. 질문: ${text}`, model: 'gemini-test', taskAlive: true };
    },
    switchGoal: async ({ goal }) => {
      calls.switchGoal += 1;
      return { ok: true, goal, taskId: 'GOAL-1', pid: 777, pgid: 777, previousStopped: true, previousTaskId: 'T1', previousVerification: { allGone: true } };
    },
    ...overrides,
  };
  return { deps, calls };
}

test('명령 파싱: /stop /status /resume + 한글 별칭, 그 외는 goal', () => {
  assert.equal(parseCommand('/stop').kind, 'stop');
  assert.equal(parseCommand('  /STATUS ').kind, 'status');
  assert.equal(parseCommand('/resume').kind, 'resume');
  assert.equal(parseCommand('/정지').kind, 'stop');
  assert.equal(parseCommand('상태').kind, 'status');
  assert.equal(parseCommand('차트 멀티 레이아웃 고쳐줘').kind, 'chat');
  assert.equal(parseCommand('/new 차트 멀티 레이아웃').kind, 'newgoal');
  assert.equal(parseCommand('새 작업: 리서치 화면').kind, 'newgoal');
  assert.equal(parseCommand('   ').kind, 'empty');
  assert.equal(parseCommand('/stop now').arg, 'now');
});

test('/stop 은 반드시 실제 stop() 을 호출하고, 그 검증 결과(PID)를 응답에 넣는다', async () => {
  const { deps, calls } = fakeDeps();
  const result = await handleMessage({ text: '/stop', userId: '6174128992', chatId: '1', deps });
  assert.equal(calls.stop, 1, '실제 중단 함수가 호출되어야 한다');
  assert.equal(result.ok, true);
  assert.match(result.reply, /pid 100/);
  assert.match(result.reply, /pid 101/);
  assert.match(result.reply, /STOPPED/);
  assert.match(result.reply, /자동 재개 차단/);
});

test('/stop 이 실패하면 성공 문구를 만들지 않는다', async () => {
  const { deps } = fakeDeps({
    stop: async () => ({ ok: false, state: 'STOPPED', stopSeq: 2, targets: [{ pid: 1 }], terminated: [], survived: [{ pid: 999, comm: 'node' }], docker: [], verification: { allGone: false } }),
  });
  const result = await handleMessage({ text: '/stop', userId: '6174128992', chatId: '1', deps });
  assert.equal(result.ok, false);
  assert.match(result.reply, /멈추지 못했습니다/);
  assert.match(result.reply, /살아남은 PID: pid 999/);
});

test('허용 목록에 없는 사용자의 명령은 실행되지 않는다', async () => {
  const { deps, calls } = fakeDeps();
  const result = await handleMessage({ text: '/stop', userId: '111', chatId: '222', deps });
  assert.equal(result.kind, 'denied');
  assert.equal(calls.stop, 0);
  assert.match(result.reply, /권한이 없습니다/);
});

test('/status 는 실제 status() 를 호출해 요약을 돌려준다', async () => {
  const { deps, calls } = fakeDeps();
  const result = await handleMessage({ text: '/status', userId: '6174128992', chatId: '1', deps });
  assert.equal(calls.status, 1);
  assert.equal(result.result.state, 'STOPPED');
});

test('/resume 중복 호출은 안전하게 거부된다', async () => {
  const { deps } = fakeDeps({
    resume: async () => ({ ok: false, reason: 'DUPLICATE_RESUME', pid: 1234 }),
  });
  const result = await handleMessage({ text: '/resume', userId: '6174128992', chatId: '1', deps });
  assert.equal(result.ok, false);
  assert.match(result.reply, /이미 실행 중/);
  assert.match(result.reply, /중복 실행하지 않았습니다/);
});

test('/resume 은 체크포인트 단계와 PID 를 응답에 담는다', async () => {
  const { deps } = fakeDeps();
  const result = await handleMessage({ text: '/resume', userId: '6174128992', chatId: '1', deps });
  assert.equal(result.ok, true);
  assert.match(result.reply, /PID: 555/);
  assert.match(result.reply, /TEST/);
  assert.match(result.reply, /다시 실행하지 않습니다/);
});

test('새 목표는 switchGoal 로 라우팅되고 기존 작업 중단 여부를 보고한다', async () => {
  const { deps, calls } = fakeDeps();
  const result = await handleMessage({ text: '/new AI 차트 재연결 기능 구현해줘', userId: '6174128992', chatId: '1', deps });
  assert.equal(calls.switchGoal, 1);
  assert.equal(result.kind, 'newgoal');
  assert.match(result.reply, /기존 작업/);
  assert.match(result.reply, /PID: 777/);
});

test('일반 질문은 작업을 중단하지 않고 대화 경로로만 간다', async () => {
  const { deps, calls } = fakeDeps();
  const result = await handleMessage({ text: '지금 어디까지 했어?', userId: '6174128992', chatId: '1', deps });
  assert.equal(calls.chat, 1, '대화 경로 호출');
  assert.equal(calls.switchGoal, 0, '작업 전환이 일어나면 안 된다');
  assert.equal(calls.stop, 0, '작업 중단이 일어나면 안 된다');
  assert.equal(result.kind, 'chat');
  assert.match(result.reply, /작업은 계속 진행 중/);
});

test('/new 없이 보낸 작업 지시는 즉시 실행도, 즉시 답변도 아니라 "대기열 접수"로 처리된다', async () => {
  const { deps, calls } = fakeDeps();
  const result = await handleMessage({ text: 'AI 차트 재연결 구현해줘', userId: '6174128992', chatId: '1', deps });
  assert.equal(calls.switchGoal, 0, '명령 접두사 없이 기존 작업을 갈아치우면 안 된다');
  assert.equal(calls.enqueue, 1, '지시는 유실되지 않게 큐에 먼저 저장한다');
  assert.equal(calls.chat, 0, '지시를 잡담 답변으로 소비하면 안 된다');
  assert.equal(result.kind, 'queued');
  assert.match(result.reply, /접수했습니다/);
});

test('이전 작업 자식이 살아 있으면 새 목표를 시작하지 않는다', async () => {
  const { deps } = fakeDeps({
    switchGoal: async () => ({ ok: false, reason: 'PREVIOUS_CHILDREN_ALIVE', previousStopped: true, previousTaskId: 'T1', previousVerification: { allGone: false } }),
  });
  const result = await handleMessage({ text: '새 작업', userId: '6174128992', chatId: '1', deps });
  assert.equal(result.ok, false);
  assert.match(result.reply, /잔여 프로세스 있음/);
  assert.match(result.reply, /새 작업 시작 실패/);
});

test('허용 목록이 비어 있으면 모든 명령이 기본 거부된다(fail-closed)', () => {
  assert.equal(isAllowedIdentity({ userId: '1', chatId: '2' }, {}).allowed, false);
  assert.equal(isAllowedIdentity({ userId: '1' }, { allowedUserIds: ['1'] }).allowed, true);
});


test('작업 중 일반 메시지는 즉시 접수 응답 + 대기열 저장(작업 중단 없음)', async () => {
  const { deps, calls } = fakeDeps({ isBusy: async () => true });
  const result = await handleMessage({ text: '차트 먼저 하는 게 어때?', userId: '6174128992', chatId: '1', deps });
  assert.equal(calls.enqueue, 1, '대기열에 저장되어야 한다');
  assert.equal(calls.chat, 0, '즉시 답변 경로로 가지 않는다(작업 방해 금지)');
  assert.equal(calls.stop, 0, '작업 중단 금지');
  assert.equal(result.kind, 'queued');
  assert.match(result.reply, /접수했습니다/);
  assert.match(result.reply, /중단하지 않습니다/);
  assert.match(result.reply, /대기 번호: 1번째/);
});

test('작업 중 중복 지시는 중복 실행하지 않는다', async () => {
  const { deps } = fakeDeps({
    isBusy: async () => true,
    enqueue: async () => ({ ok: true, duplicate: true, item: { id: 'I-1', seq: 1, text: '차트 먼저 해줘' }, position: 1 }),
  });
  const result = await handleMessage({ text: '차트 먼저 해줘', userId: '6174128992', chatId: '1', deps });
  assert.equal(result.kind, 'queued-duplicate');
  assert.match(result.reply, /이미 접수된 동일 지시/);
});

test('작업 중이 아니면 대화는 즉시 답변된다(대기열에 쌓지 않음)', async () => {
  const { deps, calls } = fakeDeps({ isBusy: async () => false });
  const result = await handleMessage({ text: '지금 상태?', userId: '6174128992', chatId: '1', deps });
  assert.equal(calls.enqueue, 0);
  assert.equal(calls.chat, 1);
  assert.equal(result.kind, 'chat');
});

test('/stop 과 /status 는 작업 중에도 즉시 실행된다(대기열 우회)', async () => {
  const { deps, calls } = fakeDeps({ isBusy: async () => true });
  const stop = await handleMessage({ text: '/stop', userId: '6174128992', chatId: '1', deps });
  const status = await handleMessage({ text: '/status', userId: '6174128992', chatId: '1', deps });
  assert.equal(calls.stop, 1);
  assert.equal(calls.status, 1);
  assert.equal(calls.enqueue, 0);
  assert.equal(stop.kind, 'stop');
  assert.equal(status.kind, 'status');
});


test('의도 분류: 질문은 답변, 지시는 대기열(작업 중에도 질문은 답을 받는다)', async () => {
  const questions = ['지금 뭐 하고 있어?', '진행 상황 알려줘', '왜 멈췄어?', '다음 단계가 뭐야', '지금 상태?'];
  // '우선순위를 차트로 바꿔줘' 는 요구 3(자연어 우선순위 변경)에 따라 전환으로 처리된다 → 아래 별도 테스트.
  const instructions = ['차트 먼저 하는 게 어때?', 'P2-LIVE-STREAM-RECONNECT 먼저 해줘', '그 부분 수정해줘', '백테스트 타임아웃 처리 구현해'];
  for (const text of questions) {
    const { deps, calls } = fakeDeps({ isBusy: async () => true });
    const result = await handleMessage({ text, userId: '6174128992', chatId: '1', deps });
    assert.equal(calls.chat, 1, `질문은 답변되어야 한다: ${text}`);
    assert.equal(calls.enqueue, 0, `질문을 대기열에 넣으면 답을 못 받는다: ${text}`);
    assert.equal(result.kind, 'chat');
  }
  for (const text of instructions) {
    const { deps, calls } = fakeDeps({ isBusy: async () => true });
    const result = await handleMessage({ text, userId: '6174128992', chatId: '1', deps });
    assert.equal(calls.enqueue, 1, `지시는 대기열에 저장되어야 한다: ${text}`);
    assert.equal(calls.chat, 0, `지시를 잡담으로 소비하면 안 된다: ${text}`);
    assert.equal(calls.stop, 0);
    assert.equal(result.kind, 'queued');
  }
});

test('지시 접수 응답은 디스패처/작업 완료를 기다리지 않는다(핸들러가 즉시 반환)', async () => {
  const slowChat = async () => { await new Promise((done) => setTimeout(done, 5000)); return { ok: true, reply: 'late' }; };
  const { deps } = fakeDeps({ isBusy: async () => true, chat: slowChat });
  const started = Date.now();
  const result = await handleMessage({ text: '차트 먼저 해줘', userId: '6174128992', chatId: '1', deps });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `접수 응답이 느린 작업에 끌려가면 안 된다(${elapsed}ms)`);
  assert.equal(result.kind, 'queued');
});

test('"이어서 해" 위임 응답은 새로 시작한 것처럼 말하지 않는다', async () => {
  const { formatResumeReply } = await import('./commands.mjs');
  const text = formatResumeReply({ ok: true, reason: 'RESUME_DELEGATED_TO_SESSION', sessionId: '20261206_1', delegated: true });
  assert.match(text, /맡겼습니다/u);
  assert.match(text, /20261206_1/u);
  assert.doesNotMatch(text, /이어서 시작했습니다/u);
});
