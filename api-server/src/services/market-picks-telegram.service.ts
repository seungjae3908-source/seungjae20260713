/**
 * 4시장 매수 근거 후보 텔레그램 다이제스트.
 *
 * alerting-rules 준수:
 *  - 타입은 'intelligence_report' 다. 매매 신호 타입(strong_buy 등)을 쓰지 않는다.
 *  - 문구 첫 줄에 "주문 지시 아님"을 명시해 매매 신호로 오인되지 않게 한다.
 *  - 중복 억제 키는 시장+날짜+슬롯이다. 같은 슬롯은 한 번만 간다.
 *  - 후보가 없으면 보내지 않는다(빈 알림 금지). 실패는 조용히 다음 슬롯에 맡긴다.
 *  - KST 야간(23~07시)에는 보내지 않는다.
 */
import { getLanePicks, type LanePicks, type PickLane } from './market-picks.service';
import { sendTelegramAlert, type TelegramAlertInput } from './telegram-notification.service';

const KST_OFFSET_MS = 9 * 60 * 60_000;

/**
 * 방 라우팅 — 전용 방이 없으면 일반 방으로 내려간다(알림이 조용히 사라지지 않게).
 * 우선순위: 전용 → 시장 공통 → 대표 채팅.
 */
const LANE_CHAT_ENV: Record<PickLane, string[]> = {
  KR: ['TELEGRAM_KR_STOCK_CHAT_ID', 'TELEGRAM_AUTO_TRADING_CHAT_ID', 'TELEGRAM_CHAT_ID'],
  US: ['TELEGRAM_US_STOCK_CHAT_ID', 'TELEGRAM_AUTO_TRADING_CHAT_ID', 'TELEGRAM_CHAT_ID'],
  SPOT: ['TELEGRAM_CRYPTO_SPOT_CHAT_ID', 'TELEGRAM_AUTO_TRADING_CHAT_ID', 'TELEGRAM_CHAT_ID'],
  FUTURES: ['TELEGRAM_CRYPTO_FUTURES_CHAT_ID', 'TELEGRAM_CRYPTO_SPOT_CHAT_ID', 'TELEGRAM_AUTO_TRADING_CHAT_ID', 'TELEGRAM_CHAT_ID'],
};

export function resolveLaneChatId(lane: PickLane, environment: NodeJS.ProcessEnv = process.env): string | null {
  for (const key of LANE_CHAT_ENV[lane]) {
    const value = environment[key]?.trim();
    if (value) return value;
  }
  return null;
}

const LANE_LABEL: Record<PickLane, string> = {
  KR: '국내주식',
  US: '해외주식',
  SPOT: '코인현물',
  FUTURES: '코인선물',
};

/** KST 기준 슬롯(시,분). 시장이 열리는 시각에 맞춘다. */
const LANE_SLOTS: Record<PickLane, Array<{ hour: number; minute: number; weekdaysOnly: boolean }>> = {
  KR: [{ hour: 9, minute: 5, weekdaysOnly: true }, { hour: 14, minute: 5, weekdaysOnly: true }],
  US: [{ hour: 22, minute: 40, weekdaysOnly: true }],
  SPOT: [8, 12, 16, 20].map((hour) => ({ hour, minute: 5, weekdaysOnly: false })),
  FUTURES: [8, 12, 16, 20].map((hour) => ({ hour, minute: 10, weekdaysOnly: false })),
};

export function kstParts(nowMs: number): { date: string; hour: number; minute: number; weekday: number } {
  const shifted = new Date(nowMs + KST_OFFSET_MS);
  const date = shifted.toISOString().slice(0, 10);
  return {
    date,
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    weekday: shifted.getUTCDay(),
  };
}

export function dueLanes(nowMs: number): Array<{ lane: PickLane; dedupeKey: string }> {
  const { date, hour, minute, weekday } = kstParts(nowMs);
  if (hour >= 23 || hour < 7) return [];
  const due: Array<{ lane: PickLane; dedupeKey: string }> = [];
  for (const lane of Object.keys(LANE_SLOTS) as PickLane[]) {
    for (const slot of LANE_SLOTS[lane]) {
      if (slot.hour !== hour || slot.minute !== minute) continue;
      if (slot.weekdaysOnly && (weekday === 0 || weekday === 6)) continue;
      due.push({ lane, dedupeKey: `market-picks:${lane}:${date}:${slot.hour}${slot.minute}` });
    }
  }
  return due;
}

