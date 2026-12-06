import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { MODEL_PRIORITIES } from './ai-model-resolver.service';

/**
 * 36차 승인 범위(P2-AI-MODEL-DRIFT-GEMINI) 회귀 가드.
 * - 승인된 무료 모델(gemini-3.5-flash-lite)이 기본값이며 registry 검증 상태와 일치한다.
 * - 무료 한도 초과(429) 시 유료 모델로 승격/우회하는 경로가 없다.
 */
function repoRoot(): string {
  const candidates = [process.cwd(), resolve(process.cwd(), '..')];
  const found = candidates.find((candidate) => existsSync(resolve(candidate, 'data/ai-working-models.json')));
  assert.ok(found, 'repo root with data/ai-working-models.json must be locatable');
  return found as string;
}

const root = repoRoot();
const chatSource = readFileSync(resolve(root, 'api-server/src/services/ai-chat.service.ts'), 'utf8');
const registry = JSON.parse(readFileSync(resolve(root, 'data/ai-working-models.json'), 'utf8')) as {
  providers?: Record<string, { model?: string }>;
  registry?: Record<string, { models?: Record<string, { accessible?: boolean; freeStatus?: string }> }>;
};

test('the default Gemini model is the approved free model and matches the registry', () => {
  assert.equal(chatSource.includes("const defaultGeminiModel = 'gemini-3.5-flash-lite';"), true);
  assert.equal(registry.providers?.gemini?.model, 'gemini-3.5-flash-lite', 'registry verified model must not drift from the app default');
});

test('the approved model is registered as accessible and free', () => {
  const entry = registry.registry?.gemini?.models?.['gemini-3.5-flash-lite'];
  assert.ok(entry, 'gemini-3.5-flash-lite must exist in the model registry');
  assert.equal(entry?.accessible, true);
  assert.equal(String(entry?.freeStatus).startsWith('FREE'), true, `freeStatus was ${String(entry?.freeStatus)}`);
});

test('no paid upgrade path exists on quota exhaustion', () => {
  assert.equal(/paid|premium|billing|upgrade|invoice|subscription/iu.test(chatSource), false, 'AI chat must not contain a paid fallback path');
  const priorities = [...MODEL_PRIORITIES.gemini, ...MODEL_PRIORITIES.groq];
  const paid = priorities.filter((model) => {
    const provider = priorities.indexOf(model) < MODEL_PRIORITIES.gemini.length ? 'gemini' : 'groq';
    const entry = registry.registry?.[provider]?.models?.[model];
    return entry?.freeStatus === 'PAID';
  });
  assert.deepEqual(paid, [], 'fallback chains must never include a paid model');
});

test('quota exhaustion maps to an explicit rate-limit error, never a silent upgrade', () => {
  assert.ok(chatSource.includes("response.status === 429"));
  assert.ok(chatSource.includes('AI_CHAT_RATE_LIMITED'));
  assert.equal(/status === 429[^\n]*paid/iu.test(chatSource), false);
});
