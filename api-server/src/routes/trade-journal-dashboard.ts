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
import { readAutoRunAudit, readAutoRunControl } from '../services/trade-automation-run-control.service';
import { activeAutomaticPositions } from '../services/member-trading-stop.service';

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

type LaneSession = {
  id: string;
  startedAt: string;
  endedAt: string | null;
  status: 'OPEN' | 'CLOSED';
  stopReason: string | null;
};

/**
 * 회차(작동~종료) 경계를 실행 감사기록에서 계산한다.
 * 감사 항목은 변경 직후의 시장 스냅샷(liveMarkets/paperMarkets)을 남기므로,
 * "그 시장이 켜져 있던 구간"을 그대로 복원할 수 있다. 새 저장소를 만들지 않는다.
 */
function laneSessionsFromAudits(audits: readonly any[], lane: LaneKey | null): LaneSession[] {
  const rows = [...audits]
    .map((row) => ({ row, at: text(row?.createdAt), on: lane === null
      ? (Array.isArray(row?.liveMarkets) && row.liveMarkets.length > 0) || (Array.isArray(row?.paperMarkets) && row.paperMarkets.length > 0)
      : (Array.isArray(row?.liveMarkets) && row.liveMarkets.includes(lane))
        || (Array.isArray(row?.paperMarkets) && row.paperMarkets.includes(lane)) }))
    .filter((entry) => entry.at && Number.isFinite(Date.parse(entry.at as string)))
    .sort((a, b) => Date.parse(a.at as string) - Date.parse(b.at as string));
  const sessions: LaneSession[] = [];
  let open: { startedAt: string } | null = null;
  for (const entry of rows) {
    if (entry.on && !open) { open = { startedAt: entry.at as string }; continue; }
    if (!entry.on && open) {
      sessions.push({
        id: `${lane ?? 'all'}:${open.startedAt}`,
        startedAt: open.startedAt,
        endedAt: entry.at as string,
        status: 'CLOSED',
        stopReason: text(entry.row?.reason) ?? text(entry.row?.action),
      });
      open = null;
    }
  }
  if (open) {
    sessions.push({ id: `${lane ?? 'all'}:${open.startedAt}`, startedAt: open.startedAt, endedAt: null, status: 'OPEN', stopReason: null });
  }
  return sessions.reverse();
}

// 화면은 12초마다 같은 대시보드를 다시 조회한다. 서버 계산은 Supabase 순차 왕복이
// 필요하므로 짧은 TTL 캐시 + 동시요청 단일비행으로 반복 비용을 줄인다(쓰기 없음).
const JOURNAL_DASHBOARD_CACHE_TTL_MS = 10_000;
const JOURNAL_DASHBOARD_CACHE_MAX = 64;
const journalDashboardCache = new Map<string, { at: number; body: unknown }>();
const journalDashboardInflight = new Map<string, Promise<unknown>>();

