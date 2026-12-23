import { createHash } from 'node:crypto';
import { Router, type IRouter, type Response } from 'express';
import { createVaultBackedAccountReaders } from '../features/account-readonly/account-readonly.runtime';
import type { AccountProvider, CanonicalPosition } from '../features/account-readonly/account-readonly.contract';
import {
  createServiceRoleTradingRepository, createSupabaseTradingRepository, safeConnections, type TradingRepository,
} from '../services/trade-automation.repository';
import { readFile } from 'node:fs/promises';
import { tripKillSwitchForRiskFailure } from '../services/trade-kill-switch.service';
import { CRYPTO_LIVE_ARM_HARD_CAP_KRW, CRYPTO_LIVE_ARM_MARKETS, CRYPTO_LIVE_ARM_MAX_TTL_MINUTES, normalizeCryptoLiveArm } from '../services/crypto-live-arm.service';
import { automaticLiveExecutionEnabled, liveExecutionEnabled, TradeAutomationService } from '../services/trade-automation.service';
import { syncFuturesWebGridCapitalFromPolicy } from '../services/futures-web-grid-capital-sync.service';
import { TradeCancelReconciliationService } from '../services/trade-cancel-reconciliation.service';
import { TradeExecutionService } from '../services/trade-execution.service';
import { liveTradingHoldings, paperTradingHoldings } from '../services/trading-holdings-readonly.service';
import {
  canonicalAutomaticLivePositions,
  readAutomaticLiveExecutionAccount,
  automaticLiveIsolationReceipt,
} from '../services/automatic-live-position-isolation.service';
import { TradeOrderAmendmentService } from '../services/trade-order-amendment.service';
import { TradeExecutionLedgerProjectionService } from '../services/trade-execution-ledger-projection.service';
import {
  readMemberAutoTradingBackgroundRuntimeHealth,
  automaticPaperWalletBootstrapReadiness,
  AUTOMATIC_PAPER_ACCOUNT_ID,
  memberAutoTradingWorkerMode,
  SupabaseMemberAutoTradingBackgroundSource,
  liveBackgroundEnabled,
  automaticLiveMarketScope,
} from '../services/member-auto-trading-background-worker.service';
import {
  AUTO_RUN_ASSET_CLASSES,
  autoRunMarketLanes,
  autoRunState,
  autoRunSwitchOn,
  readAutoRunAudit,
  readAutoRunControl,
  recordAutoRunKillSwitch,
  recordAutoRunPolicyToggle,
  recordAutoRunResume,
  registerAutoRunLiveResolver,
  startAutoRun,
  startAutoRunMarket,
  stopAutoRun,
  stopAutoRunMarket,
  type AutoRunLiveResolver,
} from '../services/trade-automation-run-control.service';
import { auditAutomaticLivePreactivation } from '../services/automatic-live-preactivation-audit.service';
import { assertPublicLivePlanOrigin, publicPlanPolicy, assertPublicPlanApprovalOrigin } from '../services/public-live-plan-origin.service';
import { kstDayKey } from '../services/kst-day-key';
import { createSupabasePaperJournalRepository } from '../services/paper-journal-supabase.repository';
import { getUserSupabase } from '../lib/supabase';
import type { StoredPaperJournalRecord } from '../services/paper-journal.types';
import { memberAutomaticPaperReadiness } from '../services/member-auto-trading-readiness.service';
import { buildSafetyGate } from '../services/auto-trading-safety-gate.service';
import { readUserTelegramDeliveryWorkerHealth } from '../features/user-broker-telegram/user-broker-telegram.worker';
import {
  buildSplitLegRevalidationEvidence,
  TradeSplitOrderExecutionService,
} from '../services/trade-split-order-execution.service';
import type { SplitTradingOrder } from '../services/trade-split-order-materializer.service';
import type { SplitOrderRepository } from '../services/trade-split-order.repository';
import { createSupabaseSplitOrderRepository } from '../services/trade-split-order-supabase.repository';
import {
  credentialConfigurationStatus,
  decryptTradingCredentials,
  encryptTradingCredentials,
} from '../services/trade-credential-vault.service';
import {
  createAccountReadonlyCredentialRepository,
  type AccountReadonlyCredentialRepository,
  type ReadonlyCredentialProvider,
} from '../features/account-readonly/account-readonly.repository';
import { normalizeTradingPolicy } from '../services/trade-automation-risk.service';
import {
  activeAutomaticPositions,
  emergencyStopPolicy,
  pausePolicy,
} from '../services/member-trading-stop.service';
import { liveConnectionVerificationAllowsReducingExit, liveConnectionVerificationFresh } from '../services/live-connection-verification.service';
import {
  MEMBER_ASSET_CLASS_CAP_KRW,
  MEMBER_ORDER_LIMIT_MAX_KRW,
  enforceMemberTradingPolicy,
  limitFromCapital,
  resumeMemberTradingPolicy,
} from '../services/trade-automation-policy-guard.service';
import { spotLiveRuntimeStatus } from '../services/spot-live-limited-capability.service';
import { futuresLiveRuntimeStatus } from '../services/futures-live-limited-capability.service';
import {
  evaluateFormulaAiAutoRehearsal,
  FORMULA_AI_REHEARSAL_POLICY_VERSION,
  runFormulaAiPaperRehearsalProbe,
} from '../services/formula-ai-auto-rehearsal.service';
import { FORMULA_AI_LIVE_EXCEPTION_POLICY_VERSION } from '../services/formula-ai-live-exception.service';
import { hasCapability } from '../../../packages/member-access/src/index.js';
import { requireAdmin, type AuthenticatedRequest } from '../middleware/auth';
import { createScannerPaperPlansRouter } from './scanner-paper-plans';
import type {
  ExchangeConnection,
  TradingAssetClass,
  TradingExchange,
  TradingOrder,
  TradingPlan,
  TradingPlanInput,
  TradingPolicy,
  TradingSignalState,
} from '../services/trade-automation.types';
import {
  PRODUCTION_ADMIN_MAX_BITGET_LEVERAGE,
  PRODUCTION_EXCHANGE_MAX_BITGET_LEVERAGE,
  PRODUCTION_ADMIN_DISCOVERY_MAX_SINGLE_ENTRY_KRW,
  PRODUCTION_ADMIN_MAX_SINGLE_ENTRY_KRW,
  PRODUCTION_MEMBER_MAX_BITGET_LEVERAGE,
  PRODUCTION_MEMBER_DISCOVERY_MAX_SINGLE_ENTRY_KRW,
  PRODUCTION_MEMBER_MAX_SINGLE_ENTRY_KRW,
  PRODUCTION_MIN_BITGET_LEVERAGE,
} from '../services/trade-automation.types';

const router: IRouter = Router();
router.use(createScannerPaperPlansRouter());
// 자동매매 설정·계좌 연결·작동/종료를 바꾸는 쓰기 요청이 오면 /status 캐시를 즉시 버린다.
// 그래야 화면이 낡은 '작동중' 스냅샷을 붙잡지 않고 새 계산을 받는다.
router.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  const userId = String((req as AuthenticatedRequest).member?.id ?? '');
  if (userId) {
    tradeAutomationStatusCache.delete(userId);
    activePositionsCache.delete(userId);
  }
  return next();
});
const EXCHANGES = new Set<TradingExchange>(['bitget', 'upbit', 'kiwoom', 'toss']);
const CANCEL_RECONCILIATION_STATES = new Set([
  'SUBMITTED', 'ACCEPTED', 'PARTIALLY_FILLED', 'CANCEL_REQUESTED', 'RECOVERY_REQUIRED',
]);
let repositoryFactoryForTests: ((userId: string) => TradingRepository) | null = null;
let livePolicyAuthorityOverrideForTests: boolean | null = null;
let paperRuntimeWalletReaderForTests:
  ((userId: string) => Promise<StoredPaperJournalRecord | null>) | null = null;
let paperRuntimeRecordsReaderForTests:
  ((userId: string) => Promise<StoredPaperJournalRecord[]>) | null = null;
let paperRuntimeAdminGuardReaderForTests:
  ((userId: string) => Promise<boolean>) | null = null;
export function setTradePaperRuntimeAdminGuardReaderForTests(
  reader: ((userId: string) => Promise<boolean>) | null,
) { paperRuntimeAdminGuardReaderForTests = reader; }
export function setTradePaperRuntimeRecordsReaderForTests(
  reader: ((userId: string) => Promise<StoredPaperJournalRecord[]>) | null,
) { paperRuntimeRecordsReaderForTests = reader; }

export function setTradePaperRuntimeWalletReaderForTests(
  reader: ((userId: string) => Promise<StoredPaperJournalRecord | null>) | null,
) {
  paperRuntimeWalletReaderForTests = reader;
}
let splitRepositoryFactoryForTests: ((userId: string) => SplitOrderRepository) | null = null;
let readonlyCredentialRepositoryFactoryForTests:
  ((userId: string) => Pick<AccountReadonlyCredentialRepository, 'get'>) | null = null;
type ExitPreviewReaders = ReturnType<typeof createVaultBackedAccountReaders>;
let exitPreviewReadersFactoryForTests: (() => ExitPreviewReaders) | null = null;

export function setTradeAutomationRepositoryFactoryForTests(
  factory: ((userId: string) => TradingRepository) | null,
) {
  repositoryFactoryForTests = factory;
}

export function setTradeLivePolicyAuthorityOverrideForTests(value: boolean | null) {
  livePolicyAuthorityOverrideForTests = value;
}

export function setTradeSplitOrderRepositoryFactoryForTests(
  factory: ((userId: string) => SplitOrderRepository) | null,
) {
  splitRepositoryFactoryForTests = factory;
}

export function setTradeReadonlyCredentialRepositoryFactoryForTests(
  factory: ((userId: string) => Pick<AccountReadonlyCredentialRepository, 'get'>) | null,
) {
  readonlyCredentialRepositoryFactoryForTests = factory;
}

export function setTradeExitPreviewReadersFactoryForTests(factory: (() => ExitPreviewReaders) | null) {
  exitPreviewReadersFactoryForTests = factory;
}

function planVersion(plan: TradingPlan) {
  return Number.isInteger(plan.version) && Number(plan.version) >= 0 ? Number(plan.version) : 0;
}

function tradingAssetClassForPlan(plan: Pick<TradingPlan, 'exchange' | 'market'>): TradingAssetClass {
  if (plan.exchange === 'upbit') return 'crypto_spot';
  if (plan.exchange === 'bitget') return 'crypto_futures';
  const market = String(plan.market ?? '').trim().toUpperCase();
  if (market.includes('US') || market.includes('NASDAQ') || market.includes('NYSE') || market.includes('AMEX')) {
    return 'us_stock';
  }
  return 'domestic_stock';
}

const PENDING_ORDER_STATES = new Set<TradingOrder['state']>([
  'PLANNED',
  'APPROVAL_PENDING',
  'SUBMITTED',
  'ACCEPTED',
  'PARTIALLY_FILLED',
  'CANCEL_REQUESTED',
  'RECOVERY_REQUIRED',
]);

type MarketActivitySummary = {
  pendingOrders: number;
  recoveryRequiredOrders: number;
  todayOrders: number;
  todayFilledOrders: number;
  lastActivityAt: string | null;
};

function emptyMarketActivity(): Record<TradingAssetClass, MarketActivitySummary> {
  return {
    domestic_stock: { pendingOrders: 0, recoveryRequiredOrders: 0, todayOrders: 0, todayFilledOrders: 0, lastActivityAt: null },
    us_stock: { pendingOrders: 0, recoveryRequiredOrders: 0, todayOrders: 0, todayFilledOrders: 0, lastActivityAt: null },
    crypto_spot: { pendingOrders: 0, recoveryRequiredOrders: 0, todayOrders: 0, todayFilledOrders: 0, lastActivityAt: null },
    crypto_futures: { pendingOrders: 0, recoveryRequiredOrders: 0, todayOrders: 0, todayFilledOrders: 0, lastActivityAt: null },
  };
}

const AUTO_RUN_SCOPE_KEY: Record<TradingAssetClass, 'KR_STOCK' | 'US_STOCK' | 'CRYPTO_SPOT' | 'CRYPTO_FUTURES'> = {
  domestic_stock: 'KR_STOCK',
  us_stock: 'US_STOCK',
  crypto_spot: 'CRYPTO_SPOT',
  crypto_futures: 'CRYPTO_FUTURES',
};

/** 클라이언트가 보내는 4시장 키(KR_STOCK/…)와 assetClass 이름을 모두 받는다. */
function normalizeRunMarket(raw: unknown): TradingAssetClass | null {
  const value = String(raw ?? '').trim().toUpperCase();
  if (!value) return null;
  const direct = Object.entries(AUTO_RUN_SCOPE_KEY).find(([, key]) => key === value);
  if (direct) return direct[0] as TradingAssetClass;
  const assetClasses = Object.keys(AUTO_RUN_SCOPE_KEY) as TradingAssetClass[];
  return assetClasses.find((assetClass) => assetClass.toUpperCase() === value) ?? null;
}

/**
 * A market runs LIVE only when every server gate is open: the background LIVE
 * worker, the provider's automatic LIVE gate and the owner's per-market LIVE
 * scope (#1923). Otherwise the market runs as 자동모의매매 (Paper). The member's
 * 작동 button never changes any of these gates.
 */
const autoRunLiveResolver: AutoRunLiveResolver = (assetClass, exchange) => liveBackgroundEnabled()
  && automaticLiveExecutionEnabled(exchange)
  && automaticLiveMarketScope().includes(AUTO_RUN_SCOPE_KEY[assetClass]);
registerAutoRunLiveResolver(autoRunLiveResolver);

async function autoRunStatus(
  repository: TradingRepository,
  userId: string,
  policy: TradingPolicy,
  globalStopped: boolean,
  preloaded?: Promise<[{ control: any; storageReady: boolean }, Awaited<ReturnType<typeof readAutoRunAudit>>]>,
) {
  const [{ control, storageReady }, audit] = preloaded ? await preloaded : await Promise.all([
    readAutoRunControl(repository, userId),
    readAutoRunAudit(repository, userId, 5),
  ]);
  const lanes = autoRunMarketLanes(policy, autoRunLiveResolver);
  const state = autoRunState(policy, control, globalStopped);
  return {
    state,
    switchOn: autoRunSwitchOn(policy),
    running: state === 'RUNNING',
    // Owner decision 2026-10-17: no per-order approval while 작동 is ON.
    perOrderApprovalRequired: false,
    orderMethod: state === 'RUNNING' ? 'AUTOMATIC_WHILE_RUNNING' : 'STOPPED',
    markets: Object.fromEntries(AUTO_RUN_ASSET_CLASSES.map((assetClass) => [assetClass, {
      ...lanes[assetClass],
      liveConfirmed: control.liveConfirmedMarkets.includes(assetClass),
    }])),
    lossLimit: {
      dailyLossLimitPercent: policy.dailyLossLimitPercent,
      totalDailyLossLimitPercent: policy.totalDailyLossLimitPercent,
      autoStopped: state === 'AUTO_STOPPED',
      autoStopReason: state === 'AUTO_STOPPED' ? control.lastReason : null,
    },
    perSymbolMaxKrw: policy.maxInstrumentKrw,
    maxAssetPercent: policy.maxAssetPercent,
    lastAction: control.lastAction,
    lastReason: control.lastReason,
    changedAt: control.changedAt,
    controlStorageReady: storageReady,
    recentAudit: audit.entries.map(({ userId: _owner, ...entry }) => entry),
  };
}

function requireLiveOrderCapability(req: AuthenticatedRequest, res: Response): boolean {
  if (req.member && hasCapability(req.member, 'canPlaceOrders')) return true;
  res.status(403).json({
    ok: false,
    error: 'CAPABILITY_REQUIRED',
    capability: 'canPlaceOrders',
    orderSubmitted: false,
    orderCanceled: false,
    orderAmended: false,
  });
  return false;
}

function context(req: AuthenticatedRequest) {
  if (!req.member?.id) throw new Error('LOGIN_REQUIRED');
  const userId = req.member.id;
  const repository = repositoryFactoryForTests
    ? repositoryFactoryForTests(userId)
    : req.accessToken
      ? createSupabaseTradingRepository(req.accessToken, userId, maximumSingleEntryKrw(req))
      : (() => { throw new Error('LOGIN_REQUIRED'); })();
  const splitRepository = splitRepositoryFactoryForTests
    ? splitRepositoryFactoryForTests(userId)
    : req.accessToken
      ? createSupabaseSplitOrderRepository(req.accessToken, userId)
      : null;
  const automation = new TradeAutomationService(repository);
  const splitExecution = splitRepository ? new TradeSplitOrderExecutionService(splitRepository, {
    async invalidateSignal(input) {
      const current = await repository.getPlan(input.userId, input.planId);
      if (!current) throw new Error('TRADE_PLAN_NOT_FOUND');
      if (planVersion(current) !== input.approvedPlanVersion) throw new Error('APPROVAL_VERSION_CHANGED');
      if (current.state !== 'SUBMITTED') return;
      const halted = { ...current, state: 'EXPIRED' as const, updatedAt: new Date().toISOString() };
      const applied = await repository.compareAndSetPlan(
        halted,
        'SUBMITTED',
        input.approvedPlanVersion,
      );
      if (!applied) throw new Error('TRADE_PLAN_CONCURRENTLY_CHANGED');
    },
    async handleRisk(input) {
      if (input.reason !== 'FAST_MOVE_DETECTED') throw new Error('TRADE_SPLIT_RISK_REASON_UNSUPPORTED');
      // A fast move on one split plan stops this member's new entries (member-scoped kill code).
      await tripKillSwitchForRiskFailure({
        repository, userId: input.userId, blockCodes: [input.reason],
        plan: await repository.getPlan(input.userId, input.planId).catch(() => null),
      });
    },
  }) : null;
  return {
    userId,
    repository,
    automation,
    execution: new TradeExecutionService(repository),
    amendment: new TradeOrderAmendmentService(repository),
    ledger: new TradeExecutionLedgerProjectionService(repository),
    splitExecution,
    cancellation: new TradeCancelReconciliationService(repository),
  };
}

/**
 * Emergency stop: cancel pending/open ENTRY orders through the canonical
 * cancel path. A protective exit (reduce-only, or a cash-market SELL) is
 * never canceled, so stop-loss / take-profit orders of owned positions stay.
 */
function isEntryOrderPlan(plan: TradingPlan) {
  if (plan.reduceOnly === true) return false;
  // Bitget closes only through reduce-only; a cash-market position is reduced by a SELL.
  return plan.exchange === 'bitget' || plan.side === 'buy';
}

type EntryOrderCancellation = {
  entryOrdersCanceled: number;
  entryOrderCancelsPending: number;
  entryOrderCancelFailures: number;
  protectiveExitOrdersKept: number;
  manualOrdersKept: number;
};

async function cancelOpenEntryOrders(
  repository: TradingRepository, userId: string, summary: EntryOrderCancellation,
  onlyMarket?: TradingAssetClass,
) {
  const cancellation = new TradeCancelReconciliationService(repository);
  for (const order of await repository.listOrders(userId)) {
    if (!CANCEL_RECONCILIATION_STATES.has(order.state)) continue;
    try {
      const plan = await repository.getPlan(userId, order.planId);
      if (!plan) throw new Error('TRADE_PLAN_NOT_FOUND');
      if (!isEntryOrderPlan(plan)) { summary.protectiveExitOrdersKept += 1; continue; }
      // 시장별 종료: 그 시장 계획의 주문만 취소한다.
      if (onlyMarket && tradingAssetClassForPlan(plan) !== onlyMarket) continue;
      const canceled = await cancellation.cancel(userId, plan, order);
      if (canceled.state === 'CANCELED') summary.entryOrdersCanceled += 1;
      else summary.entryOrderCancelsPending += 1;
    } catch {
      summary.entryOrderCancelFailures += 1;
    }
  }
  return summary;
}

function emptyEntryOrderCancellation(): EntryOrderCancellation {
  return {
    entryOrdersCanceled: 0, entryOrderCancelsPending: 0,
    entryOrderCancelFailures: 0, protectiveExitOrdersKept: 0, manualOrdersKept: 0,
  };
}

/**
 * 일시정지/긴급정지: "자동매매가 낸" 미체결 진입 주문만 취소한다.
 * - executionMode !== 'automatic' 인 주문(직접 낸 주문)은 절대 취소하지 않는다.
 * - 보호주문(reduce-only·현물 SELL)도 유지한다 — 포지션을 들고 있는 동안 손절선이 사라지면 안 된다.
 * - 거래소 전체 취소(cancel-all) 같은 명령은 쓰지 않는다. 주문 1건씩 정식 취소 경로로만 처리한다.
 */
async function cancelOpenUnfilledOrders(
  repository: TradingRepository, userId: string, summary: EntryOrderCancellation,
) {
  const cancellation = new TradeCancelReconciliationService(repository);
  for (const order of await repository.listOrders(userId)) {
    if (!CANCEL_RECONCILIATION_STATES.has(order.state)) continue;
    try {
      const plan = await repository.getPlan(userId, order.planId);
      if (!plan) throw new Error('TRADE_PLAN_NOT_FOUND');
      // 수동 주문은 손대지 않는다(집계만 한다).
      if (plan.executionMode !== 'automatic') { summary.manualOrdersKept += 1; continue; }
      // 자동 진입 주문만 취소한다. 자동 보호주문(청산 주문)은 유지한다.
      if (!isEntryOrderPlan(plan)) { summary.protectiveExitOrdersKept += 1; continue; }
      const canceled = await cancellation.cancel(userId, plan, order);
      if (canceled.state === 'CANCELED') summary.entryOrdersCanceled += 1;
      else summary.entryOrderCancelsPending += 1;
    } catch {
      summary.entryOrderCancelFailures += 1;
    }
  }
  return summary;
}

const EXIT_SIDE: Record<string, 'buy' | 'sell'> = { buy: 'sell', long: 'sell', sell: 'buy', short: 'buy' };

/**
 * 긴급정지 청산: activeAutomaticPositions()가 고른 "자동 진입" 포지션만
 * reduce-only 시장가로 청산한다. 수동 진입 계획은 이 함수에 전달되지 않는다.
 */
async function closeAutomaticPositions(
  userId: string,
  repository: TradingRepository,
  automation: TradeAutomationService,
  execution: TradeExecutionService,
  policy: TradingPolicy,
) {
  const [plans, orders] = await Promise.all([
    repository.listPlans(userId), repository.listOrders(userId),
  ]);
  const positions = activeAutomaticPositions(plans, orders);
  const summary = {
    automaticPositionsFound: positions.length,
    automaticPositionsClosed: 0,
    automaticPositionCloseFailures: 0,
    manualPositionsTouched: 0,
    closeResults: [] as Array<{ planId: string; symbol: string; ok: boolean; errorCode: string | null; orderId: string | null }>,
  };
  const plansById = new Map(plans.map((plan) => [plan.id, plan]));
  for (const position of positions) {
    const entry = plansById.get(position.planId);
    const side = EXIT_SIDE[String(entry?.side ?? position.side)];
    const referencePrice = entry?.marketSnapshot?.currentPrice ?? position.entryPrice;
    if (!entry || !side || !(typeof referencePrice === 'number' && Number.isFinite(referencePrice) && referencePrice > 0)) {
      summary.automaticPositionCloseFailures += 1;
      summary.closeResults.push({
        planId: position.planId, symbol: position.symbol, ok: false,
        errorCode: 'EMERGENCY_EXIT_REFERENCE_PRICE_REQUIRED', orderId: null,
      });
      continue;
    }
    try {
      const input: TradingPlanInput = {
        userId,
        exchange: entry.exchange,
        accountMode: entry.accountMode,
        stockBroker: entry.stockBroker ?? null,
        stockExchange: entry.stockExchange ?? null,
        strategyId: entry.strategyId,
        signalId: `${entry.signalId}:emergency-exit:${Date.now()}`,
        symbol: entry.symbol,
        market: entry.market,
        side,
        orderType: 'market',
        quantity: position.quantity,
        quoteAmount: null,
        limitPrice: referencePrice,
        estimatedKrw: referencePrice * position.quantity,
        stopPrice: referencePrice,
        targetPrices: [],
        splitRatios: [100],
        leverage: entry.leverage ?? null,
        marginMode: entry.marginMode ?? null,
        reduceOnly: true,
        invalidateAction: 'hold',
        signalReasons: [
          'EMERGENCY_STOP_EXIT',
          `AUTO_EXIT_ENTRY_PLAN:${entry.id}`,
          'MEMBER_EMERGENCY_STOP',
        ],
        marketSnapshot: {
          ...entry.marketSnapshot,
          currentPrice: referencePrice,
          plannedPrice: referencePrice,
        },
        entryPrice: null,
        entryZoneLow: null,
        entryZoneHigh: null,
      };
      const created = await automation.createPlan(userId, input, policy, false, { protectiveExit: true });
      if (!created.plan) {
        summary.automaticPositionCloseFailures += 1;
        summary.closeResults.push({
          planId: position.planId, symbol: position.symbol, ok: false,
          errorCode: created.decision.blockCodes[0] ?? 'EMERGENCY_EXIT_PLAN_BLOCKED', orderId: null,
        });
        continue;
      }
      const executed = await executeSubmittedPlan(userId, created.plan, automation, execution, null);
      const ok = executed.order.state === 'FILLED' || executed.order.state === 'PARTIALLY_FILLED'
        || executed.order.state === 'ACCEPTED' || executed.order.state === 'SUBMITTED';
      if (ok) summary.automaticPositionsClosed += 1;
      else summary.automaticPositionCloseFailures += 1;
      summary.closeResults.push({
        planId: position.planId, symbol: position.symbol, ok,
        errorCode: ok ? null : executed.order.state, orderId: executed.order.id ?? null,
      });
    } catch (error) {
      summary.automaticPositionCloseFailures += 1;
      summary.closeResults.push({
        planId: position.planId, symbol: position.symbol, ok: false,
        errorCode: error instanceof Error ? error.message.split(':')[0]! : 'EMERGENCY_EXIT_FAILED',
        orderId: null,
      });
    }
  }
  return summary;
}


function liveExecutionReadinessForConnection(
  exchange: TradingExchange,
  connection: ExchangeConnection | null,
  vaultEncryptionConfigured: boolean,
) {
  const blockers: string[] = [];
  if (!vaultEncryptionConfigured) blockers.push('CREDENTIAL_VAULT_NOT_READY');
  if (!connection?.configured || connection.accountMode !== 'live') blockers.push('LIVE_CONNECTION_NOT_CONFIGURED');
  if (connection?.configured && connection.accountMode === 'live'
    && !liveConnectionVerificationFresh(connection)) {
    blockers.push(liveConnectionVerificationAllowsReducingExit(connection)
      ? 'LIVE_CONNECTION_VERIFICATION_EXPIRED' : 'LIVE_CONNECTION_NOT_VERIFIED');
  }
  if (!liveExecutionEnabled(exchange)) blockers.push('MANUAL_LIVE_SERVER_GATE_OFF');
  return {
    connectionConfigured: connection?.configured === true && connection.accountMode === 'live',
    providerVerified: liveConnectionVerificationFresh(connection),
    manualServerGateEnabled: liveExecutionEnabled(exchange),
    readyForManualExitEvaluation: blockers.filter((code) => code !== 'LIVE_CONNECTION_VERIFICATION_EXPIRED').length === 0,
    readyForManualOrderEvaluation: blockers.length === 0,
    blockers,
    orderSubmissionPerformedByPreview: false,
    executionAuthorityGrantedByPreview: false,
  };
}

