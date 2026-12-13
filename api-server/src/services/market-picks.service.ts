/**
 * 4시장 "매수 근거" 후보 — 화면(분석실)과 텔레그램이 같은 계산을 쓰도록 서버에 한 벌만 둔다.
 *
 * 규칙:
 *  - 순위는 거래대금이 아니라 근거 점수다(당일 범위 위치 + 모멘텀 + 품질/유동성).
 *  - 값은 공급자 응답에서만 온다. 못 받으면 후보는 비고 dataStatus 로 사유를 적는다(0원·추정 금지).
 *  - 이 목록은 주문 지시가 아니다. 실주문은 승격 게이트를 통과한 전략만 한다.
 *  - 선물은 롱·숏을 나눠서 낸다(숏 후보를 롱으로 섞지 않는다).
 */
import { MarketListingService } from './market-listing.service';
import { MarketDataService } from './market-data.service';
import { fetchPublicMarketJson } from './public-market-http';
import type { QuoteRow } from '../services/market-data.service';

export type PickLane = 'KR' | 'US' | 'SPOT' | 'FUTURES';

export interface EvidencePick {
  ticker: string;
  name: string;
  market: PickLane;
  direction?: 'LONG' | 'SHORT';
  price: number | null;
  changePercent: number | null;
  /** 0~100. 이 점수로 정렬한다. 수익률 예측치가 아니다. */
  score: number;
  reasons: string[];
  risks: string[];
  asOf: string | null;
}

export interface LanePicks {
  lane: PickLane;
  picks: EvidencePick[];
  dataStatus: 'ok' | 'partial' | 'unavailable';
  asOf: string | null;
  note: string | null;
}

const UNKNOWN = '—';

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function money(value: number): string {
  if (!Number.isFinite(value)) return UNKNOWN;
  return value.toLocaleString('ko-KR', { maximumFractionDigits: value < 10 ? 4 : 2 });
}

export interface ScoredRow {
  score: number;
  position: number;
  change: number | null;
  tradingValue: number | null;
  quality: number | null;
}

/** 주식·현물 공통: 당일 범위 위치(0~100) + 모멘텀 + 품질. */
export function stockEvidenceScore(row: {
  price?: number | null;
  high?: number | null;
  low?: number | null;
  changePercent?: number | null;
  tradingValue?: number | null;
  ratingScore?: number | null;
}): ScoredRow | null {
  const price = typeof row.price === 'number' && Number.isFinite(row.price) ? row.price : null;
  const high = typeof row.high === 'number' && Number.isFinite(row.high) ? row.high : null;
  const low = typeof row.low === 'number' && Number.isFinite(row.low) ? row.low : null;
  if (price == null || high == null || low == null || high <= low) return null;
  const position = clamp01((price - low) / (high - low)) * 100;
  const change = typeof row.changePercent === 'number' && Number.isFinite(row.changePercent) ? row.changePercent : null;
  const momentum = clamp01(((change ?? 0) + 5) / 10);
  const quality = typeof row.ratingScore === 'number' && Number.isFinite(row.ratingScore)
    ? clamp01(row.ratingScore > 1 ? row.ratingScore / 100 : row.ratingScore)
    : null;
  const score = 45 * (position / 100) + 35 * momentum + 20 * (quality ?? 0.5);
  return {
    score,
    position,
    change,
    tradingValue: typeof row.tradingValue === 'number' ? row.tradingValue : null,
    quality,
  };
}