async function buildJournalDashboard(memberId: string, accessToken: string, query: any): Promise<unknown> {
  try {

    const requestedLane = String(query?.market ?? '').trim();
    const laneFilter = (LANE_KEYS as readonly string[]).includes(requestedLane) ? requestedLane as LaneKey : null;
    const page = Math.max(1, Number.parseInt(String(query?.page ?? '1'), 10) || 1);
    const pageSize = Math.min(PAGE_SIZE_MAX, Math.max(1,
      Number.parseInt(String(query?.pageSize ?? String(PAGE_SIZE_DEFAULT)), 10) || PAGE_SIZE_DEFAULT));

    const repository = createSupabaseTradingRepository(accessToken, memberId);
    const [policy, plans, orders, control, audits] = await Promise.all([
      repository.getPolicy(memberId).catch(() => null),
      repository.listPlans(memberId).catch(() => []),
      repository.listOrders(memberId).catch(() => []),
      readAutoRunControl(repository, memberId).catch(() => ({ control: null })),
      readAutoRunAudit(repository, memberId, 200).then((row) => row.entries).catch(() => []),
    ]);

    // 1) 회차 경계(작동~종료). 종료 후에도 그 회차 내역은 남고, 전체 목록에서 조회한다.
    const sessions = laneSessionsFromAudits(audits as any[], laneFilter);
    const requestedSession = String(query?.session ?? '').trim();
    const selected = sessions.find((row) => row.id === requestedSession) ?? sessions[0] ?? null;
    const windowStart = selected ? Date.parse(selected.startedAt) : null;
    const windowEnd = selected?.endedAt ? Date.parse(selected.endedAt) : null;

    // 2) 매매일지 = 실계좌 자동매매 체결만. 모의 체결·수동 주문은 이 화면에서 제외한다.
    const planById = new Map<string, any>(plans.map((plan: any) => [plan.id, plan]));
    const isExecuted = (state: string, quantity: unknown) => typeof quantity === 'number'
      && Number.isFinite(quantity) && quantity > 1e-8
      && ['FILLED', 'PARTIALLY_FILLED', 'CANCELED', 'CANCELLED', 'EXPIRED'].includes(state);
    const liveTrades: ClosedTrade[] = [];
    for (const order of orders as any[]) {
      const plan = planById.get(order.planId);
      if (!plan) continue;
      if (plan.accountMode !== 'live') continue;
      if (plan.executionMode !== 'automatic') continue;
      if (!isExecuted(String(order.state), order.filledQuantity)) continue;
      const lane = laneOfMarket(plan.market);
      if (laneFilter && lane !== laneFilter) continue;
      const at = text(order.updatedAt) ?? text(order.createdAt) ?? new Date().toISOString();
      const atMs = Date.parse(at);
      if (windowStart != null && Number.isFinite(atMs) && atMs < windowStart) continue;
      if (windowEnd != null && Number.isFinite(atMs) && atMs > windowEnd) continue;
      liveTrades.push({
        id: String(order.id),
        time: at,
        market: text(plan.market),
        symbol: String(plan.symbol ?? '알 수 없음').toUpperCase(),
        side: text(plan.side),
        quantity: finite(order.filledQuantity) ? order.filledQuantity : null,
        price: finite(order.averageFillPrice) ? order.averageFillPrice : null,
        // 실거래 손익은 청산 체결과 비용표가 있어야 계산한다. 없으면 0 이 아니라 null(—).
        pnlKrw: null,
        pnlPercent: null,
        status: plan.reduceOnly === true ? '청산' : '진입',
        source: 'LIVE_ORDER',
        strategy: text(plan.strategyName) ?? null,
      });
    }
    liveTrades.sort((a, b) => timeOf(b.time) - timeOf(a.time));

    const pnlKnown = liveTrades.filter((trade) => trade.pnlKrw != null);
    const sumOf = (rows: ClosedTrade[]) => rows.reduce((sum, trade) => sum + (trade.pnlKrw ?? 0), 0);
    const totalPnl = pnlKnown.length ? sumOf(pnlKnown) : null;
    const marketCapital = laneFilter ? finite((policy as any)?.maxAssetClassKrw?.[laneFilter]) : null;
    const startCapitalKrw = marketCapital ?? finite((policy as any)?.totalCapitalKrw);
    const runningSinceMs = windowStart;
    const runningMs = runningSinceMs == null ? null : Math.max(0, (windowEnd ?? Date.now()) - runningSinceMs);

    // 3) 보유 포지션 = 그 시장에서 자동매매가 실제로 산 것만(모의·수동 제외).
    //    화면은 시장당 1칸이므로 종목별로 합쳐서 돌려준다.
    let positions: any[] = [];
    let positionsBlocker: string | null = null;
    try {
      const owned = activeAutomaticPositions(plans as any, orders as any);
      const bySymbol = new Map<string, any>();
      for (const item of owned) {
        if (laneFilter && laneOfMarket(item.market) !== laneFilter) continue;
        const key = String(item.symbol).toUpperCase();
        const current = bySymbol.get(key);
        const quantity = Number(item.quantity);
        if (!current) {
          bySymbol.set(key, {
            key, market: item.market, symbol: item.symbol, side: item.side, quantity,
            notional: quantity * (item.entryPrice ?? 0), entryPrice: item.entryPrice,
            stopPrice: item.stopPrice, targetPrices: item.targetPrices ?? [], leverage: item.leverage ?? null,
            ownership: 'AUTO',
          });
          continue;
        }
        const notional = current.notional + quantity * (item.entryPrice ?? 0);
        current.quantity += quantity;
        current.notional = notional;
        current.entryPrice = current.quantity > 0 ? notional / current.quantity : current.entryPrice;
        if (item.stopPrice != null) current.stopPrice = item.stopPrice;
        if (Array.isArray(item.targetPrices) && item.targetPrices.length) current.targetPrices = item.targetPrices;
      }
      positions = [...bySymbol.values()].map((row) => ({
        key: row.key, market: row.market, symbol: row.symbol, side: row.side,
        quantity: row.quantity, averageEntryPrice: row.entryPrice, marketValue: null,
        unrealizedPnl: null, unrealizedPnlPercent: null, leverage: row.leverage,
        currency: laneFilter === 'crypto_futures' || laneFilter === 'us_stock' ? null : 'KRW',
        stopPrice: row.stopPrice, targetPrices: row.targetPrices, ownership: 'AUTO',
      }));
    } catch (error) {
      positionsBlocker = error instanceof Error ? error.message.split(':')[0]! : 'POSITIONS_UNAVAILABLE';
    }

    const pageTrades = liveTrades.slice((page - 1) * pageSize, page * pageSize);
    const dayAgo = Date.now() - 24 * 60 * 60 * 1000;

    return {
      ok: true,
      generatedAt: new Date().toISOString(),
      page,
      pageSize,
      lane: laneFilter,
      total: liveTrades.length,
      hasNext: page * pageSize < liveTrades.length,
      focusSymbol: positions[0]?.symbol ?? pageTrades[0]?.symbol ?? null,
      session: selected ? {
        id: selected.id, startedAt: selected.startedAt, endedAt: selected.endedAt,
        status: selected.status, stopReason: selected.stopReason,
        tradeCount: liveTrades.length,
      } : null,
      sessions: sessions.map((row) => ({ ...row, tradeCount: null })),
      stats: {
        winRate24h: ratio(liveTrades.filter((trade) => timeOf(trade.time) >= dayAgo && (trade.pnlKrw ?? 0) > 0).length,
          liveTrades.filter((trade) => timeOf(trade.time) >= dayAgo && trade.pnlKrw != null).length),
        winRateAll: ratio(pnlKnown.filter((trade) => (trade.pnlKrw ?? 0) > 0).length, pnlKnown.length),
        netPnlKrw: totalPnl,
        tradeCount: pnlKnown.length,
        avgPnlKrw: pnlKnown.length ? sumOf(pnlKnown) / pnlKnown.length : null,
        avgPnlPercent: null,
        recent24hCount: liveTrades.filter((trade) => timeOf(trade.time) >= dayAgo).length,
        runningSince: selected?.startedAt ?? null,
        runningMs,
        startCapitalKrw,
        totalCapitalKrw: startCapitalKrw == null || totalPnl == null ? startCapitalKrw : startCapitalKrw + totalPnl,
        sampleNote: pnlKnown.length === 0
          ? '실거래 청산 손익이 아직 없습니다. 승률·평균수익은 — 로 표시합니다.'
          : pnlKnown.length < 5 ? `청산 ${pnlKnown.length}건은 표본이 적어 참고용으로만 보세요.` : null,
      },
      positions: { items: positions, blocker: positionsBlocker, count: positions.length, readOnly: true },
      trades: pageTrades,
      journalBlockers: [],
      orderSubmitted: false,
      cancelRequests: 0,
      privateTradingRequestSent: false,
    };
  } catch (error) {
    const code = error instanceof Error ? error.message.split(':')[0]! : 'JOURNAL_DASHBOARD_FAILED';
    throw Object.assign(new Error(code), { journalDashboardCode: code });
  }
}