function sanitizedAutomaticRuntimeHealth() {
  const health = readMemberAutoTradingBackgroundRuntimeHealth();
  return {
    enabled: health.enabled,
    liveModeRequested: health.liveModeRequested,
    lastTickAt: health.lastTickAt,
    lastSuccessfulTickAt: health.lastSuccessfulTickAt,
    lastActivityAt: health.lastActivityAt,
    lastActivity: { ...health.lastActivity },
    tickOk: health.tickOk,
    handoffReady: health.handoffReady,
    handoffErrorCode: health.handoffErrorCode,
    newEntriesFailClosed: health.newEntriesFailClosed,
    liveEntryArmPresent: health.liveEntryArmPresent,
    liveEntriesArmed: health.liveEntriesArmed,
    liveEntryWarmupComplete: health.liveEntryWarmupComplete,
    liveReadinessCycleComplete: health.liveReadinessCycleComplete,
    liveCycleAllFourPolicyReady: health.liveCycleAllFourPolicyReady,
    // Owner-approved server market scope for automatic LIVE entries.
    liveMarketScope: [...health.liveMarketScope],
    liveCycleScopedPolicyReady: health.liveCycleScopedPolicyReady,
    globalEmergencyStopActive: health.globalEmergencyStopActive,
    errorCode: health.errorCode,
  };
}

function sanitizedTelegramDeliveryRuntimeHealth() {
  const health = readUserTelegramDeliveryWorkerHealth();
  return {
    enabled: health.enabled,
    lastTickAt: health.lastTickAt,
    tickOk: health.tickOk,
    deliveryConfirmed: health.deliveryConfirmed,
    lastConfirmedDeliveryAt: health.lastConfirmedDeliveryAt,
    errorCode: health.errorCode,
  };
}

function readonlyCredentialRepository(userId: string) {
  return readonlyCredentialRepositoryFactoryForTests?.(userId)
    ?? createAccountReadonlyCredentialRepository(userId);
}

export function normalizeReadonlyCredentialsForLiveExecution(
  exchange: TradingExchange,
  rawCredentials: Record<string, string>,
): Record<string, string> {
  const value = (key: string) => String(rawCredentials[key] ?? '').trim();
  if (exchange === 'toss') {
    const clientId = value('clientId');
    const clientSecret = value('clientSecret');
    if (!clientId || !clientSecret) throw new Error('READONLY_CREDENTIALS_INCOMPLETE');
    const accountSeq = value('accountSeq');
    const normalized: Record<string, string> = { clientId, clientSecret };
    if (accountSeq) normalized.accountSeq = accountSeq;
    return normalized;
  }
  if (exchange === 'kiwoom') {
    const appKey = value('appKey');
    const secretKey = value('appSecret') || value('secretKey');
    if (!appKey || !secretKey) throw new Error('READONLY_CREDENTIALS_INCOMPLETE');
    return { appKey, secretKey };
  }
  if (exchange === 'upbit') {
    const accessKey = value('accessKey');
    const secretKey = value('secretKey');
    if (!accessKey || !secretKey) throw new Error('READONLY_CREDENTIALS_INCOMPLETE');
    return { accessKey, secretKey };
  }
  const apiKey = value('apiKey');
  const secretKey = value('secretKey');
  const passphrase = value('passphrase');
  if (!apiKey || !secretKey || !passphrase) throw new Error('READONLY_CREDENTIALS_INCOMPLETE');
  return { apiKey, secretKey, passphrase };
}

function exitPreviewProvider(value: unknown): AccountProvider {
  const provider = String(value ?? '').trim().toLowerCase() as AccountProvider;
  if (!EXCHANGES.has(provider as TradingExchange)) throw new Error('UNSUPPORTED_EXIT_PREVIEW_PROVIDER');
  return provider;
}

function normalizedExitSymbol(value: unknown) {
  return String(value ?? '').trim().toUpperCase().replace(/^KRW[-/]/, '').replace(/[^A-Z0-9]/g, '');
}

function exitPositionMatches(position: CanonicalPosition, market: string, symbol: string) {
  if (String(position.market ?? '').trim().toUpperCase() !== market) return false;
  return normalizedExitSymbol(position.symbol) === normalizedExitSymbol(symbol);
}

function exitPreviewQuantity(
  position: CanonicalPosition,
  percent: number,
  market: string,
  provider: AccountProvider,
) {
  const available = Number(position.availableQuantity ?? position.quantity);
  if (!Number.isFinite(available) || available <= 0) throw new Error('EXIT_POSITION_QUANTITY_UNAVAILABLE');
  const raw = available * percent / 100;
  const integerOnly = market === 'KR' || (market === 'US' && provider === 'kiwoom');
  const quantity = integerOnly
    ? Math.floor(raw)
    : Math.round(raw * 100_000_000) / 100_000_000;
  if (!Number.isFinite(quantity) || quantity <= 0) throw new Error('EXIT_PREVIEW_QUANTITY_TOO_SMALL');
  return { availableQuantity: available, exitQuantity: quantity, integerOnly };
}

function exitPreviewSide(provider: AccountProvider, position: CanonicalPosition) {
  if (provider !== 'bitget') return 'sell' as const;
  const side = String(position.side ?? '').trim().toLowerCase();
  if (side === 'long') return 'sell' as const;
  if (side === 'short') return 'buy' as const;
  throw new Error('BITGET_POSITION_SIDE_UNAVAILABLE');
}

const EXIT_DRAFT_TTL_MS = 30_000;

function exitDraftIdentity(input: {
  userId: string;
  provider: AccountProvider;
  market: string;
  symbol: string;
  percent: number;
  positionQuantity: number | null;
  availableQuantity: number;
  exitQuantity: number;
  checkedAt: string;
  issuedAt: string;
}) {
  return createHash('sha256').update([
    input.userId,
    input.provider,
    input.market,
    normalizedExitSymbol(input.symbol),
    String(input.percent),
    String(input.positionQuantity ?? 'missing'),
    String(input.availableQuantity),
    String(input.exitQuantity),
    input.checkedAt,
    input.issuedAt,
  ].join(':')).digest('hex');
}

const EXIT_PLAN_TTL_MS = 60_000;

function exitPlanIdentity(input: {
  userId: string;
  exitDraftId: string;
  provider: AccountProvider;
  market: string;
  symbol: string;
  percent: number;
  positionQuantity: number | null;
  availableQuantity: number;
  exitQuantity: number;
  side: 'buy' | 'sell';
  sourceCheckedAt: string;
  issuedAt: string;
  expiresAt: string;
}) {
  return createHash('sha256').update([
    'ai-chart-canonical-exit-plan-v2',
    input.userId,
    input.exitDraftId,
    input.provider,
    input.market,
    normalizedExitSymbol(input.symbol),
    String(input.percent),
    String(input.positionQuantity ?? 'missing'),
    String(input.availableQuantity),
    String(input.exitQuantity),
    input.side,
    input.sourceCheckedAt,
    input.issuedAt,
    input.expiresAt,
  ].join(':')).digest('hex');
}


const EXIT_APPROVAL_INTENT_TTL_MS = 20_000;

function exitApprovalIntentIdentity(input: {
  userId: string;
  planId: string;
  exitDraftId: string;
  provider: AccountProvider;
  market: string;
  symbol: string;
  percent: number;
  positionQuantity: number | null;
  availableQuantity: number;
  exitQuantity: number;
  side: 'buy' | 'sell';
  planSourceCheckedAt: string;
  approvalCheckedAt: string;
  approvedAt: string;
  expiresAt: string;
}) {
  return createHash('sha256').update([
    'ai-chart-exit-approval-intent-v1',
    input.userId,
    input.planId,
    input.exitDraftId,
    input.provider,
    input.market,
    normalizedExitSymbol(input.symbol),
    String(input.percent),
    String(input.positionQuantity ?? 'missing'),
    String(input.availableQuantity),
    String(input.exitQuantity),
    input.side,
    input.planSourceCheckedAt,
    input.approvalCheckedAt,
    input.approvedAt,
    input.expiresAt,
  ].join(':')).digest('hex');
}


const EXIT_ORDER_TIME_RISK_TTL_MS = 10_000;
const EXIT_ORDER_TIME_RISK_MAX_ACCOUNT_AGE_MS = 15_000;

function exitRiskIntentIdentity(input: {
  userId: string;
  approvalIntentId: string;
  planId: string;
  exitDraftId: string;
  provider: AccountProvider;
  market: string;
  symbol: string;
  percent: number;
  positionQuantity: number | null;
  availableQuantity: number;
  exitQuantity: number;
  side: 'buy' | 'sell';
  approvalCheckedAt: string;
  riskCheckedAt: string;
  evaluatedAt: string;
  expiresAt: string;
  blockers: string[];
}) {
  return createHash('sha256').update([
    'ai-chart-exit-order-time-risk-v1',
    input.userId,
    input.approvalIntentId,
    input.planId,
    input.exitDraftId,
    input.provider,
    input.market,
    normalizedExitSymbol(input.symbol),
    String(input.percent),
    String(input.positionQuantity ?? 'missing'),
    String(input.availableQuantity),
    String(input.exitQuantity),
    input.side,
    input.approvalCheckedAt,
    input.riskCheckedAt,
    input.evaluatedAt,
    input.expiresAt,
    [...input.blockers].sort().join(','),
  ].join(':')).digest('hex');
}

const EXIT_EXECUTION_PREFLIGHT_TTL_MS = 5_000;
const EXIT_EXECUTION_PREFLIGHT_MAX_ACCOUNT_AGE_MS = 10_000;

function exitExecutionPreflightIdentity(input: {
  userId: string;
  riskIntentId: string;
  approvalIntentId: string;
  planId: string;
  exitDraftId: string;
  provider: AccountProvider;
  market: string;
  symbol: string;
  percent: number;
  positionQuantity: number | null;
  availableQuantity: number;
  exitQuantity: number;
  side: 'buy' | 'sell';
  riskCheckedAt: string;
  preflightCheckedAt: string;
  referencePrice: number;
  evaluatedAt: string;
  expiresAt: string;
  blockers: string[];
}) {
  return createHash('sha256').update([
    'ai-chart-exit-execution-preflight-v1',
    input.userId,
    input.riskIntentId,
    input.approvalIntentId,
    input.planId,
    input.exitDraftId,
    input.provider,
    input.market,
    normalizedExitSymbol(input.symbol),
    String(input.percent),
    String(input.positionQuantity ?? 'missing'),
    String(input.availableQuantity),
    String(input.exitQuantity),
    input.side,
    input.riskCheckedAt,
    input.preflightCheckedAt,
    String(input.referencePrice),
    input.evaluatedAt,
    input.expiresAt,
    [...input.blockers].sort().join(','),
  ].join(':')).digest('hex');
}

const EXIT_EXECUTION_PACKAGE_TTL_MS = 3_000;
const EXIT_EXECUTION_PACKAGE_MAX_ACCOUNT_AGE_MS = 5_000;

function exitExecutionPackageIdentity(input: {
  userId: string;
  preflightIntentId: string;
  riskIntentId: string;
  approvalIntentId: string;
  planId: string;
  exitDraftId: string;
  provider: AccountProvider;
  market: string;
  symbol: string;
  percent: number;
  positionQuantity: number | null;
  availableQuantity: number;
  exitQuantity: number;
  side: 'buy' | 'sell';
  preflightCheckedAt: string;
  packageCheckedAt: string;
  preflightReferencePrice: number;
  packageReferencePrice: number;
  issuedAt: string;
  expiresAt: string;
  blockers: string[];
}) {
  return createHash('sha256').update([
    'ai-chart-exit-execution-package-v1',
    input.userId,
    input.preflightIntentId,
    input.riskIntentId,
    input.approvalIntentId,
    input.planId,
    input.exitDraftId,
    input.provider,
    input.market,
    normalizedExitSymbol(input.symbol),
    String(input.percent),
    String(input.positionQuantity ?? 'missing'),
    String(input.availableQuantity),
    String(input.exitQuantity),
    input.side,
    input.preflightCheckedAt,
    input.packageCheckedAt,
    String(input.preflightReferencePrice),
    String(input.packageReferencePrice),
    input.issuedAt,
    input.expiresAt,
    [...input.blockers].sort().join(','),
  ].join(':')).digest('hex');
}

const EXIT_PROVIDER_SUBMISSION_GATE_TTL_MS = 2_000;

function exitProviderSubmissionGateIdentity(input: {
  userId: string;
  executionPackageId: string;
  provider: AccountProvider;
  market: string;
  symbol: string;
  percent: number;
  exitQuantity: number;
  side: 'buy' | 'sell';
  evaluatedAt: string;
  expiresAt: string;
  blockers: string[];
}) {
  return createHash('sha256').update([
    'ai-chart-exit-provider-submission-gate-v1',
    input.userId,
    input.executionPackageId,
    input.provider,
    input.market,
    normalizedExitSymbol(input.symbol),
    String(input.percent),
    String(input.exitQuantity),
    input.side,
    input.evaluatedAt,
    input.expiresAt,
    [...input.blockers].sort().join(','),
  ].join(':')).digest('hex');
}

function exitOpenOrderConflicts(
  openOrders: Array<{ market: string | null; symbol: string | null; side: string | null }> | null,
  market: string,
  symbol: string,
) {
  if (openOrders == null) return null;
  return openOrders.filter((order) => (
    String(order.market ?? '').trim().toUpperCase() === market
    && normalizedExitSymbol(order.symbol) === normalizedExitSymbol(symbol)
  )).length;
}

function exchangeValue(value: unknown): TradingExchange {
  const exchange = String(value ?? '').toLowerCase() as TradingExchange;
  if (!EXCHANGES.has(exchange)) throw new Error('UNSUPPORTED_EXCHANGE');
  return exchange;
}

function isSplitPlan(plan: TradingPlan) {
  return Array.isArray(plan.splitRatios) && plan.splitRatios.length > 1;
}

function childPlan(plan: TradingPlan, child: SplitTradingOrder): TradingPlan {
  return {
    ...plan,
    quantity: child.requestedQuantity,
    quoteAmount: child.requestedQuoteAmount,
    estimatedKrw: child.requestedQuoteAmount ?? plan.estimatedKrw,
  };
}

async function executeSubmittedPlan(
  userId: string,
  plan: TradingPlan,
  automation: TradeAutomationService,
  execution: TradeExecutionService,
  splitExecution: TradeSplitOrderExecutionService | null,
) {
  if (!isSplitPlan(plan)) {
    const { order, duplicate } = await automation.createOrder(userId, plan);
    return {
      order: duplicate ? order : await execution.execute(userId, plan, order),
      duplicate,
      splitOrders: null,
      aggregateState: null,
      nextChild: null,
    };
  }
  if (!splitExecution) throw new Error('TRADE_SPLIT_ORDER_STORAGE_UNAVAILABLE');
  const prepared = await splitExecution.ensureChildren(plan);
  if (!prepared.executable) throw new Error('TRADE_SPLIT_CHILD_NOT_EXECUTABLE');
  const executionPlan = childPlan(plan, prepared.executable);
  const executed = await execution.execute(userId, executionPlan, prepared.executable);
  let snapshot = prepared;
  if (executed.state === 'FILLED') {
    const evidence = buildSplitLegRevalidationEvidence(executionPlan, executed);
    snapshot = await splitExecution.activateAfterFill(executed as SplitTradingOrder, evidence);
  }
  return {
    order: executed,
    duplicate: executed.submissionStartedAt !== null,
    splitOrders: snapshot.orders,
    aggregateState: snapshot.aggregateState,
    nextChild: snapshot.executable?.id === executed.id ? null : snapshot.executable,
  };
}

function errorResponse(res: Response, error: unknown) {
  const code = error instanceof Error ? error.message.split(':')[0] : 'TRADE_AUTOMATION_FAILED';
  const status = code === 'LOGIN_REQUIRED' ? 401
    : code === 'TRADE_ORDER_EXECUTION_CLAIM_BUSY' ? 409
      : code.includes('NOT_FOUND') ? 404
        : code.includes('STORAGE') || code.includes('MASTER_KEY') ? 503 : 400;
  const retryAfterSeconds = code === 'TRADE_ORDER_EXECUTION_CLAIM_BUSY'
    ? Number(error instanceof Error ? error.message.split(':')[1] : 30) || 30 : null;
  if (retryAfterSeconds) res.setHeader('Retry-After', String(retryAfterSeconds));
  return res.status(status).json({ ok: false, error: code, secretExposed: false, orderSubmitted: false,
    ...(retryAfterSeconds ? { retryAfterSeconds } : {}) });
}

type ApprovalSignalState = 'WATCHING' | 'READY_FOR_APPROVAL' | 'WEAKENED' | 'INVALIDATED' | 'EXPIRED';

function approvalSignalState(value: TradingSignalState | null | undefined): ApprovalSignalState {
  const normalized = String(value ?? '').trim().toUpperCase();
  if (normalized === 'ENTRY_READY' || normalized === 'READY_FOR_APPROVAL') return 'READY_FOR_APPROVAL';
  if (normalized === 'WEAKENED') return 'WEAKENED';
  if (normalized === 'INVALIDATED' || normalized === 'CONDITION_BROKEN') return 'INVALIDATED';
  if (normalized === 'EXPIRED') return 'EXPIRED';
  return 'WATCHING';
}

function approvalExpired(plan: TradingPlan, now = Date.now()) {
  return Boolean(plan.approvalExpiresAt
    && Number.isFinite(Date.parse(plan.approvalExpiresAt))
    && Date.parse(plan.approvalExpiresAt) <= now);
}

function approvalReadStatus(plan: TradingPlan, now = Date.now()) {
  const signalState = approvalSignalState(plan.marketSnapshot?.signalState);
  const expired = approvalExpired(plan, now);
  const liveApprovalReady = plan.accountMode !== 'live' || liveExecutionEnabled(plan.exchange);
  const approvalEnabled = plan.state === 'APPROVAL_PENDING'
    && liveApprovalReady
    && signalState === 'READY_FOR_APPROVAL'
    && !expired
    && plan.riskAssessment?.allowed !== false;

  let reasonCode: string | null = null;
  if (plan.accountMode === 'live' && !liveExecutionEnabled(plan.exchange)) reasonCode = 'LIVE_EXECUTION_DISABLED';
  else if (expired) reasonCode = 'APPROVAL_EXPIRED';
  else if (plan.state !== 'APPROVAL_PENDING') reasonCode = 'PLAN_NOT_APPROVAL_PENDING';
  else if (signalState !== 'READY_FOR_APPROVAL') reasonCode = 'SIGNAL_REVALIDATION_REQUIRED';
  else if (plan.riskAssessment?.allowed === false) reasonCode = 'RISK_CHECK_BLOCKED';

  return {
    approvalEnabled,
    signalState,
    planState: plan.state,
    reasonCode,
    expiresAt: plan.approvalExpiresAt,
    lastValidatedAt: plan.updatedAt,
  };
}

function approvalQueueOrder(order: TradingOrder | null) {
  if (!order) return null;
  return {
    state: order.state,
    filledQuantity: order.filledQuantity,
    updatedAt: order.updatedAt,
    lastErrorCode: order.lastErrorCode,
  };
}

function cockpitMarketForPlan(plan: Pick<TradingPlan, 'exchange' | 'market'>) {
  if (plan.exchange === 'upbit') return 'UPBIT';
  if (plan.exchange === 'bitget') return 'BITGET';
  return String(plan.market ?? '').trim().toUpperCase();
}

function approvalQueueItem(plan: TradingPlan, order: TradingOrder | null, now = Date.now()) {
  const approval = approvalReadStatus(plan, now);
  return {
    id: plan.id,
    exchange: plan.exchange,
    accountMode: plan.accountMode,
    strategyId: plan.strategyId,
    signalId: plan.signalId,
    symbol: plan.symbol,
    market: cockpitMarketForPlan(plan),
    side: plan.side,
    orderType: plan.orderType,
    estimatedKrw: plan.estimatedKrw,
    quantity: plan.quantity ?? null,
    limitPrice: plan.limitPrice ?? null,
    stopPrice: plan.stopPrice,
    targetPrices: plan.targetPrices,
    splitRatios: plan.splitRatios,
    leverage: plan.leverage ?? null,
    signalReasons: plan.signalReasons,
    signalWarnings: plan.riskAssessment?.warnings ?? [],
    signalScore: null,
    signalConfidence: null,
    signalRiskReward: null,
    signalState: approval.signalState,
    signalInvalidationReason: approval.signalState === 'INVALIDATED' || approval.signalState === 'EXPIRED'
      ? approval.reasonCode
      : null,
    state: plan.state,
    approvalExpiresAt: plan.approvalExpiresAt,
    updatedAt: plan.updatedAt,
    approval,
    order: approvalQueueOrder(order),
  };
}

type RehearsalCredentialStatus = Readonly<{
  provider: TradingExchange;
  configured: boolean;
  reusable: boolean;
  readOnlyVerified: boolean;
  errorCode: string | null;
}>;

async function rehearsalCredentialStatus(
  userId: string,
  provider: TradingExchange,
): Promise<RehearsalCredentialStatus> {
  try {
    const row = await readonlyCredentialRepository(userId).get(
      userId,
      provider as ReadonlyCredentialProvider,
    );
    if (!row?.configured || !row.encryptedCredentials) {
      return {
        provider,
        configured: row?.configured === true,
        reusable: false,
        readOnlyVerified: false,
        errorCode: row?.lastErrorCode ?? 'READONLY_CREDENTIAL_NOT_CONFIGURED',
      };
    }
    const raw = decryptTradingCredentials(row.encryptedCredentials);
    normalizeReadonlyCredentialsForLiveExecution(provider, raw);
    return {
      provider,
      configured: true,
      reusable: true,
      readOnlyVerified: Boolean(row.lastVerifiedAt) && !row.lastErrorCode,
      errorCode: row.lastErrorCode,
    };
  } catch (error) {
    return {
      provider,
      configured: false,
      reusable: false,
      readOnlyVerified: false,
      errorCode: error instanceof Error ? error.message.split(':')[0] : 'READONLY_CREDENTIAL_REHEARSAL_FAILED',
    };
  }
}

router.post('/rehearsal/run', async (req: AuthenticatedRequest, res) => {
  const safety = {
    executionAuthority: 'NONE' as const,
    realOrderSubmitted: false as const,
    actualOrderSubmitted: false as const,
    exchangeRequestSent: false as const,
    providerMutationRequests: 0 as const,
    productionMutationAllowed: false as const,
    liveTradingActivated: false as const,
    automaticLiveExecutionActivated: false as const,
  };
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  if (req.body?.confirmed !== true) {
    return res.status(409).json({
      ok: false,
      error: 'AUTO_REHEARSAL_CONFIRMATION_REQUIRED',
      ...safety,
    });
  }

  try {
    const { userId, repository } = context(req);
    const [connections, credentialRows] = await Promise.all([
      repository.getConnections(userId),
      Promise.all([...EXCHANGES].map((provider) => rehearsalCredentialStatus(userId, provider))),
    ]);
    const credentials = Object.fromEntries(
      credentialRows.map((row) => [row.provider, row]),
    ) as Record<TradingExchange, RehearsalCredentialStatus>;
    const providerStatus = Object.fromEntries(
      [...EXCHANGES].map((provider) => {
        const connection = connections.find((row) => row.exchange === provider) ?? null;
        const credential = credentials[provider];
        const liveConnectionVerified = Boolean(connection?.lastVerifiedAt) && !connection?.lastErrorCode;
        return [provider, {
          configured: connection?.configured === true,
          accountMode: connection?.accountMode ?? null,
          liveConnectionVerified,
          reusableReadonlyCredential: credential.reusable,
          readOnlyVerified: credential.readOnlyVerified,
          ready: !connection?.lastErrorCode && (liveConnectionVerified || credential.readOnlyVerified),
          lastErrorCode: connection?.lastErrorCode ?? credential.errorCode,
          credentialsExposed: false,
        }];
      }),
    ) as Record<TradingExchange, {
      configured: boolean;
      accountMode: string | null;
      liveConnectionVerified: boolean;
      reusableReadonlyCredential: boolean;
      readOnlyVerified: boolean;
      ready: boolean;
      lastErrorCode: string | null;
      credentialsExposed: false;
    }>;

    const paper = runFormulaAiPaperRehearsalProbe(
      new Date(), maximumSingleEntryKrw(req), maximumBitgetLeverage(req),
    );
    const journalReadReady = req.body?.journalReadReady === true;
    const telegramReady = req.body?.telegramReady === true;
    const futures = futuresLiveRuntimeStatus();
    const futuresMarginMode = futures.marginMode === 'isolated'
      ? 'isolated' as const
      : futures.marginMode === 'crossed'
        ? 'crossed' as const
        : null;
    const futuresLeverage = Number(futures.maxLeverage);

    const cases = [
      {
        market: 'KR_STOCK' as const,
        direction: 'BUY' as const,
        strategyId: 'KR_PRESSURE_BREAKOUT_V1',
        providers: ['toss', 'kiwoom'] as const,
      },
      {
        market: 'US_STOCK' as const,
        direction: 'BUY' as const,
        strategyId: 'US_STOCKS_IN_PLAY_ORB_RETEST_V1',
        providers: ['kiwoom'] as const,
      },
      {
        market: 'CRYPTO_SPOT' as const,
        direction: 'BUY' as const,
        strategyId: 'CRYPTO_SPOT_ORDER_FLOW_ML_LONG_V1',
        providers: ['upbit'] as const,
      },
      {
        market: 'CRYPTO_FUTURES' as const,
        direction: 'LONG' as const,
        strategyId: 'CRYPTO_FUTURES_FLOW_TREND_WAVE_V1',
        providers: ['bitget'] as const,
      },
      {
        market: 'CRYPTO_FUTURES' as const,
        direction: 'SHORT' as const,
        strategyId: 'CRYPTO_FUTURES_FLOW_TREND_WAVE_V1',
        providers: ['bitget'] as const,
      },
    ];

    const markets = cases.map((item) => {
      const providerReady = item.providers.some((provider) => providerStatus[provider].ready);
      const credentialReuseReady = item.providers.some((provider) => providerStatus[provider].reusableReadonlyCredential);
      const evaluation = evaluateFormulaAiAutoRehearsal({
        strategyId: item.strategyId,
        market: item.market,
        direction: item.direction,
        deterministicRuleReady: true,
        aiDecision: 'PASS',
        providersReady: providerReady,
        credentialReuseReady,
        paperAutoReady: paper.paperAutoReady,
        paperFillReady: paper.paperFillReady,
        journalReady: paper.journalReady && journalReadReady,
        telegramReady,
        ...(item.market === 'CRYPTO_FUTURES'
          ? {
              futuresMarginMode,
              futuresLeverage,
              futuresMaximumLeverage: maximumBitgetLeverage(req),
            }
          : {}),
      });
      return {
        market: item.market,
        direction: item.direction,
        providers: item.providers,
        aiDecision: 'PASS' as const,
        ...evaluation,
      };
    });

    const vetoControl = evaluateFormulaAiAutoRehearsal({
      strategyId: 'KR_PRESSURE_BREAKOUT_V1',
      market: 'KR_STOCK',
      direction: 'BUY',
      deterministicRuleReady: true,
      aiDecision: 'VETO',
      providersReady: true,
      credentialReuseReady: true,
      paperAutoReady: true,
      paperFillReady: true,
      journalReady: true,
      telegramReady: true,
    });
    const allProvidersReady = ([...EXCHANGES] as TradingExchange[])
      .every((provider) => providerStatus[provider].ready);
    const allCredentialReuseReady = ([...EXCHANGES] as TradingExchange[])
      .every((provider) => credentials[provider].reusable);
    const wouldActivateLiveAuto = markets.every((item) => item.wouldActivateLiveAuto)
      && allProvidersReady
      && allCredentialReuseReady;

    return res.status(200).json({
      ok: true,
      schemaVersion: 'formula-ai-auto-rehearsal-runtime-v1',
      mode: 'DRIFT_REHEARSAL',
      rehearsalPolicyVersion: FORMULA_AI_REHEARSAL_POLICY_VERSION,
      exceptionPolicy: FORMULA_AI_LIVE_EXCEPTION_POLICY_VERSION,
      signal: {
        source: 'SYNTHETIC_REHEARSAL_SIGNAL',
        deterministicRuleReady: true,
        productionSignalCreated: false,
      },
      ai: {
        positiveDecision: 'PASS',
        vetoDecision: 'VETO',
        vetoBlocked: vetoControl.status === 'BLOCKED_REHEARSAL',
        vetoBlockers: vetoControl.blockers,
        liveAiProviderInvokedByThisEndpoint: false,
      },
      providers: providerStatus,
      credentialReuse: Object.fromEntries(
        credentialRows.map((row) => [row.provider, {
          configured: row.configured,
          reusable: row.reusable,
          readOnlyVerified: row.readOnlyVerified,
          errorCode: row.errorCode,
          credentialsExposed: false,
        }]),
      ),
      paper,
      journal: {
        paperJournalProjectionReady: paper.journalReady,
        journalEndpointReadReady: journalReadReady,
        ready: paper.journalReady && journalReadReady,
        persistentMutationPerformedByThisEndpoint: false,
      },
      telegram: {
        ready: telegramReady,
        testMessageRequestedByThisEndpoint: false,
      },
      futures: {
        marginMode: futures.marginMode || null,
        maxLeverage: futures.maxLeverage,
        isolatedReady: futures.marginMode === 'isolated',
        maximumLeverageForRequester: maximumBitgetLeverage(req),
        leverageReady: Number.isInteger(futuresLeverage)
          && futuresLeverage >= PRODUCTION_MIN_BITGET_LEVERAGE
          && futuresLeverage <= maximumBitgetLeverage(req),
      },
      markets,
      allProvidersReady,
      allCredentialReuseReady,
      wouldActivateLiveAuto,
      ...safety,
    });
  } catch (error) {
    return res.status(503).json({
      ok: false,
      error: error instanceof Error ? error.message.split(':')[0] : 'AUTO_REHEARSAL_FAILED',
      wouldActivateLiveAuto: false,
      ...safety,
    });
  }
});

