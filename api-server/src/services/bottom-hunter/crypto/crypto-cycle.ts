/**
 * Bottom Hunter CRYPTO ULTIMATE — 운영 사이클 오케스트레이터.
 *
 * 순서: (선택) 공개 데이터 수집 → 유동성 필터 → TYPE A/B 스캔 → 신호 원장 →
 *       모의매매 엔진(진입/청산) → 텔레그램(신호·청산, 기본 드라이런) → 일일 보고서 → 실행 이력.
 * - 동시 실행 방지: cycle.lock (O_EXCL 원자 생성, stale 회수).
 * - 네트워크 수집은 collect=true 일 때만 수행한다(조회 전용, API 키 없음).
 * - 실패해도 데이터·원장을 손상시키지 않는다(각 단계 오류를 runs.jsonl 에 기록).
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  CRYPTO_MARKET_CONFIG, CRYPTO_PARAMS_VERSION, CRYPTO_SPEC_VERSION,
  type CryptoMarket, type CryptoTimeframe,
} from './crypto-config';
import { readCryptoUniverse, resolveCryptoDataRoot, resolveCryptoStateDir } from './crypto-data';
import {
  collectCandlesForSymbols, collectDerivativesForSymbols, collectFlowsForSymbols,
  collectUniverseSnapshot, defaultFetchJson, type FetchJson,
} from './crypto-collector';
import { scanCryptoMarket, type CryptoSignalRecord, type CryptoScanSummary } from './crypto-scan';
import {
  advancePaperEngine, buildPaperSnapshot, readClosedTrades, readPaperConfig, readPaperState,
  type CryptoPaperClosedTrade, type CryptoPaperState,
} from './crypto-paper';
import {
  buildCryptoDailyReportText, cryptoDueReportDate, deliverCryptoSignal,
  sendCryptoDailyReport, type CryptoPaperContext, type CryptoTelegramSender,
} from './crypto-telegram';
import type { CryptoDeliveryOutcome, SendCryptoReportResult } from './crypto-telegram';

export const CRYPTO_CYCLE_VERSION = 'cu-cycle-v1';

export interface CryptoRunRecord {
  run_id: string;
  version: string;
  mode: string;
  at: string;
  at_kst: string;
  market: CryptoMarket;
  collect: boolean;
  dry_run: boolean;
  collectSummary?: Record<string, unknown>;
  scan?: { scanned: number; signalsCreated: number; dataIncomplete: number; byStrategy: CryptoScanSummary['byStrategy'] };
  paper?: ReturnType<typeof compactPaperResult>;
  deliveries?: CryptoDeliveryOutcome[];
  report?: SendCryptoReportResult | null;
  errors: string[];
  executionAuthority: 'NONE';
}

function kstIso(ms: number): string {
  return new Date(ms + 9 * 3600_000).toISOString().replace('Z', '+09:00');
}
function compactPaperResult(r: Awaited<ReturnType<typeof advancePaperEngine>>) {
  return {
    processedBars: r.processedBars, entriesFilled: r.entriesFilled, entriesPartial: r.entriesPartial,
    entriesUnfilled: r.entriesUnfilled, entriesRejected: r.entriesRejected,
    entriesBlocked: r.entriesBlocked.length, exits: r.exits.length, fundingEvents: r.fundingEvents,
    capitalMissing: r.capitalMissing, openPositions: r.openPositions,
  };
}

export function cryptoCycleLockPath(stateDir: string): string { return path.join(stateDir, 'cycle.lock'); }
export function cryptoRunsPath(stateDir: string): string { return path.join(stateDir, 'runs.jsonl'); }

export async function acquireCryptoLock(stateDir: string, runId: string, nowMs: number, staleMs = 30 * 60_000): Promise<{ ok: boolean; heldBy?: string }> {
  await fsp.mkdir(stateDir, { recursive: true });
  const lockPath = cryptoCycleLockPath(stateDir);
  const payload = JSON.stringify({ run_id: runId, started_at: nowMs, at_kst: kstIso(nowMs) }) + '\n';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await fsp.writeFile(lockPath, payload, { encoding: 'utf8', flag: 'wx' });
      return { ok: true };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return { ok: false, heldBy: 'LOCK_WRITE_FAILED' };
      try {
        const raw = await fsp.readFile(lockPath, 'utf8');
        const parsed = JSON.parse(raw) as { run_id?: string; started_at?: number };
        const age = nowMs - (parsed.started_at ?? 0);
        if (age < staleMs && age > -staleMs) return { ok: false, heldBy: parsed.run_id ?? 'unknown' };
        await fsp.unlink(lockPath).catch(() => undefined); // stale 회수
      } catch {
        // 손상/빈 잠금은 회수 대상
        await fsp.unlink(lockPath).catch(() => undefined);
      }
    }
  }
  return { ok: false, heldBy: 'LOCK_CONTENDED' };
}

export async function releaseCryptoLock(stateDir: string, runId: string): Promise<void> {
  const lockPath = cryptoCycleLockPath(stateDir);
  try {
    const raw = await fsp.readFile(lockPath, 'utf8');
    const parsed = JSON.parse(raw) as { run_id?: string };
    if (parsed.run_id === runId) await fsp.unlink(lockPath);
  } catch {
    // 이미 없음
  }
}

export function paperContextForSignal(input: {
  state: CryptoPaperState | null; configured: boolean; signal: CryptoSignalRecord; trades: readonly CryptoPaperClosedTrade[];
}): CryptoPaperContext {
  const { state, configured, signal } = input;
  if (!configured) return { status: 'NOT_CONFIGURED', note: '모의계좌 초기 자본 미설정(PAPER_CAPITAL_NOT_CONFIGURED)' };
  const trade = input.trades.find((t) => t.signal_id === signal.signal_id) ?? null;
  if (trade) return { status: 'CLOSED', note: `모의 청산 완료(${trade.exit_reason})`, trade };
  const position = state?.positions?.find((p) => p.signal_id === signal.signal_id) ?? null;
  if (position) {
    const u = position.side === 'LONG'
      ? (position.last_price - position.entry_price) * position.qty
      : (position.entry_price - position.last_price) * position.qty;
    return {
      status: 'OPEN', note: '모의 포지션 보유 중', position,
      unrealizedPnl: u, unrealizedPct: position.margin > 0 ? (u / position.margin) * 100 : null,
    };
  }
  const order = state?.pending?.find((o) => o.signal_id === signal.signal_id) ?? null;
  if (order) {
    if (order.status === 'PENDING') return { status: 'PENDING_ENTRY', note: '다음 확정 5m 봉 시가 진입 대기' };
    if (order.status === 'REJECTED' || order.status === 'UNFILLED') {
      return { status: 'REJECTED', note: `미진입: ${order.reject_reason ?? order.status}` };
    }
  }
  if (state?.processed_signal_ids?.includes(signal.signal_id)) {
    return { status: 'PENDING_ENTRY', note: '모의 주문 처리 대기' };
  }
  return { status: 'PENDING_ENTRY', note: '모의 주문 등록 예정' };
}

export interface CryptoTickOptions {
  market: CryptoMarket;
  nowMs?: number;
  dataRoot?: string;
  stateDir?: string;
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
  sender?: CryptoTelegramSender;
  resolveChatId?: (market: CryptoMarket) => string | null;
  collect?: boolean;
  fetchJson?: FetchJson;
  symbolsPerMarket?: number;
  flowSymbolsPerMarket?: number;
  candlePages?: Partial<Record<CryptoTimeframe, number>>;
  symbolLimit?: number;
  forceReport?: boolean;
  reportDate?: string;
}

export interface CryptoTickResult {
  runId: string;
  at: string;
  market: CryptoMarket;
  status: 'OK' | 'SKIPPED_LOCKED';
  heldBy?: string;
  collectSummary?: Record<string, unknown>;
  scan?: CryptoScanSummary;
  paper?: ReturnType<typeof compactPaperResult>;
  deliveries: CryptoDeliveryOutcome[];
  exitDeliveries: CryptoDeliveryOutcome[];
  report: SendCryptoReportResult | null;
  errors: string[];
  executionAuthority: 'NONE';
}

/** 한 시장 틱: collect(선택) → 스캔 → 모의매매 → 텔레그램 → 일일 보고서. */
export async function runCryptoMarketTick(options: CryptoTickOptions): Promise<CryptoTickResult> {
  const nowMs = options.nowMs ?? Date.now();
  const dataRoot = options.dataRoot ?? resolveCryptoDataRoot();
  const stateDir = options.stateDir ?? resolveCryptoStateDir();
  const dryRun = options.dryRun !== false;
  const env = options.env ?? process.env;
  const fetchJson = options.fetchJson ?? defaultFetchJson;
  const market = options.market;
  const runId = `cu-${nowMs}-${market.toLowerCase()}`;
  const errors: string[] = [];
  const deliveries: CryptoDeliveryOutcome[] = [];
  const exitDeliveries: CryptoDeliveryOutcome[] = [];
  const lock = await acquireCryptoLock(stateDir, runId, nowMs);
  if (!lock.ok) {
    return {
      runId, at: new Date(nowMs).toISOString(), market, status: 'SKIPPED_LOCKED', heldBy: lock.heldBy,
      deliveries, exitDeliveries, report: null, errors: [], executionAuthority: 'NONE',
    };
  }
  try {
    const run: CryptoRunRecord = {
      run_id: runId, version: CRYPTO_CYCLE_VERSION, mode: options.collect ? 'collect-scan-paper-report' : 'scan-paper-report',
      at: new Date(nowMs).toISOString(), at_kst: kstIso(nowMs), market, collect: options.collect === true, dry_run: dryRun,
      errors, executionAuthority: 'NONE',
    };
    const cfg = CRYPTO_MARKET_CONFIG[market];

    // 1) 수집(선택)
    let collectSummary: Record<string, unknown> | undefined;
    if (options.collect) {
      const ctx = { dataRoot, nowMs, fetchJson };
      const universeLimit = options.symbolLimit ?? CRYPTO_MARKET_CONFIG[market].maxUniverseSymbols;
      const first = await collectUniverseSnapshot(ctx, market, universeLimit);
      const candidates = first.snapshot.markets[market].entries
        .filter((e) => e.supportStatus === 'normal' || e.supportStatus === 'active')
        .filter((e) => !e.warningFlag && e.cautionFlags.length === 0)
        // 코인 전략은 승인된 암호화폐 계약(CRYPTO)만 대상으로 한다(RWA·스테이블코인 제외).
        .filter((e) => (e.contractClass ?? 'CRYPTO') === 'CRYPTO')
        .sort((a, b) => (b.turnover24hQuote ?? 0) - (a.turnover24hQuote ?? 0))
        .slice(0, options.symbolsPerMarket ?? 30);
      const symbols = candidates.map((e) => e.symbol);
      const timeframes: CryptoTimeframe[] = ['1D', '4H', '60m', '15m', '5m'];
      const pages = options.candlePages ?? { '1D': 2, '4H': 2, '60m': 2, '15m': 3, '5m': 2 };
      const candles = await collectCandlesForSymbols(ctx, market, symbols, timeframes, pages);
      const flowSymbols = symbols.slice(0, options.flowSymbolsPerMarket ?? 15);
      const flows = await collectFlowsForSymbols(ctx, market, flowSymbols, market === 'SPOT' ? 500 : 100);
      const derivatives = market === 'FUTURES'
        ? await collectDerivativesForSymbols(ctx, symbols)
        : { ok: 0, failed: [] };
      // 1D 캔들 확보 후 유동성 재평가(7일 평균 거래대금)
      const final = await collectUniverseSnapshot(ctx, market, universeLimit);
      collectSummary = {
        listedCount: final.listedCount,
        evaluated: final.snapshot.markets[market].evaluatedCount,
        unevaluated: final.snapshot.markets[market].unevaluatedCount ?? 0,
        unevaluatedReasons: final.snapshot.markets[market].unevaluatedReasons ?? {},
        contractClassCounts: final.snapshot.markets[market].contractClassCounts ?? {},
        strategyEligible: final.snapshot.markets[market].strategyEligibleCount ?? 0,
        passed: final.snapshot.markets[market].passedCount,
        excluded: final.snapshot.markets[market].excludedCount,
        quarantined: final.snapshot.markets[market].quarantinedCount,
        reasonCounts: final.snapshot.markets[market].reasonCounts,
        candleSymbols: symbols.length,
        candleOk: candles.ok, candleFailed: candles.failed.length,
        flowSymbols: flowSymbols.length, flowOk: flows.ok, flowFailed: flows.failed.length,
        fullFlowBars: flows.fullBars, partialFlowBars: flows.partialBars,
        derivativesOk: derivatives.ok, derivativesFailed: derivatives.failed.length,
        maxUniverseSymbols: cfg.maxUniverseSymbols,
        universeLimit,
      };
      if (candles.failed.length) errors.push(`CANDLE_COLLECT_FAILED:${candles.failed.length}`);
      if (flows.failed.length) errors.push(`FLOW_COLLECT_FAILED:${flows.failed.length}`);
      if (derivatives.failed.length) errors.push(`DERIVATIVES_COLLECT_FAILED:${derivatives.failed.length}`);
    }
    run.collectSummary = collectSummary;

    // 2) 스캔(TYPE A/B 독립)
    const scan = await scanCryptoMarket({
      market, nowMs, dataRoot, stateDir, persist: true, symbolLimit: options.symbolLimit,
    });
    run.scan = {
      scanned: scan.scanned, signalsCreated: scan.signalsCreated, dataIncomplete: scan.dataIncomplete,
      byStrategy: scan.byStrategy,
    };
    if (scan.errors.length) errors.push(`SCAN_ERRORS:${scan.errors.length}`);

    // 3) 모의매매 엔진(신규 신호 진입 + 확정 5m 봉 청산 처리)
    const paperResult = await advancePaperEngine({
      stateDir, dataRoot, nowMs, pendingSignals: scan.signals,
    });
    run.paper = compactPaperResult(paperResult);

    // 4) 텔레그램 신호 발송(기본 드라이런)
    const config = await readPaperConfig(stateDir);
    const state = await readPaperState(stateDir);
    const { trades } = await readClosedTrades(stateDir);
    for (const signal of scan.signals) {
      const paper = paperContextForSignal({
        state, configured: Boolean(config?.markets?.[market]), signal, trades,
      });
      const outcome = await deliverCryptoSignal(signal, {
        stateDir, nowMs, dryRun, env, sender: options.sender, resolveChatId: options.resolveChatId,
        paper,
      });
      deliveries.push(outcome);
    }
    // 5) 청산 알림
    for (const trade of paperResult.exits) {
      const exitRef = { market, symbol: trade.symbol, signal_id: trade.signal_id } as CryptoSignalRecord;
      const outcome = await deliverCryptoSignal(exitRef, {
        stateDir, nowMs, dryRun, env, sender: options.sender, resolveChatId: options.resolveChatId,
        kind: 'CRYPTO_EXIT',
        title: `[Bottom Hunter CRYPTO · 모의 청산] ${market} ${trade.symbol} ${trade.strategy_type}`,
        text: [
          `전략 유형: ${trade.strategy_type === 'TYPE_A' ? 'TYPE A · 바닥 반전형' : 'TYPE B · 눌림목 돌파형'}`,
          `거래쌍: ${trade.symbol} (${trade.name}) · 시장 ${CRYPTO_MARKET_CONFIG[market].label}`,
          `모의 청산: ${trade.exit_reason}`,
          `진입 ${trade.entry_price} (${new Date(trade.entry_time).toISOString()}) → 청산 ${trade.exit_price} (${new Date(trade.exit_time).toISOString()})`,
          `수량 ${trade.qty} · 레버리지 ${trade.leverage}x · 보유 ${trade.holding_minutes}분`,
          `순손익: ${trade.net_pnl} KRW (마진 대비 ${trade.return_on_margin.toFixed(2)}%) · 수수료 ${(trade.fee_entry + trade.fee_exit).toFixed(2)} · 펀딩 ${trade.funding.toFixed(2)} · 슬리피지 ${trade.slippage_cost.toFixed(2)}`,
          `MFE ${trade.mfe_pct}% · MAE ${trade.mae_pct}%`,
          `신호 ID: ${trade.signal_id}`,
          '※ 모의매매 결과이며 실거래 수익성을 보장하지 않습니다. 주문 권한 없음(executionAuthority=NONE).',
        ].join('\n'),
      });
      exitDeliveries.push(outcome);
    }
    run.deliveries = [...deliveries, ...exitDeliveries];

    // 6) 일일 보고서(시장별 1일 1회, 기본 드라이런)
    const reportDate = options.reportDate ?? cryptoDueReportDate(nowMs);
    const report = await sendCryptoDailyReport({
      market, stateDir, nowMs, dryRun, env, sender: options.sender, resolveChatId: options.resolveChatId,
      reportDate, force: options.forceReport,
    });
    run.report = report;

    await fsp.mkdir(stateDir, { recursive: true });
    await fsp.appendFile(path.join(stateDir, 'runs.jsonl'), `${JSON.stringify(run)}\n`, 'utf8');

    return {
      runId, at: run.at, market, status: 'OK', collectSummary, scan, paper: run.paper,
      deliveries, exitDeliveries, report, errors, executionAuthority: 'NONE',
    };
  } finally {
    await releaseCryptoLock(stateDir, runId);
  }
}

