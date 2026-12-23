import { isProtectedPaperFundingCertificate } from './paper-futures-funding-certificate.service';
import { createHash, randomUUID } from 'node:crypto';
import { assertOrderTransition } from './trade-order-state-machine.service';
import { isRiskReducingExitPlan } from './live-connection-verification.service';
import { evaluateTradingPlan } from './trade-automation-risk.service';
import type { TradingRepository } from './trade-automation.repository';
import { tripKillSwitchForRiskFailure } from './trade-kill-switch.service';
import { ownerVerificationOrderDecision } from './owner-live-verification-order.service';
import { cryptoLiveArmDecision } from './crypto-live-arm.service';
import { resolveRulePackPilotDynamicCapPolicy } from './trade-rule-pack-pilot-capital.service';
import {
  assertCancellationAllowed,
  buildRiskEnvelope,
  riskEnvelopeForPlan,
  withRiskEnvelope,
} from './trade-risk-envelope.service';
import {
  fetchTradingPlanMarketIntelligence,
  marketIntelligenceTradeDecision,
} from './trade-market-intelligence.service';
import { alignmentBlocksAutomaticEntry, alignmentReasons, intelligenceAlignment } from './market-intelligence-alignment.service';
import {
  liveExecutionAuthority,
  spotLiveCapabilityDecision,
  spotLiveCapabilityEnabled,
  spotLivePlanCapabilityDecision,
  type LiveExecutionAuthority,
  type SpotLiveCapability,
} from './spot-live-limited-capability.service';
import {
  futuresLiveCapabilityDecision,
  futuresLiveCapabilityEnabled,
  futuresLiveExecutionAuthority,
  futuresLivePlanCapabilityDecision,
  type FuturesLiveCapability,
} from './futures-live-limited-capability.service';
import type {
  TradingMarketSnapshot,
  TradingOrder, TradingOrderEvent, TradingOrderState, TradingPlan, TradingPlanInput, TradingPolicy,
  TradingRiskDecision,
} from './trade-automation.types';

const APPROVAL_TTL_MS = 10 * 60_000;

function orderVersion(order: TradingOrder) {
  return Number.isInteger(order.version) && Number(order.version) >= 0 ? Number(order.version) : 0;
}

function planVersion(plan: TradingPlan) {
  return Number.isInteger(plan.version) && Number(plan.version) >= 0 ? Number(plan.version) : 0;
}

function providerTimestamp(order: TradingOrder) {
  const parsed = Date.parse(order.exchangeUpdatedAt ?? '');
  return Number.isFinite(parsed) ? parsed : null;
}

function authoritativeFillCorrection(
  current: TradingOrder,
  next: TradingOrder,
  toState: TradingOrderState,
  reason: string,
) {
  if (reason !== 'EXCHANGE_ORDER_RECONCILED' || toState !== 'FILLED' || current.state !== 'CANCELED') return false;
  if (next.filledQuantity <= current.filledQuantity) return false;
  if (current.exchangeOrderId && next.exchangeOrderId && current.exchangeOrderId !== next.exchangeOrderId) return false;
  const currentTimestamp = providerTimestamp(current);
  const nextTimestamp = providerTimestamp(next);
  return currentTimestamp === null || nextTimestamp === null || nextTimestamp >= currentTimestamp;
}

function marketIntelligenceBlockedDecision(blockCode: string, warnings: string[]): TradingRiskDecision {
  return {
    allowed: false,
    blockCodes: [blockCode],
    warnings: [...new Set(warnings)],
  };
}

function withMarketIntelligenceWarnings(decision: TradingRiskDecision, warnings: string[]): TradingRiskDecision {
  return {
    ...decision,
    warnings: [...new Set([...decision.warnings, ...warnings])],
  };
}

export function tradingIdempotencyKey(userId: string, input: TradingPlanInput) {
  const parts = [
    userId, input.accountMode, input.exchange, input.stockBroker ?? 'none', input.signalId,
    input.strategyId, input.market, input.symbol.toUpperCase(), input.side,
  ];
  // Preserve the historical key byte-for-byte when no occurrence is supplied,
  // so manual and pre-release plans cannot be duplicated by this rollout.
  if (typeof input.signalOccurrenceId === 'string' && input.signalOccurrenceId.trim()) {
    parts.splice(5, 0, input.signalOccurrenceId.trim());
  }
  return createHash('sha256').update(parts.join(':')).digest('hex');
}

export { liveExecutionAuthority, type LiveExecutionAuthority };

type LimitedLiveCapability = SpotLiveCapability | FuturesLiveCapability;

