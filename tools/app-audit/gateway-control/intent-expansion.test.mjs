/**
 * intent-expansion.test.mjs — 자연어 중단/재개/순서변경 회귀 테스트.
 *
 * 실제 사고(2026-12-06, 휴대폰 실사용):
 *   - "지금 하던거 멈춰"  → 중단으로 인식되지 않고 작업 지시로 큐에 쌓였다.
 *   - "이어서 해"         → 재개가 아니라 새 지시로 처리됐다.
 *   - "2번 먼저 해"       → 순서 변경이 아니라 "무엇을 할지 모르겠다"로 끝났다.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { detectStopIntent, detectResumeIntent, detectReorderIntent, classifyIntent } from './commands.mjs';

const STOP_CASES = [
  '멈춰',
  '멈춰줘',
  '지금 멈춰',
  '지금 하던거 멈춰',
  '하던 작업 멈춰',
  '작업 중단해',
  '일단 중지해',
  '그만',
  '그만해줘',
  '스톱',
  'stop',
  '지금 작업 다 멈춰',
];

for (const text of STOP_CASES) {
  test(`중단 표현 인식: ${text}`, () => {
    const result = detectStopIntent(text);
    assert.equal(result.isStop, true, `${text} → ${result.reason}`);
  });
}

const NOT_STOP_CASES = [
  '지금 작업 중단하고 차트 오류부터 고쳐',
  '멈추고 이거 먼저 해',
  '작업 멈춘 다음에 다시 시작해',
];

for (const text of NOT_STOP_CASES) {
  test(`전환 문장은 중단 단독 명령이 아니다: ${text}`, () => {
    assert.equal(detectStopIntent(text).isStop, false);
  });
}

const RESUME_CASES = ['이어서 해', '이전 작업 이어서 해', '하던 작업 계속해', '보류한 작업 재개해'];
for (const text of RESUME_CASES) {
  test(`재개 표현 인식: ${text}`, () => {
    assert.equal(detectResumeIntent(text).isResume, true);
  });
}

test('질문은 재개로 오인하지 않는다', () => {
  assert.equal(detectResumeIntent('지금 뭐 하고 있어?').isResume, false);
  assert.equal(detectResumeIntent('어디까지 했는지 알려줘').isResume, false);
});

test('순서 변경: "2번 먼저 해" → ordinal 2', () => {
  const result = detectReorderIntent('2번 먼저 해');
  assert.equal(result.isReorder, true);
  assert.equal(result.ordinal, 2);
  assert.equal(result.signal, 'ORDINAL');
});

test('순서 변경: "2번째 작업을 먼저 처리해" → ordinal 2', () => {
  const result = detectReorderIntent('2번째 작업을 먼저 처리해');
  assert.equal(result.isReorder, true);
  assert.equal(result.ordinal, 2);
});

test('순서 변경: "순서 바꿔줘" → ORDER(목록 제시)', () => {
  const result = detectReorderIntent('작업 순서 바꿔줘');
  assert.equal(result.isReorder, true);
  assert.equal(result.signal, 'ORDER');
});

test('순서 변경: "이건 나중에 해" → DEMOTE', () => {
  const result = detectReorderIntent('이건 나중에 해');
  assert.equal(result.isReorder, true);
  assert.equal(result.signal, 'DEMOTE');
});

test('일반 작업 지시를 순서 변경으로 오인하지 않는다', () => {
  assert.equal(detectReorderIntent('차트 오류 먼저 수정해').isReorder, false);
  assert.equal(detectReorderIntent('2번 파일을 먼저 수정해').isReorder, false);
});

test('작업 중 질문은 질문으로 남는다(작업은 계속)', () => {
  assert.equal(classifyIntent('지금 뭐 하고 있어?'), 'question');
  assert.equal(classifyIntent('이거 왜 안 돼?'), 'question');
});