/** 선물: 롱은 범위 상단·상승, 숏은 범위 하단·하락 + 펀딩(쏠림)을 본다. */
export function futuresEvidenceScore(row: {
  price?: number | null;
  high?: number | null;
  low?: number | null;
  changePercent?: number | null;
  fundingRatePercent?: number | null;
}): { long: number; short: number; position: number } | null {
  const price = typeof row.price === 'number' && Number.isFinite(row.price) ? row.price : null;
  const high = typeof row.high === 'number' && Number.isFinite(row.high) ? row.high : null;
  const low = typeof row.low === 'number' && Number.isFinite(row.low) ? row.low : null;
  if (price == null || high == null || low == null || high <= low) return null;
  const position = clamp01((price - low) / (high - low)) * 100;
  const change = typeof row.changePercent === 'number' && Number.isFinite(row.changePercent) ? row.changePercent : 0;
  const funding = typeof row.fundingRatePercent === 'number' && Number.isFinite(row.fundingRatePercent) ? row.fundingRatePercent : 0;
  const strength = clamp01((change + 5) / 10);
  const weakness = clamp01((-change + 5) / 10);
  const fundingCrowd = clamp01((funding + 0.05) / 0.1);
  return {
    long: 45 * (position / 100) + 35 * strength + 20 * fundingCrowd,
    short: 45 * ((100 - position) / 100) + 35 * weakness + 20 * fundingCrowd,
    position,
  };
}

const STABLE = new Set(['USDT', 'USDC', 'DAI', 'TUSD', 'BUSD', 'USDE', 'FDUSD', 'PYUSD']);

function uniqueRows<T extends { ticker?: string; symbol?: string }>(rows: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const row of rows) {
    const key = String(row.ticker ?? row.symbol ?? '').toUpperCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}

/** 순수 함수: 후보 행 → 상위 픽. 화면·텔레그램·테스트가 같은 정렬을 쓴다. */
export function buildStockPicks(
  lane: 'KR' | 'US',
  rows: QuoteRow[],
  options: { limit?: number; minTradingValue?: number; minScore?: number; asOf?: string | null } = {},
): EvidencePick[] {
  const limit = options.limit ?? 3;
  // 근거 점수 하한. 하한 없이 상위 N개를 뽑으면 '마이너스 등락 종목'도 추천처럼 보인다.
  const minScore = options.minScore ?? 55;
  const minTradingValue = options.minTradingValue ?? (lane === 'KR' ? 5_000_000_000 : 30_000_000);
  const scored: Array<{ row: QuoteRow; scored: ScoredRow }> = [];
  for (const row of uniqueRows(rows)) {
    const scoredRow = stockEvidenceScore({
      price: row.price,
      high: row.high,
      low: row.low,
      changePercent: row.changePercent,
      tradingValue: row.tradingValue,
      ratingScore: typeof (row.rating as { score?: number } | undefined)?.score === 'number'
        ? (row.rating as { score?: number }).score ?? null
        : null,
    });
    if (!scoredRow) continue;
    if ((scoredRow.tradingValue ?? 0) < minTradingValue) continue;
    // 이미 크게 오른 뒤 따라사는 후보는 제외한다(추격 금지).
    if ((scoredRow.change ?? 0) >= 12) continue;
    scored.push({ row, scored: scoredRow });
  }
  scored.sort((a, b) => b.scored.score - a.scored.score);
  return scored.filter((entry) => entry.scored.score >= minScore).slice(0, limit).map(({ row, scored: value }) => {
    const reasons = [
      `당일 범위 상단 ${Math.round(value.position)}%`,
      value.change == null ? '등락 확인 불가' : `등락 ${value.change >= 0 ? '+' : ''}${value.change.toFixed(2)}%`,
    ];
    if (value.tradingValue != null) reasons.push(`거래대금 ${Math.round(value.tradingValue / 100_000_000).toLocaleString('ko-KR')}억`);
    const risks = value.change != null && value.change < 0
      ? ['당일 하락 중 — 추세 이탈 위험']
      : ['단기 급등 뒤 되돌림 위험'];
    return {
      ticker: row.ticker,
      name: row.name,
      market: lane,
      direction: 'LONG' as const,
      price: Number.isFinite(row.price) ? row.price : null,
      changePercent: value.change,
      score: Math.round(value.score * 10) / 10,
      reasons,
      risks,
      asOf: options.asOf ?? row.updatedAt ?? null,
    };
  });
}

