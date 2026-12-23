/**
 * 4시장 워크포워드 검증 입력 수집 — 시장별 '비용 반영 순손익' 원장만 읽는다.
 *
 * 원칙(대표 지시 2026-12-19):
 *  - 시장별로 원장을 따로 읽고 서로 섞지 않는다.
 *  - 손익은 비용 차감 후 값만 쓴다(ML 원장 netPct, 거미줄 학습원장 costs.netPnlUsdt).
 *  - 읽지 못하거나 형식이 어긋난 줄은 조용히 버리지 않고 건너뛴 수(skipped)를 남긴다.
 *  - 이 파일은 조회·변환만 한다. 주문·승격 실행 권한 없음.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { readWebGridLearningRecords } from './futures-web-grid-learning.service';
import { VALIDATION_LANES, type StrategyTrade, type ValidationLane } from './four-market-strategy-validation.service';

export const FOUR_MARKET_VALIDATION_REPORT_FILE = 'four_market_validation.json';

/** ML 원장(국내/미국/코인현물/코인선물 공통 관측 원장). */
export function mlLedgerPath(): string {
  return process.env.ML_LEDGER_PATH?.trim() || '/opt/stock-app/data/ml/ledger.jsonl';
}

export function mapMlMarketToLane(market: unknown): ValidationLane | null {
  if (typeof market !== 'string') return null;
  const key = market.trim().toUpperCase();
  if (key === 'KR' || key === 'KR_STOCK') return 'KR_STOCK';
  if (key === 'US' || key === 'US_STOCK') return 'US_STOCK';
  if (key === 'SPOT' || key === 'CRYPTO_SPOT') return 'CRYPTO_SPOT';
  if (key === 'FUTURES' || key === 'CRYPTO_FUTURES') return 'CRYPTO_FUTURES';
  return null;
}

const finiteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const CLOSED_ML_STATUSES = new Set(['TAKE', 'STOP', 'EXPIRED']);

/** ML 원장 JSONL → StrategyTrade[]. 청산 완료·netPct 유효 행만. */
export function parseMlLedgerRows(text: string): { trades: StrategyTrade[]; skipped: number } {
  const trades: StrategyTrade[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const row = JSON.parse(line) as Record<string, unknown>;
      const lane = mapMlMarketToLane(row?.market);
      if (!lane) { skipped += 1; continue; }
      const status = typeof row.status === 'string' ? row.status.toUpperCase() : '';
      if (!CLOSED_ML_STATUSES.has(status)) { skipped += 1; continue; }
      const netPnl = row.netPct;
      if (!finiteNumber(netPnl)) { skipped += 1; continue; }
      const closedAt = typeof row.exitTs === 'string' ? row.exitTs
        : typeof row.settledAt === 'string' ? row.settledAt : null;
      if (!closedAt || !Number.isFinite(Date.parse(closedAt))) { skipped += 1; continue; }
      const id = typeof row.id === 'string' && row.id.trim() ? row.id.trim() : `${lane}:${closedAt}:${trades.length}`;
      if (seen.has(id)) { skipped += 1; continue; }
      seen.add(id);
      trades.push({ id, lane, closedAt, netPnl });
    } catch {
      skipped += 1;
    }
  }
  return { trades, skipped };
}

/** 거미줄 학습원장의 실거래(live) 청산 기록 → StrategyTrade[](비용 반영 순손익 USDT). */
export function cryptoFuturesTradesFromLearning(records: readonly any[]): { trades: StrategyTrade[]; skipped: number } {
  const trades: StrategyTrade[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const record of records) {
    if (!record || record.mode !== 'live' || record.status !== 'closed') continue;
    const closedAt = typeof record.closedAt === 'string' ? record.closedAt : null;
    if (!closedAt || !Number.isFinite(Date.parse(closedAt))) { skipped += 1; continue; }
    const netPnl = finiteNumber(record?.costs?.netPnlUsdt)
      ? record.costs.netPnlUsdt
      : finiteNumber(record.pnlUsdt) ? record.pnlUsdt : null;
    if (netPnl == null) { skipped += 1; continue; }
    const id = typeof record.id === 'string' && record.id.trim() ? `grid:${record.id}` : `grid:${closedAt}:${trades.length}`;
    if (seen.has(id)) { skipped += 1; continue; }
    seen.add(id);
    trades.push({ id, lane: 'CRYPTO_FUTURES', closedAt, netPnl });
  }
  return { trades, skipped };
}