router.get('/journal-dashboard', async (req: any, res: any) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  const memberId = req.member?.id as string | undefined;
  const accessToken = req.accessToken as string | undefined;
  if (!memberId || !accessToken) return res.status(401).json({ ok: false, error: 'LOGIN_REQUIRED' });

  const query = req.query ?? {};
  const key = [memberId, query.market ?? '', query.page ?? '', query.pageSize ?? '', query.session ?? ''].join('|');
  const cached = journalDashboardCache.get(key);
  if (cached && Date.now() - cached.at < JOURNAL_DASHBOARD_CACHE_TTL_MS) {
    return res.json(cached.body);
  }
  let task = journalDashboardInflight.get(key);
  if (!task) {
    task = buildJournalDashboard(memberId, accessToken, query)
      .then((body) => {
        if (journalDashboardCache.size >= JOURNAL_DASHBOARD_CACHE_MAX && !journalDashboardCache.has(key)) {
          const oldest = journalDashboardCache.keys().next().value;
          if (oldest != null) journalDashboardCache.delete(oldest);
        }
        journalDashboardCache.set(key, { at: Date.now(), body });
        return body;
      })
      .finally(() => { journalDashboardInflight.delete(key); });
    journalDashboardInflight.set(key, task);
  }
  try {
    const body = await task;
    return res.json(body);
  } catch (error) {
    const code = (error as { journalDashboardCode?: string })?.journalDashboardCode
      ?? (error instanceof Error ? error.message.split(':')[0]! : 'JOURNAL_DASHBOARD_FAILED');
    return res.status(500).json({ ok: false, error: code });
  }
});

export default router;
