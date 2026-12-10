import assert from 'node:assert/strict';
import test from 'node:test';

import { parseModelJsonV1 } from './providers.mjs';

test('정상 JSON 은 그대로 파싱한다', () => {
  assert.deepEqual(parseModelJsonV1('{"rationale":"ok","diff":"d"}'), { rationale: 'ok', diff: 'd' });
});

test('코드펜스로 감싼 JSON 도 파싱한다', () => {
  const text = '```json\n{"rationale":"ok","diff":"--- a/x\\n+++ b/x"}\n```';
  assert.deepEqual(parseModelJsonV1(text), { rationale: 'ok', diff: '--- a/x\n+++ b/x' });
});

test('앞뒤 설명문이 섞여도 JSON 객체를 추출한다', () => {
  assert.deepEqual(parseModelJsonV1('Sure: {"rationale":"ok","diff":"d"} done'), { rationale: 'ok', diff: 'd' });
});

test('문자열 안의 실제 개행(escape 누락)을 복구한다 — DEEPSEEK_PATCH_UNPARSEABLE 회귀 방지', () => {
  const broken = '{"rationale":"fix","diff":"--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b"}';
  const parsed = parseModelJsonV1(broken);
  assert.ok(parsed, '복구 실패하면 안 된다');
  assert.equal(parsed.rationale, 'fix');
  assert.match(parsed.diff, /^--- a\/x\n\+\+\+ b\/x/mu);
});

test('JSON 이 전혀 없으면 null 을 돌려준다(통과 위장 금지)', () => {
  assert.equal(parseModelJsonV1('패치를 만들지 못했습니다.'), null);
  assert.equal(parseModelJsonV1(''), null);
});
