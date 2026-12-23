import { createHash } from 'node:crypto';
import {
  prepareBitgetHistoryPositions,
  prepareUpbitClosedOrders,
  prepareUpbitOrderByUuid,
  type BitgetCredentials,
  type PreparedExchangeRequest,
  type UpbitCredentials,
} from '../../services/trade-exchange-adapters.service';
import {
  createTossReadonlyTransport,
  TossReadonlyProvider,
  TossTokenManager,
  type TossCredentials,
} from './providers/toss-readonly.provider';
import { decryptTradingCredentials } from '../../services/trade-credential-vault.service';
import { normalizeTossOrderContract, type TossOrderContract, type TradeRange } from '../../services/unified-trade-journal.service';
import { AccountReadonlyError } from './account-readonly.errors';
import {
  createAccountReadonlyCredentialRepository,
  type AccountReadonlyCredentialRepository,
} from './account-readonly.repository';
import { accountReadFlags } from './account-readonly.route';
import { KiwoomReadonlyProvider, type KiwoomReadonlyCredentials } from './providers/kiwoom-readonly.provider';

type HistoryProvider = 'toss' | 'upbit' | 'bitget' | 'kiwoom';
type SignedHistoryProvider = 'upbit' | 'bitget';
type RepositoryFactory = (userId: string) => AccountReadonlyCredentialRepository;
type CredentialDecryptor = (payload: string) => Record<string, string>;

export type AccountJournalHistoryProviderStatus = {
  provider: HistoryProvider;
  configured: boolean | null;
  enabled: boolean;
  status: 'READY' | 'PARTIAL' | 'NOT_CONFIGURED' | 'DISABLED' | 'UNAVAILABLE';
  records: number;
  privateProviderRequests: number;
  truncated: boolean;
  errorCode: string | null;
};

export type AccountJournalRealizedEvidence = {
  provider: 'kiwoom';
  market: 'KR';
  evidenceType: 'DAILY_CASH_REALIZED';
  date: string;
  symbol: string;
  buyAveragePrice: number | null;
  buyQuantity: number | null;
  sellAveragePrice: number;
  sellQuantity: number;
  feesAndTax: number | null;
  providerReportedPnl: number | null;
  providerReportedReturnPercent: number | null;
  canonicalAnalyticsPromoted: false;
};

export type AccountJournalHistoryResult = {
  payloads: Record<string, unknown>[];
  realizedEvidence: AccountJournalRealizedEvidence[];
  requestedRange: TradeRange;
  effectiveDays: number;
  rangeCapped: boolean;
  persisted: false;
  privateProviderRequests: number;
  providers: AccountJournalHistoryProviderStatus[];
  truncated: boolean;
  safety: {
    orderRequests: 0;
    cancelRequests: 0;
    amendRequests: 0;
    transferRequests: 0;
    withdrawalRequests: 0;
    credentialsReturned: false;
    liveTradingEnabled: false;
    autoTradingEnabled: false;
  };
};

export type AccountJournalHistoryOptions = {
  repositoryFactory?: RepositoryFactory;
  decryptCredentials?: CredentialDecryptor;
  fetchImpl?: typeof fetch;
  flags?: Partial<Record<HistoryProvider, boolean>>;
  providerTimeoutMs?: number;
  maxTossOrders?: number;
  maxUpbitOrders?: number;
  maxBitgetPages?: number;
  maxKiwoomDomesticDates?: number;
};

const DAY_MS = 86_400_000;
const UPBIT_WINDOW_MS = 7 * DAY_MS;
const DEFAULT_TIMEOUT_MS = 25_000;
const DEFAULT_MAX_TOSS_ORDERS = 100;
const DEFAULT_MAX_UPBIT_ORDERS = 60;
const DEFAULT_MAX_BITGET_PAGES = 5;
const DEFAULT_MAX_KIWOOM_DOMESTIC_DATES = 23;

const TARGETS: Record<SignedHistoryProvider, { origin: string; paths: ReadonlySet<string> }> = {
  upbit: {
    origin: 'https://api.upbit.com',
    paths: new Set(['/v1/orders/closed', '/v1/order']),
  },
  bitget: {
    origin: 'https://api.bitget.com',
    paths: new Set(['/api/v2/mix/position/history-position']),
  },
};

function objectRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function numeric(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function nonNegative(value: unknown): number | null {
  const parsed = numeric(value);
  return parsed != null && parsed >= 0 ? parsed : null;
}

function positive(value: unknown): number | null {
  const parsed = numeric(value);
  return parsed != null && parsed > 0 ? parsed : null;
}

function isoFromMillis(value: unknown): string | null {
  const parsed = numeric(value);
  if (parsed == null || parsed < 0) return null;
  const date = new Date(parsed);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function isoString(value: unknown): string | null {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return null;
  return value;
}

function requiredText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function maskedVaultReference(provider: HistoryProvider, userId: string) {
  const digest = createHash('sha256').update(`${provider}:${userId}`).digest('hex').slice(0, 10);
  return `${provider.toUpperCase()}-****-${digest}`;
}

function historyDays(range: TradeRange) {
  if (range === 'TODAY') return { days: 1, capped: false };
  if (range === '7D') return { days: 7, capped: false };
  if (range === '30D') return { days: 30, capped: false };
  return { days: 30, capped: true };
}

function kstDateKey(timestampMs: number) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(timestampMs));
  const value = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  const key = `${value.year ?? ''}${value.month ?? ''}${value.day ?? ''}`;
  if (!/^\d{8}$/.test(key)) throw new AccountReadonlyError('KIWOOM_HISTORY_DATE_INVALID');
  return key;
}

function recentKstDateKeys(endMs: number, days: number) {
  const result: string[] = [];
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const key = kstDateKey(endMs - offset * DAY_MS);
    if (!result.includes(key)) result.push(key);
  }
  return result;
}

function kstWeekday(date: string) {
  if (!/^\d{8}$/.test(date)) return false;
  const iso = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T12:00:00+09:00`;
  const day = new Date(iso).getUTCDay();
  return day !== 0 && day !== 6;
}

function kiwoomTimestamp(date: string, time: unknown) {
  if (!/^\d{8}$/.test(date)) return null;
  const digits = String(time ?? '').replace(/\D/g, '');
  if (digits.length !== 6) return null;
  const hour = Number(digits.slice(0, 2));
  const minute = Number(digits.slice(2, 4));
  const second = Number(digits.slice(4, 6));
  if (hour > 23 || minute > 59 || second > 59) return null;
  const value = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${digits.slice(0, 2)}:${digits.slice(2, 4)}:${digits.slice(4, 6)}+09:00`;
  return Number.isFinite(Date.parse(value)) ? value : null;
}

function domesticSymbol(value: unknown) {
  const raw = requiredText(value)?.toUpperCase() ?? '';
  const normalized = /^A\d{6}$/.test(raw) ? raw.slice(1) : raw;
  return /^\d{6}$/.test(normalized) ? normalized : null;
}

function usSymbol(value: unknown) {
  const symbol = requiredText(value)?.toUpperCase() ?? '';
  return /^[A-Z0-9][A-Z0-9.-]{0,19}$/.test(symbol) ? symbol : null;
}

function kiwoomUsSide(value: unknown): 'BUY' | 'SELL' | null {
  const normalized = String(value ?? '').trim();
  if (normalized.includes('매수')) return 'BUY';
  if (normalized.includes('매도')) return 'SELL';
  return null;
}

function buildKiwoomDomesticEvidence(
  row: Record<string, unknown>,
  date: string,
): AccountJournalRealizedEvidence | null {
  const symbol = domesticSymbol(row.stk_cd);
  const sellAveragePrice = positive(row.sel_avg_pric);
  const sellQuantity = positive(row.sell_qty);
  if (!symbol || sellAveragePrice == null || sellQuantity == null) return null;
  return {
    provider: 'kiwoom',
    market: 'KR',
    evidenceType: 'DAILY_CASH_REALIZED',
    date,
    symbol,
    buyAveragePrice: positive(row.buy_avg_pric),
    buyQuantity: positive(row.buy_qty),
    sellAveragePrice,
    sellQuantity,
    feesAndTax: nonNegative(row.cmsn_alm_tax),
    providerReportedPnl: numeric(row.pl_amt),
    providerReportedReturnPercent: numeric(row.prft_rt),
    canonicalAnalyticsPromoted: false,
  };
}