export function buildDigest(lane: PickLane, picks: LanePicks): string {
  const header = `[${LANE_LABEL[lane]}] 매수 근거 상위 — 주문 지시 아님`;
  if (!picks.picks.length) {
    return `${header}\n후보 없음 (${picks.note ?? '데이터 없음'})`;
  }
  const lines: string[] = [header];
  picks.picks.slice(0, 4).forEach((pick, index) => {
    const direction = pick.direction === 'SHORT' ? '숏' : '롱';
    const change = pick.changePercent == null
      ? '등락 확인 불가'
      : `${pick.changePercent >= 0 ? '+' : ''}${pick.changePercent.toFixed(2)}%`;
    const label = lane === 'FUTURES' ? `${direction} ` : '';
    lines.push(`${index + 1}. ${label}${pick.name} (${pick.ticker}) ${change} · 근거 ${pick.score.toFixed(1)}`);
    if (pick.reasons.length) lines.push(`   근거: ${pick.reasons.slice(0, 2).join(' / ')}`);
    if (pick.risks.length) lines.push(`   위험: ${pick.risks[0]}`);
  });
  lines.push('자동매매는 승격된 전략만 주문합니다. 이 목록은 참고용 순위입니다.');
  return lines.join('\n');
}

function chartUrl(lane: PickLane, ticker: string): string {
  const market = lane === 'KR' ? 'domestic' : lane === 'US' ? 'us' : lane === 'SPOT' ? 'spot' : 'futures';
  const symbol = lane === 'SPOT' && !ticker.startsWith('KRW-') ? `KRW-${ticker}` : ticker;
  return `https://lsj119.com/trading?symbol=${encodeURIComponent(symbol)}&market=${market}`;
}

export interface DigestSendResult {
  lane: PickLane;
  sent: boolean;
  reason: string;
}

export async function sendLaneDigest(
  lane: PickLane,
  options: {
    nowMs?: number;
    dedupeKey?: string;
    sender?: typeof sendTelegramAlert;
    loadPicks?: typeof getLanePicks;
    environment?: NodeJS.ProcessEnv;
  } = {},
): Promise<DigestSendResult> {
  const nowMs = options.nowMs ?? Date.now();
  const environment = options.environment ?? process.env;
  const chatId = resolveLaneChatId(lane, environment);
  if (!chatId) return { lane, sent: false, reason: `CHAT_NOT_CONFIGURED:${LANE_CHAT_ENV[lane].join('|')}` };

  const loadPicks = options.loadPicks ?? getLanePicks;
  const picks = await loadPicks(lane, 4);
  if (!picks.picks.length) return { lane, sent: false, reason: 'NO_PICKS' };

  const { date, hour } = kstParts(nowMs);
  const input: TelegramAlertInput = {
    type: 'intelligence_report',
    title: `[${LANE_LABEL[lane]}] 매수 근거 상위`,
    market: lane,
    details: buildDigest(lane, picks),
    dedupeKey: options.dedupeKey ?? `market-picks:${lane}:${date}:${hour}`,
    duplicateWindowMs: 6 * 60 * 60_000,
    destinationChatId: chatId,
    linkPreview: false,
    buttons: [[
      { text: '차트 보기', url: chartUrl(lane, picks.picks[0].ticker) },
      { text: '연구실', url: 'https://lsj119.com/lab' },
    ]],
  };
  const sender = options.sender ?? sendTelegramAlert;
  const result = await sender(input);
  return result.ok
    ? { lane, sent: true, reason: 'SENT' }
    : { lane, sent: false, reason: `SEND_FAILED:${'error' in result ? String(result.error) : 'UNKNOWN'}` };
}

let timer: NodeJS.Timeout | null = null;
let lastTickMinute = '';

/** 60초마다 슬롯을 확인한다. NODE_ENV=test 에서는 시작하지 않는다. */
export function startMarketPicksTelegram(): void {
  if (timer) return;
  if (process.env.NODE_ENV === 'test') return;
  if (process.env.MARKET_PICKS_TELEGRAM_DISABLED === 'true') return;
  const tick = () => {
    const now = Date.now();
    const { date, hour, minute } = kstParts(now);
    const stamp = `${date}:${hour}:${minute}`;
    if (stamp === lastTickMinute) return;
    lastTickMinute = stamp;
    for (const { lane, dedupeKey } of dueLanes(now)) {
      void sendLaneDigest(lane, { nowMs: now, dedupeKey }).catch(() => undefined);
    }
  };
  timer = setInterval(tick, 60_000);
  timer.unref?.();
  tick();
}
