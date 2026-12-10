import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { BitgetLeverage, TradingPlanInput } from './trade-automation.types';

export type BitgetReadonlyEndpointFamily = 'UTA_V3' | 'CLASSIC';
export type BitgetReadonlyProbe = 'ACCOUNT_SETTINGS' | 'ACCOUNT_INFO' | 'ASSETS' | 'POSITIONS' | 'OPEN_ORDERS';
export type BitgetReadonlyCredentialPresence = {
  key: boolean;
  secret: boolean;
  passphrase: boolean;
};

export type BitgetReadonlyRequestDiagnostic = {
  provider: 'bitget';
  endpointFamily: BitgetReadonlyEndpointFamily;
  probe: BitgetReadonlyProbe;
  credentialPresence: BitgetReadonlyCredentialPresence;
  fallbackAttempted?: boolean;
};

export type BitgetReadonlyDiagnostic = {
  provider: 'bitget';
  requestMethod: 'GET';
  requestPath: string;
  endpointFamily: BitgetReadonlyEndpointFamily;
  probe: BitgetReadonlyProbe;
  httpStatus: number | null;
  applicationCode: string | null;
  sanitizedClassification: string;
  fallbackAttempted: boolean;
  timestampRejected: boolean;
  productionHost: boolean;
  credentialPresence: BitgetReadonlyCredentialPresence;
};

export type PreparedExchangeRequest = {
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  query: string;
  headers: Record<string, string>;
  body: string | null;
  bitgetReadonlyDiagnostic?: BitgetReadonlyRequestDiagnostic;
};

export type BitgetCredentials = { apiKey: string; secretKey: string; passphrase: string };
export type UpbitCredentials = { accessKey: string; secretKey: string };
export type KiwoomCredentials = { appKey: string; secretKey: string; accessToken?: string };
export type TossCredentials = { clientId: string; clientSecret: string; accountSeq: string; accessToken?: string };

function jsonBody(value: Record<string, unknown>) {
  return JSON.stringify(value);
}


function tossAuthorizedRequest(
  credentials: TossCredentials,
  method: 'GET' | 'POST',
  path: string,
  accountSeq?: string,
  query = '',
  body: Record<string, unknown> | null = null,
): PreparedExchangeRequest {
  const token = credentials.accessToken?.trim();
  if (!token) throw new Error('TOSS_ACCESS_TOKEN_REQUIRED');
  const selectedAccount = String(accountSeq ?? credentials.accountSeq ?? '').trim();
  return {
    method,
    path,
    query,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      ...(selectedAccount ? { 'X-Tossinvest-Account': selectedAccount } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? jsonBody(body) : null,
  };
}

export function prepareTossToken(credentials: TossCredentials): PreparedExchangeRequest {
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: credentials.clientId,
    client_secret: credentials.clientSecret,
  }).toString();
  return {
    method: 'POST',
    path: '/oauth2/token',
    query: '',
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  };
}

export function prepareTossAccounts(credentials: TossCredentials) {
  return tossAuthorizedRequest(credentials, 'GET', '/api/v1/accounts', '');
}

export function prepareTossOrderbook(credentials: TossCredentials, symbol: string) {
  return tossAuthorizedRequest(
    credentials,
    'GET',
    '/api/v1/orderbook',
    '',
    `symbol=${encodeURIComponent(symbol.trim().toUpperCase())}`,
  );
}

export function prepareTossPrices(credentials: TossCredentials, symbol: string) {
  return tossAuthorizedRequest(
    credentials,
    'GET',
    '/api/v1/prices',
    '',
    `symbols=${encodeURIComponent(symbol.trim().toUpperCase())}`,
  );
}

export function prepareTossBuyingPower(credentials: TossCredentials, currency: 'KRW' | 'USD') {
  return tossAuthorizedRequest(
    credentials,
    'GET',
    '/api/v1/buying-power',
    credentials.accountSeq,
    `currency=${currency}`,
  );
}

export function prepareTossSellableQuantity(credentials: TossCredentials, symbol: string) {
  return tossAuthorizedRequest(
    credentials,
    'GET',
    '/api/v1/sellable-quantity',
    credentials.accountSeq,
    `symbol=${encodeURIComponent(symbol.trim().toUpperCase())}`,
  );
}

export function prepareTossCommissions(credentials: TossCredentials) {
  return tossAuthorizedRequest(credentials, 'GET', '/api/v1/commissions', credentials.accountSeq);
}

export function prepareTossMarketCalendar(credentials: TossCredentials, market: 'KR' | 'US') {
  return tossAuthorizedRequest(credentials, 'GET', `/api/v1/market-calendar/${market}`);
}

export function prepareTossOpenOrders(credentials: TossCredentials, symbol?: string) {
  const query = new URLSearchParams({
    status: 'OPEN',
    ...(symbol?.trim() ? { symbol: symbol.trim().toUpperCase() } : {}),
  }).toString();
  return tossAuthorizedRequest(credentials, 'GET', '/api/v1/orders', credentials.accountSeq, query);
}

export function prepareTossOrderQuery(credentials: TossCredentials, orderId: string) {
  if (!orderId.trim()) throw new Error('TOSS_ORDER_ID_REQUIRED');
  return tossAuthorizedRequest(
    credentials,
    'GET',
    `/api/v1/orders/${encodeURIComponent(orderId.trim())}`,
    credentials.accountSeq,
  );
}

export function prepareTossOrder(
  credentials: TossCredentials,
  plan: TradingPlanInput,
  clientOrderId: string,
) {
  const market = plan.market.toUpperCase();
  if (market !== 'KR' && market !== 'US') throw new Error('TOSS_MARKET_INVALID');
  const side = plan.side === 'buy' ? 'BUY' : plan.side === 'sell' ? 'SELL' : null;
  if (!side) throw new Error('TOSS_SIDE_INVALID');
  const orderType = plan.orderType === 'limit' ? 'LIMIT' : 'MARKET';
  const quantity = plan.quantity == null ? null : Number(plan.quantity);
  const orderAmount = plan.quoteAmount == null ? null : Number(plan.quoteAmount);
  if ((quantity == null) === (orderAmount == null)) throw new Error('TOSS_QUANTITY_OR_AMOUNT_REQUIRED');
  if (quantity != null && (!Number.isFinite(quantity) || quantity <= 0)) throw new Error('TOSS_QUANTITY_INVALID');
  if (market === 'KR' && quantity != null && !Number.isSafeInteger(quantity)) throw new Error('TOSS_KR_QUANTITY_INVALID');
  if (orderAmount != null && (market !== 'US' || orderType !== 'MARKET' || side !== 'BUY')) {
    throw new Error('TOSS_AMOUNT_ORDER_US_MARKET_BUY_ONLY');
  }
  const limitPrice = plan.limitPrice == null ? null : Number(plan.limitPrice);
  if (orderType === 'LIMIT' && (!Number.isFinite(limitPrice) || Number(limitPrice) <= 0)) {
    throw new Error('TOSS_LIMIT_PRICE_REQUIRED');
  }
  return tossAuthorizedRequest(credentials, 'POST', '/api/v1/orders', credentials.accountSeq, '', {
    clientOrderId,
    symbol: plan.symbol.trim().toUpperCase(),
    side,
    orderType,
    ...(quantity != null ? { quantity: String(quantity) } : { orderAmount: String(orderAmount) }),
    ...(orderType === 'LIMIT' ? { price: String(limitPrice) } : {}),
  });
}

