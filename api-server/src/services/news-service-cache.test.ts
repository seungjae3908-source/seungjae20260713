import test from 'node:test';
import assert from 'node:assert/strict';
import { __resetNewsCacheForTest, getNews } from './news.service';
import { __resetProviderCooldownForTest } from '../lib/http';

test('같은 종목 뉴스 반복·동시 요청은 캐시와 단일 비행으로 묶여 외부 호출이 한 번만 나간다', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    const xml = '<rss><channel><item>'
      + '<title>삼성전자 실적 개선</title>'
      + '<link>https://example.com/news/1</link>'
      + '<pubDate>Wed, 17 Dec 2026 01:00:00 GMT</pubDate>'
      + '<source url="https://example.com">예시뉴스</source>'
      + '</item></channel></rss>';
    return new Response(xml, { status: 200 });
  }) as typeof fetch;
  try {
    __resetNewsCacheForTest();
    const [first, concurrent] = await Promise.all([getNews('005930'), getNews('005930')]);
    const later = await getNews('005930');
    assert.ok(first, '뉴스 응답이 있어야 한다');
    assert.equal(calls, 1, '외부 뉴스 호출은 한 번이어야 한다');
    assert.equal(concurrent, first);
    assert.deepEqual(later, first);
  } finally {
    globalThis.fetch = originalFetch;
    __resetNewsCacheForTest();
  }
});

test('공급자 429 실패 직후 같은 종목은 재시도 억제로 외부 호출이 한 번만 나간다', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response('rate limited', { status: 429 });
  }) as typeof fetch;
  try {
    __resetNewsCacheForTest();
    __resetProviderCooldownForTest();
    await assert.rejects(() => getNews('000660'));
    await assert.rejects(() => getNews('000660'));
    assert.equal(calls, 1, '실패한 종목은 재시도 억제 기간 동안 다시 호출하지 않아야 한다');
  } finally {
    globalThis.fetch = originalFetch;
    __resetNewsCacheForTest();
    __resetProviderCooldownForTest();
  }
});
