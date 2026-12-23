/**
 * 차트 캔들 캐시 예열 — 첫 화면 차트가 공급자를 기다리지 않도록 기본 종목·시간봉을
 * 백그라운드에서 미리 받아 둔다.
 *
 * 대상(트레이딩 탭 기본 종목):
 * - 국내주식 005930, 미국주식 AAPL (서버 캔들 캐시 경로 그대로 사용)
 * - 업비트 현물 KRW-BTC, 비트겟 선물 BTCUSDT (라우트와 같은 캐시 로더 사용)
 * 시간봉은 화면이 쓰는 1m/5m/15m/1H/4H/1D 6개.
 *
 * 규칙:
 * - 공개 시세 읽기만 한다(주문·계좌·자격증명 없음).
 * - 실패하면 조용히 넘어간다(값을 지어내지 않는다).
 * - 한 번에 하나씩, 간격을 두고 요청해 공급자 버스트 한도를 건드리지 않는다.
 * - NODE_ENV=test 또는 CHART_WARMUP_ENABLED=false 면 시작하지 않는다.
 */
import { MarketDataService } from './market-data.service';
import { ScannerUniverseService } from './scanner-universe.service';
import { yahooGateSnapshot } from '../providers/yahoo';
import { isScanActivityHot } from './scan-activity';
import {
  loadBitgetFuturesCandlePayload,
  loadUpbitSpotCandlePayload,
} from '../routes/crypto';

const FIRST_WARMUP_DELAY_MS = 8_000;
const WARMUP_INTERVAL_MS = 180_000;
const STEP_DELAY_MS = 350;
const CANDLE_COUNT = 1500;
const TIMEFRAMES = ['1m', '5m', '15m', '30m', '1H', '4H', '1D'] as const;
const STOCK_TARGETS = ['005930', 'AAPL'] as const;
const UPBIT_BASE = 'https://api.upbit.com';
const UPBIT_MARKET = 'KRW-BTC';
const BITGET_SYMBOL = 'BTCUSDT';

let started = false;

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function upbitUnit(timeframe: (typeof TIMEFRAMES)[number]): number {
  if (timeframe === '1H') return 60;
  if (timeframe === '4H') return 240;
  if (timeframe === '1D') return 240;
  return Number(timeframe.replace('m', ''));
}

// 사용자 스캔이 Yahoo 게이트를 쓰고 있으면 백그라운드 예열은 양보한다.
// 예열은 다음 주기(75초)에 다시 시도하면 되지만, 스캔은 4초 아이템 예산 안에 끝나야 한다.
function yahooGateBusyForWarmup(): boolean {
  if (isScanActivityHot()) return true;
  const gate = yahooGateSnapshot();
  return gate.waiting > 0 || gate.active >= 4;
}

// 스캔이 진행 중이면 양보하되, 이번 주기를 통째로 버리지 않고 스캔이 끝난 직후
// (최대 20초) 이어서 예열한다. 연속 스캔 사이에도 상위 종목 60m·15m 캐시가 비지 않게 한다.
async function waitForScanIdle(maxWaitMs = 20_000): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (!yahooGateBusyForWarmup()) return true;
    await wait(800);
  }
  return false;
}

async function warmStockCandles(): Promise<void> {
  for (const ticker of STOCK_TARGETS) {
    if (!(await waitForScanIdle())) return;
    for (const timeframe of TIMEFRAMES) {
      if (!(await waitForScanIdle())) return;
      if (ticker === 'AAPL' && yahooGateBusyForWarmup()) break;
      try {
        await MarketDataService.getCandlesMeta(ticker, timeframe as never);
      } catch {
        // 예열 실패는 조용히 넘긴다(실제 요청 시 다시 받는다).
      }
      await wait(STEP_DELAY_MS);
    }
  }
}

async function warmUpbitSpotCandles(): Promise<void> {
  for (const timeframe of TIMEFRAMES) {
    const unit = upbitUnit(timeframe);
    const tfPath = timeframe === '1D' ? 'days' : null;
    const timeframeLabel = tfPath ? timeframe : `${unit}m`;
    const baseUrl = tfPath
      ? `${UPBIT_BASE}/v1/candles/${tfPath}?market=${encodeURIComponent(UPBIT_MARKET)}`
      : `${UPBIT_BASE}/v1/candles/minutes/${unit}?market=${encodeURIComponent(UPBIT_MARKET)}`;
    try {
      await loadUpbitSpotCandlePayload({
        marketCode: UPBIT_MARKET,
        unit,
        tfPath,
        timeframeLabel,
        baseUrl,
        count: CANDLE_COUNT,
      });
    } catch {
      // 예열 실패는 조용히 넘긴다.
    }
    await wait(STEP_DELAY_MS);
  }
}