export function buildSpotPicks(
  rows: Array<{
    symbol: string;
    price?: number | null;
    high?: number | null;
    low?: number | null;
    changePercent?: number | null;
    tradingValue?: number | null;
  }>,
  options: { limit?: number; minScore?: number; asOf?: string | null } = {},
): EvidencePick[] {
  const limit = options.limit ?? 3;
  const minScore = options.minScore ?? 55;
  const scored: Array<{ row: typeof rows[number]; scored: ScoredRow }> = [];
  for (const row of rows) {
    const base = String(row.symbol ?? '').replace(/^KRW-/, '').toUpperCase();
    if (!base || STABLE.has(base)) continue;
    const value = stockEvidenceScore({
      price: row.price,
      high: row.high,
      low: row.low,
      changePercent: row.changePercent,
      tradingValue: row.tradingValue,
      ratingScore: null,
    });
    if (!value) continue;
    if ((value.tradingValue ?? 0) < 1_000_000_000) continue; // 10억 미만은 호가 얇음
    if ((value.change ?? 0) >= 15) continue; // 급등 추격 제외
    scored.push({ row, scored: value });
  }
  scored.sort((a, b) => b.scored.score - a.scored.score);
  return scored.filter((entry) => entry.scored.score >= minScore).slice(0, limit).map(({ row, scored: value }) => ({
    ticker: String(row.symbol).startsWith('KRW-') ? String(row.symbol) : `KRW-${String(row.symbol)}`,
    name: String(row.symbol).replace(/^KRW-/, ''),
    market: 'SPOT' as const,
    direction: 'LONG' as const,
    price: row.price ?? null,
    changePercent: value.change,
    score: Math.round(value.score * 10) / 10,
    reasons: [
      `24시간 범위 상단 ${Math.round(value.position)}%`,
      value.change == null ? '등락 확인 불가' : `등락 ${value.change >= 0 ? '+' : ''}${value.change.toFixed(2)}%`,
      value.tradingValue == null ? '거래대금 확인 불가' : `거래대금 ${money(value.tradingValue)}원`,
    ],
    risks: ['변동성 큰 시장 — 손절 기준 없이는 진입 금지'],
    asOf: options.asOf ?? null,
  }));
}

export function buildFuturesPicks(
  rows: Array<{
    symbol: string;
    price?: number | null;
    high?: number | null;
    low?: number | null;
    changePercent?: number | null;
    fundingRatePercent?: number | null;
    tradingValue?: number | null;
  }>,
  options: { limit?: number; minScore?: number; asOf?: string | null } = {},
): EvidencePick[] {
  const limit = options.limit ?? 3;
  const minScore = options.minScore ?? 50;
  const longs: Array<{ row: typeof rows[number]; score: number; position: number }> = [];
  const shorts: Array<{ row: typeof rows[number]; score: number; position: number }> = [];
  for (const row of rows) {
    const value = futuresEvidenceScore(row);
    if (!value) continue;
    if ((row.tradingValue ?? 0) < 5_000_000) continue;
    // 하루 ±25% 이상 움직인 종목은 이미 늦었다(추격 금지).
    if (Math.abs(row.changePercent ?? 0) >= 20) continue;
    longs.push({ row, score: value.long, position: value.position });
    shorts.push({ row, score: value.short, position: value.position });
  }
  longs.sort((a, b) => b.score - a.score);
  shorts.sort((a, b) => b.score - a.score);
  const toPick = (item: { row: typeof rows[number]; score: number; position: number }, direction: 'LONG' | 'SHORT'): EvidencePick => {
    const change = typeof item.row.changePercent === 'number' ? item.row.changePercent : null;
    const funding = typeof item.row.fundingRatePercent === 'number' ? item.row.fundingRatePercent : null;
    return {
      ticker: item.row.symbol,
      name: item.row.symbol,
      market: 'FUTURES',
      direction,
      price: item.row.price ?? null,
      changePercent: change,
      score: Math.round(item.score * 10) / 10,
      reasons: [
        `24시간 범위 ${direction === 'LONG' ? '상단' : '하단'} ${Math.round(direction === 'LONG' ? item.position : 100 - item.position)}%`,
        change == null ? '등락 확인 불가' : `등락 ${change >= 0 ? '+' : ''}${change.toFixed(2)}%`,
        funding == null ? '펀딩 확인 불가' : `펀딩 ${funding.toFixed(3)}%`,
      ],
      risks: [
        direction === 'LONG' ? '레버리지 롱 — 되돌림 시 손실 확대' : '숏 — 추세 반전 시 손실 무제한',
      ],
      asOf: options.asOf ?? null,
    };
  };
  return [
    ...longs.filter((item) => item.score >= minScore).slice(0, limit).map((item) => toPick(item, 'LONG')),
    ...shorts.filter((item) => item.score >= minScore).slice(0, limit).map((item) => toPick(item, 'SHORT')),
  ];
}

