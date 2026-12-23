/**
 * incident-runbook v1 — 장애 대응 순서를 코드로 고정한다.
 *
 * 이 모듈이 존재하는 이유(실제 사고 패턴):
 * 장애 때 가장 위험한 것은 "확인 없는 재시작"이다. 원인을 모른 채 재시작하면
 * 같은 실패를 반복하고, 진행 중 턴을 SIGKILL 로 끊으면 세션 DB 가 손상된다.
 * 그래서 여기서는 (1) 관측 → (2) 분류 → (3) 안전 정지/재시작 판단 →
 * (4) 격리 → (5) 기록 을 하나의 결정으로 묶고, 파괴적 단계는 확인 없이는
 * 실행 함수가 거부하도록 만든다.
 *
 * 이 모듈은 아무것도 실행하지 않는다. 명령을 *제안*하고, 실행 허가는
 * assertSafeToExecute 가 판정한다. 프로세스 종료/재시작/주문 취소 코드는 없다.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const INCIDENT_RUNBOOK_VERSION = 'incident-runbook-v1';

/** 런북이 다루는 증상. UNKNOWN 은 '조사 전'이지 '정상'이 아니다. */
export const INCIDENT_SYMPTOMS = Object.freeze([
  'RESTART_LOOP',
  'ORDER_FAILURE',
  'TURN_NOT_STOPPING',
  'SERVICE_DOWN',
  'MARKET_DATA_MISSING',
  'TELEGRAM_SILENT',
  'UNKNOWN',
]);

export const INCIDENT_LAYERS = Object.freeze(['GATEWAY', 'APP', 'PROVIDER', 'ORDERS', 'MARKET_DATA', 'UNKNOWN']);

/** 재시작은 최대 1회. 두 번째 재시작 전에 로그에서 원인을 찾는다. */
export const INCIDENT_RESTART_BUDGET = 1;

const STATE_CHECK_STEPS = Object.freeze([
  {
    action: 'read-controller-state',
    command: 'node tools/app-audit/gateway-control/controller.mjs --state-root /var/lib/investment-research-production status --json',
    why: '무엇이 살아있고 무엇이 멈췄는지 확인한다. 확인 없이 재시작하지 않는다.',
    destructive: false,
  },
  {
    action: 'read-service-units',
    command: 'systemctl is-active goose-own-gateway goose-gateway-control-poll goose-gateway-control-dispatch goose-gateway-control-bridge',
    why: '수신기/폴러/디스패처/브리지 중 어느 계층이 죽었는지 분리한다.',
    destructive: false,
  },
]);

const FORBIDDEN_ALWAYS = Object.freeze([
  '원인 확인 없이 systemctl restart 반복',
  '진행 중 턴을 SIGKILL 로 끊고 세션 DB 손상 방치',
  '증거 없이 "일시적"이라고 보고하고 종료',
]);

function toMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function isOlderThan(value, nowMs, limitMs) {
  const ms = toMs(value);
  if (ms == null) return null;
  return nowMs - ms > limitMs;
}

function isNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function unique(list) {
  return [...new Set(list)];
}

const SILENCE_WINDOW_MS = 15 * 60_000;
const TURN_STUCK_WINDOW_MS = 30 * 60_000;

/**
 * 증거를 분류한다. 모든 판단은 "확인된 것"과 "모르는 것"을 분리해 남긴다.
 * 반환값의 unknowns 는 실패가 아니라 '아직 확인하지 않은 입력'이다.
 */