export function liveCapabilityDecision(
  exchange: TradingPlanInput['exchange'],
  capability: LimitedLiveCapability,
) {
  if (exchange !== 'bitget') {
    return spotLiveCapabilityDecision({ exchange, capability: capability as SpotLiveCapability });
  }
  const futuresDecision = futuresLiveCapabilityDecision({
    exchange,
    capability: capability as FuturesLiveCapability,
  });
  if (futuresDecision.allowed || capability !== 'OPEN_ORDER_READ') return futuresDecision;

  // Preserve the pre-existing query-only Bitget recovery lane for orders that
  // predate FUTURES_LIVE_LIMITED. Production SPOT activation keeps the Bitget
  // provider gate off, so this cannot open a new-order path.
  const legacyRecoveryRead = spotLiveCapabilityDecision({
    exchange,
    capability: 'OPEN_ORDER_READ',
  });
  return legacyRecoveryRead.allowed ? legacyRecoveryRead : futuresDecision;
}

export function livePlanCapabilityDecision(
  plan: Pick<TradingPlanInput, 'exchange' | 'market' | 'side' | 'leverage' | 'marginMode' | 'stockBroker' | 'reduceOnly'>,
  capability: LimitedLiveCapability,
) {
  return plan.exchange === 'bitget'
    ? futuresLivePlanCapabilityDecision(plan, capability as FuturesLiveCapability)
    : spotLivePlanCapabilityDecision(plan, capability as SpotLiveCapability);
}

export function liveExecutionEnabled(exchange: TradingPlanInput['exchange']) {
  return exchange === 'bitget'
    ? futuresLiveCapabilityEnabled('ORDER_CREATE')
    : spotLiveCapabilityEnabled(exchange, 'ORDER_CREATE');
}

export function automaticLiveExecutionEnabled(exchange: TradingPlanInput['exchange']) {
  const authorityEnabled = exchange === 'bitget'
    ? futuresLiveExecutionAuthority() === 'FUTURES_LIVE_LIMITED'
    : liveExecutionAuthority() === 'SPOT_LIVE_LIMITED';
  return authorityEnabled
    // Even malformed Paper-only values must not fall through to real automatic orders.
    && (process.env.MEMBER_AUTO_TRADING_PAPER_ONLY_ENABLED === undefined
      || process.env.MEMBER_AUTO_TRADING_PAPER_ONLY_ENABLED === 'false')
    && process.env.AUTO_TRADING === 'true'
    && process.env.LIVE_AUTOMATIC_TRADING_ENABLED === 'true'
    && liveExecutionEnabled(exchange);
}

function serverLiveEnabledForPlan(input: TradingPlanInput, policy: TradingPolicy) {
  if (input.accountMode !== 'live') return true;
  if (!livePlanCapabilityDecision(input, 'ORDER_CREATE').allowed) return false;
  if (policy.mode === 'automatic' && policy.automaticEnabled) {
    return automaticLiveExecutionEnabled(input.exchange);
  }
  return liveExecutionEnabled(input.exchange);
}

/**
 * 수량 뺄셈에서 2진 부동소수 잔재를 지운다(0.001 - 0.0004 = 0.0006000000000000001).
 * 잔여수량은 원장 비교·화면 표시·거래소 재조회에 그대로 쓰이므로 지수 표기가 아닌
 * 12자리 유효숫자로 정리해 '0.0006' 과 같게 만든다(비교·표시 오탐 방지).
 */
export function subtractQuantity(total: number, filled: number): number {
  const value = Number(total) - Number(filled);
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Number(value.toPrecision(12)));
}

export class TradeAutomationService {
  constructor(private repository: TradingRepository) {}

  private async emergencyStopActive(userId: string, policy: TradingPolicy) {
    return policy.emergencyStopped
      || process.env.TRADING_EMERGENCY_STOP === 'true'
      || await this.repository.getGlobalEmergencyStop();
  }

  /**
   * AI(시장 인텔리전스) 의견을 주문 판단에 결합한다.
   *
   * - 자동 진입에서 AI 의견이 규칙 방향과 정면으로 반대면 주문하지 않는다
   *   (blockCode: AI_RULE_CONFLICT_SKIP). 막은 이유와 점수 차이는 사유로 남는다.
   * - 중립/판단 불가는 막지 않고 근거만 기록한다(정보 부재로 자동매매가 조용히
   *   멈추는 것을 막기 위해). 판단 근거는 계획 경고로 남아 감사 추적이 된다.
   * - 청산(reduceOnly)은 이 계약에서 제외한다. 손절을 AI 의견으로 지연시키지 않는다.
   */
  private withIntelligenceAlignment<T extends { allowed: boolean; warnings: string[] }>(
    input: TradingPlanInput,
    decision: T & { intelligence?: { status?: string; serviceSha?: string | null;
      scanner?: { bullishScore?: number | null; bearishScore?: number | null } } | null },
  ): T {
    // 계획 입력에는 실행모드가 아직 없을 수 있다(주문 시점에 확정). 없으면 수동으로 본다.
    const executionMode = (input as { executionMode?: string }).executionMode;
    const automatic = executionMode === 'automatic';
    if (!decision.allowed || input.reduceOnly === true) return decision;
    const intelligence = decision.intelligence;
    if (!intelligence || intelligence.status !== 'READY') return decision;
    const verdict = intelligenceAlignment(input.side, intelligence.scanner ?? {});
    const reasons = alignmentReasons(verdict, intelligence.serviceSha ?? null);
    if (alignmentBlocksAutomaticEntry({
      verdict, reduceOnly: input.reduceOnly, automatic, live: input.accountMode === 'live',
    })) {
      return {
        ...decision,
        allowed: false,
        blockCode: 'AI_RULE_CONFLICT_SKIP',
        warnings: [...decision.warnings, ...reasons],
      } as unknown as T;
    }
    return { ...decision, warnings: [...decision.warnings, ...reasons] } as T;
  }

