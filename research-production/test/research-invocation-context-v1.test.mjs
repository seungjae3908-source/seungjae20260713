import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import {
  INVOCATION_MODES,
  normalizeInvocationMode,
  readAncestorComms,
  resolveInvocationContext,
} from '../src/research-invocation-context-v1.mjs';
import {
  preflightResearchAiReview,
  runResearchAiReviewScan,
} from '../src/research-ai-review-worker.mjs';
import { preflightResearchVideoDiscovery } from '../src/research-video-discovery-worker.mjs';

const SHA = 'a'.repeat(40);
const fakePreflight = (root) => async ({ researchSha }) => ({
  stateRoot: resolve(root),
  researchSha: String(researchSha).toLowerCase(),
});

test('declared mode is recorded but never counted as an observed scheduled run', () => {
  for (const mode of INVOCATION_MODES) {
    const context = resolveInvocationContext({ env: { RESEARCH_AI_INVOCATION_MODE: mode.toLowerCase() }, ancestorComms: ['bash'] });
    assert.equal(context.mode, mode);
    assert.equal(context.scheduledInvocationObserved, false, `${mode} 선언만으로 스케줄 실행을 주장하지 않는다`);
    assert.equal(context.invocationDetectionSource, 'ENV_DECLARED');
  }
  assert.equal(normalizeInvocationMode('nonsense'), null);
});

test('an unknown declared mode falls through to process ancestry instead of guessing MANUAL', () => {
  const context = resolveInvocationContext({ env: { RESEARCH_AI_INVOCATION_MODE: 'crontab-ish' }, ancestorComms: ['cron', 'bash'] });
  assert.equal(context.mode, 'CRON');
  assert.equal(context.scheduledInvocationObserved, true);
  assert.equal(context.invocationDetectionSource, 'PROCESS_ANCESTRY');
});

test('cron ancestry is reported as CRON with scheduledInvocationObserved=true', () => {
  for (const comm of ['cron', 'CRON', 'crond', 'anacron', 'atd']) {
    const context = resolveInvocationContext({ env: {}, ancestorComms: ['node', 'bash', 'flock', comm] });
    assert.equal(context.mode, 'CRON', `${comm} 부모 계보는 CRON`);
    assert.equal(context.scheduledInvocationObserved, true);
  }
});

test('systemd ancestry is reported as SYSTEMD_TIMER and interactive ancestry stays MANUAL', () => {
  const systemd = resolveInvocationContext({ env: {}, ancestorComms: ['node', 'systemd'] });
  assert.equal(systemd.mode, 'SYSTEMD_TIMER');
  assert.equal(systemd.scheduledInvocationObserved, true);

  const interactive = resolveInvocationContext({ env: {}, ancestorComms: ['node', 'bash', 'tmux', 'sshd'] });
  assert.equal(interactive.mode, 'MANUAL');
  assert.equal(interactive.scheduledInvocationObserved, false);
});

test('unreadable /proc ancestry fails closed to MANUAL with source UNAVAILABLE', () => {
  const context = resolveInvocationContext({ env: {}, ancestorComms: [] });
  assert.equal(context.mode, 'MANUAL');
  assert.equal(context.scheduledInvocationObserved, false);
  assert.equal(context.invocationDetectionSource, 'UNAVAILABLE');

  const comms = readAncestorComms({
    ppid: 4242,
    limit: 4,
    readFile: () => { throw new Error('ENOENT: /proc unavailable'); },
  });
  assert.deepEqual(comms, []);
});

test('readAncestorComms walks parents in order and stops at init', () => {
  const files = new Map([
    ['/proc/900/comm', 'node\n'],
    ['/proc/900/stat', '900 (node) S 800 900 900 0 -1\n'],
    ['/proc/800/comm', 'bash\n'],
    ['/proc/800/stat', '800 (bash) S 700 800 800 0 -1\n'],
    ['/proc/700/comm', 'cron\n'],
    ['/proc/700/stat', '700 (cron) S 1 700 700 0 -1\n'],
  ]);
  const comms = readAncestorComms({ ppid: 900, limit: 8, readFile: (path) => {
    if (!files.has(path)) throw new Error('ENOENT');
    return files.get(path);
  } });
  assert.deepEqual(comms, ['node', 'bash', 'cron']);
});

