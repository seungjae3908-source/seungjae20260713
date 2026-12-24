import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, utimes, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { decideOpsAlertsV1, opsTelegramConfigV1, runOpsWatchdogV1, sendOpsTelegramV1 } from '../src/ops-watchdog-v1.mjs';

const TOKEN = '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const ENV = { RESEARCH_OPS_TELEGRAM_BOT_TOKEN: TOKEN, RESEARCH_OPS_TELEGRAM_CHAT_ID: '-1001234567' };
const TARGETS = [
  { id: 'job', label: '조합 연구', kind: 'FILE', path: 'latest/job.json', maxAgeMs: 30 * 60_000 },
  { id: 'svc', label: '검색기', kind: 'HTTP', url: 'http://127.0.0.1:1/health', maxAgeMs: 30 * 60_000 },
];

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'ops-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'latest'), { recursive: true });
  await writeFile(join(root, 'latest', 'job.json'), '{}');
  return root;
}

function fetcher({ healthy = true, sent }) {
  return async (url, init) => {
    if (String(url).startsWith('https://api.telegram.org/')) { sent.push(JSON.parse(init.body).text); return { ok: true, status: 200, json: async () => ({ ok: true }) }; }
    if (!healthy) throw new Error('ECONNREFUSED');
    return { ok: true, status: 200, json: async () => ({ ok: true, ageMs: 60_000 }) };
  };
}

test('alert once on failure, remind after 6h, announce recovery; never leak the token', async (t) => {
  const root = await setup(t);
  const sent = [];
  const at = (h) => new Date(Date.UTC(2026, 9, 17, h)).toISOString();
  await utimes(join(root, 'latest', 'job.json'), new Date(Date.UTC(2026, 9, 17, 0)), new Date(Date.UTC(2026, 9, 17, 0)));
  const ok = await runOpsWatchdogV1({ stateRoot: root, targets: TARGETS, env: ENV, fetchImpl: fetcher({ sent }), now: () => new Date(Date.UTC(2026, 9, 17, 0, 10)).toISOString() });
  assert.equal(ok.healthy, 2);
  assert.equal(sent.length, 0);
  const stale = await runOpsWatchdogV1({ stateRoot: root, targets: TARGETS, env: ENV, fetchImpl: fetcher({ sent }), now: () => at(2) });
  assert.deepEqual(stale.problems, ['job']);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /멈춤 감지: 조합 연구/u);
  await runOpsWatchdogV1({ stateRoot: root, targets: TARGETS, env: ENV, fetchImpl: fetcher({ sent }), now: () => at(3) });
  assert.equal(sent.length, 1, 'no repeat within the reminder window');
  await runOpsWatchdogV1({ stateRoot: root, targets: TARGETS, env: ENV, fetchImpl: fetcher({ sent }), now: () => at(9) });
  assert.equal(sent.length, 2);
  assert.match(sent[1], /계속 멈춤/u);
  await utimes(join(root, 'latest', 'job.json'), new Date(Date.UTC(2026, 9, 17, 10)), new Date(Date.UTC(2026, 9, 17, 10)));
  await runOpsWatchdogV1({ stateRoot: root, targets: TARGETS, env: ENV, fetchImpl: fetcher({ sent }), now: () => new Date(Date.UTC(2026, 9, 17, 10, 5)).toISOString() });
  assert.match(sent[2], /복구: 조합 연구/u);
  const stored = await readFile(join(root, 'latest', 'ops-watchdog-v1.json'), 'utf8');
  assert.ok(!stored.includes(TOKEN));
});

test('a local service that never answered is treated as not on this host; one that disappears alerts', () => {
  const nowMs = Date.UTC(2026, 9, 17);
  const down = [{ id: 'svc', label: '검색기', kind: 'HTTP', status: 'DOWN', ageMs: null }];
  const first = decideOpsAlertsV1({ previous: {}, observed: down, nowMs });
  assert.equal(first.messages.length, 0);
  const seen = decideOpsAlertsV1({ previous: {}, observed: [{ ...down[0], status: 'OK' }], nowMs });
  const lost = decideOpsAlertsV1({ previous: seen.next, observed: down, nowMs: nowMs + 60_000 });
  assert.equal(lost.messages.length, 1);
  assert.match(lost.messages[0].text, /응답 없음/u);
});

