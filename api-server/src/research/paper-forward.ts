/**
 * 모의 체결(paper forward) — 관측 원장이 결산한 신호를 '실행 가정'으로 다시 계산한다.
 *
 * 왜 필요한가:
 *  - 관측 원장은 손절·목표·만기만 본다. 그 숫자는 "주문이 100% 체결됐다"는 가정을 깔고 있다.
 *    실제로는 수량 일부만 체결되고(fillRatio), 호가를 한 번 더 먹는다.
 *  - 승격 체크리스트의 '모의 100건'은 그 실행 가정을 통과했는지를 보는 단계다.
 *
 * 경계(중요):
 *  - 주문 없음. 브로커 API 호출 없음. 계좌 없음. 파일만 쓴다.
 *  - 차단된 후보(entryBlocked)는 모의 체결 대상이 아니다. 게이트가 막았으면 주문도 없었다.
 *    (차단이 옳았는지는 원장 쪽에서 따로 측정한다.)
 *  - netPct 가 null 인 결산(진입봉 소실 등)은 모의 체결로 세지 않는다. 없는 가격을 만들지 않는다.
 *  - 같은 신호는 한 번만 기록한다(원장 id 를 그대로 키로 쓴다).
 */

export interface PaperExecutionPolicy {
  /** 1건 기준 금액(원). 시장 간 비교를 위해 고정한다. */
  notionalKrw: number;
  /** 모의 계좌 시작 자본(원). */
  startingCapitalKrw: number;
  /** 시장별 체결률(0~1). 부분 체결을 보수적으로 반영한다. */
  fillRatioByMarket: Record<string, number>;
  /** 이미 비용표에 포함된 왕복비용 위에 더 얹는 '미측정 슬리피지'(bps). 보수적 방향. */
  extraSlippageBpsByMarket: Record<string, number>;
  /** 시장별 동시 보유 상한. 넘으면 신규 모의 체결을 건너뛴다(현금 제약 근사). */
  maxOpenPerMarket: number;
}

export const DEFAULT_PAPER_POLICY: PaperExecutionPolicy = {
  notionalKrw: 100_000,
  startingCapitalKrw: 1_000_000,
  fillRatioByMarket: { KR: 0.95, US: 0.95, SPOT: 0.98, FUTURES: 0.98 },
  extraSlippageBpsByMarket: { KR: 5, US: 3, SPOT: 6, FUTURES: 6 },
  maxOpenPerMarket: 5,
};

export interface PaperTrade {
  id: string;
  market: string;
  symbol: string;
  direction: 'long' | 'short';
  timeframe: string;
  signalBarTs: string;
  entryTs: string | null;
  exitTs: string | null;
  status: string;
  ledgerNetPct: number;
  fillRatio: number;
  extraSlippageBps: number;
  /** 체결률과 추가 슬리피지를 반영한 모의 순손익(%). */
  paperNetPct: number;
  sizeWeight: number;
  /** 실제 투입 금액(원) = 기준금액 × 체결률 × 권고비중. */
  notionalKrw: number;
  pnlKrw: number;
  disclosureType: string | null;
  recordedAt: string;
}

interface LedgerLike {
  id: string;
  market: string;
  symbol: string;
  direction: 'long' | 'short';
  timeframe: string;
  signalBarTs: string;
  entryTs: string | null;
  exitTs: string | null;
  status: string;
  netPct: number | null;
  sizeWeight?: number | null;
  entryBlocked?: boolean;
  disclosure?: { type?: string } | null;
  settleReason?: string | null;
}

export function paperTradeFor(entry: LedgerLike, policy: PaperExecutionPolicy = DEFAULT_PAPER_POLICY): PaperTrade | null {
  if (entry.entryBlocked === true) return null;
  if (entry.netPct == null || !Number.isFinite(entry.netPct)) return null;
  if (entry.settleReason) return null;
  if (!['TAKE', 'STOP', 'EXPIRED'].includes(entry.status)) return null;
  const fillRatio = policy.fillRatioByMarket[entry.market] ?? 0.95;
  const extraSlippageBps = policy.extraSlippageBpsByMarket[entry.market] ?? 5;
  const sizeWeight = clampWeight(entry.sizeWeight);
  const paperNetPct = round3(entry.netPct * fillRatio - extraSlippageBps / 100);
  const notionalKrw = Math.round(policy.notionalKrw * fillRatio * sizeWeight);
  return {
    id: entry.id,
    market: entry.market,
    symbol: entry.symbol,
    direction: entry.direction,
    timeframe: entry.timeframe,
    signalBarTs: entry.signalBarTs,
    entryTs: entry.entryTs,
    exitTs: entry.exitTs,
    status: entry.status,
    ledgerNetPct: round3(entry.netPct),
    fillRatio,
    extraSlippageBps,
    paperNetPct,
    sizeWeight,
    notionalKrw,
    pnlKrw: Math.round(notionalKrw * (paperNetPct / 100)),
    disclosureType: entry.disclosure?.type ?? null,
    recordedAt: new Date().toISOString(),
  };
}