test('ai-review scan records CRON when the parent chain contains cron', async () => {
  const root = await mkdtemp(join(tmpdir(), 'research-ai-invocation-'));
  try {
    const env = {
      RESEARCH_AI_FREE_TIER_CONFIRMED: 'true',
      AI_CHAT_PROVIDER: 'gemini',
      GEMINI_API_KEY: 'TEST_ONLY_KEY',
      GEMINI_MODEL: 'gemini-3.5-flash-lite',
    };
    const result = await runResearchAiReviewScan({
      repoRoot: '/TEST_ONLY/repo',
      stateRoot: root,
      researchSha: SHA,
      env,
      verifyGitHead: false,
      preflight: fakePreflight(root),
      ancestorComms: ['node', 'bash', 'flock', 'cron'],
    });
    assert.equal(result.status, 'NO_NEW_EVIDENCE', '학습 사이클 증거가 없으면 리뷰 없이 종료한다');
    assert.equal(result.providerNetworkCalls, 0, '증거가 없으므로 네트워크 호출은 0건');
    assert.equal(result.invocationMode, 'CRON');
    assert.equal(result.scheduledInvocationObserved, true);
    assert.equal(result.invocationDetectionSource, 'PROCESS_ANCESTRY');
    assert.equal(result.safety.paidFallback, false);

    const saved = JSON.parse(await readFile(join(root, 'ai-review', 'latest.json'), 'utf8'));
    assert.equal(saved.invocationMode, 'CRON', 'latest.json 도 실제 실행 출처를 기록한다');
    assert.equal(saved.scheduledInvocationObserved, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('an unapproved free model still fails closed as WAITING_FOR_FREE_AI and records the cron source', async () => {
  const root = await mkdtemp(join(tmpdir(), 'research-ai-unapproved-'));
  try {
    const result = await runResearchAiReviewScan({
      repoRoot: '/TEST_ONLY/repo',
      stateRoot: root,
      researchSha: SHA,
      env: {
        RESEARCH_AI_FREE_TIER_CONFIRMED: 'true',
        AI_CHAT_PROVIDER: 'gemini',
        GEMINI_API_KEY: 'TEST_ONLY_KEY',
        GEMINI_MODEL: 'gemini-2.5-flash',
      },
      verifyGitHead: false,
      preflight: fakePreflight(root),
      ancestorComms: ['node', 'sh', 'cron'],
    });
    assert.equal(result.status, 'WAITING_FOR_FREE_AI');
    assert.equal(result.reason, 'ISOLATED_FREE_PROVIDER_REQUIRED');
    assert.equal(result.providerNetworkCalls, 0);
    assert.equal(result.invocationMode, 'CRON');
    assert.equal(result.scheduledInvocationObserved, true);
    assert.equal(result.safety.paidFallback, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('ai-review preflight keeps MANUAL for interactive runs and does not claim a scheduler', async () => {
  const root = await mkdtemp(join(tmpdir(), 'research-ai-preflight-invocation-'));
  try {
    const result = await preflightResearchAiReview({
      repoRoot: '/TEST_ONLY/repo',
      stateRoot: root,
      researchSha: SHA,
      env: { RESEARCH_AI_FREE_TIER_CONFIRMED: 'true', AI_CHAT_PROVIDER: 'groq', GROQ_API_KEY: 'TEST_ONLY_KEY' },
      verifyGitHead: false,
      preflight: fakePreflight(root),
      ancestorComms: ['node', 'bash', 'tmux'],
    });
    assert.equal(result.invocationMode, 'MANUAL');
    assert.equal(result.scheduledInvocationObserved, false);
    assert.equal(result.invocationDetectionSource, 'PROCESS_ANCESTRY');
    assert.equal(result.providerNetworkCalls, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('video discovery preflight uses the same invocation contract', async () => {
  const root = await mkdtemp(join(tmpdir(), 'research-video-invocation-'));
  try {
    const cron = await preflightResearchVideoDiscovery({
      repoRoot: '/TEST_ONLY/repo',
      stateRoot: root,
      researchSha: SHA,
      env: {},
      verifyGitHead: false,
      preflight: fakePreflight(root),
      ancestorComms: ['node', 'sh', 'cron'],
    });
    assert.equal(cron.invocationMode, 'CRON');
    assert.equal(cron.scheduledInvocationObserved, true);

    const declared = await preflightResearchVideoDiscovery({
      repoRoot: '/TEST_ONLY/repo',
      stateRoot: root,
      researchSha: SHA,
      env: { RESEARCH_VIDEO_INVOCATION_MODE: 'SYSTEMD_TIMER' },
      verifyGitHead: false,
      preflight: fakePreflight(root),
      ancestorComms: ['node', 'bash'],
    });
    assert.equal(declared.invocationMode, 'SYSTEMD_TIMER');
    assert.equal(declared.scheduledInvocationObserved, false, 'env 선언은 관측이 아니다');
    assert.equal(declared.invocationDetectionSource, 'ENV_DECLARED');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
