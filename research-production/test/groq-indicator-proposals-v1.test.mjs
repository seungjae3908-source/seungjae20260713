import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  buildGroqPromptV1,
  callGroqV1,
  parseGroqProposalsV1,
  runGroqIndicatorProposalsV1,
  GROQ_PROPOSALS_CONTRACT_V1,
} from '../src/groq-indicator-proposals-v1.mjs';
import { freeAiQuotaGatePathV1, readFreeAiQuotaGateV1 } from '../src/free-ai-quota-gate-v1.mjs';

const SHA = 'b'.repeat(40);
const NOW = Date.parse('2026-12-24T09:00:00.000Z');
const KEY = 'gsk_test_key';

function groqResponse(content) {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({
      id: 'chatcmpl-test',
      model: 'openai/gpt-oss-20b',
      choices: [{ index: 0, message: { role: 'assistant', content } }],
    }),
  };
}

function jsonFetch(proposals) {
  let calls = 0;
  const fetchImpl = async (url, init) => {
    calls += 1;
    assert.match(url, /api\.groq\.com\/openai\/v1\/chat\/completions/u);
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.Authorization, `Bearer ${KEY}`);
    const body = JSON.parse(init.body);
    assert.equal(body.model, 'openai/gpt-oss-20b');
    assert.equal(body.max_tokens, 2500);
    assert.equal(body.reasoning_effort, 'low');
    assert.equal(body.messages.length, 2);
    return groqResponse(JSON.stringify(proposals));
  };
  return { fetchImpl, calls: () => calls };
}

test('parses fenced JSON proposals, drops malformed items, and defaults side to LONG', () => {
  const text = 'Here you go:\n```json\n' + JSON.stringify([
    { name: 'EMA cross', idea: 'fast crosses slow', entryRule: 'EMA9 > EMA21 and previous bar EMA9 <= EMA21', side: 'long', whyItMightWork: 'trend' },
    { name: 'Bad', idea: 'no entry rule' },
    { name: 'RSI breakout', entryRule: 'RSI14 > 55', side: 'SHORT', whyItMightWork: 'momentum' },
  ]) + '\n```';
  const proposals = parseGroqProposalsV1(text);
  assert.equal(proposals.length, 2);
  assert.deepEqual(proposals[0], {
    name: 'EMA cross', idea: 'fast crosses slow', entryRule: 'EMA9 > EMA21 and previous bar EMA9 <= EMA21',
    side: 'LONG', whyItMightWork: 'trend', validated: false,
  });
  assert.equal(proposals[1].side, 'SHORT');
  assert.equal(proposals[0].validated, false);
  assert.deepEqual(parseGroqProposalsV1('not json at all'), []);
  assert.deepEqual(parseGroqProposalsV1(''), []);
});

test('prompt carries the tested rule count and survivor labels and keeps the no-guarantee rule', () => {
  const prompt = buildGroqPromptV1({ survivorLabels: ['cmf_positive (US_STOCK 1D LONG)'], ruleCount: 26 });
  assert.match(prompt.user, /26 rules/u);
  assert.match(prompt.user, /cmf_positive/u);
  assert.match(prompt.system, /Do NOT claim guaranteed profits/u);
  assert.match(prompt.system, /JSON array/u);
});

