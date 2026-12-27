/**
 * Bottom Hunter CRYPTO ULTIMATE — 유동성 필터.
 *
 * - 거래대금만으로 통과시키지 않는다: 호가 스프레드·깊이·기준 주문 크기(1회 2만원 상당) 대비 예상 슬리피지와
 *   체결 비율을 함께 본다.
 * - 상장 직후 / 거래지원 중단 / 이상 가격 / 경고 플래그는 제외 또는 격리한다.
 * - 데이터가 없으면 통과가 아니다(UNKNOWN → EXCLUDED, 사유에 DATA_* 기록).
 */
import type { CryptoMarket } from './crypto-config';
import { CRYPTO_MARKET_CONFIG } from './crypto-config';
import type {
  CryptoLiquidityVerdict, CryptoUniverseEntry, CryptoUniverseSnapshot,
} from './crypto-data';
import { turnoverStability } from './crypto-indicators';

export interface LiquidityExtras {
  /** 최근 7개 확정 일봉의 거래대금(quote). 데이터 부족 시 null */
  dailyQuoteVolumes7: number[] | null;
  /** 1D 캔들 전체 봉 수(상장 경과 추정) */
  historyDays: number | null;
  /** 호가 스냅샷 나이(초). 스냅샷 없으면 null */
  snapshotAgeSec: number | null;
  nowMs: number;
}

export function evaluateLiquidity(
  market: CryptoMarket,
  entry: CryptoUniverseEntry,
  extras: LiquidityExtras,
): CryptoLiquidityVerdict {
  const cfg = CRYPTO_MARKET_CONFIG[market].liquidity;
  const reasons: string[] = [];
  const hardExclude: string[] = [];
  const quarantine: string[] = [];

  // 거래지원 상태
  if (entry.supportStatus !== 'normal' && entry.supportStatus !== 'active') {
    quarantine.push('SUPPORT_NOT_NORMAL');
  }
  if (entry.warningFlag) quarantine.push('MARKET_WARNING_FLAG');
  if (entry.cautionFlags.length > 0) quarantine.push('MARKET_CAUTION_FLAG');

  // 상장 경과
  const listedAgeDays = entry.listedAt !== null && entry.listedAt > 0
    ? (extras.nowMs - entry.listedAt) / 86_400_000
    : (extras.historyDays !== null ? extras.historyDays : null);
  if (listedAgeDays === null) {
    hardExclude.push('LISTING_AGE_UNKNOWN');
  } else if (listedAgeDays < cfg.minListedDays) {
    hardExclude.push('LISTED_TOO_RECENT');
  }

  // 24h 거래대금
  if (entry.turnover24hQuote === null) {
    hardExclude.push('TURNOVER_24H_MISSING');
  } else if (entry.turnover24hQuote < cfg.minTurnover24hQuote) {
    hardExclude.push('LOW_24H_TURNOVER');
  }

  // 7일 평균 거래대금 + 안정성
  const stability = extras.dailyQuoteVolumes7 ? turnoverStability(extras.dailyQuoteVolumes7) : null;
  if (!extras.dailyQuoteVolumes7 || extras.dailyQuoteVolumes7.length < 7 || stability === null) {
    hardExclude.push('HISTORY_7D_INSUFFICIENT');
  } else {
    if (stability.avg === null || stability.avg < cfg.minAvg7dQuote) hardExclude.push('LOW_7D_AVG_TURNOVER');
    if (stability.zeroDays > cfg.maxZeroTurnoverDays) hardExclude.push('ZERO_TURNOVER_DAYS');
    if (stability.cv === null || stability.cv > cfg.maxTurnoverCv) hardExclude.push('TURNOVER_UNSTABLE');
  }

  // 이상 가격: 24h 고저 변동폭이 비정상적으로 큰 경우
  if (entry.high24h !== null && entry.low24h !== null && entry.low24h > 0) {
    const rangeRatio = (entry.high24h - entry.low24h) / entry.low24h;
    if (rangeRatio > cfg.maxDailyRangeRatio) quarantine.push('ABNORMAL_PRICE_RANGE');
  }
  if (entry.lastPrice === null || !(entry.lastPrice > 0)) hardExclude.push('LAST_PRICE_MISSING');

  // 호가: 스프레드·깊이·예상 슬리피지·체결 비율
  if (extras.snapshotAgeSec === null) {
    hardExclude.push('ORDERBOOK_MISSING');
  } else if (extras.snapshotAgeSec > cfg.maxSnapshotAgeSec) {
    quarantine.push('ORDERBOOK_STALE');
  }
  if (entry.spreadBps === null) {
    hardExclude.push('SPREAD_MISSING');
  } else if (entry.spreadBps > cfg.maxSpreadBps) {
    hardExclude.push('SPREAD_TOO_WIDE');
  }
  const depth = entry.bidDepthQuote !== null && entry.askDepthQuote !== null
    ? entry.bidDepthQuote + entry.askDepthQuote : null;
  if (depth === null) {
    hardExclude.push('DEPTH_MISSING');
  } else if (depth < cfg.minDepthQuote) {
    hardExclude.push('DEPTH_TOO_THIN');
  }
  if (entry.estBuySlippageBps === null || entry.estSellSlippageBps === null) {
    hardExclude.push('SLIPPAGE_UNKNOWN');
  } else if (entry.estBuySlippageBps > cfg.maxEstimatedSlippageBps
    || entry.estSellSlippageBps > cfg.maxEstimatedSlippageBps) {
    hardExclude.push('SLIPPAGE_TOO_HIGH');
  }
  if (entry.estBuyFillRatio === null || entry.estSellFillRatio === null) {
    hardExclude.push('FILL_RATIO_UNKNOWN');
  } else if (entry.estBuyFillRatio < 1 || entry.estSellFillRatio < 1) {
    hardExclude.push('ORDER_SIZE_NOT_FILLABLE');
  }

  const allReasons = [...hardExclude, ...quarantine];
  const status: CryptoLiquidityVerdict['status'] = hardExclude.length > 0
    ? 'EXCLUDED' : (quarantine.length > 0 ? 'QUARANTINED' : 'PASS');
  reasons.push(...allReasons);
  return {
    status,
    reasons,
    metrics: {
      turnover24hQuote: entry.turnover24hQuote,
      avg7dQuote: stability?.avg ?? null,
      turnoverCv: stability?.cv ?? null,
      zeroTurnoverDays: stability?.zeroDays ?? null,
      spreadBps: entry.spreadBps,
      depthQuote: depth,
      estBuySlippageBps: entry.estBuySlippageBps,
      estSellSlippageBps: entry.estSellSlippageBps,
      estBuyFillRatio: entry.estBuyFillRatio,
      estSellFillRatio: entry.estSellFillRatio,
      listedAgeDays,
      snapshotAgeSec: extras.snapshotAgeSec,
    },
  };
}

