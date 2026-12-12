import type { PaperFundingCertificate } from './paper-futures-funding-certificate.service';
import { readBoundedTradingProviderJson } from './trading-provider-response.service';
import { randomUUID } from 'node:crypto';
import type {
  MemberAutoTradingFxMarket,
  MemberAutoTradingFxQuote,
} from './member-auto-trading-fx.service';
import { resolveMemberAutoTradingKrwRate } from './member-auto-trading-fx.service';

import type { TradingRepository } from './trade-automation.repository';
import {
  TradeAutomationService,
  automaticLiveExecutionEnabled,
  liveExecutionEnabled,
  livePlanCapabilityDecision,
} from './trade-automation.service';
import { isRiskReducingExitPlan, liveConnectionVerificationAllowsReducingExit, liveConnectionVerificationFresh } from './live-connection-verification.service';
import { liveEntryArmPresent } from './member-auto-trading-live-arm.service';
import {
  canonicalAutomaticLivePositions,
  assertAutomaticLiveTargetIsolation,
  readAutomaticLiveExecutionAccount,
} from './automatic-live-position-isolation.service';
import { evaluateMarketLedgerReconciliation, MARKET_LEDGER_RECONCILIATION_VERSION } from './market-ledger-reconciliation.service';
import { resolveRulePackPilotDynamicCapPolicy } from './trade-rule-pack-pilot-capital.service';
import { automaticLiveBudgetRequired } from './automatic-live-budget.service';
import { TradeCancelReconciliationService } from './trade-cancel-reconciliation.service';
import { TradeOrderRecoveryService } from './trade-order-recovery.service';
import { decryptTradingCredentials, encryptTradingCredentials } from './trade-credential-vault.service';
import {
  processTossTokenManager,
  type TossTokenManager,
} from '../features/account-readonly/providers/toss-readonly.provider';
import {
  isTransientTradingProviderError,
  tradingProviderHttpErrorCode,
  tradingProviderNetworkErrorCode,
  tradingProviderTimeoutCode,
} from './trade-provider-http-error.service';
import {
  prepareBitgetAccount,
  prepareBitgetClassicAccountSettings,
  prepareBitgetSinglePosition,
  prepareBitgetClosePositions,
  prepareBitgetContractConfig,
  prepareBitgetLeverage,
  prepareBitgetMarginMode,
  prepareBitgetOrder,
  prepareBitgetOrderQuery,
  prepareBitgetPendingOrders,
  prepareBitgetPositions,
  prepareBitgetTicker,
  prepareBitgetUtaAssets,
  prepareBitgetUtaPositions,
  prepareKiwoomAccountNumber,
  prepareKiwoomOrder,
  prepareKiwoomOrderable,
  prepareKiwoomToken,
  prepareKiwoomUnfilled,
  prepareKiwoomUsHoldings,
  prepareKiwoomUsOrderable,
  prepareKiwoomUsOrderbook,
  prepareKiwoomUsUnfilled,
  prepareTossAccounts,
  prepareTossBuyingPower,
  prepareTossCommissions,
  prepareTossMarketCalendar,
  prepareTossOpenOrders,
  prepareTossOrder,
  prepareTossOrderQuery,
  prepareTossOrderbook,
  prepareTossPrices,
  prepareTossSellableQuantity,
  prepareUpbitAccounts,
  prepareUpbitOrder,
  prepareUpbitOrderChance,
  prepareUpbitOrderQuery,
  prepareUpbitOrderTest,
  upbitMinimumOrderTotal,
  validateBitgetContractRules,
  type BitgetCredentials,
  type KiwoomCredentials,
  type PreparedExchangeRequest,
  type TossCredentials,
  type UpbitCredentials,
  prepareBitgetPlacePositionTpsl,
  isBitgetAutomaticEntryPlan,
} from './trade-exchange-adapters.service';
import { prepareUpbitOpenOrders } from './trade-open-orders-adapters.service';
import { assertNoOrphanExchangeOrders, type PendingExchangeOrderRef } from './trade-orphan-order-guard.service';
import {
  buildBitgetExecutionSnapshot,
  buildKiwoomExecutionSnapshot,
  buildKiwoomUsExecutionSnapshot,
  buildPaperExecutionSnapshot,
  buildUpbitExecutionSnapshot,
  prepareBitgetExecutionDepth,
  prepareKiwoomExecutionOrderbook,
  prepareUpbitExecutionOrderbook,
  prepareUpbitExecutionTicker,
} from './trade-execution-snapshot.service';
import { buildTossExecutionSnapshot } from './toss-execution-snapshot.service';
import {
  TradePreSubmissionRiskError,
  TradePreSubmissionRiskService,
  type PreSubmissionRiskResult,
} from './trade-pre-submission-risk.service';
import {
  ORDER_DUPLICATE_SCAN_LIMIT,
  evaluateOrderExecutionSafety,
  type OrderExecutionSafetyDecision,
  type OrderExecutionSafetyPeerOrder,
} from './trade-order-execution-safety.service';
import {
  evaluatePositionSizing,
  tradingAssetClassForPlan,
  type PositionSizingDecision,
} from './trade-position-sizing-safety.service';
import { getScannerSignalLifecycleSnapshot } from './scanner-signal-lifecycle.service';
import type {
  TradingExchange,
  TradingMarketSnapshot,
  TradingOrder,
  TradingPlan,
  TradingPlanInput,
  TradingRiskDecision,
} from './trade-automation.types';
import { isBitgetLeverage } from './trade-automation.types';

type ExchangePayload = Record<string, unknown>;

const BASE_URLS = {
  bitget: 'https://api.bitget.com',
  upbit: 'https://api.upbit.com',
  kiwoom: 'https://api.kiwoom.com',
  kiwoomMock: 'https://mockapi.kiwoom.com',
  toss: 'https://openapi.tossinvest.com',
};

const PREFLIGHT_TIMEOUT_MS = 4_000;
const ORDER_TIMEOUT_MS = 12_000;
// The DB claim RPC leases an execution claim for 30s (p_lease_seconds).
const EXECUTION_CLAIM_LEASE_SECONDS = 30;
const VERIFICATION_TRANSIENT_RETRIES = 2;
const VERIFICATION_RETRY_BASE_DELAY_MS = 1_000;
const VERIFICATION_RETRY_MAX_DELAY_MS = 3_000;
const BITGET_RECOGNIZED_STATES = new Set([
  'live', 'new', 'init', 'pending', 'accepted',
  'partially_filled', 'partial_fill', 'partial-filled',
  'filled', 'full_fill', 'completed', 'cancelled', 'canceled', 'rejected', 'failed',
]);
const UPBIT_RECOGNIZED_STATES = new Set(['wait', 'watch', 'done', 'cancel']);

function isRecord(value: unknown): value is ExchangePayload {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown) {
  const parsed = String(value ?? '').trim();
  return parsed || null;
}

function orderVersion(order: TradingOrder) {
  return Number.isInteger(order.version) && Number(order.version) >= 0 ? Number(order.version) : 0;
}

function planVersion(plan: TradingPlan) {
  return Number.isInteger(plan.version) && Number(plan.version) >= 0 ? Number(plan.version) : 0;
}

function invalidResponseCode(baseUrl: string) {
  if (baseUrl.includes('bitget.com')) return 'BITGET_INVALID_RESPONSE';
  if (baseUrl.includes('upbit.com')) return 'UPBIT_INVALID_RESPONSE';
  if (baseUrl.includes('kiwoom.com')) return 'KIWOOM_INVALID_RESPONSE';
  if (baseUrl.includes('tossinvest.com')) return 'TOSS_INVALID_RESPONSE';
  return 'EXCHANGE_INVALID_RESPONSE';
}

async function tradingProviderErrorDetail(response: Response): Promise<string> {
  try {
    const raw = (await response.text()).slice(0, 500);
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const code = String(parsed.code ?? parsed.name ?? '').replace(/[^A-Za-z0-9_]/gu, '').slice(0, 40);
    const msg = String(parsed.msg ?? parsed.message ?? '').replace(/[^A-Za-z0-9_ .:-]/gu, '')
      .replace(/\s+/gu, ' ').trim().slice(0, 160);
    return [code, msg].filter(Boolean).join(':');
  } catch { return ''; }
}

async function fetchExchangeJson(
  baseUrl: string,
  request: PreparedExchangeRequest,
  timeoutMs = ORDER_TIMEOUT_MS,
): Promise<unknown> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // 일부 prepare* 헬퍼는 query 를 '?' 로 시작해 반환한다. 여기서 '?' 를 한 번만
    // 붙이도록 정규화하지 않으면 '??' 가 되어 provider 가 서명 오류(40009)를 준다.
    const query = request.query ? request.query.replace(/^\?/u, '') : '';
    const url = `${baseUrl}${request.path}${query ? `?${query}` : ''}`;
    const response = await fetch(url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      signal: controller.signal,
      redirect: 'error',
    });
    if (!response.ok) {
      // 공급자 거부 사유를 코드에 남긴다. 본문을 버리면 400 하나만 남아
      // 원인(파라미터·모드·증거금)을 추적할 수 없게 된다.
      const detail = await tradingProviderErrorDetail(response);
      const code = `${tradingProviderHttpErrorCode(baseUrl, response.status)}${detail ? `:${detail}` : ''}`;
      console.error('[exchange-http] provider rejected', { path: request.path, status: response.status, code });
      throw new Error(code);
    }
    return await readBoundedTradingProviderJson(response, { signal: controller.signal,
      invalidCode: invalidResponseCode(baseUrl), boundCode: 'TRADING_PROVIDER_RESPONSE_BOUND_EXCEEDED' });
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw new Error(tradingProviderTimeoutCode(baseUrl));
    if (error instanceof TypeError) throw new Error(tradingProviderNetworkErrorCode(baseUrl));
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function sendExchangeRequest(
  baseUrl: string,
  request: PreparedExchangeRequest,
  timeoutMs = ORDER_TIMEOUT_MS,
) {
  // 읽기(GET) 사전점검은 provider 의 일시적 빈 응답/타임아웃으로 실패해도
  // 주문 자체를 막을 이유가 없다. 부작용이 없는 GET 만 1회 재시도한다.
  // 주문 POST 는 절대 재시도하지 않는다(중복 주문 방지).
  const attempts = request.method === 'GET' ? 2 : 1;
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const payload = await fetchExchangeJson(baseUrl, request, timeoutMs);
      if (!isRecord(payload)) throw new Error(invalidResponseCode(baseUrl));
      return payload;
    } catch (error) {
      lastError = error;
      const errorCode = error instanceof Error ? error.message.split(':')[0] : 'UNKNOWN';
      // 재시도는 '일시적' 실패에만 건다(타임아웃·네트워크·429·5xx·빈 응답).
      // 400/401/403 같은 업무적 거부는 다시 보내도 결과가 같고, 같은 읽기를 두 번
      // 쏘면 공급자 rate limit 만 소모한다(실측: Classic 계정 조회 2회 → UTA 폴백 지연).
      const canRetry = attempt + 1 < attempts && isTransientTradingProviderError(errorCode);
      if (!canRetry) {
        console.error('[exchange-preflight] request failed', { path: request.path,
          method: request.method, attempt: attempt + 1, errorCode });
        throw error;
      }
    }
  }
  throw lastError;
}

async function sendExchangeListRequest(
  baseUrl: string,
  request: PreparedExchangeRequest,
  timeoutMs = ORDER_TIMEOUT_MS,
) {
  const payload = await fetchExchangeJson(baseUrl, request, timeoutMs);
  if (!Array.isArray(payload) || !payload.every(isRecord)) throw new Error(invalidResponseCode(baseUrl));
  return payload;
}

/** Upbit returns top-level ARRAYS for /v1/accounts, /v1/ticker and
 * /v1/orderbook. Accept either shape and hand downstream readers the
 * `{ data: [...] }` form they already understand. Anything else is invalid. */
async function sendUpbitPayloadRequest(
  request: PreparedExchangeRequest,
  timeoutMs = ORDER_TIMEOUT_MS,
): Promise<ExchangePayload> {
  const payload = await fetchExchangeJson(BASE_URLS.upbit, request, timeoutMs);
  if (Array.isArray(payload)) {
    if (!payload.every(isRecord)) throw new Error('UPBIT_INVALID_RESPONSE');
    return { data: payload };
  }
  if (!isRecord(payload)) throw new Error('UPBIT_INVALID_RESPONSE');
  return payload;
}

function assertBitgetSuccess(payload: ExchangePayload) {
  const code = text(payload.code);
  if (!code) {
    // 공급자 응답 형태가 예상과 다를 때 원문 일부를 남긴다(비밀키·서명 없음).
    console.error('[bitget] response without code', JSON.stringify(payload).slice(0, 400));
    throw new Error('BITGET_INVALID_RESPONSE');
  }
  if (code !== '00000') throw new Error(`BITGET_${code}`);
  if (!Object.prototype.hasOwnProperty.call(payload, 'data')) throw new Error('BITGET_INVALID_RESPONSE');
  return payload.data;
}

function bitgetRow(data: unknown) {
  const row = Array.isArray(data) ? data.find(isRecord) : isRecord(data) ? data : null;
  if (!row) throw new Error('BITGET_INVALID_RESPONSE');
  return row;
}

function assertBitgetOrderAccepted(payload: ExchangePayload, expectedClientOid: string) {
  const data = assertBitgetSuccess(payload);
  // The official acknowledgement is one object, never the first element of
  // an arbitrary response list. clientOid is not the exchange orderId.
  if (!isRecord(data)) throw new Error('BITGET_INVALID_RESPONSE');
  const row = data;
  if (text(row.clientOid) !== expectedClientOid) {
    console.error('[bitget] clientOid mismatch', JSON.stringify({ expected: expectedClientOid,
      received: text(row.clientOid), orderId: text(row.orderId) }));
    throw new Error('BITGET_INVALID_RESPONSE');
  }
  return row;
}

export function bitgetAcknowledgedOrderId(
  payload: ExchangePayload, expectedClientOid: string, reduceOnly = false,
): string | null {
  const row = assertBitgetOrderAccepted(payload, expectedClientOid);
  const orderId = text(row.orderId);
  // Bitget documents an absent orderId for some one-way reduce-only orders.
  // Resolve it by a read-only clientOid lookup; never persist clientOid as
  // an invented exchange ID, and never submit the order again.
  if (!orderId && !reduceOnly) throw new Error('BITGET_ORDER_ID_MISSING');
  return orderId;
}

function assertBitgetOrderLookup(payload: ExchangePayload, expectedClientOid: string) {
  const row = assertBitgetOrderAccepted(payload, expectedClientOid);
  if (!text(row.orderId)) throw new Error('BITGET_ORDER_ID_MISSING');
  const status = String(row.status ?? row.state ?? '').toLowerCase();
  if (!BITGET_RECOGNIZED_STATES.has(status)) throw new Error('BITGET_INVALID_RESPONSE');
  return row;
}

function assertUpbitSuccess(payload: ExchangePayload) {
  if (payload.error) throw new Error('UPBIT_ORDER_REJECTED');
  return payload;
}