function buildKiwoomUsPayload(
  row: Record<string, unknown>,
  date: string,
  userId: string,
): Record<string, unknown> | null {
  const brokerOrderId = requiredText(row.ord_no);
  const symbol = usSymbol(row.stk_cd);
  const side = kiwoomUsSide(row.slby_tp_nm);
  const currency = requiredText(row.crnc_code)?.toUpperCase();
  const originalQuantity = positive(row.ord_qty);
  const filledQuantity = positive(row.cntr_qty);
  const remainingQuantity = nonNegative(row.ord_remnq);
  const canceledQuantity = nonNegative(row.cncl_qty);
  const averageFillPrice = positive(row.cntr_uv);
  const orderedAt = kiwoomTimestamp(date, row.ord_time);
  const filledAt = kiwoomTimestamp(date, row.cntr_time);
  if (!brokerOrderId || !symbol || !side || currency !== 'USD'
    || originalQuantity == null || filledQuantity == null || remainingQuantity == null
    || canceledQuantity == null || averageFillPrice == null || !orderedAt || !filledAt) return null;
  const tolerance = Math.max(1e-10, originalQuantity * 1e-8);
  if (filledQuantity > originalQuantity + tolerance || remainingQuantity > tolerance) return null;
  const quantity = filledQuantity;

  return {
    schemaVersion: 1,
    recordType: 'unified_trade_order',
    source: 'KIWOOM_API',
    broker: 'KIWOOM',
    accountIdMasked: maskedVaultReference('kiwoom', userId),
    market: 'US_STOCK',
    symbol,
    side,
    positionSide: 'LONG',
    positionEffect: side === 'BUY' ? 'OPEN' : 'CLOSE',
    clientOrderId: null,
    brokerOrderId,
    fillId: null,
    orderedAt,
    filledAt,
    observedAt: filledAt,
    quantity,
    filledQuantity,
    remainingQuantity: 0,
    averageFillPrice,
    fees: null,
    tax: null,
    currency: 'USD',
    status: 'FILLED',
    strategy: null,
    timeframe: null,
    stopLossPrice: null,
    targetPrice: null,
    ruleViolation: false,
    warnings: [
      'KIWOOM_US_EXECUTION_FROM_OFFICIAL_DAILY_FILL_HISTORY',
      'KIWOOM_US_EFFECTIVE_FILL_QUANTITY_USED_INSTEAD_OF_ORIGINAL_ORDER_QUANTITY',
      ...(canceledQuantity > 0 ? ['KIWOOM_US_ORDER_HAD_CANCELED_REMAINDER'] : []),
      'KIWOOM_US_TRANSACTION_COST_EVIDENCE_NOT_AVAILABLE',
      'REAL_ACCOUNT_HISTORY_NOT_PERSISTED',
    ],
  };
}

function normalizedTimeout(value: number | undefined) {
  if (value == null) return DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(value) || value <= 0) throw new Error('ACCOUNT_JOURNAL_HISTORY_TIMEOUT_INVALID');
  return Math.min(60_000, Math.max(1_000, Math.trunc(value)));
}

function tossRecords(value: unknown, preferredKey?: string) {
  const root = objectRecord(value);
  const result = objectRecord(root?.result);
  const preferred = preferredKey ? root?.[preferredKey] ?? result?.[preferredKey] : undefined;
  const candidate = preferred ?? root?.result ?? root?.data ?? value;
  if (Array.isArray(candidate)) return candidate.map(objectRecord).filter((row): row is Record<string, unknown> => row !== null);
  const single = objectRecord(candidate);
  return single ? [single] : [];
}

function selectTossHistoryAccount(accountsRaw: unknown, requested?: string) {
  const rows = tossRecords(accountsRaw, 'accounts');
  const normalized = rows.flatMap((row) => {
    const accountSeq = requiredText(row.accountSeq);
    return accountSeq ? [{ row, accountSeq }] : [];
  });
  if (requested?.trim()) {
    const exact = normalized.find((entry) => entry.accountSeq === requested.trim());
    if (!exact) throw new AccountReadonlyError('TOSS_ACCOUNT_NOT_FOUND');
    return exact.accountSeq;
  }
  const brokerage = normalized.filter(({ row }) => String(row.accountType ?? '').toLowerCase() === 'brokerage');
  if (brokerage.length === 1) return brokerage[0]!.accountSeq;
  if (normalized.length === 1) return normalized[0]!.accountSeq;
  if (normalized.length === 0) throw new AccountReadonlyError('TOSS_ACCOUNT_NOT_FOUND');
  throw new AccountReadonlyError('TOSS_ACCOUNT_SELECTION_REQUIRED');
}

async function readToss(
  rawCredentials: Record<string, string>,
  userId: string,
  startMs: number,
  endMs: number,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  counter: { value: number },
  maxOrders: number,
) {
  const credentials: TossCredentials = {
    clientId: requiredCredential(rawCredentials, 'clientId'),
    clientSecret: requiredCredential(rawCredentials, 'clientSecret'),
    accountSeq: String(rawCredentials.accountSeq ?? '').trim() || undefined,
  };
  const countedFetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input.toString() : input.url);
    if (url.pathname.startsWith('/api/v1/')) counter.value += 1;
    return fetchImpl(input, init);
  };
  const transport = createTossReadonlyTransport(countedFetch);
  const provider = new TossReadonlyProvider(transport, new TossTokenManager(transport));
  const accountsRaw = await provider.request('/api/v1/accounts', credentials, signal);
  const accountSeq = selectTossHistoryAccount(accountsRaw, credentials.accountSeq);
  const listRaw = await provider.request('/api/v1/orders', credentials, signal, accountSeq, 'status=CLOSED');
  const rows = tossRecords(listRaw, 'orders');
  const selected = rows.slice(-maxOrders);
  const observedAt = new Date(endMs).toISOString();
  const payloads: Record<string, unknown>[] = [];
  let normalizationFailures = 0;
  for (const row of selected) {
    try {
      const normalized = normalizeTossOrderContract(row as unknown as TossOrderContract, accountSeq, observedAt);
      const time = Date.parse(normalized.filledAt ?? normalized.orderedAt);
      if (Number.isFinite(time) && time >= startMs && time <= endMs && normalized.filledQuantity > 0) {
        payloads.push({
          ...normalized,
          warnings: [...normalized.warnings, 'REAL_ACCOUNT_HISTORY_NOT_PERSISTED'],
        });
      }
    } catch {
      normalizationFailures += 1;
    }
  }
  return {
    payloads,
    realizedEvidence: [] as AccountJournalRealizedEvidence[],
    truncated: rows.length > maxOrders,
    normalizationFailures,
  };
}

