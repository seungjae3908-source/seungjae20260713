/**
 * Bottom Hunter ULTIMATE — 시장별 Telegram 발송.
 *
 * - 기존 Bot(TELEGRAM_BOT_TOKEN)과 기존 시장 전용 방 설정을 재사용한다.
 *   KR → TELEGRAM_KR_STOCK_CHAT_ID, US → TELEGRAM_US_STOCK_CHAT_ID,
 *   SPOT → TELEGRAM_CRYPTO_SPOT_CHAT_ID, FUTURES → TELEGRAM_CRYPTO_FUTURES_CHAT_ID
 * - 방이 설정되지 않았거나 충돌하면 임의 chat_id 로 대체하지 않고 NOT_CONFIGURED 로 기록한다.
 * - 실제 발송은 BOTTOM_HUNTER_TELEGRAM_ENABLED=true 이고 dryRun=false 일 때만 한다.
 * - 중복 발송 방지: 영구 dedupe(signal_id 기반) + 기존 발송 서비스의 단기 중복/쿨다운.
 * - 모든 메시지는 분석 알림이며 매매 지시가 아님을 명시한다.
 */
import {
  telegramMarketRoomChatId,
  telegramMarketRoomForLane,
  type TelegramMarketLane,
  type TelegramMarketRoom,
} from '../telegram-market-room.service';
import { sendTelegramAlertWithReceipt, type TelegramAlertInput, type TelegramTrackedAlertResult } from '../telegram-notification.service';
import type { LaneId } from './config';
import {
  appendJsonl,
  kstIsoOf,
  ledgerPaths,
  readJsonl,
  type DeliveryRecord,
  type DeliveryStatus,
  type InvalidationRule,
  type SignalEventRecord,
  type SignalRecord,
} from './signal-ledger';

export type TelegramSender = (input: TelegramAlertInput) => Promise<TelegramTrackedAlertResult>;

export interface RoomStatus {
  lane: LaneId;
  room: TelegramMarketRoom;
  marketLane: TelegramMarketLane;
  roomLabel: string;
  configured: boolean;
  isolationOk: boolean;
  missingEnvKey: string | null;
  botTokenPresent: boolean;
}

const LANE_ROOM: Record<LaneId, { room: TelegramMarketRoom; marketLane: TelegramMarketLane; envKey: string }> = {
  KR: { room: 'KR_STOCK_ROOM', marketLane: 'KR_STOCK', envKey: 'TELEGRAM_KR_STOCK_CHAT_ID' },
  US: { room: 'US_STOCK_ROOM', marketLane: 'US_STOCK', envKey: 'TELEGRAM_US_STOCK_CHAT_ID' },
  SPOT: { room: 'CRYPTO_SPOT_ROOM', marketLane: 'CRYPTO_SPOT', envKey: 'TELEGRAM_CRYPTO_SPOT_CHAT_ID' },
  FUTURES: { room: 'CRYPTO_FUTURES_ROOM', marketLane: 'CRYPTO_FUTURES', envKey: 'TELEGRAM_CRYPTO_FUTURES_CHAT_ID' },
};

export function roomForLane(lane: LaneId): TelegramMarketRoom {
  const mapping = LANE_ROOM[lane];
  const derived = telegramMarketRoomForLane(mapping.marketLane);
  // 두 매핑이 일치함을 런타임에서도 확인한다.
  if (derived !== mapping.room) throw new Error(`room mapping mismatch for ${lane}`);
  return mapping.room;
}

export function resolveLaneChatId(lane: LaneId, env: NodeJS.ProcessEnv = process.env): string | null {
  // 전용 방만 사용한다(레거시 공용 방으로의 fallback 금지).
  return telegramMarketRoomChatId(roomForLane(lane), env);
}

export function laneRoomStatus(lane: LaneId, env: NodeJS.ProcessEnv = process.env): RoomStatus {
  const mapping = LANE_ROOM[lane];
  const chatId = resolveLaneChatId(lane, env);
  return {
    lane,
    room: mapping.room,
    marketLane: mapping.marketLane,
    roomLabel: mapping.room,
    configured: Boolean(chatId),
    isolationOk: Boolean(chatId),
    missingEnvKey: chatId ? null : mapping.envKey,
    botTokenPresent: Boolean(env.TELEGRAM_BOT_TOKEN?.trim()),
  };
}

export function telegramSendingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.BOTTOM_HUNTER_TELEGRAM_ENABLED?.trim() === 'true';
}

export function watchSendingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.BOTTOM_HUNTER_TELEGRAM_WATCH_ENABLED?.trim() === 'true';
}