function assertUpbitOrderAccepted(payload: ExchangePayload, expectedIdentifier: string) {
  const row = assertUpbitSuccess(payload);
  const uuid = text(row.uuid);
  const identifier = text(row.identifier);
  if (identifier && identifier !== expectedIdentifier) throw new Error('UPBIT_INVALID_RESPONSE');
  if (!uuid && identifier !== expectedIdentifier) throw new Error('UPBIT_INVALID_RESPONSE');
  return { row, orderId: uuid ?? expectedIdentifier };
}

function assertUpbitOrderLookup(payload: ExchangePayload, expectedIdentifier: string) {
  const row = assertUpbitSuccess(payload);
  if (text(row.identifier) !== expectedIdentifier) throw new Error('UPBIT_INVALID_RESPONSE');
  const state = String(row.state ?? '').toLowerCase();
  if (!UPBIT_RECOGNIZED_STATES.has(state)) throw new Error('UPBIT_INVALID_RESPONSE');
  return row;
}

function assertKiwoomSuccess(payload: ExchangePayload) {
  const rawCode = payload.return_code ?? payload.returnCode ?? payload.code;
  if (rawCode === null || rawCode === undefined || String(rawCode).trim() === '') {
    throw new Error('KIWOOM_INVALID_RESPONSE');
  }
  const code = String(rawCode);
  if (!['0', '00000'].includes(code)) throw new Error(`KIWOOM_${code}`);
  return payload;
}

function assertKiwoomOrderAccepted(payload: ExchangePayload) {
  const row = assertKiwoomSuccess(payload);
  const orderId = text(row.ord_no ?? row.order_no);
  if (!orderId) throw new Error('KIWOOM_EXCHANGE_ORDER_ID_UNKNOWN');
  return orderId;
}


function tossResult(payload: ExchangePayload) {
  if (payload.error) throw new Error('TOSS_ORDER_REJECTED');
  const code = text(payload.code ?? payload.return_code);
  if (code && !['0', '00000', 'SUCCESS'].includes(code.toUpperCase())) throw new Error(`TOSS_${code}`);
  return isRecord(payload.result) ? payload.result : payload;
}

function tossVerificationAccountSeq(payload: ExchangePayload, requested?: string) {
  const result = payload.result;
  const resultRecord = isRecord(result) ? result : null;
  const preferred = payload.accounts ?? resultRecord?.accounts;
  const candidate = preferred ?? result ?? payload.data ?? payload;
  const rows = Array.isArray(candidate)
    ? candidate.filter(isRecord)
    : isRecord(candidate)
      ? [candidate]
      : [];
  const accounts = rows.flatMap((row) => {
    const accountSeq = text(row.accountSeq);
    return accountSeq ? [{ row, accountSeq }] : [];
  });
  const configured = text(requested);
  if (configured) {
    if (!accounts.some((entry) => entry.accountSeq === configured)) throw new Error('TOSS_ACCOUNT_NOT_FOUND');
    return configured;
  }
  const brokerage = accounts.filter(({ row }) => String(row.accountType ?? '').trim().toLowerCase() === 'brokerage');
  if (brokerage.length === 1) return brokerage[0]!.accountSeq;
  if (accounts.length === 1) return accounts[0]!.accountSeq;
  if (accounts.length === 0) throw new Error('TOSS_ACCOUNT_NOT_FOUND');
  throw new Error('TOSS_ACCOUNT_SELECTION_REQUIRED');
}

function assertTossOrderAccepted(payload: ExchangePayload, expectedClientOrderId: string) {
  const row = tossResult(payload);
  const orderId = text(row.orderId ?? row.order_id);
  const clientOrderId = text(row.clientOrderId ?? row.client_order_id);
  if (!orderId) throw new Error('TOSS_EXCHANGE_ORDER_ID_UNKNOWN');
  if (clientOrderId && clientOrderId !== expectedClientOrderId) throw new Error('TOSS_CLIENT_ORDER_ID_MISMATCH');
  return orderId;
}

const TOSS_RECOGNIZED_STATES = new Set([
  'open', 'pending', 'accepted', 'partially_filled', 'partial_fill',
  'filled', 'completed', 'cancelled', 'canceled', 'rejected', 'expired',
]);

function assertTossOrderLookup(payload: ExchangePayload, expectedOrderId: string) {
  const row = tossResult(payload);
  if (text(row.orderId ?? row.order_id) !== expectedOrderId) throw new Error('TOSS_ORDER_ID_MISMATCH');
  const status = String(row.status ?? row.orderStatus ?? row.state ?? '').toLowerCase();
  if (!status || !TOSS_RECOGNIZED_STATES.has(status)) throw new Error('TOSS_ORDER_STATUS_UNKNOWN');
  return row;
}

function tossPendingRefs(payload: ExchangePayload): PendingExchangeOrderRef[] {
  const result = payload.result;
  const values = Array.isArray(result)
    ? result
    : isRecord(result) && Array.isArray(result.orders)
      ? result.orders
      : [];
  if (!values.every(isRecord)) throw new Error('TOSS_OPEN_ORDERS_INVALID_RESPONSE');
  return values.map((row) => ({
    clientOrderId: text(row.clientOrderId ?? row.client_order_id),
    exchangeOrderId: text(row.orderId ?? row.order_id),
  }));
}

function kiwoomLookupContainsOrder(payload: ExchangePayload, orderId: string) {
  const row = assertKiwoomSuccess(payload);
  const candidates = [row.data, row.output, row.orders, row.ord_list, row.unfilled, row.oso, row.result_list];
  for (const candidate of candidates) {
    const rows = Array.isArray(candidate)
      ? candidate.filter(isRecord)
      : isRecord(candidate)
        ? Object.values(candidate).flatMap((value) => Array.isArray(value) ? value.filter(isRecord) : [])
        : [];
    if (rows.some((item) => text(item.ord_no ?? item.order_no ?? item.orig_ord_no) === orderId)) return true;
  }
  return false;
}

/** 테스트에서 직접 검증할 수 있도록 공개 별칭을 함께 둔다. */
export const bitgetPendingOrderRows = bitgetPendingRows;

function bitgetPendingRows(data: unknown) {
  if (!isRecord(data)) throw new Error('BITGET_INVALID_RESPONSE');
  // Bitget 은 미체결 주문이 하나도 없으면 entrustedList 를 null 로 준다.
  // 이를 "형식 오류"로 처리하면 미체결 0건인 계정은 선물 진입이 영원히 막힌다.
  const list = data.entrustedList;
  if (list == null) return [];
  if (!Array.isArray(list) || !list.every(isRecord)) throw new Error('BITGET_INVALID_RESPONSE');
  return list;
}

function bitgetPendingRefs(data: unknown): PendingExchangeOrderRef[] {
  return bitgetPendingRows(data).map((row) => ({
    clientOrderId: text(row.clientOid),
    exchangeOrderId: text(row.orderId ?? row.order_id),
  }));
}

function upbitPendingRefs(rows: ExchangePayload[]): PendingExchangeOrderRef[] {
  return rows.map((row) => ({
    clientOrderId: text(row.identifier),
    exchangeOrderId: text(row.uuid),
  }));
}


function kiwoomPendingRefs(payload: ExchangePayload): PendingExchangeOrderRef[] {
  const candidates = [payload.oso, payload.result_list, payload.unfilled, payload.orders, payload.ord_list];
  const rows = candidates.flatMap((candidate) => Array.isArray(candidate) ? candidate.filter(isRecord) : []);
  return rows.map((row) => ({
    clientOrderId: null,
    exchangeOrderId: text(row.ord_no ?? row.order_no ?? row.orig_ord_no),
  }));
}

export const bitgetAppliedLeverage = bitgetPositionLeverage;

function bitgetPositionLeverage(payload: unknown): number | null {
  const data = isRecord(payload) ? payload.data : null;
  const rows = Array.isArray(data) ? data.filter(isRecord) : isRecord(data) ? [data] : [];
  for (const row of rows) {
    const value = Number(row.leverage ?? NaN);
    if (Number.isFinite(value) && value > 0) return value;
  }
  return null;
}

function bitgetAccountPositionMode(payload: unknown): string | null {
  // 응답이 data 배열(계정 목록)일 수도, data 객체(계정 설정)일 수도, 혹은
  // { code, msg, data } 원본일 수도 있다. 어느 모양이든 posMode 를 찾아낸다.
  const collected: Record<string, unknown>[] = [];
  const visit = (value: unknown) => {
    if (Array.isArray(value)) { value.forEach(visit); return; }
    if (!isRecord(value)) return;
    collected.push(value);
    if (isRecord(value.data)) collected.push(value.data);
  };
  visit(payload);
  for (const row of collected) {
    const mode = text(row.posMode);
    if (mode) return mode.toLowerCase();
  }
  return null;
}

function bitgetPreflight(data: unknown[], plan: TradingPlan, clientOrderId: string) {
  const [accountsRaw, positionsRaw, pendingRaw, tickerRaw] = data;
  const accounts = Array.isArray(accountsRaw) ? accountsRaw.filter(isRecord) : [];
  const positions = Array.isArray(positionsRaw) ? positionsRaw.filter(isRecord) : [];
  const pending = bitgetPendingRows(pendingRaw);
  const account = accounts.find((row) => String(row.marginCoin ?? '').toUpperCase() === 'USDT');
  if (!account) throw new Error('BITGET_ACCOUNT_UNAVAILABLE');
  if (!plan.reduceOnly && Number(account.available ?? 0) <= 0) throw new Error('BITGET_INSUFFICIENT_MARGIN');
  // 양방향(hedge_mode) 계정도 지원한다. 주문 직전에 모드를 읽어 tradeSide 를 붙인다.
  // (계정 모드를 바꾸면 기존 포지션/주문 때문에 provider 가 거부한다.)
  const ticker = Array.isArray(tickerRaw) ? tickerRaw.find(isRecord) : isRecord(tickerRaw) ? tickerRaw : null;
  const markPrice = Number(ticker?.markPrice ?? ticker?.lastPr ?? 0);
  const requestedQuantity = Number(plan.quantity ?? 0);
  const requiredMargin = markPrice * requestedQuantity / Math.max(1, Number(plan.leverage ?? 1));
  if (!Number.isFinite(requiredMargin) || requiredMargin <= 0) throw new Error('BITGET_ORDER_SIZE_INVALID');
  if (!plan.reduceOnly && Number(account.available ?? 0) < requiredMargin * 1.01) {
    throw new Error('BITGET_INSUFFICIENT_MARGIN');
  }
  for (const position of positions) {
    if (String(position.symbol ?? '').toUpperCase() !== plan.symbol.toUpperCase()) continue;
    const liquidationPrice = Number(position.liquidationPrice ?? 0);
    const positionMarkPrice = Number(position.markPrice ?? markPrice);
    const liquidationDistance = positionMarkPrice > 0 && liquidationPrice > 0
      ? Math.abs(positionMarkPrice - liquidationPrice) / positionMarkPrice * 100 : Number.POSITIVE_INFINITY;
    if (!plan.reduceOnly && liquidationDistance <= 5) throw new Error('BITGET_LIQUIDATION_RISK');
    const currentMarginMode = String(position.marginMode ?? '').toLowerCase();
    if (currentMarginMode && currentMarginMode !== plan.marginMode) throw new Error('BITGET_MARGIN_MODE_MISMATCH');
  }
  const opposite = plan.side === 'long' || plan.side === 'buy' ? 'short' : 'long';
  const oppositePosition = positions.find((row) => String(row.symbol).toUpperCase() === plan.symbol.toUpperCase()
    && String(row.holdSide).toLowerCase() === opposite && Number(row.total ?? 0) > 0);
  if (!plan.reduceOnly && oppositePosition) throw new Error('BITGET_OPPOSITE_POSITION_DUPLICATE');
  if (plan.reduceOnly) {
    // Bitget 포지션 응답의 available 은 청산 가능 수량이 0 으로 오는 경우가 있다
    // (hedge 포지션). available 이 0/미확인이면 total 을 청산 가능 수량으로 본다.
    const availableQty = Number(oppositePosition?.available ?? 0);
    const closable = availableQty > 0 ? availableQty : Number(oppositePosition?.total ?? 0);
    if (!Number.isFinite(closable) || closable <= 0 || closable + 1e-12 < requestedQuantity) {
      throw new Error('BITGET_REDUCE_ONLY_POSITION_INSUFFICIENT');
    }
  }
  if (pending.some((row) => String(row.clientOid ?? '') === clientOrderId)) throw new Error('DUPLICATE_EXCHANGE_ORDER');
  return !plan.reduceOnly && pending.length === 0
    && !positions.some((row) => String(row.symbol).toUpperCase() === plan.symbol.toUpperCase() && Number(row.total ?? 0) > 0);
}

function marketOpenInSeoul(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Seoul', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  if (values.weekday === 'Sat' || values.weekday === 'Sun') return false;
  const minutes = Number(values.hour) * 60 + Number(values.minute);
  return minutes >= 9 * 60 && minutes <= 15 * 60 + 30;
}

function decisionFrom(result: PreSubmissionRiskResult): TradingRiskDecision {
  return { allowed: result.allowed, blockCodes: result.blockCodes, warnings: result.warnings };
}

/** Order states that still consume this market's allocation. */
const OPEN_ORDER_LANES: ReadonlySet<TradingOrder['state']> = new Set([
  'SUBMITTED', 'ACCEPTED', 'PARTIALLY_FILLED', 'CANCEL_REQUESTED', 'RECOVERY_REQUIRED',
]);

function positiveNumber(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function paperFill(plan: TradingPlan, snapshot: TradingMarketSnapshot) {
  const requestedQuantity = positiveNumber(plan.quantity);
  const quoteAmount = positiveNumber(plan.quoteAmount);
  const plannedQuotePrice = quoteAmount != null && requestedQuantity != null
    ? quoteAmount / requestedQuantity
    : null;
  const averageFillPrice = [
    plan.limitPrice,
    plannedQuotePrice,
    snapshot.currentPrice,
    snapshot.plannedPrice,
    plan.entryPrice,
  ].map(positiveNumber).find((value): value is number => value != null) ?? null;
  const filledQuantity = requestedQuantity
    ?? (quoteAmount != null && averageFillPrice != null ? quoteAmount / averageFillPrice : null);
  if (averageFillPrice == null || filledQuantity == null || !Number.isFinite(filledQuantity) || filledQuantity <= 0) {
    throw new Error('PAPER_EXECUTION_FILL_UNAVAILABLE');
  }
  return { averageFillPrice, filledQuantity };
}

/**
 * Cost evidence may be zero only if the prospective signed Paper policy
 * explicitly sets a numeric 0% rate. Never coerce null/undefined or empty
 * provider data into zero via Number(null).
 * No broker calls or activation authority are granted.
 */
export function paperSimulatedCostAmount(
  price: number | null | undefined,
  quantity: number | null | undefined,
  ratePercent: number | null | undefined,
): number | null {
  if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0
    || typeof quantity !== 'number' || !Number.isFinite(quantity) || quantity <= 0
    || typeof ratePercent !== 'number' || !Number.isFinite(ratePercent)
    || ratePercent < 0 || ratePercent > 100) return null;
  const amount = price * quantity * ratePercent / 100;
  return Number.isFinite(amount) && amount >= 0 ? amount : null;
}

