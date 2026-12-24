import { logger } from '../lib/logger';
import { deliverMemberNotification } from './notification.service';
import {
  buildTelegramSignalIntelligenceInput,
  collectTelegramSignalIntelligence,
  type TelegramSignalDeliveryContext,
  type TelegramSignalIntelligenceEvidence,
} from './telegram-investment-intelligence.service';
import {
  fanoutMemberHoldingScannerAlert,
  type MemberHoldingProducerSummary,
} from './member-holdings-telegram-producer.service';
import type { ScannerAlertCandidate, ScannerSignalCard } from './scanner-signal.types';
import {
  telegramMarketRoomChatId,
  telegramMarketRoomForLane,
  telegramStockLaneForMarket,
  type TelegramMarketRoom,
} from './telegram-market-room.service';
import { markTelegramSignalAnnounced } from './telegram-signal-followup.service';
import { evaluateCardCalcVerdict, calcVerdictAlertsAllowed, CALC_VERDICT_THRESHOLDS } from './scanner-calc-verdict';
import {
  sendTelegramAlert,
  sendTelegramAlertWithReceipt,
  type TelegramAlertInput,
  type TelegramAlertResult,
  type TelegramDeliveryReceipt,
} from './telegram-notification.service';
import {
  evaluateTelegramSignalFreshness,
  type TelegramSignalFreshness,
} from './telegram-signal-freshness.service';

/**
 * 알림 자격 하드 가드(전달 계층).
 * B/C/D 등급 · 노이즈 필터 탈락은 텔레그램·인앱·보유자 팬아웃 모두 금지.
 */
export function scannerAlertNotificationEligible(
  alert: Pick<ScannerAlertCandidate, 'signalGrade' | 'signalQualityPass'>,
): boolean {
  if (alert.signalGrade != null && alert.signalGrade !== 'S' && alert.signalGrade !== 'A') return false;
  if (alert.signalQualityPass === false) return false;
  return true;
}

export type ScannerTelegramSender = (
  input: TelegramAlertInput,
) => Promise<TelegramAlertResult>;

export type ScannerTelegramRoom = TelegramMarketRoom;
export type ScannerTelegramRoomResolver = (room: ScannerTelegramRoom) => string | null;
export type ScannerMemberHoldingProducer = (
  alert: ScannerAlertCandidate,
) => Promise<MemberHoldingProducerSummary>;
export type ScannerTelegramDeliveryContext = TelegramSignalDeliveryContext & {
  memberId?: string;
};
export type ScannerMemberNotificationDeliverer = typeof deliverMemberNotification;

const MAX_RICH_ALERTS_PER_BATCH = 3;
/**
 * 텔레그램 스캐너 알림 발송이 명시적으로 활성화되었는지 확인.
 * - LIVE_TELEGRAM_ACTIVATION_APPROVED === 'true'  (운영 게이트)
 * - 또는 TELEGRAM_INTELLIGENCE_WORKER_ENABLED === 'true' (워커 게이트)
 */
export function isTelegramDeliveryActivated(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    env.LIVE_TELEGRAM_ACTIVATION_APPROVED === 'true' ||
    env.TELEGRAM_INTELLIGENCE_WORKER_ENABLED === 'true'
  );
}

function entryReference(alert: ScannerAlertCandidate): number | null {
  if (!alert.entryZone) return null;
  const { from, to } = alert.entryZone;
  if (!Number.isFinite(from) || !Number.isFinite(to) || from <= 0 || to <= 0) return null;
  return (from + to) / 2;
}

function planPercent(alert: ScannerAlertCandidate, price: number | null): number | null {
  const entry = entryReference(alert);
  if (entry == null || price == null || !Number.isFinite(price) || price <= 0) return null;
  const raw = alert.direction === 'SHORT'
    ? ((entry - price) / entry) * 100
    : ((price - entry) / entry) * 100;
  return Number(raw.toFixed(2));
}

