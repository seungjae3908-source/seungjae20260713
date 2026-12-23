import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeCryptoSocialFeatures,
  normalizeSocialSymbol,
  type SocialContextItem,
} from './crypto-social-features';

const NOW = Date.parse('2026-12-18T04:00:00.000Z');
const item = (over: Partial<SocialContextItem>): SocialContextItem => ({
  kind: 'social',
  title: 'BTC rally is strong gain',
  url: 'https://example.test/1',
  source: '@someone · Bluesky',
  publishedAt: '2026-12-18T03:00:00.000Z',
  summary: null,
  ...over,
});

describe('코인 소셜·뉴스 특징', () => {
  it('심볼 표기를 하나로 맞춘다', () => {
    assert.equal(normalizeSocialSymbol('KRW-BTC'), 'BTC');
    assert.equal(normalizeSocialSymbol('BTCUSDT'), 'BTC');
    assert.equal(normalizeSocialSymbol('btc'), 'BTC');
  });

  it('표본이 없으면 0 이 아니라 null 이다(지어내지 않는다)', () => {
    const f = computeCryptoSocialFeatures([], 3, NOW);
    assert.equal(f.newsCount, 0);
    assert.equal(f.socialCount, 0);
    assert.equal(f.toneScore, null);
    assert.equal(f.socialToneScore, null);
    assert.equal(f.latestPublishedAt, null);
    assert.equal(f.tier, 'TIER_5_UNVERIFIED');
  });

  it('창 밖 항목은 제외하고 긍정·부정을 결정론 사전으로 센다', () => {
    const f = computeCryptoSocialFeatures([
      item({}),
      item({ title: 'SOL plunge and lawsuit risk', publishedAt: '2026-12-18T02:00:00.000Z' }),
      item({ kind: 'news', title: 'old news', source: 'Google News', publishedAt: '2026-12-01T00:00:00.000Z' }),
    ], 3, NOW);
    assert.equal(f.newsCount, 0);
    assert.equal(f.socialCount, 2);
    assert.equal(f.positive, 1);
    assert.equal(f.negative, 1);
    assert.equal(f.toneScore, 0);
    assert.equal(f.socialToneScore, 0);
    assert.equal(f.uniqueSources, 1);
  });
});
