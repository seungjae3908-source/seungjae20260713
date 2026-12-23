/**
 * 코인 소셜·뉴스 특징 계산 — 공시가 없는 코인 시장의 대체 자료.
 *
 * 규칙:
 *  - 제공처가 실제로 준 항목만 센다. 실패·0건을 0으로 채우거나 만들어 넣지 않는다.
 *  - 감성은 결정론 사전(긍정/부정 단어 수)만 사용한다. LLM 추측을 넣지 않는다.
 *  - 모든 항목은 TIER_5_UNVERIFIED(비공식) 이며 신호 근거가 아니라 학습용 맥락이다.
 */
import { toneFromNewsText } from '../services/news-sentiment';

export type SocialContextItem = {
  kind: 'news' | 'social';
  title: string;
  url: string;
  source: string;
  publishedAt: string;
  summary: string | null;
};

export type CryptoSocialFeatures = {
  lookbackDays: number;
  newsCount: number;
  socialCount: number;
  positive: number;
  negative: number;
  neutral: number;
  /** (긍정 - 부정) / 전체, -1..1. 표본이 없으면 null(0 금지). */
  toneScore: number | null;
  /** 소셜 항목만의 toneScore. 소셜 표본이 없으면 null. */
  socialToneScore: number | null;
  uniqueSources: number;
  latestPublishedAt: string | null;
  tier: 'TIER_5_UNVERIFIED';
  usage: 'context-only-learning';
};

function isKoreanText(text: string): boolean {
  return /[가-힣]/u.test(text);
}

export function computeCryptoSocialFeatures(
  items: readonly SocialContextItem[],
  lookbackDays: number,
  nowMs: number,
): CryptoSocialFeatures {
  const cutoff = nowMs - lookbackDays * 24 * 60 * 60 * 1000;
  const valid = items.filter((item) => {
    const at = Date.parse(item.publishedAt);
    return Number.isFinite(at) && at >= cutoff && at <= nowMs + 60_000;
  });
  const news = valid.filter((item) => item.kind === 'news');
  const social = valid.filter((item) => item.kind === 'social');
  let positive = 0;
  let negative = 0;
  let neutral = 0;
  let socialPositive = 0;
  let socialNegative = 0;
  for (const item of valid) {
    const text = `${item.title} ${item.summary ?? ''}`;
    const tone = toneFromNewsText(text, isKoreanText(text));
    if (tone === 'positive') positive += 1;
    else if (tone === 'negative') negative += 1;
    else neutral += 1;
  }
  for (const item of social) {
    const text = `${item.title} ${item.summary ?? ''}`;
    const tone = toneFromNewsText(text, isKoreanText(text));
    if (tone === 'positive') socialPositive += 1;
    else if (tone === 'negative') socialNegative += 1;
  }
  const total = valid.length;
  const socialTotal = social.length;
  const round3 = (value: number) => Math.round(value * 1000) / 1000;
  const latest = valid
    .map((item) => item.publishedAt)
    .sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;
  return {
    lookbackDays,
    newsCount: news.length,
    socialCount: socialTotal,
    positive,
    negative,
    neutral,
    toneScore: total > 0 ? round3((positive - negative) / total) : null,
    socialToneScore: socialTotal > 0 ? round3((socialPositive - socialNegative) / socialTotal) : null,
    uniqueSources: new Set(valid.map((item) => item.source)).size,
    latestPublishedAt: latest,
    tier: 'TIER_5_UNVERIFIED',
    usage: 'context-only-learning',
  };
}

/** 'KRW-BTC' · 'BTCUSDT' · 'btc' → 'BTC' (기존 코인 뉴스 서비스와 같은 규칙). */
export function normalizeSocialSymbol(raw: string): string {
  const upper = String(raw ?? '').trim().toUpperCase();
  const stripped = upper.replace(/^(KRW-|USD-|USDT-)/, '');
  const withoutQuote = stripped.replace(/(USDT|USDC|BUSD|KRW|USD)$/, '');
  return withoutQuote || stripped || upper;
}

export const DEFAULT_CRYPTO_SOCIAL_UNIVERSE = [
  'BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'ADA', 'AVAX', 'LINK', 'DOT', 'TRX',
  'BNB', 'SUI', 'APT', 'ARB', 'NEAR', 'ATOM', 'PEPE', 'WIF', 'ENA', 'STRK',
] as const;