function formatPlanPercent(value: number | null): string {
  if (value == null) return 'N/A';
  return `${value >= 0 ? '+' : ''}${value.toFixed(2)}%`;
}

function signalLabel(alert: ScannerAlertCandidate): string {
  if (alert.assetClass === 'coin_futures') return alert.direction === 'SHORT' ? 'SHORT' : 'LONG';
  return '매수';
}

function formatTargetPlan(alert: ScannerAlertCandidate): string {
  if (!alert.targets.length) return 'N/A';
  return alert.targets.slice(0, 3).map((target, index) =>
    `TP${index + 1} ${target} (${formatPlanPercent(planPercent(alert, target))})`).join(' · ');
}

function tradePlanLines(alert: ScannerAlertCandidate): string[] {
  const entry = alert.entryZone
    ? `${alert.entryZone.from}~${alert.entryZone.to}`
    : 'N/A';
  const stop = alert.stopLoss == null ? 'N/A' : String(alert.stopLoss);
  const actionState = alert.orderSubmitted || alert.exchangeRequestSent
    ? '실행 상태 확인 필요'
    : '주문 미제출 · 거래소 요청 없음';
  return [
    `신호: ${signalLabel(alert)}`,
    `진입구간: ${entry}`,
    `목표가: ${formatTargetPlan(alert)}`,
    `손절/무효: ${stop} (${formatPlanPercent(planPercent(alert, alert.stopLoss))})`,
    `주문상태: ${actionState}`,
  ];
}

function pricePlanDetails(alert: ScannerAlertCandidate): string {
  const lines = ['🚨 진입가능', ...tradePlanLines(alert)];
  if (alert.evidence.length) lines.push(`판단 이유: ${alert.evidence.slice(0, 4).join(' · ')}`);
  else lines.push('판단 이유: N/A');
  return lines.join('\n');
}

export function scannerInAppNotificationInput(
  alert: ScannerAlertCandidate,
  context: ScannerTelegramDeliveryContext = {},
): Parameters<typeof deliverMemberNotification>[0] | null {
  const memberId = context.memberId?.trim();
  if (!memberId) return null;
  if (!scannerAlertNotificationEligible(alert)) return null;
  if (alert.assetClass === 'stock' && alert.direction !== 'LONG') return null;
  if (alert.assetClass === 'coin_spot' && alert.direction !== 'LONG') return null;
  if (alert.assetClass === 'coin_futures' && alert.direction !== 'LONG' && alert.direction !== 'SHORT') return null;
  const stockLane = alert.assetClass === 'stock' ? telegramStockLaneForMarket(alert.market) : null;
  if (alert.assetClass === 'stock' && !stockLane) return null;

  const lane = alert.assetClass === 'coin_futures'
    ? '코인선물'
    : alert.assetClass === 'coin_spot'
      ? '코인현물'
      : stockLane === 'US_STOCK'
        ? '미국주식'
        : '국내주식';
  const reasons = alert.evidence.map((item) => item.trim()).filter(Boolean).slice(0, 3);
  return {
    memberId,
    type: alert.direction === 'SHORT' ? 'ai_sell_signal' : 'ai_strong_buy',
    title: `검색기 ${signalLabel(alert)} 신호 · ${alert.symbol}`,
    body: `${lane}${reasons.length ? ` · 근거 ${reasons.join(' / ')}` : ''} · 실제 주문/체결 아님`,
    url: '/scanner',
    app: true,
    push: false,
    metadata: {
      source: 'SCANNER',
      signalId: alert.signalId,
      idempotencyKey: alert.idempotencyKey,
      assetClass: alert.assetClass,
      market: alert.market,
      symbol: alert.symbol,
      direction: alert.direction,
      state: alert.state,
      timeframe: context.timeframe ?? null,
      generatedAt: context.generatedAt ?? null,
    },
  };
}