export function prepareTossCancel(credentials: TossCredentials, orderId: string) {
  if (!orderId.trim()) throw new Error('TOSS_ORDER_ID_REQUIRED');
  return tossAuthorizedRequest(
    credentials,
    'POST',
    `/api/v1/orders/${encodeURIComponent(orderId.trim())}/cancel`,
    credentials.accountSeq,
    '',
    {},
  );
}

export function prepareTossAmend(
  credentials: TossCredentials,
  input: { orderId: string; market: 'KR' | 'US'; quantity?: number | null; price: number },
) {
  if (!input.orderId.trim()) throw new Error('TOSS_ORDER_ID_REQUIRED');
  if (!Number.isFinite(input.price) || input.price <= 0) throw new Error('TOSS_LIMIT_PRICE_REQUIRED');
  if (input.market === 'KR' && (!Number.isSafeInteger(input.quantity) || Number(input.quantity) <= 0)) {
    throw new Error('TOSS_KR_AMEND_QUANTITY_REQUIRED');
  }
  if (input.market === 'US' && input.quantity != null) throw new Error('TOSS_US_AMEND_QUANTITY_NOT_SUPPORTED');
  return tossAuthorizedRequest(
    credentials,
    'POST',
    `/api/v1/orders/${encodeURIComponent(input.orderId.trim())}/modify`,
    credentials.accountSeq,
    '',
    {
      orderType: 'LIMIT',
      ...(input.market === 'KR' ? { quantity: String(input.quantity) } : {}),
      price: String(input.price),
    },
  );
}

export function buildBitgetSignature(
  secretKey: string,
  timestamp: string,
  method: string,
  path: string,
  query: string,
  body: string,
) {
  const queryPart = query ? `?${query}` : '';
  return createHmac('sha256', secretKey)
    .update(`${timestamp}${method.toUpperCase()}${path}${queryPart}${body}`)
    .digest('base64');
}

function bitgetReadonlyDiagnostic(
  credentials: BitgetCredentials,
  endpointFamily: BitgetReadonlyEndpointFamily,
  probe: BitgetReadonlyProbe,
): BitgetReadonlyRequestDiagnostic {
  return {
    provider: 'bitget',
    endpointFamily,
    probe,
    credentialPresence: {
      key: credentials.apiKey.trim().length > 0,
      secret: credentials.secretKey.trim().length > 0,
      passphrase: credentials.passphrase.trim().length > 0,
    },
  };
}

function bitgetRequest(
  credentials: BitgetCredentials,
  method: 'GET' | 'POST',
  path: string,
  data: Record<string, unknown> | null,
  query = '',
  timestamp = Date.now().toString(),
  readonlyDiagnostic?: BitgetReadonlyRequestDiagnostic,
): PreparedExchangeRequest {
  const body = data ? jsonBody(data) : '';
  // Callers may hand over a query that already starts with '?' (the native
  // protection reads do). Bitget signs `path?query` exactly once, so the
  // leading '?' must not be signed twice (`path??query`) or every private
  // read on that path fails with a signature error.
  const signedQuery = query.startsWith('?') ? query.slice(1) : query;
  return {
    method,
    path,
    query,
    body: body || null,
    ...(readonlyDiagnostic ? { bitgetReadonlyDiagnostic: readonlyDiagnostic } : {}),
    headers: {
      'ACCESS-KEY': credentials.apiKey,
      'ACCESS-SIGN': buildBitgetSignature(credentials.secretKey, timestamp, method, path, signedQuery, body),
      'ACCESS-TIMESTAMP': timestamp,
      'ACCESS-PASSPHRASE': credentials.passphrase,
      'Content-Type': 'application/json',
      locale: 'en-US',
    },
  };
}

export function prepareBitgetContractConfig(symbol: string): PreparedExchangeRequest {
  return {
    method: 'GET', path: '/api/v2/mix/market/contracts',
    query: `productType=USDT-FUTURES&symbol=${encodeURIComponent(symbol.toUpperCase())}`,
    headers: { Accept: 'application/json' }, body: null,
  };
}

export function prepareBitgetTicker(symbol: string): PreparedExchangeRequest {
  return {
    method: 'GET', path: '/api/v2/mix/market/ticker',
    query: `symbol=${encodeURIComponent(symbol.toUpperCase())}&productType=USDT-FUTURES`,
    headers: { Accept: 'application/json' }, body: null,
  };
}

export const isBitgetAutomaticEntryPlan = (plan: TradingPlanInput): boolean => isBitgetAutomaticEntry(plan);

function isBitgetAutomaticEntry(plan: TradingPlanInput): boolean {
  return !plan.reduceOnly && (('executionMode' in plan && plan.executionMode === 'automatic')
    || plan.signalReasons.includes('CANONICAL_LIVE_AUTO_HANDOFF'));
}

