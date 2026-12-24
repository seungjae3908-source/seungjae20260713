/**
 * 관찰 데스크(연구탭) 표시 계약 — api-server GET /api/research/forward-observer/desk.
 * 값이 없으면 null 을 그대로 '아직 없음'으로 보여준다(0 이나 성공으로 덮지 않는다).
 * 이 화면은 모의 기록이며 주문·수익 보장이 아니다.
 */

export type DeskPool = {
  identityKey: string;
  strategyId: string | null;
  strategyVersion: string | null;
  parameterHashShort: string | null;
  market: string | null;
  timeframe: string | null;
  horizon: number | null;
  direction: string | null;
  observed: number;
  pending: number;
  settled: number;
  sampleSize: number;
  minimumSampleSize: number;
  recentSampleSize: number | null;
  status: string;
  reasons: string[];
  costBps: number | null;
  expectedNetReturn: number | null;
  recentNetReturn: number | null;
  lastObservedAt: string | null;
};

export type DeskLane = {
  laneId: string | null;
  market: string | null;
  outcome: string | null;
  scannedCards: number | null;
  recorded: number | null;
  noTrade: number | null;
  blocked: number | null;
  blockers: Record<string, number>;
  symbolFailures: number;
  failedSymbols: string[];
};

export type ForwardObserverDesk = {
  ok: true;
  schemaVersion: string;
  generatedAt: string | null;
  stale: boolean;
  staleReason: string | null;
  note: { heading: string; lead: string };
  disclaimer: string;
  totals: { observed: number; pending: number; settled: number; pools: number };
  byMarket: Array<{ market: string; observed: number; pending: number; settled: number }>;
  pools: DeskPool[];
  lastCycle: { generatedAt: string | null; lanes: DeskLane[] };
  admission: { minimumSampleSize: number | null; recentWindow: number | null };
  costTable: {
    approved: boolean;
    sha256Short: string | null;
    approvedAt: string | null;
    approvedBy: string | null;
    intent: string | null;
  };
  executionAuthority: 'NONE';
  profitabilityClaimAllowed: false;
};

export const MARKET_LABEL: Readonly<Record<string, string>> = {
  KR_STOCK: '국내주식',
  US_STOCK: '미국주식',
  CRYPTO_SPOT: '코인 현물',
  CRYPTO_FUTURES: '코인 선물',
};

export const MARKET_ORDER: readonly string[] = ['KR_STOCK', 'US_STOCK', 'CRYPTO_SPOT', 'CRYPTO_FUTURES'];

/** 시장 순서를 국내주식→미국주식→코인현물→코인선물로 고정한다. */
export function marketOrderRows<T extends { market: string }>(rows: readonly T[]): T[] {
  const order = new Map(MARKET_ORDER.map((market, index) => [market, index]));
  return [...rows].sort((left, right) =>
    (order.get(left.market) ?? 99) - (order.get(right.market) ?? 99) || left.market.localeCompare(right.market));
}

export function marketLabel(market: string | null | undefined): string {
  if (!market) return '시장 미상';
  return MARKET_LABEL[market] ?? market;
}

export function timeframeLabel(timeframe: string | null | undefined): string {
  switch (timeframe) {
    case '15m': return '15분봉';
    case '60m': return '1시간봉';
    case '4H': return '4시간봉';
    case '1D': return '일봉';
    default: return timeframe ? String(timeframe) : '시간봉 미상';
  }
}

export function directionLabel(direction: string | null | undefined): string {
  if (direction === 'LONG' || direction === 'BUY') return '롱(상승 베팅)';
  if (direction === 'SHORT' || direction === 'SELL') return '숏(하락 베팅)';
  return '방향 미상';
}

export function laneLabel(lane: DeskLane): string {
  const market = marketLabel(lane.market ?? (lane.laneId ? lane.laneId.split('_')[0] : null));
  const rest = (lane.laneId ?? '').split('_').slice(1).join('_');
  const strategy = rest.startsWith('SCALPING') ? '스캘핑' : rest.startsWith('SWING') ? '스윙' : rest.startsWith('MID_LONG') ? '중장기' : '전략';
  const timeframe = rest.endsWith('15M') ? '15분봉' : rest.endsWith('60M') ? '1시간봉' : rest.endsWith('4H') ? '4시간봉' : rest.endsWith('1D') ? '일봉' : '';
  return [market, strategy, timeframe].filter(Boolean).join(' ');
}

export function blockerLabel(code: string): string {
  switch (code) {
    case 'SCANNER_SIGNAL_TERMINAL_STATE': return '이미 끝난 신호(장 마감 등)라 관찰 안 함';
    case 'SCANNER_TIMEOUT': return '검색 시간이 모자라 확인 못 함';
    case 'SCANNER_DATA_NOT_COMPLETE': return '검색 자료가 완전하지 않음';
    case 'SCANNER_PARTIAL_RESULT': return '검색 결과 일부만 받음';
    case 'SCANNER_PROVIDER_ERROR': return '시세 공급자 오류';
    case 'SCANNER_FAILURES_PRESENT': return '검색 중 실패한 종목 있음';
    case 'SCANNER_PAGE_FAILURE_PRESENT': return '검색 페이지 오류';
    case 'NO_TRADE': return '조건에 맞는 신호 없음';
    case 'DATA_EVIDENCE_STALE': return '자료가 오래됨(장 마감 등)';
    case 'DATA_STATE_NOT_COMPLETE': return '검색 자료 상태가 완전하지 않음';
    case 'DATA_QUALITY_BLOCKED': return '데이터 품질 점검에서 막힘';
    case 'DATA_PROVENANCE_REQUIRED': return '자료 출처가 확인되지 않음';
    case 'SIGNAL_OBSERVED_AT_REQUIRED':
    case 'DATA_TIMESTAMP_REQUIRED':
    case 'SIGNAL_EXPIRY_REQUIRED': return '신호 시각 정보가 없음';
    case 'INVALID_SIGNAL_EXPIRY': return '신호 유효시간이 잘못됨';
    case 'LOOKAHEAD_DATA_TIMESTAMP': return '자료 시각이 신호보다 미래';
    default: return code;
  }
}