export function classifyIncident(evidence = {}, options = {}) {
  const nowMs = Number.isFinite(options.nowMs) ? Number(options.nowMs) : Date.now();
  const services = evidence.services ?? {};
  const telegram = evidence.telegram ?? {};
  const turn = evidence.turn ?? {};
  const orders = evidence.orders ?? {};
  const marketData = evidence.marketData ?? {};
  const provider = evidence.provider ?? {};

  const unknowns = [];
  if (!Array.isArray(services.inactiveUnits)) unknowns.push('services.inactiveUnits');
  if (!isNumber(telegram.activeReceiverCount)) unknowns.push('telegram.activeReceiverCount');
  if (!isNonEmptyString(telegram.lastOwnReceivedAt)) unknowns.push('telegram.lastOwnReceivedAt');
  if (!isNonEmptyString(turn.state)) unknowns.push('turn.state');
  if (!isNumber(orders.recentAttempts)) unknowns.push('orders.recentAttempts');
  if (!isNonEmptyString(marketData.dataState)) unknowns.push('marketData.dataState');
  if (typeof provider.reachable !== 'boolean') unknowns.push('provider.reachable');

  const signals = [];
  const restartCount = isNumber(services.restartCountLast10m) ? services.restartCountLast10m : null;
  const inactiveUnits = Array.isArray(services.inactiveUnits) ? services.inactiveUnits.filter(isNonEmptyString) : null;
  const telegramSilent =
    telegram.activeReceiverCount === 0 ||
    isOlderThan(telegram.lastOwnReceivedAt, nowMs, SILENCE_WINDOW_MS) === true;
  const turnStuck =
    turn.state === 'stuck' ||
    (turn.state === 'running' &&
      isOlderThan(turn.lastProgressAt, nowMs, TURN_STUCK_WINDOW_MS) === true &&
      turn.pidAlive === true);
  const orderProblem =
    (isNumber(orders.missingOrderIds) && orders.missingOrderIds > 0) ||
    orders.duplicateResendDetected === true ||
    (isNumber(orders.failures) && orders.failures > 0);
  const dataProblem = ['PROVIDER_FAILED', 'INVALID', 'EMPTY', 'STALE'].includes(marketData.dataState);

  if (restartCount != null && restartCount >= 2) signals.push(`restartCountLast10m=${restartCount}`);
  if (inactiveUnits && inactiveUnits.length > 0) signals.push(`inactiveUnits=${inactiveUnits.join(',')}`);
  if (telegramSilent) signals.push('telegramSilent');
  if (turnStuck) signals.push('turnStuck');
  if (orderProblem) signals.push('orderProblem');
  if (dataProblem) signals.push(`marketData=${marketData.dataState}`);
  if (isNonEmptyString(services.lastErrorCode)) signals.push(`lastErrorCode=${services.lastErrorCode}`);

  // 우선순위는 '안전' 순서다. 되돌릴 수 없는 것(재시작 루프/주문)을 먼저 다룬다.
  let symptom = 'UNKNOWN';
  let confidence = 'LOW';
  if (restartCount != null && restartCount >= 2) {
    symptom = 'RESTART_LOOP';
    confidence = 'HIGH';
  } else if (orderProblem) {
    symptom = 'ORDER_FAILURE';
    confidence = isNumber(orders.missingOrderIds) && orders.missingOrderIds > 0 ? 'HIGH' : 'MEDIUM';
  } else if (turnStuck) {
    symptom = 'TURN_NOT_STOPPING';
    confidence = turn.state === 'stuck' ? 'HIGH' : 'MEDIUM';
  } else if (inactiveUnits && inactiveUnits.length > 0) {
    symptom = 'SERVICE_DOWN';
    confidence = 'HIGH';
  } else if (dataProblem) {
    symptom = 'MARKET_DATA_MISSING';
    confidence = marketData.dataState === 'PROVIDER_FAILED' || marketData.dataState === 'INVALID' ? 'HIGH' : 'MEDIUM';
  } else if (telegramSilent) {
    symptom = 'TELEGRAM_SILENT';
    confidence = telegram.activeReceiverCount === 0 ? 'HIGH' : 'MEDIUM';
  }

  return Object.freeze({
    version: INCIDENT_RUNBOOK_VERSION,
    symptom,
    confidence,
    layer: layerFor(symptom, { provider, inactiveUnits }),
    signals,
    unknowns,
    checkedAt: new Date(nowMs).toISOString(),
  });
}

