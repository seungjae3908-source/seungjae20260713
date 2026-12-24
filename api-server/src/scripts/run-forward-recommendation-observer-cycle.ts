import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { MarketDataService } from '../services/market-data.service';
import { StockSignalScannerService } from '../services/stock-signal-scanner.service';
import { CryptoSignalScannerService } from '../services/crypto-signal-scanner.service';
import { CryptoPricePrecisionService } from '../services/scanner-crypto-price-precision.service';
import { rankScannerCandidates } from '../services/scanner-candidate-ranking.service';
import {
  readForwardObserverScannerQualityArtifact,
  selectForwardObserverScannerBacktests,
  type ForwardObserverScannerQualityArtifact,
} from '../services/forward-observer-scanner-quality-consumer.service';
import { withScannerCanonicalActions } from '../services/scanner-market-action.service';
import type { ScannerResponse, ScannerSignalCard } from '../services/scanner-signal.types';
import {
  buildForwardObservationProfitCalibration,
  forwardCalibrationIdentityKey,
  type ForwardRecommendationObservation,
} from '../services/forward-recommendation-observer.service';
import {
  evaluateForwardAdmissionPolicy,
  resolveApprovedCostTable,
} from '../services/forward-observation-admission-policy.service';
import { attachForwardObserverCanonicalMetadata } from '../services/forward-observer-canonical-metadata.service';
import type { SignalOutcomeBar } from '../services/signal-performance-learning.service';
import {
  createForwardObserverRuntimeState,
  runForwardRecommendationObserverCycle,
  validateForwardObserverRuntimeState,
  type ForwardObserverLane,
  type ForwardObserverRuntimeState,
} from '../services/forward-recommendation-observer-runtime.service';
import * as yahoo from '../providers/yahoo';
import type { YahooChartRequestOptions } from '../providers/yahoo';
import type { Candle, Quote, Timeframe } from '../sample/types';

const UPBIT_BASE = 'https://api.upbit.com';
const BITGET_BASE = 'https://api.bitget.com';
const BITGET_PRODUCT_TYPE = 'USDT-FUTURES';

function argument(name: string): string | null {
  const prefix = `--${name}=`;
  const direct = process.argv.find((item) => item.startsWith(prefix));
  if (direct) return direct.slice(prefix.length).trim();
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? String(process.argv[index + 1] ?? '').trim() : null;
}

function requiredArgument(name: string): string {
  const value = argument(name);
  if (!value) throw new Error(`FORWARD_OBSERVER_${name.toUpperCase().replace(/-/gu, '_')}_REQUIRED`);
  return value;
}

function finite(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function timestamp(value: Candle['time'] | number): string | null {
  if (typeof value === 'number') {
    const milliseconds = value < 10_000_000_000 ? value * 1000 : value;
    return Number.isFinite(milliseconds) ? new Date(milliseconds).toISOString() : null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

async function fetchJson<T>(url: string): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('FORWARD_OBSERVER_PUBLIC_PROVIDER_TIMEOUT')), 8_000);
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': 'forward-recommendation-observer/1.0' },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`PUBLIC_PROVIDER_HTTP_${response.status}`);
    return await response.json() as T;
  } finally {
    clearTimeout(timeout);
  }
}

function addSource(card: ScannerSignalCard, source: string): ScannerSignalCard {
  return { ...card, dataSources: [...new Set([...card.dataSources, source])] };
}

const FORWARD_OBSERVER_PUBLIC_STOCK_MEMBER_ID =
  'signal-intelligence-forward-observer-public-only';

