import type { TradingRepository } from './trade-automation.repository';
import { readBoundedTradingProviderJson } from './trading-provider-response.service';
import { kiwoomRecoveryOrderIdentityValid, kiwoomReadonlyRecoverySnapshot, readCompleteKiwoomOrderRows,
  kiwoomReadonlyRecoveryRequestValid } from './kiwoom-readonly-order-recovery.service';
import { TradeAutomationService, liveCapabilityDecision, subtractQuantity } from './trade-automation.service';
import { decryptTradingCredentials } from './trade-credential-vault.service';
import { isTransientTradingProviderError, tradingProviderHttpErrorCode, tradingProviderNetworkErrorCode, tradingProviderTimeoutCode } from './trade-provider-http-error.service';
import {
  prepareBitgetOrderQuery,
  prepareBitgetOrderQueryById,
  prepareKiwoomDomesticOrderHistory,
  prepareKiwoomToken,
  prepareKiwoomUnfilled,
  prepareKiwoomUsOrderHistory,
  prepareKiwoomUsUnfilled,
  prepareTossOpenOrders,
  prepareTossOrderQuery,
  prepareTossToken,
  prepareUpbitOrderQuery,
  type BitgetCredentials,
  type KiwoomCredentials,
  type PreparedExchangeRequest,
  type TossCredentials,
  type UpbitCredentials,
} from './trade-exchange-adapters.service';
import type {
  TradingExchangeOrderSnapshot,
  TradingFill,
  TradingOrder,
  TradingOrderState,
  TradingPlan,
} from './trade-automation.types';

type ExchangePayload = Record<string, unknown>;

const BASE_URLS = {
  bitget: 'https://api.bitget.com',
  upbit: 'https://api.upbit.com',
  kiwoom: 'https://api.kiwoom.com',
  toss: 'https://openapi.tossinvest.com',
};

const QUANTITY_EPSILON = 1e-12;

// 거래소 조회가 "설정/권한" 때문에 막힌 경우를 나타내는 차단 코드.
// 이런 코드는 운영자가 env/정책을 되돌리면 즉시 정상화될 수 있으므로
// 영구 수동 검토로 고정하지 않고 제한 재시도를 예약한다.
const CONFIG_RECOVERABLE_RECOVERY_BLOCKS = new Set<string>([
  'SPOT_LIVE_EXECUTION_AUTHORITY_MISMATCH',
  'FUTURES_LIVE_EXECUTION_AUTHORITY_MISMATCH',
  'SPOT_LIVE_PROVIDER_GATE_OFF',
  'LIVE_TRADING_OFF',
  'ORDER_EXECUTION_ENABLED_OFF',
  'LIVE_TRADING_ACTIVATION_APPROVED_OFF',
  'SPOT_LIVE_LIMITED_ACTIVATION_APPROVED_OFF',
  'REAL_ORDER_ENABLED_OFF',
  'PRIVATE_TRADING_API_ALLOWED_OFF',
]);

function configRecoverableRecoveryBlock(code: string): boolean {
  return CONFIG_RECOVERABLE_RECOVERY_BLOCKS.has(code)
    || code.startsWith('SPOT_LIVE_CAPABILITY_MISSING_')
    || code.startsWith('FUTURES_LIVE_CAPABILITY_MISSING_');
}