export function summarizeUniverseMarket(
  market: CryptoMarket,
  entries: (CryptoUniverseEntry & { liquidity: CryptoLiquidityVerdict })[],
  listedCount: number,
): CryptoUniverseSnapshot['markets'][CryptoMarket] {
  const reasonCounts: Record<string, number> = {};
  let passedCount = 0;
  let excludedCount = 0;
  let quarantinedCount = 0;
  let missingDataCount = 0;
  for (const entry of entries) {
    for (const reason of entry.liquidity.reasons) reasonCounts[reason] = (reasonCounts[reason] ?? 0) + 1;
    if (entry.liquidity.status === 'PASS') passedCount += 1;
    else if (entry.liquidity.status === 'EXCLUDED') excludedCount += 1;
    else quarantinedCount += 1;
    if (entry.liquidity.reasons.some((r) => r.endsWith('_MISSING') || r.endsWith('_UNKNOWN') || r.endsWith('_INSUFFICIENT'))) {
      missingDataCount += 1;
    }
  }
  const contractClassCounts: Record<string, number> = {};
  for (const entry of entries) {
    const cls = entry.contractClass ?? (market === 'FUTURES' ? 'UNKNOWN' : 'CRYPTO');
    contractClassCounts[cls] = (contractClassCounts[cls] ?? 0) + 1;
  }
  const strategyEligibleCount = entries.filter(
    (entry) => entry.liquidity.status === 'PASS' && (entry.contractClass ?? 'CRYPTO') === 'CRYPTO',
  ).length;
  return {
    market,
    listedCount,
    evaluatedCount: entries.length,
    passedCount,
    excludedCount,
    quarantinedCount,
    missingDataCount,
    reasonCounts,
    entries,
    contractClassCounts,
    strategyEligibleCount,
  };
}
