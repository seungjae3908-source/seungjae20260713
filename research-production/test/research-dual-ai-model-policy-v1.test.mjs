import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import {
  APPROVED_FREE_GEMINI_MODELS,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_GROQ_MODEL,
  auditRegistryDrift,
  filterApprovedGeminiModels,
  isApprovedFreeModel,
  resolveDualAiModelPolicy,
} from '../src/research-dual-ai-model-policy-v1.mjs';
import { resolveResearchFreeAiPolicy } from '../src/research-ai-review-worker.mjs';

const REPO = process.cwd().endsWith('research-production')
  ? join(process.cwd(), '..')
  : process.cwd();
const REGISTRY = join(REPO, 'data', 'ai-working-models.json');
const CLI = join(REPO, 'research-production', 'bin', 'research-dual-ai-verify.mjs');

test('dual-AI defaults match the verified free registry (drift 0)', async () => {
  const registry = JSON.parse(await readFile(REGISTRY, 'utf8'));
  assert.equal(DEFAULT_GEMINI_MODEL, registry.providers.gemini.model);
  assert.equal(DEFAULT_GROQ_MODEL, registry.providers.groq.model);

  const audited = auditRegistryDrift({ registryPath: REGISTRY, env: {} });
  assert.equal(audited.registryReadable, true);
  assert.deepEqual(audited.drift, []);
  assert.equal(audited.driftCount, 0);
});

test('unset env resolves to the registry free models, never the old 2.5 / llama fallbacks', () => {
  const policy = resolveDualAiModelPolicy({ env: {} });
  assert.equal(policy.geminiModel, 'gemini-3.5-flash-lite');
  assert.equal(policy.groqModel, 'openai/gpt-oss-20b');
  assert.equal(policy.geminiModelApproved, true);
  assert.equal(policy.groqModelApproved, true);
  assert.equal(policy.paidFallback, false);
  assert.deepEqual([...policy.geminiCandidates], ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
});

test('env model keeps priority but candidates stay inside the approved free allowlist', () => {
  const policy = resolveDualAiModelPolicy({ env: { GEMINI_MODEL: 'gemini-3.1-flash-lite', GROQ_MODEL: 'openai/gpt-oss-20b' } });
  assert.equal(policy.geminiModel, 'gemini-3.1-flash-lite');
  assert.deepEqual([...policy.geminiCandidates], ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite']);
});

test('unapproved configured models fail closed instead of silently switching to another model', () => {
  for (const model of ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-3.5-pro', 'paid-model']) {
    const policy = resolveDualAiModelPolicy({ env: { GEMINI_MODEL: model } });
    assert.equal(policy.geminiModelApproved, false, `${model} 은 승인된 무료 모델이 아니다`);
    assert.deepEqual([...policy.geminiCandidates], [], '후보가 비면 호출하지 않는다(fail-closed)');
  }
  const groq = resolveDualAiModelPolicy({ env: { GROQ_MODEL: 'llama-3.3-70b-versatile' } });
  assert.equal(groq.groqModelApproved, false);
});

test('requested fallbacks are filtered and rejections are reported', () => {
  const policy = resolveDualAiModelPolicy({
    env: { GEMINI_FALLBACK_MODELS: 'gemini-2.5-flash, gemini-3.1-flash-lite, gemini-3.5-pro' },
  });
  assert.deepEqual([...policy.rejectedFallbacks], ['gemini-2.5-flash', 'gemini-3.5-pro']);
  assert.equal(policy.geminiCandidates.includes('gemini-2.5-flash'), false);
  assert.equal(policy.geminiCandidates.includes('gemini-3.5-pro'), false);
  assert.equal(policy.geminiCandidates.includes('gemini-3.1-flash-lite'), true);
});

test('dynamic model discovery can only add approved free models', () => {
  const filtered = filterApprovedGeminiModels([
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-2.5-flash',
    'gemini-2.5-pro',
    'gemini-9.0-ultra',
    'text-embedding-004',
  ]);
  assert.deepEqual(filtered, ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
});

test('the ai-review worker accepts the registry free models and still rejects unapproved ones', () => {
  const base = { RESEARCH_AI_FREE_TIER_CONFIRMED: 'true', AI_CHAT_PROVIDER: 'gemini', GEMINI_API_KEY: 'TEST_ONLY' };
  assert.equal(resolveResearchFreeAiPolicy({ ...base, GEMINI_MODEL: 'gemini-3.5-flash-lite' }).provider, 'gemini');
  assert.equal(resolveResearchFreeAiPolicy({ ...base, GEMINI_MODEL: 'gemini-3.1-flash-lite' }).provider, 'gemini');
  assert.equal(resolveResearchFreeAiPolicy({ ...base, GEMINI_MODEL: 'gemini-2.5-flash' }).provider, null);
  assert.equal(resolveResearchFreeAiPolicy({ ...base, GEMINI_MODEL: 'gemini-3.5-pro' }).reason, 'ISOLATED_FREE_PROVIDER_REQUIRED');
});

test('isApprovedFreeModel rejects paid markers and unknown providers', () => {
  assert.equal(isApprovedFreeModel('gemini', 'gemini-3.5-flash-lite'), true);
  assert.equal(isApprovedFreeModel('gemini', 'gemini-3.5-pro'), false);
  assert.equal(isApprovedFreeModel('gemini', ''), false);
  assert.equal(isApprovedFreeModel('openai', 'gpt-4o'), false);
  assert.equal(isApprovedFreeModel('groq', 'openai/gpt-oss-20b'), true);
  assert.equal(APPROVED_FREE_GEMINI_MODELS.includes('gemini-3.5-flash-lite'), true);
});

test('the CLI no longer hardcodes the drifted fallback models and uses the shared policy', async () => {
  const source = await readFile(CLI, 'utf8');
  assert.equal(source.includes("'gemini-2.5-flash'"), false, '2.5 하드코딩 폴백 제거');
  assert.equal(source.includes("'gemini-2.0-flash'"), false);
  assert.equal(source.includes("'llama-3.3-70b-versatile'"), false);
  assert.equal(source.includes('resolveDualAiModelPolicy'), true);
  assert.equal(source.includes('GEMINI_MODEL_NOT_APPROVED_FREE'), true);
  assert.equal(source.includes('filterApprovedGeminiModels'), true);
  assert.match(source, /paidFallback:\s*false/);
});