  private async marketIntelligenceDecision(input: TradingPlanInput, scopeUserId?: string) {
    if (input.reduceOnly === true && !isRiskReducingExitPlan(input)) {
      return { allowed: false, blockCode: 'REDUCE_ONLY_SIDE_INVALID', warnings: [] };
    }
    if (isRiskReducingExitPlan(input)) {
      return {
        allowed: true,
        blockCode: null,
        warnings: ['RISK_REDUCING_EXIT_MARKET_INTELLIGENCE_ENTRY_GATE_SKIPPED'],
      };
    }
    // 실행 평면 규칙 전용(2026-12-23): 자동매매는 AI 시장 인텔리전스·13인 판단을 거치지 않는다.
    // 자동 진입 판정은 규칙(가격계획·실증 우위 게이트·위험 한도)으로만 하고, AI 의견은 연구에만 쓴다.
    if ((input as { executionMode?: string }).executionMode === 'automatic') {
      return {
        allowed: true,
        blockCode: null,
        warnings: ['EXECUTION_RULES_ONLY_AI_INTELLIGENCE_GATE_DISABLED'],
      };
    }
    // 오너 검증 주문(1회·상한·코인 한정)만 인텔리전스 증거 게이트를 건너뛴다.
    // 증거를 조작하는 대신, 서버 env 로 명시 허용한 동안만 통과하며 그 외 규칙
    // (주문상한·중복·긴급정지·자격증명·capability)은 모두 그대로 적용된다.
    const ownerVerification = ownerVerificationOrderDecision(input);
    if (ownerVerification.allowed) {
      return {
        allowed: true,
        blockCode: null,
        warnings: [`OWNER_LIVE_VERIFICATION_ORDER_GATE_BYPASSED:${ownerVerification.nonce ?? ''}`],
      };
    }
    const intelligence = await fetchTradingPlanMarketIntelligence(input);
    const decision = marketIntelligenceTradeDecision(intelligence, input.accountMode);
    if (decision.allowed || decision.blockCode !== 'MARKET_INTELLIGENCE_FORWARD_EVIDENCE_REQUIRED') {
      return this.withIntelligenceAlignment(input, decision);
    }
    // 대표님이 대시보드에서 코인 자동매매를 켠 경우(arm)에만 포워드 증거 게이트를
    // 통과시킨다. 코인 현물/선물 한정 + 주문상한 + 만료시각이 모두 맞아야 하고,
    // 긴급정지·주문상한·스프레드·레버리지·보호주문 검사는 그대로 적용된다.
    const ownerId = scopeUserId ?? input.userId;
    if (!ownerId) return decision;
    const policy = await this.repository.getPolicy(ownerId);
    const armed = cryptoLiveArmDecision(input, policy?.cryptoLiveArm ?? null);
    if (!armed.allowed) return decision;
    return this.withIntelligenceAlignment(input, {
      allowed: true,
      blockCode: null,
      warnings: [...decision.warnings, 'CRYPTO_LIVE_ARM_FORWARD_EVIDENCE_BYPASSED'],
      intelligence,
    } as never);
  }

  /**
   * Owner decision 2026-10-18: an emergency stop or 작동 OFF blocks new
   * entries only. A stop-loss / take-profit exit of a position this member's
   * automatic run already owns keeps its automatic authority. Only the
   * background worker asks for this, and only for a risk-reducing exit whose
   * entry plan is a canonical automatic plan of the same member and account.
   */
  private async protectiveExitOfAutomaticEntry(
    userId: string,
    input: TradingPlanInput,
    options: { protectiveExit?: boolean },
  ) {
    if (options.protectiveExit !== true || !isRiskReducingExitPlan(input)) return false;
    const entryPlanId = input.signalReasons.find((reason) => reason.startsWith('AUTO_EXIT_ENTRY_PLAN:'))
      ?.slice('AUTO_EXIT_ENTRY_PLAN:'.length);
    if (!entryPlanId) return false;
    const entry = await this.repository.getPlan(userId, entryPlanId);
    return entry != null && entry.userId === userId && entry.executionMode === 'automatic'
      && entry.reduceOnly !== true && entry.accountMode === input.accountMode
      && entry.exchange === input.exchange && entry.symbol === input.symbol;
  }

