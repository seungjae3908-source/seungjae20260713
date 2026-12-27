/**
 * Bottom Hunter CRYPTO ULTIMATE — 데이터 계층(파일 기반, 읽기 전용 소비 + 수집기 쓰기).
 *
 * - 신규 DB 테이블을 만들지 않는다. 기존 Bottom Hunter 상태 디렉터리 하위 `crypto/` 를 사용한다.
 * - 확정봉 규칙: bar.time + timeframeMs <= asof 인 봉만 사용한다(미확정/미래 봉 차단).
 * - 결측 데이터는 0 이나 가짜 값으로 대체하지 않는다. 없으면 UNKNOWN / DATA_INCOMPLETE 로 남긴다.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { resolveDataRoot, resolveStateDir } from '../adapter';
import { CRYPTO_TF_MS, type CryptoMarket, type CryptoTimeframe } from './crypto-config';

export const CRYPTO_CANDLE_SCHEMA = 'cu-candles-v1';
export const CRYPTO_UNIVERSE_SCHEMA = 'cu-universe-v1';
export const CRYPTO_FLOW_SCHEMA = 'cu-flow-v1';
export const CRYPTO_ORDERBOOK_SCHEMA = 'cu-orderbook-v1';
export const CRYPTO_DERIVATIVES_SCHEMA = 'cu-derivatives-v1';

export interface CryptoCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  quoteVolume: number;
}

export interface CryptoCandleFile {
  schemaVersion: string;
  market: CryptoMarket;
  symbol: string;
  timeframe: CryptoTimeframe;
  source: string;
  fetchedAt: string;
  rows: CryptoCandle[];
}

export interface CryptoFlowBar {
  barTime: number;
  buyVolume: number;
  sellVolume: number;
  trades: number;
  coverage: 'FULL' | 'PARTIAL';
  source: 'UPBIT_TICKS' | 'BITGET_FILLS';
  samplingFrom: number;
  samplingTo: number;
  updatedAt: string;
}

export interface CryptoOrderbookSnapshot {
  market: CryptoMarket;
  symbol: string;
  at: number;
  bestBid: number | null;
  bestAsk: number | null;
  spreadBps: number | null;
  bidDepthQuote: number;
  askDepthQuote: number;
  /** 기준 주문 크기로 즉시 체결 가능한 매수/매도 평균가와 체결 비율 */
  estBuySlippageBps: number | null;
  estSellSlippageBps: number | null;
  estBuyFillRatio: number | null;
  estSellFillRatio: number | null;
  orderSizeQuote: number;
  source: string;
}

export interface CryptoDerivativesSnapshot {
  market: 'FUTURES';
  symbol: string;
  at: number;
  openInterest: number | null;
  fundingRate: number | null;
  nextFundingTime: number | null;
  markPrice: number | null;
  /** 공개 REST 로 청산 데이터를 제공하지 않는다. null 은 "0" 이 아니라 "미확인"이다. */
  liquidation: null;
  liquidationNote: string;
}

export interface CryptoUniverseEntry {
  market: CryptoMarket;
  symbol: string;
  name: string;
  base: string;
  quote: string;
  supportStatus: string;
  warningFlag: boolean;
  cautionFlags: string[];
  listedAt: number | null;
  lastPrice: number | null;
  turnover24hQuote: number | null;
  change24hPct: number | null;
  high24h: number | null;
  low24h: number | null;
  spreadBps: number | null;
  bidDepthQuote: number | null;
  askDepthQuote: number | null;
  estBuySlippageBps: number | null;
  estSellSlippageBps: number | null;
  estBuyFillRatio: number | null;
  estSellFillRatio: number | null;
  orderSizeQuote: number;
  snapshotAt: number | null;
  tickerAt: number | null;
  minTradeAmount: number | null;
  takerFeeRate: number | null;
  makerFeeRate: number | null;
  fundingIntervalHours: number | null;
  maxLeverage: number | null;
  source: string;
  /** Bitget 계약 분류(RWA 여부). 코인 전략은 CRYPTO 계약만 대상으로 실행한다. */
  isRwa?: boolean;
  contractClass?: 'CRYPTO' | 'NON_CRYPTO_RWA' | 'NON_CRYPTO_STABLECOIN' | 'UNKNOWN';
}

export interface CryptoLiquidityVerdict {
  status: 'PASS' | 'EXCLUDED' | 'QUARANTINED';
  reasons: string[];
  metrics: Record<string, number | null>;
}

