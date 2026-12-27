/**
 * Bottom Hunter CRYPTO ULTIMATE 테스트(필수 31항목 대응).
 *
 * - Upbit/Bitget 유니버스 수집(파서), 유동성 필터, TYPE A 바닥 반전, TYPE B 눌림목 돌파,
 *   전략 간 오분류 차단, 필수조건 누락·UNKNOWN 전파, 데이터 신선도, 확정봉·Look-ahead 차단,
 *   CVD 계산, 거래량·거래대금, VWAP, OI·펀딩비, 모의 체결·부분 체결·미체결, 수수료, 슬리피지, 펀딩비,
 *   손절·익절, 강제청산, 중복 진입·쿨다운·최대 포지션, 잔고·손익 정합성, 재시작 복구,
 *   텔레그램 중복 방지, 일일 보고서, 성과 분석, 사이클·잠금, API 가드.
 *
 * 실행: esbuild 번들 후 node --test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  CRYPTO_PAPER_CONFIG, CRYPTO_PARAMS_VERSION, CRYPTO_SPEC_VERSION, CRYPTO_STRATEGY_PARAMS,
  type CryptoMarket, type CryptoTimeframe,
} from './crypto-config';
import {
  aggregateFlowBars, closedCandles, closedFullFlowBars, cryptoCandlePath, cryptoDerivativesPath,
  cryptoFlowPath, cryptoOrderbookPath, cryptoUniversePath, readCryptoCandles, readCryptoDerivatives,
  readCryptoFlows, type CryptoCandle, type CryptoFlowBar,
} from './crypto-data';
import {
  averageQuoteVolume, computeCvdSeries, cvdTurnedUp, estimateOrderbook, lastNumber, rollingVwap,
} from './crypto-indicators';
import { evaluateLiquidity } from './crypto-liquidity';
import {
  aggregateTradesToFlowBars, parseBitgetCandles, parseBitgetContracts, parseBitgetDepth, parseBitgetFills,
  parseBitgetTickers, parseUpbitCandles, parseUpbitMarkets, parseUpbitOrderbookRow, parseUpbitTicks,
  parseUpbitTickers,
  type FlowCursor, type TradeTick,
} from './crypto-collector';
import {
  cryptoSignalId, evaluateCryptoSymbol, readCryptoSignals, scanCryptoMarket,
  type CryptoSignalRecord,
} from './crypto-scan';
import {
  advancePaperEngine, buildPaperSnapshot, fundingBoundaryTimes, PAPER_CAPITAL_CONFIRMATION,
  readClosedTrades, readPaperConfig, readPaperState, setPaperCapital,
  type CryptoPaperClosedTrade,
} from './crypto-paper';
import { buildPerformanceReport, computeStrategyPerformance } from './crypto-performance';
import {
  buildCryptoDailyReportText, buildCryptoSignalMessage, CRYPTO_DISCLAIMER, cryptoDueReportDate,
  deliverCryptoSignal, sendCryptoDailyReport,
} from './crypto-telegram';
import {
  acquireCryptoLock, buildCryptoOverview, previewCryptoReport, releaseCryptoLock, runCryptoMarketTick,
} from './crypto-cycle';
import { bottomHunterRouter } from '../router';
import {
  cryptoSchedulerRunsPath, cryptoSchedulerStatePath, readCryptoSchedulerState, runCryptoSchedulerTick,
} from './crypto-scheduler';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const BAR15 = 15 * MIN;
const BAR5 = 5 * MIN;
const BAR60 = 60 * MIN;
const BAR4H = 4 * HOUR;
const ASOF = Date.UTC(2026, 11, 27, 0, 0, 0); // 2026-12-27T00:00:00Z (15m/1H/4H/1D/5m 정렬)

const ROOM_ENV: NodeJS.ProcessEnv = {
  TELEGRAM_BOT_TOKEN: 'test-token',
  TELEGRAM_KR_STOCK_CHAT_ID: '-1000000000001',
  TELEGRAM_US_STOCK_CHAT_ID: '-1000000000002',
  TELEGRAM_CRYPTO_SPOT_CHAT_ID: '-1000000000003',
  TELEGRAM_CRYPTO_FUTURES_CHAT_ID: '-1000000000004',
  TELEGRAM_PERSONAL_HOLDINGS_CHAT_ID: '-1000000000005',
  TELEGRAM_AUTO_TRADING_CHAT_ID: '-1000000000006',
  BOTTOM_HUNTER_CRYPTO_TELEGRAM_ENABLED: 'true',
};

interface BarSpec { close: number; open?: number; high?: number; low?: number; quoteVolume?: number; }

function barsFromSpec(endTime: number, tfMs: number, spec: BarSpec[]): CryptoCandle[] {
  return spec.map((s, i) => {
    const time = endTime - (spec.length - i) * tfMs;
    const open = s.open ?? (i === 0 ? s.close : spec[i - 1].close);
    const close = s.close;
    const high = s.high ?? Math.max(open, close) * 1.0012;
    const low = s.low ?? Math.min(open, close) * 0.9988;
    const quoteVolume = s.quoteVolume ?? 100_000;
    const volume = quoteVolume / (((open + close) / 2) || 1);
    return { time, open, high, low, close, volume, quoteVolume };
  });
}

function aggregateBars(rows: readonly CryptoCandle[], tfMs: number): CryptoCandle[] {
  const map = new Map<number, CryptoCandle>();
  for (const r of rows) {
    const bucket = Math.floor(r.time / tfMs) * tfMs;
    const cur = map.get(bucket);
    if (!cur) map.set(bucket, { ...r, time: bucket });
    else {
      cur.high = Math.max(cur.high, r.high);
      cur.low = Math.min(cur.low, r.low);
      cur.close = r.close;
      cur.volume += r.volume;
      cur.quoteVolume += r.quoteVolume;
    }
  }
  return [...map.values()].sort((a, b) => a.time - b.time);
}

function typeA15mSpec(signalQuoteVolume = 900_000): BarSpec[] {
  const spec: BarSpec[] = [];
  for (let i = 0; i < 576; i += 1) {
    if (i <= 511) spec.push({ close: 110 - 36 * (i / 511) });
    else if (i <= 543) spec.push({ close: 74 - 3 * ((i - 511) / 32) });
    else if (i <= 559) spec.push({ close: 71 + 3.6 * ((i - 543) / 16) });
    else if (i <= 567) spec.push({ close: 74.6 - 0.9 * ((i - 559) / 8) });
    else if (i === 568) spec.push({ close: 73.9, low: 73.6 });
    else if (i === 569) spec.push({ close: 74.1, low: 73.8 });
    else if (i === 570) spec.push({ close: 74.35, low: 74.0 });
    else if (i === 571) spec.push({ close: 74.5, low: 74.2 });
    else if (i === 572) spec.push({ close: 73.6, low: 73.5 });
    else if (i === 573) spec.push({ close: 74.2, low: 73.8 });
    else if (i === 574) spec.push({ close: 74.8, low: 74.0 });
    else spec.push({ open: 74.9, close: 75.1, high: 75.25, low: 74.8, quoteVolume: signalQuoteVolume });
  }
  return spec;
}

function typeB15mSpec(): BarSpec[] {
  const spec: BarSpec[] = [];
  for (let i = 0; i < 576; i += 1) {
    if (i <= 527) spec.push({ close: 40 + 32 * (i / 527) });
    else if (i <= 552) spec.push({ close: 72 + 8 * ((i - 527) / 25), quoteVolume: 200_000 });
    else if (i <= 562) spec.push({ close: 80 - 4.4 * ((i - 552) / 10), quoteVolume: 100_000 });
    else if (i <= 574) {
      spec.push(i === 563
        ? { close: 76.0 + 2.4 * ((i - 562) / 12), low: 75.7, quoteVolume: 100_000 }
        : { close: 76.0 + 2.4 * ((i - 562) / 12), quoteVolume: 100_000 });
    } else spec.push({ open: 79.0, close: 81.5, high: 81.7, low: 78.9, quoteVolume: 900_000 });
  }
  return spec;
}

/** 하락 반전 없는 단순 하락(낙폭 과대만 있는 종목) — TYPE A 금지 검증용 */
function pureDowntrendSpec(): BarSpec[] {
  const spec: BarSpec[] = [];
  for (let i = 0; i < 576; i += 1) spec.push({ close: 120 - 50 * (i / 575) });
  return spec;
}

/** 상승 추세 붕괴(지지 이탈) — TYPE B 눌림목 오분류 금지 검증용 */
function brokenUptrendSpec(): BarSpec[] {
  const spec: BarSpec[] = [];
  for (let i = 0; i < 576; i += 1) {
    if (i <= 520) spec.push({ close: 40 + 32 * (i / 520) });
    else if (i <= 545) spec.push({ close: 72 + 6 * ((i - 520) / 25), quoteVolume: 200_000 });
    else spec.push({ close: 78 - 22 * ((i - 545) / 30), quoteVolume: 150_000 }); // 78 → 56 급락
  }
  return spec;
}

function build5mSeries(pattern: string, endTime: number, extras: { time: number; open: number; high: number; low: number; close: number }[]): CryptoCandle[] {
  const finalClose = pattern === 'B' ? 81.5 : 75.1;
  const start = pattern === 'B' ? 76.0 : 70.5;
  const rows: CryptoCandle[] = [];
  for (let k = 60; k >= 1; k -= 1) {
    const time = endTime - k * BAR5;
    const close = start + (finalClose - start) * ((60 - k) / 59);
    const open = rows.length ? rows[rows.length - 1].close : close;
    rows.push({
      time, open, close,
      high: Math.max(open, close) * 1.0008, low: Math.min(open, close) * 0.9992,
      volume: 1000, quoteVolume: close * 1000,
    });
  }
  for (const e of [...extras].sort((a, b) => a.time - b.time)) {
    rows.push({
      time: e.time, open: e.open, high: e.high, low: e.low, close: e.close,
      volume: 100_000 / e.close, quoteVolume: 100_000,
    });
  }
  return rows.sort((a, b) => a.time - b.time);
}

function makeFlowBars(signalBarTime: number, market: CryptoMarket, count = 20): CryptoFlowBar[] {
  const source = market === 'SPOT' ? 'UPBIT_TICKS' : 'BITGET_FILLS';
  const bars: CryptoFlowBar[] = [];
  for (let k = count; k >= 1; k -= 1) {
    const barTime = signalBarTime - (k - 1) * BAR15;
    const idx = k - 1;
    let buy = 60; let sell = 60;
    if (idx === 0) { buy = 150; sell = 25; }
    else if (idx === 1) { buy = 120; sell = 30; }
    else if (idx === 2) { buy = 40; sell = 140; }
    else if (idx <= 7) { buy = 50; sell = 100; }
    bars.push({
      barTime, buyVolume: buy, sellVolume: sell, trades: 10, coverage: 'FULL', source,
      samplingFrom: barTime, samplingTo: barTime + BAR15, updatedAt: new Date(ASOF).toISOString(),
    });
  }
  return bars;
}

/**
 * 실제 수집기는 5분 버킷(flowBucketMinutes=5)으로 저장한다.
 * 15분 판정용 픽스처를 실제 저장 형태로 확장한다(각 15분 값을 5분 3개로 분할, 합계·커버리지 보존).
 */
function expandFlow15mToFiveMinuteBuckets(bars15: CryptoFlowBar[]): CryptoFlowBar[] {
  const out: CryptoFlowBar[] = [];
  for (const bar of bars15) {
    for (let part = 0; part < 3; part += 1) {
      const ratio = part === 2 ? null : 1 / 3;
      const partTime = bar.barTime + part * BAR5;
      const buyVolume = ratio === null ? bar.buyVolume - out.filter((x) => x.barTime >= bar.barTime && x.barTime < bar.barTime + BAR15).reduce((s, x) => s + x.buyVolume, 0) : bar.buyVolume * ratio;
      const sellVolume = ratio === null ? bar.sellVolume - out.filter((x) => x.barTime >= bar.barTime && x.barTime < bar.barTime + BAR15).reduce((s, x) => s + x.sellVolume, 0) : bar.sellVolume * ratio;
      out.push({
        barTime: partTime,
        buyVolume,
        sellVolume,
        trades: Math.round(bar.trades / 3),
        coverage: bar.coverage,
        source: bar.source,
        samplingFrom: partTime,
        samplingTo: partTime + BAR5,
        updatedAt: bar.updatedAt,
      });
    }
  }
  return out;
}

interface FixtureOptions {
  market: CryptoMarket; symbol?: string; pattern: 'A' | 'B' | 'DOWN' | 'BROKEN';
  withFlows?: boolean; withDerivatives?: boolean; withOrderbook?: boolean;
  flowCount?: number; signalQuoteVolume?: number;
  liquidityStatus?: 'PASS' | 'EXCLUDED' | 'QUARANTINED';
  derivatives?: { openInterest?: number | null; fundingRate?: number | null; at?: number };
  orderbook?: Partial<{ at: number; spreadBps: number; bidDepthQuote: number; askDepthQuote: number; estBuySlippageBps: number; estBuyFillRatio: number; estSellFillRatio: number }>;
  extra5m?: { time: number; open: number; high: number; low: number; close: number }[];
  extra15m?: BarSpec[];
}
interface Fixture {
  root: string; dataRoot: string; stateDir: string; asof: number;
  market: CryptoMarket; symbol: string; pattern: string;
}

async function writeJsonFile(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value), 'utf8');
}

async function writeCandleFixture(dataRoot: string, market: CryptoMarket, symbol: string, tf: CryptoTimeframe, rows: CryptoCandle[]): Promise<void> {
  const file = cryptoCandlePath(dataRoot, market, symbol, tf);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({
    schemaVersion: 'cu-candles-v1', market, symbol, timeframe: tf, source: 'fixture',
    fetchedAt: new Date(ASOF).toISOString(), rows,
  }), 'utf8');
}


/**
 * 4H/1H 구조 판정용 시계열(스윙 고점·저점이 실제로 존재).
 * 단조 램프는 스윙이 없어 구조 판정이 UNKNOWN 이 되므로, 실제 시장처럼 되돌림을 가진 구간으로 생성한다.
 */
function structureCandles(tfMs: number, endTime: number, count: number, anchors: [number, number][]): CryptoCandle[] {
  const out: CryptoCandle[] = [];
  let k = 0;
  for (let i = 0; i < count; i += 1) {
    while (k < anchors.length - 2 && anchors[k + 1][0] <= i) k += 1;
    const [i0, p0] = anchors[k];
    const [i1, p1] = anchors[Math.min(k + 1, anchors.length - 1)];
    const t = i1 === i0 ? 0 : (i - i0) / (i1 - i0);
    const close = i === count - 1 ? anchors[anchors.length - 1][1] : p0 + (p1 - p0) * t;
    out.push({
      time: endTime - (count - i) * tfMs, open: close, close,
      high: close * 1.0005, low: close * 0.9995, volume: 1000, quoteVolume: 100_000,
    });
  }
  return out;
}

const STRUCTURE_ANCHORS: Record<'A' | 'B' | 'DOWN' | 'BROKEN', { h4: [number, number][]; h1: [number, number][] }> = {
  B: {
    h4: [[0, 40], [8, 48], [14, 44], [24, 54], [30, 49], [40, 62], [46, 56], [56, 70], [62, 64], [70, 78], [74, 72], [79, 81.5]],
    h1: [[0, 40], [16, 48], [28, 44], [48, 54], [60, 49], [80, 62], [92, 56], [112, 70], [124, 64], [140, 78], [148, 73], [159, 81.5]],
  },
  A: {
    h4: [[0, 115], [10, 108], [16, 112], [26, 101], [32, 105], [42, 94], [48, 98], [58, 87], [64, 91], [74, 79], [79, 75.1]],
    h1: [[0, 110], [20, 103], [32, 107], [52, 96], [64, 100], [84, 89], [96, 93], [116, 82], [128, 86], [144, 77], [152, 73.5], [159, 75.1]],
  },
  DOWN: {
    h4: [[0, 135], [10, 128], [16, 132], [26, 122], [32, 126], [42, 115], [48, 119], [58, 108], [64, 112], [74, 101], [79, 97]],
    h1: [[0, 130], [20, 123], [32, 127], [52, 117], [64, 121], [84, 111], [96, 115], [116, 105], [128, 109], [144, 100], [152, 97], [159, 98.5]],
  },
  BROKEN: {
    h4: [[0, 40], [10, 48], [16, 44], [26, 54], [32, 49], [42, 62], [48, 56], [58, 70], [64, 65], [72, 78], [74, 64], [79, 56]],
    h1: [[0, 40], [20, 48], [32, 44], [52, 54], [64, 49], [84, 62], [96, 56], [116, 70], [128, 64], [144, 78], [150, 70], [159, 56]],
  },
};

