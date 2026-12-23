/**
 * 4시장 거래전략 공통 — 워크포워드(시간순 분할) 검증 게이트.
 *
 * 원칙(대표 지시 2026-12-19):
 * - 시장별로 따로 검증한다(국내주식/미국주식/코인현물/코인선물 표본을 섞지 않는다).
 * - 손익은 반드시 비용 반영 후 순손익(netPnl)만 받는다(비용표 승인 규칙).
 * - 미래 정보를 쓰지 않도록 청산 시각 순으로 정렬하고, 앞 구간(훈련) 뒤 구간(검증) 순서로만 나눈다.
 * - 표본이 부족하면 통과가 아니라 INSUFFICIENT(보류)로 돌려준다.
 * - 이 모듈은 조회·판정만 한다(주문·전략 변경 권한 없음).
 */
export type ValidationLane = 'KR_STOCK' | 'US_STOCK' | 'CRYPTO_SPOT' | 'CRYPTO_FUTURES';
export const VALIDATION_LANES: readonly ValidationLane[] = ['KR_STOCK', 'US_STOCK', 'CRYPTO_SPOT', 'CRYPTO_FUTURES'];

export type StrategyTrade = {
  id: string;
  lane: ValidationLane;
  closedAt: string;
  /** 비용(수수료·슬리피지·펀딩) 반영 후 순손익(해당 시장 통화, 음수 가능). */
  netPnl: number;
};

export type WalkForwardOptions = {
  /** 최소 표본(청산 건수). 기본 30. */
  minTrades?: number;
  /** 검증 구간 분할 수. 기본 3. */
  folds?: number;
  /** 훈련 구간 비율. 기본 0.4. */
  trainFraction?: number;
  /** 검증 구간 최소 승률(%). 기본 50. */
  minWinRatePct?: number;
  /** 통과에 필요한 양수 검증 폴드 수. 기본 2. */
  minPositiveFolds?: number;
};

export type WalkForwardFold = {
  index: number;
  trainCount: number;
  testCount: number;
  testStart: string;
  testEnd: string;
  testNetPnl: number;
  testWinRatePct: number | null;
  passed: boolean;
};

export type LaneValidationStatus = 'PROMOTE_CANDIDATE' | 'REJECT' | 'INSUFFICIENT';

export type LaneValidationResult = {
  lane: ValidationLane;
  status: LaneValidationStatus;
  reasons: string[];
  tradeCount: number;
  /** PAPER_FORWARD 승격 가능 여부 — 서비스는 판정만 하고 실제 승격은 별도 승인 절차를 따른다. */
  allowedForPaperForward: boolean;
  folds: WalkForwardFold[];
  overallTestNetPnl: number | null;
  overallTestWinRatePct: number | null;
};

export type FourMarketValidationResult = {
  generatedAt: string;
  lanes: LaneValidationResult[];
  allLanesReady: boolean;
  executionAuthority: 'NONE';
};

const finiteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const round2 = (value: number) => Math.round(value * 100) / 100;

function statsOf(rows: readonly StrategyTrade[]) {
  const total = rows.reduce((sum, row) => sum + row.netPnl, 0);
  const wins = rows.filter((row) => row.netPnl > 0).length;
  return {
    netPnl: round2(total),
    winRatePct: rows.length > 0 ? Math.round((wins / rows.length) * 1000) / 10 : null,
  };
}

/** 한 시장의 청산 거래를 시간순 훈련/검증 구간으로 나눠 워크포워드 검증한다. */
export function validateLaneWalkForward(
  lane: ValidationLane,
  trades: readonly StrategyTrade[],
  options: WalkForwardOptions = {},
): LaneValidationResult {
  const minTrades = Math.max(1, options.minTrades ?? 30);
  const folds = Math.max(1, options.folds ?? 3);
  const trainFraction = Math.min(0.9, Math.max(0.1, options.trainFraction ?? 0.4));
  const minWinRatePct = options.minWinRatePct ?? 50;
  const minPositiveFolds = Math.max(1, Math.min(folds, options.minPositiveFolds ?? 2));

  const base: LaneValidationResult = {
    lane, status: 'INSUFFICIENT', reasons: [], tradeCount: 0,
    allowedForPaperForward: false, folds: [], overallTestNetPnl: null, overallTestWinRatePct: null,
  };
  // 같은 시장 + 유효한(청산 시각·순손익 숫자) 기록만, 청산 시각 오름차순(미래 정보 차단).
  const rows = trades
    .filter((row) => row.lane === lane && finiteNumber(row.netPnl) && Number.isFinite(Date.parse(row.closedAt)))
    .slice()
    .sort((a, b) => Date.parse(a.closedAt) - Date.parse(b.closedAt));
  base.tradeCount = rows.length;
  if (rows.length < minTrades) {
    return { ...base, reasons: [`MIN_TRADES:${rows.length}/${minTrades}`] };
  }
  const trainCount = Math.max(1, Math.floor(rows.length * trainFraction));
  const remaining = rows.slice(trainCount);
  if (remaining.length < folds) {
    return { ...base, reasons: [`TEST_WINDOW_TOO_SMALL:${remaining.length}/${folds}`] };
  }
  const foldResults: WalkForwardFold[] = [];
  const testRows: StrategyTrade[] = [];
  for (let index = 0; index < folds; index += 1) {
    const from = Math.floor((remaining.length * index) / folds);
    const to = Math.floor((remaining.length * (index + 1)) / folds);
    const slice = remaining.slice(from, Math.max(from + 1, to));
    if (slice.length === 0) continue;
    const stats = statsOf(slice);
    const passed = stats.netPnl > 0 && (stats.winRatePct ?? 0) >= minWinRatePct;
    testRows.push(...slice);
    foldResults.push({
      index: index + 1,
      trainCount: trainCount + from,
      testCount: slice.length,
      testStart: slice[0]!.closedAt,
      testEnd: slice[slice.length - 1]!.closedAt,
      testNetPnl: stats.netPnl,
      testWinRatePct: stats.winRatePct,
      passed,
    });
  }
  const overall = statsOf(testRows);
  const positiveFolds = foldResults.filter((row) => row.passed).length;
  const reasons: string[] = [];
  if (positiveFolds < minPositiveFolds) reasons.push(`NEGATIVE_FOLDS:${positiveFolds}/${foldResults.length}`);
  if (overall.netPnl <= 0) reasons.push('TEST_NET_PNL_NOT_POSITIVE');
  if ((overall.winRatePct ?? 0) < minWinRatePct) reasons.push(`TEST_WIN_RATE_BELOW_MIN:${overall.winRatePct ?? 'NA'}<${minWinRatePct}`);
  const candidate = reasons.length === 0;
  return {
    ...base,
    status: candidate ? 'PROMOTE_CANDIDATE' : 'REJECT',
    reasons,
    allowedForPaperForward: candidate,
    folds: foldResults,
    overallTestNetPnl: overall.netPnl,
    overallTestWinRatePct: overall.winRatePct,
  };
}

/** 4시장 전체 검증 — 시장별 독립 판정. 하나라도 비어 있으면 allLanesReady=false. */
export function validateFourMarketWalkForward(
  trades: readonly StrategyTrade[],
  options: WalkForwardOptions & { now?: Date } = {},
): FourMarketValidationResult {
  const lanes = VALIDATION_LANES.map((lane) => validateLaneWalkForward(lane, trades, options));
  return {
    generatedAt: (options.now ?? new Date()).toISOString(),
    lanes,
    allLanesReady: lanes.every((row) => row.allowedForPaperForward),
    executionAuthority: 'NONE',
  };
}