  /** The plan that decides a kill switch's scope; unreadable means "treat as a LIVE entry". */
  private async killSwitchPlan(userId: string, planId: string) {
    try { return await this.repository.getPlan(userId, planId); } catch { return null; }
  }

  async createPlan(
    userId: string,
    input: TradingPlanInput,
    policy: TradingPolicy,
    emergencyStopped: boolean,
    options: { protectiveExit?: boolean } = {},
  ) {
    const idempotencyKey = tradingIdempotencyKey(userId, input);
    const duplicate = await this.repository.findPlanByIdempotency(userId, idempotencyKey);
    if (duplicate) return { plan: duplicate, duplicate: true, decision: { allowed: true, blockCodes: [], warnings: [] } };

    const intelligence = await this.marketIntelligenceDecision(input, userId);
    if (!intelligence.allowed) {
      return {
        plan: null,
        duplicate: false,
        decision: marketIntelligenceBlockedDecision(
          intelligence.blockCode ?? 'MARKET_INTELLIGENCE_BLOCKED_RISK',
          intelligence.warnings,
        ),
      };
    }

    const riskDecision = evaluateTradingPlan(input, policy, {
      emergencyStopped: emergencyStopped || await this.emergencyStopActive(userId, policy),
      serverLiveEnabled: serverLiveEnabledForPlan(input, policy),
    });
    const decision = withMarketIntelligenceWarnings(riskDecision, intelligence.warnings);
    if (!decision.allowed) {
      await tripKillSwitchForRiskFailure({ repository: this.repository, userId, blockCodes: decision.blockCodes, plan: input });
      return { plan: null, duplicate: false, decision };
    }

    const now = new Date();
    const protectiveExit = !(policy.mode === 'automatic' && policy.automaticEnabled)
      && await this.protectiveExitOfAutomaticEntry(userId, input, options);
    const plan: TradingPlan = {
      ...input,
      executionMode: policy.mode === 'automatic' && policy.automaticEnabled ? 'automatic' : 'manual',
      // A protective exit of an owned automatic entry keeps automatic authority while stopped.
      ...(protectiveExit ? { executionMode: 'automatic' as const } : {}),
      id: randomUUID(), userId, idempotencyKey,
      state: 'APPROVAL_PENDING',
      version: 0,
      approvalExpiresAt: new Date(now.getTime() + APPROVAL_TTL_MS).toISOString(),
      approvedAt: null, createdAt: now.toISOString(), updatedAt: now.toISOString(),
    };
    const inserted = await this.repository.insertPlan(plan);
    return { plan: inserted.plan, duplicate: !inserted.inserted, decision };
  }

  async approvePlan(userId: string, planId: string) {
    const plan = await this.repository.getPlan(userId, planId);
    if (!plan) throw new Error('TRADE_PLAN_NOT_FOUND');
    if (plan.state !== 'APPROVAL_PENDING') throw new Error('TRADE_PLAN_NOT_APPROVAL_PENDING');
    const expectedVersion = planVersion(plan);
    if (!plan.approvalExpiresAt || Date.parse(plan.approvalExpiresAt) <= Date.now()) {
      const expired = { ...plan, state: 'EXPIRED' as const, updatedAt: new Date().toISOString() };
      await this.repository.compareAndSetPlan(expired, 'APPROVAL_PENDING', expectedVersion);
      throw new Error('TRADE_PLAN_EXPIRED');
    }

    const intelligence = await this.marketIntelligenceDecision(plan);
    if (!intelligence.allowed) {
      const expired = { ...plan, state: 'EXPIRED' as const, updatedAt: new Date().toISOString() };
      await this.repository.compareAndSetPlan(expired, 'APPROVAL_PENDING', expectedVersion);
      throw new Error(`TRADE_PLAN_MARKET_INTELLIGENCE_FAILED:${intelligence.blockCode ?? 'MARKET_INTELLIGENCE_BLOCKED_RISK'}`);
    }

    const storedPolicy = await this.repository.getPolicy(userId);
    if (plan.executionMode === 'automatic'
      && (storedPolicy.mode !== 'automatic' || !storedPolicy.automaticEnabled)) {
      throw new Error('AUTOMATIC_ENTRY_POLICY_REVOKED');
    }
    const policy = await resolveRulePackPilotDynamicCapPolicy(
      this.repository, userId, plan, storedPolicy,
    );
    const decision = evaluateTradingPlan(plan, policy, {
      emergencyStopped: await this.emergencyStopActive(userId, storedPolicy),
      serverLiveEnabled: serverLiveEnabledForPlan(plan, storedPolicy),
    });
    if (!decision.allowed) {
      // 승인 재검증 실패 사유를 서버 로그에 남긴다(응답 본문에는 미노출 유지).
      console.error('[approve-recheck-blocked]', plan.id, JSON.stringify(decision.blockCodes), JSON.stringify(decision.warnings ?? []));
      await tripKillSwitchForRiskFailure({ repository: this.repository, userId, blockCodes: decision.blockCodes, plan });
      const expired = { ...plan, state: 'EXPIRED' as const, updatedAt: new Date().toISOString() };
      await this.repository.compareAndSetPlan(expired, 'APPROVAL_PENDING', expectedVersion);
      throw new Error(`TRADE_PLAN_RISK_RECHECK_FAILED:${decision.blockCodes.join(',')}`);
    }
    const approvedAt = new Date().toISOString();
    let envelope;
    try {
      envelope = buildRiskEnvelope(plan, policy, approvedAt);
    } catch (error) {
      const expired = { ...plan, state: 'EXPIRED' as const, updatedAt: approvedAt };
      await this.repository.compareAndSetPlan(expired, 'APPROVAL_PENDING', expectedVersion);
      throw error;
    }
    const approvedCandidate = withRiskEnvelope({
      ...plan, state: 'SUBMITTED', approvedAt, updatedAt: approvedAt,
    }, envelope);
    const approved = await this.repository.compareAndSetPlan(
      approvedCandidate,
      'APPROVAL_PENDING',
      expectedVersion,
    );
    if (!approved) throw new Error('TRADE_PLAN_CONCURRENTLY_CHANGED');
    return approved;
  }

