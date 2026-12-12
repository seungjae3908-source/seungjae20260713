/**
 * 코인 자동매매(파일럿) 알림.
 *
 * 규칙(alerting-rules):
 *  - 신호는 딱 3종만 보낸다: 접수(ACCEPTED) / 완료(DONE) / 실패(FAILED).
 *  - 중복 억제 키는 시장+심볼+방향+가격대(4자리 유효숫자)다. 같은 봉에서 같은
 *    판단이 반복되면 조용히 접힌다.
 *  - 실패 알림에는 반드시 원인 1줄(errorCode/차단 사유)이 들어간다. 원인 없는
 *    "실패" 알림은 운영자에게 아무 정보를 주지 않는다.
 *  - 알림 문구는 "자동매매 접수/체결/실패"로 시작해 매매 신호로 오인되지 않게 한다.
 *  - 쿨다운은 끈다(cooldownMs: 0). 접수 직후 1분 내 체결되면 기본 60초 쿨다운이
 *    체결 알림을 삼켜버리기 때문이다. 중복은 dedupeKey 로만 막는다.
 */
import type { TelegramAlertInput, TelegramAlertType } from './telegram-notification.service';

export type CryptoPilotAlertKind = 'ACCEPTED' | 'DONE' | 'FAILED';
export type CryptoPilotAlertLane = 'spot' | 'futures';
export type CryptoPilotAlertAction = 'ENTRY' | 'EXIT';

export type CryptoPilotAlertEvent = {
  kind: CryptoPilotAlertKind;
  lane: CryptoPilotAlertLane;
  action: CryptoPilotAlertAction;
  symbol: string;
  /** 진입 방향. 현물 매수는 long, 현물 매도(청산)는 null 로 둔다. */
  side?: 'long' | 'short' | null;
  price?: number | null;
  quantity?: number | null;
  amountKrw?: number | null;
  /** 실패 알림에서는 필수(차단 코드/예외 코드). */
  reason?: string | null;
  planId?: string | null;
  atMs?: number;
};

const LANE_LABEL: Record<CryptoPilotAlertLane, string> = {
  spot: '코인 현물',
  futures: '코인 선물',
};

const ACTION_LABEL: Record<CryptoPilotAlertAction, string> = {
  ENTRY: '진입',
  EXIT: '청산',
};

const SIDE_LABEL: Record<'long' | 'short', string> = {
  long: 'LONG',
  short: 'SHORT',
};

function formatNumber(value: number | null | undefined, digits = 8): string | null {
  if (value == null || !Number.isFinite(value)) return null;
  return Number(value).toLocaleString('en-US', { maximumFractionDigits: digits });
}

/**
 * 가격대 버킷: 유효숫자 4자리. 66,852,000 과 66,853,100 은 같은 버킷(6.685e7)이다.
 * 같은 봉에서 손절/익절 판정이 반복돼도 알림이 한 번만 나가게 만드는 기준이다.
 */
export function cryptoPilotPriceBucket(price: number | null | undefined): string {
  if (price == null || !Number.isFinite(price) || price <= 0) return 'na';
  return Number(price).toPrecision(4);
}

export function cryptoPilotAlertDedupeKey(event: CryptoPilotAlertEvent): string {
  const symbol = String(event.symbol ?? '').trim().toUpperCase();
  return [
    'crypto-pilot',
    event.kind.toLowerCase(),
    event.lane,
    event.action.toLowerCase(),
    symbol,
    event.side ?? 'na',
    cryptoPilotPriceBucket(event.price),
  ].join(':');
}

function titleFor(event: CryptoPilotAlertEvent): string {
  if (event.kind === 'FAILED') return '⚠️ 자동매매 실패';
  if (event.kind === 'DONE') {
    return event.action === 'EXIT' ? '✅ 자동매매 청산 체결' : '✅ 자동매매 체결';
  }
  return event.action === 'EXIT' ? '🤖 자동매매 청산 접수' : '🤖 자동매매 접수';
}

function typeFor(event: CryptoPilotAlertEvent): TelegramAlertType {
  if (event.kind === 'FAILED') return 'system_critical';
  // 청산은 '매도' 계열, 진입은 방향에 맞는 코인 타입을 쓴다. 실제 표시 문구는
  // titleFor 가 덮어쓰므로 "자동매매 접수/체결"로만 보인다(신호 오인 방지).
  if (event.action === 'EXIT') return 'strong_sell';
  if (event.lane === 'spot') return 'crypto_spot_buy';
  return event.side === 'short' ? 'crypto_futures_short' : 'crypto_futures_long';
}