test('without a configured channel the state is still written and marked', async (t) => {
  const root = await setup(t);
  await utimes(join(root, 'latest', 'job.json'), new Date(0), new Date(0));
  const result = await runOpsWatchdogV1({ stateRoot: root, targets: TARGETS.slice(0, 1), env: {}, fetchImpl: fetcher({ sent: [] }) });
  assert.equal(result.alertChannel, 'NOT_CONFIGURED');
  assert.deepEqual(result.delivery, ['ALERT_CHANNEL_NOT_CONFIGURED']);
  assert.equal(opsTelegramConfigV1({ RESEARCH_OPS_TELEGRAM_BOT_TOKEN: 'bad', RESEARCH_OPS_TELEGRAM_CHAT_ID: '1' }), null);
});

test('a failed Telegram delivery is retried on the next run', async (t) => {
  const root = await setup(t);
  await utimes(join(root, 'latest', 'job.json'), new Date(0), new Date(0));
  const failing = async (url) => { if (String(url).includes('telegram')) return { ok: false, status: 502 }; return { ok: true, status: 200, json: async () => ({}) }; };
  const first = await runOpsWatchdogV1({ stateRoot: root, targets: TARGETS.slice(0, 1), env: ENV, fetchImpl: failing });
  assert.deepEqual(first.delivery, ['OPS_TELEGRAM_HTTP_502']);
  const sent = [];
  const second = await runOpsWatchdogV1({ stateRoot: root, targets: TARGETS.slice(0, 1), env: ENV, fetchImpl: fetcher({ sent }) });
  assert.equal(second.delivery[0], 'SENT');
  assert.equal(sent.length, 1);
});

test('ops Telegram send widens the IPv6/IPv4 race budget and names network failures', async () => {
  const { getDefaultAutoSelectFamilyAttemptTimeout } = await import('node:net');
  const config = { token: TOKEN, chatId: '-1001234567' };
  await sendOpsTelegramV1(config, 'x', async () => ({ ok: true }));
  assert.ok(getDefaultAutoSelectFamilyAttemptTimeout() >= 2_500);
  const timeout = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('t'), { code: 'ETIMEDOUT' }) });
  await assert.rejects(sendOpsTelegramV1(config, 'x', async () => { throw timeout; }), /^Error: OPS_TELEGRAM_NETWORK_ETIMEDOUT$/);
  await assert.rejects(sendOpsTelegramV1(config, 'x', async () => { throw new TypeError('fetch failed'); }), /OPS_TELEGRAM_NETWORK_FAILED/);
});

test('ops Telegram send times out a hung request and rejects a 2xx whose body says ok:false', async () => {
  const config = { token: TOKEN, chatId: '-1001234567' };
  await assert.rejects(sendOpsTelegramV1(config, 'x', (url, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  }), { timeoutMs: 20 }), /^Error: OPS_TELEGRAM_NETWORK_TIMEOUT$/);
  await assert.rejects(sendOpsTelegramV1(config, 'x', async () => ({ ok: true, status: 200, json: async () => ({ ok: false, error_code: 400, description: 'Bad Request: chat not found' }) })),
    /^Error: OPS_TELEGRAM_API_NOT_OK_400$/);
  assert.equal(await sendOpsTelegramV1(config, 'x', async () => ({ ok: true, status: 200, json: async () => ({ ok: true, result: {} }) })), true);
});

test('an HTTP target reporting snapshotAgeMs/snapshotFresh (signal scanner /health) is seen as stale, not OK', async (t) => {
  const root = await setup(t);
  const sent = [];
  const target = { id: 'signal-scanner', label: '신호 검색기(5분)', kind: 'HTTP', url: 'http://127.0.0.1:8790/health', maxAgeMs: 30 * 60_000 };
  const scanner = (body, status = 200) => async (url, init) => {
    if (String(url).startsWith('https://api.telegram.org/')) { sent.push(JSON.parse(init.body).text); return { ok: true, status: 200, json: async () => ({ ok: true }) }; }
    return { ok: status < 400, status, json: async () => body };
  };
  const fresh = await runOpsWatchdogV1({ stateRoot: root, targets: [target], env: ENV, fetchImpl: scanner({ status: 'ok', snapshotAgeMs: 120_000, snapshotFresh: true }) });
  assert.equal(fresh.healthy, 1);
  const stale = await runOpsWatchdogV1({ stateRoot: root, targets: [target], env: ENV, fetchImpl: scanner({ status: 'ok', snapshotAgeMs: 50 * 60_000, snapshotFresh: false }) });
  assert.equal(stale.healthy, 0);
  assert.deepEqual(stale.late, ['signal-scanner']);
  assert.equal(stale.targets[0].status, 'STALE');
  assert.equal(stale.targets[0].ageMs, 50 * 60_000);
  const flagged = await runOpsWatchdogV1({ stateRoot: root, targets: [target], env: ENV, fetchImpl: scanner({ status: 'ok', snapshotFresh: false }) });
  assert.equal(flagged.targets[0].status, 'STALE', 'the service\'s own freshness flag is trusted even without an age');
  const unavailable = await runOpsWatchdogV1({ stateRoot: root, targets: [target], env: ENV, fetchImpl: scanner({ error: 'SNAPSHOT_STALE', snapshotAgeMs: 40 * 60_000 }, 503) });
  assert.equal(unavailable.targets[0].status, 'STALE', '503 with an age is stale data, not a dead service');
});