router.get('/paper-runtime-readiness', async (req: AuthenticatedRequest, res) => {
  // Member-owned Paper readiness only. Never enumerate other members or
  // inspect private brokerage accounts from this endpoint.
  if (!req.member?.id || !hasCapability(req.member, 'canAccessAutoTrading')
    || !hasCapability(req.member, 'canAccessJournalSync')) {
    return res.status(403).json({
      ok: false,
      error: 'CAPABILITY_REQUIRED',
      readOnlyProbe: true,
      orderSubmitted: false,
      privateProviderRequests: 0,
    });
  }
  try {
    const { userId, repository } = context(req);
    const walletRead = paperRuntimeWalletReaderForTests
      ? paperRuntimeWalletReaderForTests(userId)
      : req.accessToken
        ? createSupabasePaperJournalRepository(req.accessToken, userId)
          .getRecord(userId, 'account', AUTOMATIC_PAPER_ACCOUNT_ID)
        : Promise.reject(new Error('LOGIN_REQUIRED'));
    const administratorFourMarket = Boolean(req.member && hasCapability(req.member, 'canManageMembers'));
    const marketRecordsRead = paperRuntimeRecordsReaderForTests
      ? paperRuntimeRecordsReaderForTests(userId)
      : paperRuntimeWalletReaderForTests
        ? Promise.resolve([] as StoredPaperJournalRecord[])
        : req.accessToken
          ? createSupabasePaperJournalRepository(req.accessToken, userId).listSnapshot(userId)
          : Promise.reject(new Error('LOGIN_REQUIRED'));
    const [policy, globalStopped, wallet, marketWalletRecords] = await Promise.all([
      repository.getPolicy(userId),
      repository.getGlobalEmergencyStop(),
      walletRead,
      marketRecordsRead,
    ]);
    // The authenticated member role determines the required V2 namespace.
    // Never infer the role from whether wallet rows happen to exist: doing so
    // made a missing four-market wallet silently skip the database guard and
    // report that guard as ready.
    const fourMarketWalletRole = administratorFourMarket
      ? 'admin' as const : 'member' as const;
    const marketGuardRead = (async () => {
        try {
          if (paperRuntimeAdminGuardReaderForTests) {
            return await paperRuntimeAdminGuardReaderForTests(userId) === true;
          }
          if (!req.accessToken) return false;
          const { data, error } = await getUserSupabase(req.accessToken)
            .rpc('four_market_paper_wallet_rls_guard_ready');
          return !error && data === true;
        } catch {
          return false;
        }
      })();
    const fourMarketDatabaseGuardReady = await marketGuardRead;
    const readiness = memberAutomaticPaperReadiness({
      policy,
      wallet,
      administratorFourMarket,
      adminMarketWalletRecords: administratorFourMarket ? marketWalletRecords : [],
      adminDatabaseGuardReady: administratorFourMarket
        ? fourMarketDatabaseGuardReady : undefined,
      fourMarketWalletRole,
      fourMarketWalletRecords: marketWalletRecords,
      fourMarketDatabaseGuardReady,
      workerHealth: readMemberAutoTradingBackgroundRuntimeHealth(),
      workerMode: memberAutoTradingWorkerMode(),
      globalStopped: globalStopped || process.env.TRADING_EMERGENCY_STOP === 'true',
      nowMs: Date.now(),
    });
    return res.json({
      ok: true,
      readOnlyProbe: true,
      memberScope: 'SELF',
      ...readiness,
      financialMutationCount: 0,
      privateProviderRequests: 0,
      orderSubmitted: false,
      exchangeRequestSent: false,
    });
  } catch {
    return res.status(503).json({
      ok: false,
      error: 'BACKGROUND_PAPER_READINESS_UNAVAILABLE',
      readOnlyProbe: true,
      readyForPaperEvaluation: false,
      financialMutationCount: 0,
      privateProviderRequests: 0,
      orderSubmitted: false,
      exchangeRequestSent: false,
    });
  }
});

router.get('/live-preactivation-readiness', async (req: AuthenticatedRequest, res) => {
  if (!requireLiveOrderCapability(req, res)) return;
  try {
    const { userId, repository } = context(req);
    // The standalone public AUTO collector is not the historical Paper
    // Forward producer. A read-only readiness audit must inspect exactly the
    // same source the protected LIVE worker would consume on activation.
    const independentAutoLiveSource = new SupabaseMemberAutoTradingBackgroundSource(
      undefined,
      '/opt/stock-app-data/auto-live-signal-v1/runtime-state/handoff/member-auto-trading-latest.json',
    );
    const audit = await auditAutomaticLivePreactivation({ userId, repository, profile: req.member!,
      source: independentAutoLiveSource, targetSha: String(process.env.DEPLOY_SHA ?? '') });
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({ ok: true, ...audit });
  } catch (error) { return errorResponse(res, error); }
});

/**
 * 설정 팝업 전용 경량 조회 — 저장된 정책과 요청자 레버리지 상한만 돌려준다.
 * /status 는 주문·계획·연결까지 읽어 느릴 때가 있어, 팝업이 '설정을 불러오는 중'에서
 * 멈추면 사용자가 바꾼 값이 저장되지 않는다. 이 경로는 읽기 1회로 끝난다.
 */
router.get('/policy-limits', async (req: AuthenticatedRequest, res) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  try {
    const { userId, repository } = context(req);
    const policy = await repository.getPolicy(userId);
    return res.json({
      ok: true,
      policy,
      maximumBitgetLeverage: maximumBitgetLeverage(req),
      emergencyStopped: policy.emergencyStopped === true,
      actualOrderSubmittedByStatusRequest: false,
      privateTradingRequestSent: false,
    });
  } catch (error) { return errorResponse(res, error); }
});

/**
 * 상태 조회는 정책·연결·주문·계획과 준비도 계산을 한 번에 만든다(응답 20KB). 화면 여러 곳이
 * 동시에 부르면 같은 계산이 중복되어 25초를 넘겼다(실측 12/13, /lab 점검판 '자동 확인 불가').
 * 같은 회원의 동시 요청은 한 번의 계산 결과를 공유하고 5초 동안 재사용한다.
 * 읽기 전용·주문 없음 계약(actualOrderSubmittedByStatusRequest=false)은 그대로다.
 */
const TRADE_AUTOMATION_STATUS_CACHE_TTL_MS = 15_000;
/**
 * 상태 계산이 이 시간을 넘기면 화면에 '읽지 못했습니다'를 즉시 돌려준다. 계산이 늦는다고
 * 브라우저가 수십 초를 기다리면 대표가 '작동' 버튼에서 아무 반응을 못 본다(실측 12/13 45초).
 * 늦게 끝난 계산 결과는 버린다(이미 답을 보냈다).
 */
const TRADE_AUTOMATION_STATUS_DEADLINE_MS = 20_000;
/**
 * 계산이 오래 걸려도 화면을 세우지 않도록, 만료된 스냅샷은 이 시간까지 즉시 재사용한다.
 * 새 계산은 백그라운드에서 돌고, 자동매매 설정·연결을 바꾸는 쓰기 요청이 오면 캐시를 버린다.
 */
const TRADE_AUTOMATION_STATUS_STALE_SERVE_MS = 180_000;
const TRADE_AUTOMATION_STATUS_TIMEOUT_PAYLOAD: Record<string, unknown> = {
  ok: false,
  status: 'UNAVAILABLE',
  error: 'STATUS_DEADLINE_EXCEEDED',
  readOnlyStatusRequest: true,
  readinessKnown: false,
  credentialsReturned: false,
  privateTradingRequestSent: false,
  actualOrderSubmittedByStatusRequest: false,
};
type StatusCacheEntry = {
  at: number;
  body: Record<string, unknown> | null;
  inFlight: Promise<Record<string, unknown> | null> | null;
};
const tradeAutomationStatusCache = new Map<string, StatusCacheEntry>();

async function buildTradeAutomationStatus(req: AuthenticatedRequest, res: any) {
  try {
    const { userId, repository } = context(req);
    // 작동 상태(control·audit)는 정책이 필요 없으므로 나머지 읽기와 동시에 출발시킨다.
    // 순서대로 기다리면 Supabase 읽기 왕복이 두 번 붙어 9초 마감을 넘겼다(실측 12/21).
    const autoRunPreloaded = Promise.all([
      readAutoRunControl(repository, userId),
      readAutoRunAudit(repository, userId, 5),
    ]) as Promise<[{ control: any; storageReady: boolean }, any]>;
    autoRunPreloaded.catch(() => undefined);
    const [policy, connections, orders, plans, persistentGlobalStop] = await Promise.all([
      repository.getPolicy(userId), repository.getConnections(userId), repository.listOrders(userId),
      repository.listPlans(userId), repository.getGlobalEmergencyStop(),
    ]);
    const plansById = new Map(plans.map((plan) => [plan.id, plan] as const));
    const lastOrderByMarket: Record<TradingAssetClass, TradingOrder | null> = {
      domestic_stock: null,
      us_stock: null,
      crypto_spot: null,
      crypto_futures: null,
    };
    const marketActivityByMarket = emptyMarketActivity();
    const todayKst = kstDayKey(Date.now());
    for (const order of orders) {
      const plan = plansById.get(order.planId);
      if (!plan) continue;
      const assetClass = tradingAssetClassForPlan(plan);
      if (lastOrderByMarket[assetClass] == null) lastOrderByMarket[assetClass] = order;
      const activity = marketActivityByMarket[assetClass];
      if (PENDING_ORDER_STATES.has(order.state)) activity.pendingOrders += 1;
      if (order.state === 'RECOVERY_REQUIRED') activity.recoveryRequiredOrders += 1;
      if (todayKst && kstDayKey(order.createdAt) === todayKst) activity.todayOrders += 1;
      if (todayKst && order.state === 'FILLED' && kstDayKey(order.updatedAt) === todayKst) activity.todayFilledOrders += 1;
      if (!activity.lastActivityAt || order.updatedAt > activity.lastActivityAt) activity.lastActivityAt = order.updatedAt;
    }
    const environmentGlobalStop = process.env.TRADING_EMERGENCY_STOP === 'true';
    const mayInspectLiveRuntime = Boolean(req.member && hasCapability(req.member, 'canPlaceOrders'));
    const vaultStatus = credentialConfigurationStatus();
    const liveExecutionReadiness = Object.fromEntries(
      [...EXCHANGES].map((exchange) => {
        const connection = connections.find((row) => row.exchange === exchange) ?? null;
        const manual = liveExecutionReadinessForConnection(exchange, connection, vaultStatus.encryptionConfigured);
        const blockers = [...manual.blockers];
        if (!automaticLiveExecutionEnabled(exchange)) blockers.push('AUTOMATIC_LIVE_SERVER_GATE_OFF');
        return [exchange, {
          connectionConfigured: manual.connectionConfigured,
          providerVerified: manual.providerVerified,
          manualServerGateEnabled: manual.manualServerGateEnabled,
          automaticServerGateEnabled: automaticLiveExecutionEnabled(exchange),
          readyForManualOrderEvaluation: manual.readyForManualOrderEvaluation,
          readyForManualExitEvaluation: manual.readyForManualExitEvaluation,
          readyForAutomaticOrderEvaluation: blockers.length === 0,
          blockers,
          orderTimeRiskRecheckRequired: true,
          orderSubmissionPerformedByStatusRequest: false,
        }];
      }),
    );
    const domesticBroker = policy.stockBrokerByMarket?.domestic_stock === 'toss' ? 'toss' : 'kiwoom';
    const marketProvider: Record<TradingAssetClass, TradingExchange> = {
      domestic_stock: domesticBroker,
      us_stock: 'kiwoom',
      crypto_spot: 'upbit',
      crypto_futures: 'bitget',
    };
    const liveAutomaticReadinessByMarket = Object.fromEntries(
      (Object.keys(marketProvider) as TradingAssetClass[]).map((assetClass) => {
        const exchange = marketProvider[assetClass];
        const provider = liveExecutionReadiness[exchange] as {
          connectionConfigured: boolean;
          providerVerified: boolean;
          manualServerGateEnabled: boolean;
          automaticServerGateEnabled: boolean;
          blockers: string[];
        };
        const blockers = [...provider.blockers];
        if (!req.member || !hasCapability(req.member, 'canPlaceOrders')) blockers.push('MEMBER_ORDER_CAPABILITY_REQUIRED');
        if (assetClass === 'crypto_futures'
          && (!req.member || !hasCapability(req.member, 'canAccessFutures'))) {
          blockers.push('FUTURES_CAPABILITY_REQUIRED');
        }
        if (policy.mode !== 'automatic' || !policy.automaticEnabled) blockers.push('AUTOMATIC_POLICY_OFF');
        if (policy.emergencyStopped || policy.newEntriesStopped) blockers.push('MEMBER_POLICY_STOPPED');
        if (persistentGlobalStop || environmentGlobalStop) blockers.push('GLOBAL_EMERGENCY_STOP_ACTIVE');
        if (!policy.marketEnabled[assetClass]) blockers.push('MARKET_AUTOMATIC_DISABLED');
        if (!policy.exchangeEnabled[exchange]) blockers.push('EXCHANGE_AUTOMATIC_DISABLED');
        const uniqueBlockers = [...new Set(blockers)];
        return [assetClass, {
          exchange,
          connectionConfigured: provider.connectionConfigured,
          providerVerified: provider.providerVerified,
          manualServerGateEnabled: provider.manualServerGateEnabled,
          automaticServerGateEnabled: provider.automaticServerGateEnabled,
          automaticPolicyEnabled: policy.mode === 'automatic' && policy.automaticEnabled,
          marketAutomaticEnabled: policy.marketEnabled[assetClass],
          exchangeAutomaticEnabled: policy.exchangeEnabled[exchange],
          memberOrderCapability: Boolean(req.member && hasCapability(req.member, 'canPlaceOrders')),
          memberStopped: policy.emergencyStopped || policy.newEntriesStopped,
          globalStopped: persistentGlobalStop || environmentGlobalStop,
          readyForAutomaticOrderEvaluation: uniqueBlockers.length === 0,
          blockers: uniqueBlockers,
          orderTimeRiskRecheckRequired: true,
          orderSubmissionPerformedByStatusRequest: false,
        }];
      }),
    );
    return res.json({
      ok: true,
      policy,
      initialMaxOrderKrw: maximumSingleEntryKrw(req),
      discoveryMaxOrderKrw: discoveryMaximumSingleEntryKrw(req),
      administratorOrderBaseline: maximumSingleEntryKrw(req) === PRODUCTION_ADMIN_MAX_SINGLE_ENTRY_KRW,
      maximumBitgetLeverage: maximumBitgetLeverage(req),
      // 회원·관리자 상한이 모두 10배가 되어 숫자 비교로는 구분할 수 없다. 권한으로 판정한다.
      administratorLeveragePolicy: Boolean(req.member && hasCapability(req.member, 'canManageMembers')),
      connections: safeConnections(connections),
      emergencyStopped: policy.emergencyStopped || persistentGlobalStop || environmentGlobalStop,
      emergencyStopSources: {
        member: policy.emergencyStopped,
        persistentGlobal: persistentGlobalStop,
        environmentGlobal: environmentGlobalStop,
      },
      liveExecutionServerEnabled: {
        bitget: liveExecutionEnabled('bitget'),
        upbit: liveExecutionEnabled('upbit'),
        kiwoom: liveExecutionEnabled('kiwoom'),
        toss: liveExecutionEnabled('toss'),
      },
      liveAutomaticExecutionServerEnabled: {
        bitget: automaticLiveExecutionEnabled('bitget'),
        upbit: automaticLiveExecutionEnabled('upbit'),
        kiwoom: automaticLiveExecutionEnabled('kiwoom'),
        toss: automaticLiveExecutionEnabled('toss'),
      },
      spotLiveLimited: spotLiveRuntimeStatus(),
      futuresLiveLimited: futuresLiveRuntimeStatus(),
      credentialVault: vaultStatus,
      liveExecutionReadiness,
      liveAutomaticReadinessByMarket,
      autoTradingBackground: mayInspectLiveRuntime ? sanitizedAutomaticRuntimeHealth() : null,
      userTelegramDelivery: mayInspectLiveRuntime ? sanitizedTelegramDeliveryRuntimeHealth() : null,
      lastOrder: orders[0] ?? null,
      lastOrderByMarket,
      marketActivityByMarket,
      automaticPaperWalletBootstrap: automaticPaperWalletBootstrapReadiness(orders, plans),
      autoRun: await autoRunStatus(repository, userId, policy, persistentGlobalStop || environmentGlobalStop, autoRunPreloaded),
      actualOrderSubmittedByStatusRequest: false,
    });
  } catch (error) {
    const code = error instanceof Error ? error.message.split(':')[0] : 'TRADE_AUTOMATION_FAILED';
    if (code.includes('STORAGE') || code.includes('MASTER_KEY')) {
      return res.status(200).json({
        ok: false,
        status: 'UNAVAILABLE',
        error: code,
        readOnlyStatusRequest: true,
        readinessKnown: false,
        credentialsReturned: false,
        privateTradingRequestSent: false,
        actualOrderSubmittedByStatusRequest: false,
      });
    }
    return errorResponse(res, error);
  }
}

/**
 * 한 회원의 /status 계산을 단일 비행으로 수행하고 성공 응답만 캐시한다.
 * 반환값은 항상 resolve 되는 Promise 이며, 실패·마감 초과는 null 로 끝난다.
 */
function computeTradeAutomationStatus(
  req: AuthenticatedRequest,
  userId: string,
): Promise<Record<string, unknown> | null> {
  const previous = tradeAutomationStatusCache.get(userId);
  if (previous?.inFlight) return previous.inFlight;
  let settle: (body: Record<string, unknown> | null) => void = () => {};
  const inFlight = new Promise<Record<string, unknown> | null>((resolve) => { settle = resolve; });
  tradeAutomationStatusCache.set(userId, {
    at: previous?.at ?? 0,
    body: previous?.body ?? null,
    inFlight,
  });

  let answered = false;
  let deadline: ReturnType<typeof setTimeout> | null = null;
  const finish = (payload: Record<string, unknown> | null) => {
    if (answered) return;
    answered = true;
    if (deadline) clearTimeout(deadline);
    const okBody = payload && payload.ok === true ? payload : null;
    if (okBody) {
      tradeAutomationStatusCache.set(userId, { at: Date.now(), body: okBody, inFlight: null });
    } else {
      const fallback = previous?.body ?? null;
      tradeAutomationStatusCache.set(userId, { at: previous?.at ?? 0, body: fallback, inFlight: null });
    }
    settle(okBody);
  };
  deadline = setTimeout(() => finish(null), TRADE_AUTOMATION_STATUS_DEADLINE_MS);
  deadline.unref?.();

  // 실제 핸들러는 res.json / res.status / res.setHeader 만 사용한다. 계산만 백그라운드로
  // 돌리기 위한 스텁 응답이며, 클라이언트로는 아래에서 한 번만 응답한다.
  const stub: any = {
    setHeader: () => stub,
    status: () => stub,
    json: (payload: Record<string, unknown>) => {
      finish(payload);
      return stub;
    },
  };
  buildTradeAutomationStatus(req, stub).catch(() => finish(null));
  return inFlight;
}

function serveTradeAutomationStatus(req: AuthenticatedRequest, res: any) {
  const userId = String(req.member?.id ?? '');
  // 테스트(저장소 주입)에서는 요청마다 상태가 바뀌므로 캐시를 쓰지 않는다.
  if (!userId || repositoryFactoryForTests) return buildTradeAutomationStatus(req, res);
  const hit = tradeAutomationStatusCache.get(userId);
  const age = hit?.at ? Date.now() - hit.at : Number.POSITIVE_INFINITY;
  if (hit?.body && age < TRADE_AUTOMATION_STATUS_CACHE_TTL_MS) {
    return res.json(hit.body);
  }
  if (hit?.body && age < TRADE_AUTOMATION_STATUS_STALE_SERVE_MS) {
    // 계산이 2~9초 걸린다. 만료된 스냅샷(30초 이내)이 있으면 즉시 답하고 뒤에서 새로 계산한다.
    // 화면이 기다리다 실패 payload 를 받아 '확인 불가'로 굳는 문제를 없앤다.
    void computeTradeAutomationStatus(req, userId);
    return res.json({ ...hit.body, servedFromCache: true, statusAgeMs: age });
  }
  // 계산이 실패·마감 초과해도 직전 정상 상태가 있으면 그걸 돌려준다(작동 버튼이
  // '상태 확인 불가'로 막히지 않게). 응답에 오래된 스냅샷임을 표시한다.
  const respond = (body: Record<string, unknown> | null) => {
    if (body) return res.json(body);
    const latest = tradeAutomationStatusCache.get(userId);
    if (latest?.body) {
      return res.json({
        ...latest.body,
        servedFromCache: true,
        statusAgeMs: latest.at ? Date.now() - latest.at : null,
        staleAfterTimeout: true,
      });
    }
    return res.json(TRADE_AUTOMATION_STATUS_TIMEOUT_PAYLOAD);
  };
  const pending = hit?.inFlight ?? null;
  if (pending && !hit?.body) {
    // 첫 계산: 동시에 들어온 요청은 같은 계산을 기다린다. 실패/초과하면 같은 실패 payload 로 답한다.
    return pending
      .then(respond)
      .catch(() => respond(null));
  }
  return computeTradeAutomationStatus(req, userId)
    .then(respond)
    .catch(() => respond(null));
}

router.get('/status', (req: AuthenticatedRequest, res) => serveTradeAutomationStatus(req, res));

router.get('/safety-gate', async (req: AuthenticatedRequest, res) => {
  // 자동매매 안전 게이트 5대 항목 — 읽기 전용 파생 뷰.
  // 주문/승인/게이트 해제를 수행하지 않으며, 이 요청으로 어떤 쓰기도 발생하지 않는다.
  try {
    const { userId, repository } = context(req);
    const [policy, connections, persistentGlobalStop] = await Promise.all([
      repository.getPolicy(userId),
      repository.getConnections(userId),
      repository.getGlobalEmergencyStop(),
    ]);
    const vaultStatus = credentialConfigurationStatus();
    const exchangeReadiness = Object.fromEntries(
      [...EXCHANGES].map((exchange) => {
        const connection = connections.find((row) => row.exchange === exchange) ?? null;
        const manual = liveExecutionReadinessForConnection(exchange, connection, vaultStatus.encryptionConfigured);
        return [exchange, {
          connectionConfigured: manual.connectionConfigured,
          providerVerified: manual.providerVerified,
          manualServerGateEnabled: manual.manualServerGateEnabled,
        }];
      }),
    );
    const domesticBroker = policy.stockBrokerByMarket?.domestic_stock === 'toss' ? 'toss' : 'kiwoom';
    const view = buildSafetyGate({
      policy,
      memberStopped: policy.emergencyStopped || policy.newEntriesStopped,
      globalStopEnabled: persistentGlobalStop,
      environmentStopEnabled: process.env.TRADING_EMERGENCY_STOP === 'true',
      vaultEncryptionConfigured: vaultStatus.encryptionConfigured,
      capabilities: {
        canPlaceOrders: Boolean(req.member && hasCapability(req.member, 'canPlaceOrders')),
        canAccessFutures: Boolean(req.member && hasCapability(req.member, 'canAccessFutures')),
      },
      exchangeReadiness,
      serverLiveEnabled: {
        bitget: liveExecutionEnabled('bitget'), upbit: liveExecutionEnabled('upbit'),
        kiwoom: liveExecutionEnabled('kiwoom'), toss: liveExecutionEnabled('toss'),
      },
      serverAutomaticEnabled: {
        bitget: automaticLiveExecutionEnabled('bitget'), upbit: automaticLiveExecutionEnabled('upbit'),
        kiwoom: automaticLiveExecutionEnabled('kiwoom'), toss: automaticLiveExecutionEnabled('toss'),
      },
      marketToExchange: {
        domestic_stock: domesticBroker,
        us_stock: 'kiwoom',
        crypto_spot: 'upbit',
        crypto_futures: 'bitget',
      },
    });
    return res.json({ ok: true, readOnlyStatusRequest: true, ...view });
  } catch (error) {
    const code = error instanceof Error ? error.message.split(':')[0] : 'SAFETY_GATE_FAILED';
    if (code.includes('STORAGE') || code.includes('MASTER_KEY')) {
      return res.status(200).json({ ok: false, status: 'UNAVAILABLE', error: code, readinessKnown: false, credentialsReturned: false });
    }
    return errorResponse(res, error);
  }
});

router.get('/live-position-isolation/:provider', async (req: AuthenticatedRequest, res) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  try {
    if (!req.member || !hasCapability(req.member, 'canPlaceOrders')
      || !hasCapability(req.member, 'canAccessAutoTrading')) {
      return res.status(403).json({ ok: false, error: 'MEMBER_ORDER_CAPABILITY_REQUIRED' });
    }
    const provider = String(req.params.provider) as AccountProvider;
    if (!EXCHANGES.has(provider) || provider === 'bitget' && !hasCapability(req.member, 'canAccessFutures')) {
      return res.status(403).json({ ok: false, error: 'ACCOUNT_PROVIDER_CAPABILITY_REQUIRED' });
    }
    const { userId, repository } = context(req);
    const [snapshot, plans, orders] = await Promise.all([
      readAutomaticLiveExecutionAccount(repository, userId, provider),
      repository.listPlans(userId), repository.listOrders(userId),
    ]);
    return res.json({ ok: true, ...automaticLiveIsolationReceipt(snapshot,
      canonicalAutomaticLivePositions(plans, orders), maximumBitgetLeverage(req)) });
  } catch (error) { return errorResponse(res, error); }
});

router.get('/holdings', async (req: AuthenticatedRequest, res) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  try {
    const accountMode = String(req.query.accountMode ?? 'live');
    const origin = String(req.query.origin ?? 'automatic');
    const provider = String(req.query.provider ?? '') as AccountProvider;
    if (!['live', 'paper'].includes(accountMode) || !['automatic', 'manual'].includes(origin)) {
      return res.status(400).json({ ok: false, error: 'HOLDINGS_SCOPE_INVALID' });
    }
    if (!req.member || !hasCapability(req.member, accountMode === 'live' ? 'canPlaceOrders' : 'canAccessPaperTrading')) {
      return res.status(403).json({ ok: false, error: 'HOLDINGS_CAPABILITY_REQUIRED' });
    }
    if (accountMode === 'live' && (!EXCHANGES.has(provider)
      || !hasCapability(req.member, 'canAccessAutoTrading')
      || provider === 'bitget' && !hasCapability(req.member, 'canAccessFutures'))) {
      return res.status(403).json({ ok: false, error: 'ACCOUNT_PROVIDER_CAPABILITY_REQUIRED' });
    }
    const { userId, repository } = context(req);
    const [plans, orders, snapshot, paperWalletRecords] = await Promise.all([
      repository.listPlans(userId), repository.listOrders(userId),
      accountMode === 'live' ? readAutomaticLiveExecutionAccount(repository, userId, provider) : Promise.resolve(null),
      accountMode === 'paper' && origin === 'automatic'
        ? paperRuntimeRecordsReaderForTests ? paperRuntimeRecordsReaderForTests(userId)
          : req.accessToken ? createSupabasePaperJournalRepository(req.accessToken, userId).listSnapshot(userId)
            : Promise.reject(new Error('LOGIN_REQUIRED'))
        : Promise.resolve(null),
    ]);
    const result = snapshot ? liveTradingHoldings(snapshot, plans, orders)
      : paperTradingHoldings(plans, orders, origin as 'automatic' | 'manual', paperWalletRecords ? {
        records: paperWalletRecords, role: hasCapability(req.member, 'canManageMembers') ? 'admin' : 'member', nowMs: Date.now(),
      } : undefined);
    return res.json({ ok: true, ...result, items: result.items.filter(row =>
      row.market !== 'BITGET' || hasCapability(req.member!, 'canAccessFutures')) });
  } catch (error) { return errorResponse(res, error); }
});