/** 비용 뺀 기대수익(소수 비율)을 사람이 읽는 퍼센트로. 없으면 '아직 없음'. */
export function formatNetReturn(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '아직 없음';
  const percent = value * 100;
  const sign = percent > 0 ? '+' : '';
  return `${sign}${percent.toFixed(2)}%`;
}

/** 초보자용 한 줄 상태 설명 — 판정 코드 그대로가 아니라 뜻을 말로. */
export function describePoolStatus(pool: Pick<DeskPool, 'status' | 'sampleSize' | 'minimumSampleSize' | 'reasons'>): { title: string; detail: string } {
  const need = pool.minimumSampleSize;
  switch (pool.status) {
    case 'PROMOTED':
      return { title: '알림 후보 통과', detail: `정산 ${pool.sampleSize}건에서 비용을 뺀 결과가 꾸준히 플러스입니다. 최근 결과가 나빠지면 자동으로 보류됩니다.` };
    case 'DEMOTED':
      return { title: '최근 결과가 나빠 보류', detail: `정산 ${pool.sampleSize}건 중 최근 결과가 비용을 빼면 마이너스라 알림에서 뺐습니다.` };
    case 'OBSERVE_ONLY':
      return { title: '구경만 하는 중', detail: `정산 ${pool.sampleSize}건 기준으로는 비용을 뺀 기대수익이 플러스가 아닙니다. 기록은 계속 쌓습니다.` };
    case 'INSUFFICIENT_SAMPLE':
    default:
      if (pool.reasons.includes('APPROVED_COST_TABLE_UNAVAILABLE')) {
        return { title: '비용표 확인 필요', detail: '승인된 비용표를 확인하지 못해 수익 계산을 하지 않았습니다.' };
      }
      return { title: '기록 모으는 중', detail: `정산 기록이 ${need}건 모이면 통과 여부를 판정합니다. 지금 ${pool.sampleSize}건입니다.` };
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function isNullableString(value: unknown): boolean {
  return value === null || typeof value === 'string';
}
function isNullableNumber(value: unknown): boolean {
  return value === null || (typeof value === 'number' && Number.isFinite(value));
}

/** 응답 계약 검증 — 하나라도 어긋나면 화면에 표시하지 않는다. */
export function isValidForwardObserverDesk(data: unknown): data is ForwardObserverDesk {
  if (!isObject(data) || data.ok !== true) return false;
  if (typeof data.schemaVersion !== 'string' || !data.schemaVersion.startsWith('forward-observer-desk-')) return false;
  if (!isNullableString(data.generatedAt) || typeof data.stale !== 'boolean') return false;
  if (!isObject(data.note) || typeof data.note.heading !== 'string' || typeof data.note.lead !== 'string') return false;
  if (typeof data.disclaimer !== 'string') return false;
  if (!isObject(data.totals) || !isCount(data.totals.observed) || !isCount(data.totals.pending)
    || !isCount(data.totals.settled) || !isCount(data.totals.pools)) return false;
  if (!Array.isArray(data.byMarket)) return false;
  for (const row of data.byMarket) {
    if (!isObject(row) || typeof row.market !== 'string' || !isCount(row.observed)
      || !isCount(row.pending) || !isCount(row.settled)) return false;
  }
  if (!Array.isArray(data.pools)) return false;
  for (const pool of data.pools) {
    if (!isObject(pool) || typeof pool.identityKey !== 'string' || typeof pool.status !== 'string') return false;
    if (!isCount(pool.observed) || !isCount(pool.pending) || !isCount(pool.settled)
      || !isCount(pool.sampleSize) || !isCount(pool.minimumSampleSize)) return false;
    if (!isNullableNumber(pool.expectedNetReturn) || !isNullableNumber(pool.recentNetReturn) || !isNullableNumber(pool.costBps)) return false;
    if (!Array.isArray(pool.reasons) || pool.reasons.some((reason) => typeof reason !== 'string')) return false;
  }
  if (!isObject(data.lastCycle) || !Array.isArray(data.lastCycle.lanes)) return false;
  for (const lane of data.lastCycle.lanes) {
    if (!isObject(lane) || !isObject(lane.blockers)) return false;
    if (!Array.isArray(lane.failedSymbols) || lane.failedSymbols.some((symbol) => typeof symbol !== 'string')) return false;
    if (!isCount(lane.symbolFailures)) return false;
  }
  if (!isObject(data.admission) || !isNullableNumber(data.admission.minimumSampleSize)) return false;
  if (!isObject(data.costTable) || typeof data.costTable.approved !== 'boolean') return false;
  if (data.executionAuthority !== 'NONE' || data.profitabilityClaimAllowed !== false) return false;
  return true;
}