async function upbitFailureName(response: Response) {
  try {
    const body: unknown = await response.clone().json();
    const root = objectRecord(body);
    const error = objectRecord(root?.error);
    return typeof error?.name === 'string' ? error.name : '';
  } catch {
    return '';
  }
}

async function classifyHttpFailure(provider: SignedHistoryProvider, response: Response) {
  if (response.status === 429 || (provider === 'upbit' && response.status === 418)) {
    return new AccountReadonlyError('RATE_LIMITED', true);
  }
  if (response.status >= 500) return new AccountReadonlyError('PROVIDER_UNAVAILABLE', true);
  if (provider === 'upbit') {
    const name = await upbitFailureName(response);
    if (response.status === 401) {
      if (name === 'no_authorization_ip') return new AccountReadonlyError('UPBIT_IP_NOT_ALLOWED');
      return new AccountReadonlyError('UPBIT_AUTH_FAILED');
    }
    if (response.status === 403) return new AccountReadonlyError('UPBIT_PERMISSION_DENIED');
    return new AccountReadonlyError('UPBIT_REQUEST_REJECTED');
  }
  if (response.status === 401) return new AccountReadonlyError('BITGET_AUTH_FAILED');
  if (response.status === 403) return new AccountReadonlyError('BITGET_PERMISSION_DENIED');
  return new AccountReadonlyError('BITGET_REQUEST_REJECTED');
}

async function executeGet(
  provider: SignedHistoryProvider,
  request: PreparedExchangeRequest,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  counter: { value: number },
): Promise<unknown> {
  const target = TARGETS[provider];
  if (request.method !== 'GET' || request.body !== null || !target.paths.has(request.path)) {
    throw new AccountReadonlyError('READONLY_REQUEST_REJECTED');
  }
  const url = new URL(request.path, target.origin);
  if (request.query) url.search = request.query;
  if (url.origin !== target.origin || !target.paths.has(url.pathname)) {
    throw new AccountReadonlyError('READONLY_REQUEST_REJECTED');
  }

  counter.value += 1;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: request.headers,
      redirect: 'error',
      cache: 'no-store',
      signal,
    });
  } catch (cause) {
    if (signal.aborted) throw new AccountReadonlyError('PROVIDER_TIMEOUT', true);
    throw cause;
  }
  if (!response.ok) throw await classifyHttpFailure(provider, response);
  try {
    return await response.json();
  } catch {
    throw new AccountReadonlyError('PROVIDER_RESPONSE_INVALID');
  }
}

async function loadCredentials(
  userId: string,
  provider: HistoryProvider,
  repositoryFactory: RepositoryFactory,
  decryptCredentials: CredentialDecryptor,
) {
  const repository = repositoryFactory(userId);
  const row = await repository.get(userId, provider);
  if (!row?.configured) return { configured: false as const, credentials: null };
  if (!row.encryptedCredentials) throw new AccountReadonlyError('CREDENTIALS_UNAVAILABLE');
  try {
    return { configured: true as const, credentials: decryptCredentials(row.encryptedCredentials) };
  } catch {
    throw new AccountReadonlyError('CREDENTIALS_UNAVAILABLE');
  }
}

function requiredCredential(raw: Record<string, string>, key: string) {
  const value = String(raw[key] ?? '').trim();
  if (!value) throw new AccountReadonlyError('CREDENTIALS_UNAVAILABLE');
  return value;
}

function providerFailureCode(cause: unknown) {
  if (cause instanceof AccountReadonlyError) return cause.code;
  return 'PROVIDER_UNAVAILABLE';
}

function upbitQuoteCurrency(market: string): 'KRW' | 'USDT' | null {
  const quote = market.split('-')[0]?.toUpperCase();
  return quote === 'KRW' || quote === 'USDT' ? quote : null;
}

function upbitBaseSymbol(market: string) {
  const parts = market.toUpperCase().split('-');
  return parts.length === 2 && parts[1] ? parts[1] : null;
}