async function withYahooPublicOnlyStockData<T>(operation: () => Promise<T>): Promise<T> {
  const mutable = MarketDataService as unknown as {
    getCandles(ticker: string, timeframe?: Timeframe, options?: YahooChartRequestOptions): Promise<Candle[]>;
    getCandlesMeta(
      ticker: string,
      timeframe?: Timeframe,
      options?: YahooChartRequestOptions,
    ): Promise<{
      candles: Candle[];
      provider: string;
      fetchedAt: string;
    }>;
    getQuote(ticker: string, options?: YahooChartRequestOptions): Promise<Quote>;
  };
  const originalCandles = mutable.getCandles;
  const originalCandlesMeta = mutable.getCandlesMeta;
  const originalQuote = mutable.getQuote;
  const originalPublicOnlyUniverse = process.env.SIGNAL_INTELLIGENCE_PUBLIC_ONLY_UNIVERSE;
  process.env.SIGNAL_INTELLIGENCE_PUBLIC_ONLY_UNIVERSE = 'true';
  // [2026-12-24] 스캐너가 넘기는 요청 옵션(purpose:'scanner'·exchange·signal)을 그대로 전달한다.
  // 이전에는 인자를 버려서 (1) 6초 스캐너 예산·구간 축소 대신 기본 2.8초·장기 구간으로 요청해
  // KR 8/10·US 16/19 종목이 YAHOO_CHART_BUDGET_EXCEEDED/timeout 으로 실패했고, (2) KR 거래소
  // 매핑(.KS/.KQ)이 사라져 잘못된 기호로 조회했으며, (3) 호출자 중단 신호가 전달되지 않았다.
  mutable.getCandles = async (ticker, timeframe = '1D', options = {}) => yahoo.getCandles(ticker, timeframe, options);
  mutable.getCandlesMeta = async (ticker, timeframe = '1D', options = {}) => ({
    candles: await yahoo.getCandles(ticker, timeframe, options),
    provider: 'yahoo',
    fetchedAt: new Date().toISOString(),
  });
  mutable.getQuote = async (ticker, options = {}) => await yahoo.getQuote(ticker, options) as Quote;
  try {
    return await operation();
  } finally {
    mutable.getCandles = originalCandles;
    mutable.getCandlesMeta = originalCandlesMeta;
    mutable.getQuote = originalQuote;
    if (originalPublicOnlyUniverse === undefined) {
      delete process.env.SIGNAL_INTELLIGENCE_PUBLIC_ONLY_UNIVERSE;
    } else {
      process.env.SIGNAL_INTELLIGENCE_PUBLIC_ONLY_UNIVERSE = originalPublicOnlyUniverse;
    }
  }
}

async function scanStockLane(
  lane: ForwardObserverLane,
  cursor: number,
  scannerQuality: ForwardObserverScannerQualityArtifact | null,
  researchCodeSha: string,
): Promise<ScannerResponse> {
  const market = lane.scannerMarket;
  if (market !== 'KR' && market !== 'US') throw new Error('STOCK_LANE_MARKET_INVALID');
  return await withYahooPublicOnlyStockData(async () => {
    const scanned = await StockSignalScannerService.scan({
      memberId: FORWARD_OBSERVER_PUBLIC_STOCK_MEMBER_ID,
      market,
      indicators: [],
      filters: { timeframe: lane.timeframe } as never,
      cursor,
      batchSize: lane.batchSize,
      strategyMode: 'swing',
      // [2026-12-24] 공개 스캐너 사이클은 브라우저 라우트가 아니므로 더 긴 예산을 요청한다
      // (스캐너 계약: scanBudgetMs 최대 60초). 기본값(10초)으로는 KR 20종목 페이지가
      // 유니버스·시세 배치·종목 조회를 마치기 전에 아이템이 중단되어 8/20만 완료되고
      // 9종목이 timeout 으로 실패했다(실측). 같은 페이지가 45초 예산에서는 20/20 완료.
      scanBudgetMs: 45_000,
    });
    const sourcedCards = scanned.cards.map((card) => addSource(card, 'yahoo-public'));
    if (!scannerQuality) {
      return withScannerCanonicalActions({
        ...scanned,
        cards: sourcedCards,
      });
    }
    const qualitySelection = selectForwardObserverScannerBacktests({
      artifact: scannerQuality,
      cards: sourcedCards,
      lane,
      researchCodeSha,
    });
    const ranking = rankScannerCandidates({
      cards: sourcedCards,
      market: scanned.market,
      strategy: 'swing',
      backtests: qualitySelection.backtests,
      limit: lane.batchSize,
    });
    return withScannerCanonicalActions({
      ...scanned,
      cards: ranking.cards,
      execution: {
        ...scanned.execution,
        hardFilterPassCount: ranking.diagnostics.hardFilterPassCount,
        hardFilterRejectedCount: ranking.diagnostics.hardFilterRejectedCount,
        softCandidateCount: ranking.diagnostics.softCandidateCount,
        finalDisplayedCount: ranking.diagnostics.finalDisplayedCount,
        sGradeCount: ranking.diagnostics.sGradeCount,
        aGradeCount: ranking.diagnostics.aGradeCount,
        bGradeCount: ranking.diagnostics.bGradeCount,
        backtestMissingCount: ranking.diagnostics.backtestMissingCount,
      },
    });
  });
}