async function runScannerInAppNotification(
  alert: ScannerAlertCandidate,
  context: ScannerTelegramDeliveryContext,
  deliver: ScannerMemberNotificationDeliverer,
): Promise<void> {
  const input = scannerInAppNotificationInput(alert, context);
  if (!input) return;
  try {
    await deliver(input);
  } catch (error) {
    logger.warn(
      {
        signalId: alert.signalId,
        memberId: input.memberId,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      },
      'scanner in-app notification_history delivery failed open',
    );
  }
}

export function scannerTelegramRoomFor(
  alert: Pick<ScannerAlertCandidate, 'assetClass' | 'market'>,
): ScannerTelegramRoom | null {
  if (alert.assetClass === 'coin_spot') return telegramMarketRoomForLane('CRYPTO_SPOT');
  if (alert.assetClass === 'coin_futures') return telegramMarketRoomForLane('CRYPTO_FUTURES');
  if (alert.assetClass !== 'stock') return null;
  const lane = telegramStockLaneForMarket(alert.market);
  return lane ? telegramMarketRoomForLane(lane) : null;
}

export function scannerTelegramRoomChatId(room: ScannerTelegramRoom): string | null {
  // Dedicated rooms are mandatory: never send a market signal to a shared legacy room.
  return telegramMarketRoomChatId(room, process.env);
}

export function scannerTelegramInput(
  alert: ScannerAlertCandidate,
  resolveRoomChatId: ScannerTelegramRoomResolver = scannerTelegramRoomChatId,
): TelegramAlertInput | null {
  if (!scannerAlertNotificationEligible(alert)) return null;
  if (alert.state !== 'APPROVAL_PENDING' && alert.state !== 'READY_FOR_APPROVAL') return null;

  const room = scannerTelegramRoomFor(alert);
  if (!room) return null;
  const destinationChatId = resolveRoomChatId(room);
  if (!destinationChatId) return null;

  if (alert.assetClass === 'stock') {
    if (alert.direction !== 'LONG') return null;
    return {
      type: 'strong_buy',
      symbol: alert.symbol,
      market: alert.market,
      details: pricePlanDetails(alert),
      dedupeKey: alert.idempotencyKey,
      destinationChatId,
    };
  }

  if (alert.assetClass === 'coin_spot') {
    if (alert.direction !== 'LONG') return null;
    return {
      type: 'crypto_spot_buy',
      symbol: alert.symbol,
      market: alert.market,
      details: pricePlanDetails(alert),
      dedupeKey: alert.idempotencyKey,
      destinationChatId,
    };
  }

  if (alert.assetClass === 'coin_futures') {
    if (alert.direction !== 'LONG' && alert.direction !== 'SHORT') return null;
    return {
      type: alert.direction === 'LONG' ? 'crypto_futures_long' : 'crypto_futures_short',
      symbol: alert.symbol,
      market: alert.market,
      details: pricePlanDetails(alert),
      dedupeKey: alert.idempotencyKey,
      destinationChatId,
    };
  }

  return null;
}

function normalizeRichTradePlan(
  input: TelegramAlertInput,
  alert: ScannerAlertCandidate,
): TelegramAlertInput {
  if (!input.details) return input;
  const lines = input.details.split('\n');
  // buildTelegramSignalIntelligenceInput puts its legacy compact price-plan on
  // line 2. Replace only that canonical line so evidence/news/AI stay intact.
  if (lines.length >= 2) lines.splice(1, 1, ...tradePlanLines(alert));
  else lines.push(...tradePlanLines(alert));
  return { ...input, details: lines.join('\n') };
}

function removeStaleTelegramOrderButtons(buttons: TelegramAlertInput['buttons']): TelegramAlertInput['buttons'] {
  if (!buttons) return buttons;
  // Keep charts and news links, but never render a stale order-review button.
  return buttons.map((row) => row.filter((button) => {
    try {
      const parsed = new URL(button.url);
      return parsed.pathname.replace(/\/+$/u, '') !== '/telegram-order';
    } catch {
      return false;
    }
  })).filter((row) => row.length > 0);
}