test('missing API key records NOT_CONFIGURED without calling the provider', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'groq-proposals-'));
  try {
    let called = false;
    const result = await runGroqIndicatorProposalsV1({
      stateRoot: dir, env: {}, now: NOW, researchCodeSha: SHA,
      fetchImpl: async () => { called = true; throw new Error('must not be called'); },
    });
    assert.equal(called, false);
    assert.equal(result.status, 'NOT_CONFIGURED');
    assert.equal(result.reason, 'GROQ_API_KEY_MISSING');
    assert.equal(result.contract, GROQ_PROPOSALS_CONTRACT_V1);
    assert.equal(result.paidFallbackAllowed, false);
    const saved = JSON.parse(await readFile(join(dir, 'groq-research', 'latest.json'), 'utf8'));
    assert.equal(saved.status, 'NOT_CONFIGURED');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a model outside the free allowlist is refused before any call (no paid fallback)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'groq-proposals-'));
  try {
    let called = false;
    const result = await runGroqIndicatorProposalsV1({
      stateRoot: dir, env: { GROQ_API_KEY: KEY, GROQ_MODEL: 'llama-3.3-70b-versatile' }, now: NOW, researchCodeSha: SHA,
      fetchImpl: async () => { called = true; return groqResponse('[]'); },
    });
    assert.equal(called, false);
    assert.equal(result.status, 'MODEL_NOT_APPROVED_FREE');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a successful call saves unvalidated proposals and writes only the groq-scoped gate file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'groq-proposals-'));
  try {
    await mkdir(join(dir, 'indicator-lab'), { recursive: true });
    await writeFile(join(dir, 'indicator-lab', 'latest.json'), JSON.stringify({
      contract: 'indicator-idea-lab/v1',
      effort: { rulesInCatalog: 26 },
      survivors: [{ label: 'cmf_positive', lane: 'US_STOCK', timeframe: '1D', side: 'LONG' }],
    }));
    const { fetchImpl, calls } = jsonFetch([
      { name: 'Keltner squeeze', idea: 'squeeze release', entryRule: 'close > keltnerUpper after width < 0.5*avg', side: 'LONG', whyItMightWork: 'expansion' },
      { name: 'Money flow dip', idea: 'cmf negative reversal', entryRule: 'CMF20 < -0.1 and close > open', side: 'LONG', whyItMightWork: 'capitulation' },
    ]);
    const result = await runGroqIndicatorProposalsV1({
      stateRoot: dir, env: { GROQ_API_KEY: KEY, GROQ_MODEL: 'openai/gpt-oss-20b' }, now: NOW, researchCodeSha: SHA, fetchImpl,
    });
    assert.equal(calls(), 1);
    assert.equal(result.status, 'COMPLETED');
    assert.equal(result.provider, 'groq');
    assert.equal(result.proposals.length, 2);
    assert.ok(result.proposals.every((p) => p.validated === false));
    assert.equal(result.executionAuthority, 'NONE');
    assert.equal(result.profitabilityClaimAllowed, false);

    const saved = JSON.parse(await readFile(join(dir, 'groq-research', 'latest.json'), 'utf8'));
    assert.equal(saved.status, 'COMPLETED');
    assert.equal(saved.proposals[0].name, 'Keltner squeeze');
    const runs = (await readFile(join(dir, 'groq-research', 'runs.jsonl'), 'utf8')).trim().split('\n');
    assert.equal(runs.length, 1);
    assert.equal(JSON.parse(runs[0]).proposals, 2);

    const groqGate = await readFreeAiQuotaGateV1(dir, 'groq');
    assert.equal(groqGate.provider, 'groq');
    assert.equal(groqGate.consecutiveRateLimits, 0);
    assert.equal(groqGate.lastAiRunAt, NOW);
    assert.equal(groqGate.paidFallbackAllowed, false);
    // 제미나이 공용 게이트 파일은 건드리지 않는다.
    await assert.rejects(() => readFile(freeAiQuotaGatePathV1(dir), 'utf8'), /ENOENT/u);

    // 같은 릴리스·같은 시각의 두 번째 실행은 한도 간격 때문에 건너뛰고, latest.json을 덮어쓰지 않는다.
    const second = await runGroqIndicatorProposalsV1({
      stateRoot: dir, env: { GROQ_API_KEY: KEY, GROQ_MODEL: 'openai/gpt-oss-20b' }, now: NOW + 60_000, researchCodeSha: SHA, fetchImpl,
    });
    assert.equal(second.status, 'SKIPPED_NOT_DUE');
    assert.equal(calls(), 1);
    const stillSaved = JSON.parse(await readFile(join(dir, 'groq-research', 'latest.json'), 'utf8'));
    assert.equal(stillSaved.status, 'COMPLETED');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a 429 pauses only the groq gate and reports PAUSED_BY_RATE_LIMIT', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'groq-proposals-'));
  try {
    const result = await runGroqIndicatorProposalsV1({
      stateRoot: dir, env: { GROQ_API_KEY: KEY }, now: NOW, researchCodeSha: SHA,
      fetchImpl: async () => ({ ok: false, status: 429, text: async () => '{"error":"rate_limit_exceeded"}' }),
    });
    assert.equal(result.status, 'PAUSED_BY_RATE_LIMIT');
    assert.equal(result.httpStatus, 429);
    assert.equal(result.reason, 'GROQ_RATE_LIMITED');
    assert.equal(result.proposals.length, 0);
    const gate = await readFreeAiQuotaGateV1(dir, 'groq');
    assert.equal(gate.consecutiveRateLimits, 1);
    assert.equal(gate.pausedUntil, NOW + (20 * 60_000));
    assert.equal(gate.provider, 'groq');

    // 게이트가 일시정지 중이면 다음 틱은 호출하지 않고 건너뛴다.
    let called = false;
    const paused = await runGroqIndicatorProposalsV1({
      stateRoot: dir, env: { GROQ_API_KEY: KEY }, now: NOW + (5 * 60_000), researchCodeSha: SHA,
      fetchImpl: async () => { called = true; return groqResponse('[]'); },
    });
    assert.equal(called, false);
    assert.equal(paused.status, 'SKIPPED_NOT_DUE');
    assert.equal(paused.reason, 'QUOTA_PAUSED_UNTIL_RESET');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a transient network or 5xx failure is recorded as FAILED but leaves the gate unlocked for the next tick', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'groq-proposals-'));
  try {
    const result = await runGroqIndicatorProposalsV1({
      stateRoot: dir, env: { GROQ_API_KEY: KEY }, now: NOW, researchCodeSha: SHA,
      fetchImpl: async () => ({ ok: false, status: 503, text: async () => 'unavailable' }),
    });
    assert.equal(result.status, 'FAILED');
    assert.equal(result.reason, 'GROQ_HTTP_503');
    await assert.rejects(() => readFile(freeAiQuotaGatePathV1(dir, 'groq'), 'utf8'), /ENOENT/u);

    let called = false;
    const retry = await runGroqIndicatorProposalsV1({
      stateRoot: dir, env: { GROQ_API_KEY: KEY }, now: NOW + 60_000, researchCodeSha: SHA,
      fetchImpl: async () => { called = true; return groqResponse('[{"name":"A","entryRule":"close>ema20"}]'); },
    });
    assert.equal(called, true);
    assert.equal(retry.status, 'COMPLETED');
    assert.equal(retry.proposals.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('callGroqV1 separates timeout, malformed JSON body, and empty content', async () => {
  const prompt = buildGroqPromptV1();
  const timeout = await callGroqV1({
    apiKey: KEY, model: 'openai/gpt-oss-20b', prompt,
    fetchImpl: async (_url, init) => {
      assert.ok(init.signal);
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    },
  });
  assert.equal(timeout.ok, false);
  assert.equal(timeout.error, 'GROQ_TIMEOUT');
  const malformed = await callGroqV1({
    apiKey: KEY, model: 'openai/gpt-oss-20b', prompt,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => 'not-json' }),
  });
  assert.equal(malformed.error, 'GROQ_MALFORMED_RESPONSE');
  const empty = await callGroqV1({
    apiKey: KEY, model: 'openai/gpt-oss-20b', prompt,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: {} }] }) }),
  });
  assert.equal(empty.error, 'GROQ_EMPTY_RESPONSE');
  const truncated = await callGroqV1({
    apiKey: KEY, model: 'openai/gpt-oss-20b', prompt,
    fetchImpl: async () => ({
      ok: true, status: 200,
      text: async () => JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: '[{"name":"A","entryRule":"close>ema20"}' } }] }),
    }),
  });
  assert.equal(truncated.ok, false);
  assert.equal(truncated.error, 'GROQ_RESPONSE_TRUNCATED');
});