export function validateBitgetContractRules(
  plan: TradingPlanInput, contract: Record<string, unknown>, referencePrice?: number,
) {
  const quantity = Number(plan.quantity);
  const minimumQuantity = Number(contract.minTradeNum ?? 0);
  const quantityStep = Number(contract.sizeMultiplier ?? 0);
  if (!Number.isFinite(quantity) || quantity <= 0) throw new Error('BITGET_QUANTITY_INVALID');
  if (minimumQuantity > 0 && quantity < minimumQuantity) throw new Error('BITGET_MINIMUM_QUANTITY');
  if (quantityStep > 0 && Math.abs(quantity / quantityStep - Math.round(quantity / quantityStep)) > 1e-8) {
    throw new Error('BITGET_QUANTITY_STEP');
  }
  const maximumQuantity = Number(plan.orderType === 'market' ? contract.maxMarketOrderQty : contract.maxOrderQty);
  if (maximumQuantity > 0 && quantity > maximumQuantity) throw new Error('BITGET_MAXIMUM_QUANTITY');
  const contractStatus = String(contract.symbolStatus ?? '').toLowerCase();
  if (contractStatus && contractStatus !== 'normal') throw new Error('BITGET_CONTRACT_NOT_TRADABLE');
  if (isBitgetAutomaticEntry(plan)) {
    const priceStep = Number(contract.priceEndStep ?? 1) * 10 ** -Number(contract.pricePlace ?? 0);
    for (const value of [plan.stopPrice, ...plan.targetPrices]) {
      if (!Number.isFinite(value) || value <= 0
        || priceStep > 0 && Math.abs(value / priceStep - Math.round(value / priceStep)) > 1e-8) {
        throw new Error('BITGET_AUTOMATIC_PROTECTION_PRICE_STEP');
      }
    }
    const reference = Number(referencePrice ?? plan.entryPrice ?? plan.limitPrice ?? plan.marketSnapshot.currentPrice);
    const target = plan.targetPrices.at(-1);
    const long = plan.side === 'long' || plan.side === 'buy';
    if (!Number.isFinite(reference) || reference <= 0 || target == null
      || (long ? !(plan.stopPrice < reference && target > reference) : !(plan.stopPrice > reference && target < reference))) {
      throw new Error('BITGET_AUTOMATIC_NATIVE_PROTECTION_INVALID');
    }
  }
  if (plan.orderType === 'limit') {
    const price = Number(plan.limitPrice);
    const pricePlace = Number(contract.pricePlace ?? 0);
    const priceEndStep = Number(contract.priceEndStep ?? 1);
    const priceStep = priceEndStep * (10 ** -pricePlace);
    if (!Number.isFinite(price) || price <= 0) throw new Error('BITGET_PRICE_INVALID');
    if (priceStep > 0 && Math.abs(price / priceStep - Math.round(price / priceStep)) > 1e-8) {
      throw new Error('BITGET_PRICE_STEP');
    }
  }
  const notionalPrice = plan.orderType === 'limit' ? Number(plan.limitPrice) : Number(referencePrice);
  const minimumNotional = Number(contract.minTradeUSDT ?? 0);
  if (minimumNotional > 0 && (!Number.isFinite(notionalPrice) || notionalPrice * quantity < minimumNotional)) {
    throw new Error('BITGET_MINIMUM_NOTIONAL');
  }
}

export function prepareBitgetOrder(
  credentials: BitgetCredentials,
  plan: TradingPlanInput,
  clientOrderId: string,
  timestamp?: string,
  positionMode?: string | null,
  tradeSideOverride?: 'open' | 'close' | null,
) {
  const isOpenLong = plan.side === 'long' || plan.side === 'buy';
  const body: Record<string, unknown> = {
    symbol: plan.symbol.toUpperCase(),
    productType: 'USDT-FUTURES',
    marginMode: plan.marginMode,
    marginCoin: 'USDT',
    size: String(plan.quantity ?? ''),
    side: isOpenLong ? 'buy' : 'sell',
    orderType: plan.orderType,
    clientOid: clientOrderId,
    reduceOnly: plan.reduceOnly ? 'YES' : 'NO',
  };
  // Bitget 계정이 hedge_mode(양방향)이면 tradeSide 가 필수다. 단방향 계정에
  // tradeSide 를 보내면 40774 로 거부되므로, 계정 모드를 읽어 필요한 경우에만 넣는다.
  if (String(positionMode ?? '').trim().toLowerCase() === 'hedge_mode') {
    body.tradeSide = tradeSideOverride ?? (plan.reduceOnly ? 'close' : 'open');
  }
  if (isBitgetAutomaticEntry(plan)) {
    const stop = Number(plan.stopPrice);
    // Final target protects the residual position without converting the
    // worker's earlier partial take-profit targets into a full close.
    const target = Number(plan.targetPrices.at(-1));
    const reference = Number(plan.entryPrice ?? plan.limitPrice ?? plan.marketSnapshot.currentPrice);
    if (![stop, target, reference].every((value) => Number.isFinite(value) && value > 0)
      || (isOpenLong ? !(stop < reference && target > reference) : !(stop > reference && target < reference))) {
      throw new Error('BITGET_AUTOMATIC_NATIVE_PROTECTION_INVALID');
    }
    // Exchange-side protection is attached atomically to entry. A stopped
    // worker must not leave a new automatic Futures position unprotected.
    body.presetStopLossPrice = String(stop);
    body.presetStopSurplusPrice = String(target);
  }
  if (plan.orderType === 'limit') {
    body.price = String(plan.limitPrice ?? '');
    body.force = 'gtc';
  }
  return bitgetRequest(credentials, 'POST', '/api/v2/mix/order/place-order', body, '', timestamp);
}

export function prepareBitgetCancel(credentials: BitgetCredentials, symbol: string, clientOrderId: string, timestamp?: string) {
  return bitgetRequest(credentials, 'POST', '/api/v2/mix/order/cancel-order', {
    symbol: symbol.toUpperCase(), productType: 'USDT-FUTURES', clientOid: clientOrderId,
  }, '', timestamp);
}

export function prepareBitgetAmend(
  credentials: BitgetCredentials,
  input: {
    symbol: string;
    clientOrderId: string;
    newClientOrderId: string;
    quantity?: number | null;
    price?: number | null;
  },
  timestamp?: string,
) {
  if (!input.newClientOrderId.trim() || input.newClientOrderId === input.clientOrderId) {
    throw new Error('BITGET_AMEND_NEW_CLIENT_ORDER_ID_REQUIRED');
  }
  const body: Record<string, unknown> = {
    symbol: input.symbol.trim().toUpperCase(),
    productType: 'USDT-FUTURES',
    clientOid: input.clientOrderId,
    newClientOid: input.newClientOrderId,
  };
  if (input.quantity == null || !Number.isFinite(input.quantity) || input.quantity <= 0) {
    throw new Error('BITGET_AMEND_QUANTITY_REQUIRED');
  }
  if (input.price == null || !Number.isFinite(input.price) || input.price <= 0) {
    throw new Error('BITGET_AMEND_PRICE_REQUIRED');
  }
  body.newSize = String(input.quantity);
  body.newPrice = String(input.price);
  return bitgetRequest(credentials, 'POST', '/api/v2/mix/order/modify-order', body, '', timestamp);
}

export function prepareBitgetOrderQuery(
  credentials: BitgetCredentials,
  symbol: string,
  clientOrderId: string,
  timestamp?: string,
) {
  const query = `symbol=${encodeURIComponent(symbol.toUpperCase())}&clientOid=${encodeURIComponent(clientOrderId)}&productType=USDT-FUTURES`;
  return bitgetRequest(credentials, 'GET', '/api/v2/mix/order/detail', null, query, timestamp);
}

