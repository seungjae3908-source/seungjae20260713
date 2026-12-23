#!/usr/bin/env node
/**
 * incident-runbook-cli.mjs — 장애 런북 진단/계획/기록 CLI.
 *
 * 사용:
 *   node tools/app-audit/gateway-control/incident-runbook-cli.mjs diagnose [--json] [--evidence file.json]
 *   node tools/app-audit/gateway-control/incident-runbook-cli.mjs plan --evidence file.json [--confirmed] [--json]
 *   node tools/app-audit/gateway-control/incident-runbook-cli.mjs record --evidence file.json --out incidents.jsonl \
 *        [--actions a,b] [--recovery-at ISO] [--prevention "한 줄"]
 *
 * 원칙:
 *   - diagnose 는 읽기 전용이다(systemctl is-active, controller status, 로그 tail).
 *   - 이 CLI 는 stop/restart/주문취소를 **실행하지 않는다**. 계획만 제시한다.
 *     파괴 단계는 `--confirmed` + 별도 승인 절차를 거쳐 사람이 수행한다.
 *   - 확인하지 못한 값은 0/false 로 채우지 않고 null 로 남겨 UNKNOWN 으로 분류되게 한다.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  appendIncidentRecord,
  buildIncidentPlan,
  classifyIncident,
} from './incident-runbook.mjs';

const UNITS = [
  'goose-own-gateway',
  'goose-gateway-control-poll',
  'goose-gateway-control-dispatch',
  'goose-gateway-control-bridge',
];
const DEFAULT_LOG = '/root/qa-staging/data/gw-control-logs/own-gateway.log';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    json: { type: 'boolean', default: false },
    evidence: { type: 'string' },
    out: { type: 'string' },
    confirmed: { type: 'boolean', default: false },
    actions: { type: 'string' },
    'recovery-at': { type: 'string' },
    prevention: { type: 'string' },
    'state-root': { type: 'string', default: '/var/lib/investment-research-production' },
    log: { type: 'string', default: DEFAULT_LOG },
    execute: { type: 'boolean', default: false },
  },
});
const command = positionals[0] ?? 'diagnose';

if (values.execute) {
  console.error('이 CLI 는 stop/restart/주문취소를 실행하지 않습니다. 계획을 출력하고, 실행은 사람이 승인 후 직접 합니다.');
  process.exit(2);
}

function run(commandName, args, timeout = 20_000) {
  const result = spawnSync(commandName, args, { encoding: 'utf8', timeout });
  return { status: result.status, stdout: (result.stdout ?? '').trim(), stderr: (result.stderr ?? '').trim() };
}

/** 읽기 전용 관측. 확인 못한 값은 null 로 둔다. */
function collectEvidence() {
  const unitStates = {};
  const inactiveUnits = [];
  for (const unit of UNITS) {
    const result = run('systemctl', ['is-active', unit], 5_000);
    const state = result.stdout.split('\n')[0] || 'unknown';
    unitStates[unit] = state;
    if (state !== 'active') inactiveUnits.push(unit);
  }

  let services = { inactiveUnits, unitStates, restartCountLast10m: null, lastErrorCode: null };
  let turn = { state: null, pidAlive: null, lastProgressAt: null };
  const status = run(process.execPath, [resolve(import.meta.dirname, 'controller.mjs'), '--state-root', values['state-root'], 'status', '--json'], 30_000);
  if (status.status === 0 && status.stdout) {
    try {
      const parsed = JSON.parse(status.stdout.slice(status.stdout.indexOf('{')));
      services = {
        ...services,
        lastErrorCode: typeof parsed.lastErrorCode === 'string' ? parsed.lastErrorCode : null,
      };
      if (typeof parsed.state === 'string') turn = { ...turn, state: parsed.state };
      if (typeof parsed.pid === 'number') turn = { ...turn, pidAlive: true };
    } catch {
      // 상태 JSON 을 해석하지 못하면 추측하지 않는다.
    }
  }

  let telegram = { activeReceiverCount: null, lastOwnReceivedAt: null };
  try {
    const lines = readFileSync(values.log, 'utf8').split('\n').slice(-200);
    // 로그에 OWN_RECEIVED 가 있다고 '방금 받았다'고 주장하지 않는다.
    // 줄에서 실제 시각을 파싱할 수 있을 때만 마지막 수신 시각으로 인정한다.
    const timestamps = lines
      .filter((line) => line.includes('OWN_RECEIVED'))
      .map((line) => line.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})/)?.[0] ?? null)
      .filter((value) => value != null)
      .map((value) => ({ value, ms: Date.parse(value) }))
      .filter((entry) => Number.isFinite(entry.ms))
      .sort((left, right) => left.ms - right.ms);
    telegram = {
      activeReceiverCount: unitStates[UNITS[0]] === 'active' ? 1 : 0,
      lastOwnReceivedAt: timestamps.at(-1)?.value ?? null,
    };
  } catch {
    // 로그가 없으면 수신 여부를 확인할 수 없다(null 유지).
  }

  return {
    services,
    turn,
    telegram,
    orders: { recentAttempts: null, failures: null, missingOrderIds: null, duplicateResendDetected: null },
    marketData: { dataState: null, lastSuccessAt: null },
    provider: { reachable: null },
  };
}