router.get('/execution-ledger', async (req: AuthenticatedRequest, res) => {
  try {
    const { userId, ledger } = context(req);
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    const snapshot = await ledger.list(userId);
    return res.json({
      ok: true,
      ...snapshot,
      orderSubmitted: false,
      orderCanceled: false,
      orderAmended: false,
      privateTradingRequestSent: false,
    });
  } catch (error) { return errorResponse(res, error); }
});

router.get('/approval-queue', async (req: AuthenticatedRequest, res) => {
  try {
    const { userId, repository } = context(req);
    const requestedSymbol = req.query.symbol == null || String(req.query.symbol).trim() === ''
      ? null
      : normalizedExitSymbol(req.query.symbol);
    const requestedExchange = req.query.exchange == null || String(req.query.exchange).trim() === ''
      ? null
      : exchangeValue(req.query.exchange);
    if (req.query.symbol != null && !requestedSymbol) throw new Error('APPROVAL_QUEUE_SYMBOL_INVALID');

    const plans = await repository.listPlans(userId);
    const relevant = plans.filter((plan) => {
      if (plan.state !== 'APPROVAL_PENDING' && plan.state !== 'EXPIRED') return false;
      if (requestedExchange && plan.exchange !== requestedExchange) return false;
      if (requestedSymbol && normalizedExitSymbol(plan.symbol) !== requestedSymbol) return false;
      return true;
    });
    const items = await Promise.all(relevant.map(async (plan) => approvalQueueItem(
      plan,
      await repository.findOrderByPlan(userId, plan.id),
    )));
    return res.json({
      ok: true,
      items,
      count: items.length,
      scoped: requestedSymbol != null || requestedExchange != null,
      updatedAt: new Date().toISOString(),
      orderSubmitted: false,
      orderCanceled: false,
      privateTradingRequestSent: false,
    });
  } catch (error) { return errorResponse(res, error); }
});

router.get('/plans/:id/approval-status', async (req: AuthenticatedRequest, res) => {
  try {
    const { userId, repository } = context(req);
    const plan = await repository.getPlan(userId, String(req.params.id));
    if (!plan) throw new Error('TRADE_PLAN_NOT_FOUND');
    return res.json({
      ok: true,
      plan: {
        state: plan.state,
        signalState: approvalSignalState(plan.marketSnapshot?.signalState),
        signalInvalidationReason: null,
        approvalExpiresAt: plan.approvalExpiresAt,
        updatedAt: plan.updatedAt,
      },
      approval: approvalReadStatus(plan),
      orderSubmitted: false,
      orderCanceled: false,
      privateTradingRequestSent: false,
    });
  } catch (error) { return errorResponse(res, error); }
});

router.put('/policy', async (req: AuthenticatedRequest, res) => {
  try {
    const { userId, repository } = context(req);
    const current = await repository.getPolicy(userId);
    const requestedLeverage = req.body?.bitgetLeverage == null
      ? null
      : Number(req.body.bitgetLeverage);
    const roleMaximumLeverage = maximumBitgetLeverage(req);
    const leverageUpperBound = Math.min(roleMaximumLeverage, PRODUCTION_EXCHANGE_MAX_BITGET_LEVERAGE);
    // 거래소 상한을 넘는 값은 계약 자체가 없으므로 거부하고, 역할/거래소 상한을
    // 넘지 않는 값은 자동으로 상한까지 캐핑해 저장한다(요청값 > 적용값이면 고지).
    if (Number.isInteger(requestedLeverage)
      && (requestedLeverage! < PRODUCTION_MIN_BITGET_LEVERAGE
        || requestedLeverage! > PRODUCTION_EXCHANGE_MAX_BITGET_LEVERAGE)) {
      return res.status(400).json({
        ok: false,
        error: 'BITGET_LEVERAGE_POLICY_INVALID',
        exchangeMaximumLeverage: PRODUCTION_EXCHANGE_MAX_BITGET_LEVERAGE,
        orderSubmitted: false,
        providerMutationRequests: 0,
      });
    }
    const leverageCapped = Number.isInteger(requestedLeverage) && requestedLeverage! > leverageUpperBound;
    // 자동 캐핑: 역할/거래소 상한을 넘는 레버리지는 상한값으로 잘라 저장한다.
    const policyBody = leverageCapped
      ? { ...req.body, bitgetLeverage: leverageUpperBound }
      : req.body;
    let candidate = normalizeTradingPolicy(policyBody, maximumSingleEntryKrw(req));
    if (req.member && !hasCapability(req.member, 'canAccessFutures')) {
      candidate.marketEnabled.crypto_futures = false;
      candidate.exchangeEnabled.bitget = false;
      candidate.enabledAssets.bitget = [];
    }
    const enablingAutomatic = candidate.mode === 'automatic'
      && (candidate.automaticEnabled
        || Object.values(candidate.marketEnabled).some(Boolean)
        || Object.values(candidate.exchangeEnabled).some(Boolean));
    if (enablingAutomatic && req.body?.confirmation?.acknowledged !== true) {
      return res.status(409).json({ ok: false, error: 'AUTOMATIC_TRADING_CONFIRMATION_REQUIRED' });
    }
    if ((current.emergencyStopped || current.newEntriesStopped) && enablingAutomatic) {
      return res.status(409).json({ ok: false, error: 'MEMBER_TRADING_RESUME_REQUIRED' });
    }
    if (candidate.mode !== 'automatic') {
      candidate.automaticEnabled = false;
      candidate.marketEnabled = { domestic_stock: false, us_stock: false, crypto_spot: false, crypto_futures: false };
      candidate.exchangeEnabled = { bitget: false, upbit: false, kiwoom: false, toss: false };
      candidate.enabledAssets = { bitget: [], upbit: [], kiwoom: [], toss: [] };
    }
    const enforced = enforceMemberTradingPolicy(candidate, current, {
      admin: Boolean(req.member && hasCapability(req.member, 'canManageMembers')),
    });
    // 1회/종목당 한도는 대표님이 입력한 총자금에 따라 운영된다(2026-12-13 결정).
    // - 종목당 5%(최소 1만원), 1회 10%(최소 1만원)
    // - 역할 기본 상한(회원 50만원·관리자 100만원)과 절대 상한은 그대로 지킨다.
    // - 총자금을 직접 입력(요청 본문에 totalCapitalKrw 포함)하면 그 값의 10%로 '내려가는 것도' 따른다.
    //   총자금을 보내지 않는 요청(내부 호출)은 기존 계약대로 '저장된 값보다 낮추지 않는다'.
    // - 화면에서 1회 한도를 직접 더 낮게 입력하면 그 값을 존중한다(안전 방향은 항상 허용).
    const capitalKrw = Number.isFinite(enforced.totalCapitalKrw) ? enforced.totalCapitalKrw : 0;
    const capitalOrderLimit = Math.min(
      maximumSingleEntryKrw(req),
      limitFromCapital(capitalKrw, 0.10, 10_000, MEMBER_ORDER_LIMIT_MAX_KRW),
    );
    const capitalProvided = Number.isFinite(Number((req.body as { totalCapitalKrw?: unknown } | undefined)?.totalCapitalKrw));
    const requestedOrderLimit = Number((req.body as { maxOrderKrw?: unknown } | undefined)?.maxOrderKrw);
    // '직접 더 낮게 입력'은 저장된 현재값과 비교한다(enforce 는 이미 더 엄격한 값을 고른 뒤다).
    const explicitLower = Number.isFinite(requestedOrderLimit) && requestedOrderLimit > 0
      && requestedOrderLimit < Math.max(current.maxOrderKrw, enforced.maxOrderKrw);
    let appliedOrderLimit = capitalProvided
      ? capitalOrderLimit
      : Math.max(enforced.maxOrderKrw, capitalOrderLimit);
    if (explicitLower) appliedOrderLimit = Math.min(appliedOrderLimit, Math.round(requestedOrderLimit));
    const policy = {
      ...enforced,
      maxOrderKrw: appliedOrderLimit,
      maxInstrumentKrw: Math.min(MEMBER_ASSET_CLASS_CAP_KRW, Math.max(
        enforced.maxInstrumentKrw,
        limitFromCapital(capitalKrw, 0.05, 10_000, MEMBER_ASSET_CLASS_CAP_KRW),
      )),
    };
    await repository.savePolicy(userId, policy);
    // 코인선물 투입자본(설정금액)·배율·익절/손절이 바뀌면 거미줄 엔진 설정을 서버에서 즉시 동기화한다.
    // (클라이언트가 /api/grid-auto-trade/capital 을 따로 호출하지 않는 저장 경로에서도 반영 보장)
    await syncFuturesWebGridCapitalFromPolicy(policy).catch(() => null);
    await recordAutoRunPolicyToggle(repository, userId, { before: current, after: policy, isLive: autoRunLiveResolver });
    return res.json({
      ok: true, policy, defaultOff: !policy.automaticEnabled,
      leverage: {
        requested: requestedLeverage,
        applied: policy.bitgetLeverage,
        capped: leverageCapped,
        maximumLeverage: leverageUpperBound,
      },
      /** 1회 최대 주문금액은 항상 총 자본금과 역할 상한 중 작은 값으로 저장된다. */
      maxOrderLimit: { applied: policy.maxOrderKrw, totalCapitalKrw: policy.totalCapitalKrw },
    });
  } catch (error) { return errorResponse(res, error); }
});

const LIVE_POLICY_AUTHORITY_ENV_KEYS = [
  'ORDER_EXECUTION_ENABLED',
  'REAL_ORDER_ENABLED',
  'PRIVATE_TRADING_API_ALLOWED',
  'LIVE_TRADING_ACTIVATION_APPROVED',
  'SPOT_LIVE_LIMITED_ACTIVATION_APPROVED',
  'FUTURES_LIVE_TRADING_ACTIVATION_APPROVED',
  'AUTO_TRADING',
  'LIVE_AUTOMATIC_TRADING_ENABLED',
  'MEMBER_AUTO_TRADING_LIVE_BACKGROUND_ENABLED',
] as const;

function livePolicyAuthorityActive() {
  if (livePolicyAuthorityOverrideForTests != null) return livePolicyAuthorityOverrideForTests;
  return [...EXCHANGES].some((exchange) =>
    liveExecutionEnabled(exchange) || automaticLiveExecutionEnabled(exchange))
    || LIVE_POLICY_AUTHORITY_ENV_KEYS.some((key) => process.env[key] === 'true');
}

function maximumSingleEntryKrw(req: AuthenticatedRequest) {
  return req.member && hasCapability(req.member, 'canManageMembers')
    ? PRODUCTION_ADMIN_MAX_SINGLE_ENTRY_KRW
    : PRODUCTION_MEMBER_MAX_SINGLE_ENTRY_KRW;
}

function discoveryMaximumSingleEntryKrw(req: AuthenticatedRequest) {
  return req.member && hasCapability(req.member, 'canManageMembers')
    ? PRODUCTION_ADMIN_DISCOVERY_MAX_SINGLE_ENTRY_KRW
    : PRODUCTION_MEMBER_DISCOVERY_MAX_SINGLE_ENTRY_KRW;
}

function maximumBitgetLeverage(req: AuthenticatedRequest) {
  return req.member && hasCapability(req.member, 'canManageMembers')
    ? PRODUCTION_ADMIN_MAX_BITGET_LEVERAGE
    : PRODUCTION_MEMBER_MAX_BITGET_LEVERAGE;
}

router.post('/admin/order-limit-1m', requireAdmin, async (req: AuthenticatedRequest, res) => {
  try {
    if (req.body?.confirmation !== 'SET_MAX_ORDER_KRW_1000000_WITH_LIVE_DISABLED'
      || req.body?.maxOrderKrw !== PRODUCTION_ADMIN_MAX_SINGLE_ENTRY_KRW) {
      return res.status(409).json({
        ok: false,
        error: 'PRODUCTION_ORDER_LIMIT_CONFIRMATION_REQUIRED',
        policyUpdated: false,
        orderSubmitted: false,
        cancelRequested: false,
        amendRequested: false,
        transferRequested: false,
        withdrawalRequested: false,
      });
    }
    if (livePolicyAuthorityActive()) {
      return res.status(409).json({
        ok: false,
        error: 'PRODUCTION_ORDER_LIMIT_CHANGE_REQUIRES_ALL_LIVE_GATES_OFF',
        policyUpdated: false,
        orderSubmitted: false,
        cancelRequested: false,
        amendRequested: false,
        transferRequested: false,
        withdrawalRequested: false,
      });
    }

    const { userId, repository } = context(req);
    const current = await repository.getPolicy(userId);
    const policy: TradingPolicy = {
      ...current,
      totalCapitalKrw: Math.max(current.totalCapitalKrw, PRODUCTION_ADMIN_MAX_SINGLE_ENTRY_KRW),
      maxOrderKrw: PRODUCTION_ADMIN_MAX_SINGLE_ENTRY_KRW,
    };
    const changed = current.totalCapitalKrw !== policy.totalCapitalKrw
      || current.maxOrderKrw !== policy.maxOrderKrw;
    if (changed) await repository.savePolicy(userId, policy);

    return res.json({
      ok: true,
      policy,
      targetMaxOrderKrw: PRODUCTION_ADMIN_MAX_SINGLE_ENTRY_KRW,
      policyUpdated: changed,
      idempotent: !changed,
      riskCeilingsPreserved: {
        maxInstrumentKrw: policy.maxInstrumentKrw,
        maxAssetClassKrw: policy.maxAssetClassKrw,
      },
      liveTradingEnabledByThisRequest: false,
      automaticTradingEnabledByThisRequest: false,
      executionAuthority: 'NONE',
      orderSubmitted: false,
      cancelRequested: false,
      amendRequested: false,
      transferRequested: false,
      withdrawalRequested: false,
    });
  } catch (error) { return errorResponse(res, error); }
});

router.post('/resume', async (req: AuthenticatedRequest, res) => {
  try {
    const { userId, repository } = context(req);
    if (req.body?.confirmation !== 'RESUME_MEMBER_TRADING') {
      return res.status(409).json({
        ok: false,
        error: 'MEMBER_TRADING_RESUME_CONFIRMATION_REQUIRED',
        automaticTradingEnabledByThisRequest: false,
      });
    }
    const [current, persistentGlobalStop] = await Promise.all([
      repository.getPolicy(userId),
      repository.getGlobalEmergencyStop(),
    ]);
    const resumed = resumeMemberTradingPolicy(current);
    // 무장(arm)이 살아 있으면 즉시정지 해제 시 코인 두 레인을 원상 복구한다.
    // (예전에는 해제 후 marketEnabled/exchangeEnabled 가 전부 false 로 남아
    //  UI가 arm 을 다시 걸기 전까지 "작동"이 409 AUTO_RUN_MARKET_REQUIRED 로 막혔다.)
    const liveArm = normalizeCryptoLiveArm(current.cryptoLiveArm ?? null, new Date());
    const policy = liveArm == null ? resumed : {
      ...resumed,
      marketEnabled: { ...resumed.marketEnabled, crypto_spot: true, crypto_futures: true },
      exchangeEnabled: { ...resumed.exchangeEnabled, upbit: true, bitget: true },
    };
    await repository.savePolicy(userId, policy);
    // The resume is already persisted; the audit write can never undo it.
    const audit = await recordAutoRunResume(repository, userId, { policyBefore: current, isLive: autoRunLiveResolver });
    return res.json({
      ok: true,
      policy,
      ...audit,
      automaticTradingEnabledByThisRequest: false,
      memberEmergencyStopped: false,
      memberNewEntriesStopped: false,
      effectiveGlobalEmergencyStopped: persistentGlobalStop || process.env.TRADING_EMERGENCY_STOP === 'true',
    });
  } catch (error) { return errorResponse(res, error); }
});

router.post('/admin/pilot-stage', requireAdmin, async (req: AuthenticatedRequest, res) => {
  try {
    const { userId, repository } = context(req);
    if (req.body?.stage !== 'formula-ai-exception') {
      return res.status(400).json({ ok: false, error: 'FORMULA_AI_PILOT_STAGE_REQUIRED' });
    }
    if (req.body?.confirmation !== 'ENABLE_FORMULA_AI_AUTOMATIC_LIVE_PILOT') {
      return res.status(409).json({
        ok: false,
        error: 'FORMULA_AI_PILOT_CONFIRMATION_REQUIRED',
        automaticTradingEnabledByThisRequest: false,
      });
    }
    if (process.env.AUTO_TRADING === 'true'
      || process.env.LIVE_AUTOMATIC_TRADING_ENABLED === 'true'
      || process.env.MEMBER_AUTO_TRADING_LIVE_BACKGROUND_ENABLED === 'true') {
      return res.status(409).json({
        ok: false,
        error: 'FORMULA_AI_PILOT_CHANGE_REQUIRES_AUTO_OFF',
        automaticTradingEnabledByThisRequest: false,
      });
    }
    const current = await repository.getPolicy(userId);
    const policy = normalizeTradingPolicy({
      ...current,
      pilotStage: 'formula-ai-exception',
      automaticEnabled: false,
    }, maximumSingleEntryKrw(req));
    await repository.savePolicy(userId, policy);
    return res.json({
      ok: true,
      policy,
      pilotStage: policy.pilotStage,
      automaticTradingEnabledByThisRequest: false,
      liveTradingEnabledByThisRequest: false,
    });
  } catch (error) { return errorResponse(res, error); }
});

router.post('/connections/:exchange/reuse-readonly', async (req: AuthenticatedRequest, res) => {
  try {
    if (!requireLiveOrderCapability(req, res)) return;
    const { userId, repository, execution } = context(req);
    const exchange = exchangeValue(req.params.exchange);
    if (req.body?.confirmed !== true) {
      return res.status(409).json({
        ok: false,
        error: 'READONLY_CREDENTIAL_REUSE_CONFIRMATION_REQUIRED',
        configured: false,
        verified: false,
        credentialsReturned: false,
        liveExecutionActivated: false,
        automaticLiveExecutionActivated: false,
        orderRequests: 0,
        cancelRequests: 0,
        amendRequests: 0,
        transferRequests: 0,
        withdrawalRequests: 0,
        realOrderSubmitted: false,
      });
    }
    if (!credentialConfigurationStatus().encryptionConfigured) {
      throw new Error('TRADING_CREDENTIAL_MASTER_KEY_INVALID');
    }
    const readonlyRecord = await readonlyCredentialRepository(userId).get(
      userId,
      exchange as ReadonlyCredentialProvider,
    );
    if (!readonlyRecord?.configured || !readonlyRecord.encryptedCredentials) {
      throw new Error('READONLY_CREDENTIAL_NOT_CONFIGURED');
    }
    const rawCredentials = decryptTradingCredentials(readonlyRecord.encryptedCredentials);
    const liveCredentials = normalizeReadonlyCredentialsForLiveExecution(exchange, rawCredentials);
    const now = new Date().toISOString();
    await repository.saveConnection({
      userId,
      exchange,
      accountMode: 'live',
      configured: true,
      encryptedCredentials: encryptTradingCredentials(liveCredentials),
      lastVerifiedAt: null,
      lastErrorCode: 'LIVE_EXECUTION_NOT_VERIFIED',
      updatedAt: now,
    });

    try {
      const verification = await execution.verifyLiveConnection(userId, exchange);
      return res.json({
        ok: true,
        accountMode: 'live',
        configured: true,
        reusedReadonlyCredential: true,
        ...verification,
        credentialsReturned: false,
        liveExecutionActivated: false,
        automaticLiveExecutionActivated: false,
      });
    } catch (error) {
      const errorCode = error instanceof Error
        ? error.message.split(':')[0]
        : 'LIVE_EXECUTION_VERIFICATION_FAILED';
      return res.status(409).json({
        ok: false,
        error: errorCode,
        exchange,
        accountMode: 'live',
        configured: true,
        reusedReadonlyCredential: true,
        verified: false,
        credentialsReturned: false,
        liveExecutionActivated: false,
        automaticLiveExecutionActivated: false,
        orderRequests: 0,
        cancelRequests: 0,
        amendRequests: 0,
        transferRequests: 0,
        withdrawalRequests: 0,
        realOrderSubmitted: false,
      });
    }
  } catch (error) { return errorResponse(res, error); }
});

router.put('/connections/:exchange', async (req: AuthenticatedRequest, res) => {
  try {
    const { userId, repository } = context(req);
    const exchange = exchangeValue(req.params.exchange);
    const credentials = req.body?.credentials;
    if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials)) throw new Error('CREDENTIALS_REQUIRED');
    const permissions: string[] = Array.isArray(req.body?.permissions)
      ? req.body.permissions.map((item: unknown) => String(item).toLowerCase())
      : [];
    if (permissions.some((item: string) => item.includes('withdraw') || item.includes('출금')
      || item.includes('transfer') || item.includes('이체'))) {
      throw new Error('WITHDRAWAL_OR_TRANSFER_PERMISSION_NOT_ALLOWED');
    }
    const allowedKeys: Record<TradingExchange, string[]> = {
      bitget: ['apiKey', 'secretKey', 'passphrase'],
      upbit: ['accessKey', 'secretKey'],
      kiwoom: ['appKey', 'secretKey'],
      toss: ['clientId', 'clientSecret', 'accountSeq'],
    };
    const requiredKeys: Record<TradingExchange, string[]> = {
      bitget: ['apiKey', 'secretKey', 'passphrase'],
      upbit: ['accessKey', 'secretKey'],
      kiwoom: ['appKey', 'secretKey'],
      toss: ['clientId', 'clientSecret'],
    };
    const safeCredentials = Object.fromEntries(
      allowedKeys[exchange].map((key) => [key, String(credentials[key] ?? '').trim()]),
    );
    if (requiredKeys[exchange].some((key) => !safeCredentials[key])) {
      throw new Error('CREDENTIALS_INCOMPLETE');
    }
    const storedCredentials = Object.fromEntries(
      Object.entries(safeCredentials).filter(([, value]) => Boolean(value)),
    );
    const accountMode = req.body?.accountMode === 'live' ? 'live' : req.body?.accountMode === 'mock' ? 'mock' : 'paper';
    if (accountMode === 'live' && !requireLiveOrderCapability(req, res)) return;
    if (accountMode === 'live') {
      const purpose = String(req.body?.purpose ?? '').trim().toLowerCase();
      const permissionSet = new Set(permissions);
      if (purpose !== 'live_execution') throw new Error('LIVE_EXECUTION_PURPOSE_CONFIRMATION_REQUIRED');
      if (!permissionSet.has('read') || !permissionSet.has('orders')) {
        throw new Error('LIVE_EXECUTION_READ_AND_ORDER_PERMISSIONS_REQUIRED');
      }
      if ([...permissionSet].some((item) => !['read', 'orders'].includes(item))) {
        throw new Error('LIVE_EXECUTION_PERMISSION_SCOPE_INVALID');
      }
    }
    await repository.saveConnection({
      userId, exchange, accountMode, configured: true,
      encryptedCredentials: encryptTradingCredentials(storedCredentials),
      lastVerifiedAt: null,
      lastErrorCode: accountMode === 'live' ? 'LIVE_EXECUTION_NOT_VERIFIED' : null,
      updatedAt: new Date().toISOString(),
    });
    return res.json({
      ok: true,
      exchange,
      accountMode,
      configured: true,
      credentialsReturned: false,
      liveExecutionActivated: false,
      providerMutationRequests: 0,
    });
  } catch (error) { return errorResponse(res, error); }
});

router.post('/connections/:exchange/verify', async (req: AuthenticatedRequest, res) => {
  try {
    if (!requireLiveOrderCapability(req, res)) return;
    const { userId, execution } = context(req);
    const exchange = exchangeValue(req.params.exchange);
    if (req.body?.confirmed !== true) {
      return res.status(409).json({ ok: false, error: 'LIVE_EXECUTION_VERIFICATION_CONFIRMATION_REQUIRED' });
    }
    const verification = await execution.verifyLiveConnection(userId, exchange);
    return res.json({
      ok: true,
      ...verification,
      credentialsReturned: false,
      liveExecutionActivated: false,
      automaticLiveExecutionActivated: false,
    });
  } catch (error) { return errorResponse(res, error); }
});

router.delete('/connections/:exchange', async (req: AuthenticatedRequest, res) => {
  try {
    const { userId, repository } = context(req);
    const exchange = exchangeValue(req.params.exchange);
    if (req.body?.confirmed !== true) {
      return res.status(409).json({ ok: false, error: 'TRADING_CONNECTION_DISCONNECT_CONFIRMATION_REQUIRED' });
    }
    await repository.deleteConnection(userId, exchange);
    return res.json({
      ok: true,
      exchange,
      configured: false,
      credentialsReturned: false,
      providerMutationRequests: 0,
      existingProviderOrdersCanceled: false,
    });
  } catch (error) { return errorResponse(res, error); }
});

router.post('/plans', async (req: AuthenticatedRequest, res) => {
  try {
    const input = req.body as TradingPlanInput;
    if (input.accountMode === 'live' && !requireLiveOrderCapability(req, res)) return;
    assertPublicLivePlanOrigin(input);
    const { userId, repository, automation, execution, splitExecution } = context(req);
    exchangeValue(input.exchange);
    const [policy, existingOrders, persistentGlobalStop] = await Promise.all([
      repository.getPolicy(userId), repository.listOrders(userId), repository.getGlobalEmergencyStop(),
    ]);
    // 일일 주문 한도는 KST 하루 기준이다. UTC 날짜로 세면 KST 09:00 에 한도가
    // 초기화되어 하루 두 번 주문할 수 있게 된다(2026-12-10 실측).
    const todayKst = kstDayKey(Date.now());
    const persistedDailyOrders = existingOrders
      .filter((order) => kstDayKey(order.createdAt) === todayKst).length;
    input.marketSnapshot = {
      ...input.marketSnapshot,
      dailyOrderCount: Math.max(Number(input.marketSnapshot?.dailyOrderCount ?? 0), persistedDailyOrders),
    };
    const requestPolicy = publicPlanPolicy(input, policy);
    const result = await automation.createPlan(userId, input, requestPolicy,
      policy.emergencyStopped || persistentGlobalStop || process.env.TRADING_EMERGENCY_STOP === 'true');
    if (!result.plan) return res.status(409).json({ ok: false, error: 'RISK_CHECK_BLOCKED', decision: result.decision, orderSubmitted: false });
    let plan = result.plan;
    let automaticExecution = null;
    if (requestPolicy.mode === 'automatic' && requestPolicy.automaticEnabled) {
      if (plan.state === 'APPROVAL_PENDING') plan = await automation.beginAutomaticPlan(userId, plan.id);
      if (plan.state === 'SUBMITTED') {
        automaticExecution = await executeSubmittedPlan(userId, plan, automation, execution, splitExecution);
      }
    }
    return res.json({
      ok: true,
      plan,
      automaticExecutionTriggered: automaticExecution != null,
      ...(automaticExecution ?? {}),
      duplicate: automaticExecution?.duplicate ?? result.duplicate,
      orderSubmitted: input.accountMode === 'live' && automaticExecution != null,
    });
  } catch (error) { return errorResponse(res, error); }
});

