// Central place that reads provider API keys from the environment (Replit
// Secrets). Keys are never bundled or sent to the client.
import { ProviderError } from './errors';

export function getFinnhubKey(): string {
  const key = process.env['FINNHUB_API_KEY'];
  if (!key) throw new ProviderError('NOT_CONFIGURED', 'finnhub');
  return key;
}

export function getAlphaVantageKey(): string {
  const key = process.env['ALPHA_VANTAGE_API_KEY'];
  if (!key) throw new ProviderError('NOT_CONFIGURED', 'alphavantage');
  return key;
}

export function getDartKey(): string {
  const key = process.env['DART_API_KEY'];
  if (!key) throw new ProviderError('NOT_CONFIGURED', 'dart');
  return key;
}

// SEC EDGAR requires a descriptive User-Agent with contact info (no API key).
// SEC requires "<name> <email>" format and blocks generic/absent UAs.
// 빈 문자열 환경변수(SEC_USER_AGENT=)는 ?? 폴백을 통과해 UA 가 빈 값으로 나가고
// SEC 가 전 요청을 403 으로 차단한다(실측). 공백/빈 값도 기본값으로 되돌린다.
export const SEC_USER_AGENT =
  (process.env['SEC_USER_AGENT'] ?? '').trim() ||
  'stock-analyzer support@example.com';

export function providerStatus() {
  return {
    finnhub: Boolean(process.env['FINNHUB_API_KEY']),
    alphavantage: Boolean(process.env['ALPHA_VANTAGE_API_KEY']),
    dart: Boolean(process.env['DART_API_KEY']),
    toss: Boolean(
      process.env['TOSS_CLIENT_ID']?.trim() &&
        process.env['TOSS_CLIENT_SECRET']?.trim(),
    ),
    secEdgar: true, // free, no key required
  };
}