function mergeEvidence(base, override) {
  const merged = { ...base };
  for (const [key, value] of Object.entries(override ?? {})) {
    merged[key] = value && typeof value === 'object' && !Array.isArray(value) ? { ...(base[key] ?? {}), ...value } : value;
  }
  return merged;
}

function loadEvidence() {
  let external = {};
  if (values.evidence) {
    const raw = readFileSync(values.evidence, 'utf8').trim();
    if (!raw) {
      console.error(`증거 파일이 비어 있습니다: ${values.evidence}`);
      process.exit(2);
    }
    try {
      external = JSON.parse(raw);
    } catch (error) {
      console.error(`증거 파일을 JSON 으로 해석하지 못했습니다: ${values.evidence} (${error.message})`);
      process.exit(2);
    }
  }
  return command === 'diagnose' ? mergeEvidence(collectEvidence(), external) : external;
}

function formatPlan(plan) {
  const lines = [];
  lines.push(`증상: ${plan.symptom} (신뢰도 ${plan.confidence}, 계층 ${plan.layer})`);
  lines.push(`안전 정지 우선: ${plan.safeStopFirst ? '예' : '아니오'} / 재시작 허가: ${plan.restart.allowed ? '예' : '아니오(최대 ' + plan.restart.maxAttempts + '회)'}`);
  lines.push(`재시작 판단: ${plan.restart.reason}`);
  lines.push('단계:');
  for (const step of plan.steps) {
    lines.push(`  ${step.order}. [${step.blocked ? '잠김' : step.destructive ? '파괴' : '읽기'}] ${step.action} — ${step.why}`);
    if (step.command) lines.push(`     $ ${step.command}`);
  }
  if (plan.isolation.length > 0) {
    lines.push('격리:');
    for (const item of plan.isolation) lines.push(`  - ${item}`);
  }
  if (plan.unknowns.length > 0) lines.push(`미확인: ${plan.unknowns.join(', ')}`);
  lines.push(`다음: ${plan.nextAction}`);
  return lines.join('\n');
}

if (command === 'diagnose' || command === 'plan') {
  const evidence = loadEvidence();
  const classification = classifyIncident(evidence);
  const plan = buildIncidentPlan(classification, { confirmed: values.confirmed });
  if (values.json) {
    console.log(JSON.stringify({ classification, plan }, null, 2));
  } else {
    console.log(formatPlan(plan));
  }
  process.exit(0);
}

if (command === 'record') {
  if (!values.out) {
    console.error('--out <incidents.jsonl> 가 필요합니다.');
    process.exit(2);
  }
  const evidence = loadEvidence();
  const classification = classifyIncident(evidence);
  const plan = buildIncidentPlan(classification, { confirmed: values.confirmed });
  const record = appendIncidentRecord(values.out, {
    classification,
    plan,
    evidence,
    actionsTaken: values.actions ? values.actions.split(',').map((item) => item.trim()).filter(Boolean) : [],
    recoveryAt: values['recovery-at'],
    prevention: values.prevention,
  });
  console.log(JSON.stringify(record, null, 2));
  process.exit(0);
}

console.error(`알 수 없는 명령: ${command} (diagnose|plan|record)`);
process.exit(2);