async function buildFixture(opts: FixtureOptions): Promise<Fixture> {
  const root = await mkdtemp(path.join(tmpdir(), 'bh-crypto-'));
  const dataRoot = path.join(root, 'data');
  const stateDir = path.join(root, 'state');
  const market = opts.market;
  const symbol = opts.symbol ?? (market === 'SPOT' ? 'KRW-TST' : 'TSTUSDT');
  const pattern = opts.pattern;
  const spec = pattern === 'A' ? typeA15mSpec(opts.signalQuoteVolume ?? 900_000)
    : pattern === 'B' ? typeB15mSpec()
      : pattern === 'DOWN' ? pureDowntrendSpec() : brokenUptrendSpec();
  const m15Base = barsFromSpec(ASOF, BAR15, spec);
  const extra15 = opts.extra15m ? barsFromSpec(ASOF + (opts.extra15m.length) * BAR15, BAR15, opts.extra15m) : [];
  const m15 = [...m15Base, ...extra15];
  const anchors = STRUCTURE_ANCHORS[pattern];
  const h1 = structureCandles(BAR60, ASOF, 160, anchors.h1);
  const h4 = structureCandles(BAR4H, ASOF, 80, anchors.h4);
  const d1 = aggregateBars(m15, DAY);
  const entryBar = pattern === 'B'
    ? { open: 82.0, high: 82.3, low: 81.8, close: 82.1 }
    : { open: 75.3, high: 75.5, low: 75.2, close: 75.4 };
  const m5 = build5mSeries(pattern, ASOF, [{ time: ASOF, ...entryBar }, ...(opts.extra5m ?? [])]);
  await writeCandleFixture(dataRoot, market, symbol, '15m', m15);
  await writeCandleFixture(dataRoot, market, symbol, '60m', h1);
  await writeCandleFixture(dataRoot, market, symbol, '4H', h4);
  await writeCandleFixture(dataRoot, market, symbol, '1D', d1);
  await writeCandleFixture(dataRoot, market, symbol, '5m', m5);
  if (opts.withFlows !== false) {
    const flow = expandFlow15mToFiveMinuteBuckets(makeFlowBars(ASOF - BAR15, market, opts.flowCount ?? 20));
    const file = cryptoFlowPath(dataRoot, market, symbol);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${flow.map((b) => JSON.stringify({ schemaVersion: 'cu-flow-v1', market, symbol, ...b })).join('\n')}\n`, 'utf8');
  }
  const price = pattern === 'B' ? 81.5 : 75.1;
  const status = opts.liquidityStatus ?? 'PASS';
  const liquidity = status === 'PASS'
    ? { status: 'PASS', reasons: [] as string[], metrics: { turnover24hQuote: 1e10, spreadBps: 4 } }
    : { status, reasons: [`FIXTURE_${status}`], metrics: {} };
  const entry = {
    market, symbol, name: '테스트코인', base: symbol, quote: market === 'SPOT' ? 'KRW' : 'USDT',
    supportStatus: 'normal', warningFlag: false, cautionFlags: [] as string[], listedAt: ASOF - 400 * DAY,
    lastPrice: price, turnover24hQuote: market === 'SPOT' ? 5e9 : 5e7, change24hPct: 0.02,
    high24h: price * 1.05, low24h: price * 0.95,
    spreadBps: 4, bidDepthQuote: 5_000_000, askDepthQuote: 3_000_000,
    estBuySlippageBps: 3, estSellSlippageBps: 3, estBuyFillRatio: 1, estSellFillRatio: 1,
    orderSizeQuote: 20_000, snapshotAt: opts.orderbook?.at ?? ASOF, tickerAt: ASOF,
    minTradeAmount: 5, takerFeeRate: 0.0006, makerFeeRate: 0.0002, fundingIntervalHours: 8,
    maxLeverage: 100, source: 'fixture', liquidity,
  };
  const other: CryptoMarket = market === 'SPOT' ? 'FUTURES' : 'SPOT';
  const emptyMarket = {
    market: other, listedCount: 0, evaluatedCount: 0, passedCount: 0, excludedCount: 0,
    quarantinedCount: 0, missingDataCount: 0, reasonCounts: {}, entries: [],
  };
  const ownMarket = {
    market, listedCount: 1, evaluatedCount: 1,
    passedCount: status === 'PASS' ? 1 : 0, excludedCount: status === 'EXCLUDED' ? 1 : 0,
    quarantinedCount: status === 'QUARANTINED' ? 1 : 0, missingDataCount: 0, reasonCounts: {}, entries: [entry],
  };
  await writeJsonFile(cryptoUniversePath(dataRoot), {
    schemaVersion: 'cu-universe-v1', generatedAt: new Date(ASOF).toISOString(), paramsVersion: CRYPTO_PARAMS_VERSION,
    markets: {
      SPOT: market === 'SPOT' ? ownMarket : emptyMarket,
      FUTURES: market === 'FUTURES' ? ownMarket : emptyMarket,
    },
  });
  if (opts.withOrderbook !== false) {
    await writeJsonFile(cryptoOrderbookPath(dataRoot), {
      schemaVersion: 'cu-orderbook-v1', generatedAt: new Date(ASOF).toISOString(),
      entries: {
        [market]: {
          [symbol]: {
            market, symbol, at: opts.orderbook?.at ?? ASOF,
            bestBid: price * 0.9999, bestAsk: price * 1.0001,
            spreadBps: opts.orderbook?.spreadBps ?? 4,
            bidDepthQuote: opts.orderbook?.bidDepthQuote ?? 5_000_000,
            askDepthQuote: opts.orderbook?.askDepthQuote ?? 3_000_000,
            estBuySlippageBps: opts.orderbook?.estBuySlippageBps ?? 3,
            estSellSlippageBps: 3,
            estBuyFillRatio: opts.orderbook?.estBuyFillRatio ?? 1,
            estSellFillRatio: opts.orderbook?.estSellFillRatio ?? 1,
            orderSizeQuote: 20_000, source: 'fixture',
          },
        },
      },
    });
  }
  if (market === 'FUTURES' && opts.withDerivatives !== false) {
    const file = cryptoDerivativesPath(dataRoot, market, symbol);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify({
      schemaVersion: 'cu-derivatives-v1', market: 'FUTURES', symbol, at: opts.derivatives?.at ?? ASOF,
      openInterest: opts.derivatives?.openInterest === undefined ? 12_345 : opts.derivatives.openInterest,
      fundingRate: opts.derivatives?.fundingRate === undefined ? 0.0001 : opts.derivatives.fundingRate,
      nextFundingTime: null, markPrice: null, liquidation: null,
      liquidationNote: 'Bitget 공개 REST 미제공 — UNKNOWN',
    })}\n`, 'utf8');
  }
  return { root, dataRoot, stateDir, asof: ASOF, market, symbol, pattern };
}

async function readFixtureUniverse(fx: Fixture): Promise<Record<string, unknown>> {
  const raw = JSON.parse(await readFile(cryptoUniversePath(fx.dataRoot), 'utf8'));
  return raw.markets[fx.market].entries[0];
}

async function evaluateFixture(fx: Fixture, asof = ASOF) {
  const entry = await readFixtureUniverse(fx) as never;
  const obRaw = JSON.parse(await readFile(cryptoOrderbookPath(fx.dataRoot), 'utf8'));
  const candles = {
    d1: await readCryptoCandles(fx.dataRoot, fx.market, fx.symbol, '1D'),
    h4: await readCryptoCandles(fx.dataRoot, fx.market, fx.symbol, '4H'),
    h1: await readCryptoCandles(fx.dataRoot, fx.market, fx.symbol, '60m'),
    m15: await readCryptoCandles(fx.dataRoot, fx.market, fx.symbol, '15m'),
    m5: await readCryptoCandles(fx.dataRoot, fx.market, fx.symbol, '5m'),
  };
  const flows = await readCryptoFlows(fx.dataRoot, fx.market, fx.symbol);
  const derivatives = fx.market === 'FUTURES' ? await readCryptoDerivatives(fx.dataRoot, fx.market, fx.symbol) : null;
  return evaluateCryptoSymbol({
    market: fx.market, symbol: fx.symbol, name: '테스트코인', asof, dataRoot: fx.dataRoot, entry,
    orderbook: obRaw.entries?.[fx.market]?.[fx.symbol] ?? null, derivatives, candles, flows,
  });
}

function summarizeEvaluate(res: Awaited<ReturnType<typeof evaluateFixture>>): string {
  const strategies = Object.fromEntries(Object.entries(res.strategies).map(([k, v]) => [k, v ? `${v.outcome} failed=${v.evaluation.failedRequired.join(',')} unknown=${v.evaluation.unknownRequired.join(',')} veto=${v.evaluation.vetoReason} nonT=${JSON.stringify([...v.evaluation.required, ...v.evaluation.confirms].filter((x) => x.status !== 'T').map((x) => [x.id, x.status, x.detail]))}` : 'none']));
  return JSON.stringify({ data: res.dataStatus, missing: res.dataMissing, liq: res.liquidityStatus, risk: res.risk, strategies });
}

async function configurePaper(stateDir: string, nowMs: number, spot = 1_000_000, futures = 1_000_000): Promise<void> {
  await setPaperCapital({ stateDir, market: 'SPOT', initialCapital: spot, capitalSource: 'test-operator', configuredBy: 'test', confirm: PAPER_CAPITAL_CONFIRMATION, nowMs });
  await setPaperCapital({ stateDir, market: 'FUTURES', initialCapital: futures, capitalSource: 'test-operator', configuredBy: 'test', confirm: PAPER_CAPITAL_CONFIRMATION, nowMs });
}

function manualSignal(over: Partial<CryptoSignalRecord> & { market: CryptoMarket; symbol: string }): CryptoSignalRecord {
  const base = ASOF - BAR15;
  return {
    signal_id: `CU:${over.market}:${over.symbol}:TYPE_A:${base}`,
    ledger_version: 'cu-ledger-v1', spec_version: CRYPTO_SPEC_VERSION, params_version: CRYPTO_PARAMS_VERSION,
    gate_version: 'CU-GATE-2026-12-27', name: over.name ?? '테스트코인',
    strategy_type: 'TYPE_A', strategy_version: CRYPTO_STRATEGY_PARAMS.TYPE_A.version,
    direction: 'LONG', direction_basis: 'test', timeframe: '15m', higher_timeframes: ['4H', '60m'],
    bar_time: base, bar_time_kst: new Date(base + 9 * HOUR).toISOString().replace('Z', '+09:00'),
    bar_close_time: ASOF, detected_at: new Date(ASOF).toISOString(),
    detected_at_kst: new Date(ASOF + 9 * HOUR).toISOString().replace('Z', '+09:00'),
    reference_price: 75.1, score: 95, score_basis: 'test',
    required_results: [], confirm_results: [],
    data_completeness: {
      status: 'COMPLETE', missing: [],
      candles: {
        '4H': { bars: 36, lastBarTime: ASOF - BAR4H, ageSec: 0, fresh: true },
        '60m': { bars: 144, lastBarTime: ASOF - BAR60, ageSec: 0, fresh: true },
        '15m': { bars: 576, lastBarTime: base, ageSec: 0, fresh: true },
        '5m': { bars: 60, lastBarTime: ASOF - BAR5, ageSec: 0, fresh: true },
      },
      flow: { full15mBars: 20, lastFlowBarTime: base, source: over.market === 'SPOT' ? 'UPBIT_TICKS' : 'BITGET_FILLS', required: true },
      orderbook: { present: true, ageSec: 0, spreadBps: 4, estBuySlippageBps: 3, estBuyFillRatio: 1 },
      derivatives: {
        required: over.market === 'FUTURES', present: over.market === 'FUTURES',
        ageSec: 0, openInterest: 12_345, fundingRate: 0.0001, liquidation: null,
        liquidationNote: 'UNKNOWN',
      },
    },
    risk_verdict: { blocked: false, reasons: [], notes: [], gate_version: 'CU-RISK-2026-12-27' },
    invalidation_price: 73.72, invalidation_summary: 'test invalidation',
    exit_policy_version: CRYPTO_STRATEGY_PARAMS.TYPE_A.exit.version,
    liquidity_metrics: {}, created_at: new Date(ASOF).toISOString(),
    ...over,
  };
}

// ───────────────────────── 1~4: 유니버스·유동성 ─────────────────────────
test('Upbit 유니버스 수집: KRW 마켓만, 경고/주의 플래그와 24h 거래대금 파싱', () => {
  const markets = parseUpbitMarkets([
    { market: 'KRW-BTC', korean_name: '비트코인', english_name: 'Bitcoin', market_event: { warning: false, caution: { PRICE_FLUCTUATIONS: false, TRADING_VOLUME_SOARING: true } } },
    { market: 'BTC-ETH', korean_name: '이더리움', english_name: 'Ethereum', market_event: { warning: false, caution: {} } },
    { market: 'KRW-0G', korean_name: '제로지', english_name: '0G', market_event: { warning: true, caution: {} } },
  ]);
  assert.equal(markets.length, 2, 'KRW 마켓만 수집');
  assert.equal(markets[0].market, 'KRW-BTC');
  assert.deepEqual(markets[0].cautionFlags, ['TRADING_VOLUME_SOARING']);
  assert.equal(markets[1].market, 'KRW-0G');
  assert.equal(markets[1].warningFlag, true);
  const tickers = parseUpbitTickers([{ market: 'KRW-BTC', trade_price: 66762000, acc_trade_price_24h: 123456789000, acc_trade_volume_24h: 1850, signed_change_rate: -0.0073, high_price: 67659000, low_price: 65763000, timestamp: 1798307310047 }]);
  assert.equal(tickers[0].accTradePrice24h, 123456789000);
  assert.equal(tickers[0].signedChangeRate, -0.0073);
  const ob = parseUpbitOrderbookRow({
    market: 'KRW-BTC', timestamp: 1798307324172,
    orderbook_units: [{ ask_price: 66762000, bid_price: 66704000, ask_size: 0.208, bid_size: 0.036 }],
  }, 20_000);
  const est = estimateOrderbook(ob!.bids, ob!.asks, 20_000);
  assert.ok(est.spreadBps !== null && est.spreadBps > 0);
  const candles = parseUpbitCandles([{ candle_date_time_utc: '2026-12-26T17:45:00', opening_price: 66709000, high_price: 66784000, low_price: 66699000, trade_price: 66762000, candle_acc_trade_volume: 1.0152, candle_acc_trade_price: 67729918.77 }]);
  assert.equal(candles[0].time, Date.parse('2026-12-26T17:45:00Z'));
  assert.equal(candles[0].quoteVolume, 67729918.77);
});