router.post('/plans/:id/approve', async (req: AuthenticatedRequest, res) => {
  try {
    const { userId, repository, automation, execution, splitExecution } = context(req);
    if (req.body?.approved !== true) return res.status(409).json({ ok: false, error: 'EXPLICIT_APPROVAL_REQUIRED' });
    const currentPlan = await repository.getPlan(userId, String(req.params.id));
    if (!currentPlan) throw new Error('TRADE_PLAN_NOT_FOUND');
    if (currentPlan.accountMode === 'live' && !requireLiveOrderCapability(req, res)) return;
    assertPublicPlanApprovalOrigin(currentPlan);
    const plan = await automation.approvePlan(userId, String(req.params.id));
    const result = await executeSubmittedPlan(userId, plan, automation, execution, splitExecution);
    return res.json({ ok: true, plan, ...result });
  } catch (error) { return errorResponse(res, error); }
});

router.post('/plans/:id/invalidate', async (req: AuthenticatedRequest, res) => {
  try {
    const { userId, automation, cancellation } = context(req);
    const result = await automation.invalidatePlan(userId, String(req.params.id));
    const order = result.order && CANCEL_RECONCILIATION_STATES.has(result.order.state)
      ? await cancellation.cancel(userId, result.plan, result.order) : result.order;
    return res.json({ ok: true, ...result, order, immediateMarketLiquidation: false, additionalApprovalRequired: true });
  } catch (error) { return errorResponse(res, error); }
});

router.post('/emergency-stop', async (req: AuthenticatedRequest, res) => {
  try {
    const { userId, repository } = context(req);
    const current = await repository.getPolicy(userId);
    const policy = normalizeTradingPolicy({
      ...current, cryptoLiveArm: null,
      automaticEnabled: false, emergencyStopped: true, mode: 'approval',
      marketEnabled: { domestic_stock: false, us_stock: false, crypto_spot: false, crypto_futures: false },
      exchangeEnabled: { bitget: false, upbit: false, kiwoom: false, toss: false },
    }, maximumSingleEntryKrw(req));
    await repository.savePolicy(userId, policy);
    // The stop is already persisted; the audit write can never undo it.
    const audit = await recordAutoRunKillSwitch(repository, userId, { policyBefore: current, isLive: autoRunLiveResolver });
    // After the stop is persisted (nothing new can start), cancel ONLY this
    // member's AUTOMATIC open ENTRY orders. Manually placed orders and
    // protective exits stay in place (수동 주문은 절대 취소하지 않는다).
    const cancellation = await cancelOpenUnfilledOrders(repository, userId, emptyEntryOrderCancellation());
    return res.json({
      ok: true, emergencyStopped: true, newOrdersBlocked: true,
      existingOrdersCanceled: cancellation.entryOrderCancelFailures === 0 && cancellation.entryOrderCancelsPending === 0,
      ...cancellation, protectiveExitsContinue: true,
      autoRunState: 'KILL_SWITCH', ...audit,
    });
  } catch (error) { return errorResponse(res, error); }
});

/**
 * 작동/정지. `running: true` turns the member's automatic run ON: eligible
 * signals of the enabled strategies then execute automatically without a
 * per-order approval queue (every order still passes the risk gate).
 * `running: false` turns it OFF and nothing new is placed. A market whose
 * server LIVE gates are open asks once for an explicit acknowledgement.
 */
const CRYPTO_LIVE_HANDOFF_PATH = process.env.MEMBER_AUTO_TRADING_HANDOFF_PATH?.trim()
  || '/opt/stock-app-data/paper-forward-v1/runtime-state/handoff/member-auto-trading-latest.json';

/**
 * 버튼을 눌러도 자동 진입이 0건이면 이유를 바로 보여준다.
 * 신호 파이프라인이 멈춘 상태를 "작동 중"으로 오인하지 않게 하는 읽기 전용 점검.
 */
async function readHandoffHealth() {
  try {
    const raw = await readFile(CRYPTO_LIVE_HANDOFF_PATH, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const entries = Array.isArray(parsed.entries) ? parsed.entries.length : 0;
    const evaluatedAt = Number(parsed.evaluatedAtMs);
    const ageMinutes = Number.isFinite(evaluatedAt) ? Math.round((Date.now() - evaluatedAt) / 60_000) : null;
    return {
      entryCount: entries,
      status: typeof parsed.status === 'string' ? parsed.status : null,
      ageMinutes,
      stale: ageMinutes === null || ageMinutes > 15,
      blockers: Array.isArray(parsed.blockers) ? parsed.blockers.slice(0, 5) : [],
    };
  } catch (error) {
    return { entryCount: 0, status: 'UNREADABLE', ageMinutes: null, stale: true,
      blockers: [error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT'
        ? 'HANDOFF_FILE_MISSING' : 'HANDOFF_UNREADABLE'] };
  }
}

router.get('/crypto-live/arm', async (req: AuthenticatedRequest, res) => {
  try {
    const { userId, repository } = context(req);
    const policy = await repository.getPolicy(userId);
    const arm = normalizeCryptoLiveArm(policy?.cryptoLiveArm ?? null);
    return res.json({
      ok: true,
      armed: arm !== null && Date.parse(arm.expiresAt) > Date.now(),
      arm,
      markets: CRYPTO_LIVE_ARM_MARKETS,
      hardCapKrw: CRYPTO_LIVE_ARM_HARD_CAP_KRW,
      gateApplySeconds: 30,
      signalPipeline: await readHandoffHealth(),
      orderSubmitted: false,
      liveGateChangedByThisRequest: false,
    });
  } catch (error) { return errorResponse(res, error); }
});

// 대표님 대시보드 "작동" 버튼 → 코인 현물/선물 한정 실거래 무장.
// 무장 기록은 정책(payload)에 저장되고, 감독 프로세스가 30초 내 실거래 게이트를
// 열거나 닫는다. 주식 시장은 이 기록으로 절대 열리지 않는다.
router.post('/crypto-live/arm', requireAdmin, async (req: AuthenticatedRequest, res) => {
  try {
    const { userId, repository } = context(req);
    if (typeof req.body?.armed !== 'boolean') throw new Error('CRYPTO_LIVE_ARM_VALUE_REQUIRED');
    const current = await repository.getPolicy(userId);
    if (req.body.armed === false) {
      const expected = 'DISARM_CRYPTO_LIVE_AUTOTRADING';
      if (req.body?.confirmation !== expected) throw new Error('CRYPTO_LIVE_ARM_CONFIRMATION_REQUIRED');
      const policy = { ...current, cryptoLiveArm: null, emergencyStopped: true, newEntriesStopped: true };
      await repository.savePolicy(userId, policy);
      await repository.setGlobalEmergencyStop(true, userId);
      return res.json({ ok: true, armed: false, arm: null, gateApplySeconds: 30,
        orderSubmitted: false, liveGateChangedByThisRequest: false });
    }
    if (req.body?.confirmation !== 'ARM_CRYPTO_LIVE_AUTOTRADING') {
      throw new Error('CRYPTO_LIVE_ARM_CONFIRMATION_REQUIRED');
    }
    const now = new Date();
    // autoRenew=true 면 감독 프로세스가 만료 전 자동 연장한다(대표 요청: 24시간 상시 운용).
    // TTL 기본값도 24시간(최대치)으로 두고, 해제(false) 시 즉시 닫힌다.
    const autoRenew = req.body?.autoRenew === true;
    const ttlMinutes = Number(req.body?.ttlMinutes ?? (autoRenew ? CRYPTO_LIVE_ARM_MAX_TTL_MINUTES : 240));
    const maximumOrderKrw = Number(req.body?.maximumOrderKrw ?? CRYPTO_LIVE_ARM_HARD_CAP_KRW);
    const arm = normalizeCryptoLiveArm({
      armedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + ttlMinutes * 60_000).toISOString(),
      markets: [...CRYPTO_LIVE_ARM_MARKETS],
      maximumOrderKrw,
      armedBy: userId,
      ...(autoRenew ? { autoRenew: true } : {}),
    }, now);
    if (!arm) throw new Error('CRYPTO_LIVE_ARM_RECORD_INVALID');
    // 전역 긴급정지는 레인을 가리지 않는다(주식 사고로 걸린 정지도 포함). 코인 '작동'
    // 버튼이 그것을 조용히 풀면 사고 원인이 남은 채 자동매매가 다시 돈다. 해제는
    // 하되(버튼 한 번으로 작동해야 함) 사실을 응답과 로그에 반드시 남긴다.
    const clearedGlobalEmergencyStop = await repository.getGlobalEmergencyStop().catch(() => false);
    if (clearedGlobalEmergencyStop) {
      console.warn('[crypto-live-arm] 전역 긴급정지를 해제하고 코인 무장을 시작합니다', {
        userId: userId.slice(0, 8), previousPolicyEmergencyStopped: current.emergencyStopped === true,
      });
    }
    const policy = { ...current, cryptoLiveArm: arm, emergencyStopped: false,
      newEntriesStopped: false, mode: 'automatic' as const, automaticEnabled: true,
      // 코인 현물/선물만 실거래 레인을 연다. 주식 lanes 는 기존(페이퍼) 값을 유지한다.
      marketEnabled: { ...current.marketEnabled, crypto_spot: true, crypto_futures: true },
      exchangeEnabled: { ...current.exchangeEnabled, upbit: true, bitget: true } };
    await repository.savePolicy(userId, policy);
    // 버튼 한 번으로 실제 진입이 가능하도록 전역 긴급정지도 함께 해제한다.
    // (해제 후에도 주문별 리스크·상한·보호주문 검사는 그대로 적용된다.)
    await repository.setGlobalEmergencyStop(false, userId);
    return res.json({ ok: true, armed: true, arm, gateApplySeconds: 30,
      orderSubmitted: false, liveGateChangedByThisRequest: false,
      clearedGlobalEmergencyStop,
      note: '서버 실거래 게이트는 감독 프로세스가 최대 30초 내 반영합니다.' });
  } catch (error) { return errorResponse(res, error); }
});

router.post('/run', async (req: AuthenticatedRequest, res) => {
  try {
    const { userId, repository } = context(req);
    if (typeof req.body?.running !== 'boolean') {
      return res.status(400).json({ ok: false, error: 'AUTO_RUN_VALUE_REQUIRED', orderSubmitted: false });
    }
    // 4시장 완전 격리: market이 오면 그 시장만 켜고/끈다. 다른 시장은 손대지 않는다.
    const scopedMarket = normalizeRunMarket(req.body?.market);
    if (req.body.market !== undefined && !scopedMarket) {
      return res.status(400).json({ ok: false, error: 'AUTO_RUN_MARKET_INVALID', orderSubmitted: false });
    }
    if (scopedMarket) {
      if (req.body.running === false) {
        // 종료 = ①이 시장 신규 진입 중지 ②그 시장의 자동매매 미체결만 취소
        // ③보유 포지션 유지 ④해당 레인 실거래 게이트 해제. 다른 시장은 손대지 않는다.
        const stopped = await stopAutoRunMarket(repository, userId, {
          market: scopedMarket, isLive: autoRunLiveResolver, reason: `MEMBER_STOP_MARKET:${scopedMarket}`,
        });
        const cancellation = await cancelOpenEntryOrders(repository, userId, emptyEntryOrderCancellation(), scopedMarket)
          .catch(() => emptyEntryOrderCancellation());
        // 코인 레인만 무장에서 뺀다. (주식은 무장 파일을 쓰지 않는다)
        let armRemoved: string[] = [];
        if (scopedMarket === 'crypto_spot' || scopedMarket === 'crypto_futures') {
          const armKey = scopedMarket === 'crypto_spot' ? 'CRYPTO_SPOT' : 'CRYPTO_FUTURES';
          const before = await repository.getPolicy(userId).catch(() => null);
          const arm = normalizeCryptoLiveArm(before?.cryptoLiveArm ?? null);
          if (arm && arm.markets.includes(armKey as any)) {
            const markets = arm.markets.filter((market) => market !== armKey);
            await repository.savePolicy(userId, {
              ...(before as any),
              cryptoLiveArm: markets.length ? { ...arm, markets } : null,
            });
            armRemoved = [armKey];
          }
        }
        return res.json({
          ok: true, running: false, market: scopedMarket,
          stillRunningMarkets: stopped.stillRunningMarkets,
          policy: stopped.policy,
          auditRecorded: stopped.auditRecorded, auditStorage: stopped.auditStorage,
          entryOrdersCanceled: cancellation.entryOrdersCanceled,
          entryOrderCancelsPending: cancellation.entryOrderCancelsPending,
          entryOrderCancelFailures: cancellation.entryOrderCancelFailures,
          manualOrdersKept: cancellation.manualOrdersKept,
          positionsKept: true,
          liveArmMarketsRemoved: armRemoved,
          orderSubmitted: false, liveGateChangedByThisRequest: armRemoved.length > 0,
        });
      }
      const started = await startAutoRunMarket(repository, userId, {
        market: scopedMarket,
        isLive: autoRunLiveResolver,
        liveConfirmed: req.body?.confirmation?.liveAutomaticWithoutPerOrderApproval === true,
      });
      if (!started.ok) {
        return res.status(started.status).json({
          ok: false, error: started.error, market: scopedMarket,
          orderSubmitted: false, liveGateChangedByThisRequest: false,
        });
      }
      // '자동 ON' 이 곧 '실주문이 나간다' 는 뜻은 아니다. 실진입 게이트 상태를
      // 같은 응답에 실어 화면이 '작동 중' 만 크게 띄우고 실제로는 아무 주문도
      // 나가지 않는 상태를 숨기지 않게 한다.
      const liveGate = sanitizedAutomaticRuntimeHealth();
      return res.json({
        ok: true, running: true, market: scopedMarket, alreadyRunning: started.alreadyRunning,
        policy: started.policy,
        auditRecorded: started.auditRecorded ?? false, auditStorage: started.auditStorage ?? null,
        orderSubmitted: false, liveGateChangedByThisRequest: false,
        liveGate: {
          armPresent: liveGate.liveEntryArmPresent,
          warmupComplete: liveGate.liveEntryWarmupComplete,
          entriesArmed: liveGate.liveEntriesArmed,
          newEntriesFailClosed: liveGate.newEntriesFailClosed,
          marketScope: liveGate.liveMarketScope,
          errorCode: liveGate.errorCode,
        },
        signalPipeline: await readHandoffHealth(),
      });
    }
    if (req.body.running === false) {
      // 정지 버튼은 코인 실거래 무장까지 해제한다. 감독 프로세스가 30초 내
      // 실거래 게이트를 닫으므로 "정지했는데 게이트가 열려 있는" 상태가 남지 않는다.
      const armedPolicy = await repository.getPolicy(userId);
      if (armedPolicy.cryptoLiveArm) {
        await repository.savePolicy(userId, { ...armedPolicy, cryptoLiveArm: null });
      }
      const stopped = await stopAutoRun(repository, userId, { isLive: autoRunLiveResolver });
      return res.json({
        ok: true, running: false, policy: stopped.policy, wasRunning: stopped.wasRunning,
        auditRecorded: stopped.auditRecorded, auditStorage: stopped.auditStorage,
        orderSubmitted: false, liveGateChangedByThisRequest: false,
      });
    }
    const started = await startAutoRun(repository, userId, {
      isLive: autoRunLiveResolver,
      liveConfirmed: req.body?.confirmation?.liveAutomaticWithoutPerOrderApproval === true,
    });
    if (!started.ok) {
      return res.status(started.status).json({
        ok: false, error: started.error, liveMarkets: started.liveMarkets ?? [],
        orderSubmitted: false, liveGateChangedByThisRequest: false,
      });
    }
    const liveGateAll = sanitizedAutomaticRuntimeHealth();
    return res.json({
      ok: true, running: true, policy: started.policy, alreadyRunning: started.alreadyRunning,
      liveMarkets: started.liveMarkets, paperMarkets: started.paperMarkets,
      liveConfirmedMarkets: started.control.liveConfirmedMarkets,
      perOrderApprovalRequired: false,
      auditRecorded: started.auditRecorded ?? false, auditStorage: started.auditStorage ?? null,
      orderSubmitted: false, liveGateChangedByThisRequest: false,
      // '자동 ON' != '실주문이 나간다'. 실진입 게이트를 같이 돌려준다.
      liveGate: {
        armPresent: liveGateAll.liveEntryArmPresent,
        warmupComplete: liveGateAll.liveEntryWarmupComplete,
        entriesArmed: liveGateAll.liveEntriesArmed,
        newEntriesFailClosed: liveGateAll.newEntriesFailClosed,
        marketScope: liveGateAll.liveMarketScope,
        errorCode: liveGateAll.errorCode,
      },
      signalPipeline: await readHandoffHealth(),
    });
  } catch (error) { return errorResponse(res, error); }
});

router.post('/run/kill', async (req: AuthenticatedRequest, res) => {
  try {
    const { userId, repository } = context(req);
    const market = normalizeRunMarket(req.body?.market);
    if (!market) return res.status(400).json({ ok: false, error: 'AUTO_RUN_MARKET_REQUIRED', orderSubmitted: false });
    // 시장별 비상정지: 그 시장의 신규 진입만 즉시 닫는다(다른 시장 무영향).
    const stopped = await stopAutoRunMarket(repository, userId, {
      market, isLive: autoRunLiveResolver,
      reason: 'MEMBER_KILL_SWITCH_MARKET', auditAction: 'KILL_SWITCH',
    });
    return res.json({
      ok: true, running: false, killed: true, market,
      stillRunningMarkets: stopped.stillRunningMarkets, policy: stopped.policy,
      auditRecorded: stopped.auditRecorded, auditStorage: stopped.auditStorage,
      orderSubmitted: false, liveGateChangedByThisRequest: false,
    });
  } catch (error) { return errorResponse(res, error); }
});

/**
 * 일시정지: 신규 자동 진입만 멈추고, 미체결 주문을 모두 취소한다.
 * 보유 포지션(자동/수동 모두)과 보호주문은 청산하지 않는다.
 */
router.post('/run/pause', async (req: AuthenticatedRequest, res) => {
  try {
    const { userId, repository } = context(req);
    const current = await repository.getPolicy(userId);
    const policy = pausePolicy(normalizeTradingPolicy(current, maximumSingleEntryKrw(req)));
    await repository.savePolicy(userId, policy);
    const audit = await stopAutoRun(repository, userId, { isLive: autoRunLiveResolver, reason: 'MEMBER_PAUSE' });
    const cancellation = await cancelOpenUnfilledOrders(repository, userId, emptyEntryOrderCancellation());
    return res.json({
      ok: true, paused: true, running: false,
      positionsKept: true, unfilledOrdersCanceled: true,
      ...cancellation, policy,
      auditRecorded: audit.auditRecorded, auditStorage: audit.auditStorage,
      orderSubmitted: false,
    });
  } catch (error) { return errorResponse(res, error); }
});

/**
 * 긴급정지: 미체결 주문 전체 취소 + "자동매매가 진입한 포지션"만 시장가 청산.
 * 수동 매수 포지션은 activeAutomaticPositions()가 애초에 제외하므로 건드리지 않는다.
 */
router.post('/run/emergency-stop', async (req: AuthenticatedRequest, res) => {
  try {
    const { userId, repository, automation, execution } = context(req);
    const current = await repository.getPolicy(userId);
    const policy = emergencyStopPolicy(normalizeTradingPolicy(current, maximumSingleEntryKrw(req)));
    // 정지 플래그를 먼저 저장한다: 청산 중 오류가 나도 신규 진입은 이미 차단된다.
    await repository.savePolicy(userId, policy);
    const audit = await recordAutoRunKillSwitch(repository, userId, { policyBefore: current, isLive: autoRunLiveResolver });
    const cancellation = await cancelOpenUnfilledOrders(repository, userId, emptyEntryOrderCancellation());
    const close = await closeAutomaticPositions(userId, repository, automation, execution, policy);
    return res.json({
      ok: true, emergencyStopped: true, running: false,
      unfilledOrdersCanceled: true, ...cancellation,
      ...close,
      manualPositionsTouched: 0,
      policy,
      auditRecorded: audit.auditRecorded, auditStorage: audit.auditStorage,
    });
  } catch (error) { return errorResponse(res, error); }
});

/**
 * 차트 개인화: 로그인 회원이 자동매매로 현재 보유 중인 종목/손절가/목표가.
 * 읽기 전용이며 주문·취소를 만들지 않는다.
 */
// 자동 보유 현황은 화면이 12초마다 다시 읽는다. 읽기 전용이므로 짧게 캐시하고
// 만료된 스냅샷은 즉시 응답한 뒤 뒤에서 새로 계산한다(쓰기 요청 시 미들웨어가 즉시 무효화).
const ACTIVE_POSITIONS_CACHE_TTL_MS = 5_000;
const ACTIVE_POSITIONS_STALE_SERVE_MS = 20_000;
type ActivePositionsBody = {
  ok: true; userId: string; readOnly: true; orderRequests: 0; cancelRequests: 0;
  count: number; items: ReturnType<typeof activeAutomaticPositions>; observedAt: string;
};
const activePositionsCache = new Map<string, {
  at: number;
  body: ActivePositionsBody | null;
  inFlight: Promise<ActivePositionsBody> | null;
}>();

async function computeActivePositions(userId: string, repository: TradingRepository): Promise<ActivePositionsBody> {
  const existing = activePositionsCache.get(userId);
  if (existing?.inFlight) return existing.inFlight;
  const task = (async (): Promise<ActivePositionsBody> => {
    const [plans, orders] = await Promise.all([
      repository.listPlans(userId), repository.listOrders(userId),
    ]);
    const items = activeAutomaticPositions(plans, orders);
    return {
      ok: true, userId, readOnly: true, orderRequests: 0, cancelRequests: 0,
      count: items.length, items,
      observedAt: new Date().toISOString(),
    };
  })();
  activePositionsCache.set(userId, { at: existing?.at ?? 0, body: existing?.body ?? null, inFlight: task });
  try {
    const body = await task;
    activePositionsCache.set(userId, { at: Date.now(), body, inFlight: null });
    return body;
  } catch (error) {
    activePositionsCache.set(userId, { at: existing?.at ?? 0, body: existing?.body ?? null, inFlight: null });
    throw error;
  }
}

/**
 * 차트 마커: 로그인 회원의 "실거래 자동매매" 체결만 돌려준다.
 * - accountMode==='live' && executionMode==='automatic' 인 체결만 포함(모의·수동 제외).
 * - 진입/청산 구분, 평단(averageFillPrice), 수량, 레버리지를 담는다.
 * - 읽기 전용이며 주문·취소를 만들지 않는다.
 */
router.get('/chart-trades', async (req: AuthenticatedRequest, res) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  try {
    const { userId, repository } = context(req);
    const requested = Number.parseInt(String(req.query.limit ?? '100'), 10);
    const limit = Math.min(200, Math.max(1, Number.isFinite(requested) ? requested : 100));
    const [plans, orders] = await Promise.all([
      repository.listPlans(userId).catch(() => []),
      repository.listOrders(userId).catch(() => []),
    ]);
    const planById = new Map((plans as any[]).map((plan) => [plan.id, plan]));
    const trades: Array<{
      id: string; at: string; symbol: string; action: 'entry' | 'exit';
      side: 'long' | 'short' | null; price: number; quantity: number; leverage: number | null;
    }> = [];
    for (const order of orders as any[]) {
      const plan = planById.get(order.planId);
      if (!plan) continue;
      if (plan.accountMode !== 'live' || plan.executionMode !== 'automatic') continue;
      if (!['FILLED', 'PARTIALLY_FILLED', 'CANCELED', 'CANCELLED', 'EXPIRED'].includes(String(order.state))) continue;
      const filled = Number(order.filledQuantity);
      const price = Number(order.averageFillPrice);
      if (!Number.isFinite(filled) || filled <= 1e-12) continue;
      if (!Number.isFinite(price) || price <= 0) continue;
      const rawSide = String(plan.side ?? '').toLowerCase();
      const reduceOnly = plan.reduceOnly === true;
      trades.push({
        id: String(order.id),
        at: String(order.updatedAt ?? order.createdAt ?? new Date().toISOString()),
        symbol: String(plan.symbol ?? '').toUpperCase(),
        action: reduceOnly ? 'exit' : 'entry',
        side: reduceOnly ? null : (rawSide === 'long' || rawSide === 'buy' ? 'long' : 'short'),
        price,
        quantity: filled,
        leverage: Number.isInteger(plan.leverage) ? plan.leverage : null,
      });
    }
    trades.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    return res.json({
      ok: true, readOnly: true, orderSubmitted: false, cancelRequests: 0,
      count: trades.length, trades: trades.slice(-limit),
    });
  } catch (error) { return errorResponse(res, error); }
});

router.get('/active-positions', async (req: AuthenticatedRequest, res) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  try {
    const { userId, repository } = context(req);
    if (!repositoryFactoryForTests) {
      const hit = activePositionsCache.get(userId);
      const age = hit?.at ? Date.now() - hit.at : Number.POSITIVE_INFINITY;
      if (hit?.body && age < ACTIVE_POSITIONS_CACHE_TTL_MS) return res.json(hit.body);
      if (hit?.body && age < ACTIVE_POSITIONS_STALE_SERVE_MS) {
        void computeActivePositions(userId, repository).catch(() => undefined);
        return res.json({ ...hit.body, servedFromCache: true });
      }
      const body = await computeActivePositions(userId, repository);
      return res.json(body);
    }
    const body = await computeActivePositions(userId, repository);
    return res.json(body);
  } catch (error) { return errorResponse(res, error); }
});

router.post('/admin/emergency-stop', requireAdmin, async (req: AuthenticatedRequest, res) => {
  try {
    const { userId, repository } = context(req);
    if (typeof req.body?.stopped !== 'boolean') throw new Error('EMERGENCY_STOP_VALUE_REQUIRED');
    const expectedConfirmation = req.body.stopped ? 'STOP_ALL_TRADING' : 'RESUME_NEW_ORDER_EVALUATION';
    if (req.body?.confirmation !== expectedConfirmation) {
      return res.status(409).json({ ok: false, error: 'GLOBAL_EMERGENCY_STOP_CONFIRMATION_REQUIRED' });
    }
    await repository.setGlobalEmergencyStop(req.body.stopped, userId);
    const environmentGlobalStop = process.env.TRADING_EMERGENCY_STOP === 'true';
    // A global stop also cancels every member's open ENTRY orders (each
    // through that member's own hard-scoped repository). Protective exits
    // stay. Resuming new-order evaluation cancels nothing.
    const cancellation = emptyEntryOrderCancellation();
    let membersWithOpenOrders = 0;
    if (req.body.stopped) {
      let memberIds: string[];
      try {
        memberIds = repository.listOpenOrderUserIds ? await repository.listOpenOrderUserIds() : [userId];
      } catch {
        memberIds = [userId];
        cancellation.entryOrderCancelFailures += 1;
      }
      membersWithOpenOrders = memberIds.length;
      for (const memberId of memberIds) {
        try {
          const memberRepository = memberId === userId ? repository
            : repositoryFactoryForTests ? repositoryFactoryForTests(memberId)
              : createServiceRoleTradingRepository(memberId);
          await cancelOpenEntryOrders(memberRepository, memberId, cancellation);
        } catch {
          cancellation.entryOrderCancelFailures += 1;
        }
      }
    }
    return res.json({
      ok: true,
      persistentGlobalEmergencyStopped: req.body.stopped,
      effectiveGlobalEmergencyStopped: req.body.stopped || environmentGlobalStop,
      automaticTradingEnabledByThisRequest: false,
      existingOrdersCanceled: req.body.stopped
        && cancellation.entryOrderCancelFailures === 0 && cancellation.entryOrderCancelsPending === 0,
      membersWithOpenOrders,
      ...cancellation,
    });
  } catch (error) { return errorResponse(res, error); }
});

