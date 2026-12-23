/**
 * 시장 운영 시간 판정 — 화면 라벨 전용.
 *
 * 목적: 장이 끝나서 마지막 봉이 몇 시간 전인 것을 "데이터 지연/오래된 데이터"로
 * 잘못 표시하지 않기 위해서다. 값 자체는 그대로 두고, '왜 오래됐는지'만 정직하게 쓴다.
 *
 * 주의: 매매 판단에는 쓰지 않는다. 실거래 가능 여부는 서버 정책이 정한다.
 *       미국장은 서머타임(DST)을 반영하지 않은 근사 시각이다. 라벨 용도로만 쓴다.
 */
import type { AnalysisMarket } from './analysis-selection.ts';

export type MarketSession = {
  /** true = 장중, false = 장 마감, null = 24시간 거래(코인). */
  open: boolean | null;
  label: '장중' | '장 마감' | '24시간 거래';
  /** 라벨 옆에 붙는 짧은 설명(운영 시간 또는 휴장 안내). */
  note: string;
};

const KST_OFFSET_MIN = 9 * 60;

function kstParts(nowMs: number): { day: number; minutes: number } {
  const shifted = new Date(nowMs + KST_OFFSET_MIN * 60_000);
  return {
    day: shifted.getUTCDay(), // 0=일 ... 6=토
    minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
  };
}

const KR_OPEN = 9 * 60; // 09:00
const KR_CLOSE = 15 * 60 + 30; // 15:30
const US_OPEN = 22 * 60 + 30; // 22:30 KST
const US_CLOSE = 5 * 60; // 05:00 KST

export function marketSessionState(market: AnalysisMarket, nowMs = Date.now()): MarketSession {
  if (market === 'UPBIT' || market === 'BITGET') {
    return { open: null, label: '24시간 거래', note: '주말·야간에도 봉이 이어집니다' };
  }

  const { day, minutes } = kstParts(nowMs);
  const isWeekday = day >= 1 && day <= 5;

  if (market === 'KR') {
    const open = isWeekday && minutes >= KR_OPEN && minutes < KR_CLOSE;
    return {
      open,
      label: open ? '장중' : '장 마감',
      note: open ? '국내 정규장 09:00~15:30' : '국내 정규장 09:00~15:30 · 지금은 휴장',
    };
  }

  // 미국 정규장(한국시간): 평일 22:30 ~ 다음날 05:00
  const eveningSession = day >= 1 && day <= 5 && minutes >= US_OPEN;
  const morningSession = day >= 2 && day <= 6 && minutes < US_CLOSE;
  const open = eveningSession || morningSession;
  return {
    open,
    label: open ? '장중' : '장 마감',
    note: open ? '미국 정규장 22:30~05:00(KST)' : '미국 정규장 22:30~05:00(KST) · 지금은 휴장',
  };
}

/**
 * 데이터 상태 라벨을 시장 상황에 맞춰 바꾼다.
 * 장 마감 때문에 봉이 오래된 경우는 '지연'이 아니라 '장 마감'으로 표시한다.
 */
export function staleLabelForSession(
  statusLabel: string,
  statusIsStale: boolean,
  session: MarketSession,
): string {
  if (!statusIsStale) return statusLabel;
  if (session.open === false) return `장 마감 (${session.label === '장 마감' ? '정규장 종료' : session.label})`;
  return statusLabel;
}