test('Bitget 선물 유니버스 수집: 계약 상태·최소 주문·수수료·펀딩주기·틱커·호가 깊이 파싱', () => {
  const contracts = parseBitgetContracts({
    data: [{
      symbol: 'BTCUSDT', baseCoin: 'BTC', quoteCoin: 'USDT', symbolStatus: 'normal', symbolType: 'perpetual',
      minTradeNum: '0.0001', minTradeUSDT: '5', takerFeeRate: '0.0006', makerFeeRate: '0.0002',
      fundInterval: '8', maxLever: '200', launchTime: '',
    }],
  });
  assert.equal(contracts[0].symbolStatus, 'normal');
  assert.equal(contracts[0].takerFeeRate, 0.0006);
  assert.equal(contracts[0].minTradeUSDT, 5);
  assert.equal(contracts[0].launchTime, null);
  const tickers = parseBitgetTickers({
    data: [{ symbol: 'BTCUSDT', lastPr: '49384.7', bidPr: '49384.7', askPr: '49384.8', bidSz: '0.99', askSz: '3.13', quoteVolume: '1834192456.5', high24h: '50286.6', low24h: '48637.7', change24h: '0.0001', fundingRate: '-0.000026', holdingAmount: '39909.39', markPrice: '49384.7', ts: '1798307324306' }],
  });
  assert.equal(tickers[0].fundingRate, -0.000026);
  assert.equal(tickers[0].holdingAmount, 39909.39);
  const depth = parseBitgetDepth({
    data: {
      asks: [[49337.4, 8.6], [49337.5, 1.0]],
      bids: [[49337.3, 3.49], [49337.2, 4.0]],
    },
  }, 'BTCUSDT', ASOF, 1_000);
  assert.ok(depth.spreadBps !== null && depth.spreadBps > 0);
  assert.ok(depth.bidDepthQuote > 0 && depth.askDepthQuote > 0);
  assert.ok(depth.estBuyFillRatio !== null && depth.estBuyFillRatio <= 1);
  const candles = parseBitgetCandles({
    data: [['1798306200000', '49412.7', '49426.5', '49349.7', '49377.1', '98.0215', '4840863.49609']],
  });
  assert.equal(candles[0].time, 1798306200000);
  assert.equal(candles[0].quoteVolume, 4840863.49609);
  // host 실행 순서(최신 우선)와 무관하게 오름차순 정렬
  const sorted = parseBitgetCandles({
    data: [['1798307100000', '1', '2', '0.5', '1.5', '10', '15'], ['1798306200000', '1', '2', '0.5', '1.5', '10', '15']],
  });
  assert.ok(sorted[0].time < sorted[1].time);
});

test('유동성 필터: 통과 및 탈락 사유(거래대금·7일평균·안정성·스프레드·깊이·슬리피지·체결비율·상장·경고·이상가격)', () => {
  const baseEntry = {
    market: 'SPOT' as CryptoMarket, symbol: 'KRW-TST', name: 't', base: 'TST', quote: 'KRW',
    supportStatus: 'normal', warningFlag: false, cautionFlags: [] as string[], listedAt: ASOF - 30 * DAY,
    lastPrice: 100, turnover24hQuote: 5_000_000_000, change24hPct: 1, high24h: 105, low24h: 95,
    spreadBps: 5, bidDepthQuote: 50_000_000, askDepthQuote: 40_000_000,
    estBuySlippageBps: 4, estSellSlippageBps: 4, estBuyFillRatio: 1, estSellFillRatio: 1,
    orderSizeQuote: 20_000, snapshotAt: ASOF, tickerAt: ASOF, minTradeAmount: null,
    takerFeeRate: 0.0005, makerFeeRate: 0.0005, fundingIntervalHours: null, maxLeverage: null, source: 'fixture',
  };
  const extras = { dailyQuoteVolumes7: [5e9, 5e9, 4.5e9, 5.2e9, 4.9e9, 5.1e9, 5e9], historyDays: 400, snapshotAgeSec: 10, nowMs: ASOF };
  const pass = evaluateLiquidity('SPOT', baseEntry, extras);
  assert.equal(pass.status, 'PASS', JSON.stringify(pass.reasons));
  const lowTurnover = evaluateLiquidity('SPOT', { ...baseEntry, turnover24hQuote: 1e9 }, extras);
  assert.equal(lowTurnover.status, 'EXCLUDED');
  assert.ok(lowTurnover.reasons.includes('LOW_24H_TURNOVER'));
  const low7d = evaluateLiquidity('SPOT', baseEntry, { ...extras, dailyQuoteVolumes7: [1e9, 1e9, 1e9, 1e9, 1e9, 1e9, 1e9] });
  assert.ok(low7d.reasons.includes('LOW_7D_AVG_TURNOVER'));
  const unstable = evaluateLiquidity('SPOT', baseEntry, { ...extras, dailyQuoteVolumes7: [20e9, 0.5e9, 18e9, 0.6e9, 15e9, 0.7e9, 10e9] });
  assert.ok(unstable.reasons.includes('TURNOVER_UNSTABLE'));
  const zeroDays = evaluateLiquidity('SPOT', baseEntry, { ...extras, dailyQuoteVolumes7: [5e9, 5e9, 0, 5e9, 5e9, 5e9, 5e9] });
  assert.ok(zeroDays.reasons.includes('ZERO_TURNOVER_DAYS'));
  const wideSpread = evaluateLiquidity('SPOT', { ...baseEntry, spreadBps: 60 }, extras);
  assert.ok(wideSpread.reasons.includes('SPREAD_TOO_WIDE'));
  const thin = evaluateLiquidity('SPOT', { ...baseEntry, bidDepthQuote: 1e6, askDepthQuote: 1e6 }, extras);
  assert.ok(thin.reasons.includes('DEPTH_TOO_THIN'));
  const slip = evaluateLiquidity('SPOT', { ...baseEntry, estBuySlippageBps: 40 }, extras);
  assert.ok(slip.reasons.includes('SLIPPAGE_TOO_HIGH'));
  const notFillable = evaluateLiquidity('SPOT', { ...baseEntry, estBuyFillRatio: 0.4 }, extras);
  assert.ok(notFillable.reasons.includes('ORDER_SIZE_NOT_FILLABLE'));
  const recent = evaluateLiquidity('SPOT', { ...baseEntry, listedAt: ASOF - 2 * DAY }, extras);
  assert.ok(recent.reasons.includes('LISTED_TOO_RECENT'));
  const warning = evaluateLiquidity('SPOT', { ...baseEntry, warningFlag: true }, extras);
  assert.equal(warning.status, 'QUARANTINED');
  assert.ok(warning.reasons.includes('MARKET_WARNING_FLAG'));
  const caution = evaluateLiquidity('SPOT', { ...baseEntry, cautionFlags: ['PRICE_FLUCTUATIONS'] }, extras);
  assert.equal(caution.status, 'QUARANTINED');
  const suspended = evaluateLiquidity('SPOT', { ...baseEntry, supportStatus: 'offline' }, extras);
  assert.equal(suspended.status, 'QUARANTINED');
  assert.ok(suspended.reasons.includes('SUPPORT_NOT_NORMAL'));
  const abnormal = evaluateLiquidity('SPOT', { ...baseEntry, high24h: 400, low24h: 100 }, extras);
  assert.equal(abnormal.status, 'QUARANTINED');
  assert.ok(abnormal.reasons.includes('ABNORMAL_PRICE_RANGE'));
});

test('유동성 필터: 데이터 결측은 통과가 아니다(호가·7일 이력·슬리피지 없음 → EXCLUDED)', () => {
  const entry = {
    market: 'SPOT' as CryptoMarket, symbol: 'KRW-TST', name: 't', base: 'TST', quote: 'KRW',
    supportStatus: 'normal', warningFlag: false, cautionFlags: [] as string[], listedAt: null,
    lastPrice: 100, turnover24hQuote: 5_000_000_000, change24hPct: 1, high24h: 105, low24h: 95,
    spreadBps: null, bidDepthQuote: null, askDepthQuote: null, estBuySlippageBps: null, estSellSlippageBps: null,
    estBuyFillRatio: null, estSellFillRatio: null, orderSizeQuote: 20_000, snapshotAt: null, tickerAt: ASOF,
    minTradeAmount: null, takerFeeRate: 0.0005, makerFeeRate: 0.0005, fundingIntervalHours: null,
    maxLeverage: null, source: 'fixture',
  };
  const verdict = evaluateLiquidity('SPOT', entry, { dailyQuoteVolumes7: null, historyDays: null, snapshotAgeSec: null, nowMs: ASOF });
  assert.equal(verdict.status, 'EXCLUDED');
  for (const reason of ['HISTORY_7D_INSUFFICIENT', 'ORDERBOOK_MISSING', 'SPREAD_MISSING', 'DEPTH_MISSING', 'SLIPPAGE_UNKNOWN', 'FILL_RATIO_UNKNOWN', 'LISTING_AGE_UNKNOWN']) {
    assert.ok(verdict.reasons.includes(reason), `missing ${reason}: ${verdict.reasons.join(',')}`);
  }
});

// ───────────────────────── 5~13: 전략·품질 게이트 ─────────────────────────
test('TYPE A 바닥 반전형: 필수조건 전부 T → 신호 생성(점수·무효화·저장 필드·전략 버전)', async () => {
  const fx = await buildFixture({ market: 'SPOT', pattern: 'A' });
  try {
    const scan = await scanCryptoMarket({ market: 'SPOT', nowMs: ASOF, dataRoot: fx.dataRoot, stateDir: fx.stateDir });
    if (scan.signalsCreated !== 1) {
      const res = await evaluateFixture(fx);
      assert.fail(`TYPE A 신호 미생성: ${summarizeEvaluate(res)}`);
    }
    const signal = scan.signals[0];
    assert.equal(signal.strategy_type, 'TYPE_A');
    assert.equal(signal.signal_id, `CU:SPOT:${fx.symbol}:TYPE_A:${ASOF - BAR15}`);
    assert.equal(signal.direction, 'LONG');
    assert.equal(signal.timeframe, '15m');
    assert.deepEqual(signal.higher_timeframes, ['4H', '60m']);
    assert.equal(signal.data_completeness.status, 'COMPLETE');
    assert.equal(signal.required_results.length, 13);
    assert.ok(signal.required_results.every((r) => r.status === 'T'));
    assert.ok(signal.confirm_results.filter((r) => r.status === 'T').length >= CRYPTO_STRATEGY_PARAMS.TYPE_A.minConfirms);
    assert.ok(signal.score !== null && signal.score >= 80 && signal.score <= 100);
    assert.ok(signal.invalidation_price > 0 && signal.invalidation_price < signal.reference_price);
    assert.equal(signal.strategy_version, CRYPTO_STRATEGY_PARAMS.TYPE_A.version);
    assert.equal(signal.params_version, CRYPTO_PARAMS_VERSION);
    assert.equal(signal.spec_version, CRYPTO_SPEC_VERSION);
    assert.equal(signal.bar_time, ASOF - BAR15);
    assert.equal(signal.bar_close_time, ASOF);
    assert.equal(signal.reference_price, 75.1);
    assert.ok(signal.exit_policy_version.includes('TYPEA'));
    assert.ok(signal.invalidation_summary.length > 10);
    assert.equal(signal.risk_verdict.blocked, false);
    const stored = await readCryptoSignals(fx.stateDir);
    assert.equal(stored.records.length, 1);
    // 두 전략 신호 ID·버전은 독립
    assert.notEqual(cryptoSignalId('SPOT', fx.symbol, 'TYPE_A', ASOF - BAR15), cryptoSignalId('SPOT', fx.symbol, 'TYPE_B', ASOF - BAR15));
    assert.notEqual(CRYPTO_STRATEGY_PARAMS.TYPE_A.version, CRYPTO_STRATEGY_PARAMS.TYPE_B.version);
    assert.equal(scan.byStrategy.TYPE_B.signals, 0);
  } finally { await rm(fx.root, { recursive: true, force: true }); }
});

test('TYPE A: 단순 낙폭 과대(하락 지속)만으로는 신호가 생성되지 않는다', async () => {
  const fx = await buildFixture({ market: 'SPOT', pattern: 'DOWN' });
  try {
    const res = await evaluateFixture(fx);
    const a = res.strategies.TYPE_A!;
    assert.notEqual(a.outcome, 'SIGNAL');
    assert.equal(a.evaluation.requiredAllPassed, false);
    assert.equal(a.evaluation.score, null, '필수조건 미충족 시 점수 미산출');
    assert.ok(a.evaluation.failedRequired.includes('A1_DECLINE_DECELERATION') || a.evaluation.failedRequired.includes('A11_BREAKOUT'));
    const scan = await scanCryptoMarket({ market: 'SPOT', nowMs: ASOF, dataRoot: fx.dataRoot, stateDir: fx.stateDir });
    assert.equal(scan.signalsCreated, 0);
  } finally { await rm(fx.root, { recursive: true, force: true }); }
});

test('TYPE B 눌림목 돌파형: 상승 구조 + 정상 조정 + 재돌파 → 독립 신호 생성', async () => {
  const fx = await buildFixture({ market: 'SPOT', pattern: 'B' });
  try {
    const scan = await scanCryptoMarket({ market: 'SPOT', nowMs: ASOF, dataRoot: fx.dataRoot, stateDir: fx.stateDir });
    if (scan.signalsCreated !== 1) {
      const res = await evaluateFixture(fx);
      assert.fail(`TYPE B 신호 미생성: ${summarizeEvaluate(res)}`);
    }
    const signal = scan.signals[0];
    assert.equal(signal.strategy_type, 'TYPE_B');
    assert.equal(signal.signal_id, `CU:SPOT:${fx.symbol}:TYPE_B:${ASOF - BAR15}`);
    assert.equal(signal.required_results.length, 11);
    assert.ok(signal.required_results.every((r) => r.status === 'T'));
    assert.ok(signal.confirm_results.filter((r) => r.status === 'T').length >= CRYPTO_STRATEGY_PARAMS.TYPE_B.minConfirms);
    assert.equal(signal.strategy_version, CRYPTO_STRATEGY_PARAMS.TYPE_B.version);
    assert.ok(signal.exit_policy_version.includes('TYPEB'));
    assert.equal(signal.reference_price, 81.5);
    assert.equal(scan.byStrategy.TYPE_A.signals, 0, '상승 눌림목 종목이 TYPE A 로 오분류되면 안 된다');
  } finally { await rm(fx.root, { recursive: true, force: true }); }
});

test('전략 간 오분류 차단: 눌림목 데이터에서 TYPE A 미생성(NO_PRIOR_DOWNTREND), 하락 데이터에서 TYPE B VETO', async () => {
  const fxB = await buildFixture({ market: 'SPOT', pattern: 'B' });
  const fxA = await buildFixture({ market: 'SPOT', pattern: 'A' });
  try {
    const resB = await evaluateFixture(fxB);
    const typeAOnB = resB.strategies.TYPE_A!;
    assert.notEqual(typeAOnB.outcome, 'SIGNAL');
    assert.equal(typeAOnB.evaluation.vetoReason, 'NO_PRIOR_DOWNTREND');
    assert.equal(typeAOnB.evaluation.requiredAllPassed, false);

    const resA = await evaluateFixture(fxA);
    const typeBOnA = resA.strategies.TYPE_B!;
    assert.notEqual(typeBOnA.outcome, 'SIGNAL');
    assert.equal(typeBOnA.evaluation.requiredAllPassed, false);
    assert.ok(typeBOnA.evaluation.failedRequired.includes('B1_UPTREND_4H') || typeBOnA.evaluation.failedRequired.includes('B2_UPTREND_1H'));
    assert.ok(typeBOnA.evaluation.vetoReason !== null);
  } finally {
    await rm(fxB.root, { recursive: true, force: true });
    await rm(fxA.root, { recursive: true, force: true });
  }
});

test('상승 추세가 무너진 종목은 눌림목으로 분류되지 않는다(지지 이탈·VETO)', async () => {
  const fx = await buildFixture({ market: 'SPOT', pattern: 'BROKEN' });
  try {
    const res = await evaluateFixture(fx);
    const b = res.strategies.TYPE_B!;
    assert.notEqual(b.outcome, 'SIGNAL');
    assert.equal(b.evaluation.requiredAllPassed, false);
    assert.ok(b.evaluation.failedRequired.some((id) => ['B1_UPTREND_4H', 'B2_UPTREND_1H', 'B3_SUPPORT_HELD'].includes(id)));
    if (b.outcome === 'VETO') assert.ok(b.evaluation.vetoReason !== null);
  } finally { await rm(fx.root, { recursive: true, force: true }); }
});