/** 주문 상세를 orderId 로 조회한다. close-positions 처럼 provider 가 clientOid 를
 *  발급한 주문은 clientOid 조회가 40109(not found)로 실패하므로 orderId 로 재조회한다. */
export function prepareBitgetOrderQueryById(
  credentials: BitgetCredentials,
  symbol: string,
  orderId: string,
  timestamp?: string,
) {
  const query = `symbol=${encodeURIComponent(symbol.toUpperCase())}&orderId=${encodeURIComponent(orderId)}&productType=USDT-FUTURES`;
  return bitgetRequest(credentials, 'GET', '/api/v2/mix/order/detail', null, query, timestamp);
}

export function prepareBitgetAccount(credentials: BitgetCredentials, timestamp?: string) {
  return bitgetRequest(
    credentials, 'GET', '/api/v2/mix/account/accounts', null, 'productType=USDT-FUTURES', timestamp,
    bitgetReadonlyDiagnostic(credentials, 'CLASSIC', 'ASSETS'),
  );
}

/** Bitget v2 포지션 모드 변경(one_way_mode). 이 저장소의 선물 주문 경로는
 *  단방향 포지션 모드만 지원하므로(hedge_mode 는 tradeSide 필수) 계정 설정을
 *  주문 경로와 일치시킨다. 포지션이 열려 있으면 provider 가 거부한다. */
/** hedge_mode 포지션을 시장가로 전량 청산한다(holdSide 단위).
 *  Bitget 은 양방향 모드에서 reduceOnly 단독 주문을 22002 로 거부하므로
 *  공식 close-positions 경로를 사용한다. */
export function prepareBitgetClosePositions(
  credentials: BitgetCredentials,
  symbol: string,
  holdSide: 'long' | 'short',
  timestamp?: string,
) {
  return bitgetRequest(credentials, 'POST', '/api/v2/mix/order/close-positions',
    { symbol: symbol.toUpperCase(), productType: 'USDT-FUTURES', holdSide }, '', timestamp);
}

/**
 * Bitget only honours presetStopLossPrice/presetStopSurplusPrice on one-way
 * accounts. On a hedged account the presets are accepted and silently dropped,
 * so automatic entries must place explicit position TPSL plan orders instead.
 */
export function prepareBitgetPlacePositionTpsl(
  credentials: BitgetCredentials,
  input: {
    symbol: string;
    holdSide: 'long' | 'short';
    planType: 'pos_profit' | 'pos_loss';
    triggerPrice: number;
    size: number;
    clientOid: string;
  },
  timestamp?: string,
) {
  return bitgetRequest(credentials, 'POST', '/api/v2/mix/order/place-tpsl-order', {
    marginCoin: 'USDT',
    productType: 'USDT-FUTURES',
    symbol: input.symbol.toUpperCase(),
    planType: input.planType,
    triggerPrice: String(input.triggerPrice),
    triggerType: 'mark_price',
    holdSide: input.holdSide,
    size: String(input.size),
    clientOid: input.clientOid,
  }, '', timestamp);
}

export function prepareBitgetSetPositionMode(
  credentials: BitgetCredentials,
  productType = 'USDT-FUTURES',
  timestamp?: string,
) {
  return bitgetRequest(credentials, 'POST', '/api/v2/mix/account/set-position-mode',
    { productType, posMode: 'one_way_mode' }, '', timestamp);
}

export function prepareBitgetClassicAccountSettings(
  credentials: BitgetCredentials,
  symbol = 'BTCUSDT',
  marginCoin = 'USDT',
  timestamp?: string,
) {
  const normalizedSymbol = symbol.trim().toUpperCase();
  const normalizedMarginCoin = marginCoin.trim().toUpperCase();
  if (!normalizedSymbol || !normalizedMarginCoin) throw new Error('BITGET_CLASSIC_ACCOUNT_SETTINGS_SCOPE_REQUIRED');
  const query = [
    `symbol=${encodeURIComponent(normalizedSymbol)}`,
    'productType=USDT-FUTURES',
    `marginCoin=${encodeURIComponent(normalizedMarginCoin)}`,
  ].join('&');
  return bitgetRequest(
    credentials, 'GET', '/api/v2/mix/account/account', null, query, timestamp,
    bitgetReadonlyDiagnostic(credentials, 'CLASSIC', 'ACCOUNT_SETTINGS'),
  );
}

export function prepareBitgetPositions(credentials: BitgetCredentials, timestamp?: string) {
  return bitgetRequest(
    credentials, 'GET', '/api/v2/mix/position/all-position', null, 'productType=USDT-FUTURES&marginCoin=USDT', timestamp,
    bitgetReadonlyDiagnostic(credentials, 'CLASSIC', 'POSITIONS'),
  );
}

export function prepareBitgetSinglePosition(credentials: BitgetCredentials, symbol: string, timestamp?: string) {
  if (!/^[A-Z0-9]{3,30}$/u.test(symbol)) throw new Error('BITGET_PROTECTION_SYMBOL_INVALID');
  return bitgetRequest(credentials, 'GET', '/api/v2/mix/position/single-position', null,
    `?productType=USDT-FUTURES&symbol=${symbol}&marginCoin=USDT`, timestamp);
}
export function prepareBitgetPendingProtection(credentials: BitgetCredentials, symbol: string, orderId: string, timestamp?: string) {
  if (!/^[A-Z0-9]{3,30}$/u.test(symbol) || !/^[1-9][0-9]{0,39}$/u.test(orderId)) throw new Error('BITGET_PROTECTION_IDENTITY_INVALID');
  return bitgetRequest(credentials, 'GET', '/api/v2/mix/order/orders-plan-pending', null,
    `?planType=profit_loss&productType=USDT-FUTURES&symbol=${symbol}&orderId=${orderId}`, timestamp);
}

export function prepareBitgetPendingOrders(credentials: BitgetCredentials, symbol?: string, timestamp?: string) {
  const normalizedSymbol = symbol?.trim().toUpperCase();
  const query = [
    'productType=USDT-FUTURES',
    ...(normalizedSymbol ? [`symbol=${encodeURIComponent(normalizedSymbol)}`] : []),
  ].join('&');
  return bitgetRequest(
    credentials, 'GET', '/api/v2/mix/order/orders-pending', null, query, timestamp,
    bitgetReadonlyDiagnostic(credentials, 'CLASSIC', 'OPEN_ORDERS'),
  );
}