  async beginAutomaticPlan(userId: string, planId: string, options: { protectiveExit?: boolean } = {}) {
    const plan = await this.repository.getPlan(userId, planId);
    if (!plan) throw new Error('TRADE_PLAN_NOT_FOUND');
    if (plan.state !== 'APPROVAL_PENDING') throw new Error('TRADE_PLAN_NOT_APPROVAL_PENDING');
    const expectedVersion = planVersion(plan);
    const storedPolicy = await this.repository.getPolicy(userId);
    const automaticRun = storedPolicy.mode === 'automatic' && storedPolicy.automaticEnabled;
    if ((!automaticRun && !await this.protectiveExitOfAutomaticEntry(userId, plan, options))
      || plan.executionMode !== 'automatic') {
      throw new Error('USER_APPROVAL_REQUIRED');
    }
    const policy = await resolveRulePackPilotDynamicCapPolicy(
      this.repository, userId, plan, storedPolicy,
    );
    const intelligence = await this.marketIntelligenceDecision(plan);
    if (!intelligence.allowed) {
      const expired = { ...plan, state: 'EXPIRED' as const, updatedAt: new Date().toISOString() };
      await this.repository.compareAndSetPlan(expired, 'APPROVAL_PENDING', expectedVersion);
      throw new Error(`TRADE_PLAN_MARKET_INTELLIGENCE_FAILED:${intelligence.blockCode ?? 'MARKET_INTELLIGENCE_BLOCKED_RISK'}`);
    }
    const decision = evaluateTradingPlan(plan, policy, {
      emergencyStopped: await this.emergencyStopActive(userId, storedPolicy),
      serverLiveEnabled: serverLiveEnabledForPlan(plan, storedPolicy),
    });
    if (!decision.allowed) {
      // 승인 재검증 실패 사유를 서버 로그에 남긴다(응답 본문에는 미노출 유지).
      console.error('[approve-recheck-blocked]', plan.id, JSON.stringify(decision.blockCodes), JSON.stringify(decision.warnings ?? []));
      await tripKillSwitchForRiskFailure({ repository: this.repository, userId, blockCodes: decision.blockCodes, plan });
      const expired = { ...plan, state: 'EXPIRED' as const, updatedAt: new Date().toISOString() };
      await this.repository.compareAndSetPlan(expired, 'APPROVAL_PENDING', expectedVersion);
      throw new Error(`TRADE_PLAN_RISK_RECHECK_FAILED:${decision.blockCodes.join(',')}`);
    }
    const authorizedAt = new Date().toISOString();
    const automaticCandidate = {
      ...plan,
      approvalExpiresAt: plan.approvalExpiresAt ?? new Date(Date.now() + APPROVAL_TTL_MS).toISOString(),
    };
    const envelope = buildRiskEnvelope(automaticCandidate, policy, authorizedAt);
    const submittedCandidate = withRiskEnvelope({
      ...automaticCandidate,
      state: 'SUBMITTED',
      approvedAt: authorizedAt,
      updatedAt: authorizedAt,
    }, envelope);
    const submitted = await this.repository.compareAndSetPlan(
      submittedCandidate,
      'APPROVAL_PENDING',
      expectedVersion,
    );
    if (!submitted) throw new Error('TRADE_PLAN_CONCURRENTLY_CHANGED');
    return submitted;
  }

