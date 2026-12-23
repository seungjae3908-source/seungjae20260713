import { getSupabase, hasSupabaseServerKey } from '../../lib/supabase';
import { sendTelegramAlert } from '../../services/telegram-notification.service';
import { UserBrokerTelegramService } from './user-broker-telegram.service';
import { createSupabaseUserBrokerTelegramRepository } from './user-broker-telegram.repository';
import { HttpUserTelegramTransport, RoomFanoutTelegramTransport } from './user-broker-telegram.transport';
import type { NotificationDelivery, PortfolioSyncSink, TelegramTransport } from './user-broker-telegram.types';

const noopPortfolioSink: PortfolioSyncSink = { async accept() {} };
const STALE_SENDING_LEASE_MS = 2 * 60 * 1000;

// Storage failure circuit breaker:
// - Repeated storage failures (Supabase outage/timeout) must not spam logs
//   every tick. Warn once per "fresh failure episode".
// - While the circuit is open, listDue() short-circuits to [] so the worker
//   tick stays cheap and does not throw. Throw is preserved only for the
//   first failure of an episode so health() still reports it.
const STORAGE_CIRCUIT_BACKOFF_MS = [30_000, 60_000, 120_000, 300_000] as const;

function nextCircuitBackoffMs(consecutiveFailures: number): number {
  const idx = Math.min(
    Math.max(consecutiveFailures - 1, 0),
    STORAGE_CIRCUIT_BACKOFF_MS.length - 1,
  );
  return STORAGE_CIRCUIT_BACKOFF_MS[idx];
}

export type UserTelegramDeliveryWorkerHealth = Readonly<{
  enabled: boolean;
  lastTickAt: string | null;
  tickOk: boolean | null;
  deliveryConfirmed: boolean;
  lastConfirmedDeliveryAt: string | null;
  errorCode: string | null;
}>;

let telegramDeliveryWorkerHealth: UserTelegramDeliveryWorkerHealth = Object.freeze({
  enabled: false,
  lastTickAt: null,
  tickOk: null,
  deliveryConfirmed: false,
  lastConfirmedDeliveryAt: null,
  errorCode: null,
});

export function readUserTelegramDeliveryWorkerHealth() {
  return telegramDeliveryWorkerHealth;
}

// A successful contract check or an outdated delivery tick is not live readiness.
export function userTelegramDeliveryWorkerHealthy(
  health: UserTelegramDeliveryWorkerHealth,
  nowMs = Date.now(),
) {
  const lastTickMs = Date.parse(health.lastTickAt ?? '');
  const lastConfirmedMs = Date.parse(health.lastConfirmedDeliveryAt ?? '');
  return health.enabled === true
    && health.deliveryConfirmed === true
    && Number.isFinite(lastConfirmedMs)
    && lastConfirmedMs <= nowMs + 5_000
    && nowMs - lastConfirmedMs <= 24 * 60 * 60_000
    && health.tickOk === true
    && health.errorCode == null
    && Number.isFinite(nowMs)
    && Number.isFinite(lastTickMs)
    && lastTickMs <= nowMs + 5_000
    && nowMs - lastTickMs <= 360_000;
}

// A retry or dead letter is a delivery failure, even when the queue processor itself ran.
// Idle ticks cannot silently clear the failure. Require a confirmed outbound send.
export function telegramDeliveryTickConfirmed(
  previouslyConfirmed: boolean,
  result: Readonly<{ sent: number; retryScheduled: number; deadLetter: number }>,
) {
  if (result.retryScheduled > 0 || result.deadLetter > 0) return false;
  if (result.sent > 0) return true;
  return previouslyConfirmed;
}