function buildUpbitPayload(detail: Record<string, unknown>, userId: string, observedAt: string) {
  const uuid = requiredText(detail.uuid);
  const market = requiredText(detail.market);
  const side = detail.side === 'bid' ? 'BUY' : detail.side === 'ask' ? 'SELL' : null;
  const state = detail.state === 'done' ? 'FILLED' : detail.state === 'cancel' ? 'CANCELED' : null;
  const orderedAt = isoString(detail.created_at);
  const executedVolume = positive(detail.executed_volume);
  const remainingVolume = nonNegative(detail.remaining_volume);
  const originalVolume = positive(detail.volume);
  const paidFee = nonNegative(detail.paid_fee);
  const trades = Array.isArray(detail.trades) ? detail.trades : [];
  if (!uuid || !market || !side || !state || !orderedAt || executedVolume == null || trades.length === 0) return null;

  let tradeVolume = 0;
  let tradeFunds = 0;
  let filledAt: string | null = null;
  for (const raw of trades) {
    const trade = objectRecord(raw);
    if (!trade) return null;
    const volume = positive(trade.volume);
    const price = positive(trade.price);
    const at = isoString(trade.created_at);
    if (volume == null || price == null || !at) return null;
    tradeVolume += volume;
    tradeFunds += nonNegative(trade.funds) ?? price * volume;
    if (filledAt == null || Date.parse(at) > Date.parse(filledAt)) filledAt = at;
  }
  const tolerance = Math.max(1e-10, executedVolume * 1e-8);
  if (Math.abs(tradeVolume - executedVolume) > tolerance || !filledAt) return null;

  const currency = upbitQuoteCurrency(market);
  const symbol = upbitBaseSymbol(market);
  if (!currency || !symbol) return null;
  const quantity = originalVolume ?? executedVolume + (remainingVolume ?? 0);
  if (!(quantity > 0) || executedVolume > quantity + tolerance) return null;

  return {
    schemaVersion: 1,
    recordType: 'unified_trade_order',
    source: 'UPBIT_API',
    broker: 'UPBIT',
    accountIdMasked: maskedVaultReference('upbit', userId),
    market: 'CRYPTO_SPOT',
    symbol,
    side,
    positionSide: 'LONG',
    positionEffect: side === 'BUY' ? 'OPEN' : 'CLOSE',
    clientOrderId: requiredText(detail.identifier),
    brokerOrderId: uuid,
    fillId: null,
    orderedAt,
    filledAt,
    observedAt,
    quantity,
    filledQuantity: executedVolume,
    remainingQuantity: Math.max(0, quantity - executedVolume),
    averageFillPrice: tradeFunds / tradeVolume,
    fees: paidFee,
    tax: null,
    currency,
    status: state,
    strategy: null,
    timeframe: null,
    stopLossPrice: null,
    targetPrice: null,
    ruleViolation: false,
    warnings: [
      'UPBIT_CLOSED_ORDER_AGGREGATED_FROM_DETAIL_TRADES',
      'UPBIT_TAX_EVIDENCE_NOT_AVAILABLE',
      'REAL_ACCOUNT_HISTORY_NOT_PERSISTED',
    ],
  } as Record<string, unknown>;
}