export interface CryptoUniverseSnapshot {
  schemaVersion: string;
  generatedAt: string;
  paramsVersion: string;
  markets: Record<CryptoMarket, {
    market: CryptoMarket;
    listedCount: number;
    evaluatedCount: number;
    passedCount: number;
    excludedCount: number;
    quarantinedCount: number;
    missingDataCount: number;
    reasonCounts: Record<string, number>;
    entries: (CryptoUniverseEntry & { liquidity: CryptoLiquidityVerdict })[];
    /** 평가하지 못한 계약과 그 사유(예: NO_TICKER, CONTRACT_TYPE_*) — 0 이면 전부 평가됨. */
    unevaluatedCount?: number;
    unevaluatedReasons?: Record<string, number>;
    unevaluated?: { symbol: string; reason: string }[];
    /** 계약 분류별 개수(RWA·스테이블코인·암호화폐). */
    contractClassCounts?: Record<string, number>;
    strategyEligibleCount?: number;
  }>;
}

export function resolveCryptoDataRoot(): string {
  return process.env.BOTTOM_HUNTER_CRYPTO_DATA_ROOT || path.join(resolveDataRoot(), 'bottom-hunter', 'crypto');
}
export function resolveCryptoStateDir(): string {
  return process.env.BOTTOM_HUNTER_CRYPTO_STATE_DIR || path.join(resolveStateDir(), 'crypto');
}

export function cryptoCandlePath(dataRoot: string, market: CryptoMarket, symbol: string, timeframe: CryptoTimeframe): string {
  return path.join(dataRoot, 'candles', market, `${symbol}_${timeframe}.json`);
}
export function cryptoFlowPath(dataRoot: string, market: CryptoMarket, symbol: string): string {
  return path.join(dataRoot, 'flows', market, `${symbol}.jsonl`);
}
export function cryptoDerivativesPath(dataRoot: string, market: CryptoMarket, symbol: string): string {
  return path.join(dataRoot, 'derivatives', market, `${symbol}.jsonl`);
}
export function cryptoOrderbookPath(dataRoot: string): string {
  return path.join(dataRoot, 'orderbooks', 'latest.json');
}
export function cryptoUniversePath(dataRoot: string): string {
  return path.join(dataRoot, 'universe', 'latest.json');
}
export function cryptoUniverseDailyPath(dataRoot: string, dateKey: string): string {
  return path.join(dataRoot, 'universe', 'daily', `${dateKey}.json`);
}

export async function readJsonFile<T>(file: string): Promise<T | null> {
  try {
    const raw = await fsp.readFile(file, 'utf8');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmp, `${JSON.stringify(value)}\n`, 'utf8');
  await fsp.rename(tmp, file);
}

export async function readCryptoCandles(
  dataRoot: string, market: CryptoMarket, symbol: string, timeframe: CryptoTimeframe,
): Promise<CryptoCandle[]> {
  const file = await readJsonFile<CryptoCandleFile>(cryptoCandlePath(dataRoot, market, symbol, timeframe));
  if (!file || !Array.isArray(file.rows)) return [];
  return file.rows
    .filter((row) => Number.isFinite(row?.time) && Number.isFinite(row?.close))
    .slice()
    .sort((a, b) => a.time - b.time);
}

/** 확정봉만 남긴다: 봉 시작 시각 + 시간봉 길이 <= asof. Look-ahead/미확정봉 차단. */
export function closedCandles(rows: readonly CryptoCandle[], timeframe: CryptoTimeframe, asofMs: number): CryptoCandle[] {
  const tfMs = CRYPTO_TF_MS[timeframe];
  return rows.filter((row) => row.time + tfMs <= asofMs);
}

export function barFreshnessSec(lastBarTime: number | undefined | null, timeframe: CryptoTimeframe, asofMs: number): number | null {
  if (!Number.isFinite(lastBarTime as number)) return null;
  const tfMs = CRYPTO_TF_MS[timeframe];
  return Math.max(0, Math.floor((asofMs - ((lastBarTime as number) + tfMs)) / 1000));
}

/** timeframe 별 신선도 상한(초). 확정봉이 이보다 오래되면 데이터 지연으로 본다. */
export function maxBarAgeSecFor(timeframe: CryptoTimeframe): number {
  switch (timeframe) {
    case '5m': return 20 * 60;
    case '15m': return 45 * 60;
    case '60m': return 3 * 3600;
    case '4H': return 10 * 3600;
    case '1D': return 3 * 86_400;
  }
}