// The newest persisted terminal outcome must be a real recent SENT receipt.
// A self-claimed healthy idle worker is insufficient, and a newer failure
// invalidates an earlier delivery receipt after restart.
export function verifiedRecentTelegramDeliveryReceipt(
  row: { state?: string | null; updated_at?: string | null } | null | undefined,
  nowMs = Date.now(),
): string | null {
  const observed = Date.parse(row?.updated_at ?? '');
  if (row?.state !== 'SENT' || !Number.isFinite(nowMs) || !Number.isFinite(observed)
    || observed > nowMs + 5_000 || nowMs - observed > 24 * 60 * 60_000) return null;
  return new Date(observed).toISOString();
}

export interface TelegramDeliveryWorkerSource {
  listDue(now: string, limit: number): Promise<Array<Pick<NotificationDelivery, 'userId' | 'id'>>>;
}

export class TelegramDeliveryWorker {
  private running = false;
  constructor(
    private readonly source: TelegramDeliveryWorkerSource,
    private readonly service: UserBrokerTelegramService,
    private readonly batchSize = 50,
  ) {}

  async runOnce(now = new Date()) {
    const result = {
      overlapSkipped: false,
      scanned: 0,
      processed: 0,
      sent: 0,
      retryScheduled: 0,
      deadLetter: 0,
      ordersSubmitted: 0 as const,
      ordersCancelled: 0 as const,
      privateBrokerRequests: 0 as const,
    };
    if (this.running) return { ...result, overlapSkipped: true };
    this.running = true;
    try {
      const due = await this.source.listDue(now.toISOString(), this.batchSize);
      result.scanned = due.length;
      for (const item of due) {
        const delivery = await this.service.processDelivery(item.userId, item.id, now);
        if (!delivery.processed) continue;
        result.processed += 1;
        if (delivery.state === 'SENT') result.sent += 1;
        if (delivery.state === 'RETRY_SCHEDULED') result.retryScheduled += 1;
        if (delivery.state === 'DEAD_LETTER') result.deadLetter += 1;
      }
      return result;
    } finally {
      this.running = false;
    }
  }
}

export class SupabaseTelegramDeliveryWorkerSource implements TelegramDeliveryWorkerSource {
  private consecutiveStorageFailures = 0;
  private storageSkipUntilMs = 0;
  private failureLoggedForEpisode = false;

  private isStorageCircuitOpen(nowMs: number): boolean {
    return nowMs < this.storageSkipUntilMs;
  }

  private recordStorageFailure(nowMs: number, reason: string): void {
    this.consecutiveStorageFailures += 1;
    this.storageSkipUntilMs = nowMs + nextCircuitBackoffMs(this.consecutiveStorageFailures);
    if (!this.failureLoggedForEpisode) {
      this.failureLoggedForEpisode = true;
      // eslint-disable-next-line no-console
      console.warn('[user-telegram-worker] storage circuit open', {
        reason,
        consecutiveFailures: this.consecutiveStorageFailures,
        skipUntilMs: this.storageSkipUntilMs,
      });
    }
  }

  private recordStorageSuccess(): void {
    if (this.consecutiveStorageFailures > 0) {
      // eslint-disable-next-line no-console
      console.log('[user-telegram-worker] storage circuit closed', {
        afterFailures: this.consecutiveStorageFailures,
      });
    }
    this.consecutiveStorageFailures = 0;
    this.storageSkipUntilMs = 0;
    this.failureLoggedForEpisode = false;
  }

  async recentConfirmedDelivery(nowMs = Date.now()) {
    if (this.isStorageCircuitOpen(nowMs)) {
      return verifiedRecentTelegramDeliveryReceipt(null, nowMs);
    }
    if (!hasSupabaseServerKey()) throw new Error('TELEGRAM_WORKER_SERVICE_ROLE_REQUIRED');
    const { data, error } = await getSupabase().from('notification_deliveries')
      .select('state,updated_at')
      .in('state', ['SENT', 'RETRY_SCHEDULED', 'DEAD_LETTER', 'FAILED'])
      .gte('updated_at', new Date(nowMs - 24 * 60 * 60_000).toISOString())
      .order('updated_at', { ascending: false })
      .limit(1);
    if (error) {
      this.recordStorageFailure(nowMs, 'recentConfirmedDelivery');
      throw new Error('TELEGRAM_DELIVERY_RECEIPT_QUERY_FAILED');
    }
    this.recordStorageSuccess();
    return verifiedRecentTelegramDeliveryReceipt(data?.[0] ?? null, nowMs);
  }

