/**
 * 관측 원장 텔레그램 알림 — 4시장 요약을 한 방으로 보낸다.
 *
 * 규칙:
 *  - 첫 줄에 항상 "주문 지시 아님 · 관측 기록" 을 넣는다(매매 신호로 오해 금지).
 *  - 표본이 0건이면 "0건"이라고 쓴다. 성과를 지어내지 않는다.
 *  - 같은 내용을 반복 발송하지 않는다(중복키 + 억제 창).
 *  - 토큰/방 ID 는 환경변수만 쓴다(코드에 하드코딩 금지).
 */
import type { LedgerSummary } from './ml-ledger.service';
import type { PaperSummary } from '../research/paper-forward';

export const LEDGER_DISCLAIMER = '주문 지시 아님 · 관측 기록(실주문 없음)';

export function resolveLedgerChatId(environment: NodeJS.ProcessEnv = process.env): string | null {
  const raw = environment.ML_LEDGER_CHAT_ID?.trim()
    || environment.TELEGRAM_RESEARCH_CHAT_ID?.trim()
    || '-1004422126380'; // 대표 지정: 운영•연구 channel
  return raw || null;
}

function laneLine(name: string, bucket: LedgerSummary['markets'][string] | undefined): string {
  if (!bucket || bucket.entries === 0) return `${name} · 신호 0건`;
  const parts = [
    `신호 ${bucket.entries}건`,
    `결산 ${bucket.closed}건`,
  ];
  if (bucket.closed > 0) {
    parts.push(`승률 ${bucket.winRate == null ? '—' : `${(bucket.winRate * 100).toFixed(0)}%`}`);
    parts.push(`건당 ${bucket.avgNetPct == null ? '—' : `${bucket.avgNetPct > 0 ? '+' : ''}${bucket.avgNetPct.toFixed(3)}%`}`);
    parts.push(`PF ${bucket.profitFactor == null ? '—' : bucket.profitFactor.toFixed(2)}`);
    parts.push(`MDD ${bucket.maxDrawdownPct == null ? '—' : `${bucket.maxDrawdownPct.toFixed(1)}%`}`);
  }
  if (bucket.open > 0) parts.push(`진행 ${bucket.open}건`);
  return `${name} · ${parts.join(' · ')}`;
}

export function buildLedgerMessage(input: {
  summary: LedgerSummary;
  newSignals?: Array<{ market: string; symbol: string; direction: string; probability: number }>;
  /** 모의 체결 계좌(있으면 한 줄 덧붙인다). 주문 아님. */
  paper?: PaperSummary | null;
  atKst?: string;
}): string {
  const { summary } = input;
  const stamp = input.atKst ?? new Date().toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', hour12: false });
  const lines: string[] = [
    `[관측 원장] ${stamp}`,
    `${LEDGER_DISCLAIMER}`,
    '',
    laneLine('국내주식 KR', summary.markets.KR),
    laneLine('해외주식 US', summary.markets.US),
    laneLine('코인현물 SPOT', summary.markets.SPOT),
    laneLine('코인선물 FUTURES', summary.markets.FUTURES),
  ];
  const fresh = input.newSignals ?? [];
  lines.push('');
  if (fresh.length) {
    lines.push(`신규 신호 ${fresh.length}건`);
    for (const signal of fresh.slice(0, 8)) {
      lines.push(`· ${signal.market} ${signal.symbol} ${signal.direction === 'short' ? '숏' : '롱'} ${signal.probability.toFixed(3)}`);
    }
  } else {
    lines.push('신규 신호 없음 (임계값 통과 0건)');
  }
  lines.push('');
  const gate = summary.gate;
  if (gate) {
    const label: Record<string, string> = {
      INSUFFICIENT_SAMPLE: '표본 부족',
      INSUFFICIENT_DAYS: '기간 부족',
      NEGATIVE_EDGE: '엣지 없음',
      UNSTABLE_SEGMENTS: '구간 불안정',
      PROMOTION_READY: '조건 통과(모의 100건·대표 승인 필요)',
    };
    const segments = gate.segments.length === 2
      ? ` · 전반 ${gate.segments[0].avgNetPct ?? '—'}% / 후반 ${gate.segments[1].avgNetPct ?? '—'}%`
      : '';
    lines.push(`승격 게이트 · ${label[gate.verdict] ?? gate.verdict} (결산 ${gate.closed}/${gate.requiredClosed}건 · 경과 ${gate.elapsedDays}/${gate.requiredDays}일${segments})`);
  } else {
    lines.push(`누적 결산 ${summary.closed}건 · 진행 ${summary.open}건 · 승격 기준 100건`);
  }
  // 공시 회피 태그 — 태그된 건과 아닌 건의 결산 성과를 나눠 보여준다(표본 없으면 '결산 대기').
  const disclosure = summary.disclosure;
  if (disclosure && disclosure.tagged > 0) {
    const fmt = (value: number | null | undefined) => (value == null
      ? '—'
      : `${value > 0 ? '+' : ''}${value.toFixed(3)}%`);
    if (disclosure.avoidClosed > 0 && disclosure.cleanClosed > 0) {
      lines.push(`공시 회피 태그 ${disclosure.tagged}건 — 결산 ${disclosure.avoidClosed}건 건당 ${fmt(disclosure.avoidAvgNetPct)} vs 비회피 ${disclosure.cleanClosed}건 ${fmt(disclosure.cleanAvgNetPct)}`);
    } else {
      lines.push(`공시 회피 태그 ${disclosure.tagged}건 (결산 대기 · 신규 매수 금지 대상, 매수 신호 아님)`);
    }
  }
  // 모의 체결(paper) — 실행 가정을 통과한 건수. 차단·가격없음 건은 세지 않는다.
  if (input.paper) {
    const paper = input.paper;
    if (paper.trades > 0) {
      const avg = paper.avgNetPct == null ? '—' : `${paper.avgNetPct > 0 ? '+' : ''}${paper.avgNetPct.toFixed(3)}%`;
      lines.push(`모의 체결 ${paper.trades}/100건 · 승률 ${paper.winRate == null ? '—' : `${(paper.winRate * 100).toFixed(0)}%`} · 건당 ${avg} · 모의자본 ${Math.round(paper.equityKrw).toLocaleString('ko-KR')}원`);
    } else {
      lines.push(`모의 체결 0/100건 (결산 전 · 차단 제외 ${paper.skipped.blocked}건 · 가격없음 제외 ${paper.skipped.noPrice}건)`);
    }
  }
  return lines.join('\n');
}

export async function sendTelegramMessage(input: {
  text: string;
  chatId?: string | null;
  token?: string | null;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; status: number | null; error: string | null }> {
  const token = input.token ?? process.env.TELEGRAM_BOT_TOKEN ?? '';
  const chatId = input.chatId ?? resolveLedgerChatId();
  if (!token) return { ok: false, status: null, error: 'TELEGRAM_BOT_TOKEN_MISSING' };
  if (!chatId) return { ok: false, status: null, error: 'LEDGER_CHAT_ID_MISSING' };
  const doFetch = input.fetchImpl ?? fetch;
  try {
    const response = await doFetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: input.text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(15_000),
    });
    const body = await response.json().catch(() => null) as { ok?: boolean; description?: string } | null;
    return { ok: response.ok && body?.ok === true, status: response.status, error: body?.description ?? null };
  } catch (error) {
    return { ok: false, status: null, error: error instanceof Error ? error.message : 'UNKNOWN' };
  }
}