  async createOrder(userId: string, plan: TradingPlan) {
    const existing = await this.repository.findOrderByPlan(userId, plan.id);
    if (existing) return { order: existing, duplicate: true };
    if (plan.state !== 'SUBMITTED') throw new Error('TRADE_PLAN_NOT_SUBMITTED');
    if (!plan.approvedAt || !riskEnvelopeForPlan(plan)) throw new Error('TRADE_PLAN_APPROVAL_ENVELOPE_REQUIRED');
    const now = new Date().toISOString();
    const order: TradingOrder = {
      id: randomUUID(), userId, planId: plan.id, exchange: plan.exchange,
      stockBroker: plan.stockBroker ?? null,
      clientOrderId: `sj-${plan.exchange}-${plan.idempotencyKey.slice(0, 20)}`,
      exchangeOrderId: null, state: 'SUBMITTED', version: 0,
      requestedQuantity: plan.exchange === 'upbit' && plan.orderType === 'market' && plan.side === 'buy'
        ? null : plan.quantity ?? null,
      currentLimitPrice: plan.limitPrice ?? null,
      filledQuantity: 0, averageFillPrice: null, retryCount: 0, lastErrorCode: null,
      approvedPlanVersion: planVersion(plan),
      preSubmissionCheckedAt: null,
      preSubmissionDecision: null,
      preSubmissionSnapshot: null,
      createdAt: now, updatedAt: now,
    };
    const created = await this.repository.createOrderAtomic(
      order,
      this.orderEvent(order, null, 'SUBMITTED', 'ORDER_CREATED', {
        accountMode: plan.accountMode,
        approvedPlanVersion: order.approvedPlanVersion,
        riskEnvelopeVersion: riskEnvelopeForPlan(plan)?.version ?? null,
      }),
      'SUBMITTED',
    );
    if (!created) throw new Error('TRADE_ORDER_ATOMIC_CREATE_FAILED');
    return { order: created.order, duplicate: !created.inserted };
  }