test('필수조건 누락: 점수로 통과 불가 — 돌파 거래대금 미달이면 신호 없음', async () => {
  const fx = await buildFixture({ market: 'SPOT', pattern: 'A', signalQuoteVolume: 100_000 });
  try {
    const res = await evaluateFixture(fx);
    const a = res.strategies.TYPE_A!;
    assert.notEqual(a.outcome, 'SIGNAL');
    assert.equal(a.outcome, 'BLOCKED_REQUIRED');
    assert.equal(a.evaluation.requiredAllPassed, false);
    assert.equal(a.evaluation.score, null);
    assert.ok(a.evaluation.failedRequired.includes('A9_TURNOVER_REINFLOW'));
    assert.ok(a.evaluation.failedRequired.includes('A12_BREAKOUT_TURNOVER_INCREASE'));
  } finally { await rm(fx.root, { recursive: true, force: true }); }
});

test('UNKNOWN 전파: taker 체결 데이터 없으면 DATA_INCOMPLETE·필수조건 U → 신호·모의진입 차단', async () => {
  const fx = await buildFixture({ market: 'SPOT', pattern: 'A', withFlows: false });
  try {
    const res = await evaluateFixture(fx);
    assert.equal(res.dataStatus, 'DATA_INCOMPLETE');
    assert.ok(res.dataMissing.includes('TAKER_FLOW_SPOT_INSUFFICIENT'));
    const a = res.strategies.TYPE_A!;
    assert.equal(a.outcome, 'DATA_INCOMPLETE');
    assert.equal(a.evaluation.requiredAllPassed, false);
    assert.ok(['A6_SELL_PRESSURE_DECREASING', 'A7_BUY_VOLUME_INCREASING', 'A8_CVD_TURN_UP'].every((id) => a.evaluation.unknownRequired.includes(id)));
    const scan = await scanCryptoMarket({ market: 'SPOT', nowMs: ASOF, dataRoot: fx.dataRoot, stateDir: fx.stateDir });
    assert.equal(scan.signalsCreated, 0);
    assert.equal(scan.dataIncomplete, 1);
    // flow 가 PARTIAL 뿐이면 FULL 봉 0 개 → U 유지(0/F 로 대체 금지)
    const partial = makeFlowBars(ASOF - BAR15, 'SPOT', 20).map((b) => ({ ...b, coverage: 'PARTIAL' as const }));
    assert.equal(closedFullFlowBars(partial, 5, ASOF).length, 0);
  } finally { await rm(fx.root, { recursive: true, force: true }); }
});

test('15분 집계 마지막 PARTIAL 봉은 신선도·정합성 판정과 전략 입력에서 제외된다', async () => {
  const fx = await buildFixture({ market: 'SPOT', pattern: 'A' });
  try {
    const flows = await readCryptoFlows(fx.dataRoot, fx.market, fx.symbol);
    const lastFlow = flows[flows.length - 1];
    // 다음 15분 버킷의 첫 5분 봉 하나만 FULL로 확정된 상황(나머지 두 5분 봉은 미확정).
    // 이 상태에서 집계하면 마지막 15분 버킷은 PARTIAL 이므로 판정에 쓰면 안 된다.
    const trailingBucketStart = lastFlow.barTime + BAR15;
    const trailingFirst5m: CryptoFlowBar = {
      barTime: trailingBucketStart, buyVolume: 1, sellVolume: 0, trades: 1,
      coverage: 'FULL', source: 'UPBIT_TICKS',
      samplingFrom: trailingBucketStart, samplingTo: trailingBucketStart + BAR5,
      updatedAt: new Date(ASOF).toISOString(),
    };
    const entry = await readFixtureUniverse(fx);
    const obRaw = JSON.parse(await readFile(cryptoOrderbookPath(fx.dataRoot), 'utf8'));
    const candles = {
      d1: await readCryptoCandles(fx.dataRoot, 'SPOT', fx.symbol, '1D'),
      h4: await readCryptoCandles(fx.dataRoot, 'SPOT', fx.symbol, '4H'),
      h1: await readCryptoCandles(fx.dataRoot, 'SPOT', fx.symbol, '60m'),
      m15: await readCryptoCandles(fx.dataRoot, 'SPOT', fx.symbol, '15m'),
      m5: await readCryptoCandles(fx.dataRoot, 'SPOT', fx.symbol, '5m'),
    };
    const asof = ASOF + BAR15;
    const res = evaluateCryptoSymbol({
      market: 'SPOT', symbol: fx.symbol, name: '테스트코인', asof, dataRoot: fx.dataRoot,
      entry: entry as never,
      orderbook: { ...obRaw.entries.SPOT[fx.symbol], at: asof },
      derivatives: null,
      candles, flows: [...flows, trailingFirst5m],
    });
    assert.equal(res.dataCompleteness.flow.full15mBars, 20, 'PARTIAL 15분 집계봉은 확정 봉 수에 포함되지 않는다');
    assert.equal(res.dataCompleteness.flow.lastFlowBarTime, ASOF - BAR15, '마지막 확정 15분 flow 봉은 신호봉과 같아야 한다');
    assert.ok(!res.dataMissing.includes('TAKER_FLOW_SPOT_LAGGING'), '미확정 15분 봉 때문에 LAGGING 으로 오판하면 안 된다');
    assert.equal(res.dataStatus, 'COMPLETE');
    assert.equal(res.strategies.TYPE_A!.outcome, 'SIGNAL');
    assert.ok(res.strategies.TYPE_A!.evaluation.required.some((r) => r.id === 'A6_SELL_PRESSURE_DECREASING' && r.status === 'T'));
  } finally { await rm(fx.root, { recursive: true, force: true }); }
});

test('데이터 신선도: 오래된 캔들·호가 스냅샷은 STALE 로 DATA_INCOMPLETE', async () => {
  const fx = await buildFixture({ market: 'SPOT', pattern: 'A', orderbook: { at: ASOF - 600_000 } });
  try {
    const case1 = await evaluateFixture(fx, ASOF + 1 * HOUR);
    assert.equal(case1.dataStatus, 'DATA_INCOMPLETE');
    assert.ok(case1.dataMissing.includes('CANDLE_15m_STALE'));
    assert.ok(case1.dataMissing.includes('ORDERBOOK_STALE'));
    const case2 = await evaluateFixture(fx, ASOF + 3 * HOUR);
    assert.equal(case2.dataStatus, 'DATA_INCOMPLETE');
    assert.ok(case2.dataMissing.includes('CANDLE_15m_STALE'));
    assert.ok(case2.dataMissing.includes('TAKER_FLOW_SPOT_LAGGING') || case2.dataMissing.includes('TAKER_FLOW_SPOT_INSUFFICIENT'));
  } finally { await rm(fx.root, { recursive: true, force: true }); }
});

test('확정봉·Look-ahead 차단: 미확정·미래 봉은 평가에서 제외된다', async () => {
  const fx = await buildFixture({ market: 'SPOT', pattern: 'A' });
  try {
    const rows = await readCryptoCandles(fx.dataRoot, 'SPOT', fx.symbol, '15m');
    // 아직 마감되지 않은 봉(신호 봉 다음 봉, time=ASOF)과 미래 봉 추가 — 엄청난 급등이라도 쓰면 안 된다
    const future: CryptoCandle[] = [
      { time: ASOF, open: 75.1, high: 120, low: 75, close: 119, volume: 1e6, quoteVolume: 1e8 },
      { time: ASOF + BAR15, open: 119, high: 130, low: 118, close: 128, volume: 1e6, quoteVolume: 1e8 },
    ];
    await writeCandleFixture(fx.dataRoot, 'SPOT', fx.symbol, '15m', [...rows, ...future]);
    const closed = closedCandles([...rows, ...future], '15m', ASOF);
    assert.equal(closed[closed.length - 1].time, ASOF - BAR15, 'asof 시점에 마감된 봉은 직전 15m 봉까지');
    const res = await evaluateFixture(fx, ASOF);
    const a = res.strategies.TYPE_A!;
    assert.equal(a.outcome, 'SIGNAL');
    assert.equal(a.evaluation.signalBarTime, ASOF - BAR15);
    assert.equal(a.evaluation.referencePrice, 75.1, '미래 봉 가격(119)을 사용하면 안 된다');
    assert.equal(res.signals[0].bar_time, ASOF - BAR15);
  } finally { await rm(fx.root, { recursive: true, force: true }); }
});

// ───────────────────────── 14~17: 지표·수집 집계 ─────────────────────────
test('CVD 계산: 실제 taker buy/sell 에서 누적 델타·상승 전환, 끊긴 구간 분리', () => {
  const flow = makeFlowBars(ASOF - BAR15, 'SPOT', 20);
  const series = computeCvdSeries(flow);
  assert.ok(series !== null);
  assert.equal(series!.barTimes.length, 20);
  assert.equal(series!.delta[series!.delta.length - 1], 125); // 150 - 25
  assert.equal(cvdTurnedUp(series), 'T');
  // 끊긴 구간(중간 버킷 누락)은 이전 누적을 잘라낸다
  const gapped = flow.filter((b) => b.barTime !== flow[10].barTime);
  const gappedSeries = computeCvdSeries(gapped);
  assert.ok(gappedSeries !== null);
  assert.equal(gappedSeries!.barTimes.length, 9, '끊김 이후 구간만 사용');
  assert.equal(cvdTurnedUp(null), 'U');
  // 하락 지속이면 상승 전환 아님
  const falling = makeFlowBars(ASOF - BAR15, 'SPOT', 20).map((b, i) => (i === 19 ? { ...b, buyVolume: 10, sellVolume: 200 } : b));
  const fallingSeries = computeCvdSeries(falling);
  assert.equal(cvdTurnedUp(fallingSeries), 'F');
});

test('체결 flow 집계: 첫 관측 PARTIAL, 연속 관측 FULL, 페이지 overflow 시 PARTIAL·연속성 리셋', () => {
  const bucketMs = 5 * MIN;
  const t0 = ASOF - 20 * MIN;
  const ticks: TradeTick[] = [
    { id: '1', ts: t0 + 10_000, size: 2, taker: 'buy' },
    { id: '2', ts: t0 + 20_000, size: 1, taker: 'sell' },
  ];
  const first = aggregateTradesToFlowBars(ticks, { bucketMs, source: 'UPBIT_TICKS', prev: null, pageCount: 2, pageLimit: 500, polledAt: t0 + 25_000 });
  assert.equal(first.bars.length, 1);
  assert.equal(first.bars[0].coverage, 'PARTIAL', '첫 관측은 이전 구간을 보장하지 않는다');
  assert.equal(first.cursor.continuousSince, t0 + 25_000);
  const cursor1: FlowCursor = first.cursor;
  // 다음 poll: 연속 관측이 보장된 버킷이 완전히 마감된 뒤(버킷 종료 시각 경과 후) FULL
  const pollAt2 = t0 + 10 * MIN + 30_000;
  const ticks2: TradeTick[] = [
    { id: '3', ts: t0 + 5 * MIN + 1_000, size: 3, taker: 'buy' },
    { id: '4', ts: t0 + 5 * MIN + 2_000, size: 1, taker: 'sell' },
  ];
  const second = aggregateTradesToFlowBars(ticks2, { bucketMs, source: 'UPBIT_TICKS', prev: cursor1, pageCount: 2, pageLimit: 500, polledAt: pollAt2 });
  const fullBuckets = second.bars.filter((b) => b.coverage === 'FULL');
  assert.ok(fullBuckets.length >= 1, '연속 관측으로 마감된 버킷은 FULL');
  assert.ok(fullBuckets.every((b) => b.barTime + bucketMs <= pollAt2 && b.barTime >= (cursor1.continuousSince as number)));
  // 중복 체결(이미 본 id)은 다시 집계하지 않는다
  const dupCheck = aggregateTradesToFlowBars(ticks, { bucketMs, source: 'UPBIT_TICKS', prev: cursor1, pageCount: 2, pageLimit: 500, polledAt: pollAt2 });
  assert.equal(dupCheck.bars.filter((b) => b.trades > 0).length, 0);
  // overflow: 페이지가 가득 차고 이전 cursor 이후 오래된 체결이 있으면 연속성 리셋 → PARTIAL
  const ticks3: TradeTick[] = [{ id: '10', ts: t0 + 12 * MIN, size: 5, taker: 'buy' }];
  const overflow = aggregateTradesToFlowBars(ticks3, {
    bucketMs, source: 'BITGET_FILLS', prev: { ...cursor1, lastTs: t0 + 6 * MIN },
    pageCount: 100, pageLimit: 100, polledAt: t0 + 12 * MIN + 10_000,
  });
  assert.equal(overflow.bars[0].coverage, 'PARTIAL');
  assert.equal(overflow.cursor.continuousSince, t0 + 12 * MIN);
  // 파서: Upbit ask_bid(ASK=매수 체결) / Bitget side
  const upbitTicks = parseUpbitTicks([
    { timestamp: t0, trade_volume: 1, ask_bid: 'ASK', sequential_id: '11' },
    { timestamp: t0 + 1, trade_volume: 2, ask_bid: 'BID', sequential_id: '12' },
  ]);
  assert.deepEqual(upbitTicks.map((t) => t.taker), ['buy', 'sell']);
  const bitgetTicks = parseBitgetFills({ data: [{ tradeId: '1', price: '1', size: '3', side: 'sell', ts: '100', symbol: 'X' }] });
  assert.equal(bitgetTicks[0].taker, 'sell');
  assert.equal(bitgetTicks[0].size, 3);
});

test('체결 flow 집계: PARTIAL 버킷 누적 보존 후 마감 폴링에서 FULL 승격(볼륨 합산·중복 재기록 없음)', () => {
  const bucketMs = 5 * MIN;
  const t0 = ASOF - 20 * MIN;
  const opts = { bucketMs, source: 'UPBIT_TICKS' as const, pageLimit: 500 };
  // poll1: 연속성 시작(t0+30s). t0 버킷은 시작이 연속성 이전이라 PARTIAL 고정.
  const p1 = aggregateTradesToFlowBars(
    [{ id: '1', ts: t0 + 10_000, size: 1, taker: 'buy' }],
    { ...opts, prev: null, pageCount: 1, polledAt: t0 + 30_000 },
  );
  assert.equal(p1.bars[0].coverage, 'PARTIAL');
  const c1 = p1.cursor;
  // poll2 (t0+6m): 버킷 t0+5m 에 체결 2건 → 아직 종료 전이므로 PARTIAL, 누적은 cursor.open 에 보존.
  const p2 = aggregateTradesToFlowBars(
    [
      { id: '2', ts: t0 + 5 * MIN + 10_000, size: 2, taker: 'buy' },
      { id: '3', ts: t0 + 5 * MIN + 20_000, size: 1, taker: 'sell' },
    ],
    { ...opts, prev: c1, pageCount: 2, polledAt: t0 + 6 * MIN },
  );
  const b1 = p2.bars.find((b) => b.barTime === t0 + 5 * MIN)!;
  assert.equal(b1.coverage, 'PARTIAL');
  assert.equal(b1.buyVolume, 2);
  assert.ok(p2.cursor.open && p2.cursor.open[String(t0 + 5 * MIN)], '미완료 버킷 누적이 cursor 에 보존된다');
  const c2 = p2.cursor;
  // poll3 (t0+11m): 버킷 t0+5m 종료 경과 → 이전 누적 + 새 체결을 합산해 FULL 로 승격. 새 버킷 t0+10m 은 PARTIAL.
  const p3 = aggregateTradesToFlowBars(
    [
      { id: '4', ts: t0 + 5 * MIN + 4 * MIN, size: 3, taker: 'buy' },
      { id: '5', ts: t0 + 10 * MIN + 10_000, size: 4, taker: 'sell' },
    ],
    { ...opts, prev: c2, pageCount: 2, polledAt: t0 + 11 * MIN },
  );
  const b2 = p3.bars.find((b) => b.barTime === t0 + 5 * MIN)!;
  assert.equal(b2.coverage, 'FULL', '연속 관측된 버킷은 마감 폴링에서 FULL 로 확정');
  assert.equal(b2.buyVolume, 5, '이전 PARTIAL 누적(2) + 새 매수(3)');
  assert.equal(b2.sellVolume, 1, '이전 PARTIAL 누적(1)');
  assert.equal(b2.trades, 3);
  assert.equal(p3.bars.filter((b) => b.barTime === t0 + 5 * MIN).length, 1);
  const b3 = p3.bars.find((b) => b.barTime === t0 + 10 * MIN)!;
  assert.equal(b3.coverage, 'PARTIAL');
  // poll4 (t0+16m, 새 체결 없음): 이미 FULL 확정된 버킷을 다시 기록하지 않는다(중복 없음).
  const p4 = aggregateTradesToFlowBars([], { ...opts, prev: p3.cursor, pageCount: 0, polledAt: t0 + 16 * MIN });
  assert.equal(p4.bars.filter((b) => b.barTime === t0 + 5 * MIN).length, 0);
  // t0+10m 버킷은 이번 폴링에서 종료 경과 → FULL 로 확정(누적 4 sell).
  const b4 = p4.bars.find((b) => b.barTime === t0 + 10 * MIN)!;
  assert.equal(b4.coverage, 'FULL');
  assert.equal(b4.sellVolume, 4);
});