function freshnessWarning(freshness: TelegramSignalFreshness): string | null {
  if (freshness.status === 'FRESH') return null;
  if (freshness.status === 'PARTIAL') return '⚠️ 일부 Evidence 미확인 · 표시된 근거만 사용';
  return '⛔ 재검증 전 실시간 신호로 사용 금지';
}

export function addTelegramSignalFreshness(
  input: TelegramAlertInput,
  alert: ScannerAlertCandidate,
  context: TelegramSignalDeliveryContext,
  evidence: TelegramSignalIntelligenceEvidence | null = null,
  nowMs?: number,
): TelegramAlertInput {
  const freshness = evaluateTelegramSignalFreshness({
    generatedAt: context.generatedAt,
    expiresAt: alert.expiresAt,
    chart: evidence?.chart ?? null,
    warnings: evidence?.warnings ?? [],
    nowMs,
  });
  const warning = freshnessWarning(freshness);
  const lines = input.details ? input.details.split('\n') : [];

  if (freshness.status !== 'FRESH' && warning) lines.push(warning);
  const actionable = freshness.status === 'FRESH'
    && (alert.state === 'APPROVAL_PENDING' || alert.state === 'READY_FOR_APPROVAL')
    && !alert.orderSubmitted && !alert.exchangeRequestSent;
  return {
    ...input,
    details: lines.join('\n'),
    buttons: actionable ? input.buttons : removeStaleTelegramOrderButtons(input.buttons),
  };
}

async function richInput(
  base: TelegramAlertInput,
  alert: ScannerAlertCandidate,
  context: TelegramSignalDeliveryContext,
): Promise<TelegramAlertInput> {
  if (process.env.TELEGRAM_SIGNAL_RICH_MEDIA_ENABLED !== 'true') {
    return addTelegramSignalFreshness(base, alert, context);
  }
  try {
    const evidence = await collectTelegramSignalIntelligence(alert, context);
    return addTelegramSignalFreshness(
      normalizeRichTradePlan(
        buildTelegramSignalIntelligenceInput(base, alert, evidence, context),
        alert,
      ),
      alert,
      context,
      evidence,
    );
  } catch (error) {
    logger.warn(
      { signalId: alert.signalId, errorName: error instanceof Error ? error.name : 'UnknownError' },
      'scanner Telegram rich evidence unavailable; falling back to base alert',
    );
    return addTelegramSignalFreshness(base, alert, context);
  }
}

async function runMemberHoldingProducer(
  alert: ScannerAlertCandidate,
  producer: ScannerMemberHoldingProducer,
): Promise<void> {
  try {
    const result = await producer(alert);
    if (result.status === 'DISABLED' || result.status === 'UNSUPPORTED_ASSET') return;
    logger.info(
      {
        symbol: alert.symbol,
        memberHoldingsStatus: result.status,
        matchedCount: result.matchedCount,
        policyCount: result.policyCount,
        skippedCount: result.skippedCount,
        errorCount: result.errorCount,
      },
      'member holdings Telegram producer evaluated scanner alert',
    );
  } catch (error) {
    logger.warn(
      {
        symbol: alert.symbol,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      },
      'member holdings Telegram producer failed closed',
    );
  }
}