function isRecord(value: unknown): value is ExchangePayload {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  if (typeof value !== 'number' && (typeof value !== 'string'
    || !/^-?\d+(?:\.\d+)?$/u.test(value))) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function knownFilledQuantity(value: unknown, provider: string): number {
  const quantity = finiteNumber(value);
  if (quantity === null || quantity < 0) throw new Error(`${provider}_ORDER_FILLED_QUANTITY_UNKNOWN`);
  return quantity;
}

export function assertReadonlyOrderRecoveryRequest(baseUrl: string, request: PreparedExchangeRequest) {
  const read = request.method === 'GET' && request.body === null;
  const token = request.method === 'POST' && request.path === '/oauth2/token' && request.query === '';
  const valid = baseUrl === BASE_URLS.bitget ? read && request.path === '/api/v2/mix/order/detail'
    : baseUrl === BASE_URLS.upbit ? read && request.path === '/v1/order'
    : baseUrl === BASE_URLS.toss ? token || read && (request.path === '/api/v1/orders'
      || /^\/api\/v1\/orders\/[^/?#]+$/u.test(request.path))
    : baseUrl === BASE_URLS.kiwoom ? token || kiwoomReadonlyRecoveryRequestValid(request)
    : false;
  if (!valid || request.query.includes('#') || request.query.includes('?')) {
    throw new Error('ORDER_RECOVERY_READONLY_TRANSPORT_REQUIRED');
  }
}

function text(value: unknown): string | null {
  const parsed = String(value ?? '').trim();
  return parsed ? parsed : null;
}

function timestamp(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  const date = Number.isFinite(numeric) && numeric > 0
    ? new Date(numeric < 10_000_000_000 ? numeric * 1_000 : numeric)
    : new Date(String(value));
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function invalidResponseCode(baseUrl: string) {
  if (baseUrl.includes('bitget.com')) return 'BITGET_INVALID_RESPONSE';
  if (baseUrl.includes('upbit.com')) return 'UPBIT_INVALID_RESPONSE';
  if (baseUrl.includes('kiwoom.com')) return 'KIWOOM_INVALID_RESPONSE';
  if (baseUrl.includes('tossinvest.com')) return 'TOSS_INVALID_RESPONSE';
  return 'EXCHANGE_INVALID_RESPONSE';
}

async function sendRecoveryResponse(baseUrl: string, request: PreparedExchangeRequest) {
  assertReadonlyOrderRecoveryRequest(baseUrl, request);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  try {
    const url = `${baseUrl}${request.path}${request.query ? `?${request.query}` : ''}`;
    const response = await fetch(url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      signal: controller.signal,
      redirect: 'error',
    });
    if (!response.ok) throw new Error(tradingProviderHttpErrorCode(baseUrl, response.status));
    const payload = await readBoundedTradingProviderJson(response, { signal: controller.signal,
      invalidCode: invalidResponseCode(baseUrl), boundCode: 'ORDER_RECOVERY_RESPONSE_BOUND_EXCEEDED' });
    if (!isRecord(payload)) throw new Error(invalidResponseCode(baseUrl));
    return { payload, apiId: response.headers.get('api-id'),
      contYn: response.headers.get('cont-yn'), nextKey: response.headers.get('next-key') };
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw new Error(tradingProviderTimeoutCode(baseUrl));
    if (error instanceof TypeError) throw new Error(tradingProviderNetworkErrorCode(baseUrl));
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function sendRecoveryRequest(baseUrl: string, request: PreparedExchangeRequest) {
  return (await sendRecoveryResponse(baseUrl, request)).payload;
}

function bitgetData(payload: ExchangePayload, expectedClientOid: string) {
  const code = text(payload.code);
  if (!code || !/^\d{5}$/u.test(code)) throw new Error('BITGET_INVALID_RESPONSE');
  if (code !== '00000') throw new Error(`BITGET_${code}`);
  const candidate = payload.data;
  if (!isRecord(candidate)) throw new Error('BITGET_INVALID_RESPONSE');
  if (text(candidate.clientOid) !== expectedClientOid) throw new Error('BITGET_INVALID_RESPONSE');
  return candidate;
}

function upbitData(payload: ExchangePayload, expectedIdentifier: string) {
  if (payload.error) throw new Error('UPBIT_ORDER_LOOKUP_FAILED');
  if (text(payload.identifier) !== expectedIdentifier) throw new Error('UPBIT_INVALID_RESPONSE');
  return payload;
}

function stateFromBitget(status: string, filledQuantity: number): TradingExchangeOrderSnapshot['state'] | null {
  if (['live', 'new', 'init', 'pending', 'accepted'].includes(status)) {
    return filledQuantity > 0 ? 'PARTIALLY_FILLED' : 'ACCEPTED';
  }
  if (['partially_filled', 'partial_fill', 'partial-filled'].includes(status)) return 'PARTIALLY_FILLED';
  if (['filled', 'full_fill', 'completed'].includes(status)) return 'FILLED';
  if (['cancelled', 'canceled'].includes(status)) return 'CANCELED';
  if (['rejected', 'failed'].includes(status)) return 'REJECTED';
  return null;
}

function stateFromUpbit(status: string, filledQuantity: number): TradingExchangeOrderSnapshot['state'] | null {
  if (['wait', 'watch'].includes(status)) return filledQuantity > 0 ? 'PARTIALLY_FILLED' : 'ACCEPTED';
  if (status === 'done') return 'FILLED';
  if (status === 'cancel') return 'CANCELED';
  return null;
}

function fillFromRow(row: ExchangePayload, fallbackId: string, fallbackTime: string | null): TradingFill | null {
  const price = finiteNumber(row.price ?? row.fillPrice ?? row.trade_price);
  const quantity = finiteNumber(row.quantity ?? row.size ?? row.volume ?? row.fillQuantity ?? row.fillSz);
  if (price === null || price <= 0 || quantity === null || quantity <= 0) return null;
  return {
    id: text(row.id ?? row.tradeId ?? row.uuid) ?? fallbackId,
    price,
    quantity,
    feeAmount: finiteNumber(row.feeAmount ?? row.fee ?? row.paid_fee),
    feeCurrency: text(row.feeCurrency ?? row.feeCcy ?? row.fee_currency),
    filledAt: timestamp(row.filledAt ?? row.trade_time_utc ?? row.created_at ?? row.uTime) ?? fallbackTime ?? new Date(0).toISOString(),
  };
}

function bitgetSnapshot(payload: ExchangePayload, plan: TradingPlan, order: TradingOrder): TradingExchangeOrderSnapshot {
  const row = bitgetData(payload, order.clientOrderId);
  if (text(row.symbol)?.toUpperCase() !== plan.symbol.toUpperCase()) {
    throw new Error('BITGET_ORDER_IDENTITY_MISMATCH');
  }
  const exchangeOrderId = text(row.orderId ?? row.order_id);
  if (!exchangeOrderId || !/^[1-9]\d{0,39}$/u.test(exchangeOrderId)) throw new Error('BITGET_ORDER_IDENTITY_MISMATCH');
  const providerStatusCode = String(row.status ?? row.state ?? '').toLowerCase();
  const requestedQuantity = finiteNumber(row.size ?? row.quantity ?? row.qty) ?? order.requestedQuantity;
  const filledQuantity = knownFilledQuantity(row.baseVolume ?? row.filledQty ?? row.filledQuantity ?? row.accBaseVolume, 'BITGET');
  const remainingQuantity = requestedQuantity === null ? null : subtractQuantity(requestedQuantity, filledQuantity);
  const state = stateFromBitget(providerStatusCode, filledQuantity);
  if (!state) throw new Error('BITGET_ORDER_STATUS_UNKNOWN');
  const updatedAt = timestamp(row.uTime ?? row.updatedTime ?? row.updated_at);
  const rawFills = Array.isArray(row.fills) ? row.fills.filter(isRecord) : [];
  const fills = rawFills.map((fill, index) => fillFromRow(fill, `bitget-${order.id}-${index}`, updatedAt)).filter((fill): fill is TradingFill => fill !== null);
  return {
    exchangeOrderId,
    state,
    requestedQuantity,
    filledQuantity,
    remainingQuantity,
    averageFillPrice: finiteNumber(row.priceAvg ?? row.averagePrice ?? row.avgPrice),
    fills,
    feeAmount: finiteNumber(row.feeAmount ?? row.fee),
    feeCurrency: text(row.feeCurrency ?? row.feeCcy),
    exchangeCreatedAt: timestamp(row.cTime ?? row.createdTime ?? row.created_at),
    exchangeUpdatedAt: updatedAt,
    cancelable: state === 'ACCEPTED' || state === 'PARTIALLY_FILLED',
    providerStatusCode,
  };
}

function bitgetSnapshotByOrderId(
  payload: ExchangePayload, plan: TradingPlan, order: TradingOrder,
): TradingExchangeOrderSnapshot {
  const code = text(payload.code);
  if (!code || !/^\d{5}$/u.test(code)) throw new Error('BITGET_INVALID_RESPONSE');
  if (code !== '00000') throw new Error(`BITGET_${code}`);
  const candidate = payload.data;
  if (!isRecord(candidate)) throw new Error('BITGET_INVALID_RESPONSE');
  const providerOrderId = text(candidate.orderId ?? candidate.order_id);
  if (!providerOrderId) throw new Error('BITGET_ORDER_IDENTITY_MISMATCH');
  if (order.exchangeOrderId && providerOrderId !== order.exchangeOrderId) {
    throw new Error('BITGET_ORDER_IDENTITY_MISMATCH');
  }
  return bitgetSnapshot(payload, plan, { ...order, clientOrderId: text(candidate.clientOid) ?? order.clientOrderId });
}

function upbitSnapshot(payload: ExchangePayload, plan: TradingPlan, order: TradingOrder): TradingExchangeOrderSnapshot {
  const row = upbitData(payload, order.clientOrderId);
  const expectedMarket = `KRW-${plan.symbol.toUpperCase().replace(/^KRW-/, '')}`;
  if (text(row.market)?.toUpperCase() !== expectedMarket) throw new Error('UPBIT_ORDER_IDENTITY_MISMATCH');
  const providerStatusCode = String(row.state ?? '').toLowerCase();
  const quoteSized = row.ord_type === 'price';
  if (quoteSized && (plan.orderType !== 'market' || plan.side !== 'buy' || row.side !== 'bid'
    || finiteNumber(plan.quoteAmount) === null || Number(plan.quoteAmount) <= 0
    || finiteNumber(row.price) === null || Number(row.price) <= 0 || Number(row.price) > Number(plan.quoteAmount)
    || row.volume !== null && row.volume !== undefined)) {
    throw new Error('UPBIT_QUOTE_ORDER_CONTRACT_MISMATCH');
  }
  // The submitted market-buy request is denominated in KRW. Its estimated
  // plan quantity is not a promised base-asset quantity at the exchange.
  const requestedQuantity = quoteSized ? null : finiteNumber(row.volume) ?? order.requestedQuantity;
  const filledQuantity = knownFilledQuantity(row.executed_volume, 'UPBIT');
  const remainingQuantity = finiteNumber(row.remaining_volume)
    ?? (requestedQuantity === null ? null : subtractQuantity(requestedQuantity, filledQuantity));
  const state = stateFromUpbit(providerStatusCode, filledQuantity);
  if (!state) throw new Error('UPBIT_ORDER_STATUS_UNKNOWN');
  const rawFills = Array.isArray(row.trades) ? row.trades.filter(isRecord) : [];
  const createdAt = timestamp(row.created_at);
  const fills = rawFills.map((fill, index) => fillFromRow(fill, `upbit-${order.id}-${index}`, createdAt)).filter((fill): fill is TradingFill => fill !== null);
  const weightedValue = fills.reduce((sum, fill) => sum + fill.price * fill.quantity, 0);
  const weightedQuantity = fills.reduce((sum, fill) => sum + fill.quantity, 0);
  return {
    exchangeOrderId: text(row.uuid) ?? order.exchangeOrderId,
    state,
    requestedQuantity,
    filledQuantity,
    remainingQuantity,
    // For ord_type=price this is the entire quote-currency spend, NOT a unit
    // fill price. Only actual trades can supply the weighted average.
    averageFillPrice: weightedQuantity > 0 && quantitiesMatch(weightedQuantity, filledQuantity)
      ? weightedValue / weightedQuantity : null,
    fills,
    feeAmount: finiteNumber(row.paid_fee),
    feeCurrency: 'KRW',
    exchangeCreatedAt: createdAt,
    exchangeUpdatedAt: fills.length > 0 ? fills[fills.length - 1].filledAt : createdAt,
    cancelable: state === 'ACCEPTED' || state === 'PARTIALLY_FILLED',
    providerStatusCode,
  };
}


/**
 * Pure decision for an Upbit quote-sized (ord_type=price) buy that the provider
 * executed beyond the approved KRW amount. Returns the exact provider terminal
 * state plus the ledger patch, or a non-terminal code so the caller keeps the
 * order in manual review. It never pretends the violation did not happen.
 */
export function upbitContractViolationSnapshot(
  payload: ExchangePayload, plan: TradingPlan, order: TradingOrder,
): { state: TradingOrderState; patch: TradingOrder; metadata: Record<string, unknown> }
  | { state: null; errorCode: string } {
  const row = upbitData(payload, order.clientOrderId);
  const expectedMarket = `KRW-${plan.symbol.toUpperCase().replace(/^KRW-/, '')}`;
  if (text(row.market)?.toUpperCase() !== expectedMarket) {
    return { state: null, errorCode: 'UPBIT_ORDER_IDENTITY_MISMATCH' };
  }
  if (row.ord_type !== 'price') {
    return { state: null, errorCode: 'UPBIT_QUOTE_ORDER_CONTRACT_MISMATCH' };
  }
  const providerStatusCode = String(row.state ?? '').toLowerCase();
  const filledQuantity = knownFilledQuantity(row.executed_volume, 'UPBIT');
  const state = stateFromUpbit(providerStatusCode, filledQuantity);
  if (!state) return { state: null, errorCode: 'UPBIT_ORDER_STATUS_UNKNOWN' };
  if (state === 'ACCEPTED' || state === 'PARTIALLY_FILLED') {
    return { state: null, errorCode: 'UPBIT_QUOTE_ORDER_CONTRACT_MISMATCH' };
  }
  const rawFills = Array.isArray(row.trades) ? row.trades.filter(isRecord) : [];
  const createdAt = timestamp(row.created_at);
  const fills = rawFills
    .map((fill, index) => fillFromRow(fill, `upbit-${order.id}-${index}`, createdAt))
    .filter((fill): fill is TradingFill => fill !== null);
  const weightedValue = fills.reduce((sum, fill) => sum + fill.price * fill.quantity, 0);
  const weightedQuantity = fills.reduce((sum, fill) => sum + fill.quantity, 0);
  const now = new Date().toISOString();
  const patch: TradingOrder = {
    ...order,
    exchangeOrderId: text(row.uuid) ?? order.exchangeOrderId,
    requestedQuantity: null,
    filledQuantity,
    remainingQuantity: finiteNumber(row.remaining_volume) ?? 0,
    averageFillPrice: weightedQuantity > 0 && quantitiesMatch(weightedQuantity, filledQuantity)
      ? weightedValue / weightedQuantity : null,
    fills,
    feeAmount: finiteNumber(row.paid_fee) ?? order.feeAmount ?? null,
    feeCurrency: 'KRW',
    exchangeCreatedAt: createdAt,
    exchangeUpdatedAt: fills.length > 0 ? fills[fills.length - 1].filledAt : createdAt,
    cancelable: false,
    providerStatusCode,
    retryCount: 0,
    nextRetryAt: null,
    lastReconciledAt: now,
    // Deliberately preserved: this order violated the approved amount contract.
    lastErrorCode: 'UPBIT_QUOTE_ORDER_CONTRACT_MISMATCH',
    manualReviewRequired: true,
    updatedAt: now,
  };
  return {
    state,
    patch,
    metadata: {
      exchangeOrderId: patch.exchangeOrderId,
      filledQuantity,
      averageFillPrice: patch.averageFillPrice,
      feeAmount: patch.feeAmount ?? undefined,
      providerStatusCode,
      errorCode: 'UPBIT_QUOTE_ORDER_CONTRACT_MISMATCH',
      manualReviewRequired: true,
      approvedQuoteAmount: finiteNumber(plan.quoteAmount),
      providerQuoteAmount: finiteNumber(row.price),
      contractViolationAdjudicated: true,
      orderResubmitted: false,
      recoveryRequired: false,
    },
  };
}

function tossData(payload: ExchangePayload) {
  if (payload.error) throw new Error('TOSS_ORDER_LOOKUP_FAILED');
  const code = text(payload.code ?? payload.return_code);
  if (code && !['0', '00000', 'SUCCESS'].includes(code.toUpperCase())) {
    throw new Error(/^\d{1,6}$/u.test(code) ? `TOSS_${code}` : 'TOSS_ORDER_LOOKUP_FAILED');
  }
  return isRecord(payload.result) ? payload.result : payload;
}

function tossToken(payload: ExchangePayload) {
  const row = isRecord(payload.result) ? payload.result : isRecord(payload.data) ? payload.data : payload;
  const token = text(row.access_token ?? row.accessToken ?? payload.access_token);
  if (!token) throw new Error('TOSS_TOKEN_MISSING');
  return token;
}

function stateFromToss(status: string, filledQuantity: number): TradingExchangeOrderSnapshot['state'] | null {
  if (['open', 'pending', 'accepted', 'waiting'].includes(status)) {
    return filledQuantity > 0 ? 'PARTIALLY_FILLED' : 'ACCEPTED';
  }
  if (['partially_filled', 'partial_fill', 'partial-filled'].includes(status)) return 'PARTIALLY_FILLED';
  if (['filled', 'completed', 'done'].includes(status)) return 'FILLED';
  if (['cancelled', 'canceled', 'cancel'].includes(status)) return 'CANCELED';
  if (['rejected', 'failed', 'expired'].includes(status)) return 'REJECTED';
  return null;
}

function tossSnapshot(payload: ExchangePayload, plan: TradingPlan, order: TradingOrder): TradingExchangeOrderSnapshot {
  const row = tossData(payload);
  const orderId = text(row.orderId ?? row.order_id);
  if (!orderId || (order.exchangeOrderId && order.exchangeOrderId !== orderId)) {
    throw new Error('TOSS_ORDER_IDENTITY_MISMATCH');
  }
  if (text(row.symbol)?.toUpperCase() !== plan.symbol.toUpperCase()) throw new Error('TOSS_ORDER_IDENTITY_MISMATCH');
  const execution = isRecord(row.execution) ? row.execution : {};
  const requestedQuantity = finiteNumber(row.quantity) ?? order.requestedQuantity;
  const filledQuantity = knownFilledQuantity(execution.filledQuantity ?? row.filledQuantity ?? row.executedQuantity, 'TOSS');
  const remainingQuantity = finiteNumber(row.remainingQuantity)
    ?? (requestedQuantity === null ? null : subtractQuantity(requestedQuantity, filledQuantity));
  const providerStatusCode = String(row.status ?? row.orderStatus ?? row.state ?? '').toLowerCase();
  const state = stateFromToss(providerStatusCode, filledQuantity);
  if (!state) throw new Error('TOSS_ORDER_STATUS_UNKNOWN');
  return {
    exchangeOrderId: orderId,
    state,
    requestedQuantity,
    filledQuantity,
    remainingQuantity,
    averageFillPrice: finiteNumber(execution.averageFillPrice ?? execution.averagePrice ?? row.averageFillPrice),
    fills: [],
    feeAmount: finiteNumber(execution.feeAmount ?? row.feeAmount),
    feeCurrency: text(execution.feeCurrency ?? row.feeCurrency),
    exchangeCreatedAt: timestamp(row.createdAt ?? row.created_at),
    exchangeUpdatedAt: timestamp(row.updatedAt ?? row.updated_at ?? execution.updatedAt),
    cancelable: state === 'ACCEPTED' || state === 'PARTIALLY_FILLED',
    providerStatusCode,
  };
}

function tossOpenOrderId(payload: ExchangePayload, expectedClientOrderId: string) {
  tossData(payload); // An error envelope cannot prove absence or ownership.
  const result = payload.result;
  const values = Array.isArray(result)
    ? result
    : isRecord(result) && Array.isArray(result.orders) ? result.orders : null;
  if (!values || values.some((row) => !isRecord(row))) throw new Error('TOSS_OPEN_ORDER_RESPONSE_INVALID');
  const matching = values.filter((row: ExchangePayload) => text(row.clientOrderId ?? row.client_order_id) === expectedClientOrderId);
  if (matching.length > 1) throw new Error('TOSS_RECOVERY_ORDER_ROW_AMBIGUOUS');
  const orderId = matching.length === 1 ? text(matching[0].orderId ?? matching[0].order_id) : null;
  if (matching.length === 1 && !orderId) throw new Error('TOSS_ORDER_IDENTITY_MISMATCH');
  return orderId;
}

function assertKiwoom(payload: ExchangePayload) {
  const raw = payload.return_code ?? payload.returnCode ?? payload.code;
  if (raw == null || !['0', '00000', '20'].includes(String(raw))) {
    throw new Error(`KIWOOM_${String(raw ?? 'INVALID_RESPONSE')}`);
  }
  return payload;
}

function kiwoomToken(payload: ExchangePayload) {
  const nested = isRecord(payload.data) ? payload.data : null;
  const token = text(payload.token ?? nested?.token);
  if (!token) throw new Error('KIWOOM_TOKEN_MISSING');
  return token;
}

function kiwoomOrderDate(value: string) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error('KIWOOM_ORDER_DATE_INVALID');
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${map.year}${map.month}${map.day}`;
}

function quantitiesMatch(left: number, right: number) {
  return Math.abs(left - right) <= QUANTITY_EPSILON * Math.max(1, Math.abs(left), Math.abs(right));
}

function mergeFills(order: TradingOrder, snapshot: TradingExchangeOrderSnapshot) {
  const merged = new Map((order.fills ?? []).map((fill) => [fill.id, fill]));
  for (const fill of snapshot.fills) {
    const existing = merged.get(fill.id);
    if (existing && (existing.price !== fill.price || existing.quantity !== fill.quantity
      || existing.filledAt !== fill.filledAt)) {
      throw new Error('RECONCILIATION_FILL_ID_MISMATCH');
    }
    merged.set(fill.id, fill);
  }
  return [...merged.values()].sort((left, right) => (
    left.filledAt.localeCompare(right.filledAt) || left.id.localeCompare(right.id)
  ));
}

function validateSnapshot(order: TradingOrder, snapshot: TradingExchangeOrderSnapshot, plan: TradingPlan): TradingExchangeOrderSnapshot {
  if (!Number.isFinite(snapshot.filledQuantity) || snapshot.filledQuantity < 0
    || snapshot.requestedQuantity !== null && (!Number.isFinite(snapshot.requestedQuantity) || snapshot.requestedQuantity <= 0)
    || snapshot.remainingQuantity !== null && (!Number.isFinite(snapshot.remainingQuantity) || snapshot.remainingQuantity < 0)) {
    throw new Error('RECONCILIATION_QUANTITY_INVALID');
  }
  if (order.exchangeOrderId && snapshot.exchangeOrderId && order.exchangeOrderId !== snapshot.exchangeOrderId) {
    throw new Error('RECONCILIATION_ORDER_ID_MISMATCH');
  }
  const quoteSized = plan.exchange === 'upbit' && plan.orderType === 'market' && plan.side === 'buy'
    && Number(plan.quoteAmount) > 0 && snapshot.requestedQuantity === null;
  const storedRequestedQuantity = quoteSized ? null : order.requestedQuantity;
  if (storedRequestedQuantity !== null && snapshot.requestedQuantity !== null
    && !quantitiesMatch(storedRequestedQuantity, snapshot.requestedQuantity)) {
    throw new Error('RECONCILIATION_REQUESTED_QUANTITY_MISMATCH');
  }
  if (snapshot.filledQuantity + QUANTITY_EPSILON < order.filledQuantity) {
    throw new Error('RECONCILIATION_FILLED_QUANTITY_REGRESSION');
  }
  const requestedQuantity = snapshot.requestedQuantity ?? storedRequestedQuantity;
  if (requestedQuantity !== null && snapshot.filledQuantity > requestedQuantity + QUANTITY_EPSILON) {
    throw new Error('RECONCILIATION_FILLED_QUANTITY_EXCEEDED');
  }
  const expectedRemaining = requestedQuantity === null ? snapshot.remainingQuantity
    : Math.max(0, requestedQuantity - snapshot.filledQuantity);
  if (snapshot.remainingQuantity !== null && expectedRemaining !== null
    && !quantitiesMatch(snapshot.remainingQuantity, expectedRemaining)) {
    throw new Error('RECONCILIATION_REMAINING_QUANTITY_MISMATCH');
  }
  if (snapshot.state === 'FILLED' && requestedQuantity !== null
    && snapshot.filledQuantity + QUANTITY_EPSILON < requestedQuantity) {
    throw new Error('RECONCILIATION_TERMINAL_STATE_MISMATCH');
  }
  if (snapshot.state === 'PARTIALLY_FILLED' && requestedQuantity !== null
    && snapshot.filledQuantity + QUANTITY_EPSILON >= requestedQuantity) {
    throw new Error('RECONCILIATION_TERMINAL_STATE_REGRESSION');
  }
  const previousProviderState = String(order.providerStatusCode ?? '').toLowerCase();
  if (['filled', 'done', 'completed'].includes(previousProviderState) && snapshot.state !== 'FILLED') {
    throw new Error('RECONCILIATION_TERMINAL_STATE_REGRESSION');
  }
  const previousUpdatedAt = Date.parse(order.exchangeUpdatedAt ?? '');
  const snapshotUpdatedAt = Date.parse(snapshot.exchangeUpdatedAt ?? '');
  if (Number.isFinite(previousUpdatedAt) && Number.isFinite(snapshotUpdatedAt)
    && snapshotUpdatedAt < previousUpdatedAt) {
    throw new Error('RECONCILIATION_STALE_RESPONSE');
  }
  return {
    ...snapshot,
    exchangeOrderId: snapshot.exchangeOrderId ?? order.exchangeOrderId,
    requestedQuantity,
    remainingQuantity: snapshot.remainingQuantity ?? expectedRemaining,
    averageFillPrice: snapshot.averageFillPrice ?? order.averageFillPrice,
    fills: mergeFills(order, snapshot),
    feeAmount: snapshot.feeAmount ?? order.feeAmount ?? null,
    feeCurrency: snapshot.feeCurrency ?? order.feeCurrency ?? null,
    exchangeCreatedAt: order.exchangeCreatedAt ?? snapshot.exchangeCreatedAt,
    exchangeUpdatedAt: snapshot.exchangeUpdatedAt ?? order.exchangeUpdatedAt ?? null,
  };
}

function transientRecoveryError(code: string) {
  return isTransientTradingProviderError(code)
    || /^(BITGET|UPBIT|KIWOOM|TOSS)_HTTP_404$/.test(code);
}

export class TradeOrderRecoveryService {
  private automation: TradeAutomationService;

  constructor(private repository: TradingRepository) {
    this.automation = new TradeAutomationService(repository);
  }

  /**
   * operatorAdjudication: 운영자가 명시적으로 재판정을 요청한 경우에만 manualReviewRequired
   * 플래그를 넘겨 읽기 전용 거래소 조회를 다시 수행한다. 이 경로가 없으면 설정/권한 문제로
   * 한 번 manual 이 붙은 주문은(예: 12/09 SPOT_LIVE_EXECUTION_AUTHORITY_MISMATCH) 영원히
   * 원장에 남아 24시간 운용 중 계획이 SUBMITTED 로 고착된다. 조회는 GET 전용이며
   * 어떤 주문/취소도 전송하지 않는다(assertReadonlyOrderRecoveryRequest 강제).
   */
  async reconcile(
    userId: string,
    plan: TradingPlan,
    order: TradingOrder,
    options: { operatorAdjudication?: boolean } = {},
  ) {
    if (order.userId !== userId || plan.userId !== userId || order.planId !== plan.id) throw new Error('USER_SCOPE_MISMATCH');
    if (order.state !== 'RECOVERY_REQUIRED') return order;
    // An adjudication for an already-flagged quote-amount contract violation may
    // run exactly once (the order leaves RECOVERY_REQUIRED afterwards), but it
    // must not be hammered when the provider order is still live.
    const contractAdjudication = order.manualReviewRequired
      && plan.exchange === 'upbit' && order.retryCount < 3
      && order.lastErrorCode === 'UPBIT_QUOTE_ORDER_CONTRACT_MISMATCH';
    const operatorOverride = options.operatorAdjudication === true
      && order.manualReviewRequired === true
      && order.lastErrorCode !== 'UPBIT_QUOTE_ORDER_CONTRACT_MISMATCH';
    if (order.manualReviewRequired && !contractAdjudication && !operatorOverride) return order;
    if (order.nextRetryAt && Date.parse(order.nextRetryAt) > Date.now()) return order;

    const connection = await this.repository.getConnection(userId, plan.exchange);
    if (!connection?.configured || !connection.encryptedCredentials) {
      return this.pending(order, 'RECOVERY_CONNECTION_NOT_CONFIGURED', true);
    }
    if (connection.accountMode !== plan.accountMode) {
      return this.pending(order, 'RECOVERY_ACCOUNT_MODE_MISMATCH', true);
    }
    if (plan.accountMode === 'paper' || plan.accountMode === 'mock') {
      return this.pending(order, 'PAPER_ORDER_RECOVERY_REQUIRES_REVIEW', true);
    }
    const readCapability = liveCapabilityDecision(plan.exchange, 'OPEN_ORDER_READ');
    if (!readCapability.allowed) {
      const blockCode = readCapability.blockCodes[0] ?? 'SPOT_LIVE_OPEN_ORDER_READ_CAPABILITY_BLOCKED';
      // 설정/권한(env) 때문에 막힌 조회는 복구 가능성이 있으므로 재시도 예약,
      // 그 외(공급자 미지원·하드 거부)는 즉시 수동 검토로 남긴다.
      return this.pending(order, blockCode, !configRecoverableRecoveryBlock(blockCode));
    }
    if (plan.exchange === 'kiwoom' && !kiwoomRecoveryOrderIdentityValid(plan, order)) {
      return this.pending(
        order,
        'KIWOOM_RECOVERY_ORDER_ID_INVALID',
        true,
      );
    }

    try {
      const credentials = decryptTradingCredentials(connection.encryptedCredentials);
      let snapshot: TradingExchangeOrderSnapshot;

      if (plan.exchange === 'bitget') {
        try {
          snapshot = bitgetSnapshot(await sendRecoveryRequest(
            BASE_URLS.bitget,
            prepareBitgetOrderQuery(credentials as BitgetCredentials, plan.symbol, order.clientOrderId),
          ), plan, order);
        } catch (lookupError) {
          // clientOid 조회 실패(40109 등) → provider orderId 로 재조회.
          if (!order.exchangeOrderId || !/^[1-9]\d{0,39}$/u.test(order.exchangeOrderId)) throw lookupError;
          snapshot = bitgetSnapshotByOrderId(await sendRecoveryRequest(
            BASE_URLS.bitget,
            prepareBitgetOrderQueryById(credentials as BitgetCredentials, plan.symbol, order.exchangeOrderId),
          ), plan, order);
        }
      } else if (plan.exchange === 'upbit') {
        const upbitPayload = await sendRecoveryRequest(
          BASE_URLS.upbit,
          prepareUpbitOrderQuery(credentials as UpbitCredentials, order.clientOrderId),
        );
        try {
          snapshot = upbitSnapshot(upbitPayload, plan, order);
        } catch (contractError) {
          // A quote-sized (ord_type=price) order that the provider filled for
          // more KRW than the plan approved can never satisfy the contract.
          // It is still a real terminal order at the exchange, so the ledger
          // must record it instead of retrying forever — but the manual review
          // flag stays set and the violation code is preserved.
          if (!(contractError instanceof Error)
            || contractError.message !== 'UPBIT_QUOTE_ORDER_CONTRACT_MISMATCH') throw contractError;
          return await this.adjudicateQuoteContractViolation(order, plan, upbitPayload);
        }
      } else if (plan.exchange === 'toss') {
        const tossCredentials = credentials as TossCredentials;
        const tokenPayload = await sendRecoveryRequest(BASE_URLS.toss, prepareTossToken(tossCredentials));
        const authenticated = { ...tossCredentials, accessToken: tossToken(tokenPayload) };
        if (!order.exchangeOrderId) {
          const open = await sendRecoveryRequest(BASE_URLS.toss, prepareTossOpenOrders(authenticated, plan.symbol));
          const discovered = tossOpenOrderId(open, order.clientOrderId);
          if (!discovered) {
            return this.pending(order, 'TOSS_AMBIGUOUS_SUBMISSION_ORDER_ID_UNRESOLVED', true);
          }
          order.exchangeOrderId = discovered;
        }
        snapshot = tossSnapshot(await sendRecoveryRequest(
          BASE_URLS.toss,
          prepareTossOrderQuery(authenticated, order.exchangeOrderId),
        ), plan, order);
      } else {
        if (!order.exchangeOrderId) {
          return this.pending(order, 'KIWOOM_AMBIGUOUS_SUBMISSION_ORDER_ID_UNRESOLVED', true);
        }
        const kiwoomCredentials = credentials as KiwoomCredentials;
        const tokenPayload = assertKiwoom(await sendRecoveryRequest(BASE_URLS.kiwoom, prepareKiwoomToken(kiwoomCredentials)));
        const authenticated = { ...kiwoomCredentials, accessToken: kiwoomToken(tokenPayload) };
        const date = kiwoomOrderDate(order.createdAt);
        const readRows = (request: PreparedExchangeRequest) => readCompleteKiwoomOrderRows(request,
          (next) => sendRecoveryResponse(BASE_URLS.kiwoom, next));
        if (plan.market.toUpperCase() === 'US') {
          const open = await readRows(prepareKiwoomUsUnfilled(authenticated, plan, date));
          const result = kiwoomReadonlyRecoverySnapshot(open, plan, order, 'ust21050')
            ?? kiwoomReadonlyRecoverySnapshot(await readRows(
              prepareKiwoomUsOrderHistory(authenticated, plan, order.exchangeOrderId, date)), plan, order, 'ust21150');
          if (!result) throw new Error('KIWOOM_ORDER_LOOKUP_EMPTY');
          snapshot = result;
        } else {
          const open = await readRows(prepareKiwoomUnfilled(authenticated));
          const result = kiwoomReadonlyRecoverySnapshot(open, plan, order, 'ka10075')
            ?? kiwoomReadonlyRecoverySnapshot(await readRows(
              prepareKiwoomDomesticOrderHistory(authenticated, plan, order.exchangeOrderId, date)), plan, order, 'kt00007');
          if (!result) throw new Error('KIWOOM_ORDER_LOOKUP_EMPTY');
          snapshot = result;
        }
      }

      return await this.applySnapshot(order, snapshot, plan);
    } catch (error) {
      const rawCode = error instanceof Error ? error.message.split(':')[0] : '';
      const code = /^[A-Z][A-Z0-9_]{0,120}$/u.test(rawCode) ? rawCode : 'EXCHANGE_RECONCILIATION_FAILED';
      return this.pending(order, code, !transientRecoveryError(code));
    }
  }

  private async applySnapshot(order: TradingOrder, snapshot: TradingExchangeOrderSnapshot, plan: TradingPlan) {
    const validated = validateSnapshot(order, snapshot, plan);
    order.exchangeOrderId = validated.exchangeOrderId ?? order.exchangeOrderId;
    order.requestedQuantity = validated.requestedQuantity;
    order.remainingQuantity = validated.remainingQuantity;
    order.filledQuantity = validated.filledQuantity;
    order.averageFillPrice = validated.averageFillPrice;
    order.fills = validated.fills;
    order.feeAmount = validated.feeAmount;
    order.feeCurrency = validated.feeCurrency;
    order.exchangeCreatedAt = validated.exchangeCreatedAt;
    order.exchangeUpdatedAt = validated.exchangeUpdatedAt;
    order.cancelable = validated.cancelable;
    order.providerStatusCode = validated.providerStatusCode;
    order.retryCount = 0;
    order.nextRetryAt = null;
    order.lastReconciledAt = new Date().toISOString();
    order.lastErrorCode = null;
    order.manualReviewRequired = false;
    const cancellationIntent = Boolean(order.cancelRequestClaimId || order.cancelRequestedAt);
    return this.automation.transition(order, validated.state, 'EXCHANGE_ORDER_RECONCILED', {
      exchangeOrderId: order.exchangeOrderId,
      filledQuantity: order.filledQuantity,
      averageFillPrice: order.averageFillPrice,
      providerStatusCode: order.providerStatusCode,
      cancellationIntent,
      partialFillPreserved: validated.state === 'CANCELED' && validated.filledQuantity > 0,
      filledAfterCancelRequest: cancellationIntent && validated.state === 'FILLED',
      orderResubmitted: false,
      recoveryRequired: false,
    });
  }

  /**
   * Terminal adjudication of an Upbit quote-sized buy whose provider amount
   * exceeded the approved KRW amount. The provider is the source of truth for
   * what happened, so the fills are recorded exactly as executed, while the
   * contract violation is preserved as the order's error code and the order
   * stays flagged for manual review. Nothing is retried and nothing is hidden.
   */
  private async adjudicateQuoteContractViolation(
    order: TradingOrder, plan: TradingPlan, payload: ExchangePayload,
  ) {
    const decision = upbitContractViolationSnapshot(payload, plan, order);
    if (decision.state === null) return this.pending(order, decision.errorCode, true);
    const next = decision.patch;
    const fields: (keyof TradingOrder)[] = ['exchangeOrderId', 'requestedQuantity', 'filledQuantity',
      'remainingQuantity', 'averageFillPrice', 'fills', 'feeAmount', 'feeCurrency', 'exchangeCreatedAt',
      'exchangeUpdatedAt', 'cancelable', 'providerStatusCode', 'retryCount', 'nextRetryAt',
      'lastReconciledAt', 'lastErrorCode', 'manualReviewRequired', 'updatedAt'];
    for (const field of fields) {
      if (next[field] !== undefined) (order as unknown as Record<string, unknown>)[field] = next[field];
    }
    return this.automation.transition(
      order,
      decision.state,
      'EXCHANGE_ORDER_CONTRACT_VIOLATION_ADJUDICATED',
      decision.metadata,
    );
  }

  private async pending(order: TradingOrder, errorCode: string, manualReviewRequired: boolean) {
    const now = new Date();
    const retryCount = order.retryCount + 1;
    const requiresReview = manualReviewRequired || retryCount >= 3;
    const delayMs = Math.min(15 * 60_000, 30_000 * (2 ** Math.max(0, retryCount - 1)));
    order.retryCount = retryCount;
    order.lastErrorCode = errorCode;
    order.lastReconciledAt = now.toISOString();
    order.nextRetryAt = requiresReview ? null : new Date(now.getTime() + delayMs).toISOString();
    order.manualReviewRequired = requiresReview;
    order.updatedAt = now.toISOString();
    return this.automation.transition(
      order,
      'RECOVERY_REQUIRED',
      requiresReview ? 'EXCHANGE_RECONCILIATION_MANUAL_REVIEW' : 'EXCHANGE_RECONCILIATION_RETRY_SCHEDULED',
      {
        errorCode,
        retryCount,
        nextRetryAt: order.nextRetryAt,
        manualReviewRequired: requiresReview,
        cancellationIntent: Boolean(order.cancelRequestClaimId || order.cancelRequestedAt),
        submissionOutcome: 'unknown',
        // 설정/권한 때문에 조회 자체가 막힌 경우까지 전역 긴급정지를 걸면
        // 아무도 누르지 않는 한 자동매매가 영구히 멈춘다(24시간 운용 불가).
        // 실제 주문 결과를 확인하려다 실패한 경우에만 전역 정지 대상으로 둔다.
        orderSubmissionAttempted: !configRecoverableRecoveryBlock(errorCode),
        recoveryRequired: true,
        orderResubmitted: false,
      },
    );
  }
}