async function scanCryptoLane(
  lane: ForwardObserverLane,
  cursor: number,
  scannerQuality: ForwardObserverScannerQualityArtifact | null,
  researchCodeSha: string,
): Promise<ScannerResponse> {
  const market = lane.scannerMarket;
  if (market !== 'spot' && market !== 'futures') throw new Error('CRYPTO_LANE_MARKET_INVALID');
  const scanned = await CryptoSignalScannerService.scan({
    memberId: 'forward-observer-public-only',
    market,
    strategyMode: 'swing',
    timeframe: lane.timeframe,
    condition: 'trend',
    cursor,
    batchSize: lane.batchSize,
  });
  const aligned = await CryptoPricePrecisionService.align(market, scanned);
  const qualitySelection = selectForwardObserverScannerBacktests({
    artifact: scannerQuality,
    cards: aligned.cards,
    lane,
    researchCodeSha,
  });
  const ranking = rankScannerCandidates({
    cards: aligned.cards,
    market: aligned.market,
    strategy: 'swing',
    backtests: qualitySelection.backtests,
    limit: 10,
  });
  // 리서치 런타임에는 스캐너 백테스트 품질 아티팩트가 없어 rankScannerCandidates가
  // 모든 카드를 B등급으로 낮춘다. 그러면 관찰자는 어떤 카드도 관찰 대상으로 승격하지
  // 못한다(SCANNER_GRADE_NOT_FORWARD_OBSERVABLE 100%). Paper 런타임의
  // normalizeRankedScannerResponse와 동일하게 스캐너가 이미 계산한 S/A 등급과
  // 강신호 상태는 보존한다.
  const scannerGrades = new Map<string, Pick<ScannerSignalCard, 'signalGrade' | 'strongSignalEligible' | 'signalState'>>();
  for (const card of aligned.cards) {
    if (card.signalId && (card.signalGrade === 'S' || card.signalGrade === 'A')) {
      scannerGrades.set(card.signalId, {
        signalGrade: card.signalGrade,
        strongSignalEligible: card.strongSignalEligible,
        signalState: card.signalState,
      });
    }
  }
  const rankedCards = ranking.cards
    .map((card) => {
      const preserved = card.signalId ? scannerGrades.get(card.signalId) : undefined;
      const restored = preserved != null && card.signalGrade !== preserved.signalGrade
        ? { ...card, ...preserved }
        : card;
      return restored.signalGrade === 'B'
        ? { ...restored, strongSignalEligible: false, signalState: 'CANDIDATE' as const }
        : restored;
    })
    .filter((card) => market === 'spot'
      ? card.direction === 'LONG'
      : card.direction === 'LONG' || card.direction === 'SHORT');
  return withScannerCanonicalActions({
    ...aligned,
    cards: rankedCards,
    execution: {
      ...aligned.execution,
      hardFilterPassCount: ranking.diagnostics.hardFilterPassCount,
      hardFilterRejectedCount: ranking.diagnostics.hardFilterRejectedCount,
      softCandidateCount: ranking.diagnostics.softCandidateCount,
      finalDisplayedCount: rankedCards.length,
      sGradeCount: rankedCards.filter((card) => card.signalGrade === 'S').length,
      aGradeCount: rankedCards.filter((card) => card.signalGrade === 'A').length,
      bGradeCount: rankedCards.filter((card) => card.signalGrade === 'B').length,
      backtestMissingCount: ranking.diagnostics.backtestMissingCount,
    },
  });
}