/** This evidence source runs only in the server-side simulated fill lane. */
export type ServerPaperCostPolicyV1 = Readonly<{
  source: 'SERVER_PAPER_COST_POLICY_V1';
  policyId: string;
  market: MemberAutoTradingFxMarket;
  exchange: TradingPlan['exchange'];
  feeRatePercent: number;
  taxRatePercent: number;
  effectiveAt: string;
  expiresAt: string;
}>;
export type ServerPaperCostEvidenceProviders = Readonly<{
  // The built-in default reader uses public price quotes, never account keys.
  fxQuote?: (market: MemberAutoTradingFxMarket, options?: { nowMs?: number }) => Promise<MemberAutoTradingFxQuote>;
  // There is deliberately NO default tax rate: a missing market policy is
  // unknown, not a fabricated zero-tax receipt.
  costPolicy?: (plan: TradingPlan, nowMs: number) => Promise<ServerPaperCostPolicyV1 | null>;
  /** Server-owned simulated-only event-level funding receipt. */
  fundingReceipt?: (scope: Readonly<{
    entryOrder: TradingOrder; entryPlan: TradingPlan;
    exitOrder: TradingOrder; exitPlan: TradingPlan;
    exitAtMs: number;
  }>) => Promise<PaperFundingCertificate | null>;
}>;

function paperQuoteMarket(plan: TradingPlan): MemberAutoTradingFxMarket {
  if (plan.exchange === 'upbit') return 'CRYPTO_SPOT';
  if (plan.exchange === 'bitget') return 'CRYPTO_FUTURES';
  const us = ['US', 'USD', 'US_STOCK', 'NASDAQ', 'NYSE', 'AMEX'].includes(
    String(plan.market).toUpperCase(),
  ) || ['NASDAQ', 'NYSE', 'AMEX'].includes(String(plan.stockExchange ?? '').toUpperCase());
  return us ? 'US_STOCK' : 'KR_STOCK';
}


/**
 * A protected, explicit Paper-only simulated cost schedule. Research handoffs,
 * UI payloads, old fills and trading snapshots have zero tax-policy authority.
 *
 * Only a protected server environment may provide MEMBER_AUTO_PAPER_COST_RULES_V1
 * as JSON: {contract:"member-auto-paper-cost-rules/v1",rules:[{
 *   market:"CRYPTO_SPOT",exchange:"upbit",
 *   policyId:"server-paper-cost-v1:<approved-id>",
 *   feeRatePercent:0.05,taxRatePercent:0,
 *   effectiveAt:"2026-10-10T00:00:00.000Z",
 *   expiresAt:"2026-10-12T00:00:00.000Z"
 * }]}.
 * The above illustrative percentages are NOT defaults or Production rates.
 * Without explicit, valid, current evidence, tax stays unknown and full-cost
 * settlement remains blocked. No settings or deployment are changed here.
 */
export function protectedAutomaticPaperCostPolicyV1(
  plan: TradingPlan,
  nowMs = Date.now(),
  configText: string | undefined = process.env.MEMBER_AUTO_PAPER_COST_RULES_V1,
): ServerPaperCostPolicyV1 | null {
  if (plan.accountMode !== 'paper' || plan.executionMode !== 'automatic'
    || !Number.isFinite(nowMs) || nowMs <= 0
    || typeof configText !== 'string'
    || configText.length < 2 || configText.length > 8192) return null;
  let value: unknown;
  try { value = JSON.parse(configText); } catch { return null; }
  if (!isRecord(value) || value.contract !== 'member-auto-paper-cost-rules/v1'
    || !Array.isArray(value.rules) || value.rules.length > 8) return null;
  const allowed: Record<MemberAutoTradingFxMarket, readonly TradingExchange[]> = {
    KR_STOCK: ['toss', 'kiwoom'],
    US_STOCK: ['kiwoom'],
    CRYPTO_SPOT: ['upbit'],
    CRYPTO_FUTURES: ['bitget'],
  };
  const seen = new Set<string>();
  const policyIds = new Set<string>();
  const matches: ServerPaperCostPolicyV1[] = [];
  for (const candidate of value.rules) {
    if (!isRecord(candidate) || typeof candidate.market !== 'string'
      || !Object.prototype.hasOwnProperty.call(allowed, candidate.market)
      || typeof candidate.exchange !== 'string'
      || !allowed[candidate.market as MemberAutoTradingFxMarket].includes(candidate.exchange as TradingExchange)
      || typeof candidate.policyId !== 'string'
      || !/^server-paper-cost-v1:[a-zA-Z0-9_.:-]{1,96}$/u.test(candidate.policyId)
      || typeof candidate.feeRatePercent !== 'number'
      || !Number.isFinite(candidate.feeRatePercent)
      || candidate.feeRatePercent < 0 || candidate.feeRatePercent > 100
      || typeof candidate.taxRatePercent !== 'number'
      || !Number.isFinite(candidate.taxRatePercent)
      || candidate.taxRatePercent < 0 || candidate.taxRatePercent > 100
      || typeof candidate.effectiveAt !== 'string'
      || typeof candidate.expiresAt !== 'string') return null;
    const from = Date.parse(candidate.effectiveAt);
    const until = Date.parse(candidate.expiresAt);
    if (!Number.isFinite(from) || !Number.isFinite(until) || from >= until
      || new Date(from).toISOString() !== candidate.effectiveAt
      || new Date(until).toISOString() !== candidate.expiresAt) return null;
    const identity = String(candidate.market) + ':' + String(candidate.exchange);
    if (seen.has(identity) || policyIds.has(candidate.policyId)) return null;
    // Identical per-broker policy IDs cannot establish an exact cost lineage.
    seen.add(identity);
    policyIds.add(candidate.policyId);
    if (candidate.market !== paperQuoteMarket(plan)
      || candidate.exchange !== plan.exchange
      || from > nowMs || until < nowMs) continue;
    matches.push(Object.freeze({
      source: 'SERVER_PAPER_COST_POLICY_V1' as const,
      policyId: candidate.policyId,
      market: candidate.market as MemberAutoTradingFxMarket,
      exchange: candidate.exchange as TradingExchange,
      feeRatePercent: candidate.feeRatePercent,
      taxRatePercent: candidate.taxRatePercent,
      effectiveAt: candidate.effectiveAt,
      expiresAt: candidate.expiresAt,
    }));
  }
  return matches.length === 1 ? matches[0]! : null;
}

export async function serverPaperFillCostEvidence(
  plan: TradingPlan,
  price: number,
  quantity: number,
  estimatedFeePercent: number | null | undefined,
  providers: ServerPaperCostEvidenceProviders = {},
  nowMs = Date.now(),
) {
  const market = paperQuoteMarket(plan);
  const currency = market === 'KR_STOCK' || market === 'CRYPTO_SPOT' ? 'KRW'
    : market === 'US_STOCK' ? 'USD' : 'USDT';
  const expectedFxSource = currency === 'KRW' ? 'NATIVE_KRW'
    : currency === 'USD' ? 'YAHOO:USDKRW=X' : 'UPBIT:KRW-USDT';
  const maxAgeMs = currency === 'USD' ? 86_400_000 : currency === 'USDT' ? 600_000 : 300_000;
  let costPolicy: ServerPaperCostPolicyV1 | null = null;
  if (plan.accountMode === 'paper' && providers.costPolicy) {
    try {
      const value = await providers.costPolicy(plan, nowMs);
      const validAt = value ? Date.parse(value.effectiveAt) : Number.NaN;
      const until = value ? Date.parse(value.expiresAt) : Number.NaN;
      if (value?.source === 'SERVER_PAPER_COST_POLICY_V1'
        && /^server-paper-cost-v1:[a-zA-Z0-9_.:-]{1,96}$/u.test(value.policyId)
        && value.market === market && value.exchange === plan.exchange
        && Number.isFinite(validAt) && validAt <= nowMs
        && Number.isFinite(until) && until >= nowMs
        && typeof value.feeRatePercent === 'number'
        && Number.isFinite(value.feeRatePercent) && value.feeRatePercent >= 0
        && value.feeRatePercent <= 100
        && typeof value.taxRatePercent === 'number'
        && Number.isFinite(value.taxRatePercent) && value.taxRatePercent >= 0
        && value.taxRatePercent <= 100) costPolicy = value;
    } catch { /* absent policy cannot certify a Paper tax */ }
  }
  const feeAmount = paperSimulatedCostAmount(
    price, quantity, costPolicy?.feeRatePercent ?? estimatedFeePercent,
  );
  const taxAmount = costPolicy ? paperSimulatedCostAmount(
    price, quantity, costPolicy.taxRatePercent,
  ) : null;
  let settlementFxEvidence: TradingOrder['settlementFxEvidence'] = null;
  if (plan.accountMode === 'paper') {
    try {
      // Generic Paper HTTP orders must never acquire new implicit public
      // network dependencies. Native KRW=1 is deterministic; USD and USDT
      // require an explicit quote supplied by the already-verifying server
      // Paper Worker. Missing proof leaves FX null and settlement blocked.
      const reader = providers.fxQuote ?? (
        market === 'KR_STOCK' || market === 'CRYPTO_SPOT'
          ? resolveMemberAutoTradingKrwRate : null
      );
      if (!reader) throw new Error('PAPER_NON_NATIVE_FX_SERVER_WITNESS_REQUIRED');
      const fx = await reader(market, { nowMs });
      const observedMs = Date.parse(fx.observedAt);
      if (fx.market === market && fx.stale === false && fx.source === expectedFxSource
        && typeof fx.krwPerQuoteCurrency === 'number'
        && Number.isFinite(fx.krwPerQuoteCurrency) && fx.krwPerQuoteCurrency > 0
        && (currency !== 'KRW' || fx.krwPerQuoteCurrency === 1)
        && Number.isFinite(observedMs)
        && observedMs <= nowMs + 5_000 && nowMs - observedMs <= maxAgeMs) {
        settlementFxEvidence = Object.freeze({
          krwPerQuoteCurrency: fx.krwPerQuoteCurrency,
          source: expectedFxSource,
          observedAt: new Date(observedMs).toISOString(),
        });
      }
    } catch { /* a provider outage leaves FX unverified and settlement blocked */ }
  }
  return Object.freeze({
    feeAmount,
    feeCurrency: currency,
    taxAmount,
    taxCurrency: taxAmount == null ? null : currency,
    trustedPaperCostPolicyId: taxAmount == null ? null : costPolicy?.policyId ?? null,
    settlementFxEvidence,
  });
}

export class TradeExecutionService {
  private automation: TradeAutomationService;
  private recovery: TradeOrderRecoveryService;
  private cancelService: TradeCancelReconciliationService;
  private riskService: TradePreSubmissionRiskService;

  constructor(
    private repository: TradingRepository,
    private verificationSleep: (delayMs: number) => Promise<void> = (delayMs) => new Promise(
      (resolve) => setTimeout(resolve, delayMs),
    ),
    private tossTokens: Pick<TossTokenManager, 'token'> = processTossTokenManager(),
    private readonly paperCostEvidenceProviders: ServerPaperCostEvidenceProviders = {},
    // Server-only revocation fence. It can only remove execution permission;
    // it never substitutes for policy, account, budget or exact-SHA arm gates.
    private readonly executionGenerationIsActive: (() => boolean) | null = null,
    // Background execution supplies a fresh server membership read. This
    // revocation-only check cannot grant authority or replace any trade gate.
    private readonly memberAccessIsCurrent: ((userId: string, plan: TradingPlan) => Promise<boolean>) | null = null,
    // 시장 원장 대조를 "확정"하려면 계좌 시작 이후 순 입출금(입금 − 출금)이 필요하다.
    // 공급자가 없으면 null 로 남겨 UNVERIFIED(차단 안 함)가 된다. 0 은 "흐름 없음 확인"이다.
    private readonly ledgerCapitalMovementsKrw: ((userId: string, plan: TradingPlan) => number | null | Promise<number | null>) | null = null,
  ) {
    this.automation = new TradeAutomationService(repository);
    this.recovery = new TradeOrderRecoveryService(repository);
    this.cancelService = new TradeCancelReconciliationService(repository);
    this.riskService = new TradePreSubmissionRiskService(repository);
  }