async function readUpbit(
  raw: Record<string, string>,
  userId: string,
  startMs: number,
  endMs: number,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  counter: { value: number },
  maxOrders: number,
) {
  const credentials: UpbitCredentials = {
    accessKey: requiredCredential(raw, 'accessKey'),
    secretKey: requiredCredential(raw, 'secretKey'),
  };
  const byUuid = new Map<string, Record<string, unknown>>();
  let truncated = false;

  for (let windowStart = startMs; windowStart < endMs; windowStart += UPBIT_WINDOW_MS) {
    const windowEnd = Math.min(endMs, windowStart + UPBIT_WINDOW_MS - 1);
    const value = await executeGet(
      'upbit',
      prepareUpbitClosedOrders(credentials, windowStart, windowEnd),
      fetchImpl,
      signal,
      counter,
    );
    if (!Array.isArray(value)) throw new AccountReadonlyError('UPBIT_HISTORY_RESPONSE_INVALID');
    if (value.length >= 1000) truncated = true;
    for (const rawOrder of value) {
      const order = objectRecord(rawOrder);
      const uuid = requiredText(order?.uuid);
      if (order && uuid && positive(order.executed_volume) != null) byUuid.set(uuid, order);
    }
  }

  const candidates = [...byUuid.values()]
    .sort((left, right) => Date.parse(String(left.created_at ?? 0)) - Date.parse(String(right.created_at ?? 0)));
  if (candidates.length > maxOrders) truncated = true;
  const selected = candidates.slice(-maxOrders);
  const payloads: Record<string, unknown>[] = [];
  let normalizationFailures = 0;
  const upbitFailureSamples: Record<string, unknown>[] = [];

  for (let index = 0; index < selected.length; index += 3) {
    const batch = selected.slice(index, index + 3);
    const results = await Promise.allSettled(batch.map(async (order) => {
      const uuid = requiredText(order.uuid);
      if (!uuid) return null;
      const detail = await executeGet(
        'upbit',
        prepareUpbitOrderByUuid(credentials, uuid),
        fetchImpl,
        signal,
        counter,
      );
      const record = objectRecord(detail);
      return record ? buildUpbitPayload(record, userId, new Date(endMs).toISOString()) : null;
    }));
    for (let i = 0; i < results.length; i += 1) {
      const result = results[i]!;
      if (result.status === 'fulfilled' && result.value) payloads.push(result.value);
      else {
        normalizationFailures += 1;
        if (upbitFailureSamples.length < 3) {
          upbitFailureSamples.push(result.status === 'rejected'
            ? { uuid: requiredText(batch[i]?.uuid) ?? null, reason: 'REJECTED',
              error: result.reason instanceof Error ? result.reason.message : String(result.reason) }
            : { uuid: requiredText(batch[i]?.uuid) ?? null, reason: 'PAYLOAD_NULL',
              state: batch[i]?.state ?? null, ord_type: batch[i]?.ord_type ?? null,
              executed_volume: batch[i]?.executed_volume ?? null });
        }
      }
    }
  }

  if (normalizationFailures > 0) {
    truncated = true;
    console.warn('[account-journal] upbit normalization failures',
      JSON.stringify({ failures: normalizationFailures, samples: upbitFailureSamples }).slice(0, 1500));
  }
  return { payloads, truncated, normalizationFailures };
}

function signedFee(value: unknown): number | null {
  const parsed = numeric(value);
  return parsed == null ? null : Math.abs(parsed);
}

function buildBitgetPayload(row: Record<string, unknown>, userId: string) {
  const positionId = requiredText(row.positionId);
  const symbol = requiredText(row.symbol)?.toUpperCase();
  const holdSide = row.holdSide === 'long' ? 'LONG' : row.holdSide === 'short' ? 'SHORT' : null;
  const entryPrice = positive(row.openAvgPrice);
  const exitPrice = positive(row.closeAvgPrice);
  const openedAt = isoFromMillis(row.ctime);
  const closedAt = isoFromMillis(row.utime);
  const opened = positive(row.openTotalPos);
  const closed = positive(row.closeTotalPos);
  const pnl = numeric(row.pnl);
  const netProfit = numeric(row.netProfit);
  const funding = numeric(row.totalFunding);
  const openFee = signedFee(row.openFee);
  const closeFee = signedFee(row.closeFee);
  if (!positionId || !symbol || !holdSide || entryPrice == null || exitPrice == null || !openedAt || !closedAt
    || opened == null || closed == null || pnl == null) return null;
  const tolerance = Math.max(1e-10, opened * 1e-8);
  if (Math.abs(opened - closed) > tolerance) return null;

  return {
    recordType: 'provider_trade_cycle',
    tradeId: `BITGET:${positionId}`,
    source: 'BITGET_API',
    broker: 'BITGET',
    accountIdMasked: maskedVaultReference('bitget', userId),
    market: 'CRYPTO_FUTURES',
    symbol,
    positionSide: holdSide,
    currency: 'USDT',
    status: 'closed',
    filledAt: openedAt,
    closedAt,
    entryPrice,
    exitPrice,
    initialQuantity: opened,
    closedQuantity: closed,
    remainingQuantity: 0,
    grossPnl: pnl,
    fees: openFee != null && closeFee != null ? openFee + closeFee : null,
    entryFee: openFee,
    exitFee: closeFee,
    tax: null,
    providerReportedNetPnl: netProfit,
    providerReportedNetPnlBasis: 'BITGET_HISTORY_POSITION',
    providerFunding: funding,
    warnings: [
      'BITGET_PROVIDER_REPORTED_NET_PNL_NOT_USED_FOR_ANALYTICS',
      'BITGET_FUNDING_RETAINED_AS_PROVENANCE_ONLY',
      'REAL_ACCOUNT_HISTORY_NOT_PERSISTED',
    ],
  } as Record<string, unknown>;
}