export async function deliverScannerTelegramAlerts(
  alerts: ScannerAlertCandidate[],
  sender: ScannerTelegramSender = sendTelegramAlert,
  resolveRoomChatId: ScannerTelegramRoomResolver = scannerTelegramRoomChatId,
  context: ScannerTelegramDeliveryContext = {},
  memberHoldingProducer: ScannerMemberHoldingProducer = fanoutMemberHoldingScannerAlert,
  memberNotificationDeliverer: ScannerMemberNotificationDeliverer = deliverMemberNotification,
): Promise<void> {
  const eligibleAlerts = alerts.filter((alert) => scannerAlertNotificationEligible(alert));
  if (eligibleAlerts.length !== alerts.length) {
    logger.info(
      { received: alerts.length, eligible: eligibleAlerts.length, blocked: alerts.length - eligibleAlerts.length },
      'scanner alerts blocked by grade/quality guard (B/C/D never notified)',
    );
  }
  alerts = eligibleAlerts;
  if (alerts.length === 0) return;

  // 실운영 게이트: 명시적 활성화가 없으면 텔레그램 시도 없이 in-app 만 실행.
  // 테스트/모킹 경로(sender !== sendTelegramAlert)는 그대로 통과시켜 기존 계약 유지.
  if (sender === sendTelegramAlert && !isTelegramDeliveryActivated()) {
    await Promise.all(
      alerts.map((alert) =>
        runScannerInAppNotification(alert, context, memberNotificationDeliverer),
      ),
    );
    return;
  }

  await Promise.all(alerts.map(async (alert, index) => {
    // Central app history is member-scoped to the authenticated scanner caller
    // and uses the existing notification_history writer. Push remains disabled.
    const inAppEvaluation = runScannerInAppNotification(alert, context, memberNotificationDeliverer);
    // Start the independently default-off member path without serializing the
    // existing public-room path behind member DB/quote/Telegram latency.
    const memberEvaluation = runMemberHoldingProducer(alert, memberHoldingProducer);

    const base = scannerTelegramInput(alert, resolveRoomChatId);
    if (!base) {
      await Promise.all([inAppEvaluation, memberEvaluation]);
      return;
    }
    const input = index < MAX_RICH_ALERTS_PER_BATCH
      ? await richInput(base, alert, context)
      : addTelegramSignalFreshness(base, alert, context);

    let result: TelegramAlertResult;
    let receipt: TelegramDeliveryReceipt | null = null;
    try {
      if (sender === sendTelegramAlert) {
        const tracked = await sendTelegramAlertWithReceipt(input);
        result = tracked.ok ? { ok: true, attempts: tracked.attempts } : tracked;
        receipt = tracked.ok ? tracked.receipt : null;
      } else {
        result = await sender(input);
      }
    } catch (error) {
      logger.warn(
        {
          alertType: input.type,
          errorName: error instanceof Error ? error.name : 'UnknownError',
        },
        'scanner Telegram delivery failed open',
      );
      await Promise.all([inAppEvaluation, memberEvaluation]);
      return;
    }

    if (result.ok) {
      try {
        await markTelegramSignalAnnounced(alert, Date.now(), undefined, receipt);
      } catch (error) {
        logger.warn(
          {
            signalId: alert.signalId,
            alertType: input.type,
            errorName: error instanceof Error ? error.name : 'UnknownError',
          },
          'scanner Telegram initial alert lacks durable followup checkpoint; failing closed until persistence recovers',
        );
        await Promise.all([inAppEvaluation, memberEvaluation]);
        throw error;
      }
    }
    await Promise.all([inAppEvaluation, memberEvaluation]);
  }));
}

/**
 * 계산식 판정 기반 스캐너 텔레그램 알림(2026-12-22).
 * 기존 S/A 등급·확정 체인(APPROVAL_PENDING) 알림과 별도로, 계산 점수 65점 이상이면서
 * 시장이 열려 있는 카드만 최대 MAX_CALC_ALERTS_PER_BATCH건 전송한다.
 * - 장 마감/저유량 시간대 카드는 보내지 않는다(실시간 매수 알림 오해 방지).
 * - 전용 방(시장별 CHAT_ID)이 없으면 대표 공용 채팅(TELEGRAM_CHAT_ID)으로 보낸다.
 * - 같은 봉(observedAt)의 같은 종목·방향은 중복 전송하지 않는다(dedupeKey + 쿨다운).
 */