export function prepareBitgetHistoryPositions(
  credentials: BitgetCredentials,
  startTimeMs: number,
  endTimeMs: number,
  idLessThan?: string,
  timestamp?: string,
) {
  const query = [
    'productType=USDT-FUTURES',
    `startTime=${Math.trunc(startTimeMs)}`,
    `endTime=${Math.trunc(endTimeMs)}`,
    'limit=100',
    ...(idLessThan?.trim() ? [`idLessThan=${encodeURIComponent(idLessThan.trim())}`] : []),
  ].join('&');
  return bitgetRequest(credentials, 'GET', '/api/v2/mix/position/history-position', null, query, timestamp);
}

export function prepareBitgetUtaAccountSettings(credentials: BitgetCredentials, timestamp?: string) {
  return bitgetRequest(
    credentials, 'GET', '/api/v3/account/settings', null, '', timestamp,
    bitgetReadonlyDiagnostic(credentials, 'UTA_V3', 'ACCOUNT_SETTINGS'),
  );
}

export function prepareBitgetUtaAccountInfo(credentials: BitgetCredentials, timestamp?: string) {
  return bitgetRequest(
    credentials, 'GET', '/api/v3/account/info', null, '', timestamp,
    bitgetReadonlyDiagnostic(credentials, 'UTA_V3', 'ACCOUNT_INFO'),
  );
}

export function prepareBitgetUtaAssets(credentials: BitgetCredentials, timestamp?: string) {
  return bitgetRequest(
    credentials, 'GET', '/api/v3/account/assets', null, '', timestamp,
    bitgetReadonlyDiagnostic(credentials, 'UTA_V3', 'ASSETS'),
  );
}

export function prepareBitgetUtaPositions(credentials: BitgetCredentials, timestamp?: string) {
  return bitgetRequest(
    credentials,
    'GET',
    '/api/v3/position/current-position',
    null,
    'category=USDT-FUTURES',
    timestamp,
    bitgetReadonlyDiagnostic(credentials, 'UTA_V3', 'POSITIONS'),
  );
}

export function prepareBitgetUtaPendingOrders(credentials: BitgetCredentials, timestamp?: string) {
  return bitgetRequest(
    credentials,
    'GET',
    '/api/v3/trade/unfilled-orders',
    null,
    'category=USDT-FUTURES',
    timestamp,
    bitgetReadonlyDiagnostic(credentials, 'UTA_V3', 'OPEN_ORDERS'),
  );
}

export function prepareBitgetMarginMode(
  credentials: BitgetCredentials, symbol: string, marginMode: 'crossed' | 'isolated', timestamp?: string,
) {
  return bitgetRequest(credentials, 'POST', '/api/v2/mix/account/set-margin-mode', {
    symbol: symbol.toUpperCase(), productType: 'USDT-FUTURES', marginCoin: 'USDT', marginMode,
  }, '', timestamp);
}

export function prepareBitgetLeverage(credentials: BitgetCredentials, symbol: string, leverage: BitgetLeverage, timestamp?: string) {
  return bitgetRequest(credentials, 'POST', '/api/v2/mix/account/set-leverage', {
    symbol: symbol.toUpperCase(), productType: 'USDT-FUTURES', marginCoin: 'USDT', leverage: String(leverage),
  }, '', timestamp);
}

function base64Url(value: string | Buffer) {
  return Buffer.from(value).toString('base64url');
}

export function buildUpbitQuery(parameters: Record<string, string>) {
  return Object.entries(parameters).map(([key, value]) => `${key}=${value}`).join('&');
}

export function buildUpbitJwt(credentials: UpbitCredentials, query: string, nonce: string = randomUUID()) {
  const header = base64Url(JSON.stringify({ alg: 'HS512', typ: 'JWT' }));
  const payload: Record<string, string> = { access_key: credentials.accessKey, nonce };
  if (query) {
    payload.query_hash = createHash('sha512').update(query).digest('hex');
    payload.query_hash_alg = 'SHA512';
  }
  const encodedPayload = base64Url(JSON.stringify(payload));
  const signature = createHmac('sha512', credentials.secretKey)
    .update(`${header}.${encodedPayload}`).digest('base64url');
  return `${header}.${encodedPayload}.${signature}`;
}

function upbitRequest(
  credentials: UpbitCredentials,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  parameters: Record<string, string>,
  nonce?: string,
): PreparedExchangeRequest {
  const query = buildUpbitQuery(parameters);
  const hasBody = method === 'POST';
  return {
    method,
    path,
    query: hasBody ? '' : query,
    body: hasBody ? JSON.stringify(parameters) : null,
    headers: {
      Authorization: `Bearer ${buildUpbitJwt(credentials, query, nonce)}`,
      Accept: 'application/json',
      ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
    },
  };
}

export function prepareUpbitOrder(
  credentials: UpbitCredentials,
  plan: TradingPlanInput,
  identifier: string,
  nonce?: string,
) {
  const parameters: Record<string, string> = {
    market: `KRW-${plan.symbol.toUpperCase().replace(/^KRW-/, '')}`,
    side: plan.side === 'buy' ? 'bid' : 'ask',
    ord_type: plan.orderType === 'limit' ? 'limit' : plan.side === 'buy' ? 'price' : 'market',
    identifier,
  };
  if (plan.orderType === 'limit') {
    parameters.volume = upbitVolumeString(plan.quantity);
    parameters.price = upbitLimitPriceString(plan.limitPrice);
  } else if (plan.side === 'buy') {
    // 시장가 매수는 KRW 금액으로 나간다. 승인된 금액(quoteAmount/estimatedKrw)을
    // 넘는 값이 어느 계층에서든 들어오면 provider 호출 전에 차단한다.
    const krwAmount = upbitKrwAmountString(plan.quoteAmount);
    const approvedKrw = Math.floor(Number(plan.estimatedKrw));
    if (!Number.isFinite(approvedKrw) || approvedKrw <= 0
      || Number(krwAmount) > approvedKrw) {
      throw new Error(`UPBIT_MARKET_BUY_AMOUNT_EXCEEDS_APPROVED:${krwAmount}>${approvedKrw}`);
    }
    parameters.price = krwAmount;
  } else {
    parameters.volume = upbitVolumeString(plan.quantity);
  }
  return upbitRequest(credentials, 'POST', '/v1/orders', parameters, nonce);
}

/** Upbit accepts at most 8 decimal places of volume. Round DOWN so the sent
 * quantity never exceeds what the risk check approved or what is held. */