router.post('/positions/exit-preview', async (req: AuthenticatedRequest, res) => {
  const userId = req.member?.id ?? '';
  const accessToken = req.accessToken ?? '';
  if (!userId || !accessToken) return res.status(401).json({ ok: false, error: 'LOGIN_REQUIRED' });
  if (req.body?.confirmed !== true) {
    return res.status(409).json({
      ok: false,
      error: 'EXPLICIT_EXIT_PREVIEW_CONFIRMATION_REQUIRED',
      orderSubmitted: false,
      orderCanceled: false,
      orderAmended: false,
      privateTradingMutationSent: false,
    });
  }

  let provider: AccountProvider;
  let market: string;
  let symbol: string;
  let percent: number;
  try {
    provider = exitPreviewProvider(req.body?.provider);
    market = String(req.body?.market ?? '').trim().toUpperCase();
    symbol = String(req.body?.symbol ?? '').trim().toUpperCase();
    percent = Number(req.body?.percent);
    if (!['KR', 'US', 'UPBIT', 'BITGET'].includes(market)) throw new Error('EXIT_PREVIEW_MARKET_UNSUPPORTED');
    if (!normalizedExitSymbol(symbol)) throw new Error('EXIT_PREVIEW_SYMBOL_REQUIRED');
    if (![25, 50, 75, 100].includes(percent)) throw new Error('EXIT_PREVIEW_PERCENT_UNSUPPORTED');
    if ((market === 'UPBIT' && provider !== 'upbit')
      || (market === 'BITGET' && provider !== 'bitget')
      || ((market === 'KR' || market === 'US') && provider !== 'toss' && provider !== 'kiwoom')) {
      throw new Error('EXIT_PREVIEW_PROVIDER_MARKET_MISMATCH');
    }
  } catch (error) {
    return errorResponse(res, error);
  }

  const readers = exitPreviewReadersFactoryForTests?.() ?? createVaultBackedAccountReaders();
  const reader = readers[provider];
  if (!reader) return res.status(503).json({ ok: false, error: 'EXIT_PREVIEW_READER_UNAVAILABLE' });
  const { repository } = context(req);

  const controller = new AbortController();
  const abort = () => controller.abort(new Error('EXIT_PREVIEW_ABORTED'));
  req.once('aborted', abort);
  res.once('close', abort);
  try {
    const [snapshot, connection] = await Promise.all([
      reader({ userId, accessToken }, controller.signal),
      repository.getConnection(userId, provider as TradingExchange),
    ]);
    if (controller.signal.aborted || res.writableEnded) return undefined;
    if (snapshot.readOnly !== true
      || snapshot.connected !== true
      || snapshot.stale === true
      || snapshot.orderRequests !== 0
      || snapshot.cancelRequests !== 0
      || snapshot.amendRequests !== 0
      || snapshot.transferRequests !== 0
      || snapshot.withdrawalRequests !== 0
      || snapshot.liveTradingEnabled !== false
      || snapshot.autoTradingEnabled !== false) {
      return res.status(409).json({
        ok: false,
        error: snapshot.errorCode ?? 'EXIT_PREVIEW_ACCOUNT_SNAPSHOT_NOT_FRESH',
        orderSubmitted: false,
        orderCanceled: false,
        orderAmended: false,
        privateTradingMutationSent: false,
      });
    }
    const matches = (snapshot.positions ?? []).filter((position) => exitPositionMatches(position, market, symbol));
    if (matches.length !== 1) {
      return res.status(409).json({
        ok: false,
        error: matches.length > 1 ? 'EXIT_PREVIEW_POSITION_AMBIGUOUS' : 'EXIT_PREVIEW_POSITION_NOT_FOUND',
        orderSubmitted: false,
        orderCanceled: false,
        orderAmended: false,
        privateTradingMutationSent: false,
      });
    }
    const position = matches[0]!;
    const quantities = exitPreviewQuantity(position, percent, market, provider);
    const side = exitPreviewSide(provider, position);
    const issuedAt = new Date().toISOString();
    const expiresAt = new Date(Date.parse(issuedAt) + EXIT_DRAFT_TTL_MS).toISOString();
    const draftId = exitDraftIdentity({
      userId,
      provider,
      market,
      symbol,
      percent,
      positionQuantity: position.quantity,
      availableQuantity: quantities.availableQuantity,
      exitQuantity: quantities.exitQuantity,
      checkedAt: snapshot.checkedAt,
      issuedAt,
    });
    return res.json({
      ok: true,
      preview: {
        schemaVersion: 'manual-exit-draft-v1',
        state: 'SERVER_VERIFIED_DRAFT',
        draftId,
        issuedAt,
        expiresAt,
        provider,
        market,
        symbol,
        percent,
        positionSide: position.side ?? null,
        positionQuantity: position.quantity,
        availableQuantity: quantities.availableQuantity,
        exitQuantity: quantities.exitQuantity,
        quantityRule: quantities.integerOnly ? 'INTEGER_ONLY' : 'FRACTIONAL_ALLOWED',
        side,
        reduceOnly: true,
        checkedAt: snapshot.checkedAt,
        stale: false,
        requiresFinalRiskRecheck: true,
        requiresExplicitApproval: true,
        executionAuthority: 'NONE',
      },
      privateAccountReadPerformed: true,
      orderSubmitted: false,
      orderCanceled: false,
      orderAmended: false,
      privateTradingMutationSent: false,
      executionAuthority: 'NONE',
      executionReadiness: liveExecutionReadinessForConnection(
        provider as TradingExchange,
        connection,
        credentialConfigurationStatus().encryptionConfigured,
      ),
    });
  } catch (error) {
    if (controller.signal.aborted || res.writableEnded) return undefined;
    return errorResponse(res, error);
  } finally {
    req.removeListener('aborted', abort);
    res.removeListener('close', abort);
  }
});

router.post('/positions/exit-plan', async (req: AuthenticatedRequest, res) => {
  const userId = req.member?.id ?? '';
  const accessToken = req.accessToken ?? '';
  if (!userId || !accessToken) return res.status(401).json({ ok: false, error: 'LOGIN_REQUIRED' });
  if (req.body?.confirmed !== true) {
    return res.status(409).json({
      ok: false,
      error: 'EXPLICIT_EXIT_PLAN_CONFIRMATION_REQUIRED',
      planPrepared: false,
      financialMutationPerformed: false,
      orderSubmitted: false,
      privateTradingMutationSent: false,
    });
  }

  let provider: AccountProvider;
  let market: string;
  let symbol: string;
  let percent: number;
  let exitDraftId: string;
  let draftIssuedAt: string;
  let draftExpiresAt: string;
  let expectedPositionQuantity: number | null;
  let expectedAvailableQuantity: number;
  let expectedExitQuantity: number;
  let expectedSide: 'buy' | 'sell';
  let sourceCheckedAt: string;

  try {
    provider = exitPreviewProvider(req.body?.provider);
    market = String(req.body?.market ?? '').trim().toUpperCase();
    symbol = String(req.body?.symbol ?? '').trim().toUpperCase();
    percent = Number(req.body?.percent);
    exitDraftId = String(req.body?.draftId ?? '').trim().toLowerCase();
    draftIssuedAt = String(req.body?.draftIssuedAt ?? '').trim();
    draftExpiresAt = String(req.body?.draftExpiresAt ?? '').trim();
    expectedPositionQuantity = req.body?.positionQuantity == null ? null : Number(req.body.positionQuantity);
    expectedAvailableQuantity = Number(req.body?.availableQuantity);
    expectedExitQuantity = Number(req.body?.exitQuantity);
    expectedSide = String(req.body?.side ?? '').trim().toLowerCase() as 'buy' | 'sell';
    sourceCheckedAt = String(req.body?.sourceCheckedAt ?? '').trim();

    if (!['KR', 'US', 'UPBIT', 'BITGET'].includes(market)) throw new Error('EXIT_PLAN_MARKET_UNSUPPORTED');
    if (!normalizedExitSymbol(symbol)) throw new Error('EXIT_PLAN_SYMBOL_REQUIRED');
    if (![25, 50, 75, 100].includes(percent)) throw new Error('EXIT_PLAN_PERCENT_UNSUPPORTED');
    if (!/^[a-f0-9]{64}$/.test(exitDraftId)) throw new Error('EXIT_PLAN_DRAFT_ID_INVALID');
    if (!Number.isFinite(Date.parse(draftIssuedAt)) || !Number.isFinite(Date.parse(draftExpiresAt))) {
      throw new Error('EXIT_PLAN_DRAFT_TIMESTAMP_INVALID');
    }
    if (Date.parse(draftExpiresAt) <= Date.now()) throw new Error('EXIT_PLAN_DRAFT_EXPIRED');
    if (Date.parse(draftIssuedAt) > Date.now() + 5_000 || Date.parse(draftExpiresAt) <= Date.parse(draftIssuedAt)) {
      throw new Error('EXIT_PLAN_DRAFT_TIMESTAMP_INVALID');
    }
    if (expectedPositionQuantity != null
      && (!Number.isFinite(expectedPositionQuantity) || expectedPositionQuantity <= 0)) {
      throw new Error('EXIT_PLAN_POSITION_QUANTITY_INVALID');
    }
    if (!Number.isFinite(expectedAvailableQuantity) || expectedAvailableQuantity <= 0) {
      throw new Error('EXIT_PLAN_AVAILABLE_QUANTITY_INVALID');
    }
    if (!Number.isFinite(expectedExitQuantity) || expectedExitQuantity <= 0) {
      throw new Error('EXIT_PLAN_EXIT_QUANTITY_INVALID');
    }
    if (expectedSide !== 'buy' && expectedSide !== 'sell') throw new Error('EXIT_PLAN_SIDE_INVALID');
    if (!Number.isFinite(Date.parse(sourceCheckedAt))) throw new Error('EXIT_PLAN_SOURCE_TIMESTAMP_INVALID');
    if ((market === 'UPBIT' && provider !== 'upbit')
      || (market === 'BITGET' && provider !== 'bitget')
      || ((market === 'KR' || market === 'US') && provider !== 'toss' && provider !== 'kiwoom')) {
      throw new Error('EXIT_PLAN_PROVIDER_MARKET_MISMATCH');
    }

    const claimedDraftId = exitDraftIdentity({
      userId,
      provider,
      market,
      symbol,
      percent,
      positionQuantity: expectedPositionQuantity,
      availableQuantity: expectedAvailableQuantity,
      exitQuantity: expectedExitQuantity,
      checkedAt: sourceCheckedAt,
      issuedAt: draftIssuedAt,
    });
    if (claimedDraftId !== exitDraftId) throw new Error('EXIT_PLAN_DRAFT_ID_MISMATCH');
  } catch (error) {
    return errorResponse(res, error);
  }

  const readers = exitPreviewReadersFactoryForTests?.() ?? createVaultBackedAccountReaders();
  const reader = readers[provider];
  if (!reader) return res.status(503).json({ ok: false, error: 'EXIT_PLAN_READER_UNAVAILABLE' });
  const { repository } = context(req);
  const controller = new AbortController();
  const abort = () => controller.abort(new Error('EXIT_PLAN_ABORTED'));
  req.once('aborted', abort);
  res.once('close', abort);

  try {
    const [snapshot, connection] = await Promise.all([
      reader({ userId, accessToken }, controller.signal),
      repository.getConnection(userId, provider as TradingExchange),
    ]);
    if (controller.signal.aborted || res.writableEnded) return undefined;
    if (snapshot.readOnly !== true
      || snapshot.connected !== true
      || snapshot.stale === true
      || snapshot.orderRequests !== 0
      || snapshot.cancelRequests !== 0
      || snapshot.amendRequests !== 0
      || snapshot.transferRequests !== 0
      || snapshot.withdrawalRequests !== 0
      || snapshot.liveTradingEnabled !== false
      || snapshot.autoTradingEnabled !== false) {
      return res.status(409).json({
        ok: false,
        error: snapshot.errorCode ?? 'EXIT_PLAN_ACCOUNT_SNAPSHOT_NOT_FRESH',
        planPrepared: false,
        financialMutationPerformed: false,
        orderSubmitted: false,
        privateTradingMutationSent: false,
      });
    }

    const matches = (snapshot.positions ?? []).filter((position) => exitPositionMatches(position, market, symbol));
    if (matches.length !== 1) {
      return res.status(409).json({
        ok: false,
        error: matches.length > 1 ? 'EXIT_PLAN_POSITION_AMBIGUOUS' : 'EXIT_PLAN_POSITION_NOT_FOUND',
        planPrepared: false,
        financialMutationPerformed: false,
        orderSubmitted: false,
        privateTradingMutationSent: false,
      });
    }

    const position = matches[0]!;
    const quantities = exitPreviewQuantity(position, percent, market, provider);
    const side = exitPreviewSide(provider, position);
    const currentPositionQuantity = position.quantity == null ? null : Number(position.quantity);
    const positionChanged = currentPositionQuantity !== expectedPositionQuantity
      || quantities.availableQuantity !== expectedAvailableQuantity
      || quantities.exitQuantity !== expectedExitQuantity
      || side !== expectedSide;
    if (positionChanged) {
      return res.status(409).json({
        ok: false,
        error: 'EXIT_PLAN_DRAFT_STALE_OR_POSITION_CHANGED',
        planPrepared: false,
        financialMutationPerformed: false,
        orderSubmitted: false,
        privateTradingMutationSent: false,
      });
    }

    const executionReadiness = liveExecutionReadinessForConnection(
      provider as TradingExchange,
      connection,
      credentialConfigurationStatus().encryptionConfigured,
    );
    const issuedAt = new Date().toISOString();
    const expiresAt = new Date(Date.parse(issuedAt) + EXIT_PLAN_TTL_MS).toISOString();
    const planId = exitPlanIdentity({
      userId,
      exitDraftId,
      provider,
      market,
      symbol,
      percent,
      positionQuantity: currentPositionQuantity,
      availableQuantity: quantities.availableQuantity,
      exitQuantity: quantities.exitQuantity,
      side,
      sourceCheckedAt: snapshot.checkedAt,
      issuedAt,
      expiresAt,
    });

    return res.json({
      ok: true,
      canonicalExitPlan: {
        schemaVersion: 'ai-chart-canonical-exit-plan-v2',
        state: 'SERVER_VERIFIED_PLAN',
        planId,
        exitDraftId,
        provider,
        market,
        symbol: normalizedExitSymbol(symbol),
        accountMode: 'live',
        orderType: 'market',
        side,
        quantity: quantities.exitQuantity,
        percent,
        positionQuantity: currentPositionQuantity,
        availableQuantity: quantities.availableQuantity,
        quantityRule: quantities.integerOnly ? 'INTEGER_ONLY' : 'FRACTIONAL_ALLOWED',
        reduceOnly: true,
        sourceCheckedAt: snapshot.checkedAt,
        issuedAt,
        expiresAt,
        approvalEligible: executionReadiness.readyForManualExitEvaluation,
        blockers: executionReadiness.blockers,
        requiresFreshAccountRecheckAtApproval: true,
        requiresOrderTimeRiskRecheck: true,
        requiresExplicitApproval: true,
        nextOwner: 'CANONICAL_EXIT_APPROVAL_OWNER',
        executionAuthority: 'NONE',
        orderSubmissionPerformed: false,
        financialMutationPerformed: false,
      },
      executionReadiness,
      planPrepared: true,
      privateAccountReadPerformed: true,
      financialMutationPerformed: false,
      orderSubmitted: false,
      orderCanceled: false,
      orderAmended: false,
      privateTradingMutationSent: false,
      executionAuthority: 'NONE',
    });
  } catch (error) {
    if (controller.signal.aborted || res.writableEnded) return undefined;
    return errorResponse(res, error);
  } finally {
    req.removeListener('aborted', abort);
    res.removeListener('close', abort);
  }
});


router.post('/positions/exit-approval', async (req: AuthenticatedRequest, res) => {
  const userId = req.member?.id ?? '';
  const accessToken = req.accessToken ?? '';
  if (!userId || !accessToken) return res.status(401).json({ ok: false, error: 'LOGIN_REQUIRED' });
  if (req.body?.confirmed !== true) {
    return res.status(409).json({
      ok: false,
      error: 'EXPLICIT_EXIT_APPROVAL_REQUIRED',
      explicitApprovalConfirmed: false,
      financialMutationPerformed: false,
      orderSubmitted: false,
      privateTradingMutationSent: false,
      executionAuthority: 'NONE',
    });
  }

  let provider: AccountProvider;
  let market: string;
  let symbol: string;
  let percent: number;
  let planId: string;
  let exitDraftId: string;
  let expectedPositionQuantity: number | null;
  let expectedAvailableQuantity: number;
  let expectedExitQuantity: number;
  let expectedSide: 'buy' | 'sell';
  let sourceCheckedAt: string;
  let planIssuedAt: string;
  let planExpiresAt: string;

  try {
    provider = exitPreviewProvider(req.body?.provider);
    market = String(req.body?.market ?? '').trim().toUpperCase();
    symbol = String(req.body?.symbol ?? '').trim().toUpperCase();
    percent = Number(req.body?.percent);
    planId = String(req.body?.planId ?? '').trim().toLowerCase();
    exitDraftId = String(req.body?.exitDraftId ?? '').trim().toLowerCase();
    expectedPositionQuantity = req.body?.positionQuantity == null ? null : Number(req.body.positionQuantity);
    expectedAvailableQuantity = Number(req.body?.availableQuantity);
    expectedExitQuantity = Number(req.body?.quantity);
    expectedSide = String(req.body?.side ?? '').trim().toLowerCase() as 'buy' | 'sell';
    sourceCheckedAt = String(req.body?.sourceCheckedAt ?? '').trim();
    planIssuedAt = String(req.body?.planIssuedAt ?? '').trim();
    planExpiresAt = String(req.body?.planExpiresAt ?? '').trim();

    if (!['KR', 'US', 'UPBIT', 'BITGET'].includes(market)) throw new Error('EXIT_APPROVAL_MARKET_UNSUPPORTED');
    if (!normalizedExitSymbol(symbol)) throw new Error('EXIT_APPROVAL_SYMBOL_REQUIRED');
    if (![25, 50, 75, 100].includes(percent)) throw new Error('EXIT_APPROVAL_PERCENT_UNSUPPORTED');
    if (!/^[a-f0-9]{64}$/.test(planId)) throw new Error('EXIT_APPROVAL_PLAN_ID_INVALID');
    if (!/^[a-f0-9]{64}$/.test(exitDraftId)) throw new Error('EXIT_APPROVAL_DRAFT_ID_INVALID');
    if (expectedPositionQuantity != null
      && (!Number.isFinite(expectedPositionQuantity) || expectedPositionQuantity <= 0)) {
      throw new Error('EXIT_APPROVAL_POSITION_QUANTITY_INVALID');
    }
    if (!Number.isFinite(expectedAvailableQuantity) || expectedAvailableQuantity <= 0) {
      throw new Error('EXIT_APPROVAL_AVAILABLE_QUANTITY_INVALID');
    }
    if (!Number.isFinite(expectedExitQuantity) || expectedExitQuantity <= 0) {
      throw new Error('EXIT_APPROVAL_EXIT_QUANTITY_INVALID');
    }
    if (expectedSide !== 'buy' && expectedSide !== 'sell') throw new Error('EXIT_APPROVAL_SIDE_INVALID');
    if (!Number.isFinite(Date.parse(sourceCheckedAt))) throw new Error('EXIT_APPROVAL_SOURCE_TIMESTAMP_INVALID');
    if (!Number.isFinite(Date.parse(planIssuedAt)) || !Number.isFinite(Date.parse(planExpiresAt))) {
      throw new Error('EXIT_APPROVAL_PLAN_TIMESTAMP_INVALID');
    }
    if (Date.parse(planIssuedAt) > Date.now() + 5_000 || Date.parse(planExpiresAt) <= Date.parse(planIssuedAt)) {
      throw new Error('EXIT_APPROVAL_PLAN_TIMESTAMP_INVALID');
    }
    if (Date.parse(planExpiresAt) <= Date.now()) throw new Error('EXIT_APPROVAL_PLAN_EXPIRED');
    if ((market === 'UPBIT' && provider !== 'upbit')
      || (market === 'BITGET' && provider !== 'bitget')
      || ((market === 'KR' || market === 'US') && provider !== 'toss' && provider !== 'kiwoom')) {
      throw new Error('EXIT_APPROVAL_PROVIDER_MARKET_MISMATCH');
    }

    const claimedPlanId = exitPlanIdentity({
      userId,
      exitDraftId,
      provider,
      market,
      symbol,
      percent,
      positionQuantity: expectedPositionQuantity,
      availableQuantity: expectedAvailableQuantity,
      exitQuantity: expectedExitQuantity,
      side: expectedSide,
      sourceCheckedAt,
      issuedAt: planIssuedAt,
      expiresAt: planExpiresAt,
    });
    if (claimedPlanId !== planId) throw new Error('EXIT_APPROVAL_PLAN_ID_MISMATCH');
  } catch (error) {
    return errorResponse(res, error);
  }

  const readers = exitPreviewReadersFactoryForTests?.() ?? createVaultBackedAccountReaders();
  const reader = readers[provider];
  if (!reader) return res.status(503).json({ ok: false, error: 'EXIT_APPROVAL_READER_UNAVAILABLE' });
  const { repository } = context(req);
  const controller = new AbortController();
  const abort = () => controller.abort(new Error('EXIT_APPROVAL_ABORTED'));
  req.once('aborted', abort);
  res.once('close', abort);

  try {
    const [snapshot, connection] = await Promise.all([
      reader({ userId, accessToken }, controller.signal),
      repository.getConnection(userId, provider as TradingExchange),
    ]);
    if (controller.signal.aborted || res.writableEnded) return undefined;
    if (snapshot.readOnly !== true
      || snapshot.connected !== true
      || snapshot.stale === true
      || snapshot.orderRequests !== 0
      || snapshot.cancelRequests !== 0
      || snapshot.amendRequests !== 0
      || snapshot.transferRequests !== 0
      || snapshot.withdrawalRequests !== 0
      || snapshot.liveTradingEnabled !== false
      || snapshot.autoTradingEnabled !== false) {
      return res.status(409).json({
        ok: false,
        error: snapshot.errorCode ?? 'EXIT_APPROVAL_ACCOUNT_SNAPSHOT_NOT_FRESH',
        explicitApprovalConfirmed: false,
        privateAccountReadPerformed: true,
        financialMutationPerformed: false,
        orderSubmitted: false,
        privateTradingMutationSent: false,
        executionAuthority: 'NONE',
      });
    }

    const matches = (snapshot.positions ?? []).filter((position) => exitPositionMatches(position, market, symbol));
    if (matches.length !== 1) {
      return res.status(409).json({
        ok: false,
        error: matches.length > 1 ? 'EXIT_APPROVAL_POSITION_AMBIGUOUS' : 'EXIT_APPROVAL_POSITION_NOT_FOUND',
        explicitApprovalConfirmed: false,
        privateAccountReadPerformed: true,
        financialMutationPerformed: false,
        orderSubmitted: false,
        privateTradingMutationSent: false,
        executionAuthority: 'NONE',
      });
    }

    const position = matches[0]!;
    const quantities = exitPreviewQuantity(position, percent, market, provider);
    const side = exitPreviewSide(provider, position);
    const currentPositionQuantity = position.quantity == null ? null : Number(position.quantity);
    if (currentPositionQuantity !== expectedPositionQuantity
      || quantities.availableQuantity !== expectedAvailableQuantity
      || quantities.exitQuantity !== expectedExitQuantity
      || side !== expectedSide) {
      return res.status(409).json({
        ok: false,
        error: 'EXIT_APPROVAL_PLAN_STALE_OR_POSITION_CHANGED',
        explicitApprovalConfirmed: false,
        privateAccountReadPerformed: true,
        financialMutationPerformed: false,
        orderSubmitted: false,
        privateTradingMutationSent: false,
        executionAuthority: 'NONE',
      });
    }

    const executionReadiness = liveExecutionReadinessForConnection(
      provider as TradingExchange,
      connection,
      credentialConfigurationStatus().encryptionConfigured,
    );
    if (!executionReadiness.readyForManualExitEvaluation) {
      return res.status(409).json({
        ok: false,
        error: 'EXIT_APPROVAL_BLOCKED',
        blockers: executionReadiness.blockers,
        executionReadiness,
        explicitApprovalConfirmed: false,
        privateAccountReadPerformed: true,
        financialMutationPerformed: false,
        orderSubmitted: false,
        privateTradingMutationSent: false,
        executionAuthority: 'NONE',
      });
    }

    const approvedAt = new Date().toISOString();
    const expiresAt = new Date(Date.parse(approvedAt) + EXIT_APPROVAL_INTENT_TTL_MS).toISOString();
    const approvalIntentId = exitApprovalIntentIdentity({
      userId,
      planId,
      exitDraftId,
      provider,
      market,
      symbol,
      percent,
      positionQuantity: currentPositionQuantity,
      availableQuantity: quantities.availableQuantity,
      exitQuantity: quantities.exitQuantity,
      side,
      planSourceCheckedAt: sourceCheckedAt,
      approvalCheckedAt: snapshot.checkedAt,
      approvedAt,
      expiresAt,
    });

    return res.json({
      ok: true,
      canonicalExitApproval: {
        schemaVersion: 'ai-chart-exit-approval-intent-v1',
        state: 'EXPLICITLY_CONFIRMED_NON_EXECUTING_INTENT',
        approvalIntentId,
        planId,
        exitDraftId,
        provider,
        market,
        symbol: normalizedExitSymbol(symbol),
        accountMode: 'live',
        orderType: 'market',
        side,
        quantity: quantities.exitQuantity,
        percent,
        positionQuantity: currentPositionQuantity,
        availableQuantity: quantities.availableQuantity,
        quantityRule: quantities.integerOnly ? 'INTEGER_ONLY' : 'FRACTIONAL_ALLOWED',
        reduceOnly: true,
        sourcePlanCheckedAt: sourceCheckedAt,
        approvalCheckedAt: snapshot.checkedAt,
        approvedAt,
        expiresAt,
        explicitApprovalConfirmed: true,
        orderTimeRiskRecheckRequired: true,
        nextOwner: 'CANONICAL_EXIT_ORDER_TIME_RISK_OWNER',
        executionAuthority: 'NONE',
        executable: false,
        orderSubmissionPerformed: false,
        financialMutationPerformed: false,
      },
      executionReadiness,
      explicitApprovalConfirmed: true,
      privateAccountReadPerformed: true,
      financialMutationPerformed: false,
      orderSubmitted: false,
      orderCanceled: false,
      orderAmended: false,
      privateTradingMutationSent: false,
      executionAuthority: 'NONE',
    });
  } catch (error) {
    if (controller.signal.aborted || res.writableEnded) return undefined;
    return errorResponse(res, error);
  } finally {
    req.removeListener('aborted', abort);
    res.removeListener('close', abort);
  }
});


