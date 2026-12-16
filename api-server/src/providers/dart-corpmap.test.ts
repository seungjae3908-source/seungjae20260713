import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCorpCodeXml } from './dart';

test('corpCode XML parsing keeps each list block isolated when empty stock_code entries exist', () => {
  const xml = `<result>
  <list>
    <corp_code>00000001</corp_code><corp_name>비상장사</corp_name><stock_code> </stock_code>
  </list>
  <list>
    <corp_code>00126380</corp_code><corp_name>삼성전자</corp_name><stock_code>005930</stock_code>
  </list>
  <list>
    <corp_code>00164779</corp_code><corp_name>현대자동차</corp_name><stock_code>005380</stock_code>
  </list>
  <list>
    <corp_code>00164779X</corp_code><corp_name>잘못된 블록</corp_name><stock_code>999999</stock_code>
  </list>
</result>`;
  const map = parseCorpCodeXml(xml);
  assert.equal(map.get('005930'), '00126380');
  assert.equal(map.get('005380'), '00164779');
  assert.equal(map.size, 2);
  assert.equal(map.has('000000'), false);
});
