/**
 * telegram-format.test.mjs — 텔레그램 평문 레이아웃 회귀.
 *
 * 사용자 요구(2026-12-07): "줄바꿈. 글씨정렬해서 보내게 해줘."
 * 계약:
 *   1) 마크다운 기호(`**`, 백틱, `|`)가 글자로 노출되지 않는다.
 *   2) 제목은 `■`, 목록은 `•`/`1.` 로 정렬되고 중첩 들여쓰기가 유지된다.
 *   3) 표는 어떤 화면에서도 깨지지 않게 "항목: 값" 줄로 편다.
 *   4) 긴 한 줄은 문장 단위로 끊고, 섹션/목록 사이는 빈 줄 1개로 띄운다.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { formatTelegramText } from './telegram-format.mjs';

test('제목/굵게/코드 기호를 걷어내고 제목은 ■ 로 정렬한다', () => {
  const out = formatTelegramText('## 결론: **됐습니다**\n본문 `코드` 끝');
  assert.match(out, /^■ 결론: 됐습니다$/mu);
  assert.doesNotMatch(out, /\*\*|`/u);
});

test('목록은 • 로 통일하고 중첩 들여쓰기를 유지한다', () => {
  const out = formatTelegramText('- 첫째\n  - 하위\n1) 번호\n  2. 들여쓴 번호');
  assert.match(out, /^• 첫째$/mu);
  assert.match(out, /^ {2}• 하위$/mu, `중첩 들여쓰기 유지: ${JSON.stringify(out)}`);
  assert.match(out, /^1\. 번호$/mu);
  assert.match(out, /^ {2}2\. 들여쓴 번호$/mu);
});

test('표는 항목/값 줄로 펴서 비례폭 폰트에서도 깨지지 않게 한다', () => {
  const out = formatTelegramText('| 항목 | 내용 |\n|---|---|\n| ACK | 22건 |\n| 턴 | 3건 |');
  assert.doesNotMatch(out, /\|/u, '파이프가 남으면 표가 깨져 보인다');
  assert.match(out, /^■ 항목 → 내용$/mu);
  assert.match(out, /^• ACK: 22건$/mu);
  assert.match(out, /^• 턴: 3건$/mu);
});

test('긴 한 줄은 문장 단위로 끊고, 목록/문단 사이는 빈 줄로 띄운다', () => {
  const long = `${'가나다라마바사아자차카타파하 '.repeat(8)}끝.`;
  const out = formatTelegramText(`${long}\n- 항목 하나\n이어지는 문단`);
  assert.ok(out.split('\n').length >= 4, `줄바꿈이 안 됐다: ${JSON.stringify(out)}`);
  assert.equal(out.includes('\n\n• 항목 하나'), true, '목록 앞에 빈 줄 1개');
  assert.equal(out.includes('• 항목 하나\n\n이어지는 문단'), true, '목록 뒤에 빈 줄 1개');
});

test('코드/경로가 섞인 줄은 함부로 자르지 않고, 길면 한 화면에서 자른다', () => {
  const pathLine = `systemctl restart goose-own-gateway.service ${'x'.repeat(200)}`;
  assert.equal(formatTelegramText(pathLine).includes('\n'), false, '명령 줄은 문장 분해하지 않는다');
  const huge = formatTelegramText(`${'가'.repeat(5_000)}`, { maxChars: 1_000 });
  assert.ok(huge.length <= 1_300, `너무 길다: ${huge.length}`);
  assert.match(huge, /생략/u);
  assert.equal(formatTelegramText('   '), '');
});