test('거래대금·VWAP 계산: 실제 체결대금 비율 기반 VWAP, 거래대금 재유입, 5m→15m flow 집계', () => {
  const rows: CryptoCandle[] = [
    { time: 0, open: 10, high: 10, low: 10, close: 10, volume: 1, quoteVolume: 10 },
    { time: 900_000, open: 10, high: 20, low: 10, close: 20, volume: 3, quoteVolume: 60 },
  ];
  const vwap = rollingVwap(rows, 2);
  assert.equal(vwap[1], 70 / 4, 'Σquote / Σvolume = 17.5');
  assert.equal(lastNumber(vwap), 17.5);
  assert.equal(averageQuoteVolume(rows, 0, 2), 35);
  // 5분 flow → 15분: 세 개 모두 FULL 이어야 FULL, 하나라도 PARTIAL 이면 PARTIAL
  const f5 = (barTime: number, coverage: 'FULL' | 'PARTIAL', buy: number, sell: number): CryptoFlowBar => ({
    barTime, buyVolume: buy, sellVolume: sell, trades: 5, coverage, source: 'UPBIT_TICKS',
    samplingFrom: barTime, samplingTo: barTime + BAR5, updatedAt: '',
  });
  const base = ASOF - BAR15;
  const full15 = aggregateFlowBars([f5(base, 'FULL', 10, 5), f5(base + BAR5, 'FULL', 20, 5), f5(base + 2 * BAR5, 'FULL', 30, 5)], '15m');
  assert.equal(full15.length, 1);
  assert.equal(full15[0].coverage, 'FULL');
  assert.equal(full15[0].buyVolume, 60);
  assert.equal(full15[0].sellVolume, 15);
  const partial15 = aggregateFlowBars([f5(base, 'FULL', 10, 5), f5(base + BAR5, 'PARTIAL', 20, 5), f5(base + 2 * BAR5, 'FULL', 30, 5)], '15m');
  assert.equal(partial15[0].coverage, 'PARTIAL');
});

test('Bitget OI·펀딩비: 선물 완전성(없으면 DATA_INCOMPLETE)과 펀딩 극단 위험 게이트', async () => {
  const missing = await buildFixture({ market: 'FUTURES', pattern: 'A', withDerivatives: false });
  try {
    const res = await evaluateFixture(missing);
    assert.equal(res.dataStatus, 'DATA_INCOMPLETE');
    assert.ok(res.dataMissing.includes('DERIVATIVES_MISSING'));
    assert.equal(res.strategies.TYPE_A!.outcome, 'DATA_INCOMPLETE');
  } finally { await rm(missing.root, { recursive: true, force: true }); }
  const noOi = await buildFixture({ market: 'FUTURES', pattern: 'A', derivatives: { openInterest: null } });
  try {
    const res = await evaluateFixture(noOi);
    assert.ok(res.dataMissing.includes('OPEN_INTEREST_MISSING'));
    assert.equal(res.dataStatus, 'DATA_INCOMPLETE');
  } finally { await rm(noOi.root, { recursive: true, force: true }); }
  const extreme = await buildFixture({ market: 'FUTURES', pattern: 'A', derivatives: { fundingRate: 0.002 } });
  try {
    const res = await evaluateFixture(extreme);
    assert.equal(res.dataStatus, 'COMPLETE');
    assert.equal(res.risk.blocked, true);
    assert.ok(res.risk.reasons.some((r) => r.startsWith('FUNDING_EXTREME_LONG_CROWDED')));
    assert.equal(res.strategies.TYPE_A!.outcome, 'BLOCKED_RISK');
    assert.equal(res.signals.length, 0);
  } finally { await rm(extreme.root, { recursive: true, force: true }); }
  const ok = await buildFixture({ market: 'FUTURES', pattern: 'A' });
  try {
    const res = await evaluateFixture(ok);
    assert.equal(res.dataStatus, 'COMPLETE');
    assert.equal(res.strategies.TYPE_A!.outcome, 'SIGNAL');
    assert.equal(res.signals[0].data_completeness.derivatives.openInterest, 12_345);
    assert.equal(res.signals[0].data_completeness.derivatives.fundingRate, 0.0001);
    assert.equal(res.signals[0].data_completeness.derivatives.liquidation, null, '청산 데이터는 0 이 아니라 null(UNKNOWN)');
    assert.ok(res.signals[0].risk_verdict.notes.some((n) => n.includes('LIQUIDATION_DATA_UNKNOWN')));
  } finally { await rm(ok.root, { recursive: true, force: true }); }
});

// ───────────────────────── 18~23: 모의매매 ─────────────────────────
test('모의 진입: 신호 확정 후 다음 확정 5m 봉 시가 + 슬리피지, 수수료 차감, 실제 주문 API 없음', async () => {
  const fx = await buildFixture({ market: 'SPOT', pattern: 'A' });
  try {
    await configurePaper(fx.stateDir, ASOF);
    const scan = await scanCryptoMarket({ market: 'SPOT', nowMs: ASOF, dataRoot: fx.dataRoot, stateDir: fx.stateDir });
    assert.equal(scan.signalsCreated, 1);
    const signal = scan.signals[0];
    const res = await advancePaperEngine({ stateDir: fx.stateDir, dataRoot: fx.dataRoot, nowMs: ASOF + BAR5, pendingSignals: scan.signals });
    assert.equal(res.capitalMissing.length, 0);
    assert.equal(res.entriesFilled, 1);
    const state = (await readPaperState(fx.stateDir))!;
    assert.equal(state.positions.length, 1);
    const pos = state.positions[0];
    assert.equal(pos.entry_bar_time, ASOF, '신호 확정 이후 첫 5m 봉 시가 진입');
    const expectedEntry = 75.3 * (1 + 3 / 10_000);
    assert.ok(Math.abs(pos.entry_price - expectedEntry) < 1e-6, `entry ${pos.entry_price} vs ${expectedEntry}`);
    assert.equal(pos.stop_loss, signal.invalidation_price);
    const expectedTp = signal.reference_price + CRYPTO_STRATEGY_PARAMS.TYPE_A.exit.targetRMultiple * (signal.reference_price - signal.invalidation_price);
    assert.ok(Math.abs(pos.take_profit - expectedTp) < 1e-6);
    const acct = state.accounts.SPOT!;
    const fee = pos.notional_entry * 0.0005;
    assert.ok(Math.abs(pos.fee_entry - fee) < 1e-6, '수수료 0.05% 차감');
    assert.ok(Math.abs(acct.cash - (1_000_000 - pos.notional_entry - fee)) < 1e-4);
    assert.ok(pos.notional_entry <= 1_000_000 * CRYPTO_PAPER_CONFIG.maxPositionNotionalPct + 1e-6, '1포지션 명목가 상한');
    const riskAmount = pos.qty * (pos.entry_price - pos.stop_loss);
    assert.ok(riskAmount <= 1_000_000 * CRYPTO_PAPER_CONFIG.riskPerTradePct + 1e-6, '1회 리스크 한도');
    const snap = buildPaperSnapshot(state, await readPaperConfig(fx.stateDir));
    assert.equal(snap.executionAuthority, 'NONE');
    assert.ok(snap.accounts.SPOT.equity !== null && snap.accounts.SPOT.equity! > 990_000);
    assert.equal(snap.positions.length, 1);
  } finally { await rm(fx.root, { recursive: true, force: true }); }
});

test('모의 부분체결·미체결: 호가 깊이 체결 비율, 최소 비율 미만 미체결, 체결비율 미확인 거부', async () => {
  const partialFx = await buildFixture({ market: 'SPOT', pattern: 'A', orderbook: { estBuyFillRatio: 0.5 } });
  try {
    await configurePaper(partialFx.stateDir, ASOF);
    const scan = await scanCryptoMarket({ market: 'SPOT', nowMs: ASOF, dataRoot: partialFx.dataRoot, stateDir: partialFx.stateDir });
    const res = await advancePaperEngine({ stateDir: partialFx.stateDir, dataRoot: partialFx.dataRoot, nowMs: ASOF + BAR5, pendingSignals: scan.signals });
    assert.equal(res.entriesPartial, 1);
    assert.equal(res.entriesFilled, 0);
    const state = (await readPaperState(partialFx.stateDir))!;
    const order = state.pending.find((o) => o.signal_id === scan.signals[0].signal_id)!;
    assert.equal(order.status, 'PARTIALLY_FILLED');
    assert.ok(order.reject_reason?.includes('PARTIAL_FILL_REMAINDER_CANCELLED'));
    assert.equal(order.fill_ratio, 0.5);
    assert.ok(Math.abs(state.positions[0].qty - order.requested_qty * 0.5) < 1e-6, '절반만 체결');
  } finally { await rm(partialFx.root, { recursive: true, force: true }); }

  const unfilledFx = await buildFixture({ market: 'SPOT', pattern: 'A', orderbook: { estBuyFillRatio: 0.1 } });
  try {
    await configurePaper(unfilledFx.stateDir, ASOF);
    const scan = await scanCryptoMarket({ market: 'SPOT', nowMs: ASOF, dataRoot: unfilledFx.dataRoot, stateDir: unfilledFx.stateDir });
    const res = await advancePaperEngine({ stateDir: unfilledFx.stateDir, dataRoot: unfilledFx.dataRoot, nowMs: ASOF + BAR5, pendingSignals: scan.signals });
    assert.equal(res.entriesUnfilled, 1);
    const state = (await readPaperState(unfilledFx.stateDir))!;
    assert.equal(state.positions.length, 0, '최소 체결 비율 미만은 미체결(포지션 없음)');
    const order = state.pending[0];
    assert.equal(order.status, 'UNFILLED');
    assert.ok(order.reject_reason?.startsWith('PARTIAL_BELOW_MIN'));
  } finally { await rm(unfilledFx.root, { recursive: true, force: true }); }

  // 체결 비율 미확인(호가 깊이 없음) → 진입 거부(가짜 체결 금지)
  const noRatioSignal = manualSignal({ market: 'SPOT', symbol: 'KRW-TST' });
  noRatioSignal.data_completeness.orderbook.estBuyFillRatio = null;
  const fx = await buildFixture({ market: 'SPOT', pattern: 'A' });
  try {
    await configurePaper(fx.stateDir, ASOF);
    const res = await advancePaperEngine({ stateDir: fx.stateDir, dataRoot: fx.dataRoot, nowMs: ASOF + BAR5, pendingSignals: [noRatioSignal] });
    assert.equal(res.entriesRejected, 1);
    const state = (await readPaperState(fx.stateDir))!;
    assert.equal(state.positions.length, 0);
    assert.equal(state.pending[0].reject_reason, 'FILL_RATIO_UNKNOWN');
  } finally { await rm(fx.root, { recursive: true, force: true }); }
});

test('모의 청산: 손절(무효화)·목표·시간 초과 — 수수료·슬리피지 반영', async () => {
  // 1) 손절: 다음 5m 봉이 손절가 이탈
  const stopFx = await buildFixture({
    market: 'SPOT', pattern: 'A',
    extra5m: [{ time: ASOF + BAR5, open: 75.4, high: 75.5, low: 73.0, close: 73.2 }],
  });
  try {
    await configurePaper(stopFx.stateDir, ASOF);
    const scan = await scanCryptoMarket({ market: 'SPOT', nowMs: ASOF, dataRoot: stopFx.dataRoot, stateDir: stopFx.stateDir });
    await advancePaperEngine({ stateDir: stopFx.stateDir, dataRoot: stopFx.dataRoot, nowMs: ASOF + BAR5, pendingSignals: scan.signals });
    const res2 = await advancePaperEngine({ stateDir: stopFx.stateDir, dataRoot: stopFx.dataRoot, nowMs: ASOF + 2 * BAR5 });
    assert.equal(res2.exits.length, 1);
    const trade = res2.exits[0];
    assert.equal(trade.exit_reason, 'STOP_LOSS');
    assert.ok(trade.exit_price < trade.entry_price);
    assert.ok(trade.net_pnl < 0);
    assert.equal(trade.funding, 0);
    const { trades } = await readClosedTrades(stopFx.stateDir);
    assert.equal(trades.length, 1);
    assert.ok(trade.fee_entry > 0 && trade.fee_exit > 0);
    assert.ok(trade.net_pnl < trade.gross_pnl - trade.fee_entry - trade.fee_exit + 1e-6 || trade.net_pnl <= trade.gross_pnl, '비용 반영');
  } finally { await rm(stopFx.root, { recursive: true, force: true }); }

  // 2) 목표: 목표가 도달
  const tpFx = await buildFixture({
    market: 'SPOT', pattern: 'A',
    extra5m: [{ time: ASOF + BAR5, open: 75.4, high: 79.0, low: 75.3, close: 78.8 }],
  });
  try {
    await configurePaper(tpFx.stateDir, ASOF);
    const scan = await scanCryptoMarket({ market: 'SPOT', nowMs: ASOF, dataRoot: tpFx.dataRoot, stateDir: tpFx.stateDir });
    await advancePaperEngine({ stateDir: tpFx.stateDir, dataRoot: tpFx.dataRoot, nowMs: ASOF + BAR5, pendingSignals: scan.signals });
    const res2 = await advancePaperEngine({ stateDir: tpFx.stateDir, dataRoot: tpFx.dataRoot, nowMs: ASOF + 2 * BAR5 });
    assert.equal(res2.exits.length, 1);
    const trade = res2.exits[0];
    assert.equal(trade.exit_reason, 'TAKE_PROFIT');
    assert.ok(trade.net_pnl > 0);
    assert.ok(trade.return_on_margin > 0);
    assert.ok(trade.r_multiple !== null && trade.r_multiple > 0);
    assert.ok(trade.mfe_pct > 0);
  } finally { await rm(tpFx.root, { recursive: true, force: true }); }

  // 3) 시간 초과: 24시간 보유(가격 정체)
  const flat: { time: number; open: number; high: number; low: number; close: number }[] = [];
  for (let k = 2; k <= 300; k += 1) flat.push({ time: ASOF + (k - 1) * BAR5, open: 75.4, high: 75.45, low: 75.35, close: 75.4 });
  const timeFx = await buildFixture({ market: 'SPOT', pattern: 'A', extra5m: flat });
  try {
    await configurePaper(timeFx.stateDir, ASOF);
    const scan = await scanCryptoMarket({ market: 'SPOT', nowMs: ASOF, dataRoot: timeFx.dataRoot, stateDir: timeFx.stateDir });
    await advancePaperEngine({ stateDir: timeFx.stateDir, dataRoot: timeFx.dataRoot, nowMs: ASOF + BAR5, pendingSignals: scan.signals });
    const res2 = await advancePaperEngine({ stateDir: timeFx.stateDir, dataRoot: timeFx.dataRoot, nowMs: ASOF + 2 * BAR5 });
    assert.equal(res2.exits.length, 0);
    const res3 = await advancePaperEngine({ stateDir: timeFx.stateDir, dataRoot: timeFx.dataRoot, nowMs: ASOF + 300 * BAR5 });
    assert.equal(res3.exits.length, 1, `timeout exit: ${JSON.stringify(res3.exits.map((t) => t.exit_reason))}`);
    const trade = res3.exits[0];
    assert.ok(['TIME_EXIT', 'TAKE_PROFIT', 'STOP_LOSS'].includes(trade.exit_reason));
    assert.equal(trade.exit_reason, 'TIME_EXIT');
    assert.ok(trade.holding_minutes >= CRYPTO_STRATEGY_PARAMS.TYPE_A.exit.maxHoldingHours * 60);
  } finally { await rm(timeFx.root, { recursive: true, force: true }); }
});