router.post('/positions/exit-risk', async (req: AuthenticatedRequest, res) => {
  const userId = req.member?.id ?? '';
  const accessToken = req.accessToken ?? '';
  if (!userId || !accessToken) return res.status(401).json({ ok: false, error: 'LOGIN_REQUIRED' });
  if (req.body?.confirmed !== true) {
    return res.status(409).json({
      ok: false,
      error: 'EXPLICIT_EXIT_RISK_RECHECK_REQUIRED',
      riskChecked: false,
      financialMutationPerformed: false,
      orderSubmitted: false,
      privateTradingMutationSent: false,
      executionAuthority: 'NONE',
    });
  }

  let provider: AccountProvider;
  let market: string;
  let symbol: string;
  let percent: number;
  let approvalIntentId: string;
  let planId: string;
  let exitDraftId: string;
  let expectedPositionQuantity: number | null;
  let expectedAvailableQuantity: number;
  let expectedExitQuantity: number;
  let expectedSide: 'buy' | 'sell';
  let planSourceCheckedAt: string;
  let approvalCheckedAt: string;
  let approvedAt: string;
  let approvalExpiresAt: string;

  try {
    provider = exitPreviewProvider(req.body?.provider);
    market = String(req.body?.market ?? '').trim().toUpperCase();
    symbol = String(req.body?.symbol ?? '').trim().toUpperCase();
    percent = Number(req.body?.percent);
    approvalIntentId = String(req.body?.approvalIntentId ?? '').trim().toLowerCase();
    planId = String(req.body?.planId ?? '').trim().toLowerCase();
    exitDraftId = String(req.body?.exitDraftId ?? '').trim().toLowerCase();
    expectedPositionQuantity = req.body?.positionQuantity == null ? null : Number(req.body.positionQuantity);
    expectedAvailableQuantity = Number(req.body?.availableQuantity);
    expectedExitQuantity = Number(req.body?.quantity);
    expectedSide = String(req.body?.side ?? '').trim().toLowerCase() as 'buy' | 'sell';
    planSourceCheckedAt = String(req.body?.planSourceCheckedAt ?? '').trim();
    approvalCheckedAt = String(req.body?.approvalCheckedAt ?? '').trim();
    approvedAt = String(req.body?.approvedAt ?? '').trim();
    approvalExpiresAt = String(req.body?.approvalExpiresAt ?? '').trim();

    if (!['KR', 'US', 'UPBIT', 'BITGET'].includes(market)) throw new Error('EXIT_RISK_MARKET_UNSUPPORTED');
    if (!normalizedExitSymbol(symbol)) throw new Error('EXIT_RISK_SYMBOL_REQUIRED');
    if (![25, 50, 75, 100].includes(percent)) throw new Error('EXIT_RISK_PERCENT_UNSUPPORTED');
    for (const [value, code] of [
      [approvalIntentId, 'EXIT_RISK_APPROVAL_INTENT_ID_INVALID'],
      [planId, 'EXIT_RISK_PLAN_ID_INVALID'],
      [exitDraftId, 'EXIT_RISK_DRAFT_ID_INVALID'],
    ] as const) {
      if (!/^[a-f0-9]{64}$/.test(value)) throw new Error(code);
    }
    if (expectedPositionQuantity != null
      && (!Number.isFinite(expectedPositionQuantity) || expectedPositionQuantity <= 0)) {
      throw new Error('EXIT_RISK_POSITION_QUANTITY_INVALID');
    }
    if (!Number.isFinite(expectedAvailableQuantity) || expectedAvailableQuantity <= 0) {
      throw new Error('EXIT_RISK_AVAILABLE_QUANTITY_INVALID');
    }
    if (!Number.isFinite(expectedExitQuantity) || expectedExitQuantity <= 0) {
      throw new Error('EXIT_RISK_EXIT_QUANTITY_INVALID');
    }
    if (expectedSide !== 'buy' && expectedSide !== 'sell') throw new Error('EXIT_RISK_SIDE_INVALID');
    for (const value of [planSourceCheckedAt, approvalCheckedAt, approvedAt, approvalExpiresAt]) {
      if (!Number.isFinite(Date.parse(value))) throw new Error('EXIT_RISK_TIMESTAMP_INVALID');
    }
    const now = Date.now();
    if (Date.parse(approvedAt) > now + 5_000
      || Date.parse(approvalExpiresAt) <= Date.parse(approvedAt)
      || Date.parse(approvalExpiresAt) <= now) {
      throw new Error('EXIT_RISK_APPROVAL_INTENT_EXPIRED');
    }
    if ((market === 'UPBIT' && provider !== 'upbit')
      || (market === 'BITGET' && provider !== 'bitget')
      || ((market === 'KR' || market === 'US') && provider !== 'toss' && provider !== 'kiwoom')) {
      throw new Error('EXIT_RISK_PROVIDER_MARKET_MISMATCH');
    }

    const claimedApprovalIntentId = exitApprovalIntentIdentity({
      userId,
      planId,
      exitDraftId,
      provider,
      market,
      symbol,
      percent,
      positionQuantity: expectedPositionQuantity,
      availableQuantity: expectedAvailableQuantity,
      exitQuantity: expectedExitQuantity,
      side: expectedSide,
      planSourceCheckedAt,
      approvalCheckedAt,
      approvedAt,
      expiresAt: approvalExpiresAt,
    });
    if (claimedApprovalIntentId !== approvalIntentId) throw new Error('EXIT_RISK_APPROVAL_INTENT_ID_MISMATCH');
  } catch (error) {
    return errorResponse(res, error);
  }

  const readers = exitPreviewReadersFactoryForTests?.() ?? createVaultBackedAccountReaders();
  const reader = readers[provider];
  if (!reader) return res.status(503).json({ ok: false, error: 'EXIT_RISK_READER_UNAVAILABLE' });
  const { repository } = context(req);
  const controller = new AbortController();
  const abort = () => controller.abort(new Error('EXIT_RISK_ABORTED'));
  req.once('aborted', abort);
  res.once('close', abort);

  try {
    const [snapshot, connection, policy, persistentGlobalStop] = await Promise.all([
      reader({ userId, accessToken }, controller.signal),
      repository.getConnection(userId, provider as TradingExchange),
      repository.getPolicy(userId),
      repository.getGlobalEmergencyStop(),
    ]);
    if (controller.signal.aborted || res.writableEnded) return undefined;
    if (snapshot.readOnly !== true
      || snapshot.connected !== true
      || snapshot.stale === true
      || snapshot.orderRequests !== 0
      || snapshot.cancelRequests !== 0
      || snapshot.amendRequests !== 0
      || snapshot.transferRequests !== 0
      || snapshot.withdrawalRequests !== 0
      || snapshot.liveTradingEnabled !== false
      || snapshot.autoTradingEnabled !== false) {
      return res.status(409).json({
        ok: false,
        error: snapshot.errorCode ?? 'EXIT_RISK_ACCOUNT_SNAPSHOT_NOT_FRESH',
        riskChecked: false,
        privateAccountReadPerformed: true,
        financialMutationPerformed: false,
        orderSubmitted: false,
        privateTradingMutationSent: false,
        executionAuthority: 'NONE',
      });
    }

    const matches = (snapshot.positions ?? []).filter((position) => exitPositionMatches(position, market, symbol));
    if (matches.length !== 1) {
      return res.status(409).json({
        ok: false,
        error: matches.length > 1 ? 'EXIT_RISK_POSITION_AMBIGUOUS' : 'EXIT_RISK_POSITION_NOT_FOUND',
        riskChecked: false,
        privateAccountReadPerformed: true,
        financialMutationPerformed: false,
        orderSubmitted: false,
        privateTradingMutationSent: false,
        executionAuthority: 'NONE',
      });
    }

    const position = matches[0]!;
    const quantities = exitPreviewQuantity(position, percent, market, provider);
    const side = exitPreviewSide(provider, position);
    const currentPositionQuantity = position.quantity == null ? null : Number(position.quantity);
    if (currentPositionQuantity !== expectedPositionQuantity
      || quantities.availableQuantity !== expectedAvailableQuantity
      || quantities.exitQuantity !== expectedExitQuantity
      || side !== expectedSide) {
      return res.status(409).json({
        ok: false,
        error: 'EXIT_RISK_APPROVAL_STALE_OR_POSITION_CHANGED',
        riskChecked: false,
        privateAccountReadPerformed: true,
        financialMutationPerformed: false,
        orderSubmitted: false,
        privateTradingMutationSent: false,
        executionAuthority: 'NONE',
      });
    }

    const blockers: string[] = [];
    const executionReadiness = liveExecutionReadinessForConnection(
      provider as TradingExchange,
      connection,
      credentialConfigurationStatus().encryptionConfigured,
    );
    blockers.push(...executionReadiness.blockers);

    if (policy.emergencyStopped
      || persistentGlobalStop
      || process.env.TRADING_EMERGENCY_STOP === 'true') {
      blockers.push('EXIT_RISK_EMERGENCY_STOP_ACTIVE');
    }

    const checkedAtMs = Date.parse(snapshot.checkedAt);
    const now = Date.now();
    if (!Number.isFinite(checkedAtMs)
      || checkedAtMs > now + 5_000
      || now - checkedAtMs > EXIT_ORDER_TIME_RISK_MAX_ACCOUNT_AGE_MS) {
      blockers.push('EXIT_RISK_ACCOUNT_EVIDENCE_STALE');
    }

    const conflictingOpenOrders = exitOpenOrderConflicts(snapshot.openOrders, market, symbol);
    if (conflictingOpenOrders == null) blockers.push('EXIT_RISK_PROVIDER_OPEN_ORDERS_UNAVAILABLE');
    else if (conflictingOpenOrders > 0) blockers.push('EXIT_RISK_PROVIDER_OPEN_ORDER_PRESENT');

    const uniqueBlockers = [...new Set(blockers)];
    const riskPassed = uniqueBlockers.length === 0;
    const evaluatedAt = new Date().toISOString();
    const expiresAt = new Date(Date.parse(evaluatedAt) + EXIT_ORDER_TIME_RISK_TTL_MS).toISOString();
    const riskIntentId = exitRiskIntentIdentity({
      userId,
      approvalIntentId,
      planId,
      exitDraftId,
      provider,
      market,
      symbol,
      percent,
      positionQuantity: currentPositionQuantity,
      availableQuantity: quantities.availableQuantity,
      exitQuantity: quantities.exitQuantity,
      side,
      approvalCheckedAt,
      riskCheckedAt: snapshot.checkedAt,
      evaluatedAt,
      expiresAt,
      blockers: uniqueBlockers,
    });

    return res.json({
      ok: true,
      canonicalExitRisk: {
        schemaVersion: 'ai-chart-exit-order-time-risk-v1',
        state: riskPassed ? 'PASSED_NON_EXECUTING' : 'BLOCKED_NON_EXECUTING',
        riskIntentId,
        approvalIntentId,
        planId,
        exitDraftId,
        provider,
        market,
        symbol: normalizedExitSymbol(symbol),
        accountMode: 'live',
        orderType: 'market',
        side,
        quantity: quantities.exitQuantity,
        percent,
        positionQuantity: currentPositionQuantity,
        availableQuantity: quantities.availableQuantity,
        reduceOnly: true,
        approvalCheckedAt,
        riskCheckedAt: snapshot.checkedAt,
        evaluatedAt,
        expiresAt,
        providerOpenOrdersChecked: conflictingOpenOrders != null,
        conflictingOpenOrderCount: conflictingOpenOrders,
        blockers: uniqueBlockers,
        riskPassed,
        marketExecutionPreflightRequired: true,
        nextOwner: 'CANONICAL_EXIT_EXECUTION_PREFLIGHT_OWNER',
        executionAuthority: 'NONE',
        executable: false,
        orderSubmissionPerformed: false,
        financialMutationPerformed: false,
      },
      executionReadiness,
      riskChecked: true,
      privateAccountReadPerformed: true,
      financialMutationPerformed: false,
      orderSubmitted: false,
      orderCanceled: false,
      orderAmended: false,
      privateTradingMutationSent: false,
      executionAuthority: 'NONE',
    });
  } catch (error) {
    if (controller.signal.aborted || res.writableEnded) return undefined;
    return errorResponse(res, error);
  } finally {
    req.removeListener('aborted', abort);
    res.removeListener('close', abort);
  }
});

router.post('/positions/exit-preflight', async (req: AuthenticatedRequest, res) => {
  const userId = req.member?.id ?? '';
  const accessToken = req.accessToken ?? '';
  if (!userId || !accessToken) return res.status(401).json({ ok: false, error: 'LOGIN_REQUIRED' });
  if (req.body?.confirmed !== true) {
    return res.status(409).json({
      ok: false,
      error: 'EXPLICIT_EXIT_PREFLIGHT_REQUIRED',
      preflightChecked: false,
      financialMutationPerformed: false,
      orderSubmitted: false,
      privateTradingMutationSent: false,
      executionAuthority: 'NONE',
    });
  }

  let provider: AccountProvider;
  let market: string;
  let symbol: string;
  let percent: number;
  let riskIntentId: string;
  let approvalIntentId: string;
  let planId: string;
  let exitDraftId: string;
  let expectedPositionQuantity: number | null;
  let expectedAvailableQuantity: number;
  let expectedExitQuantity: number;
  let expectedSide: 'buy' | 'sell';
  let approvalCheckedAt: string;
  let riskCheckedAt: string;
  let riskEvaluatedAt: string;
  let riskExpiresAt: string;
  let riskBlockers: string[];

  try {
    provider = exitPreviewProvider(req.body?.provider);
    market = String(req.body?.market ?? '').trim().toUpperCase();
    symbol = String(req.body?.symbol ?? '').trim().toUpperCase();
    percent = Number(req.body?.percent);
    riskIntentId = String(req.body?.riskIntentId ?? '').trim().toLowerCase();
    approvalIntentId = String(req.body?.approvalIntentId ?? '').trim().toLowerCase();
    planId = String(req.body?.planId ?? '').trim().toLowerCase();
    exitDraftId = String(req.body?.exitDraftId ?? '').trim().toLowerCase();
    expectedPositionQuantity = req.body?.positionQuantity == null ? null : Number(req.body.positionQuantity);
    expectedAvailableQuantity = Number(req.body?.availableQuantity);
    expectedExitQuantity = Number(req.body?.quantity);
    expectedSide = String(req.body?.side ?? '').trim().toLowerCase() as 'buy' | 'sell';
    approvalCheckedAt = String(req.body?.approvalCheckedAt ?? '').trim();
    riskCheckedAt = String(req.body?.riskCheckedAt ?? '').trim();
    riskEvaluatedAt = String(req.body?.riskEvaluatedAt ?? '').trim();
    riskExpiresAt = String(req.body?.riskExpiresAt ?? '').trim();
    riskBlockers = Array.isArray(req.body?.riskBlockers)
      ? req.body.riskBlockers.map((value: unknown) => String(value).trim()).filter(Boolean)
      : [];

    if (!['KR', 'US', 'UPBIT', 'BITGET'].includes(market)) throw new Error('EXIT_PREFLIGHT_MARKET_UNSUPPORTED');
    if (!normalizedExitSymbol(symbol)) throw new Error('EXIT_PREFLIGHT_SYMBOL_REQUIRED');
    if (![25, 50, 75, 100].includes(percent)) throw new Error('EXIT_PREFLIGHT_PERCENT_UNSUPPORTED');
    for (const [value, code] of [
      [riskIntentId, 'EXIT_PREFLIGHT_RISK_INTENT_ID_INVALID'],
      [approvalIntentId, 'EXIT_PREFLIGHT_APPROVAL_INTENT_ID_INVALID'],
      [planId, 'EXIT_PREFLIGHT_PLAN_ID_INVALID'],
      [exitDraftId, 'EXIT_PREFLIGHT_DRAFT_ID_INVALID'],
    ] as const) {
      if (!/^[a-f0-9]{64}$/.test(value)) throw new Error(code);
    }
    if (expectedPositionQuantity != null
      && (!Number.isFinite(expectedPositionQuantity) || expectedPositionQuantity <= 0)) {
      throw new Error('EXIT_PREFLIGHT_POSITION_QUANTITY_INVALID');
    }
    if (!Number.isFinite(expectedAvailableQuantity) || expectedAvailableQuantity <= 0) {
      throw new Error('EXIT_PREFLIGHT_AVAILABLE_QUANTITY_INVALID');
    }
    if (!Number.isFinite(expectedExitQuantity) || expectedExitQuantity <= 0) {
      throw new Error('EXIT_PREFLIGHT_EXIT_QUANTITY_INVALID');
    }
    if (expectedSide !== 'buy' && expectedSide !== 'sell') throw new Error('EXIT_PREFLIGHT_SIDE_INVALID');
    for (const value of [approvalCheckedAt, riskCheckedAt, riskEvaluatedAt, riskExpiresAt]) {
      if (!Number.isFinite(Date.parse(value))) throw new Error('EXIT_PREFLIGHT_TIMESTAMP_INVALID');
    }
    const now = Date.now();
    if (Date.parse(riskEvaluatedAt) > now + 5_000
      || Date.parse(riskExpiresAt) <= Date.parse(riskEvaluatedAt)
      || Date.parse(riskExpiresAt) <= now) {
      throw new Error('EXIT_PREFLIGHT_RISK_INTENT_EXPIRED');
    }
    if (riskBlockers.length !== 0 || req.body?.riskPassed !== true) {
      throw new Error('EXIT_PREFLIGHT_PRIOR_RISK_NOT_PASSED');
    }
    if ((market === 'UPBIT' && provider !== 'upbit')
      || (market === 'BITGET' && provider !== 'bitget')
      || ((market === 'KR' || market === 'US') && provider !== 'toss' && provider !== 'kiwoom')) {
      throw new Error('EXIT_PREFLIGHT_PROVIDER_MARKET_MISMATCH');
    }

    const claimedRiskIntentId = exitRiskIntentIdentity({
      userId,
      approvalIntentId,
      planId,
      exitDraftId,
      provider,
      market,
      symbol,
      percent,
      positionQuantity: expectedPositionQuantity,
      availableQuantity: expectedAvailableQuantity,
      exitQuantity: expectedExitQuantity,
      side: expectedSide,
      approvalCheckedAt,
      riskCheckedAt,
      evaluatedAt: riskEvaluatedAt,
      expiresAt: riskExpiresAt,
      blockers: riskBlockers,
    });
    if (claimedRiskIntentId !== riskIntentId) throw new Error('EXIT_PREFLIGHT_RISK_INTENT_ID_MISMATCH');
  } catch (error) {
    return errorResponse(res, error);
  }

  const readers = exitPreviewReadersFactoryForTests?.() ?? createVaultBackedAccountReaders();
  const reader = readers[provider];
  if (!reader) return res.status(503).json({ ok: false, error: 'EXIT_PREFLIGHT_READER_UNAVAILABLE' });
  const { repository } = context(req);
  const controller = new AbortController();
  const abort = () => controller.abort(new Error('EXIT_PREFLIGHT_ABORTED'));
  req.once('aborted', abort);
  res.once('close', abort);

  try {
    const [snapshot, connection, policy, persistentGlobalStop] = await Promise.all([
      reader({ userId, accessToken }, controller.signal),
      repository.getConnection(userId, provider as TradingExchange),
      repository.getPolicy(userId),
      repository.getGlobalEmergencyStop(),
    ]);
    if (controller.signal.aborted || res.writableEnded) return undefined;

    const blockers: string[] = [];
    if (snapshot.readOnly !== true
      || snapshot.connected !== true
      || snapshot.stale === true
      || snapshot.orderRequests !== 0
      || snapshot.cancelRequests !== 0
      || snapshot.amendRequests !== 0
      || snapshot.transferRequests !== 0
      || snapshot.withdrawalRequests !== 0
      || snapshot.liveTradingEnabled !== false
      || snapshot.autoTradingEnabled !== false) {
      blockers.push(snapshot.errorCode ?? 'EXIT_PREFLIGHT_ACCOUNT_SNAPSHOT_NOT_FRESH');
    }

    const matches = (snapshot.positions ?? []).filter((position) => exitPositionMatches(position, market, symbol));
    const position = matches.length === 1 ? matches[0]! : null;
    if (matches.length > 1) blockers.push('EXIT_PREFLIGHT_POSITION_AMBIGUOUS');
    else if (!position) blockers.push('EXIT_PREFLIGHT_POSITION_NOT_FOUND');

    let currentPositionQuantity: number | null = null;
    let quantities: ReturnType<typeof exitPreviewQuantity> | null = null;
    let side: 'buy' | 'sell' = expectedSide;
    let referencePrice: number | null = null;
    if (position) {
      try {
        quantities = exitPreviewQuantity(position, percent, market, provider);
        side = exitPreviewSide(provider, position);
        currentPositionQuantity = position.quantity == null ? null : Number(position.quantity);
        referencePrice = Number(position.currentPrice);
        if (currentPositionQuantity !== expectedPositionQuantity
          || quantities.availableQuantity !== expectedAvailableQuantity
          || quantities.exitQuantity !== expectedExitQuantity
          || side !== expectedSide) {
          blockers.push('EXIT_PREFLIGHT_POSITION_CHANGED');
        }
        if (!Number.isFinite(referencePrice) || Number(referencePrice) <= 0) {
          blockers.push('EXIT_PREFLIGHT_CURRENT_PRICE_UNAVAILABLE');
          referencePrice = null;
        }
      } catch (error) {
        blockers.push(error instanceof Error ? error.message : 'EXIT_PREFLIGHT_POSITION_INVALID');
      }
    }

    const executionReadiness = liveExecutionReadinessForConnection(
      provider as TradingExchange,
      connection,
      credentialConfigurationStatus().encryptionConfigured,
    );
    blockers.push(...executionReadiness.blockers);
    if (policy.emergencyStopped
      || persistentGlobalStop
      || process.env.TRADING_EMERGENCY_STOP === 'true') {
      blockers.push('EXIT_PREFLIGHT_EMERGENCY_STOP_ACTIVE');
    }

    const checkedAtMs = Date.parse(snapshot.checkedAt);
    const now = Date.now();
    if (!Number.isFinite(checkedAtMs)
      || checkedAtMs > now + 5_000
      || now - checkedAtMs > EXIT_EXECUTION_PREFLIGHT_MAX_ACCOUNT_AGE_MS) {
      blockers.push('EXIT_PREFLIGHT_ACCOUNT_EVIDENCE_STALE');
    }

    const conflictingOpenOrders = exitOpenOrderConflicts(snapshot.openOrders, market, symbol);
    if (conflictingOpenOrders == null) blockers.push('EXIT_PREFLIGHT_PROVIDER_OPEN_ORDERS_UNAVAILABLE');
    else if (conflictingOpenOrders > 0) blockers.push('EXIT_PREFLIGHT_PROVIDER_OPEN_ORDER_PRESENT');

    const uniqueBlockers = [...new Set(blockers)];
    const preflightPassed = uniqueBlockers.length === 0 && referencePrice != null && quantities != null && position != null;
    const evaluatedAt = new Date().toISOString();
    const expiresAt = new Date(Date.parse(evaluatedAt) + EXIT_EXECUTION_PREFLIGHT_TTL_MS).toISOString();
    const preflightIntentId = exitExecutionPreflightIdentity({
      userId,
      riskIntentId,
      approvalIntentId,
      planId,
      exitDraftId,
      provider,
      market,
      symbol,
      percent,
      positionQuantity: currentPositionQuantity,
      availableQuantity: quantities?.availableQuantity ?? expectedAvailableQuantity,
      exitQuantity: quantities?.exitQuantity ?? expectedExitQuantity,
      side,
      riskCheckedAt,
      preflightCheckedAt: snapshot.checkedAt,
      referencePrice: referencePrice ?? 0,
      evaluatedAt,
      expiresAt,
      blockers: uniqueBlockers,
    });

    return res.json({
      ok: true,
      canonicalExitPreflight: {
        schemaVersion: 'ai-chart-exit-execution-preflight-v1',
        state: preflightPassed ? 'PASSED_NON_EXECUTING' : 'BLOCKED_NON_EXECUTING',
        preflightIntentId,
        riskIntentId,
        approvalIntentId,
        planId,
        exitDraftId,
        provider,
        market,
        symbol: normalizedExitSymbol(symbol),
        accountMode: 'live',
        orderType: 'market',
        side,
        quantity: quantities?.exitQuantity ?? expectedExitQuantity,
        percent,
        positionQuantity: currentPositionQuantity,
        availableQuantity: quantities?.availableQuantity ?? expectedAvailableQuantity,
        reduceOnly: true,
        referencePrice,
        riskCheckedAt,
        preflightCheckedAt: snapshot.checkedAt,
        evaluatedAt,
        expiresAt,
        providerOpenOrdersChecked: conflictingOpenOrders != null,
        conflictingOpenOrderCount: conflictingOpenOrders,
        blockers: uniqueBlockers,
        preflightPassed,
        finalProviderOrderbookRiskRequired: true,
        nextOwner: 'CANONICAL_EXIT_EXECUTION_OWNER',
        executionAuthority: 'NONE',
        executable: false,
        orderSubmissionPerformed: false,
        financialMutationPerformed: false,
      },
      executionReadiness,
      preflightChecked: true,
      privateAccountReadPerformed: true,
      financialMutationPerformed: false,
      orderSubmitted: false,
      orderCanceled: false,
      orderAmended: false,
      privateTradingMutationSent: false,
      executionAuthority: 'NONE',
    });
  } catch (error) {
    if (controller.signal.aborted || res.writableEnded) return undefined;
    return errorResponse(res, error);
  } finally {
    req.removeListener('aborted', abort);
    res.removeListener('close', abort);
  }
});


