import { readFile } from 'node:fs/promises';
import path from 'node:path';

const cwd = process.cwd();
const root = path.basename(cwd) === 'api-server' ? path.resolve(cwd, '..') : path.resolve(cwd);
const source = await readFile(path.join(root, 'stock-analyzer/src/lib/unified-chart-data.ts'), 'utf8');
const marketDataSource = await readFile(path.join(root, 'api-server/src/services/market-data.service.ts'), 'utf8');

const assert = (condition, message) => {
  if (!condition) throw new Error(`[production-stock-chart-priority] ${message}`);
};

const stockBlock = source.match(/if \(input\.market === 'US' \|\| input\.market === 'KR'\) \{([\s\S]*?)\n  \}/)?.[1] ?? '';
assert(stockBlock, 'shared US/KR stock chart URL block is required');

const stockCandles = stockBlock.indexOf('/candles?tf=');
const stockChart = stockBlock.indexOf('/chart?tf=');
assert(stockCandles >= 0, 'stock chart must include the bounded candle endpoint');
assert(stockChart >= 0, 'stock chart must preserve the enriched chart fallback endpoint');
assert(stockCandles < stockChart, 'US/KR stock charts must request candles before the heavier enriched chart endpoint');

assert(source.includes("if (input.market === 'UPBIT')"), 'Upbit chart routing must remain explicit');
assert(source.includes('/api/crypto/spot/candles?'), 'Upbit public candle endpoint must remain unchanged');
assert(source.includes('/api/crypto/futures/candles?'), 'Bitget futures public candle endpoint must remain unchanged');
assert(source.includes('const DEFAULT_TIMEOUT_MS = 25_000;'), 'existing client timeout contract must remain unchanged');
assert(source.includes('const US_PRIMARY_STOCK_ENDPOINT_TIMEOUT_MS = 3_500;'), 'bounded US primary stock endpoint timeout must remain explicit');
assert(source.includes('const KR_PRIMARY_STOCK_ENDPOINT_TIMEOUT_MS = 6_500;'), 'bounded KR primary stock endpoint timeout must remain explicit');
assert(
  /const endpointBudgetMs = market === 'KR'\s*\? KR_PRIMARY_STOCK_ENDPOINT_TIMEOUT_MS\s*:\s*US_PRIMARY_STOCK_ENDPOINT_TIMEOUT_MS;/.test(source),
  'US/KR primary endpoint budgets must remain market-explicit',
);

assert(
  /INSUFFICIENT_CANDLES\|차트 데이터가 부족/.test(marketDataSource),
  'KR bounded provider must classify both canonical and Korean insufficient-candle failures',
);
assert(
  marketDataSource.includes("reason: kiwoomFailure ?? 'HEDGE_WON_BEFORE_KIWOOM_TERMINAL'"),
  'Yahoo hedge success must preserve Kiwoom fallback provenance',
);
assert(
  /if \(isBoundedKrIntradayRequest\(ticker, timeframe\)\) \{\s*return get(?:Cached|Bounded)KrInteractiveCandlesMeta\(ticker, timeframe, options\);\s*\}/.test(marketDataSource),
  'bounded KR intraday requests must never re-enter deep Kiwoom history',
);
assert(
  /async function getBoundedKrIntradayCandlesMeta\([\s\S]*?\): Promise<MarketDataCandlesMeta> \{\s*return getBoundedKrInteractiveCandlesMeta\(ticker, timeframe, options\);\s*\}/.test(marketDataSource),
  'bounded KR intraday requests must forward scanner options to the same bounded interactive provider',
);
assert(
  marketDataSource.includes("options.signal?.addEventListener('abort', onParentAbort, { once: true });")
    && marketDataSource.includes("options.signal?.removeEventListener('abort', onParentAbort);")
    && /getYahooCandles\(String\(ticker\)\.trim\(\), String\(timeframe\), \{ \.\.\.options, signal: controller\.signal \}\)/.test(marketDataSource),
  'bounded KR providers must retain parent cancellation, cleanup and the bounded Yahoo signal',
);

console.log('Production stock chart candle priority contract verified.');
console.log('- US and KR stocks request the bounded candle endpoint before optional enriched chart fallback');
console.log('- US/KR primary endpoint budgets stay explicit at 3.5s(US)/6.5s(KR) under the unchanged 25s total client timeout');
console.log('- KR bounded fallback keeps insufficient-data classification and public hedge provenance');
console.log('- Upbit/Bitget public candle routing is unchanged');
