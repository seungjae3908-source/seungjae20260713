import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, 'push.ts'), 'utf8');

/**
 * 가격 알림 저장 계약.
 * 운영 DB 에 ON CONFLICT 대상 유니크 제약이 없으면 upsert 는 42P10(500) 으로 실패한다.
 * 저장은 제약에 의존하지 않는 select → update/insert 여야 한다.
 */
test('가격 알림 저장은 ON CONFLICT 유니크 제약에 의존하지 않는다', () => {
  const priceAlertBlock = source.slice(source.indexOf("'/notifications/price-alerts',"));
  assert.equal(/\.upsert\(/.test(priceAlertBlock.split("'/notifications/price-alerts/:id'")[0]), false, 'upsert(onConflict) 사용 금지');
  assert.match(priceAlertBlock, /\.match\(match\)/, '기존 행 조회가 있어야 한다');
  assert.match(priceAlertBlock, /\.insert\(row\)/, '없으면 insert');
  assert.match(priceAlertBlock, /\.update\(\{/, '있으면 update');
});

test('가격 알림 저장 실패는 원인을 응답에 남긴다(조용한 500 금지)', () => {
  assert.match(source, /cause: 'LOOKUP_FAILED'/);
  assert.match(source, /cause: existing\.data\?\.id \? 'UPDATE_FAILED' : 'INSERT_FAILED'/);
});

test('가격 알림 저장은 회원 소유 범위를 벗어나지 않는다', () => {
  const block = source.slice(source.indexOf("'/notifications/price-alerts',"));
  assert.match(block, /member_id: req\.member!\.id/, 'member_id 는 항상 인증 회원으로 고정');
  assert.match(block, /\.eq\('member_id', req\.member!\.id\)/, 'update 도 회원 범위로 제한');
});

test('운영 스키마 NOT NULL 컬럼(condition_type/target_value)을 반드시 채운다', () => {
  const block = source.slice(source.indexOf("'/notifications/price-alerts',"));
  assert.match(block, /condition_type: direction === 'above' \? 'price_above' : 'price_below'/);
  assert.match(block, /target_value: targetPrice/);
});
