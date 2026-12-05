/**
 * receive-loop 테스트 — "느린 작업이 접수 응답을 막지 않는다"를 구조적으로 증명한다.
 *
 * 실제 버그 재현: 수신 루프가 직렬로 handleMessage 를 기다리면, 첫 질문의 느린 답변(최대 90초)
 * 동안 나머지 메시지는 아무 응답도 받지 못한다. 여기서는 핸들러를 일부러 느리게 만들어
 * 접수 응답이 여전히 2초 안에 나가는지, 제어명령이 느린 답변 뒤에 줄 서지 않는지 검증한다.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createReceivePipeline, ACK_SLA_MS } from './receive-loop.mjs';

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** 발송을 기록하는 가짜 텔레그램(ok). */
function recordingSend({ failFirst = 0, throwOn = new Set() } = {}) {
  const sent = [];
  let count = 0;
  const send = async (chatId, text) => {
    count += 1;
    const index = count - 1;
    if (throwOn.has(index)) throw Object.assign(new Error('NETWORK_DOWN'), { code: 'ECONNRESET' });
    const ok = index >= failFirst;
    sent.push({ chatId, text, atMs: Date.now(), ok });
    return { ok, status: ok ? 200 : 0, description: ok ? 'OK' : 'FAILED' };
  };
  return { send, sent };
}

function fakeHandle({ delayMs = 0, reply = '답변', onCall = null } = {}) {
  const calls = [];
  const handle = async (args) => {
    calls.push(args);
    if (onCall) onCall(args);
    if (delayMs > 0) await sleep(delayMs);
    return { kind: 'chat', ok: true, reply, result: { model: 'test-model', taskAlive: true } };
  };
  return { handle, calls };
}

const message = (text, extra = {}) => ({
  updateId: extra.updateId ?? Math.floor(Math.random() * 1e9),
  messageId: 1,
  chatId: '6174128992',
  userId: '6174128992',
  text,
  receivedAtMs: Date.now(),
  ...extra,
});

test('느린 답변(1.2s) 중에도 접수 응답은 2초 안에 나간다', async () => {
  const { send, sent } = recordingSend();
  const { handle } = fakeHandle({ delayMs: 1200, reply: '느린 답변입니다' });
  const latency = [];
  const pipeline = createReceivePipeline({ handle, send, log: (entry) => latency.push(entry), transport: 'test' });

  const result = await pipeline.ingest(message('지금 뭐 하고 있어?'));

  assert.equal(result.mode, 'question');
  await sleep(120);
  assert.equal(sent.length, 1, '접수 응답이 먼저 나가야 한다');
  assert.match(sent[0].text, /접수했습니다/);
  const ackDelay = sent[0].atMs - result.record.tReceived;
  assert.ok(ackDelay < ACK_SLA_MS, `접수 응답이 ${ackDelay}ms (SLA ${ACK_SLA_MS}ms)`);

  await pipeline.drain(5000);
  assert.equal(sent.length, 2, '접수 응답 + 실제 답변 두 번');
  assert.match(sent[1].text, /느린 답변입니다/);
  const entry = latency.find((item) => item.event === 'MSG_LATENCY' && item.answerSent === true);
  assert.ok(entry, '지연 로그가 남아야 한다');
  assert.ok(entry.recvToAckMs < ACK_SLA_MS, 'recvToAckMs 가 SLA 이내');
  assert.ok(entry.recvToFinalMs >= 1000, '최종 응답은 느린 답변 이후');
});

test('ingest 는 느린 핸들러를 기다리지 않는다(수신 루프 비차단)', async () => {
  const { send } = recordingSend();
  const { handle } = fakeHandle({ delayMs: 1500 });
  const pipeline = createReceivePipeline({ handle, send, transport: 'test' });
  const started = Date.now();
  await pipeline.ingest(message('지금 뭐 하고 있어?'));
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 400, `ingest 가 ${elapsed}ms 걸렸다 → 수신 루프가 막힌다`);
});