const MAX_CALC_ALERTS_PER_BATCH = 5;
const CALC_ALERT_DUPLICATE_WINDOW_MS = 45 * 60_000;
const CALC_ALERT_COOLDOWN_MS = 20 * 60_000;
const CALC_ALERT_MIN_SIGNAL_WINDOW_MS = 60 * 60_000;
const CALC_ALERT_MAX_SIGNAL_WINDOW_MS = 24 * 60 * 60_000;

/**
 * [2026-12-24] 신호검색기 계산 알림의 중복 판정 키.
 * 같은 종목·방향의 신호는 스캔할 때마다 가격·observedAt만 바뀌므로(예: 100원 신호 후
 * 99/98/97원에서 동일 신호가 다시 통과), 관측시각을 키에 넣으면 같은 신호가
 * 계속 새 신호로 발송된다(실측: AAOIUSDT SHORT 10:42/11:34/12:44 3회, ALT 2회).
 * 키는 시장·종목·방향만으로 고정하고, 중복창은 카드 만료시각까지로 둔다.
 */
export function scannerCalcAlertDedupeKey(
  card: Pick<ScannerSignalCard, 'market' | 'symbol' | 'direction'>,
): string {
  return `calc:${card.market}:${card.symbol}:${card.direction}`;
}

export function scannerCalcAlertDuplicateWindowMs(
  card: Pick<ScannerSignalCard, 'expiresAt'>,
  nowMs: number = Date.now(),
): number {
  const expiresAtMs = Date.parse(card.expiresAt ?? '');
  if (!Number.isFinite(expiresAtMs)) return CALC_ALERT_DUPLICATE_WINDOW_MS;
  const remaining = expiresAtMs - nowMs;
  if (!(remaining > 0)) return CALC_ALERT_MIN_SIGNAL_WINDOW_MS;
  return Math.max(CALC_ALERT_MIN_SIGNAL_WINDOW_MS, Math.min(remaining, CALC_ALERT_MAX_SIGNAL_WINDOW_MS));
}

function calcAlertDestination(card: ScannerSignalCard): string | null {
  const room = scannerTelegramRoomFor(card);
  const dedicated = room ? scannerTelegramRoomChatId(room) : null;
  return dedicated ?? process.env.TELEGRAM_CHAT_ID?.trim() ?? null;
}

function calcAlertType(card: ScannerSignalCard): TelegramAlertInput['type'] | null {
  if (card.assetClass === 'stock') return card.direction === 'LONG' ? 'strong_buy' : null;
  if (card.assetClass === 'coin_spot') return card.direction === 'LONG' ? 'crypto_spot_buy' : null;
  if (card.assetClass === 'coin_futures') {
    if (card.direction === 'LONG') return 'crypto_futures_long';
    if (card.direction === 'SHORT') return 'crypto_futures_short';
    return null;
  }
  return null;
}

function calcPriceText(value: number | null | undefined, currency: string): string {
  if (value == null || !Number.isFinite(value) || value <= 0) return '미확인';
  const digits = currency === 'KRW' || Math.abs(value) >= 1000 ? 0 : Math.abs(value) >= 1 ? 2 : 6;
  return `${value.toLocaleString('en-US', { maximumFractionDigits: digits })} ${currency}`;
}