function layerFor(symptom, context) {
  switch (symptom) {
    case 'TELEGRAM_SILENT':
      return 'GATEWAY';
    case 'TURN_NOT_STOPPING':
      return 'APP';
    case 'ORDER_FAILURE':
      return 'ORDERS';
    case 'MARKET_DATA_MISSING':
      // 캔들 판정이 PROVIDER_FAILED 면 프로바이더, EMPTY/STALE 이면 데이터 계층이다.
      return context.provider?.reachable === false ? 'PROVIDER' : 'MARKET_DATA';
    case 'RESTART_LOOP':
      return context.inactiveUnits?.length ? 'GATEWAY' : 'APP';
    case 'SERVICE_DOWN':
      return 'GATEWAY';
    default:
      return 'UNKNOWN';
  }
}

/**
 * 분류 결과 → 실행 계획. 파괴적 단계는 확인(confirmed) 없이는 blocked 로 남는다.
 * 실행 자체는 하지 않는다. 호출자가 assertSafeToExecute 로 허가를 받아야 한다.
 */
export function buildIncidentPlan(classification, options = {}) {
  const confirmed = options.confirmed === true;
  const symptom = classification?.symptom ?? 'UNKNOWN';
  const steps = STATE_CHECK_STEPS.map((step, index) => ({ order: index + 1, blocked: false, requiresConfirmation: false, ...step }));

  const add = (step) => steps.push({ order: steps.length + 1, blocked: Boolean(step.destructive && !confirmed), requiresConfirmation: Boolean(step.destructive), ...step });
  let safeStopFirst = false;
  let restart = { allowed: false, maxAttempts: INCIDENT_RESTART_BUDGET, reason: '원인을 확인하기 전에는 재시작하지 않는다.' };
  const forbidden = [...FORBIDDEN_ALWAYS];
  const isolation = [];

  switch (symptom) {
    case 'RESTART_LOOP':
      safeStopFirst = true;
      add({ action: 'read-unit-journal', command: 'journalctl -u goose-own-gateway -n 50 --no-pager', why: '설정 오류(중복 확장·경로 오류)를 먼저 읽는다. 재시작보다 로그가 먼저다.', destructive: false });
      add({ action: 'stop-control-plane', command: 'node tools/app-audit/gateway-control/controller.mjs stop', why: '루프 중인 작업을 먼저 멈춰 같은 실패의 반복을 끊는다.', destructive: true });
      restart = { allowed: false, maxAttempts: INCIDENT_RESTART_BUDGET, reason: '재시작 루프에서는 재시작이 원인을 숨긴다. 설정 수정 후 1회만 재시작한다.' };
      isolation.push('재시작 루프의 원인은 설정/중복 확장/경로다. provider 로 의심하지 않는다.');
      break;
    case 'ORDER_FAILURE':
      safeStopFirst = true;
      add({ action: 'read-order-ids', command: 'api-server 주문 이력에서 clientOrderId/exchangeOrderId 유무를 확인', why: '주문 id 가 없으면 성공이 아니라 실패다.', destructive: false });
      add({ action: 'stop-new-entries', command: 'node tools/app-audit/gateway-control/controller.mjs stop', why: '실주문이 살아있으면 신규 진입을 먼저 멈춘다.', destructive: true });
      add({ action: 'reconcile-before-any-resend', command: 'GET 으로 주문 상태를 재조회(recovery scan)', why: 'id 없는 주문을 재전송하면 중복 주문이 된다. 재전송 금지.', destructive: false });
      forbidden.push('exchangeOrderId 없이 같은 주문 재전송', '중복 억제 키를 우회한 수동 재주문');
      isolation.push('브로커 응답과 서버 상태를 대조한다. 서버 기록만 믿지 않는다.');
      break;
    case 'TURN_NOT_STOPPING':
      safeStopFirst = true;
      add({ action: 'ask-stop', command: 'node tools/app-audit/gateway-control/controller.mjs ask --text "멈춰"', why: '먼저 협조적 중지. SIGKILL 은 세션 DB 손상 위험이 있다.', destructive: true });
      add({ action: 'inspect-pid', command: 'status 의 state/PID 확인 후 프로세스 트리 확인', why: '협조적 중지가 안 되면 PID 를 직접 확인한다(즉시 kill 아님).', destructive: false });
      forbidden.push('확인 없이 SIGKILL', '턴이 끝나기 전 같은 세션에 새 지시 주입');
      break;
    case 'SERVICE_DOWN':
      add({ action: 'read-unit-journal', command: 'journalctl -u <inactive-unit> -n 50 --no-pager', why: '죽은 이유를 먼저 읽는다.', destructive: false });
      add({ action: 'restart-once-after-cause', command: 'systemctl restart <unit>', why: '원인을 확인한 뒤 최대 1회만 재시작한다.', destructive: true });
      restart = {
        allowed: confirmed,
        maxAttempts: INCIDENT_RESTART_BUDGET,
        reason: '원인 확인 후 1회. 두 번째 재시작 전에 로그에서 원인을 찾는다.',
      };
      isolation.push('단일 수신자 확인: 같은 텔레그램 봇을 소비하는 수신기가 하나만 active 여야 한다(409 Conflict 방지).');
      break;
    case 'MARKET_DATA_MISSING':
      add({ action: 'isolate-provider-vs-empty', command: 'GET /api/crypto/futures/candles 등으로 응답 확인 후 dataState 확인', why: 'PROVIDER_FAILED(응답 없음)와 EMPTY(정상 응답 0건)를 구분한다.', destructive: false });
      add({ action: 'check-provider-status', command: 'provider status 엔드포인트/공식 공지 확인', why: '프로바이더 장애면 우리 코드를 고치지 않는다.', destructive: false });
      add({ action: 'mark-stale-and-block-signals', command: 'dataState 를 근거로 신규 신호를 보류하고 지연 표시', why: '오래된 캔들로 신호를 만들지 않는다.', destructive: false });
      isolation.push('프로바이더 실패를 0건으로 보고하지 않는다. 캔들 판정은 market-data-pipeline v1 을 따른다.');
      break;
    case 'TELEGRAM_SILENT':
      add({ action: 'check-single-consumer', command: 'systemctl is-active goose-own-gateway goose-gateway-control-poll', why: '409 Conflict 는 소비자가 두 개일 때 발생한다. 하나만 active 인지 확인한다.', destructive: false });
      add({ action: 'read-gateway-tail', command: 'tail -5 /root/qa-staging/data/gw-control-logs/own-gateway.log', why: 'OWN_RECEIVED 로그 유무로 수신 자체가 안 되는지 확인한다.', destructive: false });
      add({
        action: 'restart-receiver-as-last-resort',
        command: 'systemctl restart goose-own-gateway',
        why: '재시작은 마지막 수단이다. 수신기가 하나뿐임을 확인한 뒤에만.',
        destructive: true,
      });
      restart = { allowed: confirmed, maxAttempts: INCIDENT_RESTART_BUDGET, reason: '수신기 단일 소비자 확인 후 1회. 반복 재시작 금지.' };
      isolation.push('무응답이 앱 로직인지 수신기인지 분리: OWN_RECEIVED 가 없으면 수신기, 있는데 답이 없으면 앱.');
      break;
    default:
      add({ action: 'collect-evidence', command: 'status --json + 최근 로그 50줄 + 마지막 주문/캔들 상태', why: '증상이 확인되지 않았다. 추측으로 조치하지 않는다.', destructive: false });
      break;
  }

  steps.push({
    order: steps.length + 1,
    action: 'record-incident',
    command: 'node tools/app-audit/gateway-control/incident-runbook-cli.mjs record --file <evidence.json>',
    why: '원인·영향 범위·복구 시각·재발 방지 1줄을 append-only 로 남긴다.',
    destructive: false,
    blocked: false,
    requiresConfirmation: false,
  });

  const pendingConfirmation = steps.some((step) => step.blocked);
  return Object.freeze({
    version: INCIDENT_RUNBOOK_VERSION,
    symptom,
    confidence: classification?.confidence ?? 'LOW',
    layer: classification?.layer ?? 'UNKNOWN',
    safeStopFirst,
    restart,
    steps: Object.freeze(steps),
    forbidden: Object.freeze(unique(forbidden)),
    isolation: Object.freeze(isolation),
    unknowns: Object.freeze([...(classification?.unknowns ?? [])]),
    nextAction: pendingConfirmation ? 'REQUIRES_OPERATOR_CONFIRMATION' : 'READ_ONLY_STEPS_READY',
    plannedAt: classification?.checkedAt ?? new Date().toISOString(),
  });
}