test('질문 3건을 연속 수신해도 각각 2초 안에 접수 응답이 나간다(답변은 각각 느림)', async () => {
  const { send, sent } = recordingSend();
  const { handle } = fakeHandle({ delayMs: 1500 });
  const pipeline = createReceivePipeline({ handle, send, transport: 'test' });

  const records = [];
  for (const text of ['지금 뭐 해?', '진행 상황 알려줘', '다음 단계가 뭐야']) {
    const result = await pipeline.ingest(message(text));
    records.push(result.record);
  }
  await sleep(400);
  assert.equal(sent.length, 3, '세 건 모두 접수 응답이 나가야 한다');
  for (const [index, record] of records.entries()) {
    const ackMs = sent[index].atMs - record.tReceived;
    assert.ok(ackMs < ACK_SLA_MS, `${index + 1}번째 접수 응답 ${ackMs}ms`);
  }
  await pipeline.drain(8000);
  assert.equal(sent.length, 6, '접수 3 + 답변 3');
  assert.equal(pipeline.stats().sloViolations, 0);
});

test('/status 는 느린 답변으로 가득 찬 풀 뒤에 줄 서지 않는다(즉시 처리)', async () => {
  const { send, sent } = recordingSend();
  const { handle } = fakeHandle({ delayMs: 2000 });
  const pipeline = createReceivePipeline({ handle, send, transport: 'test', maxConcurrent: 1 });

  // 풀을 느린 답변 2건으로 포화시킨다.
  await pipeline.ingest(message('질문 하나?'));
  await pipeline.ingest(message('질문 둘?'));

  const statusMessage = message('/status');
  const started = Date.now();
  await pipeline.ingest(statusMessage);
  await sleep(300);
  const statusSend = sent.find((entry) => /📊|상태/.test(entry.text) || entry.atMs >= started);
  assert.ok(statusSend, '/status 응답이 나가야 한다');
  const latencyMs = statusSend.atMs - statusMessage.receivedAtMs;
  assert.ok(latencyMs < ACK_SLA_MS, `/status 가 ${latencyMs}ms (풀 대기열에 끼면 안 된다)`);
  await pipeline.drain(8000);
});

test('발송이 예외를 던져도 파이프라인은 죽지 않고 실패로 기록한다', async () => {
  const { send } = recordingSend({ throwOn: new Set([0, 1, 2]) });
  const { handle } = fakeHandle({ delayMs: 10 });
  const pipeline = createReceivePipeline({ handle, send, transport: 'test' });

  const first = await pipeline.ingest(message('지금 뭐 해?'));
  const second = await pipeline.ingest(message('차트 먼저 해줘'));
  await pipeline.drain(5000);
  assert.ok(first && second, '발송 실패가 수신을 중단시키면 안 된다');
  assert.ok(pipeline.stats().sendFailures > 0, '발송 실패가 카운트되어야 한다');
});

test('지시는 큐 저장 결과가 곧 접수 응답이다(핸들러가 큐 저장 후 즉시 반환)', async () => {
  const { send, sent } = recordingSend();
  const enqueued = [];
  const handle = async (args) => {
    if (args.mark) args.mark('queued', { seq: 7 });
    enqueued.push({ text: args.text, atMs: Date.now() });
    return { kind: 'queued', ok: true, reply: '📥 접수했습니다. 현재 작업은 중단하지 않습니다.\n• 대기 번호: 1번째 (seq 7)', result: { item: { seq: 7 } } };
  };
  const pipeline = createReceivePipeline({ handle, send, transport: 'test' });
  const target = message('차트 먼저 해줘');
  const result = await pipeline.ingest(target);
  await sleep(150);
  assert.equal(result.mode, 'instruction');
  assert.equal(enqueued.length, 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /seq 7/);
  assert.ok(sent[0].atMs - target.receivedAtMs < ACK_SLA_MS);
  await pipeline.drain(3000);
});