test('an outcome target distinguishes a job that ran and failed from one that is late; both recover', async (t) => {
  const root = await setup(t);
  const sent = [];
  const target = { id: 'collector', label: '수집기', kind: 'OUTCOME', path: 'latest/collector.json', maxAgeMs: 60 * 60_000,
    failedWhen: (value) => value.status === 'partial_failure' };
  const at = (h, m = 0) => new Date(Date.UTC(2026, 9, 18, h, m)).toISOString();
  const write = (status, hour) => writeFile(join(root, 'latest', 'collector.json'), JSON.stringify({ status, generatedAt: Date.UTC(2026, 9, 18, hour) }));
  await write('complete', 0);
  const ok = await runOpsWatchdogV1({ stateRoot: root, targets: [target], env: ENV, fetchImpl: fetcher({ sent }), now: () => at(0, 10) });
  assert.equal(ok.targets[0].status, 'OK');
  assert.deepEqual(ok.failed, []);
  // Ran at 01:00 and failed: FAILED right away, even though the file is fresh.
  await write('partial_failure', 1);
  const failed = await runOpsWatchdogV1({ stateRoot: root, targets: [target], env: ENV, fetchImpl: fetcher({ sent }), now: () => at(1, 10) });
  assert.equal(failed.targets[0].status, 'FAILED');
  assert.deepEqual(failed.failed, ['collector']);
  assert.deepEqual(failed.late, []);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /실패 감지: 수집기 — 마지막 실행 결과 partial_failure/u);
  // Then it stopped running altogether: late is a different alert, not a reminder.
  const late = await runOpsWatchdogV1({ stateRoot: root, targets: [target], env: ENV, fetchImpl: fetcher({ sent }), now: () => at(3) });
  assert.equal(late.targets[0].status, 'FAILED', 'a failed result stays FAILED until a new run is recorded');
  await write('complete', 3);
  const recovered = await runOpsWatchdogV1({ stateRoot: root, targets: [target], env: ENV, fetchImpl: fetcher({ sent }), now: () => at(3, 5) });
  assert.equal(recovered.targets[0].status, 'OK');
  assert.match(sent.at(-1), /복구: 수집기/u);
  // No run for three hours: STALE (late), reported apart from failed.
  const stale = await runOpsWatchdogV1({ stateRoot: root, targets: [target], env: ENV, fetchImpl: fetcher({ sent }), now: () => at(6, 30) });
  assert.equal(stale.targets[0].status, 'STALE');
  assert.deepEqual(stale.late, ['collector']);
  assert.deepEqual(stale.failed, []);
  assert.match(sent.at(-1), /멈춤 감지: 수집기 — 마지막 성공/u);
  // A corrupt result file is an ERROR, not OK and not a crash.
  await writeFile(join(root, 'latest', 'collector.json'), '{not json');
  const broken = await runOpsWatchdogV1({ stateRoot: root, targets: [target], env: ENV, fetchImpl: fetcher({ sent }), now: () => at(6, 40) });
  assert.equal(broken.targets[0].status, 'ERROR');
});

test('late turning into failed (or back) is announced as a new alert, not swallowed by the reminder window', () => {
  const nowMs = Date.UTC(2026, 9, 18);
  const row = { id: 'c', label: '수집기', kind: 'OUTCOME', status: 'STALE', ageMs: 4 * 3_600_000 };
  const first = decideOpsAlertsV1({ previous: {}, observed: [row], nowMs });
  assert.equal(first.messages[0].kind, 'ALERT');
  const failed = decideOpsAlertsV1({ previous: first.next, observed: [{ ...row, status: 'FAILED', detail: 'failed_closed', ageMs: 60_000 }], nowMs: nowMs + 600_000 });
  assert.equal(failed.messages.length, 1);
  assert.equal(failed.messages[0].kind, 'ALERT');
  assert.match(failed.messages[0].text, /실패 감지/u);
  const same = decideOpsAlertsV1({ previous: failed.next, observed: [{ ...row, status: 'FAILED', detail: 'failed_closed', ageMs: 60_000 }], nowMs: nowMs + 1_200_000 });
  assert.equal(same.messages.length, 0, 'still failing inside the reminder window: quiet');
});