  private async tossAccessToken(credentials: TossCredentials) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), PREFLIGHT_TIMEOUT_MS);
    try {
      return await this.tossTokens.token(credentials, controller.signal);
    } catch (error) {
      const code = error !== null && typeof error === 'object' && 'code' in error
        ? String(error.code)
        : '';
      if ((error instanceof Error && error.name === 'AbortError') || code === 'PROVIDER_TIMEOUT') {
        throw new Error('TOSS_TIMEOUT');
      }
      if (code === 'RATE_LIMITED') throw new Error('TOSS_RATE_LIMITED');
      if (code === 'PROVIDER_UNAVAILABLE') throw new Error('TOSS_UNAVAILABLE');
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  async previewLiveRiskSnapshot(
    userId: string,
    input: TradingPlanInput,
    options: { fxKrwPerQuoteCurrency?: number; now?: Date } = {},
  ): Promise<{
    snapshot: TradingMarketSnapshot;
    providerRequests: number;
    orderRequests: 0;
    cancelRequests: 0;
    amendRequests: 0;
    transferRequests: 0;
    withdrawalRequests: 0;
  }> {
    if (input.accountMode !== 'live') throw new Error('LIVE_PREVIEW_ACCOUNT_MODE_REQUIRED');
    const connection = await this.repository.getConnection(userId, input.exchange);
    if (!connection?.configured || connection.accountMode !== 'live' || !connection.encryptedCredentials) {
      throw new Error('LIVE_EXECUTION_CONNECTION_NOT_CONFIGURED');
    }
    const now = options.now ?? new Date();
    if (!(isRiskReducingExitPlan(input)
      ? liveConnectionVerificationAllowsReducingExit(connection, now.getTime())
      : liveConnectionVerificationFresh(connection, now.getTime()))) {
      throw new Error('LIVE_EXECUTION_CONNECTION_NOT_VERIFIED');
    }
    const fx = Number(options.fxKrwPerQuoteCurrency ?? 1);
    if (!Number.isFinite(fx) || fx <= 0) throw new Error('LIVE_PREVIEW_FX_REQUIRED');
    const provisional: TradingPlan = {
      ...input,
      executionMode: 'automatic',
      id: '00000000-0000-0000-0000-000000000001',
      userId,
      idempotencyKey: 'live-preview',
      state: 'APPROVAL_PENDING',
      version: 0,
      approvalExpiresAt: new Date(now.getTime() + 60_000).toISOString(),
      approvedAt: null,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };
    const credentials = decryptTradingCredentials(connection.encryptedCredentials);
    const signal = provisional.marketSnapshot.signalState && provisional.marketSnapshot.signalObservedAt
      ? { state: provisional.marketSnapshot.signalState, observedAt: provisional.marketSnapshot.signalObservedAt }
      : null;
    let providerRequests = 0;
    const request = async <T>(operation: () => Promise<T>) => {
      providerRequests += 1;
      return operation();
    };
    let snapshot: TradingMarketSnapshot;

    if (input.exchange === 'bitget') {
      const bitget = credentials as BitgetCredentials;
      const [accounts, positions, pending, contracts, ticker, depth] = await Promise.all([
        request(() => sendExchangeRequest(BASE_URLS.bitget, prepareBitgetAccount(bitget), PREFLIGHT_TIMEOUT_MS).then(assertBitgetSuccess)),
        request(() => sendExchangeRequest(BASE_URLS.bitget, prepareBitgetPositions(bitget), PREFLIGHT_TIMEOUT_MS).then(assertBitgetSuccess)),
        request(() => sendExchangeRequest(BASE_URLS.bitget, prepareBitgetPendingOrders(bitget, provisional.symbol), PREFLIGHT_TIMEOUT_MS).then(assertBitgetSuccess)),
        request(() => sendExchangeRequest(BASE_URLS.bitget, prepareBitgetContractConfig(provisional.symbol), PREFLIGHT_TIMEOUT_MS).then(assertBitgetSuccess)),
        request(() => sendExchangeRequest(BASE_URLS.bitget, prepareBitgetTicker(provisional.symbol), PREFLIGHT_TIMEOUT_MS).then(assertBitgetSuccess)),
        request(() => sendExchangeRequest(BASE_URLS.bitget, prepareBitgetExecutionDepth(provisional.symbol), PREFLIGHT_TIMEOUT_MS).then(assertBitgetSuccess)),
      ]);
      const contractRows = Array.isArray(contracts) ? contracts.filter(isRecord) : [];
      const contract = contractRows.find((row) => String(row.symbol ?? '').toUpperCase() === provisional.symbol.toUpperCase());
      if (!contract) throw new Error('BITGET_CONTRACT_RULES_UNAVAILABLE');
      const tickerRows = Array.isArray(ticker) ? ticker.filter(isRecord) : [];
      const tickerRow = tickerRows.find((row) => String(row.symbol ?? '').toUpperCase() === provisional.symbol.toUpperCase()) ?? tickerRows[0];
      validateBitgetContractRules(provisional, contract, Number(tickerRow?.markPrice ?? tickerRow?.lastPr ?? 0));
      bitgetPreflight([accounts, positions, pending, ticker], provisional, 'live-preview-no-order');
      const built = buildBitgetExecutionSnapshot({ plan: provisional, accounts, positions, ticker, depth, contract, signal });
      const accountRows = Array.isArray(accounts) ? accounts.filter(isRecord) : [];
      const account = accountRows.find((row) => String(row.marginCoin ?? '').toUpperCase() === 'USDT') ?? accountRows[0];
      const equityNative = Number(account?.accountEquity ?? account?.usdtEquity ?? account?.equity ?? 0);
      snapshot = {
        ...built,
        accountValueKrw: Number.isFinite(equityNative) && equityNative > 0
          ? equityNative * fx
          : Math.max(1, built.availableBalance),
      };
    } else if (input.exchange === 'upbit') {
      const upbit = credentials as UpbitCredentials;
      const [accounts, chance, ticker, orderbook, waitOrders, watchOrders] = await Promise.all([
        request(() => sendUpbitPayloadRequest(prepareUpbitAccounts(upbit), PREFLIGHT_TIMEOUT_MS).then(assertUpbitSuccess)),
        request(() => sendExchangeRequest(BASE_URLS.upbit, prepareUpbitOrderChance(upbit, provisional.symbol), PREFLIGHT_TIMEOUT_MS).then(assertUpbitSuccess)),
        request(() => sendUpbitPayloadRequest(prepareUpbitExecutionTicker(provisional.symbol), PREFLIGHT_TIMEOUT_MS).then(assertUpbitSuccess)),
        request(() => sendUpbitPayloadRequest(prepareUpbitExecutionOrderbook(provisional.symbol), PREFLIGHT_TIMEOUT_MS).then(assertUpbitSuccess)),
        request(() => sendExchangeListRequest(BASE_URLS.upbit, prepareUpbitOpenOrders(upbit, provisional.symbol, 'wait'), PREFLIGHT_TIMEOUT_MS)),
        request(() => sendExchangeListRequest(BASE_URLS.upbit, prepareUpbitOpenOrders(upbit, provisional.symbol, 'watch'), PREFLIGHT_TIMEOUT_MS)),
      ]);
      assertNoOrphanExchangeOrders('upbit', upbitPendingRefs([...waitOrders, ...watchOrders]), await this.repository.listOrders(userId));
      const built = buildUpbitExecutionSnapshot({ plan: provisional, accounts, chance, ticker, orderbook, signal });
      const accountRows = isRecord(accounts) && Array.isArray(accounts.data) ? accounts.data.filter(isRecord) : [];
      const krw = accountRows.find((row) => String(row.currency ?? '').toUpperCase() === 'KRW');
      const base = provisional.symbol.toUpperCase().replace(/^KRW-/, '');
      const asset = accountRows.find((row) => String(row.currency ?? '').toUpperCase() === base);
      const krwValue = Math.max(0, Number(krw?.balance ?? 0)) + Math.max(0, Number(krw?.locked ?? 0));
      const assetQuantity = Math.max(0, Number(asset?.balance ?? 0)) + Math.max(0, Number(asset?.locked ?? 0));
      const assetValue = assetQuantity * Math.max(0, Number(built.currentPrice ?? 0));
      const equity = krwValue + assetValue;
      snapshot = {
        ...built,
        accountValueKrw: equity > 0 ? equity : Math.max(1, built.availableBalance),
        assetExposurePercent: equity > 0 ? assetValue / equity * 100 : built.assetExposurePercent,
      };
    } else if (input.exchange === 'kiwoom') {
      const kiwoom = credentials as KiwoomCredentials;
      const tokenPayload = assertKiwoomSuccess(await request(() => sendExchangeRequest(
        BASE_URLS.kiwoom, prepareKiwoomToken(kiwoom), PREFLIGHT_TIMEOUT_MS,
      )));
      const token = String(tokenPayload.token ?? (isRecord(tokenPayload.data) ? tokenPayload.data.token : '') ?? '');
      if (!token) throw new Error('KIWOOM_TOKEN_MISSING');
      const authenticated = { ...kiwoom, accessToken: token };
      if (provisional.market.toUpperCase() === 'US') {
        const [orderable, holdings, unfilled, orderbook] = await Promise.all([
          request(() => sendExchangeRequest(BASE_URLS.kiwoom, prepareKiwoomUsOrderable(authenticated, provisional), PREFLIGHT_TIMEOUT_MS).then(assertKiwoomSuccess)),
          request(() => sendExchangeRequest(BASE_URLS.kiwoom, prepareKiwoomUsHoldings(authenticated, provisional), PREFLIGHT_TIMEOUT_MS).then(assertKiwoomSuccess)),
          request(() => sendExchangeRequest(BASE_URLS.kiwoom, prepareKiwoomUsUnfilled(authenticated, provisional), PREFLIGHT_TIMEOUT_MS).then(assertKiwoomSuccess)),
          request(() => sendExchangeRequest(BASE_URLS.kiwoom, prepareKiwoomUsOrderbook(authenticated, provisional), PREFLIGHT_TIMEOUT_MS).then(assertKiwoomSuccess)),
        ]);
        assertNoOrphanExchangeOrders('kiwoom', kiwoomPendingRefs(unfilled), await this.repository.listOrders(userId));
        const built = buildKiwoomUsExecutionSnapshot({
          plan: provisional, orderable, holdings, unfilled, orderbook, signal, observedAt: now,
        });
        snapshot = { ...built, accountValueKrw: Math.max(1, built.availableBalance) };
      } else {
        if (!marketOpenInSeoul(now) && process.env.KIWOOM_ALLOW_OFF_HOURS !== 'true') throw new Error('KIWOOM_MARKET_CLOSED');
        const [orderable, unfilled, orderbook] = await Promise.all([
          request(() => sendExchangeRequest(BASE_URLS.kiwoom, prepareKiwoomOrderable(authenticated, provisional), PREFLIGHT_TIMEOUT_MS).then(assertKiwoomSuccess)),
          request(() => sendExchangeRequest(BASE_URLS.kiwoom, prepareKiwoomUnfilled(authenticated), PREFLIGHT_TIMEOUT_MS).then(assertKiwoomSuccess)),
          request(() => sendExchangeRequest(BASE_URLS.kiwoom, prepareKiwoomExecutionOrderbook(token, provisional.symbol), PREFLIGHT_TIMEOUT_MS).then(assertKiwoomSuccess)),
        ]);
        assertNoOrphanExchangeOrders('kiwoom', kiwoomPendingRefs(unfilled), await this.repository.listOrders(userId));
        const built = buildKiwoomExecutionSnapshot({
          plan: provisional, orderable, unfilled, orderbook, signal, observedAt: now,
        });
        snapshot = { ...built, accountValueKrw: Math.max(1, built.availableBalance) };
      }
    } else {
      const toss = credentials as TossCredentials;
      const token = await request(() => this.tossAccessToken(toss));
      const authenticated = { ...toss, accessToken: token };
      const market = provisional.market.toUpperCase() as 'KR' | 'US';
      if (market !== 'KR' && market !== 'US') throw new Error('TOSS_MARKET_INVALID');
      const currency = market === 'KR' ? 'KRW' as const : 'USD' as const;
      const [accounts, orderbook, prices, buyingPower, sellableQuantity, commissions, marketCalendar, openOrders] = await Promise.all([
        request(() => sendExchangeRequest(BASE_URLS.toss, prepareTossAccounts(authenticated), PREFLIGHT_TIMEOUT_MS)),
        request(() => sendExchangeRequest(BASE_URLS.toss, prepareTossOrderbook(authenticated, provisional.symbol), PREFLIGHT_TIMEOUT_MS)),
        request(() => sendExchangeRequest(BASE_URLS.toss, prepareTossPrices(authenticated, provisional.symbol), PREFLIGHT_TIMEOUT_MS)),
        request(() => sendExchangeRequest(BASE_URLS.toss, prepareTossBuyingPower(authenticated, currency), PREFLIGHT_TIMEOUT_MS)),
        provisional.side === 'sell'
          ? request(() => sendExchangeRequest(BASE_URLS.toss, prepareTossSellableQuantity(authenticated, provisional.symbol), PREFLIGHT_TIMEOUT_MS))
          : Promise.resolve({ result: { sellableQuantity: '0' } } as ExchangePayload),
        request(() => sendExchangeRequest(BASE_URLS.toss, prepareTossCommissions(authenticated), PREFLIGHT_TIMEOUT_MS)),
        request(() => sendExchangeRequest(BASE_URLS.toss, prepareTossMarketCalendar(authenticated, market), PREFLIGHT_TIMEOUT_MS)),
        request(() => sendExchangeRequest(BASE_URLS.toss, prepareTossOpenOrders(authenticated, provisional.symbol), PREFLIGHT_TIMEOUT_MS)),
      ]);
      assertNoOrphanExchangeOrders('toss', tossPendingRefs(openOrders), await this.repository.listOrders(userId));
      const built = buildTossExecutionSnapshot({
        plan: provisional,
        accountSeq: authenticated.accountSeq,
        payloads: { accounts, orderbook, prices, buyingPower, sellableQuantity, commissions, marketCalendar },
        signal,
        now,
      });
      snapshot = { ...built, accountValueKrw: Math.max(1, built.availableBalance) };
    }

    return {
      snapshot,
      providerRequests,
      orderRequests: 0,
      cancelRequests: 0,
      amendRequests: 0,
      transferRequests: 0,
      withdrawalRequests: 0,
    };
  }

  async verifyLiveConnection(userId: string, exchange: TradingExchange) {
    const connection = await this.repository.getConnection(userId, exchange);
    if (!connection?.configured || connection.accountMode !== 'live' || !connection.encryptedCredentials) {
      throw new Error('LIVE_EXECUTION_CONNECTION_NOT_CONFIGURED');
    }
    const credentials = decryptTradingCredentials(connection.encryptedCredentials);
    let verifiedCredentials: Record<string, string> = credentials;
    let providerRequests = 0;
    const request = async <T>(operation: () => Promise<T>) => {
      for (let attempt = 0; ; attempt += 1) {
        providerRequests += 1;
        try {
          return await operation();
        } catch (error) {
          const code = error instanceof Error
            ? error.message.split(':')[0]
            : 'LIVE_EXECUTION_VERIFICATION_FAILED';
          if (attempt >= VERIFICATION_TRANSIENT_RETRIES || !isTransientTradingProviderError(code)) {
            throw error;
          }
          const delayMs = Math.min(
            VERIFICATION_RETRY_MAX_DELAY_MS,
            VERIFICATION_RETRY_BASE_DELAY_MS * (2 ** attempt),
          );
          await this.verificationSleep(delayMs);
        }
      }
    };

    try {
      // Connection verification is a credential/read probe, not an execution grant.
      // It must remain available while LIVE/AUTO execution gates are OFF so that
      // credentials can be verified before any order authority is enabled.
      if (exchange === 'upbit') {
        await request(() => sendExchangeListRequest(
          BASE_URLS.upbit,
          prepareUpbitAccounts(credentials as UpbitCredentials),
          PREFLIGHT_TIMEOUT_MS,
        ));
      } else if (exchange === 'bitget') {
        const bitget = credentials as BitgetCredentials;
        try {
          assertBitgetSuccess(await request(() => sendExchangeRequest(
            BASE_URLS.bitget,
            prepareBitgetAccount(bitget),
            PREFLIGHT_TIMEOUT_MS,
          )));
          assertBitgetSuccess(await request(() => sendExchangeRequest(
            BASE_URLS.bitget,
            prepareBitgetPositions(bitget),
            PREFLIGHT_TIMEOUT_MS,
          )));
        } catch (classicError) {
          try {
            assertBitgetSuccess(await request(() => sendExchangeRequest(
              BASE_URLS.bitget,
              prepareBitgetUtaAssets(bitget),
              PREFLIGHT_TIMEOUT_MS,
            )));
            assertBitgetSuccess(await request(() => sendExchangeRequest(
              BASE_URLS.bitget,
              prepareBitgetUtaPositions(bitget),
              PREFLIGHT_TIMEOUT_MS,
            )));
          } catch {
            throw classicError;
          }
        }
      } else if (exchange === 'kiwoom') {
        const kiwoom = credentials as KiwoomCredentials;
        const tokenPayload = assertKiwoomSuccess(await request(() => sendExchangeRequest(
          BASE_URLS.kiwoom,
          prepareKiwoomToken(kiwoom),
          PREFLIGHT_TIMEOUT_MS,
        )));
        const token = String(tokenPayload.token ?? (isRecord(tokenPayload.data) ? tokenPayload.data.token : '') ?? '');
        if (!token) throw new Error('KIWOOM_TOKEN_MISSING');
        // Credential verification is read-only. Use the account-number
        // lookup instead of the orderability endpoint so valid live keys are not
        // rejected by order-context-specific request semantics.
        assertKiwoomSuccess(await request(() => sendExchangeRequest(
          BASE_URLS.kiwoom,
          prepareKiwoomAccountNumber({ ...kiwoom, accessToken: token }),
          PREFLIGHT_TIMEOUT_MS,
        )));
      } else {
        const toss = credentials as TossCredentials;
        const token = await request(() => this.tossAccessToken(toss));
        const authenticated = { ...toss, accessToken: token };
        const accountsPayload = await request(() => sendExchangeRequest(
          BASE_URLS.toss,
          prepareTossAccounts(authenticated),
          PREFLIGHT_TIMEOUT_MS,
        ));
        tossResult(accountsPayload);
        const accountSeq = tossVerificationAccountSeq(accountsPayload, toss.accountSeq);
        const selectedAccount = { ...authenticated, accountSeq };
        verifiedCredentials = { ...toss, accountSeq };
        tossResult(await request(() => sendExchangeRequest(
          BASE_URLS.toss,
          prepareTossBuyingPower(selectedAccount, 'KRW'),
          PREFLIGHT_TIMEOUT_MS,
        )));
      }

      const verifiedAt = new Date().toISOString();
      await this.repository.saveConnection({
        ...connection,
        encryptedCredentials: encryptTradingCredentials(verifiedCredentials),
        lastVerifiedAt: verifiedAt,
        lastErrorCode: null,
        updatedAt: verifiedAt,
      });
      return {
        exchange,
        verified: true,
        lastVerifiedAt: verifiedAt,
        providerRequests,
        orderRequests: 0,
        cancelRequests: 0,
        amendRequests: 0,
        transferRequests: 0,
        withdrawalRequests: 0,
        realOrderSubmitted: false,
      } as const;
    } catch (error) {
      const errorCode = error instanceof Error ? error.message.split(':')[0] : 'LIVE_EXECUTION_VERIFICATION_FAILED';
      await this.repository.saveConnection({
        ...connection,
        lastVerifiedAt: null,
        lastErrorCode: errorCode,
        updatedAt: new Date().toISOString(),
      });
      throw error;
    }
  }

  async execute(userId: string, plan: TradingPlan, candidate: TradingOrder) {
    this.assertExecutionGenerationActive();
    let order = await this.repository.getOrder(userId, candidate.id);
    if (!order) throw new Error('TRADE_ORDER_NOT_FOUND');
    if (order.state === 'RECOVERY_REQUIRED') return this.recovery.reconcile(userId, plan, order);
    if (order.state !== 'SUBMITTED') return order;

    if (order.submissionStartedAt) {
      await this.automation.transition(order, 'RECOVERY_REQUIRED', 'SUBMISSION_INTENT_REQUIRES_RECONCILIATION', {
        submissionAttemptId: order.submissionAttemptId,
        orderSubmissionAttempted: true,
        submissionOutcome: 'unknown',
        recoveryRequired: true,
        orderResubmitted: false,
      });
      return this.recovery.reconcile(userId, plan, order);
    }

    // Never allow a previously persisted invalid reduce-only cash BUY to
    // reach even a private provider preflight. Unknown submission intents
    // above continue through read-only reconciliation instead.
    if (plan.reduceOnly === true && !isRiskReducingExitPlan(plan)) {
      return this.automation.transition(order, 'REJECTED', 'REDUCE_ONLY_SIDE_INVALID', {
        errorCode: 'REDUCE_ONLY_SIDE_INVALID', orderSubmissionAttempted: false,
      });
    }
    await this.assertCurrentAutomaticMemberAccess(userId, plan);
    const connection = await this.repository.getConnection(userId, plan.exchange);
    if (plan.accountMode !== 'paper') {
      if (!connection?.configured || !connection.encryptedCredentials) {
        return this.automation.transition(order, 'REJECTED', 'EXCHANGE_CONNECTION_NOT_CONFIGURED', {
          errorCode: 'EXCHANGE_CONNECTION_NOT_CONFIGURED',
          orderSubmissionAttempted: false,
        });
      }
      if (connection.accountMode !== plan.accountMode) {
        return this.automation.transition(order, 'REJECTED', 'ACCOUNT_MODE_MISMATCH', {
          errorCode: 'ACCOUNT_MODE_MISMATCH', orderSubmissionAttempted: false,
        });
      }
    }

    const mockKiwoom = plan.exchange === 'kiwoom' && plan.accountMode === 'mock';
    if (plan.accountMode === 'live') {
      if (!(isRiskReducingExitPlan(plan)
        ? liveConnectionVerificationAllowsReducingExit(connection)
        : liveConnectionVerificationFresh(connection))) {
        return this.automation.transition(order, 'REJECTED', 'LIVE_EXECUTION_CONNECTION_NOT_VERIFIED', {
          errorCode: 'LIVE_EXECUTION_CONNECTION_NOT_VERIFIED',
          orderSubmissionAttempted: false,
        });
      }
      const currentPolicy = await this.repository.getPolicy(userId);
      // An automatic-origin order must not inherit manual order authority
      // when a member turns AUTO OFF mid-flight. Explicit risk-reducing exits
      // remain independently guarded by the provider position preflight.
      const automaticEntry = plan.executionMode === 'automatic' && !isRiskReducingExitPlan(plan);
      if (automaticEntry
        && (currentPolicy.mode !== 'automatic'
          || !currentPolicy.automaticEnabled
          || currentPolicy.emergencyStopped
          || currentPolicy.newEntriesStopped
          || process.env.TRADING_EMERGENCY_STOP === 'true'
          || await this.repository.getGlobalEmergencyStop())) {
        return this.automation.transition(order, 'REJECTED', 'AUTOMATIC_ENTRY_POLICY_REVOKED', {
          errorCode: 'AUTOMATIC_ENTRY_POLICY_REVOKED',
          orderSubmissionAttempted: false,
        });
      }
      // Once AUTO mode is enabled, every new order still requires the stronger
      // AUTO authority gate (even if the plan predates the mode transition).
      // An AUTO-origin entry with a disabled policy was rejected above.
      const automaticLive = currentPolicy.mode === 'automatic' && currentPolicy.automaticEnabled;
      const capabilityDecision = livePlanCapabilityDecision(plan, 'ORDER_CREATE');
      const currentLiveAuthority = automaticLive
        ? automaticLiveExecutionEnabled(plan.exchange)
        : liveExecutionEnabled(plan.exchange);
      if (!currentLiveAuthority || !capabilityDecision.allowed) {
        const errorCode = capabilityDecision.blockCodes[0] ?? 'LIVE_EXECUTION_DISABLED';
        return this.automation.transition(order, 'REJECTED', 'SPOT_LIVE_CAPABILITY_BLOCKED', {
          errorCode,
          capabilityBlockCodes: capabilityDecision.blockCodes,
          orderSubmissionAttempted: false,
          automaticLiveAuthorityRequired: automaticLive,
        });
      }
    }
    if (mockKiwoom && process.env.KIWOOM_MOCK_ORDER_ENABLED !== 'true') {
      return this.automation.transition(order, 'REJECTED', 'KIWOOM_MOCK_EXECUTION_DISABLED', {
        errorCode: 'KIWOOM_MOCK_EXECUTION_DISABLED', orderSubmissionAttempted: false,
      });
    }

    // order-execution-safety v1: the last pre-submission gate. Identity,
    // duplicate-client-id/open-order replay, the strictest entry ceiling and
    // the Upbit tick are re-derived from stored state immediately before the
    // claim. Anything it blocks never reaches a broker.
    const safety = await this.orderExecutionSafety(userId, plan, order);
    if (!safety.allowed) {
      return this.automation.transition(order, 'REJECTED', 'ORDER_EXECUTION_SAFETY_BLOCKED', {
        errorCode: safety.blockCodes[0] ?? 'ORDER_EXECUTION_SAFETY_BLOCKED',
        orderExecutionSafety: safety,
        orderSubmissionAttempted: false,
      });
    }

    const claimId = randomUUID();
    let claimed: TradingOrder | null;
    if (automaticLiveBudgetRequired(plan)) {
      try {
        if (!this.repository.claimAutomaticLiveEntry) throw new Error('AUTOMATIC_LIVE_ATOMIC_BUDGET_CLAIM_REQUIRED');
        claimed = await this.repository.claimAutomaticLiveEntry(order, orderVersion(order), claimId);
      } catch (error) {
        const raw = error instanceof Error ? error.message : '';
        const errorCode = /^AUTOMATIC_[A-Z0-9_]+$/u.test(raw) ? raw : 'AUTOMATIC_LIVE_BUDGET_NOT_READY';
        return this.automation.transition(order, 'REJECTED', errorCode, { errorCode, orderSubmissionAttempted: false });
      }
    } else claimed = await this.repository.claimOrderExecution(order, orderVersion(order), claimId);
    if (!claimed) {
      let current = await this.repository.getOrder(userId, order.id) ?? order;
      // A claim we did not obtain on an order that is still unsubmitted means
      // another attempt (or a stale lease from an interrupted request) owns
      // the execution claim. Returning the order here looks like a successful
      // execution and strands the order in SUBMITTED forever, so surface a
      // bounded, retryable outcome instead. The claim is leased for
      // EXECUTION_CLAIM_LEASE_SECONDS, after which a retry can take it.
      if (current.state === 'SUBMITTED' && !current.submissionStartedAt) {
        // 동시에 들어온 같은 주문(더블 클릭·재시도 워커·API 재호출)은 오류가 아니라
        // 같은 결과를 받아야 한다. 곧바로 CLAIM_BUSY 를 던지면 호출자는 이를 '실패'로
        // 보고 재시도 폭주를 만들고, 화면에는 정상 주문이 실패로 보인다. 리스가
        // 살아 있는 짧은 구간만 기다렸다가 최신 상태를 그대로 돌려준다.
        current = await this.waitForSubmissionAttempt(userId, order.id, current);
      }
      if (current.state === 'SUBMITTED' && !current.submissionStartedAt) {
        throw new Error(`TRADE_ORDER_EXECUTION_CLAIM_BUSY:${EXECUTION_CLAIM_LEASE_SECONDS}`);
      }
      return current;
    }
    order = claimed;

    try {
      if (plan.accountMode === 'paper' || (plan.accountMode === 'mock' && plan.exchange !== 'kiwoom')) {
        const risk = await this.riskService.evaluate({
          userId,
          expectedPlan: plan,
          order,
          snapshot: buildPaperExecutionSnapshot(plan),
          serverLiveEnabled: true,
        });
        const metadata = this.riskMetadata(risk, false);
        const { filledQuantity, averageFillPrice } = paperFill(plan, risk.snapshot);
        await this.automation.transition(order, 'ACCEPTED', 'PAPER_BROKER_ACCEPTED', metadata);
        // Always obtain non-native Paper FX from a *server-owned* public
        // quote at fill time; never promote a client/entry-time FX snapshot.
        // A tax/fee cost policy is separately issued by trusted server code,
        // and absent policy evidence remains unknown rather than zero.
        const cost = plan.accountMode === 'paper'
          ? await serverPaperFillCostEvidence(
            plan, averageFillPrice, filledQuantity,
            risk.snapshot.estimatedFeePercent, this.paperCostEvidenceProviders,
          )
          : { feeAmount: paperSimulatedCostAmount(
              averageFillPrice, filledQuantity, risk.snapshot.estimatedFeePercent,
            ), feeCurrency: paperQuoteMarket(plan) === 'US_STOCK' ? 'USD'
              : paperQuoteMarket(plan) === 'CRYPTO_FUTURES' ? 'USDT' : 'KRW',
            taxAmount: null, taxCurrency: null,
            trustedPaperCostPolicyId: null, settlementFxEvidence: null };
        // Economic simulated fill time precedes bounded public evidence collection.
        // Never move an exit's price timestamp forward merely due to slow APIs.
        const paperFundingExitAtMs = Date.now();
        let fundingReceipt: PaperFundingCertificate | null = null;
        if (plan.accountMode === 'paper' && plan.executionMode === 'automatic'
          && plan.exchange === 'bitget' && plan.reduceOnly === true
          && this.paperCostEvidenceProviders.fundingReceipt) {
          const refs = Array.isArray(plan.signalReasons)
            ? plan.signalReasons.filter(x => x.startsWith('AUTO_EXIT_ENTRY_ORDER:')) : [];
          if (refs.length === 1) {
            const entryOrder = await this.repository.getOrder(
              userId, refs[0]!.slice('AUTO_EXIT_ENTRY_ORDER:'.length));
            const entryPlan = entryOrder
              ? await this.repository.getPlan(userId, entryOrder.planId) : null;
            if (entryOrder && entryPlan) {
              try {
                fundingReceipt = await this.paperCostEvidenceProviders.fundingReceipt({
                  entryOrder, entryPlan,
                  exitOrder: {
                    ...order, state: 'FILLED', filledQuantity, averageFillPrice,
                    exchangeOrderId: 'paper-' + order.clientOrderId,
                  },
                  exitPlan: plan, exitAtMs: paperFundingExitAtMs,
                });
              } catch {
                // Unknown funding must never mutate or invalidate a safe exit.
              }
            }
          }
        }
        return this.automation.transition(order, 'FILLED', 'PAPER_BROKER_FILLED', {
          ...metadata,
          ...(fundingReceipt ? {
            paperFundingSettlementEvidence: fundingReceipt,
            paperFillObservedAt: new Date(paperFundingExitAtMs).toISOString(),
          } : {}),
          exchangeOrderId: `paper-${order.clientOrderId}`,
          filledQuantity,
          averageFillPrice,
          ...(cost.feeAmount == null ? {} : {
            feeAmount: cost.feeAmount, feeCurrency: cost.feeCurrency,
          }),
          ...(cost.taxAmount == null ? {} : {
            taxAmount: cost.taxAmount,
            taxCurrency: cost.taxCurrency,
            trustedPaperCostPolicyId: cost.trustedPaperCostPolicyId,
          }),
          ...(cost.settlementFxEvidence
            ? { settlementFxEvidence: cost.settlementFxEvidence } : {}),
        });
      }

      if (!connection?.encryptedCredentials) throw new Error('EXCHANGE_CONNECTION_NOT_CONFIGURED');
      const credentials = decryptTradingCredentials(connection.encryptedCredentials);
      const result = plan.exchange === 'bitget'
        ? await this.executeBitget(userId, plan, order, credentials as BitgetCredentials)
        : plan.exchange === 'upbit'
          ? await this.executeUpbit(userId, plan, order, credentials as UpbitCredentials)
          : plan.exchange === 'toss'
            ? await this.executeToss(userId, plan, order, credentials as TossCredentials)
            : await this.executeKiwoom(userId, plan, order, credentials as KiwoomCredentials, mockKiwoom);
      if ('skippedOrder' in result) return result.skippedOrder ?? order;

      const metadata = this.riskMetadata(result.risk, true);
      order = await this.automation.transition(order, 'ACCEPTED', 'EXCHANGE_ACCEPTED', {
        ...metadata,
        exchangeOrderId: result.orderId,
        submissionAttemptId: order.submissionAttemptId,
      });
      if (result.reconciliationRequired) {
        return this.automation.transition(order, 'RECOVERY_REQUIRED', 'POST_ORDER_RECONCILIATION_REQUIRED', {
          ...metadata,
          errorCode: 'POST_ORDER_QUERY_FAILED',
          submissionAttemptId: order.submissionAttemptId,
          submissionOutcome: 'unknown',
          // 주문은 실제로 전송됐고 조회만 실패한 경우다(결과 불명) → 전역 정지 대상.
          orderSubmissionAttempted: true,
          recoveryRequired: true,
          orderResubmitted: false,
        });
      }
      return order;
    } catch (error) {
      if (error instanceof TradePreSubmissionRiskError) {
        await this.expirePlanAfterBlockedRecheck(userId, error.result.plan, order);
        return this.automation.transition(order, 'REJECTED', 'PRE_SUBMISSION_RISK_RECHECK_BLOCKED', {
          errorCode: 'PRE_SUBMISSION_RISK_RECHECK_FAILED',
          preSubmissionCheckedAt: error.result.checkedAt,
          preSubmissionDecision: decisionFrom(error.result),
          preSubmissionSnapshot: error.result.snapshot,
          priceDriftPercent: error.result.priceDriftPercent,
          orderSubmissionAttempted: false,
        });
      }
      const errorCode = error instanceof Error ? error.message.split(':')[0] : 'EXCHANGE_REQUEST_FAILED';
      if (order.submissionStartedAt) {
        return this.automation.transition(order, 'RECOVERY_REQUIRED', 'AMBIGUOUS_PROVIDER_SUBMISSION_RESULT', {
          errorCode,
          submissionAttemptId: order.submissionAttemptId,
          orderSubmissionAttempted: true,
          submissionOutcome: 'unknown',
          recoveryRequired: true,
          orderResubmitted: false,
        });
      }
      return this.automation.transition(order, 'REJECTED', 'PRE_SUBMISSION_OR_EXCHANGE_PREFLIGHT_FAILED', {
        errorCode,
        orderSubmissionAttempted: false,
      });
    }
  }

  async reconcile(
    userId: string,
    plan: TradingPlan,
    order: TradingOrder,
    options: { operatorAdjudication?: boolean } = {},
  ) {
    return this.recovery.reconcile(userId, plan, order, options);
  }

  async cancel(userId: string, plan: TradingPlan, order: TradingOrder) {
    return this.cancelService.cancel(userId, plan, order);
  }

  private signalSnapshot(userId: string, plan: TradingPlan) {
    return getScannerSignalLifecycleSnapshot(userId, plan.signalId)
      ?? (plan.marketSnapshot.signalState && plan.marketSnapshot.signalObservedAt
        ? { state: plan.marketSnapshot.signalState, observedAt: plan.marketSnapshot.signalObservedAt }
        : null);
  }

  /**
   * Reads exactly what the pure order-execution-safety gate needs. Plan
   * lookups are bounded (ORDER_DUPLICATE_SCAN_LIMIT) so a long order history
   * cannot turn one execution into an unbounded read fan-out.
   */
  private async orderExecutionSafety(
    userId: string,
    plan: TradingPlan,
    order: TradingOrder,
  ): Promise<OrderExecutionSafetyDecision & { positionSizing: PositionSizingDecision | null }> {
    const [policy, orders] = await Promise.all([
      this.repository.getPolicy(userId),
      // Risk-reducing exits skip the capital/duplicate scan entirely, so their
      // peer history is not read at all (an exit must not wait on it).
      isRiskReducingExitPlan(plan)
        ? Promise.resolve([] as TradingOrder[])
        : this.repository.listOrders(userId),
    ]);
    const peers: OrderExecutionSafetyPeerOrder[] = [];
    const planCache = new Map<string, TradingPlan | null>();
    const orderTime = (value: TradingOrder) => {
      const parsed = Date.parse(String(value.createdAt ?? ''));
      return Number.isFinite(parsed) ? parsed : 0;
    };
    const recent = [...orders]
      .filter((peer) => peer.id !== order.id)
      .sort((left, right) => orderTime(right) - orderTime(left))
      .slice(0, ORDER_DUPLICATE_SCAN_LIMIT);
    for (const peer of recent) {
      let peerPlan = planCache.get(peer.planId);
      if (peerPlan === undefined) {
        peerPlan = await this.repository.getPlan(userId, peer.planId);
        planCache.set(peer.planId, peerPlan);
      }
      peers.push({ order: peer, plan: peerPlan });
    }
    const safety = evaluateOrderExecutionSafety({ plan, order, policy, peerOrders: peers });

    // Per-market ledger reservation: unfilled entry orders of the same market
    // already consume that market's allocation. Unknown balances stay unknown.
    const lane = tradingAssetClassForPlan(plan);
    const openOrderReservedKrw = isRiskReducingExitPlan(plan) ? 0 : peers.reduce((sum, peer) => {
      if (!peer.plan || peer.plan.id === plan.id) return sum;
      if (!OPEN_ORDER_LANES.has(peer.order.state)) return sum;
      if (tradingAssetClassForPlan(peer.plan) !== lane) return sum;
      if (isRiskReducingExitPlan(peer.plan)) return sum;
      const notional = Number(peer.plan.estimatedKrw);
      return sum + (Number.isFinite(notional) && notional > 0 ? notional : 0);
    }, 0);
    // Sizing is a real-capital gate: Paper simulation keeps its own research
    // evidence rules and is not blocked here. Automatic live entries enforce
    // the risk budget as a hard limit; manual live approvals keep the stop,
    // allocation and ledger checks but may size by their approved amount.
    const positionSizing = plan.accountMode === 'live' && !isRiskReducingExitPlan(plan)
      ? evaluatePositionSizing({
        plan, policy, ledger: { openOrderReservedKrw },
        enforceRiskBudget: plan.executionMode === 'automatic',
      })
      : null;
    if (!positionSizing) return { ...safety, positionSizing };
    return {
      ...safety,
      allowed: safety.allowed && positionSizing.allowed,
      blockCodes: [...new Set([...positionSizing.blockCodes, ...safety.blockCodes])],
      warnings: [...new Set([...positionSizing.warnings, ...safety.warnings])],
      positionSizing,
    };
  }

  private riskMetadata(risk: PreSubmissionRiskResult, attempted: boolean) {
    return {
      preSubmissionCheckedAt: risk.checkedAt,
      preSubmissionDecision: decisionFrom(risk),
      preSubmissionSnapshot: risk.snapshot,
      priceDriftPercent: risk.priceDriftPercent,
      orderSubmissionAttempted: attempted,
    };
  }

  private async assertAutomaticLiveEntryAuthorized(userId: string, plan: TradingPlan) {
    this.assertExecutionGenerationActive();
    await this.assertCurrentAutomaticMemberAccess(userId, plan);
    if (plan.accountMode !== 'live' || plan.executionMode !== 'automatic'
      || isRiskReducingExitPlan(plan)) return;
    await this.assertAutomaticLiveEntryControls(userId, plan);
    await this.assertAutomaticLivePositionIsolation(userId, plan);
    // Private reads can take time. Recheck revocable authority and member caps
    // AFTER them, rather than trusting a pre-read arm/policy decision.
    await this.assertAutomaticLiveEntryControls(userId, plan);
    await this.assertCurrentAutomaticMemberAccess(userId, plan);
    this.assertExecutionGenerationActive();
  }

  private async assertCurrentAutomaticMemberAccess(userId: string, plan: TradingPlan) {
    if (!this.memberAccessIsCurrent || plan.accountMode !== 'live'
      || (plan.executionMode !== 'automatic'
        && !plan.signalReasons.some((reason) => reason === 'CANONICAL_LIVE_AUTO_HANDOFF'
          || reason.startsWith('AUTO_EXIT_ENTRY_PLAN:')))) return;
    this.assertExecutionGenerationActive();
    let current = false;
    try { current = await this.memberAccessIsCurrent(userId, plan) === true; }
    catch { /* Unknown profile state cannot authorize a financial mutation. */ }
    this.assertExecutionGenerationActive();
    if (!current) throw new Error('AUTOMATIC_LIVE_MEMBER_ACCESS_REVOKED_OR_UNVERIFIED');
  }

  private assertExecutionGenerationActive() {
    if (this.executionGenerationIsActive && this.executionGenerationIsActive() !== true) {
      throw new Error('AUTOMATIC_WORKER_GENERATION_STOPPED');
    }
  }

  private async assertAutomaticLiveEntryControls(userId: string, plan: TradingPlan) {
    // A provider-side margin/leverage mutation is still a financial mutation,
    // even if no order POST follows. Enforce this before EACH mutable call,
    // and recheck after preflight at the actual order intent boundary.
    const policy = await this.repository.getPolicy(userId);
    if (policy.mode !== 'automatic' || !policy.automaticEnabled
      || policy.emergencyStopped || policy.newEntriesStopped
      || process.env.TRADING_EMERGENCY_STOP === 'true'
      || await this.repository.getGlobalEmergencyStop()) {
      throw new Error('AUTOMATIC_ENTRY_POLICY_REVOKED');
    }
    // Recheck the CURRENT member financial ceiling at every provider mutation
    // boundary, not only at the earlier broker preflight. This prevents a
    // 525k signed plan surviving an intervening cap tightening or revoked
    // settlement proof before Bitget margin/leverage or any order POST.
    const effectivePolicy = await resolveRulePackPilotDynamicCapPolicy(
      this.repository, userId, plan, policy,
    );
    if (!Number.isFinite(plan.estimatedKrw)
      || plan.estimatedKrw > Math.min(
        effectivePolicy.totalCapitalKrw,
        effectivePolicy.maxOrderKrw,
        effectivePolicy.maxInstrumentKrw,
      )) {
      throw new Error('AUTOMATIC_ENTRY_POLICY_CAP_REVOKED');
    }
    if (!await liveEntryArmPresent()) {
      throw new Error('AUTOMATIC_LIVE_ENTRY_ARM_NOT_READY');
    }
    if (!this.repository.assertAutomaticLiveEntryBudget) throw new Error('AUTOMATIC_LIVE_ATOMIC_BUDGET_CLAIM_REQUIRED');
    await this.repository.assertAutomaticLiveEntryBudget(plan);
  }

  private async assertAutomaticLivePositionIsolation(userId: string, plan: TradingPlan) {
    if (plan.accountMode !== 'live' || (plan.executionMode !== 'automatic'
      && !plan.signalReasons.some((reason) => reason.startsWith('AUTO_EXIT_ENTRY_PLAN:')))) return;
    // A manual trade may occur after the worker's earlier snapshot. Re-read at
    // EVERY mutation boundary; never sell/adopt ambiguous same-symbol assets.
    const [snapshot, plans, orders, policy] = await Promise.all([
      readAutomaticLiveExecutionAccount(this.repository, userId, plan.exchange),
      this.repository.listPlans(userId), this.repository.listOrders(userId),
      this.repository.getPolicy(userId),
    ]);
    assertAutomaticLiveTargetIsolation(snapshot, canonicalAutomaticLivePositions(plans, orders), plan);
    // 입출금 원장은 아직 서버에 없다. 공급자가 없으면 null(미확인)이며 차단하지 않는다.
    const movements = this.ledgerCapitalMovementsKrw
      ? await this.ledgerCapitalMovementsKrw(userId, plan)
      : null;
    // 원장 대조(market-ledger-reconciliation v1). UNVERIFIED 는 차단하지 않고,
    // 실현손익·비용·증거금·입출금이 모두 확인된 DRIFT_UNRESOLVED 만 신규 진입을 막는다.
    // 청산(reduceOnly)은 자본 부기 때문에 막으면 안 되므로 대상에서 제외한다.
    if (isRiskReducingExitPlan(plan)) return;
    const reconciliation = evaluateMarketLedgerReconciliation({
      plan, policy, snapshot, plans, orders,
      capitalMovementsKrw: movements,
    });
    if (reconciliation.blocksNewEntries) {
      const drift = reconciliation.projection?.driftKrw;
      throw new Error(`MARKET_LEDGER_EXCHANGE_DRIFT_UNRESOLVED:${MARKET_LEDGER_RECONCILIATION_VERSION}:${drift == null ? 'UNKNOWN' : Math.round(drift)}`);
    }
  }

  private async beginSubmissionIntent(order: TradingOrder, risk: PreSubmissionRiskResult) {
    await this.assertAutomaticLiveEntryAuthorized(order.userId, risk.plan);
    if (isRiskReducingExitPlan(risk.plan)) {
      await this.assertAutomaticLivePositionIsolation(order.userId, risk.plan);
      if (risk.plan.accountMode === 'live' && (risk.plan.executionMode === 'automatic'
        || risk.plan.signalReasons.some((reason) => reason.startsWith('AUTO_EXIT_ENTRY_PLAN:')))
        && !await liveEntryArmPresent()) throw new Error('AUTOMATIC_LIVE_ENTRY_ARM_NOT_READY');
    }
    const submissionAttemptId = randomUUID();
    order.submissionStartedAt = new Date().toISOString();
    order.submissionAttemptId = submissionAttemptId;
    order.preSubmissionCheckedAt = risk.checkedAt;
    order.preSubmissionDecision = decisionFrom(risk);
    order.preSubmissionSnapshot = risk.snapshot;
    const expectedClaimId = order.executionClaimId;
    await this.automation.transition(order, 'SUBMITTED', 'PROVIDER_SUBMISSION_INTENT_RECORDED', {
      ...this.riskMetadata(risk, false),
      submissionAttemptId,
      executionClaimId: expectedClaimId,
    });
    this.assertExecutionGenerationActive();
    return order.state === 'SUBMITTED'
      && order.submissionAttemptId === submissionAttemptId
      && order.executionClaimId === expectedClaimId
      ? order
      : null;
  }

  private async expirePlanAfterBlockedRecheck(userId: string, plan: TradingPlan, order: TradingOrder) {
    const current = await this.repository.getPlan(userId, plan.id);
    if (!current || current.state !== 'SUBMITTED') return;
    if (order.approvedPlanVersion == null || planVersion(current) !== order.approvedPlanVersion) return;
    await this.repository.compareAndSetPlan({
      ...current,
      state: 'EXPIRED',
      updatedAt: new Date().toISOString(),
    }, 'SUBMITTED', planVersion(current));
  }

  /**
   * 다른 시도가 실행 클레임을 쥐고 있는 동안 최신 주문 상태를 짧게 기다린다.
   * 반환값은 '기다린 뒤의 최신 주문'이며, 여전히 제출 전이면 호출자가 CLAIM_BUSY 로
   * 판단한다(진짜로 리스만 잡고 멈춘 경우). 매매 판단을 바꾸지 않는 읽기 전용 대기다.
   */
  private async waitForSubmissionAttempt(
    userId: string, orderId: string, fallback: TradingOrder, timeoutMs = 3_000,
  ): Promise<TradingOrder> {
    const deadline = Date.now() + timeoutMs;
    let current = fallback;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const latest = await this.repository.getOrder(userId, orderId);
      if (!latest) return current;
      current = latest;
      if (latest.submissionStartedAt || latest.state !== 'SUBMITTED') return latest;
    }
    return current;
  }

  private async executeBitget(
    userId: string,
    plan: TradingPlan,
    order: TradingOrder,
    credentials: BitgetCredentials,
  ) {
    const [accounts, positions, pending, contracts, ticker, depth, accountSettings] = await Promise.all([
      sendExchangeRequest(BASE_URLS.bitget, prepareBitgetAccount(credentials), PREFLIGHT_TIMEOUT_MS).then(assertBitgetSuccess),
      sendExchangeRequest(BASE_URLS.bitget, prepareBitgetPositions(credentials), PREFLIGHT_TIMEOUT_MS).then(assertBitgetSuccess),
      sendExchangeRequest(BASE_URLS.bitget, prepareBitgetPendingOrders(credentials, plan.symbol), PREFLIGHT_TIMEOUT_MS).then(assertBitgetSuccess),
      sendExchangeRequest(BASE_URLS.bitget, prepareBitgetContractConfig(plan.symbol), PREFLIGHT_TIMEOUT_MS).then(assertBitgetSuccess),
      sendExchangeRequest(BASE_URLS.bitget, prepareBitgetTicker(plan.symbol), PREFLIGHT_TIMEOUT_MS).then(assertBitgetSuccess),
      sendExchangeRequest(BASE_URLS.bitget, prepareBitgetExecutionDepth(plan.symbol), PREFLIGHT_TIMEOUT_MS).then(assertBitgetSuccess),
      // 포지션 모드(one_way/hedge)는 이 설정 응답에만 들어 있다. 계정 목록에는
      // posMode 가 없어, 이 값을 읽지 않으면 hedge 계정 주문이 tradeSide 없이 나간다.
      sendExchangeRequest(BASE_URLS.bitget, prepareBitgetClassicAccountSettings(credentials, plan.symbol),
        PREFLIGHT_TIMEOUT_MS).then(assertBitgetSuccess).catch(() => null),
    ]);
    const contractRows = Array.isArray(contracts) ? contracts.filter(isRecord) : [];
    const contract = contractRows.find((row) => String(row.symbol ?? '').toUpperCase() === plan.symbol.toUpperCase());
    if (!contract) throw new Error('BITGET_CONTRACT_RULES_UNAVAILABLE');
    const tickerRows = Array.isArray(ticker) ? ticker.filter(isRecord) : [];
    const tickerRow = tickerRows.find((row) => String(row.symbol ?? '').toUpperCase() === plan.symbol.toUpperCase())
      ?? tickerRows[0];
    validateBitgetContractRules(plan, contract, Number(tickerRow?.markPrice ?? tickerRow?.lastPr ?? 0));
    const canChangeMarginMode = bitgetPreflight([accounts, positions, pending, ticker], plan, order.clientOrderId);
    assertNoOrphanExchangeOrders('bitget', bitgetPendingRefs(pending), await this.repository.listOrders(userId));
    const risk = await this.riskService.evaluate({
      userId,
      expectedPlan: plan,
      order,
      snapshot: buildBitgetExecutionSnapshot({
        plan, accounts, positions, ticker, depth, contract,
        signal: this.signalSnapshot(userId, plan),
      }),
      serverLiveEnabled: liveExecutionEnabled('bitget'),
    });
    if (!plan.reduceOnly && canChangeMarginMode) {
      await this.assertAutomaticLiveEntryAuthorized(userId, risk.plan);
      this.assertExecutionGenerationActive();
      assertBitgetSuccess(await sendExchangeRequest(BASE_URLS.bitget,
        prepareBitgetMarginMode(credentials, plan.symbol, plan.marginMode ?? 'isolated'), PREFLIGHT_TIMEOUT_MS));
    }
    if (!plan.reduceOnly) {
      const leverage = Number(plan.leverage);
      if (!isBitgetLeverage(leverage)) throw new Error('BITGET_LEVERAGE_LIMIT');
      await this.assertAutomaticLiveEntryAuthorized(userId, risk.plan);
      this.assertExecutionGenerationActive();
      assertBitgetSuccess(await sendExchangeRequest(BASE_URLS.bitget,
        prepareBitgetLeverage(credentials, plan.symbol, leverage), PREFLIGHT_TIMEOUT_MS));
      // 설정 요청이 성공으로 보여도 실제 포지션 레버리지가 다를 수 있다(계정 기존값
      // 유지). 승인 레버리지를 넘는 주문은 절대 내보내지 않는다.
      // prepareBitgetSinglePosition 은 query 를 '?' 로 시작해 반환한다.
      // sendExchangeRequest 가 '?' 를 다시 붙이므로 선행 '?' 를 제거한다
      // (서명은 '?' 없는 문자열로 계산되므로 서명 오류가 나지 않는다).
      const singlePosition = prepareBitgetSinglePosition(credentials, plan.symbol);
      if (singlePosition.query.startsWith('?')) singlePosition.query = singlePosition.query.slice(1);
      const applied = await sendExchangeRequest(BASE_URLS.bitget, singlePosition, PREFLIGHT_TIMEOUT_MS);
      const appliedLeverage = bitgetPositionLeverage(applied);
      if (appliedLeverage != null && appliedLeverage > leverage) {
        throw new Error(`BITGET_LEVERAGE_NOT_APPLIED:${appliedLeverage}>${leverage}`);
      }
      if (appliedLeverage == null) {
        // 포지션이 아직 없으면 single-position 이 비어 있다. 계정 설정의
        // 방향별 레버리지로 확인하고, 승인치를 넘으면 주문하지 않는다.
        const settings = assertBitgetSuccess(await sendExchangeRequest(BASE_URLS.bitget,
          prepareBitgetClassicAccountSettings(credentials, plan.symbol), PREFLIGHT_TIMEOUT_MS));
        const isLong = plan.side === 'long' || plan.side === 'buy';
        const configured = Number((isLong
          ? (settings as Record<string, unknown> | null)?.isolatedLongLever
          : (settings as Record<string, unknown> | null)?.isolatedShortLever) ?? NaN);
        if (Number.isFinite(configured) && configured > leverage) {
          throw new Error(`BITGET_LEVERAGE_NOT_APPLIED:${configured}>${leverage}`);
        }
      }
    }
    if (!await this.beginSubmissionIntent(order, risk)) {
      return { skippedOrder: await this.repository.getOrder(userId, order.id) ?? order };
    }
    this.assertExecutionGenerationActive();
    const positionMode = bitgetAccountPositionMode(accountSettings) ?? bitgetAccountPositionMode(accounts);
    if (plan.reduceOnly === true && positionMode === 'hedge_mode') {
      // 양방향 계정은 reduceOnly 주문에 tradeSide 가 필수다(아래 prepareBitgetOrder 가 넣는다).
      // close-positions 는 "해당 심볼·방향의 남은 수량 전부"를 닫는 명령이므로,
      // 부분 청산(25%·수량 지정)에 쓰면 한 포지션 종료가 계좌 전체 정산으로 번진다.
      // → 거래소 보유 수량을 확인해 "전량 청산일 때만" close-positions 를 쓰고,
      //   부분 청산은 수량이 지정된 reduce-only 주문 경로로 내려보낸다.
      const holdSide = plan.side === 'short' || plan.side === 'buy' ? 'long' : 'short';
      const heldSize = (Array.isArray(positions) ? positions.filter(isRecord) : [])
        .filter((row) => String(row.symbol ?? '').toUpperCase() === plan.symbol.toUpperCase()
          && String(row.holdSide ?? '').toLowerCase() === holdSide)
        .reduce((sum, row) => sum + Math.abs(Number(row.total ?? 0)), 0);
      const requested = Math.abs(Number(plan.quantity));
      // 보유 수량을 확인할 수 없으면(0/비정상) 과청산을 막기 위해 부분 청산으로 취급한다.
      const closesEverything = Number.isFinite(heldSize) && heldSize > 0
        && Number.isFinite(requested) && requested + 1e-9 >= heldSize;
      if (closesEverything) {
        const closed = assertBitgetSuccess(await sendExchangeRequest(BASE_URLS.bitget,
          prepareBitgetClosePositions(credentials, plan.symbol, holdSide), ORDER_TIMEOUT_MS));
        const row = Array.isArray((closed as Record<string, unknown>)?.successList)
          ? ((closed as Record<string, unknown>).successList as unknown[]).find(isRecord) : null;
        if (!row) throw new Error('BITGET_CLOSE_POSITION_NOT_ACKNOWLEDGED');
        return { orderId: text(row.orderId), reconciliationRequired: false, risk };
      }
      // 부분 청산: 아래 수량 지정 주문 경로로 계속한다. 실패하면 주문 오류로 끝내고
      // close-positions 로 승격하지 않는다(전량 청산 사고 방지).
    }
    const orderRequest = prepareBitgetOrder(credentials, risk.plan, order.clientOrderId, undefined,
      bitgetAccountPositionMode(accountSettings) ?? bitgetAccountPositionMode(accounts));
    let exchangeOrderId: string | null;
    try {
      exchangeOrderId = bitgetAcknowledgedOrderId(await sendExchangeRequest(BASE_URLS.bitget,
        orderRequest, ORDER_TIMEOUT_MS), order.clientOrderId, plan.reduceOnly === true);
    } catch (error) {
      // 서명·파라미터 문제를 즉시 추적할 수 있도록 거부된 주문 본문을 남긴다.
      console.error('[bitget-order] rejected', { body: orderRequest.body,
        errorCode: error instanceof Error ? error.message.split(':').slice(0, 3).join(':') : 'UNKNOWN' });
      throw error;
    }
    let reconciliationRequired = false;
    try {
      const queried = assertBitgetOrderLookup(await sendExchangeRequest(BASE_URLS.bitget,
        prepareBitgetOrderQuery(credentials, plan.symbol, order.clientOrderId), PREFLIGHT_TIMEOUT_MS), order.clientOrderId);
      if (exchangeOrderId && text(queried.orderId) !== exchangeOrderId) throw new Error('BITGET_ORDER_IDENTITY_MISMATCH');
      exchangeOrderId = text(queried.orderId);
    } catch { reconciliationRequired = true; }
    if (plan.reduceOnly !== true && isBitgetAutomaticEntryPlan(plan)
      && (bitgetAccountPositionMode(accountSettings) ?? bitgetAccountPositionMode(accounts)) === 'hedge_mode') {
      await this.attachBitgetPositionProtection(credentials, plan, order);
    }
    return { orderId: exchangeOrderId, reconciliationRequired, risk };
  }

  /**
   * On a hedged Bitget account the entry-order presets (presetStopLossPrice /
   * presetStopSurplusPrice) are accepted with code 00000 and then silently
   * dropped, leaving a live position with no stop loss. Automatic entries must
   * therefore attach explicit position TPSL plan orders, and a partial failure
   * must never leave the new position unprotected.
   */
  private async attachBitgetPositionProtection(
    credentials: BitgetCredentials,
    plan: TradingPlan,
    order: TradingOrder,
  ) {
    const holdSide = plan.side === 'short' || plan.side === 'sell' ? 'short' : 'long';
    const stopPrice = Number(plan.stopPrice);
    const targetPrice = Number(plan.targetPrices?.at(-1));
    const size = Number(plan.quantity);
    if (![stopPrice, targetPrice, size].every((value) => Number.isFinite(value) && value > 0)) {
      throw new Error('BITGET_AUTOMATIC_NATIVE_PROTECTION_INVALID');
    }
    const boundReference = Number(plan.entryPrice ?? plan.limitPrice ?? plan.marketSnapshot?.currentPrice);
    if (Number.isFinite(boundReference) && boundReference > 0
      && (holdSide === 'long'
        ? !(stopPrice < boundReference && targetPrice > boundReference)
        : !(stopPrice > boundReference && targetPrice < boundReference))) {
      throw new Error('BITGET_AUTOMATIC_NATIVE_PROTECTION_INVALID');
    }
    const legs = [
      { planType: 'pos_loss' as const, triggerPrice: stopPrice, suffix: 'SL' },
      { planType: 'pos_profit' as const, triggerPrice: targetPrice, suffix: 'TP' },
    ];
    for (const leg of legs) {
      const clientOid = `${order.clientOrderId}${leg.suffix}`.replace(/[^A-Za-z0-9]/gu, '').slice(0, 64);
      try {
        assertBitgetSuccess(await sendExchangeRequest(BASE_URLS.bitget,
          prepareBitgetPlacePositionTpsl(credentials, {
            symbol: plan.symbol, holdSide, planType: leg.planType,
            triggerPrice: leg.triggerPrice, size, clientOid,
          }), ORDER_TIMEOUT_MS));
      } catch (error) {
        console.error('[bitget-protection] failed', { planId: plan.id, orderId: order.id,
          leg: leg.planType,
          errorCode: error instanceof Error ? error.message.split(':').slice(0, 3).join(':') : 'UNKNOWN' });
        try {
          await sendExchangeRequest(BASE_URLS.bitget,
            prepareBitgetClosePositions(credentials, plan.symbol, holdSide), ORDER_TIMEOUT_MS);
        } catch (closeError) {
          console.error('[bitget-protection] emergency close failed', { planId: plan.id,
            errorCode: closeError instanceof Error ? closeError.message.split(':')[0] : 'UNKNOWN' });
        }
        throw new Error(`BITGET_NATIVE_PROTECTION_NOT_ATTACHED:${leg.planType}`);
      }
    }
    order.protectionStatus = 'PROTECTED';
    order.protectionErrorCode = null;
    const fresh = await this.repository.getOrder(order.userId, order.id);
    if (fresh) {
      await this.repository.saveOrder({ ...fresh, protectionStatus: 'PROTECTED', protectionErrorCode: null });
    }
  }

  private async executeUpbit(
    userId: string,
    plan: TradingPlan,
    order: TradingOrder,
    credentials: UpbitCredentials,
  ) {
    // 승인 금액 상한은 provider 호출 직전에 한 번 더 고정한다. 저장된 계획은
    // quoteAmount=estimatedKrw 로 일치하므로, 여기서 어긋나면 상위 계층이
    // 메모리상에서 계획을 변조한 것이며 그 주문은 절대 나가면 안 된다.
    if (plan.side === 'buy' && plan.quoteAmount != null
      && Number(plan.quoteAmount) > Number(plan.estimatedKrw) + 1e-9) {
      console.error('[upbit-order] approved amount mismatch', {
        planId: plan.id, orderId: order.id,
        quoteAmount: plan.quoteAmount, estimatedKrw: plan.estimatedKrw,
      });
      throw new Error('UPBIT_PLAN_QUOTE_EXCEEDS_APPROVED');
    }
    const preflightStartedAt = Date.now();
    const [accounts, chance, ticker, orderbook, waitOrders, watchOrders] = await Promise.all([
      sendUpbitPayloadRequest(prepareUpbitAccounts(credentials), PREFLIGHT_TIMEOUT_MS).then(assertUpbitSuccess),
      sendExchangeRequest(BASE_URLS.upbit, prepareUpbitOrderChance(credentials, plan.symbol), PREFLIGHT_TIMEOUT_MS).then(assertUpbitSuccess),
      sendUpbitPayloadRequest(prepareUpbitExecutionTicker(plan.symbol), PREFLIGHT_TIMEOUT_MS).then(assertUpbitSuccess),
      sendUpbitPayloadRequest(prepareUpbitExecutionOrderbook(plan.symbol), PREFLIGHT_TIMEOUT_MS).then(assertUpbitSuccess),
      sendExchangeListRequest(BASE_URLS.upbit, prepareUpbitOpenOrders(credentials, plan.symbol, 'wait'), PREFLIGHT_TIMEOUT_MS),
      sendExchangeListRequest(BASE_URLS.upbit, prepareUpbitOpenOrders(credentials, plan.symbol, 'watch'), PREFLIGHT_TIMEOUT_MS),
    ]);
    assertNoOrphanExchangeOrders('upbit', upbitPendingRefs([...waitOrders, ...watchOrders]),
      await this.repository.listOrders(userId));
    const rows = Array.isArray(accounts.data) ? accounts.data.filter(isRecord) : [];
    const krw = rows.find((row) => String(row.currency ?? '') === 'KRW');
    if (plan.side === 'buy') {
      // 시장가 매수는 주문금액과 수수료가 KRW 잔고에서 함께 차감된다. 잔고가
      // 주문금액과 '정확히 같으면' 거래소가 수수료 부족으로 거부하므로, 수수료
      // 여유까지 포함해 미리 막는다(승인금액은 절대 늘리지 않는다).
      const approvedKrw = Number(plan.quoteAmount ?? plan.estimatedKrw);
      const bid = isRecord(chance.market) && isRecord(chance.market.bid) ? chance.market.bid : null;
      const parsedFee = bid ? Number(bid.fee) : Number.NaN;
      const feeRate = Number.isFinite(parsedFee) && parsedFee >= 0 && parsedFee < 0.1 ? parsedFee : 0.0005;
      const requiredKrw = approvedKrw * (1 + feeRate) + 1;
      if (!(Number(krw?.balance ?? 0) >= requiredKrw)) {
        throw new Error('UPBIT_INSUFFICIENT_BALANCE');
      }
    }
    const baseCurrency = plan.symbol.toUpperCase().replace(/^KRW-/, '');
    const asset = rows.find((row) => String(row.currency ?? '').toUpperCase() === baseCurrency);
    if (plan.side === 'sell' && Number(asset?.balance ?? 0) < Number(plan.quantity ?? 0)) {
      throw new Error('UPBIT_INSUFFICIENT_ASSET_BALANCE');
    }
    if (isRecord(chance.market) && String(chance.market.state ?? 'active') !== 'active') throw new Error('UPBIT_MARKET_HALTED');
    const exchangeMinimum = upbitMinimumOrderTotal(chance, plan.side === 'buy' ? 'buy' : 'sell');
    if (exchangeMinimum != null && plan.estimatedKrw < exchangeMinimum) throw new Error('UPBIT_MINIMUM_ORDER');
    // 사전조회(계좌·주문가능·미체결)는 수 초가 걸릴 수 있다. 그 사이 시세가
    // 낡은 것으로 계산되면 위험검사가 '실제 데이터 지연'이 아니라 조회 소요시간
    // 때문에 주문을 막는다(운영 실측: BTC 시세 자체는 0.3~1.3초, 검사 시점 지연 7.4초).
    // 안전 기준(5초)은 그대로 두고, 검사 직전에 시세·호가를 다시 받아
    // 지연값이 실제 시세 신선도를 반영하도록 맞춘다.
    let riskTicker = ticker;
    let riskOrderbook = orderbook;
    const initialQuoteTimestamp = Number(isRecord(ticker) ? ticker.timestamp : Number.NaN);
    // timestamp 가 없으면 `|| 0` 으로 계산해 지연이 56년(1.79e12ms)으로 찍히는 표시 버그가 있었다.
    // 값이 없으면 null 로 두고 무조건 재조회한다(안전 기준 5초는 그대로).
    const initialQuoteAgeMs = Number.isFinite(initialQuoteTimestamp)
      ? Date.now() - initialQuoteTimestamp : null;
    if (initialQuoteAgeMs === null || initialQuoteAgeMs > 2_000) {
      const [refreshedTicker, refreshedOrderbook] = await Promise.all([
        sendUpbitPayloadRequest(prepareUpbitExecutionTicker(plan.symbol), PREFLIGHT_TIMEOUT_MS).then(assertUpbitSuccess),
        sendUpbitPayloadRequest(prepareUpbitExecutionOrderbook(plan.symbol), PREFLIGHT_TIMEOUT_MS).then(assertUpbitSuccess),
      ]);
      riskTicker = refreshedTicker;
      riskOrderbook = refreshedOrderbook;
    }
    console.error('[upbit-risk-timing]', JSON.stringify({
      preflightMs: Date.now() - preflightStartedAt,
      initialQuoteAgeMs,
      refreshedQuoteAgeMs: Date.now() - (Number((Array.isArray(riskTicker?.data) ? riskTicker.data[0]?.timestamp : riskTicker?.timestamp)) || 0),
      symbol: plan.symbol,
    }));
    const risk = await this.riskService.evaluate({
      userId,
      expectedPlan: plan,
      order,
      snapshot: buildUpbitExecutionSnapshot({
        plan, accounts, chance, ticker: riskTicker, orderbook: riskOrderbook,
        signal: this.signalSnapshot(userId, plan),
      }),
      serverLiveEnabled: liveExecutionEnabled('upbit'),
    });
    this.assertExecutionGenerationActive();
    assertUpbitSuccess(await sendExchangeRequest(BASE_URLS.upbit,
      prepareUpbitOrderTest(credentials, risk.plan, order.clientOrderId), PREFLIGHT_TIMEOUT_MS));
    if (!await this.beginSubmissionIntent(order, risk)) {
      return { skippedOrder: await this.repository.getOrder(userId, order.id) ?? order };
    }
    this.assertExecutionGenerationActive();
    const accepted = assertUpbitOrderAccepted(await sendExchangeRequest(BASE_URLS.upbit,
      prepareUpbitOrder(credentials, risk.plan, order.clientOrderId), ORDER_TIMEOUT_MS), order.clientOrderId);
    let reconciliationRequired = false;
    try {
      assertUpbitOrderLookup(await sendExchangeRequest(BASE_URLS.upbit,
        prepareUpbitOrderQuery(credentials, order.clientOrderId), PREFLIGHT_TIMEOUT_MS), order.clientOrderId);
    } catch { reconciliationRequired = true; }
    return { orderId: accepted.orderId, reconciliationRequired, risk };
  }

  private async executeKiwoom(
    userId: string,
    plan: TradingPlan,
    order: TradingOrder,
    credentials: KiwoomCredentials,
    mock: boolean,
  ) {
    const isUs = plan.market.toUpperCase() === 'US';
    if (!isUs && !marketOpenInSeoul() && process.env.KIWOOM_ALLOW_OFF_HOURS !== 'true') {
      throw new Error('KIWOOM_MARKET_CLOSED');
    }
    if (isUs && mock) throw new Error('KIWOOM_US_MOCK_NOT_VERIFIED');

    const baseUrl = mock ? BASE_URLS.kiwoomMock : BASE_URLS.kiwoom;
    const tokenPayload = assertKiwoomSuccess(await sendExchangeRequest(
      baseUrl, prepareKiwoomToken(credentials), PREFLIGHT_TIMEOUT_MS));
    const token = String(tokenPayload.token ?? (isRecord(tokenPayload.data) ? tokenPayload.data.token : '') ?? '');
    if (!token) throw new Error('KIWOOM_TOKEN_MISSING');
    const authenticated = { ...credentials, accessToken: token };
    const receivedAt = new Date();

    let snapshot;
    let unfilled: ExchangePayload;
    if (isUs) {
      const [orderable, holdings, usUnfilled, orderbook] = await Promise.all([
        sendExchangeRequest(baseUrl, prepareKiwoomUsOrderable(authenticated, plan), PREFLIGHT_TIMEOUT_MS).then(assertKiwoomSuccess),
        sendExchangeRequest(baseUrl, prepareKiwoomUsHoldings(authenticated, plan), PREFLIGHT_TIMEOUT_MS).then(assertKiwoomSuccess),
        sendExchangeRequest(baseUrl, prepareKiwoomUsUnfilled(authenticated, plan), PREFLIGHT_TIMEOUT_MS).then(assertKiwoomSuccess),
        sendExchangeRequest(baseUrl, prepareKiwoomUsOrderbook(authenticated, plan), PREFLIGHT_TIMEOUT_MS).then(assertKiwoomSuccess),
      ]);
      unfilled = usUnfilled;
      assertNoOrphanExchangeOrders('kiwoom', kiwoomPendingRefs(usUnfilled), await this.repository.listOrders(userId));
      snapshot = buildKiwoomUsExecutionSnapshot({
        plan,
        orderable,
        holdings,
        unfilled: usUnfilled,
        orderbook,
        signal: this.signalSnapshot(userId, plan),
        observedAt: receivedAt,
      });
    } else {
      const [orderable, krUnfilled, orderbook] = await Promise.all([
        sendExchangeRequest(baseUrl, prepareKiwoomOrderable(authenticated, plan), PREFLIGHT_TIMEOUT_MS).then(assertKiwoomSuccess),
        sendExchangeRequest(baseUrl, prepareKiwoomUnfilled(authenticated), PREFLIGHT_TIMEOUT_MS).then(assertKiwoomSuccess),
        sendExchangeRequest(baseUrl, prepareKiwoomExecutionOrderbook(token, plan.symbol), PREFLIGHT_TIMEOUT_MS).then(assertKiwoomSuccess),
      ]);
      unfilled = krUnfilled;
      assertNoOrphanExchangeOrders('kiwoom', kiwoomPendingRefs(krUnfilled), await this.repository.listOrders(userId));
      snapshot = buildKiwoomExecutionSnapshot({
        plan,
        orderable,
        unfilled: krUnfilled,
        orderbook,
        signal: this.signalSnapshot(userId, plan),
        observedAt: receivedAt,
      });
    }

    const risk = await this.riskService.evaluate({
      userId,
      expectedPlan: plan,
      order,
      snapshot,
      serverLiveEnabled: mock || liveExecutionEnabled('kiwoom'),
    });

    if (!await this.beginSubmissionIntent(order, risk)) {
      return { skippedOrder: await this.repository.getOrder(userId, order.id) ?? order };
    }

    this.assertExecutionGenerationActive();
    const orderId = assertKiwoomOrderAccepted(await sendExchangeRequest(
      baseUrl, prepareKiwoomOrder(authenticated, risk.plan), ORDER_TIMEOUT_MS));

    let reconciliationRequired = false;
    try {
      const lookup = isUs
        ? await sendExchangeRequest(baseUrl, prepareKiwoomUsUnfilled(authenticated, plan), PREFLIGHT_TIMEOUT_MS)
        : await sendExchangeRequest(baseUrl, prepareKiwoomUnfilled(authenticated), PREFLIGHT_TIMEOUT_MS);
      reconciliationRequired = !kiwoomLookupContainsOrder(lookup, orderId);
    } catch {
      reconciliationRequired = true;
    }

    return { orderId, reconciliationRequired, risk };
  }

  private async executeToss(
    userId: string,
    plan: TradingPlan,
    order: TradingOrder,
    credentials: TossCredentials,
  ) {
    const token = await this.tossAccessToken(credentials);
    const authenticated = { ...credentials, accessToken: token };
    const market = plan.market.toUpperCase() as 'KR' | 'US';
    if (market !== 'KR' && market !== 'US') throw new Error('TOSS_MARKET_INVALID');
    const currency = market === 'KR' ? 'KRW' as const : 'USD' as const;

    const [accounts, orderbook, prices, buyingPower, sellableQuantity, commissions, marketCalendar, openOrders] =
      await Promise.all([
        sendExchangeRequest(BASE_URLS.toss, prepareTossAccounts(authenticated), PREFLIGHT_TIMEOUT_MS),
        sendExchangeRequest(BASE_URLS.toss, prepareTossOrderbook(authenticated, plan.symbol), PREFLIGHT_TIMEOUT_MS),
        sendExchangeRequest(BASE_URLS.toss, prepareTossPrices(authenticated, plan.symbol), PREFLIGHT_TIMEOUT_MS),
        sendExchangeRequest(BASE_URLS.toss, prepareTossBuyingPower(authenticated, currency), PREFLIGHT_TIMEOUT_MS),
        plan.side === 'sell'
          ? sendExchangeRequest(BASE_URLS.toss, prepareTossSellableQuantity(authenticated, plan.symbol), PREFLIGHT_TIMEOUT_MS)
          : Promise.resolve({ result: { sellableQuantity: '0' } } as ExchangePayload),
        sendExchangeRequest(BASE_URLS.toss, prepareTossCommissions(authenticated), PREFLIGHT_TIMEOUT_MS),
        sendExchangeRequest(BASE_URLS.toss, prepareTossMarketCalendar(authenticated, market), PREFLIGHT_TIMEOUT_MS),
        sendExchangeRequest(BASE_URLS.toss, prepareTossOpenOrders(authenticated, plan.symbol), PREFLIGHT_TIMEOUT_MS),
      ]);

    assertNoOrphanExchangeOrders('toss', tossPendingRefs(openOrders), await this.repository.listOrders(userId));

    const risk = await this.riskService.evaluate({
      userId,
      expectedPlan: plan,
      order,
      snapshot: buildTossExecutionSnapshot({
        plan,
        accountSeq: authenticated.accountSeq,
        payloads: { accounts, orderbook, prices, buyingPower, sellableQuantity, commissions, marketCalendar },
        signal: this.signalSnapshot(userId, plan),
      }),
      serverLiveEnabled: liveExecutionEnabled('toss'),
    });

    if (!await this.beginSubmissionIntent(order, risk)) {
      return { skippedOrder: await this.repository.getOrder(userId, order.id) ?? order };
    }

    this.assertExecutionGenerationActive();
    const orderId = assertTossOrderAccepted(
      await sendExchangeRequest(BASE_URLS.toss, prepareTossOrder(authenticated, risk.plan, order.clientOrderId), ORDER_TIMEOUT_MS),
      order.clientOrderId,
    );
    let reconciliationRequired = false;
    try {
      assertTossOrderLookup(
        await sendExchangeRequest(BASE_URLS.toss, prepareTossOrderQuery(authenticated, orderId), PREFLIGHT_TIMEOUT_MS),
        orderId,
      );
    } catch {
      reconciliationRequired = true;
    }
    return { orderId, reconciliationRequired, risk };
  }

}
