import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  INCIDENT_RESTART_BUDGET,
  INCIDENT_RUNBOOK_VERSION,
  appendIncidentRecord,
  assertSafeToExecute,
  buildIncidentPlan,
  classifyIncident,
  readIncidentRecords,
  redactIncidentEvidence,
} from './incident-runbook.mjs';

const NOW = Date.parse('2026-12-07T01:30:00.000Z');

function planFor(evidence, options = {}) {
  const classification = classifyIncident(evidence, { nowMs: NOW });
  return { classification, plan: buildIncidentPlan(classification, options) };
}

test('텔레그램 무응답: 수신기가 0개면 GATEWAY 로 분류하고 재시작을 허가하지 않는다', () => {
  const { classification, plan } = planFor({ telegram: { activeReceiverCount: 0 } });

  assert.equal(classification.version, INCIDENT_RUNBOOK_VERSION);
  assert.equal(classification.symptom, 'TELEGRAM_SILENT');
  assert.equal(classification.layer, 'GATEWAY');
  assert.equal(classification.confidence, 'HIGH');
  assert.ok(plan.steps.some((step) => step.action === 'check-single-consumer'));
  assert.ok(plan.steps.some((step) => step.action === 'read-gateway-tail'));
  assert.equal(plan.restart.allowed, false, '확인 없이 재시작하면 안 된다');
  assert.equal(plan.restart.maxAttempts, INCIDENT_RESTART_BUDGET);
  assert.ok(plan.forbidden.some((item) => item.includes('SIGKILL')));
  assert.equal(plan.steps[0].destructive, false, '항상 상태 확인이 먼저다');
});

test('텔레그램 침묵은 마지막 수신 시각으로도 판정하되 신뢰도를 낮춘다', () => {
  const stale = planFor({ telegram: { activeReceiverCount: 1, lastOwnReceivedAt: '2026-12-07T01:00:00.000Z' } });
  assert.equal(stale.classification.symptom, 'TELEGRAM_SILENT');
  assert.equal(stale.classification.confidence, 'MEDIUM');

  const fresh = planFor({ telegram: { activeReceiverCount: 1, lastOwnReceivedAt: '2026-12-07T01:29:00.000Z' } });
  assert.notEqual(fresh.classification.symptom, 'TELEGRAM_SILENT', '방금 수신했다면 침묵이 아니다');
});

test('턴이 안 멈추면 안전 정지를 먼저 요구하고 확인 전 파괴 단계를 차단한다', () => {
  const { classification, plan } = planFor(
    { turn: { state: 'running', lastProgressAt: '2026-12-07T00:10:00.000Z', pidAlive: true } },
    { confirmed: false },
  );

  assert.equal(classification.symptom, 'TURN_NOT_STOPPING');
  assert.equal(classification.layer, 'APP');
  assert.equal(plan.safeStopFirst, true);
  const stop = plan.steps.find((step) => step.action === 'ask-stop');
  assert.ok(stop);
  assert.equal(stop.destructive, true);
  assert.equal(stop.blocked, true, '확인 없이는 실행 단계가 잠겨 있어야 한다');
  assert.equal(plan.nextAction, 'REQUIRES_OPERATOR_CONFIRMATION');

  const confirmed = buildIncidentPlan(classification, { confirmed: true });
  assert.equal(confirmed.steps.find((step) => step.action === 'ask-stop').blocked, false);
  assert.equal(confirmed.nextAction, 'READ_ONLY_STEPS_READY');
});

test('주문 실패: id 없는 주문의 재전송을 금지하고 브로커 상태 대조를 먼저 둔다', () => {
  const { classification, plan } = planFor({ orders: { recentAttempts: 3, failures: 1, missingOrderIds: 1 } });

  assert.equal(classification.symptom, 'ORDER_FAILURE');
  assert.equal(classification.layer, 'ORDERS');
  assert.equal(plan.safeStopFirst, true);
  assert.ok(plan.steps.some((step) => step.action === 'read-order-ids'));
  assert.ok(plan.steps.some((step) => step.action === 'reconcile-before-any-resend'));
  assert.ok(plan.forbidden.some((item) => item.includes('재전송')));
  assert.ok(!plan.steps.some((step) => /POST\b/.test(step.command ?? '')), '주문을 새로 보내는 단계는 계획에 없어야 한다');
});

test('시세 없음: PROVIDER_FAILED 는 프로바이더, EMPTY 는 데이터 계층으로 격리한다', () => {
  const failed = planFor({ marketData: { dataState: 'PROVIDER_FAILED' }, provider: { name: 'upbit', reachable: false } });
  assert.equal(failed.classification.symptom, 'MARKET_DATA_MISSING');
  assert.equal(failed.classification.layer, 'PROVIDER');
  assert.ok(failed.plan.steps.some((step) => step.action === 'isolate-provider-vs-empty'));

  const empty = planFor({ marketData: { dataState: 'EMPTY' }, provider: { name: 'upbit', reachable: true } });
  assert.equal(empty.classification.layer, 'MARKET_DATA');
  assert.match(empty.plan.isolation.join(' '), /0건으로 보고하지 않는다/);

  const stale = planFor({ marketData: { dataState: 'STALE' } });
  assert.equal(stale.classification.symptom, 'MARKET_DATA_MISSING');
  assert.ok(stale.plan.steps.some((step) => step.action === 'mark-stale-and-block-signals'));
});