function clampWeight(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1;
  return Math.min(1, Math.max(0.2, value));
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export interface PaperSummary {
  generatedAt: string;
  policy: PaperExecutionPolicy;
  trades: number;
  wins: number;
  winRate: number | null;
  avgNetPct: number | null;
  avgLedgerNetPct: number | null;
  avgFillRatio: number | null;
  totalPnlKrw: number;
  startingCapitalKrw: number;
  equityKrw: number;
  returnPct: number | null;
  maxDrawdownPct: number | null;
  byMarket: Record<string, {
    trades: number; wins: number; winRate: number | null;
    avgNetPct: number | null; pnlKrw: number;
  }>;
  skipped: { blocked: number; noPrice: number };
  note: string;
}

/** 결산된 원장 항목 전체로 모의 계좌 상태를 다시 계산한다(멱등·결정적). */
export function summarizePaper(
  entries: readonly LedgerLike[],
  policy: PaperExecutionPolicy = DEFAULT_PAPER_POLICY,
  now = new Date().toISOString(),
): { summary: PaperSummary; trades: PaperTrade[] } {
  const trades = entries
    .map((entry) => paperTradeFor(entry, policy))
    .filter((trade): trade is PaperTrade => trade != null)
    .sort((a, b) => Date.parse(a.signalBarTs) - Date.parse(b.signalBarTs));

  const blocked = entries.filter((entry) => entry.entryBlocked === true
    && entry.netPct != null && !entry.settleReason).length;
  const noPrice = entries.filter((entry) => entry.settleReason != null).length;

  const byMarket: PaperSummary['byMarket'] = {};
  for (const trade of trades) {
    const bucket = byMarket[trade.market] ?? (byMarket[trade.market] = {
      trades: 0, wins: 0, winRate: null, avgNetPct: null, pnlKrw: 0,
    });
    bucket.trades += 1;
    if (trade.paperNetPct > 0) bucket.wins += 1;
    bucket.pnlKrw += trade.pnlKrw;
  }
  for (const key of Object.keys(byMarket)) {
    const bucket = byMarket[key];
    const slice = trades.filter((trade) => trade.market === key);
    bucket.winRate = round3(bucket.wins / bucket.trades);
    bucket.avgNetPct = round3(slice.reduce((sum, trade) => sum + trade.paperNetPct, 0) / slice.length);
  }

  const nets = trades.map((trade) => trade.paperNetPct);
  const ledgerNets = trades.map((trade) => trade.ledgerNetPct);
  const totalPnlKrw = trades.reduce((sum, trade) => sum + trade.pnlKrw, 0);
  const equityKrw = policy.startingCapitalKrw + totalPnlKrw;

  let peak = policy.startingCapitalKrw;
  let equity = policy.startingCapitalKrw;
  let maxDrawdownPct = 0;
  for (const trade of trades) {
    equity += trade.pnlKrw;
    peak = Math.max(peak, equity);
    if (peak > 0) maxDrawdownPct = Math.max(maxDrawdownPct, ((peak - equity) / peak) * 100);
  }

  const summary: PaperSummary = {
    generatedAt: now,
    policy,
    trades: trades.length,
    wins: nets.filter((value) => value > 0).length,
    winRate: trades.length ? round3(nets.filter((value) => value > 0).length / trades.length) : null,
    avgNetPct: trades.length ? round3(nets.reduce((a, b) => a + b, 0) / trades.length) : null,
    avgLedgerNetPct: trades.length ? round3(ledgerNets.reduce((a, b) => a + b, 0) / trades.length) : null,
    avgFillRatio: trades.length ? round3(trades.reduce((sum, trade) => sum + trade.fillRatio, 0) / trades.length) : null,
    totalPnlKrw,
    startingCapitalKrw: policy.startingCapitalKrw,
    equityKrw,
    returnPct: policy.startingCapitalKrw > 0 ? round3((totalPnlKrw / policy.startingCapitalKrw) * 100) : null,
    maxDrawdownPct: round3(maxDrawdownPct),
    byMarket,
    skipped: { blocked, noPrice },
    note: '모의 체결 기록입니다. 주문이 아니며, 관측 원장 결산에 체결률·추가 슬리피지를 적용한 값을 씁니다.',
  };
  return { summary, trades };
}