export function upbitVolumeString(quantity: unknown): string {
  const value = Number(quantity);
  if (!Number.isFinite(value) || value <= 0) throw new Error('UPBIT_ORDER_VOLUME_INVALID');
  const floored = Math.floor(value * 1e8 + 1e-6) / 1e8;
  if (floored <= 0) throw new Error('UPBIT_ORDER_VOLUME_BELOW_PRECISION');
  return floored.toFixed(8).replace(/\.?0+$/u, '');
}

/** Market BUY spends a KRW amount; whole KRW only, rounded DOWN. */
export function upbitKrwAmountString(amount: unknown): string {
  const value = Number(amount);
  if (!Number.isFinite(value) || value <= 0) throw new Error('UPBIT_ORDER_AMOUNT_INVALID');
  const floored = Math.floor(value + 1e-6);
  if (floored <= 0) throw new Error('UPBIT_ORDER_AMOUNT_BELOW_PRECISION');
  return String(floored);
}

export function upbitLimitPriceString(price: unknown): string {
  const value = Number(price);
  if (!Number.isFinite(value) || value <= 0) throw new Error('UPBIT_ORDER_PRICE_INVALID');
  return String(value);
}

/** Real `/v1/orders/chance` nests the minimum under `market.bid|ask.min_total`;
 * the flat `bid|ask.min_total` form is kept for older fixtures. Unknown → null. */
export function upbitMinimumOrderTotal(chance: Record<string, unknown>, side: 'buy' | 'sell'): number | null {
  const key = side === 'buy' ? 'bid' : 'ask';
  const market = chance.market;
  const nested = market && typeof market === 'object' && !Array.isArray(market)
    ? (market as Record<string, unknown>)[key] : null;
  const flat = chance[key];
  for (const candidate of [nested, flat]) {
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      const value = Number((candidate as Record<string, unknown>).min_total);
      if (Number.isFinite(value) && value > 0) return value;
    }
  }
  return null;
}

export function prepareUpbitOrderTest(credentials: UpbitCredentials, plan: TradingPlanInput, identifier: string, nonce?: string) {
  return { ...prepareUpbitOrder(credentials, plan, identifier, nonce), path: '/v1/orders/test' };
}

export function prepareUpbitCancel(credentials: UpbitCredentials, identifier: string, nonce?: string) {
  return upbitRequest(credentials, 'DELETE', '/v1/order', { identifier }, nonce);
}

export function prepareUpbitAmend(
  credentials: UpbitCredentials,
  input: {
    previousIdentifier: string;
    newIdentifier: string;
    quantity: number | 'remain_only';
    price: number;
  },
  nonce?: string,
) {
  if (!input.previousIdentifier.trim() || !input.newIdentifier.trim()
    || input.previousIdentifier === input.newIdentifier) {
    throw new Error('UPBIT_AMEND_IDENTIFIER_INVALID');
  }
  if (input.quantity !== 'remain_only' && (!Number.isFinite(input.quantity) || input.quantity <= 0)) {
    throw new Error('UPBIT_AMEND_QUANTITY_INVALID');
  }
  if (!Number.isFinite(input.price) || input.price <= 0) throw new Error('UPBIT_AMEND_PRICE_INVALID');
  return upbitRequest(credentials, 'POST', '/v1/orders/cancel_and_new', {
    prev_order_identifier: input.previousIdentifier,
    new_ord_type: 'limit',
    new_volume: String(input.quantity),
    new_price: String(input.price),
    new_identifier: input.newIdentifier,
  }, nonce);
}

export function prepareUpbitOrderQuery(credentials: UpbitCredentials, identifier: string, nonce?: string) {
  return upbitRequest(credentials, 'GET', '/v1/order', { identifier }, nonce);
}

export function prepareUpbitAccounts(credentials: UpbitCredentials, nonce?: string) {
  return upbitRequest(credentials, 'GET', '/v1/accounts', {}, nonce);
}

export function prepareUpbitOpenOrders(
  credentials: UpbitCredentials,
  state: 'wait' | 'watch',
  nonce?: string,
) {
  return upbitRequest(credentials, 'GET', '/v1/orders/open', {
    state,
    limit: '100',
    order_by: 'desc',
  }, nonce);
}

export function prepareUpbitClosedOrders(
  credentials: UpbitCredentials,
  startTimeMs: number,
  endTimeMs: number,
  nonce?: string,
) {
  return upbitRequest(credentials, 'GET', '/v1/orders/closed', {
    start_time: String(Math.trunc(startTimeMs)),
    end_time: String(Math.trunc(endTimeMs)),
    limit: '1000',
    order_by: 'asc',
  }, nonce);
}

export function prepareUpbitOrderByUuid(credentials: UpbitCredentials, uuid: string, nonce?: string) {
  const normalized = uuid.trim();
  if (!normalized) throw new Error('UPBIT_ORDER_UUID_REQUIRED');
  return upbitRequest(credentials, 'GET', '/v1/order', { uuid: normalized }, nonce);
}

export function prepareUpbitOrderChance(credentials: UpbitCredentials, symbol: string, nonce?: string) {
  return upbitRequest(credentials, 'GET', '/v1/orders/chance', {
    market: `KRW-${symbol.toUpperCase().replace(/^KRW-/, '')}`,
  }, nonce);
}

export function prepareKiwoomToken(credentials: KiwoomCredentials): PreparedExchangeRequest {
  return {
    method: 'POST', path: '/oauth2/token', query: '',
    headers: { 'Content-Type': 'application/json;charset=UTF-8' },
    body: jsonBody({ grant_type: 'client_credentials', appkey: credentials.appKey, secretkey: credentials.secretKey }),
  };
}

function kiwoomReadRequest(
  credentials: KiwoomCredentials,
  apiId: 'ka00001' | 'kt00018' | 'ust21070',
  path: '/api/dostk/acnt' | '/api/us/acnt',
  body: Record<string, unknown>,
): PreparedExchangeRequest {
  if (!credentials.accessToken) throw new Error('KIWOOM_ACCESS_TOKEN_REQUIRED');
  return {
    method: 'POST', path, query: '',
    headers: {
      Authorization: `Bearer ${credentials.accessToken}`,
      'Content-Type': 'application/json;charset=UTF-8',
      'api-id': apiId,
    },
    body: jsonBody(body),
  };
}

export function prepareKiwoomAccountNumber(credentials: KiwoomCredentials): PreparedExchangeRequest {
  return kiwoomReadRequest(credentials, 'ka00001', '/api/dostk/acnt', {});
}

export function prepareKiwoomDomesticAccount(credentials: KiwoomCredentials): PreparedExchangeRequest {
  return kiwoomReadRequest(credentials, 'kt00018', '/api/dostk/acnt', { qry_tp: '1', dmst_stex_tp: 'KRX' });
}