async function warmBitgetFuturesCandles(): Promise<void> {
  for (const granularity of TIMEFRAMES) {
    try {
      await loadBitgetFuturesCandlePayload({
        symbol: BITGET_SYMBOL,
        granularity,
        limit: CANDLE_COUNT,
      });
    } catch {
      // 예열 실패는 조용히 넘긴다.
    }
    await wait(STEP_DELAY_MS);
  }
}

/**
 * 신호검색기 첫 화면(각 시장 커서 0, 스윙 4H·단타 15m)이 공급자 한도로 일부만
 * 확인하던 문제를 줄인다. 화면이 쓰는 것과 같은 getScanCandles 경로로 상위 10종목을
 * 미리 받아 완료봉 캐시에 채운다(주문·자격증명 없음, 실패는 조용히 넘어감).
 */
async function warmScannerUniverse(): Promise<void> {
  if (!(await waitForScanIdle())) return;
  // 유니버스를 먼저 둘 다 데워 둔다. 첫 사용자 스캔이 유니버스 로드(미국 약 6초)를
  // 뒤늦게 떠안으면 스캔 예산이 줄어 종목이 대거 누락됐다.
  const batches = new Map<'KR' | 'US', Array<{ ticker: string }>>();
  for (const market of ['KR', 'US'] as const) {
    try {
      const batch = await ScannerUniverseService.batch(market, 0, 10);
      batches.set(market, batch.entries.slice(0, 10));
    } catch {
      // 유니버스 조회 실패는 조용히 넘긴다.
    }
  }
  // 스윙 화면은 4H 원천 + 60m 상위 맥락을 함께 읽고, 단타는 15m 하나만 읽는다.
  // US 4H 는 Yahoo 가 직접 지원하지 않아 스캔이 60m 를 받아 합산한다. 예열도 60m 만
  // 채우면 4H 스캔이 캐시를 그대로 쓴다(4H 직접 예열은 매번 UNSUPPORTED 로 실패했다).
  const targets: Array<{ market: 'KR' | 'US'; timeframe: '4H' | '60m' | '15m' | '5m' }> = [
    { market: 'KR', timeframe: '4H' },
    { market: 'KR', timeframe: '60m' },
    { market: 'US', timeframe: '60m' },
    { market: 'US', timeframe: '15m' },
    { market: 'KR', timeframe: '15m' },
    { market: 'US', timeframe: '5m' },
    { market: 'KR', timeframe: '5m' },
  ];
  for (const target of targets) {
    if (!(await waitForScanIdle())) return;
    for (const entry of batches.get(target.market) ?? []) {
      if (!(await waitForScanIdle())) return;
      try {
        await MarketDataService.getScanCandles(entry.ticker, target.timeframe as never);
      } catch {
        // 개별 종목 실패는 조용히 넘긴다.
      }
      await wait(STEP_DELAY_MS);
    }
  }
}

async function warmOnce(): Promise<void> {
  // 신호검색기 첫 화면이 가장 무겁다(유니버스 로드 + 상위 10종목 캔들). 먼저 채운다.
  await warmScannerUniverse();
  await warmStockCandles();
  await warmUpbitSpotCandles();
  await warmBitgetFuturesCandles();
}

let lastWarmDoneAt = 0;

function runtimeNodeEnv(): string | undefined {
  // build.mjs 가 `process.env.NODE_ENV` 를 빌드 시점 값으로 치환하므로 구조 분해로 읽는다.
  return (({ NODE_ENV }) => NODE_ENV)(process.env);
}

export function startChartWarmup(): void {
  if (started) return;
  if (runtimeNodeEnv() === 'test') return;
  if (process.env.CHART_WARMUP_ENABLED === 'false') return;
  started = true;

  let running = false;
  const run = () => {
    if (running) return;
    running = true;
    const startedAt = Date.now();
    void warmOnce()
      .catch(() => undefined)
      .finally(() => {
        running = false;
        lastWarmDoneAt = Date.now();
        // 75초 간격보다 오래 걸리면 백그라운드 Yahoo 호출이 끊이지 않아 스캔 예산을 잡아먹는다.
        if (lastWarmDoneAt - startedAt > WARMUP_INTERVAL_MS) {
          console.warn('[chart-warmup] slow-cycle', { ms: lastWarmDoneAt - startedAt });
        }
      });
  };

  const first = setTimeout(run, FIRST_WARMUP_DELAY_MS);
  first.unref?.();
  const timer = setInterval(run, WARMUP_INTERVAL_MS);
  timer.unref?.();
  console.log('[chart-warmup] started', { firstDelayMs: FIRST_WARMUP_DELAY_MS, intervalMs: WARMUP_INTERVAL_MS });
}