  async listDue(now: string, limit: number) {
    const nowMs = Date.parse(now);
    if (Number.isFinite(nowMs) && this.isStorageCircuitOpen(nowMs)) return [];
    if (!hasSupabaseServerKey()) throw new Error('TELEGRAM_WORKER_SERVICE_ROLE_REQUIRED');
    if (!Number.isFinite(nowMs)) throw new Error('TELEGRAM_WORKER_INVALID_TIME');
    const bounded = Math.min(100, Math.max(1, Number.isInteger(limit) ? limit : 50));
    const client = getSupabase();
    const staleBefore = new Date(nowMs - STALE_SENDING_LEASE_MS).toISOString();

    // A process can die after claiming a row but before finishDelivery(). Recover
    // only leases older than the maximum plausible Telegram request window so a
    // normal in-flight send is never stolen by another worker instance.
    const { error: recoveryError } = await client.from('notification_deliveries')
      .update({
        // A crashed SENDING worker may have already reached Telegram;
        // retrying without a response receipt can duplicate real messages.
        state: 'DEAD_LETTER',
        next_retry_at: null,
        last_error_code: 'TELEGRAM_SEND_OUTCOME_UNCONFIRMED',
        updated_at: now,
      })
      .eq('state', 'SENDING')
      .lte('updated_at', staleBefore);
    if (recoveryError) {
      this.recordStorageFailure(nowMs, 'recoveryUpdate');
      throw new Error('TELEGRAM_WORKER_STORAGE_UNAVAILABLE');
    }

    const { data, error } = await client.from('notification_deliveries')
      .select('user_id,id')
      .in('state', ['PENDING', 'RETRY_SCHEDULED', 'FAILED'])
      .or(`next_retry_at.is.null,next_retry_at.lte.${now}`)
      .order('created_at', { ascending: true })
      .limit(bounded);
    if (error) {
      this.recordStorageFailure(nowMs, 'listDueSelect');
      throw new Error('TELEGRAM_WORKER_STORAGE_UNAVAILABLE');
    }
    this.recordStorageSuccess();
    return (data ?? []).map((row) => ({ userId: String(row.user_id), id: String(row.id) }));
  }
}

export type TelegramWorkerControl = { worker: TelegramDeliveryWorker; stop: () => void };

function boundedInterval(value: unknown) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 10_000 && parsed <= 300_000 ? parsed : 30_000;
}