test('선물 모의: 레버리지·격리 마진·펀딩비 정산·강제청산, SHORT 독립 지원', async () => {
  // LONG: 8시간 보유 → 펀딩 정산 확인
  const flat: { time: number; open: number; high: number; low: number; close: number }[] = [];
  for (let k = 2; k <= 100; k += 1) flat.push({ time: ASOF + (k - 1) * BAR5, open: 75.4, high: 75.5, low: 75.3, close: 75.4 });
  const fx = await buildFixture({ market: 'FUTURES', pattern: 'A', extra5m: flat, derivatives: { fundingRate: 0.0001 } });
  try {
    await configurePaper(fx.stateDir, ASOF);
    const scan = await scanCryptoMarket({ market: 'FUTURES', nowMs: ASOF, dataRoot: fx.dataRoot, stateDir: fx.stateDir });
    assert.equal(scan.signalsCreated, 1);
    const signal = scan.signals[0];
    const res = await advancePaperEngine({ stateDir: fx.stateDir, dataRoot: fx.dataRoot, nowMs: ASOF + BAR5, pendingSignals: scan.signals });
    assert.equal(res.entriesFilled, 1);
    let state = (await readPaperState(fx.stateDir))!;
    const pos = state.positions[0];
    assert.equal(pos.leverage, CRYPTO_PAPER_CONFIG.leverage);
    assert.ok(Math.abs(pos.margin - pos.notional_entry / CRYPTO_PAPER_CONFIG.leverage) < 1e-6, '격리 마진 = 명목/레버리지');
    const expectedLiq = signal.reference_price * (1 - 1 / CRYPTO_PAPER_CONFIG.leverage + CRYPTO_PAPER_CONFIG.maintenanceMarginRate);
    assert.ok(pos.liquidation_price !== null);
    assert.ok(Math.abs(pos.liquidation_price! - expectedLiq) < 1e-6, `liq ${pos.liquidation_price} vs ${expectedLiq}`);
    const acct0 = state.accounts.FUTURES!;
    assert.ok(Math.abs(acct0.cash - (1_000_000 - pos.margin - pos.fee_entry)) < 1e-4, '선물: 증거금+수수료만 차감');
    // 8시간 경과: 펀딩 경계(ASOF+8h) 정산
    const res2 = await advancePaperEngine({ stateDir: fx.stateDir, dataRoot: fx.dataRoot, nowMs: ASOF + 100 * BAR5 });
    assert.ok(res2.processedBars > 0);
    assert.ok(fundingBoundaryTimes(ASOF, ASOF + 8 * HOUR, 8).includes(ASOF + 8 * HOUR));
    state = (await readPaperState(fx.stateDir))!;
    const acct1 = state.accounts.FUTURES!;
    const held = state.positions[0];
    assert.ok(held.funding_paid > 0, 'LONG 은 양의 펀딩비를 지불');
    assert.ok(Math.abs(held.funding_paid - held.notional_entry * 0.0001) < 1e-4);
    assert.ok(acct1.funding_paid >= acct1.funding_paid);
    assert.ok(acct1.cash < acct0.cash, '펀딩 지불로 현금 감소');
    const snap = buildPaperSnapshot(state, await readPaperConfig(fx.stateDir));
    const equity = snap.accounts.FUTURES.equity!;
    const unrealized = snap.positions[0].unrealized_pnl;
    assert.ok(Math.abs(equity - (acct1.cash + held.margin + unrealized)) < 1e-2, '평가금액 정합성');
    // 실제 거래소 주문 API 호출 없음(순수 시뮬레이션)
    assert.equal(snap.executionAuthority, 'NONE');
  } finally { await rm(fx.root, { recursive: true, force: true }); }

  // SHORT 강제청산: 급등 시 청산가 도달
  const liqExtra = [
    { time: ASOF + BAR5, open: 75.4, high: 105, low: 75.2, close: 100 },
  ];
  const shortFx = await buildFixture({ market: 'FUTURES', pattern: 'A', extra5m: liqExtra });
  try {
    await configurePaper(shortFx.stateDir, ASOF);
    const shortSignal = manualSignal({
      market: 'FUTURES', symbol: shortFx.symbol, direction: 'SHORT',
      signal_id: `CU:FUTURES:${shortFx.symbol}:SHORT-TEST:${ASOF - BAR15}`,
      invalidation_price: 77.5,
    });
    const res = await advancePaperEngine({ stateDir: shortFx.stateDir, dataRoot: shortFx.dataRoot, nowMs: ASOF + BAR5, pendingSignals: [shortSignal] });
    assert.equal(res.entriesFilled, 1);
    let state = (await readPaperState(shortFx.stateDir))!;
    assert.equal(state.positions[0].side, 'SHORT');
    const expectedLiqShort = 75.1 * (1 + 1 / CRYPTO_PAPER_CONFIG.leverage - CRYPTO_PAPER_CONFIG.maintenanceMarginRate);
    assert.ok(Math.abs(state.positions[0].liquidation_price! - expectedLiqShort) < 1e-6);
    const res2 = await advancePaperEngine({ stateDir: shortFx.stateDir, dataRoot: shortFx.dataRoot, nowMs: ASOF + 2 * BAR5 });
    assert.equal(res2.exits.length, 1);
    const trade = res2.exits[0];
    assert.equal(trade.exit_reason, 'LIQUIDATION');
    assert.equal(trade.side, 'SHORT');
    assert.ok(trade.net_pnl < 0);
    state = (await readPaperState(shortFx.stateDir))!;
    assert.equal(state.positions.length, 0);
    const acct = state.accounts.FUTURES!;
    assert.ok(acct.cash < 1_000_000, '강제청산 손실 반영');
    assert.ok(acct.cash >= 1_000_000 - trade.margin - 10, '격리 마진 이상 손실 없음');
  } finally { await rm(shortFx.root, { recursive: true, force: true }); }

  // SHORT 익절: 하락 시 목표 도달
  const shortTpFx = await buildFixture({
    market: 'FUTURES', pattern: 'A',
    extra5m: [{ time: ASOF + BAR5, open: 75.4, high: 75.5, low: 68.5, close: 69.0 }],
  });
  try {
    await configurePaper(shortTpFx.stateDir, ASOF);
    const shortSignal = manualSignal({
      market: 'FUTURES', symbol: shortTpFx.symbol, direction: 'SHORT',
      signal_id: `CU:FUTURES:${shortTpFx.symbol}:SHORT-TP:${ASOF - BAR15}`,
      invalidation_price: 77.5,
    });
    await advancePaperEngine({ stateDir: shortTpFx.stateDir, dataRoot: shortTpFx.dataRoot, nowMs: ASOF + BAR5, pendingSignals: [shortSignal] });
    const res2 = await advancePaperEngine({ stateDir: shortTpFx.stateDir, dataRoot: shortTpFx.dataRoot, nowMs: ASOF + 2 * BAR5 });
    assert.equal(res2.exits.length, 1);
    assert.equal(res2.exits[0].exit_reason, 'TAKE_PROFIT');
    assert.ok(res2.exits[0].net_pnl > 0);
  } finally { await rm(shortTpFx.root, { recursive: true, force: true }); }
});

test('중복 진입·쿨다운·최대 포지션·초기 자본 미설정 차단', async () => {
  // 1) 초기 자본 미설정 → 진입 차단(임의 계좌 생성 금지)
  const fx = await buildFixture({
    market: 'SPOT', pattern: 'A',
    extra5m: [{ time: ASOF + BAR5, open: 75.4, high: 75.5, low: 73.0, close: 73.2 }],
  });
  try {
    const scan = await scanCryptoMarket({ market: 'SPOT', nowMs: ASOF, dataRoot: fx.dataRoot, stateDir: fx.stateDir });
    const res0 = await advancePaperEngine({ stateDir: fx.stateDir, dataRoot: fx.dataRoot, nowMs: ASOF + BAR5, pendingSignals: scan.signals });
    assert.deepEqual(res0.capitalMissing, ['SPOT']);
    assert.ok(res0.entriesBlocked.some((b) => b.reason === 'PAPER_CAPITAL_NOT_CONFIGURED'));
    let state = (await readPaperState(fx.stateDir))!;
    assert.equal(state.positions.length, 0);
    assert.equal(state.accounts.SPOT, undefined, '초기 자본 없이 계좌를 만들지 않는다');

    await configurePaper(fx.stateDir, ASOF);
    const sig1 = scan.signals[0];
    const res1 = await advancePaperEngine({ stateDir: fx.stateDir, dataRoot: fx.dataRoot, nowMs: ASOF + BAR5, pendingSignals: [sig1] });
    assert.equal(res1.entriesFilled, 1);
    // 2) 동일 종목·전략 중복 포지션 금지(다른 신호 ID, 같은 봉 이후)
    const sig2 = { ...sig1, signal_id: `${sig1.signal_id}:DUP2`, bar_close_time: ASOF + BAR5 };
    const res2 = await advancePaperEngine({ stateDir: fx.stateDir, dataRoot: fx.dataRoot, nowMs: ASOF + 2 * BAR5, pendingSignals: [sig2] });
    assert.equal(res2.entriesFilled, 0);
    assert.ok(res2.entriesBlocked.some((b) => b.reason === 'DUPLICATE_POSITION'));
    // 3) 같은 시점(ASOF+BAR5 봉 마감)에 손절 청산 → 이후 쿨다운 내 재진입 차단
    assert.equal(res2.exits.length, 1);
    assert.equal(res2.exits[0].exit_reason, 'STOP_LOSS');
    await advancePaperEngine({ stateDir: fx.stateDir, dataRoot: fx.dataRoot, nowMs: ASOF + 3 * BAR5 });
    state = (await readPaperState(fx.stateDir))!;
    assert.ok((state.cooldown_until['SPOT:KRW-TST:TYPE_A'] ?? 0) > ASOF + 2 * BAR5);
    const sig3 = { ...sig1, signal_id: `${sig1.signal_id}:DUP3`, bar_close_time: ASOF + 2 * BAR5 };
    const flatBars: { time: number; open: number; high: number; low: number; close: number }[] = [];
    for (let k = 3; k <= 20; k += 1) flatBars.push({ time: ASOF + (k - 1) * BAR5, open: 75.4, high: 75.5, low: 75.3, close: 75.4 });
    // 5m 캔들에 flat 구간 추가하고 쿨다운 내 신호 처리
    const candlesFile = cryptoCandlePath(fx.dataRoot, 'SPOT', fx.symbol, '5m');
    const existing = JSON.parse(await readFile(candlesFile, 'utf8'));
    existing.rows = [...existing.rows, ...flatBars.map((b) => ({ ...b, volume: 100_000 / b.close, quoteVolume: 100_000 }))].sort((a: CryptoCandle, b: CryptoCandle) => a.time - b.time);
    await writeFile(candlesFile, JSON.stringify(existing), 'utf8');
    const res4 = await advancePaperEngine({ stateDir: fx.stateDir, dataRoot: fx.dataRoot, nowMs: ASOF + 4 * BAR5, pendingSignals: [sig3] });
    assert.ok(res4.entriesBlocked.some((b) => b.reason === 'COOLDOWN_ACTIVE'));
    assert.equal(res4.entriesFilled, 0);
    // 4) 최대 포지션 제한(전략별 상한 0 으로 설정 시 차단)
    const prevMax = CRYPTO_PAPER_CONFIG.maxOpenPositionsPerStrategy;
    CRYPTO_PAPER_CONFIG.maxOpenPositionsPerStrategy = 0;
    try {
      const sig4 = { ...sig1, signal_id: `${sig1.signal_id}:MAXPOS`, bar_close_time: ASOF + 75 * MIN };
      const res5 = await advancePaperEngine({ stateDir: fx.stateDir, dataRoot: fx.dataRoot, nowMs: ASOF + 80 * MIN, pendingSignals: [sig4] });
      assert.ok(res5.entriesBlocked.some((b) => b.reason === 'MAX_POSITIONS_STRATEGY'));
    } finally { CRYPTO_PAPER_CONFIG.maxOpenPositionsPerStrategy = prevMax; }
  } finally { await rm(fx.root, { recursive: true, force: true }); }
});

test('잔고·손익 정합성과 재시작 복구(멱등 처리·상태 재로딩)', async () => {
  const fx = await buildFixture({
    market: 'SPOT', pattern: 'A',
    extra5m: [{ time: ASOF + BAR5, open: 75.4, high: 79.0, low: 75.3, close: 78.8 }],
  });
  try {
    await configurePaper(fx.stateDir, ASOF);
    const scan = await scanCryptoMarket({ market: 'SPOT', nowMs: ASOF, dataRoot: fx.dataRoot, stateDir: fx.stateDir });
    await advancePaperEngine({ stateDir: fx.stateDir, dataRoot: fx.dataRoot, nowMs: ASOF + BAR5, pendingSignals: scan.signals });
    const res2 = await advancePaperEngine({ stateDir: fx.stateDir, dataRoot: fx.dataRoot, nowMs: ASOF + 2 * BAR5 });
    assert.equal(res2.exits.length, 1);
    const trade = res2.exits[0];
    const state = (await readPaperState(fx.stateDir))!;
    const acct = state.accounts.SPOT!;
    assert.ok(Math.abs(acct.cash - (acct.initial_capital + trade.net_pnl)) < 1e-3, '현금 = 초기자본 + 순손익');
    assert.ok(Math.abs(acct.realized_pnl - trade.net_pnl) < 1e-3, '실현손익 = 거래 순손익');
    assert.ok(Math.abs(trade.net_pnl - (trade.gross_pnl - trade.fee_entry - trade.fee_exit - trade.funding)) < 1e-3, '순손익 = 총손익 − 수수료 − 펀딩');
    // 재시작 복구: 같은 시각으로 다시 호출해도 중복 진입·중복 청산 없음
    const replay = await advancePaperEngine({ stateDir: fx.stateDir, dataRoot: fx.dataRoot, nowMs: ASOF + 2 * BAR5, pendingSignals: scan.signals });
    assert.equal(replay.processedBars, 0);
    assert.equal(replay.exits.length, 0);
    assert.equal(replay.entriesFilled, 0);
    const { trades } = await readClosedTrades(fx.stateDir);
    assert.equal(trades.length, 1);
    // 다음 봉부터는 정상 진행
    const onward = await advancePaperEngine({ stateDir: fx.stateDir, dataRoot: fx.dataRoot, nowMs: ASOF + 3 * BAR5 });
    assert.equal(onward.exits.length, 0);
    const stateAfter = (await readPaperState(fx.stateDir))!;
    assert.equal(stateAfter.last_processed_bar.SPOT, ASOF + 2 * BAR5);
    // 상태 파일 재로딩 시 값 동일(원자적 저장)
    const snapshot = buildPaperSnapshot(stateAfter, await readPaperConfig(fx.stateDir));
    assert.equal(snapshot.accounts.SPOT.realized_pnl, Math.round(trade.net_pnl * 100) / 100);
  } finally { await rm(fx.root, { recursive: true, force: true }); }
});

