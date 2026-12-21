// Public-only research adapter. Intercept the metadata path actually consumed
// by ScannerProviderHealthTracker, not only the legacy candles convenience API.
export async function withPublicStockProvider({ marketData, yahoo, entries, market }, operation) {
  const original = { getCandles: marketData.getCandles, getCandlesMeta: marketData.getCandlesMeta, getQuote: marketData.getQuote };
  const entryByTicker = new Map(entries.map(entry => [String(entry.ticker).toUpperCase(), entry]));
  const providerSymbol = ticker => {
    const clean = String(ticker ?? '').trim().toUpperCase();
    if (!clean) throw new Error('PUBLIC_STOCK_SYMBOL_EMPTY');
    if (market === 'KR_STOCK' && /^\d{6}$/u.test(clean)) {
      const exchange = String(entryByTicker.get(clean)?.exchange ?? '').toUpperCase();
      // KRX 파인더의 ETF·ETN 상품은 exchange가 'ETF·ETN'(유가증권시장 상장)이라 Yahoo .KS로 조회한다.
      // 이 라벨을 거부하면 ETF 종목 2개가 매 사이클 실패해 KR 3레인 커서가 고착된다(069500·102110 실측).
      const krEtfProduct = /^(?:ETF|ETF[·.]ETN|ETN)$/u.test(exchange);
      if (!krEtfProduct && !/^(?:KOSPI|KOSDAQ|코스피|코스닥|유가증권)$/u.test(exchange)) throw new Error('PUBLIC_KR_EXCHANGE_MAPPING_UNAVAILABLE');
      return `${clean}.${/KOSDAQ|코스닥/u.test(exchange) ? 'KQ' : 'KS'}`;
    }
    return market === 'US_STOCK' && /^[A-Z0-9]+\.[A-Z0-9]+$/u.test(clean) ? clean.replace(/\./gu, '-') : clean;
  };
  marketData.getCandlesMeta = async (ticker, timeframe = '1D', options = {}) => ({
    candles: await yahoo.getCandles(providerSymbol(ticker), timeframe, { ...options, purpose: 'scanner' }),
    provider: 'yahoo', fetchedAt: new Date().toISOString(),
  });
  marketData.getCandles = async (ticker, timeframe = '1D', options = {}) => (await marketData.getCandlesMeta(ticker, timeframe, options)).candles;
  marketData.getQuote = async (ticker, options = {}) => {
    const clean = String(ticker).toUpperCase();
    const entry = entryByTicker.get(clean);
    // purpose:'scanner' 로 공개 스캐너의 60초 응답 캐시를 시세에도 적용한다(레인 간 중복 요청 제거).
    const quote = await yahoo.getQuote(providerSymbol(clean), { ...options, purpose: 'scanner' });
    return { ...quote, ticker: clean, symbol: clean, name: entry?.name ?? quote.name ?? clean };
  };
  try { return await operation(); }
  finally { Object.assign(marketData, original); }
}