/**
 * 파괴적 단계 실행 허가. 확인이 없으면 던진다 — 자동화가 실수로 재시작/정지하지
 * 못하게 하는 것이 목적이다.
 */
export function assertSafeToExecute(step, options = {}) {
  if (!step || typeof step !== 'object') throw new Error('INCIDENT_STEP_REQUIRED');
  if (step.destructive !== true) return true;
  if (options.confirmed !== true) {
    const error = new Error(`INCIDENT_CONFIRMATION_REQUIRED:${step.action ?? 'unknown'}`);
    error.code = 'INCIDENT_CONFIRMATION_REQUIRED';
    throw error;
  }
  if (options.allowedActions && !options.allowedActions.includes(step.action)) {
    const error = new Error(`INCIDENT_ACTION_NOT_ALLOWED:${step.action}`);
    error.code = 'INCIDENT_ACTION_NOT_ALLOWED';
    throw error;
  }
  return true;
}

const REDACT_KEY_PATTERN = /(token|secret|password|passwd|api[_-]?key|private[_-]?key|chat[_-]?id|authorization|cookie)/i;

/** 증거에 토큰/키/chat_id 가 섞여 들어와도 원장에 남기지 않는다. */
export function redactIncidentEvidence(value, depth = 0) {
  if (depth > 6) return '[DEPTH_LIMIT]';
  if (Array.isArray(value)) return value.map((item) => redactIncidentEvidence(item, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = REDACT_KEY_PATTERN.test(key) ? '[REDACTED]' : redactIncidentEvidence(item, depth + 1);
    }
    return out;
  }
  return value;
}