/**
 * KRX/NASDAQ/NYSE 를 모두 합쳐 후보를 만든다(한 시장만 보면 후보가 비는 경우가 있다).
 * 한 시장이 실패해도 나머지로 계속 간다 — 일부 성공을 전부 실패로 만들지 않는다.
 */
async function loadStockRows(lane: 'KR' | 'US'): Promise<QuoteRow[]> {
  const keys = lane === 'KR' ? ['KRX'] : ['NASDAQ', 'NYSE'];
  const settled = await Promise.allSettled(keys.map((key) => MarketListingService.getMarketListings(key as never)));
  const rows: QuoteRow[] = [];
  for (const result of settled) {
    if (result.status !== 'fulfilled') continue;
    rows.push(...result.value.popular, ...result.value.recommended, ...result.value.gainers);
  }
  if (rows.length) return uniqueRows(rows);
  // 목록 공급자가 실패하면 대표 유동성 종목의 "실제 시세"로 후보를 계산한다.
  // (값은 여전히 공급자 응답이고, 후보 유니버스만 고정이다. 빈 목록을 '후보 없음'으로 단정하지 않는다.)
  const universe = lane === 'KR'
    ? ['005930', '000660', '373220', '207940', '005380', '035420', '051910', '006400', '068270', '005490']
    : ['AAPL', 'MSFT', 'NVDA', 'AMZN', 'GOOGL', 'META', 'TSLA', 'AVGO', 'AMD', 'NFLX'];
  const quotes = await MarketDataService.getQuotes(universe);
  return uniqueRows(quotes as QuoteRow[]);
}

async function loadSpotRows(): Promise<Array<Parameters<typeof buildSpotPicks>[0][number]>> {
  const master = await fetchPublicMarketJson('https://api.upbit.com/v1/market/all?isDetails=false', { provider: 'upbit' }) as Array<{ market?: string }>;
  const markets = (Array.isArray(master) ? master : [])
    .map((row) => String(row.market ?? ''))
    .filter((code) => code.startsWith('KRW-'));
  if (!markets.length) return [];
  const chunks: string[][] = [];
  for (let index = 0; index < markets.length; index += 100) chunks.push(markets.slice(index, index + 100));
  const payloads = await Promise.all(chunks.map((chunk) => fetchPublicMarketJson(
    `https://api.upbit.com/v1/ticker?markets=${encodeURIComponent(chunk.join(','))}`,
    { provider: 'upbit' },
  )));
  const rows: Array<Record<string, unknown>> = [];
  for (const payload of payloads) if (Array.isArray(payload)) rows.push(...payload as Array<Record<string, unknown>>);
  return rows.map((row) => {
    const price = Number(row.trade_price);
    return {
      symbol: String(row.market ?? ''),
      price: Number.isFinite(price) ? price : null,
      high: Number.isFinite(Number(row.high_price)) ? Number(row.high_price) : null,
      low: Number.isFinite(Number(row.low_price)) ? Number(row.low_price) : null,
      changePercent: Number.isFinite(Number(row.signed_change_rate)) ? Number(row.signed_change_rate) * 100 : null,
      tradingValue: Number.isFinite(Number(row.acc_trade_price_24h)) ? Number(row.acc_trade_price_24h) : null,
    };
  });
}