async function stockFutureBars(observation: ForwardRecommendationObservation): Promise<SignalOutcomeBar[]> {
  if (observation.identity.timeframe !== '60m') throw new Error('STOCK_FORWARD_TIMEFRAME_UNSUPPORTED');
  const candles = await yahoo.getCandles(observation.snapshot.symbol, '60m');
  return candles.flatMap((candle) => {
    const at = timestamp(candle.time);
    if (!at) return [];
    return [{ timestamp: at, high: candle.high, low: candle.low, close: candle.close }];
  });
}

type UpbitCandleRow = {
  timestamp?: unknown;
  high_price?: unknown;
  low_price?: unknown;
  trade_price?: unknown;
};
type BitgetEnvelope = { code?: unknown; data?: unknown[] };

async function cryptoFutureBars(observation: ForwardRecommendationObservation): Promise<SignalOutcomeBar[]> {
  const symbol = observation.snapshot.symbol.trim().toUpperCase();
  if (observation.identity.market === 'CRYPTO_SPOT') {
    const unit = observation.identity.timeframe === '4H'
      ? 240
      : observation.identity.timeframe === '60m'
        ? 60
        : null;
    if (unit == null) throw new Error('UPBIT_FORWARD_TIMEFRAME_UNSUPPORTED');
    const rows = await fetchJson<UpbitCandleRow[]>(
      `${UPBIT_BASE}/v1/candles/minutes/${unit}?market=${encodeURIComponent(`KRW-${symbol}`)}&count=200`,
    );
    return rows.flatMap((row) => {
      const at = finite(row.timestamp);
      const high = finite(row.high_price);
      const low = finite(row.low_price);
      const close = finite(row.trade_price);
      if (at == null || high == null || low == null || close == null || high <= 0 || low <= 0 || close <= 0) return [];
      return [{ timestamp: new Date(at).toISOString(), high, low, close }];
    });
  }
  if (observation.identity.timeframe !== '60m') throw new Error('BITGET_FORWARD_TIMEFRAME_UNSUPPORTED');
  const payload = await fetchJson<BitgetEnvelope>(
    `${BITGET_BASE}/api/v2/mix/market/candles?symbol=${encodeURIComponent(symbol)}&productType=${BITGET_PRODUCT_TYPE}&granularity=1H&limit=200`,
  );
  if (String(payload.code ?? '') !== '00000' || !Array.isArray(payload.data)) throw new Error('BITGET_PUBLIC_CANDLES_INVALID');
  return payload.data.flatMap((raw) => {
    if (!Array.isArray(raw)) return [];
    const at = finite(raw[0]);
    const high = finite(raw[2]);
    const low = finite(raw[3]);
    const close = finite(raw[4]);
    if (at == null || high == null || low == null || close == null || high <= 0 || low <= 0 || close <= 0) return [];
    return [{ timestamp: new Date(at).toISOString(), high, low, close }];
  });
}

async function readState(file: string | null, researchCodeSha: string): Promise<ForwardObserverRuntimeState> {
  if (!file) return createForwardObserverRuntimeState(researchCodeSha);
  const parsed = JSON.parse(await readFile(file, 'utf8')) as ForwardObserverRuntimeState;
  validateForwardObserverRuntimeState(parsed, researchCodeSha);
  return parsed;
}