export function prepareKiwoomUsAccount(credentials: KiwoomCredentials): PreparedExchangeRequest {
  return kiwoomReadRequest(credentials, 'ust21070', '/api/us/acnt', {});
}


function kiwoomDomesticExchange(plan: TradingPlanInput) {
  const requested = String(plan.stockExchange ?? 'KRX').toUpperCase();
  if (!['KRX', 'NXT', 'SOR'].includes(requested)) throw new Error('KIWOOM_DOMESTIC_EXCHANGE_INVALID');
  return requested;
}

function kiwoomUsExchange(plan: TradingPlanInput) {
  const requested = String(plan.stockExchange ?? '').toUpperCase();
  const codes: Record<string, string> = { NASDAQ: 'ND', NYSE: 'NY', AMEX: 'NA' };
  const code = codes[requested];
  if (!code) throw new Error('KIWOOM_US_EXCHANGE_REQUIRED');
  return code;
}

function kiwoomOrderHeaders(credentials: KiwoomCredentials, apiId: string) {
  if (!credentials.accessToken) throw new Error('KIWOOM_ACCESS_TOKEN_REQUIRED');
  return {
    Authorization: `Bearer ${credentials.accessToken}`,
    'Content-Type': 'application/json;charset=UTF-8',
    'api-id': apiId,
  };
}

function kiwoomOrderabilityPrice(plan: TradingPlanInput, market: 'KR' | 'US') {
  const price = Number(plan.orderType === 'limit' ? plan.limitPrice
    : plan.marketSnapshot.currentPrice ?? plan.entryPrice);
  if (plan.exchange !== 'kiwoom' || plan.market.toUpperCase() !== market
    || !['buy', 'sell'].includes(plan.side) || plan.leverage != null || plan.marginMode != null
    || !Number.isFinite(price) || price <= 0) throw new Error('KIWOOM_ORDERABILITY_INPUT_INVALID');
  return String(price);
}


export function prepareKiwoomUsOrderable(
  credentials: KiwoomCredentials,
  plan: TradingPlanInput,
): PreparedExchangeRequest {
  return {
    method: 'POST',
    path: '/api/us/ordr',
    query: '',
    headers: kiwoomOrderHeaders(credentials, 'ust31490'),
    body: jsonBody({
      stk_cd: plan.symbol.trim().toUpperCase(),
      stex_tp: kiwoomUsExchange(plan),
      uv: kiwoomOrderabilityPrice(plan, 'US'),
    }),
  };
}

export function prepareKiwoomUsHoldings(
  credentials: KiwoomCredentials,
  plan: TradingPlanInput,
): PreparedExchangeRequest {
  return {
    method: 'POST',
    path: '/api/us/acnt',
    query: '',
    headers: kiwoomOrderHeaders(credentials, 'ust21070'),
    body: jsonBody({
      stex_tp: kiwoomUsExchange(plan),
      stk_cd: plan.symbol.trim().toUpperCase(),
    }),
  };
}

export function prepareKiwoomUsUnfilled(
  credentials: KiwoomCredentials,
  plan: TradingPlanInput,
  orderDate = '',
): PreparedExchangeRequest {
  if (orderDate && !/^\d{8}$/.test(orderDate)) throw new Error('KIWOOM_ORDER_DATE_INVALID');
  return {
    method: 'POST',
    path: '/api/us/acnt',
    query: '',
    headers: kiwoomOrderHeaders(credentials, 'ust21050'),
    body: jsonBody({
      ord_dt: orderDate,
      slby_tp: '0',
      stex_tp: kiwoomUsExchange(plan),
      stk_cd: plan.symbol.trim().toUpperCase(),
    }),
  };
}

export function prepareKiwoomUsOrderbook(
  credentials: KiwoomCredentials,
  plan: TradingPlanInput,
): PreparedExchangeRequest {
  return {
    method: 'POST',
    path: '/api/us/mrkcond',
    query: '',
    headers: kiwoomOrderHeaders(credentials, 'usa20101'),
    body: jsonBody({
      stex_tp: kiwoomUsExchange(plan),
      stk_cd: plan.symbol.trim().toUpperCase(),
    }),
  };
}

export function prepareKiwoomOrder(credentials: KiwoomCredentials, plan: TradingPlanInput): PreparedExchangeRequest {
  const quantity = Number(plan.quantity);
  if (!Number.isSafeInteger(quantity) || quantity <= 0) throw new Error('KIWOOM_QUANTITY_INVALID');
  if (plan.side !== 'buy' && plan.side !== 'sell') throw new Error('KIWOOM_SIDE_INVALID');
  const limitPrice = plan.limitPrice == null ? null : Number(plan.limitPrice);
  if (plan.orderType === 'limit' && (!Number.isFinite(limitPrice) || Number(limitPrice) <= 0)) {
    throw new Error('KIWOOM_LIMIT_PRICE_REQUIRED');
  }
  if (plan.market.toUpperCase() === 'US') {
    const stexTp = kiwoomUsExchange(plan);
    return {
      method: 'POST',
      path: '/api/us/ordr',
      query: '',
      headers: kiwoomOrderHeaders(credentials, plan.side === 'buy' ? 'ust20000' : 'ust20001'),
      body: jsonBody({
        stex_tp: stexTp,
        stk_cd: plan.symbol.trim().toUpperCase(),
        ord_qty: String(quantity),
        ord_uv: plan.orderType === 'limit' ? String(limitPrice) : '',
        trde_tp: plan.orderType === 'limit' ? '00' : '03',
        ...(plan.side === 'sell' ? { stop_pric: '' } : {}),
      }),
    };
  }
  return {
    method: 'POST',
    path: '/api/dostk/ordr',
    query: '',
    headers: kiwoomOrderHeaders(credentials, plan.side === 'buy' ? 'kt10000' : 'kt10001'),
    body: jsonBody({
      dmst_stex_tp: kiwoomDomesticExchange(plan),
      stk_cd: plan.symbol.trim().toUpperCase(),
      ord_qty: String(quantity),
      ord_uv: plan.orderType === 'limit' ? String(limitPrice) : '',
      trde_tp: plan.orderType === 'limit' ? '0' : '3',
      cond_uv: '',
    }),
  };
}