function fmtNum(value: number | null | undefined, digits = 4): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'UNKNOWN';
  return value.toLocaleString('en-US', { maximumFractionDigits: digits });
}

function fmtPct(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'UNKNOWN';
  return `${(value * 100).toFixed(digits)}%`;
}

const DISCLAIMER = '※ 이 메시지는 조건검색 분석 알림이며 매매 지시·수익 보장이 아닙니다. 주문 권한 없음(executionAuthority=NONE).';

function evidenceLine(signal: SignalRecord, group: string): string {
  const ev = signal.evidence_status.find((e) => e.group === group);
  if (!ev) return `${group} UNKNOWN(기록 없음)`;
  const statusText = ev.status === 'T' ? '충족' : ev.status === 'F' ? '미충족' : 'UNKNOWN(판정불가)';
  return `${group} ${ev.label}: ${statusText}`;
}

export function buildSignalTitle(signal: SignalRecord): string {
  const stateLabel = signal.signal_type === 'CONFIRM' ? 'CONFIRM 확인' : signal.signal_type === 'EARLY' ? 'EARLY 초기' : 'WATCH 관찰';
  if (signal.market === 'FUTURES') {
    return `[Bottom Hunter ${stateLabel}] FUTURES ${signal.symbol}${signal.name ? ` (${signal.name})` : ''}`;
  }
  if (signal.market === 'SPOT') {
    return `[Bottom Hunter ${stateLabel}] SPOT ${signal.symbol}${signal.name ? ` (${signal.name})` : ''}`;
  }
  return `[Bottom Hunter ${stateLabel}] ${signal.market} ${signal.symbol}${signal.name ? ` ${signal.name}` : ''}`;
}