  async transition(order: TradingOrder, toState: TradingOrderState, reason: string, metadata: Record<string, unknown> = {}) {
    const from = order.state;
    assertOrderTransition(from, toState);
    const next: TradingOrder = { ...order, state: toState, updatedAt: new Date().toISOString() };
    if (typeof metadata.exchangeOrderId === 'string') next.exchangeOrderId = metadata.exchangeOrderId;
    if (typeof metadata.filledQuantity === 'number') {
      next.filledQuantity = metadata.filledQuantity;
      // 잔여수량 정의: 요청 - 체결. 이 갱신이 빠지면 전량 체결 뒤에도
      // remainingQuantity 가 요청수량으로 남아 통합저널 정합성 경고가 반복된다.
      const requested = Number.isFinite(Number(next.requestedQuantity))
        ? Number(next.requestedQuantity) : Number(metadata.filledQuantity);
      next.remainingQuantity = subtractQuantity(requested, Number(metadata.filledQuantity));
    }
    if (typeof metadata.averageFillPrice === 'number') next.averageFillPrice = metadata.averageFillPrice;
    if (typeof metadata.feeAmount === 'number' && Number.isFinite(metadata.feeAmount) && metadata.feeAmount >= 0) next.feeAmount = metadata.feeAmount;
    if (typeof metadata.feeCurrency === 'string' && metadata.feeCurrency.trim()) next.feeCurrency = metadata.feeCurrency.trim().toUpperCase();
    // Synthetic cost/FX evidence is accepted only on the server's actual
    // Paper FILLED transition. Ordinary Live, manual and mock executions
    // cannot use this metadata to make an unverified Paper profit.
    if (toState === 'FILLED' && reason === 'PAPER_BROKER_FILLED') {
      // A caller may supply an old/corrupted serialized order. Never inherit
      // a stored funding certificate on a new simulated fill. It must be
      // reissued in-process, bound to this exact terminal exit.
      next.paperFundingSettlementEvidence = null;
      const paperPlan = await this.repository.getPlan(order.userId, order.planId);
      if (paperPlan?.accountMode === 'paper' && paperPlan.exchange === order.exchange) {
        const usMarket = ['US', 'USD', 'US_STOCK', 'NASDAQ', 'NYSE', 'AMEX'].includes(
          String(paperPlan.market).toUpperCase(),
        ) || ['NASDAQ', 'NYSE', 'AMEX'].includes(String(paperPlan.stockExchange ?? '').toUpperCase());
        const nativeCurrency = paperPlan.exchange === 'bitget' ? 'USDT'
          : paperPlan.exchange === 'upbit' || !usMarket ? 'KRW' : 'USD';
        const expectedFx = nativeCurrency === 'KRW' ? 'NATIVE_KRW'
          : nativeCurrency === 'USD' ? 'YAHOO:USDKRW=X' : 'UPBIT:KRW-USDT';
        const receivedPolicy = metadata.trustedPaperCostPolicyId;
        if (typeof receivedPolicy === 'string'
          && /^server-paper-cost-v1:[a-zA-Z0-9_.:-]{1,96}$/u.test(receivedPolicy)
          && metadata.taxCurrency === nativeCurrency
          && typeof metadata.taxAmount === 'number'
          && Number.isFinite(metadata.taxAmount) && metadata.taxAmount >= 0
          && metadata.taxAmount <= (next.averageFillPrice ?? 0) * next.filledQuantity
          && next.feeCurrency === nativeCurrency
          && typeof next.feeAmount === 'number' && Number.isFinite(next.feeAmount)
          && next.feeAmount >= 0) {
          next.taxAmount = metadata.taxAmount;
          next.taxCurrency = nativeCurrency;
        }
        // A JSON payload cannot create a funding certificate. Only a server
        // in-process issuer bound to a real simulated reducing close can do so.
        const funding = metadata.paperFundingSettlementEvidence;
        const fillAtMs = typeof metadata.paperFillObservedAt === 'string'
          ? Date.parse(metadata.paperFillObservedAt) : Number.NaN;
        const persistedAtMs = Date.parse(next.updatedAt);
        if (paperPlan.exchange === 'bitget'
          && paperPlan.executionMode === 'automatic'
          && paperPlan.reduceOnly === true
          && isProtectedPaperFundingCertificate(funding)
          && funding.exitBrokerOrderId === next.exchangeOrderId
          && Number.isSafeInteger(funding.eventCount)
          && funding.eventCount >= 0
          && /^[0-9a-f]{64}$/u.test(funding.eventDigest)
          // The server captured the economic fill timestamp BEFORE reading public history.
          // Slow-but-bounded proof collection must not forge a different holding interval.
          && Number.isFinite(fillAtMs) && Number.isFinite(persistedAtMs)
          && new Date(fillAtMs).toISOString() === metadata.paperFillObservedAt
          && fillAtMs >= Date.parse(order.updatedAt)
          && fillAtMs <= persistedAtMs
          && persistedAtMs - fillAtMs <= 120_000
          && Math.abs(Date.parse(funding.coveredThroughAt) - fillAtMs) <= 1_000
          && Date.parse(funding.attestedAt) >= fillAtMs
          && Date.parse(funding.attestedAt) <= persistedAtMs + 5_000) {
          const references = paperPlan.signalReasons.filter(
            reason => reason.startsWith('AUTO_EXIT_ENTRY_ORDER:'));
          if (references.length === 1) {
            const entry = await this.repository.getOrder(
              order.userId, references[0]!.slice('AUTO_EXIT_ENTRY_ORDER:'.length));
            if (entry?.state === 'FILLED' && entry.exchange === 'bitget'
              && entry.exchangeOrderId === funding.entryBrokerOrderId
              && entry.userId === order.userId) {
              next.updatedAt = new Date(fillAtMs).toISOString();
              next.paperFundingSettlementEvidence = Object.freeze({ ...funding });
            }
          }
        }
        const quote = metadata.settlementFxEvidence;
        if (quote && typeof quote === 'object' && !Array.isArray(quote)) {
          const value = quote as Record<string, unknown>;
          const rate = value.krwPerQuoteCurrency;
          const quoteMs = typeof value.observedAt === 'string'
            ? Date.parse(value.observedAt) : Number.NaN;
          const nowMs = Date.parse(next.updatedAt);
          const ageMax = nativeCurrency === 'USD' ? 86_400_000
            : nativeCurrency === 'USDT' ? 600_000 : 300_000;
          if (typeof rate === 'number' && Number.isFinite(rate) && rate > 0
            && (nativeCurrency !== 'KRW' || rate === 1)
            && value.source === expectedFx
            && Number.isFinite(quoteMs) && Number.isFinite(nowMs)
            && quoteMs <= nowMs + 5_000 && nowMs - quoteMs <= ageMax) {
            next.settlementFxEvidence = Object.freeze({
              krwPerQuoteCurrency: rate,
              source: expectedFx,
              observedAt: new Date(quoteMs).toISOString(),
            });
          }
        }
      }
    }
    // A state of FILLED is not evidence of an execution. Never persist the
    // terminal state with zero/missing quantity or price in any market.
    // A provider acknowledgement alone cannot reconstruct an actual fill.
    if (toState === 'FILLED' && (
      !Number.isFinite(next.filledQuantity) || next.filledQuantity <= 0
      || !Number.isFinite(next.averageFillPrice) || next.averageFillPrice == null
      || next.averageFillPrice <= 0
    )) {
      throw new Error('TRADE_FILLED_EXECUTION_EVIDENCE_REQUIRED');
    }
    if (typeof metadata.errorCode === 'string') next.lastErrorCode = metadata.errorCode;
    if (typeof metadata.preSubmissionCheckedAt === 'string') next.preSubmissionCheckedAt = metadata.preSubmissionCheckedAt;
    if (metadata.preSubmissionDecision && typeof metadata.preSubmissionDecision === 'object') {
      next.preSubmissionDecision = metadata.preSubmissionDecision as TradingRiskDecision;
    }
    if (metadata.preSubmissionSnapshot && typeof metadata.preSubmissionSnapshot === 'object') {
      next.preSubmissionSnapshot = metadata.preSubmissionSnapshot as TradingMarketSnapshot;
    }

    let result = await this.repository.transitionOrderAtomic(
      next,
      from,
      orderVersion(order),
      this.orderEvent(next, from, toState, reason, metadata),
    );

    if (!result.applied && authoritativeFillCorrection(result.order, next, toState, reason)) {
      const corrected: TradingOrder = {
        ...result.order,
        ...next,
        state: 'FILLED',
        version: orderVersion(result.order),
        updatedAt: new Date().toISOString(),
      };
      result = await this.repository.transitionOrderAtomic(
        corrected,
        'CANCELED',
        orderVersion(result.order),
        this.orderEvent(corrected, 'CANCELED', 'FILLED', 'EXCHANGE_FILL_CORRECTED_AFTER_CANCEL_RACE', {
          ...metadata,
          previousTerminalState: 'CANCELED',
          correctedFilledQuantity: corrected.filledQuantity,
          orderSubmissionAttempted: false,
        }),
      );
    }

    Object.assign(order, result.order);
    const escalationCodes: string[] = [];
    if (typeof metadata.errorCode === 'string') escalationCodes.push(metadata.errorCode);
    // 주문이 RECOVERY_REQUIRED 라는 이유만으로 전역 긴급정지를 걸면 안 된다.
    // 서버 재시작 대조(SERVER_RESTART_RECONCILIATION_REQUIRED)나 설정/권한 때문에
    // 조회만 막힌 경우에도 전역 정지가 걸려, 아무도 누르지 않으면 자동매매가
    // 조용히 멈춘다(24시간 운용 불가). 실제로 거래소에 주문을 보냈고 그 결과를
    // 모르는 경우(orderSubmissionAttempted && submissionOutcome==='unknown')에만 건다.
    if (order.state === 'RECOVERY_REQUIRED'
      && metadata.orderSubmissionAttempted === true
      && metadata.submissionOutcome === 'unknown') {
      escalationCodes.push('ORDER_STATE_UNKNOWN', 'EXECUTION_RECONCILIATION_FAILED');
    }
    if (escalationCodes.length > 0) {
      await tripKillSwitchForRiskFailure({
        repository: this.repository,
        userId: order.userId,
        blockCodes: escalationCodes,
        // Kill scope follows the order's plan; an unreadable plan counts as a LIVE entry.
        plan: await this.killSwitchPlan(order.userId, order.planId),
      });
    }
    return order;
  }