async function loadFuturesRows(): Promise<Array<Parameters<typeof buildFuturesPicks>[0][number]>> {
  const payload = await fetchPublicMarketJson(
    'https://api.bitget.com/api/v2/mix/market/tickers?productType=USDT-FUTURES',
    { provider: 'bitget' },
  ) as { code?: string; data?: Array<Record<string, unknown>> };
  if (String(payload?.code ?? '') !== '00000' || !Array.isArray(payload.data)) {
    throw new Error(`BITGET_${String(payload?.code ?? 'INVALID')}`);
  }
  return payload.data.map((row) => {
    const change = Number(row.change24h);
    const funding = Number(row.fundingRate);
    return {
      symbol: String(row.symbol ?? ''),
      price: Number.isFinite(Number(row.lastPr)) ? Number(row.lastPr) : null,
      high: Number.isFinite(Number(row.high24h)) ? Number(row.high24h) : null,
      low: Number.isFinite(Number(row.low24h)) ? Number(row.low24h) : null,
      changePercent: Number.isFinite(change) ? change * 100 : null,
      fundingRatePercent: Number.isFinite(funding) ? funding * 100 : null,
      tradingValue: Number.isFinite(Number(row.usdtVolume)) ? Number(row.usdtVolume) : null,
    };
  });
}

const LANE_NOTE = '이 목록은 매수 근거 순위입니다. 주문 지시가 아니며, 자동매매는 승격된 전략만 주문합니다.';

/** 시장별 후보. 실패는 예외를 던지지 않고 dataStatus='unavailable' 로 돌려준다(화면이 멈추지 않게). */
/** 후보가 비었을 때 '공급자 실패'가 아니라 '기준 미달'임을 숫자로 말한다. */
function belowThresholdNote(threshold: string, bestScore: number | null): string {
  if (bestScore == null) return `기준(${threshold})을 넘는 후보가 없습니다. 조건을 만족하는 종목이 없습니다.`;
  return `기준(${threshold}) 미달 — 오늘 최고 근거 ${bestScore.toFixed(1)}점. 억지 추천을 하지 않습니다.`;
}

export async function getLanePicks(lane: PickLane, limit = 3): Promise<LanePicks> {
  const asOf = new Date().toISOString();
  try {
    if (lane === 'KR' || lane === 'US') {
      const rows = await loadStockRows(lane);
      const picks = buildStockPicks(lane, rows, { limit, asOf });
      if (picks.length) return { lane, picks, dataStatus: 'ok', asOf, note: LANE_NOTE };
      const best = buildStockPicks(lane, rows, { limit: 1, minScore: 0, asOf });
      return { lane, picks, dataStatus: 'ok', asOf, note: belowThresholdNote('근거 55', best[0]?.score ?? null) };
    }
    if (lane === 'SPOT') {
      const rows = await loadSpotRows();
      const picks = buildSpotPicks(rows, { limit, asOf });
      if (picks.length) return { lane, picks, dataStatus: 'ok', asOf, note: LANE_NOTE };
      const best = buildSpotPicks(rows, { limit: 1, minScore: 0, asOf });
      return { lane, picks, dataStatus: 'ok', asOf, note: belowThresholdNote('근거 55', best[0]?.score ?? null) };
    }
    const rows = await loadFuturesRows();
    const picks = buildFuturesPicks(rows, { limit, asOf });
    if (picks.length) return { lane, picks, dataStatus: 'ok', asOf, note: LANE_NOTE };
    const best = buildFuturesPicks(rows, { limit: 1, minScore: 0, asOf });
    return { lane, picks, dataStatus: 'ok', asOf, note: belowThresholdNote('근거 50', best[0]?.score ?? null) };
  } catch (error) {
    return {
      lane,
      picks: [],
      dataStatus: 'unavailable',
      asOf,
      note: `공급자 응답 실패: ${error instanceof Error ? error.message : 'UNKNOWN'}`,
    };
  }
}

export async function getAllLanePicks(limit = 3): Promise<Record<PickLane, LanePicks>> {
  const lanes: PickLane[] = ['KR', 'US', 'SPOT', 'FUTURES'];
  const settled = await Promise.all(lanes.map(async (lane) => [lane, await getLanePicks(lane, limit)] as const));
  return Object.fromEntries(settled) as Record<PickLane, LanePicks>;
}