export async function readCryptoFlows(dataRoot: string, market: CryptoMarket, symbol: string): Promise<CryptoFlowBar[]> {
  const file = cryptoFlowPath(dataRoot, market, symbol);
  let raw: string;
  try {
    raw = await fsp.readFile(file, 'utf8');
  } catch {
    return [];
  }
  const byBar = new Map<number, CryptoFlowBar>();
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: CryptoFlowBar;
    try {
      parsed = JSON.parse(trimmed) as CryptoFlowBar;
    } catch {
      continue;
    }
    if (!Number.isFinite(parsed?.barTime)) continue;
    const prev = byBar.get(parsed.barTime);
    if (!prev || String(parsed.updatedAt ?? '') >= String(prev.updatedAt ?? '')) byBar.set(parsed.barTime, parsed);
  }
  return [...byBar.values()].sort((a, b) => a.barTime - b.barTime);
}

/** 완전 커버리지 flow 봉만: 확정된 버킷(버킷 종료 <= asof)이고 coverage === 'FULL'. */
export function closedFullFlowBars(
  flows: readonly CryptoFlowBar[], bucketMinutes: number, asofMs: number,
): CryptoFlowBar[] {
  const bucketMs = bucketMinutes * 60_000;
  return flows.filter((bar) => bar.coverage === 'FULL' && bar.barTime + bucketMs <= asofMs)
    .sort((a, b) => a.barTime - b.barTime);
}

/** 5분 flow 봉을 15분 봉으로 집계한다. 구성 5분 봉이 모두 FULL 일 때만 FULL. */
export function aggregateFlowBars(
  flows: readonly CryptoFlowBar[], targetTf: CryptoTimeframe,
): CryptoFlowBar[] {
  const targetMs = CRYPTO_TF_MS[targetTf];
  const groups = new Map<number, CryptoFlowBar[]>();
  for (const bar of flows) {
    const bucket = Math.floor(bar.barTime / targetMs) * targetMs;
    const list = groups.get(bucket) ?? [];
    list.push(bar);
    groups.set(bucket, list);
  }
  const expected = Math.round(targetMs / (5 * 60_000));
  const out: CryptoFlowBar[] = [];
  for (const [bucket, list] of [...groups.entries()].sort((a, b) => a[0] - b[0])) {
    list.sort((a, b) => a.barTime - b.barTime);
    const full = list.length === expected && list.every((b) => b.coverage === 'FULL');
    out.push({
      barTime: bucket,
      buyVolume: list.reduce((sum, b) => sum + b.buyVolume, 0),
      sellVolume: list.reduce((sum, b) => sum + b.sellVolume, 0),
      trades: list.reduce((sum, b) => sum + b.trades, 0),
      coverage: full ? 'FULL' : 'PARTIAL',
      source: list[0]?.source ?? 'UPBIT_TICKS',
      samplingFrom: Math.min(...list.map((b) => b.samplingFrom)),
      samplingTo: Math.max(...list.map((b) => b.samplingTo)),
      updatedAt: list[list.length - 1]?.updatedAt ?? '',
    });
  }
  return out;
}

export async function appendJsonlLine(file: string, value: unknown): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.appendFile(file, `${JSON.stringify(value)}\n`, 'utf8');
}

export async function readJsonlRecords<T>(file: string): Promise<{ records: T[]; corruptLines: number }> {
  let raw: string;
  try {
    raw = await fsp.readFile(file, 'utf8');
  } catch {
    return { records: [], corruptLines: 0 };
  }
  const records: T[] = [];
  let corruptLines = 0;
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      records.push(JSON.parse(trimmed) as T);
    } catch {
      corruptLines += 1;
    }
  }
  return { records, corruptLines };
}

export interface CryptoOrderbookFile {
  schemaVersion: string;
  generatedAt: string;
  entries: Record<string, Record<string, CryptoOrderbookSnapshot>>;
}

export async function readCryptoOrderbooks(dataRoot: string): Promise<CryptoOrderbookFile | null> {
  return readJsonFile<CryptoOrderbookFile>(cryptoOrderbookPath(dataRoot));
}

export async function readCryptoDerivatives(
  dataRoot: string, market: CryptoMarket, symbol: string,
): Promise<CryptoDerivativesSnapshot | null> {
  const { records } = await readJsonlRecords<CryptoDerivativesSnapshot>(cryptoDerivativesPath(dataRoot, market, symbol));
  if (!records.length) return null;
  const sorted = records.slice().sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  return sorted[sorted.length - 1] ?? null;
}

export async function readCryptoUniverse(dataRoot: string): Promise<CryptoUniverseSnapshot | null> {
  return readJsonFile<CryptoUniverseSnapshot>(cryptoUniversePath(dataRoot));
}