  async recoverOpenOrders(userId: string) {
    const orders = await this.repository.listOrders(userId);
    const recoverable = orders.filter((order) => [
      'SUBMITTED', 'ACCEPTED', 'PARTIALLY_FILLED', 'CANCEL_REQUESTED', 'RECOVERY_REQUIRED',
    ].includes(order.state));
    for (const order of recoverable) {
      if (order.state !== 'RECOVERY_REQUIRED') {
        await this.transition(order, 'RECOVERY_REQUIRED', 'SERVER_RESTART_RECONCILIATION_REQUIRED');
      } else {
        await tripKillSwitchForRiskFailure({
          repository: this.repository,
          userId,
          blockCodes: ['ORDER_STATE_UNKNOWN', 'EXECUTION_RECONCILIATION_FAILED'],
          plan: await this.killSwitchPlan(userId, order.planId),
        });
      }
    }
    return recoverable;
  }

  async invalidatePlan(userId: string, planId: string) {
    const plan = await this.repository.getPlan(userId, planId);
    if (!plan) throw new Error('TRADE_PLAN_NOT_FOUND');
    const order = await this.repository.findOrderByPlan(userId, planId);
    if (!order) {
      if (plan.state === 'APPROVAL_PENDING' || plan.state === 'PLANNED') {
        const expired = { ...plan, state: 'EXPIRED' as const, updatedAt: new Date().toISOString() };
        await this.repository.compareAndSetPlan(expired, plan.state, planVersion(plan));
      }
      return { plan, order: null, filledQuantityPreserved: 0 };
    }
    if (order.state === 'ACCEPTED' || order.state === 'PARTIALLY_FILLED') {
      assertCancellationAllowed(plan);
      await this.transition(order, 'CANCEL_REQUESTED', 'SIGNAL_INVALIDATED_CANCEL_UNFILLED_REMAINDER', {
        filledQuantity: order.filledQuantity,
        invalidateAction: plan.invalidateAction ?? 'hold',
      });
    }
    return { plan, order, filledQuantityPreserved: order.filledQuantity };
  }

  private orderEvent(
    order: TradingOrder,
    fromState: TradingOrderState | null,
    toState: TradingOrderState,
    reason: string,
    metadata: Record<string, unknown>,
  ): TradingOrderEvent {
    return {
      id: randomUUID(), userId: order.userId, orderId: order.id, fromState, toState,
      reason, metadata, createdAt: new Date().toISOString(),
    };
  }
}