export function startUserTelegramDeliveryWorker(
  transportOverride?: TelegramTransport,
): TelegramWorkerControl | null {
  if (process.env.PERSONAL_TELEGRAM_WORKER_ENABLED !== 'true'
    || process.env.LIVE_TELEGRAM_ACTIVATION_APPROVED !== 'true') {
    telegramDeliveryWorkerHealth = Object.freeze({
      enabled: false,
      lastTickAt: null,
      tickOk: null,
      deliveryConfirmed: false,
      lastConfirmedDeliveryAt: null,
      errorCode: null,
    });
    console.log('[user-telegram-worker] disabled; explicit worker and activation gates are required');
    return null;
  }
  if (!hasSupabaseServerKey()) {
    telegramDeliveryWorkerHealth = Object.freeze({
      enabled: true,
      lastTickAt: null,
      tickOk: false,
      deliveryConfirmed: false,
      lastConfirmedDeliveryAt: null,
      errorCode: 'TELEGRAM_WORKER_SERVICE_ROLE_REQUIRED',
    });
    console.error('[user-telegram-worker] blocked: service-role Supabase configuration is required');
    return null;
  }
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  if (!transportOverride && !token) {
    telegramDeliveryWorkerHealth = Object.freeze({
      enabled: true,
      lastTickAt: null,
      tickOk: false,
      deliveryConfirmed: false,
      lastConfirmedDeliveryAt: null,
      errorCode: 'TELEGRAM_BOT_TOKEN_REQUIRED',
    });
    console.error('[user-telegram-worker] blocked: Telegram bot token is not configured');
    return null;
  }
  const transport = transportOverride
    ?? new RoomFanoutTelegramTransport(token!, new HttpUserTelegramTransport(token!));
  const repository = createSupabaseUserBrokerTelegramRepository();
  const service = new UserBrokerTelegramService(
    repository,
    transport,
    noopPortfolioSink,
    process.env.TELEGRAM_BOT_USERNAME?.trim() || null,
    sendTelegramAlert,
  );
  const deliverySource = new SupabaseTelegramDeliveryWorkerSource();
  const worker = new TelegramDeliveryWorker(deliverySource, service);
  telegramDeliveryWorkerHealth = Object.freeze({
    enabled: true,
    lastTickAt: null,
    tickOk: null,
    deliveryConfirmed: false,
    lastConfirmedDeliveryAt: null,
    errorCode: null,
  });
  // An empty queue at startup does not prove that any Telegram message arrived.
  let deliveryConfirmed = false;
  let lastConfirmedDeliveryAt: string | null = null;
  // Read-only durable delivery proof survives a PM2 restart; failures or
  // missing evidence remain unconfirmed, never silently promoted to PASS.
  const restoreProof = deliverySource.recentConfirmedDelivery().then((receipt) => {
    if (!receipt) return;
    deliveryConfirmed = true;
    lastConfirmedDeliveryAt = receipt;
  }).catch((error) => {
    console.error('[user-telegram-worker] delivery receipt restore failed', {
      errorCode: error instanceof Error ? error.message.split(':')[0] : 'TELEGRAM_RECEIPT_RESTORE_FAILED',
    });
  });
  const tick = () => void restoreProof.then(() => worker.runOnce()).then((result) => {
    // An overlap is not a completed health probe; never overwrite the in-flight result.
    if (result.overlapSkipped) return;
    deliveryConfirmed = telegramDeliveryTickConfirmed(deliveryConfirmed, result);
    if (!deliveryConfirmed) lastConfirmedDeliveryAt = null;
    else if (result.sent > 0) lastConfirmedDeliveryAt = new Date().toISOString();
    telegramDeliveryWorkerHealth = Object.freeze({
      enabled: true,
      lastTickAt: new Date().toISOString(),
      tickOk: deliveryConfirmed,
      deliveryConfirmed,
      lastConfirmedDeliveryAt,
      errorCode: deliveryConfirmed ? null : 'TELEGRAM_DELIVERY_UNCONFIRMED',
    });
  }).catch((error) => {
    deliveryConfirmed = false;
    lastConfirmedDeliveryAt = null;
    const code = error instanceof Error ? error.message.split(':')[0] : 'TELEGRAM_WORKER_FAILED';
    telegramDeliveryWorkerHealth = Object.freeze({
      enabled: true,
      lastTickAt: new Date().toISOString(),
      tickOk: false,
      deliveryConfirmed: false,
      lastConfirmedDeliveryAt: null,
      errorCode: /^[A-Z0-9_]+$/u.test(code) ? code : 'TELEGRAM_WORKER_FAILED',
    });
    console.error('[user-telegram-worker] delivery tick failed', { code });
  });
  const timer = setInterval(tick, boundedInterval(process.env.PERSONAL_TELEGRAM_WORKER_INTERVAL_MS));
  timer.unref?.();
  tick();
  console.log('[user-telegram-worker] started');
  return { worker, stop: () => clearInterval(timer) };
}