async function readBitget(
  raw: Record<string, string>,
  userId: string,
  startMs: number,
  endMs: number,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  counter: { value: number },
  maxPages: number,
) {
  const credentials: BitgetCredentials = {
    apiKey: requiredCredential(raw, 'apiKey'),
    secretKey: requiredCredential(raw, 'secretKey'),
    passphrase: requiredCredential(raw, 'passphrase'),
  };
  const rows = new Map<string, Record<string, unknown>>();
  let cursor: string | undefined;
  let truncated = false;

  for (let page = 0; page < maxPages; page += 1) {
    const response = await executeGet(
      'bitget',
      prepareBitgetHistoryPositions(credentials, startMs, endMs, cursor),
      fetchImpl,
      signal,
      counter,
    );
    const envelope = objectRecord(response);
    const code = envelope?.code == null ? '' : String(envelope.code);
    if (!envelope || code !== '00000') throw new AccountReadonlyError('BITGET_HISTORY_RESPONSE_INVALID');
    const data = objectRecord(envelope.data);
    if (!data || !Array.isArray(data.list)) throw new AccountReadonlyError('BITGET_HISTORY_RESPONSE_INVALID');
    for (const rawRow of data.list) {
      const row = objectRecord(rawRow);
      const id = requiredText(row?.positionId);
      if (row && id) rows.set(id, row);
    }
    const endId = requiredText(data.endId);
    if (data.list.length < 100 || !endId) {
      cursor = undefined;
      break;
    }
    cursor = endId;
    if (page === maxPages - 1) truncated = true;
  }

  const payloads: Record<string, unknown>[] = [];
  let normalizationFailures = 0;
  for (const row of rows.values()) {
    const payload = buildBitgetPayload(row, userId);
    if (payload) payloads.push(payload);
    else normalizationFailures += 1;
  }
  if (normalizationFailures > 0) truncated = true;
  return { payloads, truncated, normalizationFailures };
}

async function readKiwoom(
  raw: Record<string, string>,
  userId: string,
  endMs: number,
  days: number,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  counter: { value: number },
  maxDomesticDates: number,
) {
  const credentials: KiwoomReadonlyCredentials = {
    appKey: requiredCredential(raw, 'appKey'),
    appSecret: requiredCredential(raw, 'appSecret'),
  };
  const allDates = recentKstDateKeys(endMs, days);
  const weekdays = allDates.filter(kstWeekday);
  const domesticDates = weekdays.slice(-maxDomesticDates);
  let truncated = weekdays.length > domesticDates.length;
  const provider = new KiwoomReadonlyProvider(fetchImpl, () => endMs, () => { counter.value += 1; });
  const history = await provider.journalHistory(credentials, {
    domesticDates,
    usStartDate: allDates[0] ?? kstDateKey(endMs),
    usEndDate: allDates.at(-1) ?? kstDateKey(endMs),
  }, signal);

  const payloads: Record<string, unknown>[] = [];
  const realizedEvidence: AccountJournalRealizedEvidence[] = [];
  let normalizationFailures = 0;

  // 키움은 거래가 없는 날에도 모든 필드가 빈 문자열인 자리표시 행을 돌려준다.
  // 이는 '정규화 실패'가 아니라 '그날 거래 없음'이므로 실패로 세면 안 된다.
  const emptyRow = (row: Record<string, unknown>) =>
    Object.values(row).every((value) => String(value ?? '').trim() === '');
  const failureSamples: Record<string, unknown>[] = [];
  for (const day of history.domesticDaily) {
    for (const row of day.rows) {
      if (emptyRow(row)) continue;
      const evidence = buildKiwoomDomesticEvidence(row, day.date);
      if (evidence) realizedEvidence.push(evidence);
      else {
        normalizationFailures += 1;
        if (failureSamples.length < 3) failureSamples.push({ kind: 'domestic', date: day.date, row });
      }
    }
  }
  for (const day of history.usDaily) {
    for (const row of day.rows) {
      if (emptyRow(row)) continue;
      const payload = buildKiwoomUsPayload(row, day.date, userId);
      if (payload) payloads.push(payload);
      else {
        normalizationFailures += 1;
        if (failureSamples.length < 3) failureSamples.push({ kind: 'us', date: day.date, row });
      }
    }
  }
  // 정규화 실패는 조용히 0건으로 사라지면 안 된다. 어떤 행이 왜 걸렸는지 남긴다.
  if (normalizationFailures > 0) {
    console.warn('[account-journal] kiwoom normalization failures',
      JSON.stringify({ failures: normalizationFailures, samples: failureSamples }).slice(0, 1500));
  }

  if (normalizationFailures > 0) truncated = true;
  return { payloads, realizedEvidence, truncated, normalizationFailures };
}