export function renderCryptoPilotAlert(event: CryptoPilotAlertEvent): TelegramAlertInput {
  const lines: string[] = [];
  lines.push(`${LANE_LABEL[event.lane]} · ${String(event.symbol ?? '').toUpperCase() || 'UNKNOWN'}`);
  const direction = event.action === 'ENTRY'
    ? (event.side ? `진입 ${SIDE_LABEL[event.side]}` : '진입')
    : `청산(${ACTION_LABEL.EXIT})`;
  lines.push(direction);
  const quantity = formatNumber(event.quantity);
  if (quantity) lines.push(`수량 ${quantity}`);
  const price = formatNumber(event.price, 4);
  if (price) lines.push(`가격 ${price}`);
  const amount = formatNumber(event.amountKrw, 0);
  if (amount) lines.push(`금액 ${amount}원`);
  // 실패는 원인이 본문이다. 없으면 최소한 '사유 미기록'이라도 남겨 침묵을 막는다.
  if (event.kind === 'FAILED') lines.push(`사유 ${event.reason?.trim() || 'UNRECORDED'}`);
  else if (event.reason?.trim()) lines.push(`기준 ${event.reason.trim()}`);
  if (event.planId) lines.push(`계획 ${event.planId}`);
  const at = new Date(event.atMs ?? Date.now());
  if (Number.isFinite(at.getTime())) lines.push(at.toISOString().replace('T', ' ').slice(0, 19) + ' UTC');

  return {
    type: typeFor(event),
    title: titleFor(event),
    details: lines.join('\n'),
    timestamp: new Date(event.atMs ?? Date.now()).toISOString(),
    dedupeKey: cryptoPilotAlertDedupeKey(event),
    // 접수 → 체결이 1분 안에 일어나도 체결 알림이 쿨다운에 먹히지 않게 쿨다운을 끈다.
    cooldownMs: 0,
    duplicateWindowMs: 30 * 60_000,
  };
}

/**
 * 알림을 받을 방(채팅)을 고른다. 현물과 선물을 분리해 두면 운영 중 어느 레인이
 * 문제인지 방 이름만 보고 안다. 지정이 없으면 기본 채팅으로 보낸다.
 */
export function cryptoPilotAlertChatId(
  lane: CryptoPilotAlertLane,
  environment: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const specific = lane === 'spot'
    ? environment.TELEGRAM_CRYPTO_SPOT_CHAT_ID
    : environment.TELEGRAM_AUTO_TRADING_CHAT_ID;
  const chosen = String(specific ?? '').trim() || String(environment.TELEGRAM_CHAT_ID ?? '').trim();
  return chosen || undefined;
}

export type CryptoPilotAlertResult =
  | { ok: true }
  | { ok: false; skipped?: string; errorCode?: string | null };

/**
 * 실제 발송. 실패해도 매매 판단을 되돌리지 않는다(알림은 부가 기능이고, 발송 실패로
 * 청산이 막히면 그게 더 큰 사고다). 실패는 결과로만 돌려준다.
 */
export async function deliverCryptoPilotAlert(
  event: CryptoPilotAlertEvent,
  dependencies: {
    send?: (input: TelegramAlertInput) => Promise<{ ok: boolean; skipped?: string; errorCode?: string | null }>;
    environment?: NodeJS.ProcessEnv;
  } = {},
): Promise<CryptoPilotAlertResult> {
  const input = renderCryptoPilotAlert(event);
  const destinationChatId = cryptoPilotAlertChatId(event.lane, dependencies.environment ?? process.env);
  const payload: TelegramAlertInput = destinationChatId ? { ...input, destinationChatId } : input;
  try {
    const send = dependencies.send ?? (await import('./telegram-notification.service')).sendTelegramAlert;
    const result = await send(payload);
    if (result.ok) return { ok: true };
    const failed = result as { ok: false; skipped?: string; errorCode?: string | null };
    return { ok: false, skipped: failed.skipped, errorCode: failed.errorCode ?? null };
  } catch (error) {
    return { ok: false, skipped: 'DELIVERY_FAILED', errorCode: error instanceof Error ? error.message : 'UNKNOWN' };
  }
}

export type CryptoPilotNotifier = (event: CryptoPilotAlertEvent) => void | Promise<void>;