async function main(): Promise<void> {
  const researchCodeSha = requiredArgument('research-sha').toLowerCase();
  const outputDir = path.resolve(requiredArgument('output-dir'));
  const scannerQualityRoot = argument('scanner-quality-root');
  const scannerQuality = scannerQualityRoot
    ? await readForwardObserverScannerQualityArtifact({
      artifactRoot: path.resolve(scannerQualityRoot),
      researchCodeSha,
    })
    : null;
  const stateInput = argument('state-input');
  const state = await readState(stateInput ? path.resolve(stateInput) : null, researchCodeSha);
  const result = await runForwardRecommendationObserverCycle({
    state,
    researchCodeSha,
    dependencies: {
      scanLane: async (lane, cursor) => {
        const response = lane.market === 'KR_STOCK' || lane.market === 'US_STOCK'
          ? await scanStockLane(lane, cursor, scannerQuality, researchCodeSha)
          : await scanCryptoLane(lane, cursor, scannerQuality, researchCodeSha);
        return attachForwardObserverCanonicalMetadata({ response, lane, researchCodeSha });
      },
      loadFutureBars: async (observation) => observation.identity.market === 'KR_STOCK' || observation.identity.market === 'US_STOCK'
        ? stockFutureBars(observation)
        : cryptoFutureBars(observation),
      now: () => new Date(),
    },
  });
  await mkdir(outputDir, { recursive: true });
  await writeFile(path.join(outputDir, 'state.json'), `${JSON.stringify(result.state, null, 2)}\n`, 'utf8');
  await writeFile(path.join(outputDir, 'summary.json'), `${JSON.stringify(result.summary, null, 2)}\n`, 'utf8');

  // Paper Profit Gate 보정 입력: 정산 관찰을 '정확히 같은 신원'끼리 묶어 표준 빌더로
  // 보정을 계산한다. 표본이 부족하면 빌더가 스스로 INSUFFICIENT_SAMPLE/NOT_EVIDENCED를
  // 반환하며, 어떤 보정값도 여기서 만들어내지 않는다.
  // [2026-12-24 대표 승인] 보정표본은 전략 파라미터 단위(strategyVersion·parameterHash·
  // 시장·시간봉·보유기간·방향)로 묶는다. 종목·배포 SHA 단위로 쪼개면 표본이 30에 닿지
  // 못해 보정이 영원히 준비되지 않았다. 관찰 1건의 신원(researchCodeSha 포함)은 그대로 남는다.
  const grouped = new Map<string, ForwardRecommendationObservation[]>();
  for (const observation of result.state.observations) {
    const key = forwardCalibrationIdentityKey(observation.identity);
    const rows = grouped.get(key);
    if (rows) rows.push(observation);
    else grouped.set(key, [observation]);
  }
  const calibrations: Record<string, ReturnType<typeof buildForwardObservationProfitCalibration>> = {};
  for (const [key, rows] of grouped) {
    calibrations[key] = buildForwardObservationProfitCalibration(
      rows,
      undefined,
      { identityScope: 'STRATEGY_PARAMETERS_POOL' },
    );
  }
  await writeFile(path.join(outputDir, 'profit-calibrations.json'), `${JSON.stringify({
    schemaVersion: 'forward-observer-profit-calibration-artifact-v1',
    researchCodeSha,
    generatedAt: result.summary.generatedAt,
    calibrations,
    safety: result.summary.safety,
  }, null, 2)}\n`, 'utf8');

  // [2026-12-24 대표 승인] 기록 기반 입장 정책: 누가 발송 승격이고 누가 관찰 전용인지
  // 정산 표본과 승인 비용표(roundTripBps)만으로 판정해 산출물로 남긴다.
  const costModel = resolveApprovedCostTable(argument('cost-model-root') ?? undefined);
  const admissionPolicy = evaluateForwardAdmissionPolicy({
    observations: result.state.observations,
    asOf: result.summary.generatedAt,
    costModel,
  });
  await writeFile(
    path.join(outputDir, 'admission-policy.json'),
    `${JSON.stringify(admissionPolicy, null, 2)}\n`,
    'utf8',
  );
  const policyCounts = admissionPolicy.entries.reduce<Record<string, number>>((acc, entry) => {
    acc[entry.status] = (acc[entry.status] ?? 0) + 1;
    return acc;
  }, {});
  process.stdout.write(`${JSON.stringify({
    ok: true,
    researchCodeSha,
    counts: result.summary.counts,
    coverage: result.summary.coverage,
    admissionPolicy: {
      statusCounts: policyCounts,
      costTableApproved: admissionPolicy.costModel.tableApproved,
      costTableSha256: admissionPolicy.costModel.tableSha256,
    },
    safety: result.summary.safety,
  })}\n`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'FORWARD_OBSERVER_CYCLE_FAILED');
  process.exitCode = 1;
});