test('the production target list watches the collector, the AI coordinator outcome and the self-update, failing on their failure statuses', async () => {
  const { OPS_WATCH_TARGETS_V1 } = await import('../src/ops-watchdog-v1.mjs');
  const byId = Object.fromEntries(OPS_WATCH_TARGETS_V1.map((row) => [row.id, row]));
  for (const id of ['temporal-evidence', 'ai-coordinator', 'self-update', 'closed-loop']) assert.ok(byId[id], `${id} watched`);
  assert.equal(byId['ai-coordinator'].failedWhen({ exitCode: 1, status: 'FAILED_CLOSED' }), true);
  assert.equal(byId['ai-coordinator'].failedWhen({ exitCode: 75, status: 'WAITING_OR_PARTIAL_AI' }), false, 'waiting is not failure');
  assert.equal(byId['temporal-evidence'].failedWhen({ status: 'partial_failure' }), true);
  assert.equal(byId['temporal-evidence'].failedWhen({ status: 'deferred_busy' }), false);
  assert.equal(byId['self-update'].failedWhen({ status: 'VALIDATION_FAILED' }), true);
  assert.equal(byId['self-update'].failedWhen({ status: 'NO_RESEARCH_CHANGE' }), false);
});

test('a fresh scanner snapshot whose current page is held on data errors is a data hold, not 멈춤', async (t) => {
  const root = await setup(t);
  const sent = [];
  const target = { id: 'signal-scanner', label: '신호 검색기(5분)', kind: 'HTTP', url: 'http://127.0.0.1:8790/health', maxAgeMs: 30 * 60_000 };
  const health = (overrides = {}) => ({
    ok: true, snapshotReady: true, snapshotAgeMs: 86_000, snapshotTimestampFresh: true,
    snapshotCurrentPageSourceReady: false, snapshotFresh: false, ...overrides,
  });
  const scanner = (body, status = 200) => async (url, init) => {
    if (String(url).startsWith('https://api.telegram.org/')) { sent.push(JSON.parse(init.body).text); return { ok: true, status: 200, json: async () => ({ ok: true }) }; }
    return { ok: status < 400, status, json: async () => body };
  };
  const at = (minutesFromStart) => new Date(Date.UTC(2026, 11, 24, 6, 0) + minutesFromStart * 60_000).toISOString();
  const observedAt = async (minutesFromStart, body = health(), status = 200) => runOpsWatchdogV1({
    stateRoot: root, targets: [target], env: ENV, fetchImpl: scanner(body, status), now: () => at(minutesFromStart),
  });
  // Fresh snapshot (86s old) with a held current page: the scanner is running.
  const held = await observedAt(0);
  assert.equal(held.targets[0].status, 'BLOCKED');
  assert.equal(held.targets[0].detail, 'CURRENT_PAGE_DATA_BLOCKED');
  assert.equal(held.healthy, 0);
  assert.deepEqual(held.blocked, ['signal-scanner']);
  assert.deepEqual(held.late, [], 'a held page is not a late job');
  assert.equal(sent.length, 0, 'no 멈춤 alarm while the snapshot is fresh');
  // A short hold stays quiet; a multi-hour hold sends one accurate notice.
  assert.equal((await observedAt(20)).alerts.length, 0);
  const longHold = await observedAt(200);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /데이터 보류: 신호 검색기\(5분\)/u);
  assert.match(sent[0], /신선/u);
  assert.ok(!/멈춤|계속 멈춤/u.test(sent[0]), 'the message must not claim the scanner stopped');
  assert.equal((await observedAt(260)).alerts.length, 0, 'no repeat inside the reminder window');
  assert.equal((await observedAt(600)).alerts.length, 1, 'a still-held page reminds after the reminder window');
  // Back to OK: recovery is announced once.
  const recovered = await observedAt(610, health({ snapshotCurrentPageSourceReady: true, snapshotFresh: true }));
  assert.equal(recovered.targets[0].status, 'OK');
  assert.equal(sent.length, 3);
  assert.match(sent.at(-1), /복구: 신호 검색기\(5분\)/u);
  // A genuinely old snapshot still alarms as 멈춤, even when the page is held.
  const old = await observedAt(620, health({ snapshotAgeMs: 50 * 60_000 }));
  assert.equal(old.targets[0].status, 'STALE');
  assert.deepEqual(old.late, ['signal-scanner']);
  assert.equal(sent.length, 4);
  assert.match(sent.at(-1), /멈춤 감지: 신호 검색기\(5분\)/u);
  // A snapshot whose own timestamp is old is stale, not a page hold.
  const oldStamp = await observedAt(630, health({ snapshotTimestampFresh: false }));
  assert.equal(oldStamp.targets[0].status, 'STALE');
});