export async function deliverScannerCalcTelegramAlerts(
  cards: readonly ScannerSignalCard[],
  context: ScannerTelegramDeliveryContext = {},
  sender: ScannerTelegramSender = sendTelegramAlert,
): Promise<{ considered: number; delivered: number; skipped: number }> {
  const eligible = cards
    .map((card) => ({ card, calc: evaluateCardCalcVerdict(card) }))
    .filter(({ card, calc }) => calc.verdict === 'PASS'
      && calcVerdictAlertsAllowed(calc.codes)
      && calcAlertType(card) != null
      && card.dataState !== 'unavailable')
    .sort((a, b) => b.calc.score - a.calc.score)
    .slice(0, MAX_CALC_ALERTS_PER_BATCH);
  if (!eligible.length) return { considered: 0, delivered: 0, skipped: 0 };

  let delivered = 0;
  let skipped = 0;
  await Promise.all(eligible.map(async ({ card, calc }) => {
    const type = calcAlertType(card);
    const destinationChatId = calcAlertDestination(card);
    if (!type || !destinationChatId) {
      skipped += 1;
      return;
    }
    const entry = card.pricePlan?.entryZone;
    const entryText = entry ? `${calcPriceText(entry.from, card.currency)} ~ ${calcPriceText(entry.to, card.currency)}` : calcPriceText(card.price, card.currency);
    const targets = (card.pricePlan?.targets ?? []).filter((v) => Number.isFinite(v) && v > 0).slice(0, 2)
      .map((v) => calcPriceText(v, card.currency)).join(' / ') || '미확인';
    const sq = card.signalQuality;
    const modeLabel = sq?.strategyMode === 'scalping' ? '단타'
      : sq?.strategyMode === 'position' ? '포지션'
        : sq?.strategyMode === 'swing' ? '스윙'
          : '전략';
    const horizonLine = sq?.horizonLabel
      ? `⏱ ${modeLabel} · ${sq.horizonLabel} 보유`
      : null;
    const hs = sq?.horizonStats ?? null;
    const statsLine = hs && hs.winRatePct != null
      ? `📈 승률 ${hs.winRatePct.toFixed(0)}%${hs.target1HitPct != null ? ` · 목표(1.5R) 도달 ${hs.target1HitPct.toFixed(0)}%` : ''}${hs.stopPct != null ? ` · 손절 ${hs.stopPct.toFixed(0)}%` : ''}${hs.timeoutPct != null ? ` · 시간종료 ${hs.timeoutPct.toFixed(0)}%` : ''} (n=${hs.sampleN}${hs.verified ? '' : ', 미검증'})`
      : (sq?.horizonNote ? `📈 확률 미확인 — ${sq.horizonNote}` : null);
    const exitRuleLine = hs?.exitRule ? `🧷 청산 규칙: ${hs.exitRule}` : null;
    const details = [
      `🧮 계산 점수 ${calc.score}점 (합격 기준 ${CALC_VERDICT_THRESHOLDS.pass}점)`,
      ...(horizonLine ? [horizonLine] : []),
      ...(statsLine ? [statsLine] : []),
      ...(exitRuleLine ? [exitRuleLine] : []),
      `현재가 ${calcPriceText(card.price, card.currency)}`,
      `진입 ${entryText}`,
      `손절 ${calcPriceText(card.pricePlan?.stopLoss, card.currency)} · 목표 ${targets}`,
      '추세 정렬·거래량·변동성·유동성·비용을 계산식으로 확인했습니다. 관측용 참고이며 주문 지시가 아닙니다.',
    ].join('\n');
    const displayedName = card.name && card.name !== card.symbol ? `${card.name} (${card.symbol})` : card.symbol;
    const input: TelegramAlertInput = {
      type,
      symbol: displayedName,
      market: card.market,
      currentPrice: card.price > 0 ? card.price : undefined,
      details,
      dedupeKey: scannerCalcAlertDedupeKey(card),
      duplicateWindowMs: scannerCalcAlertDuplicateWindowMs(card),
      cooldownMs: CALC_ALERT_COOLDOWN_MS,
      destinationChatId,
      linkPreview: false,
    };
    try {
      const result = await sender(input);
      if (result.ok) {
        delivered += 1;
        logger.info(
          { symbol: card.symbol, market: card.market, score: calc.score, alertType: type },
          'scanner calc Telegram alert delivered',
        );
      } else {
        skipped += 1;
      }
    } catch (error) {
      skipped += 1;
      logger.warn(
        { symbol: card.symbol, errorName: error instanceof Error ? error.name : 'UnknownError' },
        'scanner calc Telegram alert failed open',
      );
    }
  }));
  return { considered: eligible.length, delivered, skipped };
}
