/**
 * 트레이딩 탭 대시보드 — 매매일지 집계.
 *
 * 정직 규칙:
 * - 승률·수익금은 "청산된 거래"에서만 계산한다. 청산 기록이 없으면 null(화면: —).
 * - 체결만 있고 손익을 모르는 주문은 매매내역에 pnl=null 로 넣고 승률 계산에서 뺀다.
 * - 시세·잔고를 못 읽으면 0 이 아니라 null + blocker 를 돌려준다.
 * - 주문·취소·정정 요청은 이 라우터에서 절대 보내지 않는다.
 */
import { Router } from 'express';
import { createSupabaseTradingRepository } from '../services/trade-automation.repository';
import { createSupabasePaperJournalRepository } from '../services/paper-journal-supabase.repository';
import { paperTradingHoldings } from '../services/trading-holdings-readonly.service';
import { readAutoRunAudit, readAutoRunControl } from '../services/trade-automation-run-control.service';

const router = Router();

const PAGE_SIZE_DEFAULT = 10;
const PAGE_SIZE_MAX = 50;

type ClosedTrade = {
  id: string;
  time: string;
  market: string | null;
  symbol: string;
  side: string | null;
  quantity: number | null;
  price: number | null;
  pnlKrw: number | null;
  pnlPercent: number | null;
  status: string;
  source: 'PAPER_JOURNAL' | 'LIVE_ORDER';
  strategy: string | null;
};

export type LaneKey = 'domestic_stock' | 'us_stock' | 'crypto_spot' | 'crypto_futures';
const LANE_KEYS: readonly LaneKey[] = ['domestic_stock', 'us_stock', 'crypto_spot', 'crypto_futures'];

/**
 * 거래 기록의 시장 표기를 4시장 키로 정규화한다.
 * 기록마다 표기가 달라서(USDT-FUTURES / KRW / KR / US / CRYPTO_SPOT ...) 한 곳에서 맞춘다.
 */
export function laneOfMarket(value: string | null | undefined): LaneKey | null {
  const raw = String(value ?? '').trim().toUpperCase();
  if (!raw) return null;
  if (raw.includes('FUTURE') || raw.includes('BITGET') || raw.endsWith('USDT')) return 'crypto_futures';
  if (raw === 'KRW' || raw.includes('UPBIT') || raw.includes('SPOT')) return 'crypto_spot';
  if (raw === 'KR' || raw === 'KRX' || raw.includes('DOMESTIC') || raw.includes('KOSPI') || raw.includes('KOSDAQ')) return 'domestic_stock';
  if (raw === 'US' || raw.includes('NASDAQ') || raw.includes('NYSE') || raw.includes('US_STOCK')) return 'us_stock';
  return null;
}

const finite = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;
const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value : null;
const timeOf = (value: unknown): number => {
  const parsed = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
};

function ratio(wins: number, total: number): number | null {
  return total > 0 ? (wins / total) * 100 : null;
}

/** 실행 시작 시각을 여러 저장 형태에서 관대하게 찾는다(없으면 null). */
function startedAtOf(control: unknown, audits: readonly unknown[]): string | null {
  const candidate = (row: unknown): string | null => {
    if (!row || typeof row !== 'object') return null;
    const record = row as Record<string, unknown>;
    for (const key of ['startedAt', 'runningSince', 'activatedAt', 'lastStartedAt']) {
      const value = text(record[key]);
      if (value && Number.isFinite(Date.parse(value))) return value;
    }
    return null;
  };
  const fromControl = candidate(control);
  if (fromControl) return fromControl;
  for (const row of audits) {
    const record = row as Record<string, unknown>;
    const started = record.running === true || record.nextRunning === true || record.action === 'START';
    if (!started) continue;
    const value = candidate(record) ?? text(record.at) ?? text(record.createdAt);
    if (value && Number.isFinite(Date.parse(value))) return value;
  }
  return null;
}