export function buildSignalMessage(signal: SignalRecord, currentPrice?: number | null): string {
  const lines: string[] = [];
  const detectedBar = new Date(signal.reference_bar_time).toISOString();
  const detectedBarKst = kstIsoOf(signal.reference_bar_time);
  const freshnessSec = signal.price_snapshots.length
    ? null
    : null; // 신선도는 카드의 data_quality 가 아니라 기록 시점 기준(아래 문구)으로 표시
  void freshnessSec;

  if (signal.market === 'KR' || signal.market === 'US') {
    lines.push(`[종목] ${signal.name ?? '이름 미확인'} (${signal.symbol})`);
    lines.push(`[상태] ${signal.signal_type}`);
    lines.push(`[탐지 시각] ${signal.emitted_at_kst} · [기준봉] ${detectedBarKst} (${signal.reference_timeframe})`);
    lines.push(`[탐지 가격] ${fmtNum(signal.reference_price, 8)}`);
    lines.push(`[현재 가격] ${currentPrice === undefined ? 'UNKNOWN(추적 전)' : fmtNum(currentPrice, 8)}`);
    lines.push(`[Bottom Hunter 점수] ${signal.score ? `${signal.score.total.toFixed(1)} (신뢰도 ${(signal.score.confidence * 100).toFixed(0)}%, 순위 #${signal.score.rank})` : 'UNKNOWN'}`);
    const confirmed = signal.confirmed_evidence.length
      ? signal.confirmed_evidence.map((e) => `${e.group} ${e.label}`).join(', ')
      : '없음(검출기 규칙상 최소 1개 이상이어야 함 — 데이터 확인 필요)';
    lines.push(`[확인된 근거] ${confirmed}`);
    lines.push(`[판정 불가(UNKNOWN) 근거] ${signal.unknown_evidence.length ? signal.unknown_evidence.map((e) => e.group).join(', ') : '없음'}`);
    const missing = signal.missing_evidence.slice(0, 6).map((m) => `${m.label}(${m.status === 'U' ? 'UNKNOWN' : '미충족'})`);
    lines.push(`[부족한 확인 항목] ${missing.length ? missing.join(', ') : '없음'}`);
    lines.push(`[무효화 조건] ${signal.invalidation_rule.description.join(' / ')}`);
    lines.push(`[신선도] 기준봉 ${detectedBarKst} (확정봉 기준, 스캔 시점 신선도는 원장 data_quality 참조)`);
  } else if (signal.market === 'SPOT') {
    lines.push(`[거래쌍] ${signal.symbol}${signal.name ? ` (${signal.name})` : ''}`);
    lines.push(`[상태] ${signal.signal_type}`);
    lines.push(`[탐지 시각] ${signal.emitted_at_kst} · [기준봉] ${detectedBarKst} (${signal.reference_timeframe})`);
    lines.push(`[탐지 가격] ${fmtNum(signal.reference_price, 8)}`);
    lines.push(`[현재 가격] ${currentPrice === undefined ? 'UNKNOWN(추적 전)' : fmtNum(currentPrice, 8)}`);
    lines.push(`[점수] ${signal.score ? signal.score.total.toFixed(1) : 'UNKNOWN'}`);
    lines.push(`[거래량·수급] ${evidenceLine(signal, 'E3')} · ${evidenceLine(signal, 'E4')}`);
    lines.push(`[VWAP 상태] ${evidenceLine(signal, 'E5')}`);
    lines.push(`[위험] ${signal.missing_evidence.slice(0, 5).map((m) => `${m.label}(${m.status === 'U' ? 'UNKNOWN' : '미충족'})`).join(', ') || '없음'}`);
  } else {
    const dirText = signal.direction === 'UNSPECIFIED'
      ? '방향 미확정 (LONG/SHORT 판정 근거 없음)'
      : signal.direction;
    lines.push(`[계약] ${signal.symbol}${signal.name ? ` (${signal.name})` : ''}`);
    lines.push(`[상태] ${signal.signal_type}`);
    lines.push(`[방향] ${dirText}`);
    lines.push(`[탐지 시각] ${signal.emitted_at_kst} · [기준봉] ${detectedBarKst} (${signal.reference_timeframe})`);
    lines.push(`[탐지 가격] ${fmtNum(signal.reference_price, 8)}`);
    lines.push(`[현재 가격] ${currentPrice === undefined ? 'UNKNOWN(추적 전)' : fmtNum(currentPrice, 8)}`);
    lines.push(`[점수] ${signal.score ? signal.score.total.toFixed(1) : 'UNKNOWN'}`);
    lines.push(`[OI/CVD/펀딩] OI: UNKNOWN(미연결) · CVD: UNKNOWN(미연결) · 펀딩: UNKNOWN(미연결)`);
    lines.push(`[선물 위험] 레버리지 권유 없음. 레버리지 사용 시 청산 위험이 있습니다. 데이터 결측(OI/CVD/펀딩)으로 방향 판정 근거 없음.`);
    lines.push(`[근거 상태] ${signal.evidence_status.map((e) => `${e.group}:${e.status}`).join(' ')}`);
  }
  lines.push(`[무효화 조건] ${signal.invalidation_rule.description.join(' / ')}`);
  lines.push(`[신호 ID] ${signal.signal_id}`);
  lines.push('');
  lines.push(DISCLAIMER);
  lines.push('※ 적중률·수익성은 검증되지 않았습니다(Stage 2 별도).');
  return lines.join('\n');
}

export function buildExitTitle(event: SignalEventRecord): string {
  const label = event.kind === 'INVALIDATED' ? '무효화' : '만료';
  return `[Bottom Hunter ${label}] ${event.market} ${event.symbol}`;
}

export function buildExitMessage(event: SignalEventRecord, signal: SignalRecord | null): string {
  const lines: string[] = [];
  lines.push(`[시장] ${event.market} · [심볼] ${event.symbol}${signal?.name ? ` (${signal.name})` : ''}`);
  lines.push(`[이벤트] ${event.kind === 'INVALIDATED' ? '무효화(INVALIDATED)' : '만료(EXPIRED)'}`);
  lines.push(`[이전 신호 ID] ${event.signal_id ?? '연결된 신호 없음(발송되지 않은 후보)'}`);
  if (signal) {
    lines.push(`[이전 신호] ${signal.signal_type} · 기준가 ${fmtNum(signal.reference_price, 8)} (${signal.emitted_at_kst})`);
  }
  lines.push(`[발생 시각] ${event.at_kst}${event.bar_time ? ` · 기준봉 ${kstIsoOf(event.bar_time)}` : ''}`);
  lines.push(`[가격] ${event.price === null ? 'UNKNOWN' : fmtNum(event.price, 8)}`);
  lines.push(`[사유] ${event.reason_codes.join(', ') || '사유 코드 없음'}`);
  lines.push('');
  lines.push(DISCLAIMER);
  return lines.join('\n');
}

export interface DeliveryOutcome {
  status: DeliveryStatus;
  messageId: number | null;
  errorCode: string | null;
  attempts: number;
  recorded: DeliveryRecord;
  skippedReason?: string;
}

export interface DeliverOptions {
  stateDir: string;
  now?: number;
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
  sender?: TelegramSender;
  /** 테스트/주입용: 채팅방 해석 재정의 */
  resolveChatId?: (lane: LaneId) => string | null;
}

async function recordDelivery(stateDir: string, record: DeliveryRecord): Promise<void> {
  await appendJsonl(ledgerPaths(stateDir).deliveries, [record]);
}

function makeDeliveryRecord(
  partial: Omit<DeliveryRecord, 'attempted_at_kst'>,
  now: number,
): DeliveryRecord {
  return { ...partial, attempted_at_kst: kstIsoOf(now) };
}

async function alreadyDelivered(stateDir: string, dedupeKey: string): Promise<boolean> {
  const deliveries = await readJsonl<DeliveryRecord>(ledgerPaths(stateDir).deliveries);
  return deliveries.records.some((d) => d.dedupe_key === dedupeKey && (d.status === 'DELIVERED' || d.status === 'OUTCOME_UNCONFIRMED'));
}

export async function deliverSignal(signal: SignalRecord, options: DeliverOptions): Promise<DeliveryOutcome> {
  const now = options.now ?? Date.now();
  const env = options.env ?? process.env;
  const dryRun = options.dryRun === true;
  const sender = options.sender ?? sendTelegramAlertWithReceipt;
  const room = roomForLane(signal.market);
  const dedupeKey = `bottom-hunter:signal:${signal.signal_id}`;
  const deliveryId = `${dedupeKey}:${now}`;

  const finish = async (status: DeliveryStatus, messageId: number | null = null, errorCode: string | null = null, attempts = 0): Promise<DeliveryOutcome> => {
    const record = makeDeliveryRecord({
      delivery_id: deliveryId,
      dedupe_key: dedupeKey,
      signal_id: signal.signal_id,
      market: signal.market,
      room,
      kind: 'SIGNAL',
      attempted_at: now,
      status,
      message_id: messageId,
      error_code: errorCode,
      attempts,
      dry_run: dryRun,
    }, now);
    await recordDelivery(options.stateDir, record);
    return { status, messageId, errorCode, attempts, recorded: record };
  };

  if (await alreadyDelivered(options.stateDir, dedupeKey)) {
    const record = makeDeliveryRecord({
      delivery_id: deliveryId, dedupe_key: dedupeKey, signal_id: signal.signal_id, market: signal.market,
      room, kind: 'SIGNAL', attempted_at: now, status: 'SKIPPED_DUPLICATE', message_id: null,
      error_code: 'ALREADY_DELIVERED', attempts: 0, dry_run: dryRun,
    }, now);
    return { status: 'SKIPPED_DUPLICATE', messageId: null, errorCode: 'ALREADY_DELIVERED', attempts: 0, recorded: record, skippedReason: 'ALREADY_DELIVERED' };
  }
  if (signal.signal_type === 'WATCH' && !watchSendingEnabled(env)) {
    return finish('SKIPPED_DISABLED', null, 'WATCH_SENDING_DISABLED');
  }
  if (!telegramSendingEnabled(env)) {
    return finish('SKIPPED_DISABLED', null, 'BOTTOM_HUNTER_TELEGRAM_ENABLED_NOT_TRUE');
  }
  const resolveChat = options.resolveChatId ?? ((lane: LaneId) => resolveLaneChatId(lane, env));
  const chatId = resolveChat(signal.market);
  if (!chatId) {
    return finish('NOT_CONFIGURED', null, `ROOM_NOT_CONFIGURED:${LANE_ROOM[signal.market].envKey}`);
  }
  const input: TelegramAlertInput = {
    type: 'intelligence_report',
    title: buildSignalTitle(signal),
    details: buildSignalMessage(signal),
    dedupeKey,
    destinationChatId: chatId,
    symbol: signal.symbol,
    duplicateWindowMs: 12 * 3600 * 1000,
    cooldownMs: 0,
    linkPreview: false,
  };
  if (dryRun) {
    // dry-run 은 실제 전송 대신 렌더링만 확인하고 성공으로 위장하지 않는다.
    return finish('DRY_RUN', null, null, 0);
  }
  let result: TelegramTrackedAlertResult;
  try {
    result = await sender(input);
  } catch (error) {
    return finish('FAILED', null, `SENDER_THREW:${(error as Error).message}`.slice(0, 200), 1);
  }
  if (result.ok) return finish('DELIVERED', result.receipt.messageId, null, result.attempts);
  if (result.skipped === 'NOT_CONFIGURED') return finish('NOT_CONFIGURED', null, 'NOT_CONFIGURED', result.attempts);
  if (result.skipped === 'DUPLICATE' || result.skipped === 'COOLDOWN') {
    return finish('SKIPPED_DUPLICATE', null, result.skipped, result.attempts);
  }
  if (result.skipped === 'OUTCOME_UNCONFIRMED') return finish('OUTCOME_UNCONFIRMED', null, result.errorCode ?? 'OUTCOME_UNCONFIRMED', result.attempts);
  return finish('FAILED', null, result.errorCode ?? 'DELIVERY_FAILED', result.attempts);
}

export async function deliverExitAnnouncement(
  event: SignalEventRecord,
  signal: SignalRecord | null,
  options: DeliverOptions,
): Promise<DeliveryOutcome> {
  const now = options.now ?? Date.now();
  const env = options.env ?? process.env;
  const dryRun = options.dryRun === true;
  const sender = options.sender ?? sendTelegramAlertWithReceipt;
  const room = roomForLane(event.market);
  const dedupeKey = `bottom-hunter:${event.kind.toLowerCase()}:${event.event_id}`;
  const deliveryId = `${dedupeKey}:${now}`;
  const base = {
    delivery_id: deliveryId, dedupe_key: dedupeKey, signal_id: event.signal_id, market: event.market,
    room, kind: event.kind as 'INVALIDATED' | 'EXPIRED', attempted_at: now,
  } as const;

  const finish = async (status: DeliveryStatus, messageId: number | null = null, errorCode: string | null = null, attempts = 0): Promise<DeliveryOutcome> => {
    const record = makeDeliveryRecord({ ...base, status, message_id: messageId, error_code: errorCode, attempts, dry_run: dryRun }, now);
    await recordDelivery(options.stateDir, record);
    return { status, messageId, errorCode, attempts, recorded: record };
  };

  if (await alreadyDelivered(options.stateDir, dedupeKey)) {
    const record = makeDeliveryRecord({ ...base, status: 'SKIPPED_DUPLICATE', message_id: null, error_code: 'ALREADY_DELIVERED', attempts: 0, dry_run: dryRun }, now);
    return { status: 'SKIPPED_DUPLICATE', messageId: null, errorCode: 'ALREADY_DELIVERED', attempts: 0, recorded: record, skippedReason: 'ALREADY_DELIVERED' };
  }
  if (!telegramSendingEnabled(env)) return finish('SKIPPED_DISABLED', null, 'BOTTOM_HUNTER_TELEGRAM_ENABLED_NOT_TRUE');
  const resolveChat = options.resolveChatId ?? ((lane: LaneId) => resolveLaneChatId(lane, env));
  const chatId = resolveChat(event.market);
  if (!chatId) return finish('NOT_CONFIGURED', null, `ROOM_NOT_CONFIGURED:${LANE_ROOM[event.market].envKey}`);
  const input: TelegramAlertInput = {
    type: 'intelligence_report',
    title: buildExitTitle(event),
    details: buildExitMessage(event, signal),
    dedupeKey,
    destinationChatId: chatId,
    symbol: event.symbol,
    duplicateWindowMs: 12 * 3600 * 1000,
    cooldownMs: 0,
    linkPreview: false,
  };
  if (dryRun) return finish('DRY_RUN');
  let result: TelegramTrackedAlertResult;
  try {
    result = await sender(input);
  } catch (error) {
    return finish('FAILED', null, `SENDER_THREW:${(error as Error).message}`.slice(0, 200), 1);
  }
  if (result.ok) return finish('DELIVERED', result.receipt.messageId, null, result.attempts);
  if (result.skipped === 'NOT_CONFIGURED') return finish('NOT_CONFIGURED', null, 'NOT_CONFIGURED', result.attempts);
  if (result.skipped === 'DUPLICATE' || result.skipped === 'COOLDOWN') return finish('SKIPPED_DUPLICATE', null, result.skipped, result.attempts);
  if (result.skipped === 'OUTCOME_UNCONFIRMED') return finish('OUTCOME_UNCONFIRMED', null, result.errorCode ?? 'OUTCOME_UNCONFIRMED', result.attempts);
  return finish('FAILED', null, result.errorCode ?? 'DELIVERY_FAILED', result.attempts);
}

export function invalidationRuleSummary(rule: InvalidationRule): string {
  return `무효화가 ${rule.invalidation_price === null ? 'UNKNOWN' : fmtNum(rule.invalidation_price, 8)} 미만`;
}

export function formatReturn(value: number | null | undefined): string {
  return value === null || value === undefined || !Number.isFinite(value) ? 'UNKNOWN' : `${(value * 100).toFixed(2)}%`;
}

export { fmtPct };