export type FourMarketTradeSources = {
  mlLedgerPath: string;
  mlLedgerTrades: number;
  mlLedgerSkipped: number;
  gridLearningTrades: number;
  gridLearningSkipped: number;
  countsByLane: Record<ValidationLane, number>;
  notes: string[];
};

/**
 * 4시장 검증 입력을 모은다.
 * - 국내/미국/코인현물: ML 원장(netPct, 비용 반영).
 * - 코인선물: 거미줄 학습원장 live 청산(실제 자동매매)이 있으면 그것만, 없으면 ML 원장 FUTURES.
 */
export function collectFourMarketValidationTrades(deps: {
  mlLedgerText?: string | null;
  learningRecords?: readonly any[];
  mlPath?: string;
} = {}): { trades: StrategyTrade[]; sources: FourMarketTradeSources } {
  const notes: string[] = [];
  let mlText = deps.mlLedgerText ?? null;
  if (mlText == null) {
    try { mlText = readFileSync(deps.mlPath ?? mlLedgerPath(), 'utf8'); }
    catch { mlText = null; notes.push('ML_LEDGER_UNREADABLE'); }
  }
  const ml = mlText != null ? parseMlLedgerRows(mlText) : { trades: [] as StrategyTrade[], skipped: 0 };
  let learning: { trades: StrategyTrade[]; skipped: number };
  if (deps.learningRecords) learning = cryptoFuturesTradesFromLearning(deps.learningRecords);
  else {
    try { learning = cryptoFuturesTradesFromLearning(readWebGridLearningRecords()); }
    catch { learning = { trades: [], skipped: 0 }; notes.push('GRID_LEARNING_UNREADABLE'); }
  }
  const gridFutures = learning.trades.filter((trade) => trade.lane === 'CRYPTO_FUTURES');
  const useGridFutures = gridFutures.length > 0;
  const trades: StrategyTrade[] = [
    ...ml.trades.filter((trade) => !(useGridFutures && trade.lane === 'CRYPTO_FUTURES')),
    ...gridFutures,
  ];
  if (useGridFutures && ml.trades.some((trade) => trade.lane === 'CRYPTO_FUTURES')) {
    notes.push('CRYPTO_FUTURES_SOURCE=GRID_LIVE_LEARNING');
  } else if (useGridFutures) {
    notes.push('CRYPTO_FUTURES_SOURCE=GRID_LIVE_LEARNING');
  } else {
    notes.push('CRYPTO_FUTURES_SOURCE=ML_LEDGER');
  }
  const countsByLane = Object.fromEntries(VALIDATION_LANES.map((lane) => [lane, trades.filter((trade) => trade.lane === lane).length])) as Record<ValidationLane, number>;
  return {
    trades,
    sources: {
      mlLedgerPath: deps.mlPath ?? mlLedgerPath(),
      mlLedgerTrades: ml.trades.length,
      mlLedgerSkipped: ml.skipped,
      gridLearningTrades: gridFutures.length,
      gridLearningSkipped: learning.skipped,
      countsByLane,
      notes,
    },
  };
}

/** 최신 검증 결과를 파일로 보관(조회 실패가 응답을 막지 않도록 호출부에서 감싼다). */
export function writeFourMarketValidationReport(report: unknown, dir: string): void {
  mkdirSync(dir, { recursive: true });
  const target = path.join(dir, FOUR_MARKET_VALIDATION_REPORT_FILE);
  const tmp = `${target}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(report, null, 2), 'utf8');
  renameSync(tmp, target);
}