router.post('/positions/exit-execution-package', async (req: AuthenticatedRequest, res) => {
  const userId = req.member?.id ?? '';
  const accessToken = req.accessToken ?? '';
  if (!userId || !accessToken) return res.status(401).json({ ok: false, error: 'LOGIN_REQUIRED' });
  if (req.body?.confirmed !== true) {
    return res.status(409).json({
      ok: false,
      error: 'EXPLICIT_EXIT_EXECUTION_PACKAGE_CONFIRMATION_REQUIRED',
      packagePrepared: false,
      financialMutationPerformed: false,
      orderSubmitted: false,
      privateTradingMutationSent: false,
      executionAuthority: 'NONE',
    });
  }

  let provider: AccountProvider;
  let market: string;
  let symbol: string;
  let percent: number;
  let preflightIntentId: string;
  let riskIntentId: string;
  let approvalIntentId: string;
  let planId: string;
  let exitDraftId: string;
  let expectedPositionQuantity: number | null;
  let expectedAvailableQuantity: number;
  let expectedExitQuantity: number;
  let expectedSide: 'buy' | 'sell';
  let riskCheckedAt: string;
  let preflightCheckedAt: string;
  let preflightReferencePrice: number;
  let preflightEvaluatedAt: string;
  let preflightExpiresAt: string;
  let preflightBlockers: string[];

  try {
    provider = exitPreviewProvider(req.body?.provider);
    market = String(req.body?.market ?? '').trim().toUpperCase();
    symbol = String(req.body?.symbol ?? '').trim().toUpperCase();
    percent = Number(req.body?.percent);
    preflightIntentId = String(req.body?.preflightIntentId ?? '').trim().toLowerCase();
    riskIntentId = String(req.body?.riskIntentId ?? '').trim().toLowerCase();
    approvalIntentId = String(req.body?.approvalIntentId ?? '').trim().toLowerCase();
    planId = String(req.body?.planId ?? '').trim().toLowerCase();
    exitDraftId = String(req.body?.exitDraftId ?? '').trim().toLowerCase();
    expectedPositionQuantity = req.body?.positionQuantity == null ? null : Number(req.body.positionQuantity);
    expectedAvailableQuantity = Number(req.body?.availableQuantity);
    expectedExitQuantity = Number(req.body?.quantity);
    expectedSide = String(req.body?.side ?? '').trim().toLowerCase() as 'buy' | 'sell';
    riskCheckedAt = String(req.body?.riskCheckedAt ?? '').trim();
    preflightCheckedAt = String(req.body?.preflightCheckedAt ?? '').trim();
    preflightReferencePrice = Number(req.body?.preflightReferencePrice);
    preflightEvaluatedAt = String(req.body?.preflightEvaluatedAt ?? '').trim();
    preflightExpiresAt = String(req.body?.preflightExpiresAt ?? '').trim();
    preflightBlockers = Array.isArray(req.body?.preflightBlockers)
      ? req.body.preflightBlockers.map((value: unknown) => String(value).trim()).filter(Boolean)
      : [];

    if (!['KR', 'US', 'UPBIT', 'BITGET'].includes(market)) throw new Error('EXIT_EXECUTION_PACKAGE_MARKET_UNSUPPORTED');
    if (!normalizedExitSymbol(symbol)) throw new Error('EXIT_EXECUTION_PACKAGE_SYMBOL_REQUIRED');
    if (![25, 50, 75, 100].includes(percent)) throw new Error('EXIT_EXECUTION_PACKAGE_PERCENT_UNSUPPORTED');
    for (const [value, code] of [
      [preflightIntentId, 'EXIT_EXECUTION_PACKAGE_PREFLIGHT_ID_INVALID'],
      [riskIntentId, 'EXIT_EXECUTION_PACKAGE_RISK_ID_INVALID'],
      [approvalIntentId, 'EXIT_EXECUTION_PACKAGE_APPROVAL_ID_INVALID'],
      [planId, 'EXIT_EXECUTION_PACKAGE_PLAN_ID_INVALID'],
      [exitDraftId, 'EXIT_EXECUTION_PACKAGE_DRAFT_ID_INVALID'],
    ] as const) {
      if (!/^[a-f0-9]{64}$/.test(value)) throw new Error(code);
    }
    if (expectedPositionQuantity != null
      && (!Number.isFinite(expectedPositionQuantity) || expectedPositionQuantity <= 0)) {
      throw new Error('EXIT_EXECUTION_PACKAGE_POSITION_QUANTITY_INVALID');
    }
    if (!Number.isFinite(expectedAvailableQuantity) || expectedAvailableQuantity <= 0) {
      throw new Error('EXIT_EXECUTION_PACKAGE_AVAILABLE_QUANTITY_INVALID');
    }
    if (!Number.isFinite(expectedExitQuantity) || expectedExitQuantity <= 0) {
      throw new Error('EXIT_EXECUTION_PACKAGE_EXIT_QUANTITY_INVALID');
    }
    if (expectedSide !== 'buy' && expectedSide !== 'sell') throw new Error('EXIT_EXECUTION_PACKAGE_SIDE_INVALID');
    if (!Number.isFinite(preflightReferencePrice) || preflightReferencePrice <= 0) {
      throw new Error('EXIT_EXECUTION_PACKAGE_REFERENCE_PRICE_INVALID');
    }
    for (const value of [riskCheckedAt, preflightCheckedAt, preflightEvaluatedAt, preflightExpiresAt]) {
      if (!Number.isFinite(Date.parse(value))) throw new Error('EXIT_EXECUTION_PACKAGE_TIMESTAMP_INVALID');
    }
    const now = Date.now();
    if (Date.parse(preflightEvaluatedAt) > now + 5_000
      || Date.parse(preflightExpiresAt) <= Date.parse(preflightEvaluatedAt)
      || Date.parse(preflightExpiresAt) <= now) {
      throw new Error('EXIT_EXECUTION_PACKAGE_PREFLIGHT_EXPIRED');
    }
    if (preflightBlockers.length !== 0 || req.body?.preflightPassed !== true) {
      throw new Error('EXIT_EXECUTION_PACKAGE_PRIOR_PREFLIGHT_NOT_PASSED');
    }
    if ((market === 'UPBIT' && provider !== 'upbit')
      || (market === 'BITGET' && provider !== 'bitget')
      || ((market === 'KR' || market === 'US') && provider !== 'toss' && provider !== 'kiwoom')) {
      throw new Error('EXIT_EXECUTION_PACKAGE_PROVIDER_MARKET_MISMATCH');
    }

    const claimedPreflightIntentId = exitExecutionPreflightIdentity({
      userId,
      riskIntentId,
      approvalIntentId,
      planId,
      exitDraftId,
      provider,
      market,
      symbol,
      percent,
      positionQuantity: expectedPositionQuantity,
      availableQuantity: expectedAvailableQuantity,
      exitQuantity: expectedExitQuantity,
      side: expectedSide,
      riskCheckedAt,
      preflightCheckedAt,
      referencePrice: preflightReferencePrice,
      evaluatedAt: preflightEvaluatedAt,
      expiresAt: preflightExpiresAt,
      blockers: preflightBlockers,
    });
    if (claimedPreflightIntentId !== preflightIntentId) {
      throw new Error('EXIT_EXECUTION_PACKAGE_PREFLIGHT_ID_MISMATCH');
    }
  } catch (error) {
    return errorResponse(res, error);
  }

  const readers = exitPreviewReadersFactoryForTests?.() ?? createVaultBackedAccountReaders();
  const reader = readers[provider];
  if (!reader) return res.status(503).json({ ok: false, error: 'EXIT_EXECUTION_PACKAGE_READER_UNAVAILABLE' });
  const { repository } = context(req);
  const controller = new AbortController();
  const abort = () => controller.abort(new Error('EXIT_EXECUTION_PACKAGE_ABORTED'));
  req.once('aborted', abort);
  res.once('close', abort);

  try {
    const [snapshot, connection, policy, persistentGlobalStop] = await Promise.all([
      reader({ userId, accessToken }, controller.signal),
      repository.getConnection(userId, provider as TradingExchange),
      repository.getPolicy(userId),
      repository.getGlobalEmergencyStop(),
    ]);
    if (controller.signal.aborted || res.writableEnded) return undefined;

    const blockers: string[] = [];
    if (snapshot.readOnly !== true
      || snapshot.connected !== true
      || snapshot.stale === true
      || snapshot.orderRequests !== 0
      || snapshot.cancelRequests !== 0
      || snapshot.amendRequests !== 0
      || snapshot.transferRequests !== 0
      || snapshot.withdrawalRequests !== 0
      || snapshot.liveTradingEnabled !== false
      || snapshot.autoTradingEnabled !== false) {
      blockers.push(snapshot.errorCode ?? 'EXIT_EXECUTION_PACKAGE_ACCOUNT_SNAPSHOT_NOT_FRESH');
    }

    const matches = (snapshot.positions ?? []).filter((position) => exitPositionMatches(position, market, symbol));
    const position = matches.length === 1 ? matches[0]! : null;
    if (matches.length > 1) blockers.push('EXIT_EXECUTION_PACKAGE_POSITION_AMBIGUOUS');
    else if (!position) blockers.push('EXIT_EXECUTION_PACKAGE_POSITION_NOT_FOUND');

    let currentPositionQuantity: number | null = null;
    let quantities: ReturnType<typeof exitPreviewQuantity> | null = null;
    let side: 'buy' | 'sell' = expectedSide;
    let packageReferencePrice: number | null = null;
    if (position) {
      try {
        quantities = exitPreviewQuantity(position, percent, market, provider);
        side = exitPreviewSide(provider, position);
        currentPositionQuantity = position.quantity == null ? null : Number(position.quantity);
        packageReferencePrice = Number(position.currentPrice);
        if (currentPositionQuantity !== expectedPositionQuantity
          || quantities.availableQuantity !== expectedAvailableQuantity
          || quantities.exitQuantity !== expectedExitQuantity
          || side !== expectedSide) {
          blockers.push('EXIT_EXECUTION_PACKAGE_POSITION_CHANGED');
        }
        if (!Number.isFinite(packageReferencePrice) || Number(packageReferencePrice) <= 0) {
          blockers.push('EXIT_EXECUTION_PACKAGE_CURRENT_PRICE_UNAVAILABLE');
          packageReferencePrice = null;
        }
      } catch (error) {
        blockers.push(error instanceof Error ? error.message : 'EXIT_EXECUTION_PACKAGE_POSITION_INVALID');
      }
    }

    const executionReadiness = liveExecutionReadinessForConnection(
      provider as TradingExchange,
      connection,
      credentialConfigurationStatus().encryptionConfigured,
    );
    blockers.push(...executionReadiness.blockers);
    if (policy.emergencyStopped
      || persistentGlobalStop
      || process.env.TRADING_EMERGENCY_STOP === 'true') {
      blockers.push('EXIT_EXECUTION_PACKAGE_EMERGENCY_STOP_ACTIVE');
    }

    const checkedAtMs = Date.parse(snapshot.checkedAt);
    const now = Date.now();
    if (!Number.isFinite(checkedAtMs)
      || checkedAtMs > now + 5_000
      || now - checkedAtMs > EXIT_EXECUTION_PACKAGE_MAX_ACCOUNT_AGE_MS) {
      blockers.push('EXIT_EXECUTION_PACKAGE_ACCOUNT_EVIDENCE_STALE');
    }

    const conflictingOpenOrders = exitOpenOrderConflicts(snapshot.openOrders, market, symbol);
    if (conflictingOpenOrders == null) blockers.push('EXIT_EXECUTION_PACKAGE_PROVIDER_OPEN_ORDERS_UNAVAILABLE');
    else if (conflictingOpenOrders > 0) blockers.push('EXIT_EXECUTION_PACKAGE_PROVIDER_OPEN_ORDER_PRESENT');

    const uniqueBlockers = [...new Set(blockers)];
    const packageReady = uniqueBlockers.length === 0
      && packageReferencePrice != null
      && quantities != null
      && position != null;
    const issuedAt = new Date().toISOString();
    const expiresAt = new Date(Date.parse(issuedAt) + EXIT_EXECUTION_PACKAGE_TTL_MS).toISOString();
    const effectiveReferencePrice = packageReferencePrice ?? 0;
    const referencePriceDriftPercent = packageReferencePrice != null && preflightReferencePrice > 0
      ? Math.abs(packageReferencePrice - preflightReferencePrice) / preflightReferencePrice * 100
      : null;
    const executionPackageId = exitExecutionPackageIdentity({
      userId,
      preflightIntentId,
      riskIntentId,
      approvalIntentId,
      planId,
      exitDraftId,
      provider,
      market,
      symbol,
      percent,
      positionQuantity: currentPositionQuantity,
      availableQuantity: quantities?.availableQuantity ?? expectedAvailableQuantity,
      exitQuantity: quantities?.exitQuantity ?? expectedExitQuantity,
      side,
      preflightCheckedAt,
      packageCheckedAt: snapshot.checkedAt,
      preflightReferencePrice,
      packageReferencePrice: effectiveReferencePrice,
      issuedAt,
      expiresAt,
      blockers: uniqueBlockers,
    });

    return res.json({
      ok: true,
      canonicalExitExecutionPackage: {
        schemaVersion: 'ai-chart-exit-execution-package-v1',
        state: packageReady ? 'BOUND_NON_EXECUTING_PACKAGE' : 'BLOCKED_NON_EXECUTING',
        executionPackageId,
        preflightIntentId,
        riskIntentId,
        approvalIntentId,
        planId,
        exitDraftId,
        provider,
        market,
        symbol: normalizedExitSymbol(symbol),
        accountMode: 'live',
        orderType: 'market',
        side,
        quantity: quantities?.exitQuantity ?? expectedExitQuantity,
        percent,
        positionQuantity: currentPositionQuantity,
        availableQuantity: quantities?.availableQuantity ?? expectedAvailableQuantity,
        reduceOnly: true,
        preflightReferencePrice,
        packageReferencePrice,
        referencePriceDriftPercent,
        preflightCheckedAt,
        packageCheckedAt: snapshot.checkedAt,
        issuedAt,
        expiresAt,
        providerOpenOrdersChecked: conflictingOpenOrders != null,
        conflictingOpenOrderCount: conflictingOpenOrders,
        blockers: uniqueBlockers,
        packageReady,
        finalProviderOrderbookRiskRequired: true,
        providerSubmissionRequired: true,
        nextOwner: 'CANONICAL_EXIT_PROVIDER_SUBMISSION_OWNER',
        executionAuthority: 'NONE',
        executable: false,
        providerRequestPrepared: false,
        orderSubmissionPerformed: false,
        financialMutationPerformed: false,
      },
      executionReadiness,
      packagePrepared: true,
      privateAccountReadPerformed: true,
      financialMutationPerformed: false,
      orderSubmitted: false,
      orderCanceled: false,
      orderAmended: false,
      privateTradingMutationSent: false,
      executionAuthority: 'NONE',
    });
  } catch (error) {
    if (controller.signal.aborted || res.writableEnded) return undefined;
    return errorResponse(res, error);
  } finally {
    req.removeListener('aborted', abort);
    res.removeListener('close', abort);
  }
});

router.post('/positions/exit-submission-gate', async (req: AuthenticatedRequest, res) => {
  const userId = req.member?.id ?? '';
  if (!userId) return res.status(401).json({ ok: false, error: 'LOGIN_REQUIRED' });
  if (req.body?.confirmed !== true) {
    return res.status(409).json({
      ok: false,
      error: 'EXPLICIT_EXIT_SUBMISSION_GATE_CONFIRMATION_REQUIRED',
      gateEvaluated: false,
      providerMutationAllowed: false,
      providerRequestPrepared: false,
      financialMutationPerformed: false,
      orderSubmitted: false,
      privateTradingMutationSent: false,
      executionAuthority: 'NONE',
    });
  }

  let provider: AccountProvider;
  let market: string;
  let symbol: string;
  let percent: number;
  let executionPackageId: string;
  let preflightIntentId: string;
  let riskIntentId: string;
  let approvalIntentId: string;
  let planId: string;
  let exitDraftId: string;
  let positionQuantity: number | null;
  let availableQuantity: number;
  let exitQuantity: number;
  let side: 'buy' | 'sell';
  let preflightCheckedAt: string;
  let packageCheckedAt: string;
  let preflightReferencePrice: number;
  let packageReferencePrice: number;
  let issuedAt: string;
  let packageExpiresAt: string;
  let packageBlockers: string[];

  try {
    provider = exitPreviewProvider(req.body?.provider);
    market = String(req.body?.market ?? '').trim().toUpperCase();
    symbol = String(req.body?.symbol ?? '').trim().toUpperCase();
    percent = Number(req.body?.percent);
    executionPackageId = String(req.body?.executionPackageId ?? '').trim().toLowerCase();
    preflightIntentId = String(req.body?.preflightIntentId ?? '').trim().toLowerCase();
    riskIntentId = String(req.body?.riskIntentId ?? '').trim().toLowerCase();
    approvalIntentId = String(req.body?.approvalIntentId ?? '').trim().toLowerCase();
    planId = String(req.body?.planId ?? '').trim().toLowerCase();
    exitDraftId = String(req.body?.exitDraftId ?? '').trim().toLowerCase();
    positionQuantity = req.body?.positionQuantity == null ? null : Number(req.body.positionQuantity);
    availableQuantity = Number(req.body?.availableQuantity);
    exitQuantity = Number(req.body?.quantity);
    side = String(req.body?.side ?? '').trim().toLowerCase() as 'buy' | 'sell';
    preflightCheckedAt = String(req.body?.preflightCheckedAt ?? '').trim();
    packageCheckedAt = String(req.body?.packageCheckedAt ?? '').trim();
    preflightReferencePrice = Number(req.body?.preflightReferencePrice);
    packageReferencePrice = Number(req.body?.packageReferencePrice);
    issuedAt = String(req.body?.issuedAt ?? '').trim();
    packageExpiresAt = String(req.body?.expiresAt ?? '').trim();
    packageBlockers = Array.isArray(req.body?.blockers)
      ? req.body.blockers.map((value: unknown) => String(value).trim()).filter(Boolean)
      : [];

    if (!['KR', 'US', 'UPBIT', 'BITGET'].includes(market)) throw new Error('EXIT_SUBMISSION_GATE_MARKET_UNSUPPORTED');
    if (!normalizedExitSymbol(symbol)) throw new Error('EXIT_SUBMISSION_GATE_SYMBOL_REQUIRED');
    if (![25, 50, 75, 100].includes(percent)) throw new Error('EXIT_SUBMISSION_GATE_PERCENT_UNSUPPORTED');
    for (const [value, code] of [
      [executionPackageId, 'EXIT_SUBMISSION_GATE_PACKAGE_ID_INVALID'],
      [preflightIntentId, 'EXIT_SUBMISSION_GATE_PREFLIGHT_ID_INVALID'],
      [riskIntentId, 'EXIT_SUBMISSION_GATE_RISK_ID_INVALID'],
      [approvalIntentId, 'EXIT_SUBMISSION_GATE_APPROVAL_ID_INVALID'],
      [planId, 'EXIT_SUBMISSION_GATE_PLAN_ID_INVALID'],
      [exitDraftId, 'EXIT_SUBMISSION_GATE_DRAFT_ID_INVALID'],
    ] as const) {
      if (!/^[a-f0-9]{64}$/.test(value)) throw new Error(code);
    }
    if (positionQuantity != null && (!Number.isFinite(positionQuantity) || positionQuantity <= 0)) {
      throw new Error('EXIT_SUBMISSION_GATE_POSITION_QUANTITY_INVALID');
    }
    if (!Number.isFinite(availableQuantity) || availableQuantity <= 0) {
      throw new Error('EXIT_SUBMISSION_GATE_AVAILABLE_QUANTITY_INVALID');
    }
    if (!Number.isFinite(exitQuantity) || exitQuantity <= 0) {
      throw new Error('EXIT_SUBMISSION_GATE_EXIT_QUANTITY_INVALID');
    }
    if (side !== 'buy' && side !== 'sell') throw new Error('EXIT_SUBMISSION_GATE_SIDE_INVALID');
    if (!Number.isFinite(preflightReferencePrice) || preflightReferencePrice <= 0
      || !Number.isFinite(packageReferencePrice) || packageReferencePrice <= 0) {
      throw new Error('EXIT_SUBMISSION_GATE_REFERENCE_PRICE_INVALID');
    }
    for (const value of [preflightCheckedAt, packageCheckedAt, issuedAt, packageExpiresAt]) {
      if (!Number.isFinite(Date.parse(value))) throw new Error('EXIT_SUBMISSION_GATE_TIMESTAMP_INVALID');
    }
    if (Date.parse(packageExpiresAt) <= Date.now()) throw new Error('EXIT_SUBMISSION_GATE_PACKAGE_EXPIRED');
    if (req.body?.packageReady !== true || packageBlockers.length !== 0) {
      throw new Error('EXIT_SUBMISSION_GATE_PACKAGE_NOT_READY');
    }
    if ((market === 'UPBIT' && provider !== 'upbit')
      || (market === 'BITGET' && provider !== 'bitget')
      || ((market === 'KR' || market === 'US') && provider !== 'toss' && provider !== 'kiwoom')) {
      throw new Error('EXIT_SUBMISSION_GATE_PROVIDER_MARKET_MISMATCH');
    }

    const claimedPackageId = exitExecutionPackageIdentity({
      userId,
      preflightIntentId,
      riskIntentId,
      approvalIntentId,
      planId,
      exitDraftId,
      provider,
      market,
      symbol,
      percent,
      positionQuantity,
      availableQuantity,
      exitQuantity,
      side,
      preflightCheckedAt,
      packageCheckedAt,
      preflightReferencePrice,
      packageReferencePrice,
      issuedAt,
      expiresAt: packageExpiresAt,
      blockers: packageBlockers,
    });
    if (claimedPackageId !== executionPackageId) throw new Error('EXIT_SUBMISSION_GATE_PACKAGE_ID_MISMATCH');
  } catch (error) {
    return errorResponse(res, error);
  }

  const { repository } = context(req);
  const [connection, policy, persistentGlobalStop] = await Promise.all([
    repository.getConnection(userId, provider as TradingExchange),
    repository.getPolicy(userId),
    repository.getGlobalEmergencyStop(),
  ]);
  const executionReadiness = liveExecutionReadinessForConnection(
    provider as TradingExchange,
    connection,
    credentialConfigurationStatus().encryptionConfigured,
  );
  const blockers = [...executionReadiness.blockers];
  if (policy.emergencyStopped || persistentGlobalStop || process.env.TRADING_EMERGENCY_STOP === 'true') {
    blockers.push('EXIT_SUBMISSION_GATE_EMERGENCY_STOP_ACTIVE');
  }

  // Draft-only boundary: this endpoint intentionally cannot prepare or submit a provider mutation.
  blockers.push('DRAFT_PROVIDER_SUBMISSION_NOT_AUTHORIZED');
  const uniqueBlockers = [...new Set(blockers)];
  const evaluatedAt = new Date().toISOString();
  const expiresAt = new Date(Date.parse(evaluatedAt) + EXIT_PROVIDER_SUBMISSION_GATE_TTL_MS).toISOString();
  const gateId = exitProviderSubmissionGateIdentity({
    userId,
    executionPackageId,
    provider,
    market,
    symbol,
    percent,
    exitQuantity,
    side,
    evaluatedAt,
    expiresAt,
    blockers: uniqueBlockers,
  });

  return res.json({
    ok: true,
    canonicalExitSubmissionGate: {
      schemaVersion: 'ai-chart-exit-provider-submission-gate-v1',
      state: 'LOCKED_DRAFT_ONLY',
      gateId,
      executionPackageId,
      provider,
      market,
      symbol: normalizedExitSymbol(symbol),
      accountMode: 'live',
      orderType: 'market',
      side,
      quantity: exitQuantity,
      percent,
      reduceOnly: true,
      evaluatedAt,
      expiresAt,
      blockers: uniqueBlockers,
      packageValidated: true,
      connectionReadinessChecked: true,
      finalProviderOrderbookRiskRequired: true,
      separateLiveExecutionAuthorizationRequired: true,
      providerMutationAllowed: false,
      providerRequestPrepared: false,
      orderSubmissionPerformed: false,
      financialMutationPerformed: false,
      executionAuthority: 'NONE',
      nextOwner: 'CANONICAL_EXIT_PROVIDER_SUBMISSION_OWNER',
    },
    executionReadiness,
    gateEvaluated: true,
    providerMutationAllowed: false,
    providerRequestPrepared: false,
    financialMutationPerformed: false,
    orderSubmitted: false,
    orderCanceled: false,
    orderAmended: false,
    privateTradingMutationSent: false,
    executionAuthority: 'NONE',
  });
});

router.get('/orders', async (req: AuthenticatedRequest, res) => {
  try {
    const { userId, repository } = context(req);
    const dashboardOnly = String(req.query.dashboard ?? '') === '1';
    const requestedSymbol = normalizedExitSymbol(req.query.symbol);
    const requestedMarket = String(req.query.market ?? '').trim().toUpperCase();
    const requestedExchange = req.query.exchange == null || String(req.query.exchange).trim() === ''
      ? null
      : exchangeValue(req.query.exchange);
    if (dashboardOnly && !requestedSymbol) throw new Error('ORDER_DASHBOARD_SYMBOL_REQUIRED');
    if (requestedMarket && !['KR', 'US', 'UPBIT', 'BITGET'].includes(requestedMarket)) {
      throw new Error('ORDER_DASHBOARD_MARKET_UNSUPPORTED');
    }

    const [orders, events, plans] = await Promise.all([
      repository.listOrders(userId),
      dashboardOnly ? Promise.resolve([]) : repository.listEvents(userId),
      repository.listPlans(userId),
    ]);
    const planById = new Map(plans.map((plan) => [plan.id, plan]));
    const dashboardItems = orders.flatMap((order) => {
      const plan = planById.get(order.planId) ?? null;
      if (dashboardOnly) {
        if (!plan) return [];
        if (requestedExchange && order.exchange !== requestedExchange) return [];
        if (requestedMarket && cockpitMarketForPlan(plan) !== requestedMarket) return [];
        if (normalizedExitSymbol(plan.symbol) !== requestedSymbol) return [];
      }
      return [{
        id: order.id,
        planId: order.planId,
        exchange: order.exchange,
        symbol: plan?.symbol ?? null,
        market: plan ? cockpitMarketForPlan(plan) : null,
        side: plan?.side ?? null,
        accountMode: plan?.accountMode ?? null,
        orderType: plan?.orderType ?? null,
        reduceOnly: plan?.reduceOnly === true,
        state: order.state,
        clientOrderId: order.clientOrderId,
        exchangeOrderId: order.exchangeOrderId,
        requestedQuantity: order.requestedQuantity,
        remainingQuantity: order.remainingQuantity ?? null,
        filledQuantity: order.filledQuantity,
        currentLimitPrice: order.currentLimitPrice ?? plan?.limitPrice ?? null,
        averageFillPrice: order.averageFillPrice,
        cancelable: order.cancelable ?? null,
        lastErrorCode: order.lastErrorCode,
        updatedAt: order.updatedAt,
      }];
    });
    return res.json({
      ok: true,
      orders: dashboardOnly ? [] : orders,
      events,
      dashboardItems,
      dashboardScoped: dashboardOnly,
      orderSubmitted: false,
      orderCanceled: false,
      orderAmended: false,
      privateTradingRequestSent: false,
    });
  } catch (error) { return errorResponse(res, error); }
});

router.post('/orders/:id/amend', async (req: AuthenticatedRequest, res) => {
  try {
    const { userId, repository, amendment } = context(req);
    if (req.body?.confirmed !== true) {
      return res.status(409).json({ ok: false, error: 'EXPLICIT_AMEND_CONFIRMATION_REQUIRED', orderAmended: false });
    }
    const order = await repository.getOrder(userId, String(req.params.id));
    if (!order) throw new Error('TRADE_ORDER_NOT_FOUND');
    const plan = await repository.getPlan(userId, order.planId);
    if (!plan) throw new Error('TRADE_PLAN_NOT_FOUND');
    if (plan.accountMode === 'live' && !requireLiveOrderCapability(req, res)) return;
    const result = await amendment.amend(userId, order, plan, {
      requestId: String(req.body?.requestId ?? ''),
      price: Number(req.body?.price),
      quantity: req.body?.quantity == null ? null : Number(req.body.quantity),
    });
    return res.json({
      ok: true,
      ...result,
      orderAmended: !result.replayed && !result.recoveryRequired,
      duplicateProviderMutation: false,
      transferRequested: false,
      withdrawalRequested: false,
    });
  } catch (error) { return errorResponse(res, error); }
});

router.post('/orders/:id/cancel', async (req: AuthenticatedRequest, res) => {
  try {
    if (req.body?.confirmed !== true) {
      return res.status(409).json({
        ok: false,
        error: 'EXPLICIT_CANCEL_CONFIRMATION_REQUIRED',
        orderCanceled: false,
        providerCancelRequested: false,
      });
    }
    const { userId, repository, cancellation } = context(req);
    const order = await repository.getOrder(userId, String(req.params.id));
    if (!order) throw new Error('TRADE_ORDER_NOT_FOUND');
    const plan = await repository.getPlan(userId, order.planId);
    if (!plan) throw new Error('TRADE_PLAN_NOT_FOUND');
    const canceled = await cancellation.cancel(userId, plan, order);
    return res.json({
      ok: true,
      order: canceled,
      filledQuantityPreserved: canceled.filledQuantity,
      cancelRequestClaimId: canceled.cancelRequestClaimId ?? null,
      exchangeCancelSubmittedAtMostOnce: true,
    });
  } catch (error) { return errorResponse(res, error); }
});

router.post('/recovery/scan', async (req: AuthenticatedRequest, res) => {
  try {
    const { userId, repository, automation, execution } = context(req);
    const candidates = await automation.recoverOpenOrders(userId);
    const orders = [];
    for (const candidate of candidates) {
      const plan = await repository.getPlan(userId, candidate.planId);
      if (!plan) throw new Error('TRADE_PLAN_NOT_FOUND');
      orders.push(await execution.reconcile(userId, plan, candidate));
    }
    return res.json({
      ok: true,
      recoveryRequired: candidates.length,
      reconciled: orders.filter((order) => order.state !== 'RECOVERY_REQUIRED').length,
      pending: orders.filter((order) => order.state === 'RECOVERY_REQUIRED' && !order.manualReviewRequired).length,
      manualReviewRequired: orders.filter((order) => order.manualReviewRequired).length,
      orders,
      exchangeOrdersSubmitted: false,
    });
  } catch (error) { return errorResponse(res, error); }
});

router.post('/recovery/adjudicate', async (req: AuthenticatedRequest, res) => {
  try {
    // 운영자 수동 재판정: 설정/권한으로 한 번 manual 이 붙은 RECOVERY_REQUIRED 주문을
    // 읽기 전용 거래소 조회로 다시 대조한다. 어떤 주문/취소도 전송하지 않는다.
    if (req.body?.confirmation !== 'ADJUDICATE_RECOVERY_ORDER') {
      throw new Error('RECOVERY_ADJUDICATE_CONFIRMATION_REQUIRED');
    }
    const orderId = String(req.body?.orderId ?? '').trim();
    if (!orderId) throw new Error('RECOVERY_ADJUDICATE_ORDER_ID_REQUIRED');
    const { userId, repository, execution } = context(req);
    const order = await repository.getOrder(userId, orderId);
    if (!order) throw new Error('TRADE_ORDER_NOT_FOUND');
    if (order.state !== 'RECOVERY_REQUIRED') return res.json({ ok: true, changed: false, order });
    const plan = await repository.getPlan(userId, order.planId);
    if (!plan) throw new Error('TRADE_PLAN_NOT_FOUND');
    // reconcile() 는 전달받은 order 객체를 제자리에서 갱신하므로(transition 의
    // Object.assign), 변경 여부는 호출 전 스냅샷으로 판정해야 한다.
    const before = { state: order.state, manualReviewRequired: order.manualReviewRequired === true };
    const adjudicated = await execution.reconcile(userId, plan, order, { operatorAdjudication: true });
    return res.json({
      ok: true,
      changed: adjudicated.state !== before.state
        || (adjudicated.manualReviewRequired === true) !== before.manualReviewRequired,
      order: adjudicated,
      exchangeOrdersSubmitted: false,
      ordersCancelled: 0,
    });
  } catch (error) { return errorResponse(res, error); }
});

export default router;