test('재시작 루프: 확인을 받아도 재시작을 허가하지 않고 로그를 먼저 읽게 한다', () => {
  const { classification, plan } = planFor({ services: { restartCountLast10m: 3 } }, { confirmed: true });

  assert.equal(classification.symptom, 'RESTART_LOOP');
  assert.equal(classification.confidence, 'HIGH');
  assert.equal(plan.restart.allowed, false);
  assert.match(plan.restart.reason, /재시작이 원인을 숨긴다/);
  const actions = plan.steps.map((step) => step.action);
  assert.ok(actions.indexOf('read-unit-journal') < actions.indexOf('stop-control-plane'), '로그 확인이 정지보다 먼저다');
});

test('증상 미확인: 추측하지 않고 확인 항목만 남긴다', () => {
  const { classification, plan } = planFor({});

  assert.equal(classification.symptom, 'UNKNOWN');
  assert.equal(classification.confidence, 'LOW');
  assert.equal(classification.layer, 'UNKNOWN');
  assert.ok(classification.unknowns.includes('telegram.activeReceiverCount'));
  assert.ok(plan.steps.every((step) => step.destructive === false), '모르면 파괴 단계를 만들지 않는다');
  assert.equal(plan.nextAction, 'READ_ONLY_STEPS_READY');
});

test('실행 허가: 파괴 단계는 확인 없이 거부하고 허용 목록 밖 동작도 거부한다', () => {
  const destructive = { action: 'stop-control-plane', destructive: true };
  assert.throws(() => assertSafeToExecute(destructive), /INCIDENT_CONFIRMATION_REQUIRED/);
  assert.equal(assertSafeToExecute(destructive, { confirmed: true }), true);
  assert.throws(
    () => assertSafeToExecute(destructive, { confirmed: true, allowedActions: ['ask-stop'] }),
    /INCIDENT_ACTION_NOT_ALLOWED/,
  );
  assert.equal(assertSafeToExecute({ action: 'read-controller-state', destructive: false }), true);
});

test('기록: append-only 로 남기고 토큰·chat_id 는 마스킹하며 순서를 보존한다', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'incident-runbook-'));
  const file = join(dir, 'incidents.jsonl');
  try {
    const first = appendIncidentRecord(
      file,
      {
        classification: { symptom: 'TELEGRAM_SILENT', layer: 'GATEWAY', confidence: 'HIGH', signals: ['telegramSilent'], unknowns: [] },
        evidence: { telegram: { activeReceiverCount: 0, token: 'abcdef', chat_id: '-100123' } },
        actionsTaken: ['read-controller-state'],
        recoveryAt: '2026-12-07T01:35:00.000Z',
        prevention: '수신기 단일 소비자 테스트 추가',
      },
      { nowMs: NOW, id: 'incident-1' },
    );
    appendIncidentRecord(file, { classification: { symptom: 'UNKNOWN' } }, { nowMs: NOW + 1000, id: 'incident-2' });

    assert.equal(first.version, INCIDENT_RUNBOOK_VERSION);
    assert.equal(first.recordedAt, '2026-12-07T01:30:00.000Z');
    assert.equal(first.evidence.telegram.token, '[REDACTED]');
    assert.equal(first.evidence.telegram.chat_id, '[REDACTED]');
    assert.equal(first.evidence.telegram.activeReceiverCount, 0, '숫자 0 은 마스킹하지 않는다');

    const records = readIncidentRecords(file);
    assert.equal(records.length, 2);
    assert.equal(records[0].id, 'incident-1');
    assert.equal(records[1].id, 'incident-2');
    assert.equal(records[1].symptom, 'UNKNOWN');

    const lines = (await readFile(file, 'utf8')).trim().split('\n');
    assert.equal(lines.length, 2, '기존 줄을 덮어쓰지 않는다');
    assert.equal(redactIncidentEvidence({ apiKey: 'x', nested: { secret: 'y' } }).nested.secret, '[REDACTED]');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const CLI = fileURLToPath(new URL('./incident-runbook-cli.mjs', import.meta.url));

test('CLI: 실행 플래그를 거부하고, 증거 파일로 확인 전 잠긴 계획을 출력한다', async () => {
  const refused = spawnSync(process.execPath, [CLI, 'plan', '--execute'], { encoding: 'utf8' });
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /실행하지 않습니다/);

  const dir = await mkdtemp(join(tmpdir(), 'incident-cli-'));
  const file = join(dir, 'evidence.json');
  try {
    await writeFile(
      file,
      JSON.stringify({ turn: { state: 'running', lastProgressAt: '2026-12-07T00:10:00.000Z', pidAlive: true } }),
      'utf8',
    );
    const planned = spawnSync(process.execPath, [CLI, 'plan', '--evidence', file, '--json'], { encoding: 'utf8' });
    assert.equal(planned.status, 0, planned.stderr);
    const body = JSON.parse(planned.stdout);
    assert.equal(body.classification.symptom, 'TURN_NOT_STOPPING');
    assert.equal(body.plan.nextAction, 'REQUIRES_OPERATOR_CONFIRMATION');
    assert.ok(body.plan.steps.some((step) => step.action === 'ask-stop' && step.blocked === true));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