export function prepareKiwoomAmend(
  credentials: KiwoomCredentials,
  plan: TradingPlanInput,
  input: { orderNo: string; quantity?: number | null; price: number },
): PreparedExchangeRequest {
  if (!input.orderNo.trim()) throw new Error('KIWOOM_ORDER_ID_REQUIRED');
  if (!Number.isFinite(input.price) || input.price <= 0) throw new Error('KIWOOM_AMEND_PRICE_INVALID');
  if (plan.market.toUpperCase() === 'US') {
    if (input.quantity != null) throw new Error('KIWOOM_US_AMEND_QUANTITY_NOT_SUPPORTED');
    return {
      method: 'POST',
      path: '/api/us/ordr',
      query: '',
      headers: kiwoomOrderHeaders(credentials, 'ust20002'),
      body: jsonBody({
        orig_ord_no: input.orderNo,
        stex_tp: kiwoomUsExchange(plan),
        stk_cd: plan.symbol.trim().toUpperCase(),
        mdfy_uv: String(input.price),
        stop_pric: '',
      }),
    };
  }
  if (!Number.isSafeInteger(input.quantity) || Number(input.quantity) <= 0) {
    throw new Error('KIWOOM_AMEND_QUANTITY_REQUIRED');
  }
  return {
    method: 'POST',
    path: '/api/dostk/ordr',
    query: '',
    headers: kiwoomOrderHeaders(credentials, 'kt10002'),
    body: jsonBody({
      dmst_stex_tp: kiwoomDomesticExchange(plan),
      orig_ord_no: input.orderNo,
      stk_cd: plan.symbol.trim().toUpperCase(),
      mdfy_qty: String(input.quantity),
      mdfy_uv: String(input.price),
      mdfy_cond_uv: '',
    }),
  };
}

export function prepareKiwoomCancel(
  credentials: KiwoomCredentials,
  plan: TradingPlanInput,
  input: { orderNo: string; quantity: number },
): PreparedExchangeRequest {
  if (!input.orderNo.trim()) throw new Error('KIWOOM_ORDER_ID_REQUIRED');
  if (!Number.isSafeInteger(input.quantity) || input.quantity < 0) throw new Error('KIWOOM_CANCEL_QUANTITY_INVALID');
  if (plan.market.toUpperCase() === 'US') {
    return {
      method: 'POST',
      path: '/api/us/ordr',
      query: '',
      headers: kiwoomOrderHeaders(credentials, 'ust20003'),
      body: jsonBody({
        orig_ord_no: input.orderNo,
        stex_tp: kiwoomUsExchange(plan),
        stk_cd: plan.symbol.trim().toUpperCase(),
      }),
    };
  }
  return {
    method: 'POST',
    path: '/api/dostk/ordr',
    query: '',
    headers: kiwoomOrderHeaders(credentials, 'kt10003'),
    body: jsonBody({
      dmst_stex_tp: kiwoomDomesticExchange(plan),
      orig_ord_no: input.orderNo,
      stk_cd: plan.symbol.trim().toUpperCase(),
      cncl_qty: String(input.quantity),
    }),
  };
}


export function prepareKiwoomDomesticOrderHistory(
  credentials: KiwoomCredentials,
  plan: TradingPlanInput,
  orderNo: string,
  orderDate: string,
): PreparedExchangeRequest {
  if (!/^\d{8}$/.test(orderDate)) throw new Error('KIWOOM_ORDER_DATE_INVALID');
  if (!orderNo.trim()) throw new Error('KIWOOM_ORDER_ID_REQUIRED');
  return {
    method: 'POST',
    path: '/api/dostk/acnt',
    query: '',
    headers: kiwoomOrderHeaders(credentials, 'kt00007'),
    body: jsonBody({
      stk_bond_tp: '1',
      sell_tp: '0',
      qry_tp: '1',
      dmst_stex_tp: '%',
      ord_dt: orderDate,
      stk_cd: plan.symbol.trim().toUpperCase(),
      fr_ord_no: orderNo.trim(),
    }),
  };
}

export function prepareKiwoomUsOrderHistory(
  credentials: KiwoomCredentials,
  plan: TradingPlanInput,
  orderNo: string,
  orderDate: string,
): PreparedExchangeRequest {
  if (!/^\d{8}$/.test(orderDate)) throw new Error('KIWOOM_ORDER_DATE_INVALID');
  if (!orderNo.trim()) throw new Error('KIWOOM_ORDER_ID_REQUIRED');
  return {
    method: 'POST',
    path: '/api/us/acnt',
    query: '',
    headers: kiwoomOrderHeaders(credentials, 'ust21150'),
    body: jsonBody({
      query_tp: '1',
      slby_tp: '0',
      ord_dt: orderDate,
      stex_tp: kiwoomUsExchange(plan),
      stk_cd: plan.symbol.trim().toUpperCase(),
      oppo_trde_tp: '%',
      fr_ord_no: orderNo.trim(),
    }),
  };
}

export function prepareKiwoomOrderable(credentials: KiwoomCredentials, plan: TradingPlanInput): PreparedExchangeRequest {
  if (!credentials.accessToken) throw new Error('KIWOOM_ACCESS_TOKEN_REQUIRED');
  return {
    method: 'POST', path: '/api/dostk/acnt', query: '',
    headers: {
      Authorization: `Bearer ${credentials.accessToken}`,
      'Content-Type': 'application/json;charset=UTF-8',
      'api-id': 'kt00010',
    },
    body: jsonBody({ stk_cd: plan.symbol.trim().toUpperCase(),
      trde_tp: plan.side === 'buy' ? '2' : '1', uv: kiwoomOrderabilityPrice(plan, 'KR') }),
  };
}

export function prepareKiwoomUnfilled(credentials: KiwoomCredentials): PreparedExchangeRequest {
  if (!credentials.accessToken) throw new Error('KIWOOM_ACCESS_TOKEN_REQUIRED');
  return {
    method: 'POST', path: '/api/dostk/acnt', query: '',
    headers: {
      Authorization: `Bearer ${credentials.accessToken}`,
      'Content-Type': 'application/json;charset=UTF-8',
      'api-id': 'ka10075',
    },
    // Inspect both sides and KRX/NXT across the account. A target-symbol-only
    // query cannot rule out orphan or competing orders in another instrument.
    body: jsonBody({ all_stk_tp: '0', trde_tp: '0', stex_tp: '0' }),
  };
}

export function redactPreparedRequest(request: PreparedExchangeRequest) {
  const hidden = new Set(['authorization', 'access-key', 'access-sign', 'access-passphrase']);
  return {
    ...request,
    headers: Object.fromEntries(Object.entries(request.headers).map(([key, value]) => [
      key, hidden.has(key.toLowerCase()) ? '[REDACTED]' : value,
    ])),
    body: request.path === '/oauth2/token' ? '[REDACTED]' : request.body,
  };
}