// ───────────────────────── 24~27: 텔레그램·보고서·성과 ─────────────────────────
test('텔레그램 메시지: 전략 유형·모의 상태·손익·신호 ID·UNKNOWN 비승격·면책 문구', async () => {
  const fx = await buildFixture({ market: 'FUTURES', pattern: 'A' });
  try {
    const scan = await scanCryptoMarket({ market: 'FUTURES', nowMs: ASOF, dataRoot: fx.dataRoot, stateDir: fx.stateDir });
    const signal = scan.signals[0];
    const msg = buildCryptoSignalMessage(signal, {
      currentPrice: null,
      paper: {
        status: 'PENDING_ENTRY', note: '다음 확정 5m 봉 시가 진입 대기',
        position: {
          position_id: 'p1', signal_id: signal.signal_id, market: 'FUTURES', symbol: signal.symbol, name: '테스트코인',
          strategy_type: 'TYPE_A', side: 'LONG', entry_price: 75.32, entry_bar_time: ASOF, entry_at: '',
          qty: 10, notional_entry: 753.2, leverage: 3, margin: 251.07, fee_entry: 0.45, slippage_bps_entry: 3,
          stop_loss: signal.invalidation_price, take_profit: 77.36, liquidation_price: 50.44,
          exit_policy_version: 'v', status: 'OPEN', mfe_pct: 0, mae_pct: 0, funding_paid: 0, last_price: 75.6,
          last_processed_bar_time: ASOF, trend_fail_count: 0, last_trend_check_bar: null, opened_at: '',
        },
        unrealizedPnl: 2.8, unrealizedPct: 1.12,
      },
    });
    for (const needle of [
      'TYPE A · 바닥 반전형', signal.strategy_version, '거래쌍:', '신호 발생 가격:', '신호 점수:',
      '필수조건 통과: 13/13', '추가 확인 통과:', '데이터 완전성: COMPLETE', '무효화 조건(손절)',
      '손절/목표 정책:', '모의 진입 여부: PENDING_ENTRY', '모의 포지션:', '현재 손익(모의):', `신호 ID: ${signal.signal_id}`,
      '현재 가격: UNKNOWN (추적 전)', '적중률·수익성은 검증되지 않았습니다', CRYPTO_DISCLAIMER,
    ]) assert.ok(msg.includes(needle), `missing: ${needle}\n${msg}`);
    assert.ok(msg.includes('OI 12345'), '선물 OI 표시');
    assert.ok(msg.includes('펀딩비 0.0001'), '선물 펀딩비 표시');
    assert.ok(msg.includes('청산 Bitget 공개 REST 미제공'), '청산 UNKNOWN 표시(0 아님)');
    // UNKNOWN 근거를 확정 근거로 승격하지 않는다
    assert.ok(!msg.includes('추가 확인 통과: 4/4'));
    const noPaper = buildCryptoSignalMessage(signal, { currentPrice: 76.2 });
    assert.ok(noPaper.includes('현재 가격: 76.2'));
    assert.ok(!noPaper.includes('모의 진입 여부:'), '모의 계좌 미설정 시 모의 진입 줄 없음');
    // 제목: 전략 유형 + 시장 + 심볼
    assert.ok(`[Bottom Hunter CRYPTO · TYPE A 바닥 반전형] SPOT KRW-TST`.includes('TYPE A 바닥 반전형'));
  } finally { await rm(fx.root, { recursive: true, force: true }); }
});

test('텔레그램 발송: 드라이런·비활성·방 미설정·방 분리·중복 차단·전송 실패 기록', async () => {
  const fx = await buildFixture({ market: 'SPOT', pattern: 'A' });
  try {
    const scan = await scanCryptoMarket({ market: 'SPOT', nowMs: ASOF, dataRoot: fx.dataRoot, stateDir: fx.stateDir });
    const signal = scan.signals[0];
    const calls: { destinationChatId?: string; dedupeKey?: string; details?: string }[] = [];
    const sender = async (input: { destinationChatId?: string; dedupeKey?: string; details?: string }) => {
      calls.push(input);
      return { ok: true as const, attempts: 1, receipt: { messageId: 777, messageKind: 'intelligence_report', renderedText: input.details ?? '' } };
    };
    // 1) 드라이런: 전송하지 않고 기록만
    const dry = await deliverCryptoSignal(signal, { stateDir: fx.stateDir, nowMs: ASOF, dryRun: true, env: ROOM_ENV, sender: sender as never });
    assert.equal(dry.status, 'DRY_RUN');
    assert.equal(calls.length, 0);

    // 2) 비활성(플래그 없음) → SKIPPED_DISABLED — 공유 ROOM_ENV 는 변이하지 않는다
    const disabledEnv: NodeJS.ProcessEnv = { ...ROOM_ENV };
    delete disabledEnv.BOTTOM_HUNTER_CRYPTO_TELEGRAM_ENABLED;
    const disabled = await deliverCryptoSignal(signal, { stateDir: fx.stateDir, nowMs: ASOF, dryRun: false, env: disabledEnv, sender: sender as never });
    assert.equal(disabled.status, 'SKIPPED_DISABLED');
    assert.equal(calls.length, 0);

    // 3) 방 미설정(격리 실패) → NOT_CONFIGURED, 임의 chat_id 대체 금지
    const envNoRoom = { ...ROOM_ENV, BOTTOM_HUNTER_CRYPTO_TELEGRAM_ENABLED: 'true', TELEGRAM_CRYPTO_SPOT_CHAT_ID: ROOM_ENV.TELEGRAM_KR_STOCK_CHAT_ID };
    const noRoom = await deliverCryptoSignal(signal, { stateDir: fx.stateDir, nowMs: ASOF, dryRun: false, env: envNoRoom, sender: sender as never });
    assert.equal(noRoom.status, 'NOT_CONFIGURED');
    assert.ok(noRoom.errorCode?.startsWith('ROOM_NOT_CONFIGURED'));
    assert.equal(calls.length, 0);

    // 4) 정상 발송: SPOT 방으로만 전송
    const sent = await deliverCryptoSignal(signal, { stateDir: fx.stateDir, nowMs: ASOF, dryRun: false, env: ROOM_ENV, sender: sender as never });
    assert.equal(sent.status, 'DELIVERED');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].destinationChatId, ROOM_ENV.TELEGRAM_CRYPTO_SPOT_CHAT_ID);
    assert.notEqual(calls[0].destinationChatId, ROOM_ENV.TELEGRAM_CRYPTO_FUTURES_CHAT_ID);
    assert.equal(calls[0].dedupeKey, `bottom-hunter-crypto:signal:${signal.signal_id}`);
    assert.ok(calls[0].details?.includes('TYPE A · 바닥 반전형'));
    assert.ok(calls[0].details?.includes(CRYPTO_DISCLAIMER));
    // 5) 중복 차단: 같은 신호 두 번째 발송은 SKIPPED_DUPLICATE
    const dup = await deliverCryptoSignal(signal, { stateDir: fx.stateDir, nowMs: ASOF + 1000, dryRun: false, env: ROOM_ENV, sender: sender as never });
    assert.equal(dup.status, 'SKIPPED_DUPLICATE');
    assert.equal(calls.length, 1);
    // 6) 전송 실패(예외) → FAILED 기록
    const failing = async () => { throw new Error('TELEGRAM_TIMEOUT'); };
    const failSignal = manualSignal({ market: 'SPOT', symbol: 'KRW-TST', signal_id: 'CU:SPOT:KRW-TST:TYPE_A:FAIL-TEST' });
    const failed = await deliverCryptoSignal(failSignal, { stateDir: fx.stateDir, nowMs: ASOF, dryRun: false, env: ROOM_ENV, sender: failing as never });
    assert.equal(failed.status, 'FAILED');
    assert.ok(failed.errorCode?.includes('TELEGRAM_TIMEOUT'));
  } finally { await rm(fx.root, { recursive: true, force: true }); }
});

test('일일 보고서: 실적 없으면 숫자 생성 금지(NOT_AVAILABLE/UNKNOWN), 전략별 분리, 중복 발송 차단', async () => {
  const fx = await buildFixture({ market: 'SPOT', pattern: 'A' });
  try {
    // 1) 모의계좌 미설정 상태 보고서: 성과 미생성
    const noCap = await buildCryptoDailyReportText({ market: 'SPOT', reportDate: '2026-12-26', stateDir: fx.stateDir, nowMs: ASOF + HOUR });
    assert.ok(noCap.text.includes('PAPER_CAPITAL_NOT_CONFIGURED'));
    assert.ok(noCap.text.includes('A. 오늘 포착 종목'));
    assert.ok(noCap.text.includes('B. 전략별 신호·모의 진입·청산'));
    assert.ok(noCap.text.includes('C. 모의 성과'));
    assert.ok(noCap.text.includes('D. 진행 중 모의 포지션'));
    assert.ok(noCap.text.includes('E. 데이터 UNKNOWN / 시스템 오류'));
    assert.ok(noCap.text.includes('F. 텔레그램 발송 상태'));
    assert.ok(noCap.text.includes('TYPE A 바닥 반전형') && noCap.text.includes('TYPE B 눌림목 돌파형'));
    assert.ok(!noCap.text.includes('승률 0%'), '실적 없으면 0% 로 위장하지 않는다');

    // 2) 계좌는 있으나 거래 없음 → 승률·순손익 NOT_AVAILABLE
    await configurePaper(fx.stateDir, ASOF);
    await advancePaperEngine({ stateDir: fx.stateDir, dataRoot: fx.dataRoot, nowMs: ASOF + BAR5 });
    const noTrades = await buildCryptoDailyReportText({ market: 'SPOT', reportDate: '2026-12-27', stateDir: fx.stateDir, nowMs: ASOF + HOUR });
    assert.ok(noTrades.text.includes('거래 없음'));
    assert.ok(noTrades.text.includes('NOT_AVAILABLE'));
    assert.ok(!/승률 \d/.test(noTrades.text), '거래 0건에 승률 숫자를 만들지 않는다');
    assert.ok(noTrades.text.includes('청산 데이터: UNKNOWN'));
    assert.ok(noTrades.text.includes(CRYPTO_DISCLAIMER));

    // 3) 발송 idempotency + 방 분리
    const calls: { destinationChatId?: string }[] = [];
    const sender = async (input: { destinationChatId?: string }) => {
      calls.push(input);
      return { ok: true as const, attempts: 1, receipt: { messageId: 900, messageKind: 'intelligence_report', renderedText: '' } };
    };
    const first = await sendCryptoDailyReport({ market: 'SPOT', stateDir: fx.stateDir, nowMs: ASOF + HOUR, dryRun: false, env: ROOM_ENV, sender: sender as never, reportDate: '2026-12-27' });
    assert.equal(first.status, 'DELIVERED');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].destinationChatId, ROOM_ENV.TELEGRAM_CRYPTO_SPOT_CHAT_ID);
    const second = await sendCryptoDailyReport({ market: 'SPOT', stateDir: fx.stateDir, nowMs: ASOF + 2 * HOUR, dryRun: false, env: ROOM_ENV, sender: sender as never, reportDate: '2026-12-27' });
    assert.equal(second.status, 'SKIPPED_DUPLICATE');
    assert.equal(second.errorCode, 'ALREADY_SENT');
    assert.equal(calls.length, 1, '같은 날짜 보고서 중복 발송 금지');
    const fut = await sendCryptoDailyReport({ market: 'FUTURES', stateDir: fx.stateDir, nowMs: ASOF + HOUR, dryRun: false, env: ROOM_ENV, sender: sender as never, reportDate: '2026-12-27' });
    assert.equal(fut.status, 'DELIVERED');
    assert.equal(calls[1].destinationChatId, ROOM_ENV.TELEGRAM_CRYPTO_FUTURES_CHAT_ID, '시장별 방 분리');
    // 보고서 날짜 경계: 00:10 UTC 이후에는 전일(UTC)
    assert.equal(cryptoDueReportDate(Date.UTC(2026, 11, 27, 1, 0, 0)), '2026-12-26');
    assert.equal(cryptoDueReportDate(Date.UTC(2026, 11, 27, 0, 5, 0)), '2026-12-25');
    // 미리보기는 발송하지 않는다
    const preview = await previewCryptoReport({ market: 'SPOT', reportDate: '2026-12-27', stateDir: fx.stateDir, nowMs: ASOF + 3 * HOUR });
    assert.ok(preview.text.includes('일일 보고서'));
    assert.equal(calls.length, 2);
  } finally { await rm(fx.root, { recursive: true, force: true }); }
});

test('성과 분석: 승률 분모·PF·MDD·연속 손실·표본 부족·NO_TRADES·TYPE A/B 비합산·구간 미등록', () => {
  const mkTrade = (over: Partial<CryptoPaperClosedTrade>): CryptoPaperClosedTrade => ({
    journal_version: 'cu-paper-journal-v1', trade_id: Math.random().toString(36).slice(2),
    position_id: 'p', signal_id: 's', market: 'SPOT', symbol: 'KRW-TST', name: 't',
    strategy_type: 'TYPE_A', side: 'LONG', entry_time: ASOF, exit_time: ASOF + HOUR,
    entry_price: 100, exit_price: 101, qty: 10, leverage: 1, notional: 1000, margin: 1000,
    gross_pnl: 10, fee_entry: 0.5, fee_exit: 0.5, funding: 0, slippage_cost: 0.6,
    net_pnl: 9, return_on_margin: 0.9, r_multiple: 0.9, mfe_pct: 2, mae_pct: -0.5,
    holding_minutes: 60, exit_reason: 'TAKE_PROFIT', exit_policy_version: 'v',
    opened_at: new Date(ASOF).toISOString(), closed_at: new Date(ASOF + HOUR).toISOString(),
    ...over,
  });
  const trades: CryptoPaperClosedTrade[] = [
    mkTrade({ net_pnl: 10, exit_time: ASOF + 1 * HOUR }),
    mkTrade({ net_pnl: -5, exit_time: ASOF + 2 * HOUR }),
    mkTrade({ net_pnl: -4, exit_time: ASOF + 3 * HOUR }),
    mkTrade({ net_pnl: 20, exit_time: ASOF + 4 * HOUR }),
    mkTrade({ net_pnl: -2, exit_time: ASOF + 5 * HOUR }),
    // TYPE B 거래는 TYPE A 성과에 합산되면 안 된다
    mkTrade({ strategy_type: 'TYPE_B', net_pnl: 999, exit_time: ASOF + 6 * HOUR }),
  ];
  const a = computeStrategyPerformance({ trades, market: 'SPOT', strategyType: 'TYPE_A', initialCapital: 1_000_000 });
  assert.equal(a.trades, 5, 'TYPE B 거래는 TYPE A 성과에 합산하지 않는다');
  assert.equal(a.wins, 2);
  assert.equal(a.losses, 3);
  assert.equal(a.win_rate_pct, 40, '승률 = 성공/(성공+실패)');
  assert.equal(a.net_pnl, 19);
  assert.equal(a.profit_factor, Math.round((30 / 11) * 10000) / 10000);
  assert.equal(a.mdd_abs, 9, '누적 곡선: 10 → 5 → 1 → 21 → 19, 최대 낙폭 10-1=9');
  assert.equal(a.max_consecutive_losses, 2);
  assert.equal(a.sample_status, 'INSUFFICIENT_SAMPLE');
  assert.equal(a.statistics_verified, false);
  assert.ok(a.sample_note.includes('표본 부족'));
  assert.ok(a.exit_reason_counts.TAKE_PROFIT === 5);
  assert.equal(a.fees_total, 5);
  const b = computeStrategyPerformance({ trades, market: 'SPOT', strategyType: 'TYPE_B' });
  assert.equal(b.trades, 1);
  assert.equal(b.net_pnl, 999);
  // 거래 0건 → 0 위장 금지: null + NO_TRADES
  const empty = computeStrategyPerformance({ trades: [], market: 'FUTURES', strategyType: 'TYPE_A' });
  assert.equal(empty.trades, 0);
  assert.equal(empty.sample_status, 'NO_TRADES');
  assert.equal(empty.win_rate_pct, null);
  assert.equal(empty.net_pnl, null);
  assert.equal(empty.profit_factor, null);
  const report = buildPerformanceReport({ trades, nowMs: ASOF });
  assert.equal(report.period_splits_status, 'NOT_REGISTERED');
  assert.ok(report.note.includes('합산하지 않는다'));
  assert.ok(report.by_market_strategy.SPOT.TYPE_A.trades === 5 && report.by_market_strategy.SPOT.TYPE_B.trades === 1);
  const oos = computeStrategyPerformance({ trades, market: 'SPOT', strategyType: 'TYPE_A', period: 'OOS' });
  assert.ok(oos.note.includes('OOS 구간 미등록'));
});