export function createAccountJournalHistoryReader(options: AccountJournalHistoryOptions = {}) {
  const repositoryFactory = options.repositoryFactory ?? createAccountReadonlyCredentialRepository;
  const decryptCredentials = options.decryptCredentials ?? decryptTradingCredentials;
  const fetchImpl = options.fetchImpl ?? fetch;
  const defaultFlags = accountReadFlags();
  const flags = {
    toss: options.flags?.toss ?? defaultFlags.toss,
    upbit: options.flags?.upbit ?? defaultFlags.upbit,
    bitget: options.flags?.bitget ?? defaultFlags.bitget,
    kiwoom: options.flags?.kiwoom ?? defaultFlags.kiwoom,
  };
  const timeoutMs = normalizedTimeout(options.providerTimeoutMs);
  const maxTossOrders = Math.max(1, Math.min(500, Math.trunc(options.maxTossOrders ?? DEFAULT_MAX_TOSS_ORDERS)));
  const maxUpbitOrders = Math.max(1, Math.min(200, Math.trunc(options.maxUpbitOrders ?? DEFAULT_MAX_UPBIT_ORDERS)));
  const maxBitgetPages = Math.max(1, Math.min(10, Math.trunc(options.maxBitgetPages ?? DEFAULT_MAX_BITGET_PAGES)));
  const maxKiwoomDomesticDates = Math.max(1, Math.min(31, Math.trunc(options.maxKiwoomDomesticDates ?? DEFAULT_MAX_KIWOOM_DOMESTIC_DATES)));

  return async function readAccountJournalHistory(input: {
    userId: string;
    range: TradeRange;
    providers: readonly HistoryProvider[];
    now?: Date;
  }): Promise<AccountJournalHistoryResult> {
    const now = input.now ?? new Date();
    const userId = input.userId.trim();
    const { days, capped } = historyDays(input.range);
    const endMs = now.getTime();
    const startMs = endMs - days * DAY_MS;
    const payloads: Record<string, unknown>[] = [];
    const realizedEvidence: AccountJournalRealizedEvidence[] = [];
    const providers: AccountJournalHistoryProviderStatus[] = [];
    let privateProviderRequests = 0;
    let anyTruncated = capped;

    for (const provider of [...new Set(input.providers)]) {
      const counter = { value: 0 };
      if (!flags[provider]) {
        providers.push({
          provider, configured: null, enabled: false, status: 'DISABLED', records: 0,
          privateProviderRequests: 0, truncated: false, errorCode: 'ACCOUNT_READ_DISABLED',
        });
        continue;
      }

      try {
        const loaded = await loadCredentials(userId, provider, repositoryFactory, decryptCredentials);
        if (!loaded.configured || !loaded.credentials) {
          providers.push({
            provider, configured: false, enabled: true, status: 'NOT_CONFIGURED', records: 0,
            privateProviderRequests: 0, truncated: false, errorCode: null,
          });
          continue;
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error('PROVIDER_TIMEOUT')), timeoutMs);
        try {
          const result = provider === 'toss'
            ? await readToss(loaded.credentials, userId, startMs, endMs, fetchImpl, controller.signal, counter, maxTossOrders)
            : provider === 'upbit'
              ? await readUpbit(loaded.credentials, userId, startMs, endMs, fetchImpl, controller.signal, counter, maxUpbitOrders)
              : provider === 'bitget'
                ? await readBitget(loaded.credentials, userId, startMs, endMs, fetchImpl, controller.signal, counter, maxBitgetPages)
                : await readKiwoom(loaded.credentials, userId, endMs, days, fetchImpl, controller.signal, counter, maxKiwoomDomesticDates);
          payloads.push(...result.payloads);
          const providerRealizedEvidence: AccountJournalRealizedEvidence[] =
            'realizedEvidence' in result && Array.isArray(result.realizedEvidence)
              ? result.realizedEvidence as AccountJournalRealizedEvidence[]
              : [];
          realizedEvidence.push(...providerRealizedEvidence);
          anyTruncated ||= result.truncated;
          providers.push({
            provider,
            configured: true,
            enabled: true,
            status: result.truncated ? 'PARTIAL' : 'READY',
            records: result.payloads.length + providerRealizedEvidence.length,
            privateProviderRequests: counter.value,
            truncated: result.truncated,
            errorCode: result.normalizationFailures > 0 ? 'HISTORY_NORMALIZATION_PARTIAL' : null,
          });
        } finally {
          clearTimeout(timer);
        }
      } catch (cause) {
        providers.push({
          provider, configured: true, enabled: true, status: 'UNAVAILABLE', records: 0,
          privateProviderRequests: counter.value, truncated: false, errorCode: providerFailureCode(cause),
        });
      }
      privateProviderRequests += counter.value;
    }

    return {
      payloads,
      realizedEvidence,
      requestedRange: input.range,
      effectiveDays: days,
      rangeCapped: capped,
      persisted: false,
      privateProviderRequests,
      providers,
      truncated: anyTruncated,
      safety: {
        orderRequests: 0, cancelRequests: 0, amendRequests: 0, transferRequests: 0, withdrawalRequests: 0,
        credentialsReturned: false, liveTradingEnabled: false, autoTradingEnabled: false,
      },
    };
  };
}

export const readAccountJournalHistory = createAccountJournalHistoryReader();