export interface CryptoOverviewResult {
  generatedAt: string;
  specVersion: string;
  paramsVersion: string;
  markets: Record<CryptoMarket, {
    universe: { listedCount: number; evaluatedCount: number; passedCount: number; excludedCount: number; quarantinedCount: number; missingDataCount: number; reasonCounts: Record<string, number> } | null;
    passes: { symbol: string; name: string; turnover24hQuote: number | null; spreadBps: number | null; estBuySlippageBps: number | null }[];
    signals: { total: number; today: number; byStrategy: Record<string, number> };
    lastScanAt: string | null;
    paper: ReturnType<typeof buildPaperSnapshot>['accounts'][CryptoMarket];
    openPositions: number;
    closedTrades: number;
  }>;
  recentSignals: CryptoSignalRecord[];
  paper: ReturnType<typeof buildPaperSnapshot>;
  reportDueDate: string;
}

/** 운영 화면용 통합 개요(파일에서 재현, 네트워크 호출 없음). */
export async function buildCryptoOverview(options: { stateDir?: string; dataRoot?: string; nowMs?: number } = {}): Promise<CryptoOverviewResult> {
  const nowMs = options.nowMs ?? Date.now();
  const stateDir = options.stateDir ?? resolveCryptoStateDir();
  const dataRoot = options.dataRoot ?? resolveCryptoDataRoot();
  const universe = await readCryptoUniverse(dataRoot);
  const { records: signals } = await (await import('./crypto-scan')).readCryptoSignals(stateDir);
  const state = await readPaperState(stateDir);
  const config = await readPaperConfig(stateDir);
  const { trades } = await readClosedTrades(stateDir);
  const snapshot = buildPaperSnapshot(state, config);
  const runs = await import('./crypto-data').then((m) => m.readJsonlRecords<CryptoRunRecord>(path.join(stateDir, 'runs.jsonl')));
  const dayStart = Math.floor(nowMs / 86_400_000) * 86_400_000;
  const markets = {} as CryptoOverviewResult['markets'];
  for (const market of ['SPOT', 'FUTURES'] as CryptoMarket[]) {
    const snap = universe?.markets?.[market] ?? null;
    const marketSignals = signals.filter((s) => s.market === market);
    const byStrategy: Record<string, number> = { TYPE_A: 0, TYPE_B: 0 };
    for (const s of marketSignals) byStrategy[s.strategy_type] = (byStrategy[s.strategy_type] ?? 0) + 1;
    const lastRun = runs.records.filter((r) => r.market === market).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0] ?? null;
    markets[market] = {
      universe: snap ? {
        listedCount: snap.listedCount, evaluatedCount: snap.evaluatedCount, passedCount: snap.passedCount,
        excludedCount: snap.excludedCount, quarantinedCount: snap.quarantinedCount,
        missingDataCount: snap.missingDataCount, reasonCounts: snap.reasonCounts,
      } : null,
      passes: (snap?.entries ?? []).filter((e) => e.liquidity?.status === 'PASS').slice(0, 40).map((e) => ({
        symbol: e.symbol, name: e.name, turnover24hQuote: e.turnover24hQuote, spreadBps: e.spreadBps,
        estBuySlippageBps: e.estBuySlippageBps,
      })),
      signals: {
        total: marketSignals.length,
        today: marketSignals.filter((s) => Date.parse(s.detected_at) >= dayStart).length,
        byStrategy,
      },
      lastScanAt: lastRun?.at ?? null,
      paper: snapshot.accounts[market],
      openPositions: snapshot.positions.filter((p) => p.market === market).length,
      closedTrades: trades.filter((t) => t.market === market).length,
    };
  }
  return {
    generatedAt: new Date(nowMs).toISOString(),
    specVersion: CRYPTO_SPEC_VERSION, paramsVersion: CRYPTO_PARAMS_VERSION,
    markets,
    recentSignals: signals.slice(-30).reverse(),
    paper: snapshot,
    reportDueDate: cryptoDueReportDate(nowMs),
  };
}

/** daily 보고서 미리보기(발송 없음). */
export async function previewCryptoReport(options: { market: CryptoMarket; reportDate?: string; stateDir?: string; nowMs?: number }): Promise<{ reportId: string; text: string }> {
  const nowMs = options.nowMs ?? Date.now();
  const reportDate = options.reportDate ?? cryptoDueReportDate(nowMs);
  const stateDir = options.stateDir ?? resolveCryptoStateDir();
  const { text, reportId } = await buildCryptoDailyReportText({ market: options.market, reportDate, stateDir, nowMs });
  return { reportId, text };
}