router.get('/journal-dashboard', async (req: any, res: any) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  try {
    const memberId = req.member?.id as string | undefined;
    const accessToken = req.accessToken as string | undefined;
    if (!memberId || !accessToken) return res.status(401).json({ ok: false, error: 'LOGIN_REQUIRED' });

    const requestedLane = String(req.query.market ?? '').trim();
    const laneFilter = (LANE_KEYS as readonly string[]).includes(requestedLane) ? requestedLane as LaneKey : null;
    const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
    const pageSize = Math.min(PAGE_SIZE_MAX, Math.max(1,
      Number.parseInt(String(req.query.pageSize ?? String(PAGE_SIZE_DEFAULT)), 10) || PAGE_SIZE_DEFAULT));

    const repository = createSupabaseTradingRepository(accessToken, memberId);
    const [policy, plans, orders, control] = await Promise.all([
      repository.getPolicy(memberId).catch(() => null),
      repository.listPlans(memberId).catch(() => []),
      repository.listOrders(memberId).catch(() => []),
      readAutoRunControl(repository, memberId).catch(() => ({ control: null })),
    ]);
    const audits = await readAutoRunAudit(repository, memberId, 20).then((row) => row.entries).catch(() => []);

    // 1) 청산 거래(페이퍼 일지) — 손익을 아는 유일한 원천.
    let journalRecords: any[] = [];
    let journalBlockers: string[] = [];
    try {
      journalRecords = await createSupabasePaperJournalRepository(accessToken, memberId).listSnapshot(memberId) as any[];
    } catch (error) {
      journalBlockers = [error instanceof Error ? error.message.split(':')[0]! : 'JOURNAL_UNAVAILABLE'];
    }

    const closed: ClosedTrade[] = [];
    for (const record of journalRecords) {
      const payload = (record?.payload ?? {}) as Record<string, unknown>;
      if (String(payload.status ?? '') !== 'closed') continue;
      const closedAt = text(payload.closedAt);
      if (!closedAt) continue;
      const netPnl = finite(payload.netPnl);
      const notional = finite(payload.notionalValue);
      const pnlPercent = netPnl != null && notional != null && notional > 0 ? (netPnl / notional) * 100 : null;
      closed.push({
        id: String(payload.tradeId ?? payload.id ?? record?.id ?? crypto.randomUUID()),
        time: closedAt,
        market: text(payload.market),
        symbol: String(payload.symbol ?? '알 수 없음').toUpperCase(),
        side: text(payload.side),
        quantity: finite(payload.quantity) ?? finite(payload.filledQuantity),
        price: finite(payload.exitPrice) ?? finite(payload.averageFillPrice),
        pnlKrw: netPnl,
        pnlPercent,
        status: '청산',
        source: 'PAPER_JOURNAL',
        strategy: text(payload.strategyName),
      });
    }

    // 2) 체결됐지만 손익을 모르는 주문 — 매매내역에는 넣고 승률에서는 뺀다.
    const planById = new Map<string, any>(plans.map((plan: any) => [plan.id, plan]));
    for (const order of orders as any[]) {
      if (order.state !== 'FILLED') continue;
      const plan = planById.get(order.planId);
      if (!plan) continue;
      // 이 화면은 '자동매매가 한 것'만 보여준다. 수동/승인주문 체결은 제외한다.
      if (plan.executionMode !== 'automatic') continue;
      closed.push({
        id: String(order.id),
        time: String(order.updatedAt ?? order.createdAt ?? new Date().toISOString()),
        market: text(plan.market),
        symbol: String(plan.symbol ?? '알 수 없음').toUpperCase(),
        side: text(plan.side),
        quantity: finite(order.filledQuantity),
        price: finite(order.averageFillPrice),
        pnlKrw: null,
        pnlPercent: null,
        status: plan.accountMode === 'paper' ? '모의 체결' : '실 체결',
        source: 'LIVE_ORDER',
        strategy: text(plan.strategyName) ?? null,
      });
    }

    closed.sort((a, b) => timeOf(b.time) - timeOf(a.time));

    // 4시장 분리: 이 화면은 현재 탭의 시장 기록만 본다.
    const scoped = laneFilter ? closed.filter((trade) => laneOfMarket(trade.market) === laneFilter) : closed;

    // 통계는 손익을 아는 청산 거래만 사용한다.
    const pnlKnown = scoped.filter((trade) => trade.pnlKrw != null);
    const since24h = Date.now() - 24 * 60 * 60 * 1000;
    const recent = pnlKnown.filter((trade) => timeOf(trade.time) >= since24h);
    const sumOf = (rows: ClosedTrade[]) => rows.reduce((sum, trade) => sum + (trade.pnlKrw ?? 0), 0);
    const winCount = (rows: ClosedTrade[]) => rows.filter((trade) => (trade.pnlKrw ?? 0) > 0).length;

    const totalPnl = pnlKnown.length ? sumOf(pnlKnown) : null;
    // 시작 자금은 '이 화면 시장(레인)의 투입자본'이다. 환경설정 자동매매 팝업이
    // 저장하는 maxAssetClassKrw 값을 그대로 읽어야 화면과 설정이 어긋나지 않는다.
    const marketCapital = laneFilter
      ? finite((policy as any)?.maxAssetClassKrw?.[laneFilter])
      : null;
    const startCapitalKrw = marketCapital ?? finite((policy as any)?.totalCapitalKrw);
    const startedAt = startedAtOf((control as any)?.control, audits);
    const runningSinceMs = startedAt ? timeOf(startedAt) : null;

    const pageTrades = scoped.slice((page - 1) * pageSize, page * pageSize);

    // 3) 보유 포지션 — 읽기 전용 계산. 실패하면 blocker만 남기고 비운다.
    let positions: any[] = [];
    let positionsBlocker: string | null = null;
    let unreconcilablePlanCount = 0;
    try {
      const holdings = paperTradingHoldings(plans as any, orders as any, 'automatic');
      unreconcilablePlanCount = (holdings as any).unreconcilablePlanCount ?? 0;
      positions = (holdings.items ?? [])
        .filter((row: any) => (laneFilter ? laneOfMarket(row.market) === laneFilter : true))
        .map((row: any) => ({
        key: String(row.key ?? row.symbol),
        market: row.market ?? null,
        symbol: row.symbol ?? null,
        side: row.side ?? null,
        quantity: row.quantity ?? null,
        averageEntryPrice: row.averageEntryPrice ?? null,
        marketValue: row.marketValue ?? null,
        unrealizedPnl: row.unrealizedPnl ?? null,
        unrealizedPnlPercent: row.unrealizedPnlPercent ?? null,
        leverage: row.leverage ?? null,
        currency: row.currency ?? null,
        ownership: row.ownership ?? null,
      }));
    } catch (error) {
      positionsBlocker = error instanceof Error ? error.message.split(':')[0]! : 'POSITIONS_UNAVAILABLE';
    }

    return res.json({
      ok: true,
      generatedAt: new Date().toISOString(),
      page,
      pageSize,
      lane: laneFilter,
      total: scoped.length,
      hasNext: page * pageSize < scoped.length,
      focusSymbol: positions[0]?.symbol ?? pageTrades[0]?.symbol ?? null,
      stats: {
        winRate24h: ratio(winCount(recent), recent.length),
        winRateAll: ratio(winCount(pnlKnown), pnlKnown.length),
        netPnlKrw: totalPnl,
        tradeCount: pnlKnown.length,
        avgPnlKrw: pnlKnown.length ? sumOf(pnlKnown) / pnlKnown.length : null,
        avgPnlPercent: (() => {
          const withPercent = pnlKnown.filter((trade) => trade.pnlPercent != null);
          return withPercent.length
            ? withPercent.reduce((sum, trade) => sum + (trade.pnlPercent ?? 0), 0) / withPercent.length
            : null;
        })(),
        recent24hCount: recent.length,
        runningSince: startedAt,
        runningMs: runningSinceMs ? Math.max(0, Date.now() - runningSinceMs) : null,
        startCapitalKrw,
        totalCapitalKrw: startCapitalKrw != null && totalPnl != null ? startCapitalKrw + totalPnl : startCapitalKrw,
        sampleNote: pnlKnown.length === 0
          ? '손익을 아는 청산 기록이 아직 없습니다. 승률·평균수익은 — 로 표시합니다.'
          : pnlKnown.length < 5
            ? `청산 ${pnlKnown.length}건은 표본이 적어 승률을 참고용으로만 보세요.`
            : null,
      },
      positions: { items: positions, blocker: positionsBlocker, unreconcilablePlanCount, readOnly: true },
      trades: pageTrades,
      journalBlockers,
      orderSubmitted: false,
      cancelRequests: 0,
      privateTradingRequestSent: false,
    });
  } catch (error) {
    const code = error instanceof Error ? error.message.split(':')[0]! : 'JOURNAL_DASHBOARD_FAILED';
    return res.status(500).json({ ok: false, error: code });
  }
});

export default router;