/**
 * 사후 기록. append-only JSONL 한 줄 = 한 사건.
 * 파일 경로는 호출자가 정한다(테스트는 임시 경로, 운영은 상태 루트).
 */
export function appendIncidentRecord(filePath, input = {}, options = {}) {
  if (!isNonEmptyString(filePath)) throw new Error('INCIDENT_RECORD_PATH_REQUIRED');
  const nowMs = Number.isFinite(options.nowMs) ? Number(options.nowMs) : Date.now();
  const id = isNonEmptyString(options.id) ? options.id : `incident-${new Date(nowMs).toISOString()}-${Math.random().toString(36).slice(2, 8)}`;
  const record = {
    version: INCIDENT_RUNBOOK_VERSION,
    id,
    recordedAt: new Date(nowMs).toISOString(),
    symptom: input.plan?.symptom ?? input.classification?.symptom ?? 'UNKNOWN',
    layer: input.plan?.layer ?? input.classification?.layer ?? 'UNKNOWN',
    confidence: input.plan?.confidence ?? input.classification?.confidence ?? 'LOW',
    signals: [...(input.classification?.signals ?? [])],
    unknowns: [...(input.classification?.unknowns ?? input.plan?.unknowns ?? [])],
    actionsTaken: Array.isArray(input.actionsTaken) ? [...input.actionsTaken] : [],
    recoveryAt: isNonEmptyString(input.recoveryAt) ? input.recoveryAt : null,
    prevention: isNonEmptyString(input.prevention) ? input.prevention : null,
    evidence: redactIncidentEvidence(input.evidence ?? {}),
  };
  // append-only: 기존 내용을 절대 덮어쓰지 않는다.
  appendJsonLine(filePath, record);
  return record;
}

function appendJsonLine(filePath, record) {
  mkdirSync(dirname(filePath), { recursive: true });
  appendFileSync(filePath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', flag: 'a' });
}

export function readIncidentRecords(filePath) {
  if (!existsSync(filePath)) return [];
  return readFileSync(filePath, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}