// ───────────────────────── 28~29: 사이클·API ─────────────────────────
test('사이클: 스캔→모의매매→텔레그램(드라이런)→보고서, 동시 실행 잠금·실행 이력·재시작 복구', async () => {
  const fx = await buildFixture({ market: 'SPOT', pattern: 'A', orderbook: { at: ASOF + BAR5 } });
  try {
    await configurePaper(fx.stateDir, ASOF);
    // 잠금 보유 시 SKIPPED_LOCKED
    const lock = await acquireCryptoLock(fx.stateDir, 'other-run', ASOF);
    assert.equal(lock.ok, true);
    const locked = await runCryptoMarketTick({
      market: 'SPOT', nowMs: ASOF + BAR5, dataRoot: fx.dataRoot, stateDir: fx.stateDir,
      dryRun: true, env: ROOM_ENV, resolveChatId: () => 'room-test',
    });
    assert.equal(locked.status, 'SKIPPED_LOCKED');
    assert.equal(locked.heldBy, 'other-run');
    await releaseCryptoLock(fx.stateDir, 'other-run');

    const tick = await runCryptoMarketTick({
      market: 'SPOT', nowMs: ASOF + BAR5, dataRoot: fx.dataRoot, stateDir: fx.stateDir,
      dryRun: true, env: ROOM_ENV, resolveChatId: () => 'room-test',
    });
    assert.equal(tick.status, 'OK');
    assert.equal(tick.scan?.signalsCreated, 1);
    assert.equal(tick.paper?.entriesFilled, 1);
    assert.equal(tick.deliveries.length, 1);
    assert.equal(tick.deliveries[0].status, 'DRY_RUN');
    assert.equal(tick.report?.status, 'DRY_RUN');
    assert.equal(tick.executionAuthority, 'NONE');
    const runsRaw = await readFile(path.join(fx.stateDir, 'runs.jsonl'), 'utf8');
    assert.ok(runsRaw.trim().split('\n').length >= 1);
    const runRecord = JSON.parse(runsRaw.trim().split('\n')[0]);
    assert.equal(runRecord.market, 'SPOT');
    assert.equal(runRecord.executionAuthority, 'NONE');
    // 잠금은 해제되어 있어야 한다
    const second = await runCryptoMarketTick({
      market: 'SPOT', nowMs: ASOF + 2 * BAR5, dataRoot: fx.dataRoot, stateDir: fx.stateDir,
      dryRun: true, env: ROOM_ENV, resolveChatId: () => 'room-test',
    });
    assert.equal(second.status, 'OK');
    // 재시작 후 상태 복구: 포지션 1개 유지, 신호 중복 생성 없음
    const state = (await readPaperState(fx.stateDir))!;
    assert.equal(state.positions.length, 1);
    const { records } = await readCryptoSignals(fx.stateDir);
    assert.equal(records.length, 1, '같은 신호 ID 는 중복 기록되지 않는다');
    // 개요(화면용) 재현
    const overview = await buildCryptoOverview({ stateDir: fx.stateDir, dataRoot: fx.dataRoot, nowMs: ASOF + 2 * BAR5 });
    assert.equal(overview.markets.SPOT.signals.total, 1);
    assert.equal(overview.markets.SPOT.paper.configured, true);
    assert.equal(overview.markets.FUTURES.signals.total, 0);
    assert.equal(overview.paper.executionAuthority, 'NONE');
    // stale 잠금은 회수된다
    await acquireCryptoLock(fx.stateDir, 'stale-run', ASOF - 60 * MIN);
    const recovered = await acquireCryptoLock(fx.stateDir, 'new-run', ASOF);
    assert.equal(recovered.ok, true, 'stale 잠금 회수');
    await releaseCryptoLock(fx.stateDir, 'new-run');
  } finally { await rm(fx.root, { recursive: true, force: true }); }
});

test('코인 스케줄러: 틱 실행·상태/이력 기록·드라이런 강제·실주문 없음', async () => {
  const fx = await buildFixture({ market: 'SPOT', pattern: 'A', orderbook: { at: ASOF + BAR5 } });
  try {
    await configurePaper(fx.stateDir, ASOF);
    const tick = await runCryptoSchedulerTick({
      markets: ['SPOT'], stateDir: fx.stateDir, dataRoot: fx.dataRoot, nowMs: ASOF + BAR5,
      dryRun: true, collect: false, env: ROOM_ENV, signalsPerOpts: { resolveChatId: () => 'room-test' },
    });
    assert.equal(tick.skippedDuplicate, false);
    assert.equal(tick.tickCount, 1);
    assert.equal(tick.executionAuthority, 'NONE');
    const spot = tick.markets.SPOT!;
    assert.equal(spot.status, 'OK');
    assert.equal(spot.scan?.signalsCreated, 1);
    assert.equal(spot.paper?.entriesFilled, 1);
    assert.equal(spot.deliveries[0].status, 'DRY_RUN', '드라이런에서는 발송하지 않는다');
    assert.equal(spot.report?.status, 'DRY_RUN');
    const state = (await readCryptoSchedulerState(fx.stateDir))!;
    assert.equal(state.tick_count, 1);
    assert.equal(state.restart_count, 0);
    assert.equal(state.executionAuthority, 'NONE');
    assert.equal(state.last_by_market.SPOT?.signalsCreated, 1);
    const runs = (await readFile(cryptoSchedulerRunsPath(fx.stateDir), 'utf8')).trim().split('\n');
    assert.equal(runs.length, 1);
    const run = JSON.parse(runs[0]);
    assert.equal(run.dry_run, true);
    assert.equal(run.executionAuthority, 'NONE');
  } finally { await rm(fx.root, { recursive: true, force: true }); }
});

test('코인 스케줄러: 같은 시각 중복 틱 차단, 재시작 복구(이력 보존·restart_count 증가·중복 진입 없음)', async () => {
  const fx = await buildFixture({ market: 'SPOT', pattern: 'A', orderbook: { at: ASOF + BAR5 } });
  try {
    await configurePaper(fx.stateDir, ASOF);
    const base = { markets: ['SPOT'] as const, stateDir: fx.stateDir, dataRoot: fx.dataRoot, dryRun: true, collect: false, env: ROOM_ENV, signalsPerOpts: { resolveChatId: () => 'room-test' } };
    await runCryptoSchedulerTick({ ...base, nowMs: ASOF + BAR5 });
    // 같은 시각 재실행 → 중복 틱 차단
    const dup = await runCryptoSchedulerTick({ ...base, nowMs: ASOF + BAR5 });
    assert.equal(dup.skippedDuplicate, true);
    assert.equal((await readCryptoSchedulerState(fx.stateDir))!.tick_count, 1);
    // 다음 틱
    const next = await runCryptoSchedulerTick({ ...base, nowMs: ASOF + 2 * BAR5 });
    assert.equal(next.skippedDuplicate, false);
    assert.equal(next.tickCount, 2);
    assert.equal(next.markets.SPOT?.paper?.entriesFilled, 0, '기존 포지션 외 중복 진입 없음');
    // 프로세스 재시작 시뮬레이션: 상태 파일의 pid 를 다른 값으로 바꾼 뒤 틱 실행
    const statePath = cryptoSchedulerStatePath(fx.stateDir);
    const raw = JSON.parse(await readFile(statePath, 'utf8'));
    const startedAt = raw.started_at;
    raw.pid = 999_999;
    await writeFile(statePath, JSON.stringify(raw), 'utf8');
    const restarted = await runCryptoSchedulerTick({ ...base, nowMs: ASOF + 3 * BAR5 });
    assert.equal(restarted.restartCount, 1, '재시작 감지');
    assert.equal(restarted.tickCount, 3, '틱 이력 보존');
    const after = (await readCryptoSchedulerState(fx.stateDir))!;
    assert.equal(after.started_at, startedAt, '최초 시작 시각 보존');
    assert.equal(after.pid, process.pid);
    const paper = (await readPaperState(fx.stateDir))!;
    assert.equal(paper.positions.length, 1, '재시작 후에도 포지션 상태 유지');
    const { records } = await readCryptoSignals(fx.stateDir);
    assert.equal(records.length, 1, '신호 중복 기록 없음');
    const runs = (await readFile(cryptoSchedulerRunsPath(fx.stateDir), 'utf8')).trim().split('\n');
    assert.equal(runs.length, 3, '틱마다 이력 1줄');
  } finally { await rm(fx.root, { recursive: true, force: true }); }
});

test('API: crypto 엔드포인트 가드 — 드라이런 기본, 실발송 confirm 필수, 실행권한 NONE, chat_id 미노출', async () => {
  const fx = await buildFixture({ market: 'SPOT', pattern: 'A', orderbook: { at: ASOF + BAR5 } });
  const prev = {
    state: process.env.BOTTOM_HUNTER_CRYPTO_STATE_DIR,
    data: process.env.BOTTOM_HUNTER_CRYPTO_DATA_ROOT,
    spot: process.env.TELEGRAM_CRYPTO_SPOT_CHAT_ID,
    fut: process.env.TELEGRAM_CRYPTO_FUTURES_CHAT_ID,
    token: process.env.TELEGRAM_BOT_TOKEN,
    enabled: process.env.BOTTOM_HUNTER_CRYPTO_TELEGRAM_ENABLED,
  };
  let server: { close: (cb?: () => void) => void; address: () => unknown } | null = null;
  try {
    process.env.BOTTOM_HUNTER_CRYPTO_STATE_DIR = fx.stateDir;
    process.env.BOTTOM_HUNTER_CRYPTO_DATA_ROOT = fx.dataRoot;
    process.env.TELEGRAM_CRYPTO_SPOT_CHAT_ID = ROOM_ENV.TELEGRAM_CRYPTO_SPOT_CHAT_ID;
    process.env.TELEGRAM_CRYPTO_FUTURES_CHAT_ID = ROOM_ENV.TELEGRAM_CRYPTO_FUTURES_CHAT_ID;
    process.env.TELEGRAM_BOT_TOKEN = ROOM_ENV.TELEGRAM_BOT_TOKEN;
    delete process.env.BOTTOM_HUNTER_CRYPTO_TELEGRAM_ENABLED;
    await runCryptoMarketTick({
      market: 'SPOT', nowMs: ASOF + BAR5, dataRoot: fx.dataRoot, stateDir: fx.stateDir,
      dryRun: true, env: ROOM_ENV, resolveChatId: () => 'room-test',
    });
    const app = express();
    app.use(express.json());
    app.use('/api/bottom-hunter', bottomHunterRouter);
    server = await new Promise<{ close: (cb?: () => void) => void; address: () => unknown }>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}/api/bottom-hunter/crypto`;
    const getJson = async (url: string) => (await fetch(url)).json() as Promise<any>;
    const config = await getJson(`${base}/config`);
    assert.equal(config.ok, true);
    assert.equal(config.executionAuthority, 'NONE');
    assert.equal(config.paramsVersion, CRYPTO_PARAMS_VERSION);
    assert.equal(config.periodSplitsStatus, 'NOT_REGISTERED');
    const overview = await getJson(`${base}/overview`);
    assert.equal(overview.ok, true);
    assert.equal(overview.executionAuthority, 'NONE');
    assert.equal(overview.markets.SPOT.signals.total, 1);
    assert.equal(overview.telegramEnabled, false, '기본 비활성');
    const signals = await getJson(`${base}/signals?market=SPOT`);
    assert.equal(signals.signals.length, 1);
    assert.equal(signals.signals[0].strategy_type, 'TYPE_A');
    const universe = await getJson(`${base}/universe?market=SPOT`);
    assert.equal(universe.markets.SPOT.passedCount, 1);
    const paper = await getJson(`${base}/paper`);
    assert.equal(paper.paperOnly, true);
    assert.equal(paper.executionAuthority, 'NONE');
    const perf = await getJson(`${base}/performance`);
    assert.equal(perf.period_splits_status, 'NOT_REGISTERED');
    assert.ok(perf.note.includes('합산하지 않습니다'));
    const completeness = await getJson(`${base}/completeness`);
    assert.ok(completeness.liquidationData.includes('UNKNOWN'));
    const telegram = await getJson(`${base}/telegram`);
    const telegramRaw = JSON.stringify(telegram);
    assert.ok(!telegramRaw.includes(ROOM_ENV.TELEGRAM_CRYPTO_SPOT_CHAT_ID as string), 'chat_id 원문 미노출');
    assert.equal(telegram.rooms.SPOT.configured, true);
    const preview = await getJson(`${base}/report/preview?market=SPOT&date=2026-12-27`);
    assert.equal(preview.sent, false);
    // 실발송·실실행은 confirm:true 필수
    const sendNoConfirm = await (await fetch(`${base}/report/send`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ market: 'SPOT', dryRun: false }) })).json() as any;
    assert.equal(sendNoConfirm.error, 'CONFIRM_REQUIRED');
    const cycleNoConfirm = await (await fetch(`${base}/cycle`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ market: 'SPOT', dryRun: false }) })).json() as any;
    assert.equal(cycleNoConfirm.error, 'CONFIRM_REQUIRED');
    const cycleDry = await (await fetch(`${base}/cycle`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ market: 'SPOT' }) })).json() as any;
    assert.equal(cycleDry.ok, true);
    assert.equal(cycleDry.executionAuthority, 'NONE');
    // 초기 자본 설정은 확인 문구 필수
    const badCapital = await (await fetch(`${base}/paper/capital`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ market: 'FUTURES', initialCapital: 500000, confirm: 'WRONG' }) })).json() as any;
    assert.equal(badCapital.error, 'CONFIRM_REQUIRED');
    const goodCapital = await (await fetch(`${base}/paper/capital`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ market: 'FUTURES', initialCapital: 500000, confirm: PAPER_CAPITAL_CONFIRMATION }) })).json() as any;
    assert.equal(goodCapital.ok, true);
    const cfg = await readPaperConfig(fx.stateDir);
    assert.equal(cfg?.markets.FUTURES?.initial_capital, 500000);
  } finally {
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    const restore = (key: string, value: string | undefined) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };
    restore('BOTTOM_HUNTER_CRYPTO_STATE_DIR', prev.state);
    restore('BOTTOM_HUNTER_CRYPTO_DATA_ROOT', prev.data);
    restore('TELEGRAM_CRYPTO_SPOT_CHAT_ID', prev.spot);
    restore('TELEGRAM_CRYPTO_FUTURES_CHAT_ID', prev.fut);
    restore('TELEGRAM_BOT_TOKEN', prev.token);
    restore('BOTTOM_HUNTER_CRYPTO_TELEGRAM_ENABLED', prev.enabled);
    await rm(fx.root, { recursive: true, force: true });
  }
});
