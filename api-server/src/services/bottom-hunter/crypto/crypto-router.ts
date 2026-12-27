/**
 * Bottom Hunter CRYPTO ULTIMATE — 라우터(/api/bottom-hunter/crypto/*).
 *
 * - 조회 + 드라이런/승인된 실행만. 주문·취소·정정·이체·출금 경로 없음(executionAuthority=NONE).
 * - 실발송·실사이클은 dryRun:false + confirm:true 를 본문에 명시해야 한다. 기본은 드라이런.
 * - chat_id 원문은 응답에 포함하지 않는다.
 */
import { Router } from 'express';
import {
  CRYPTO_LIQUIDITY_CONFIG_VERSION, CRYPTO_MARKET_CONFIG, CRYPTO_MARKETS, CRYPTO_PAPER_CONFIG,
  CRYPTO_PARAMS_VERSION, CRYPTO_PERIOD_SPLITS, CRYPTO_RISK_GATE, CRYPTO_SPEC_VERSION,
  CRYPTO_STRATEGY_PARAMS, CRYPTO_STRATEGY_TYPES,
  type CryptoMarket,
} from './crypto-config';
import { readCryptoUniverse, readJsonlRecords, resolveCryptoDataRoot, resolveCryptoStateDir } from './crypto-data';
import { readCryptoSignals } from './crypto-scan';
import {
  buildPaperSnapshot, readClosedTrades, readPaperConfig, readPaperState, setPaperCapital,
  PAPER_CAPITAL_CONFIRMATION,
} from './crypto-paper';
import { buildPerformanceReport } from './crypto-performance';
import { buildLaneReport, PAPER_LANE_PARAMS, PAPER_LANE_PARAMS_VERSION } from './crypto-paper-lanes';
import {
  buildCryptoOverview, previewCryptoReport, runCryptoMarketTick,
} from './crypto-cycle';
import {
  cryptoDeliveriesPath, cryptoReportsPath, sendCryptoDailyReport, cryptoTelegramEnabled,
} from './crypto-telegram';
import { resolveLaneChatId } from '../telegram-market';
import type { LaneId } from '../config';

export const cryptoRouter = Router();
cryptoRouter.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

function parseMarket(raw: unknown): CryptoMarket | null {
  const value = String(raw ?? '').toUpperCase();
  return value === 'SPOT' || value === 'FUTURES' ? value : null;
}

cryptoRouter.get('/lanes', async (_req, res) => {
  try {
    const report = await buildLaneReport({ stateDir: resolveCryptoStateDir() });
    res.json({
      ok: true, executionAuthority: 'NONE',
      paramsVersion: PAPER_LANE_PARAMS_VERSION, params: PAPER_LANE_PARAMS,
      ...report,
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'CRYPTO_LANES_FAILED', message: (error as Error).message });
  }
});

cryptoRouter.get('/config', (_req, res) => {
  res.json({
    ok: true, executionAuthority: 'NONE',
    specVersion: CRYPTO_SPEC_VERSION, paramsVersion: CRYPTO_PARAMS_VERSION,
    liquidityConfigVersion: CRYPTO_LIQUIDITY_CONFIG_VERSION,
    riskGate: CRYPTO_RISK_GATE, paper: CRYPTO_PAPER_CONFIG,
    markets: Object.fromEntries(CRYPTO_MARKETS.map((m) => [m, {
      label: CRYPTO_MARKET_CONFIG[m].label, venue: CRYPTO_MARKET_CONFIG[m].venue,
      liquidity: CRYPTO_MARKET_CONFIG[m].liquidity,
      takerFeeRate: CRYPTO_MARKET_CONFIG[m].takerFeeRate,
      flowSource: CRYPTO_MARKET_CONFIG[m].flowSource,
      derivativeRequired: CRYPTO_MARKET_CONFIG[m].derivativeRequired,
    }])),
    strategies: Object.fromEntries(CRYPTO_STRATEGY_TYPES.map((s) => [s, {
      version: CRYPTO_STRATEGY_PARAMS[s].version, label: CRYPTO_STRATEGY_PARAMS[s].label,
      minConfirms: CRYPTO_STRATEGY_PARAMS[s].minConfirms, exit: CRYPTO_STRATEGY_PARAMS[s].exit,
      weights: CRYPTO_STRATEGY_PARAMS[s].weights,
    }])),
    periodSplits: CRYPTO_PERIOD_SPLITS,
    periodSplitsStatus: Object.values(CRYPTO_PERIOD_SPLITS).some((v) => v !== null) ? 'REGISTERED' : 'NOT_REGISTERED',
  });
});

cryptoRouter.get('/overview', async (_req, res) => {
  try {
    const overview = await buildCryptoOverview();
    const rooms = Object.fromEntries(CRYPTO_MARKETS.map((m) => [m, {
      room: m === 'SPOT' ? 'CRYPTO_SPOT_ROOM' : 'CRYPTO_FUTURES_ROOM',
      configured: Boolean(resolveLaneChatId(m as LaneId)), chatIdExposed: false,
    }]));
    res.json({
      ok: true, executionAuthority: 'NONE',
      telegramEnabled: cryptoTelegramEnabled(process.env), rooms,
      ...overview,
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'CRYPTO_OVERVIEW_FAILED', message: (error as Error).message });
  }
});

cryptoRouter.get('/signals', async (req, res) => {
  try {
    const stateDir = resolveCryptoStateDir();
    const market = req.query.market ? parseMarket(req.query.market) : null;
    const strategy = req.query.strategy ? String(req.query.strategy).toUpperCase() : null;
    const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 50) || 50));
    const { records, corruptLines } = await readCryptoSignals(stateDir);
    let filtered = records;
    if (market) filtered = filtered.filter((s) => s.market === market);
    if (strategy) filtered = filtered.filter((s) => s.strategy_type === strategy);
    res.json({
      ok: true, executionAuthority: 'NONE',
      total: filtered.length, corruptLines,
      signals: filtered.slice(-limit).reverse(),
      note: 'TYPE A 와 TYPE B 는 신호 ID·점수·버전이 분리되어 있으며 합산하지 않습니다.',
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'CRYPTO_SIGNALS_FAILED', message: (error as Error).message });
  }
});

cryptoRouter.get('/universe', async (req, res) => {
  try {
    const dataRoot = resolveCryptoDataRoot();
    const snapshot = await readCryptoUniverse(dataRoot);
    const market = req.query.market ? parseMarket(req.query.market) : null;
    const markets = market ? [market] : CRYPTO_MARKETS;
    res.json({
      ok: true, executionAuthority: 'NONE',
      generatedAt: snapshot?.generatedAt ?? null, paramsVersion: snapshot?.paramsVersion ?? CRYPTO_PARAMS_VERSION,
      markets: Object.fromEntries(markets.map((m) => {
        const snap = snapshot?.markets?.[m] ?? null;
        return [m, snap ? {
          listedCount: snap.listedCount, evaluatedCount: snap.evaluatedCount,
          passedCount: snap.passedCount, excludedCount: snap.excludedCount,
          quarantinedCount: snap.quarantinedCount, missingDataCount: snap.missingDataCount,
          reasonCounts: snap.reasonCounts,
          entries: snap.entries.map((e) => ({
            symbol: e.symbol, name: e.name, status: e.liquidity.status, reasons: e.liquidity.reasons,
            turnover24hQuote: e.turnover24hQuote, spreadBps: e.spreadBps, bidDepthQuote: e.bidDepthQuote,
            askDepthQuote: e.askDepthQuote, estBuySlippageBps: e.estBuySlippageBps,
            estBuyFillRatio: e.estBuyFillRatio, snapshotAt: e.snapshotAt, supportStatus: e.supportStatus,
            warningFlag: e.warningFlag, cautionFlags: e.cautionFlags,
          })),
        } : null];
      })),
      note: '유동성 필터 결과는 버전 고정된 임계치로 평가된 것이며, 호가 스냅샷 시점 기준입니다.',
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'CRYPTO_UNIVERSE_FAILED', message: (error as Error).message });
  }
});

cryptoRouter.get('/paper', async (_req, res) => {
  try {
    const stateDir = resolveCryptoStateDir();
    const state = await readPaperState(stateDir);
    const config = await readPaperConfig(stateDir);
    const snapshot = buildPaperSnapshot(state, config);
    res.json({
      ok: true, paperOnly: true,
      note: '모의계좌입니다. 실제 계좌·거래소 주문과 완전히 분리되어 있습니다(실거래 권한 없음).',
      ...snapshot,
      executionAuthority: 'NONE',
      cooldownUntil: state?.cooldown_until ?? {},
      lastProcessedBar: state?.last_processed_bar ?? {},
      capitalConfigured: {
        SPOT: Boolean(config?.markets?.SPOT), FUTURES: Boolean(config?.markets?.FUTURES),
      },
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'CRYPTO_PAPER_FAILED', message: (error as Error).message });
  }
});

cryptoRouter.get('/trades', async (req, res) => {
  try {
    const stateDir = resolveCryptoStateDir();
    const market = req.query.market ? parseMarket(req.query.market) : null;
    const strategy = req.query.strategy ? String(req.query.strategy).toUpperCase() : null;
    const limit = Math.min(500, Math.max(1, Number(req.query.limit ?? 100) || 100));
    const { trades, corruptLines } = await readClosedTrades(stateDir);
    let filtered = trades;
    if (market) filtered = filtered.filter((t) => t.market === market);
    if (strategy) filtered = filtered.filter((t) => t.strategy_type === strategy);
    res.json({
      ok: true, executionAuthority: 'NONE', total: filtered.length, corruptLines,
      trades: filtered.slice(-limit).reverse(),
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'CRYPTO_TRADES_FAILED', message: (error as Error).message });
  }
});

cryptoRouter.get('/performance', async (req, res) => {
  try {
    const stateDir = resolveCryptoStateDir();
    const market = req.query.market ? parseMarket(req.query.market) : null;
    const { trades } = await readClosedTrades(stateDir);
    const state = await readPaperState(stateDir);
    const config = await readPaperConfig(stateDir);
    const initialCapital: Partial<Record<CryptoMarket, number | null>> = {
      SPOT: state?.accounts?.SPOT?.initial_capital ?? config?.markets?.SPOT?.initial_capital ?? null,
      FUTURES: state?.accounts?.FUTURES?.initial_capital ?? config?.markets?.FUTURES?.initial_capital ?? null,
    };
    const report = buildPerformanceReport({ trades, nowMs: Date.now(), initialCapital });
    res.json({
      ok: true, executionAuthority: 'NONE',
      ...report,
      ...(market ? { filteredMarket: market, marketsIncluded: [market] } : {}),
      note: 'TYPE A 와 TYPE B 성과는 합산하지 않습니다. 표본이 적으면 UNKNOWN/잠정치로 표시됩니다. 모두 모의매매 기준이며 실거래 수익성을 보장하지 않습니다.',
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'CRYPTO_PERFORMANCE_FAILED', message: (error as Error).message });
  }
});

cryptoRouter.get('/completeness', async (_req, res) => {
  try {
    const stateDir = resolveCryptoStateDir();
    const dataRoot = resolveCryptoDataRoot();
    const incomplete = await readJsonlRecords<{ at: string; market: CryptoMarket; dataIncomplete: number; symbols: { symbol: string; missing: string[] }[] }>(
      `${stateDir}/incomplete.jsonl`,
    );
    const runs = await readJsonlRecords<{ at: string; market: CryptoMarket; errors?: string[]; scan?: { dataIncomplete: number } }>(`${stateDir}/runs.jsonl`);
    const universe = await readCryptoUniverse(dataRoot);
    res.json({
      ok: true, executionAuthority: 'NONE',
      latestIncomplete: incomplete.records.slice(-2).reverse(),
      corrupt: incomplete.corruptLines,
      runs: runs.records.slice(-20).reverse().map((r) => ({
        at: r.at, market: r.market, dataIncomplete: r.scan?.dataIncomplete ?? null, errors: r.errors ?? [],
      })),
      universeMissing: Object.fromEntries(CRYPTO_MARKETS.map((m) => [m, universe?.markets?.[m]?.missingDataCount ?? null])),
      liquidationData: 'UNKNOWN — Bitget 공개 REST 는 청산 데이터를 제공하지 않음(0 아님)',
      note: 'DATA_INCOMPLETE 는 신호 차단 사유이며 모의매매 진입도 차단됩니다.',
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'CRYPTO_COMPLETENESS_FAILED', message: (error as Error).message });
  }
});

cryptoRouter.get('/telegram', async (_req, res) => {
  try {
    const stateDir = resolveCryptoStateDir();
    const deliveries = await readJsonlRecords<{ market: CryptoMarket; kind: string; status: string; attempted_at: number; error_code: string | null; signal_id: string | null; report_date?: string }>(cryptoDeliveriesPath(stateDir));
    const reports = await readJsonlRecords<{ report_id: string; market: CryptoMarket; report_date: string; status: string; generated_at: number; error_code: string | null }>(cryptoReportsPath(stateDir));
    res.json({
      ok: true, executionAuthority: 'NONE',
      enabled: cryptoTelegramEnabled(process.env),
      rooms: Object.fromEntries(CRYPTO_MARKETS.map((m) => [m, {
        room: m === 'SPOT' ? 'CRYPTO_SPOT_ROOM' : 'CRYPTO_FUTURES_ROOM',
        configured: Boolean(resolveLaneChatId(m as LaneId)), chatIdExposed: false,
      }])),
      deliveries: deliveries.records.slice(-50).reverse(),
      deliveriesCorrupt: deliveries.corruptLines,
      reports: reports.records.slice(-20).reverse(),
      note: 'chat_id 원문은 응답에 포함하지 않습니다. 발송 기록은 deliveries.jsonl / reports.jsonl 에 영구 보존됩니다.',
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'CRYPTO_TELEGRAM_FAILED', message: (error as Error).message });
  }
});

cryptoRouter.get('/report/preview', async (req, res) => {
  try {
    const market = parseMarket(req.query.market);
    if (!market) { res.status(400).json({ ok: false, error: 'INVALID_MARKET' }); return; }
    const date = req.query.date ? String(req.query.date) : undefined;
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) { res.status(400).json({ ok: false, error: 'INVALID_DATE' }); return; }
    const preview = await previewCryptoReport({ market, reportDate: date });
    res.json({ ok: true, executionAuthority: 'NONE', ...preview, sent: false });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'CRYPTO_REPORT_PREVIEW_FAILED', message: (error as Error).message });
  }
});

cryptoRouter.post('/report/send', async (req, res) => {
  try {
    const market = parseMarket(req.body?.market);
    if (!market) { res.status(400).json({ ok: false, error: 'INVALID_MARKET' }); return; }
    const dryRun = req.body?.dryRun !== false;
    if (!dryRun && req.body?.confirm !== true) {
      res.status(400).json({ ok: false, error: 'CONFIRM_REQUIRED', message: '실제 발송은 confirm:true 가 필요합니다.' });
      return;
    }
    const date = req.body?.reportDate ? String(req.body.reportDate) : undefined;
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) { res.status(400).json({ ok: false, error: 'INVALID_DATE' }); return; }
    const result = await sendCryptoDailyReport({
      market, stateDir: resolveCryptoStateDir(), nowMs: Date.now(), dryRun, reportDate: date,
      force: req.body?.force === true,
    });
    res.json({ ok: true, executionAuthority: 'NONE', ...result });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'CRYPTO_REPORT_SEND_FAILED', message: (error as Error).message });
  }
});

cryptoRouter.post('/cycle', async (req, res) => {
  try {
    const market = parseMarket(req.body?.market);
    if (!market) { res.status(400).json({ ok: false, error: 'INVALID_MARKET' }); return; }
    const dryRun = req.body?.dryRun !== false;
    if (!dryRun && req.body?.confirm !== true) {
      res.status(400).json({ ok: false, error: 'CONFIRM_REQUIRED', message: '실제 실행은 confirm:true 가 필요합니다.' });
      return;
    }
    const tick = await runCryptoMarketTick({
      market, nowMs: Date.now(), dryRun,
      collect: false, // API 경로에서는 네트워크 수집을 수행하지 않는다(수집은 CLI/스케줄러).
      symbolLimit: Number.isFinite(Number(req.body?.symbolLimit)) ? Number(req.body.symbolLimit) : undefined,
      forceReport: req.body?.forceReport === true,
    });
    res.json({ ok: true, ...tick, executionAuthority: 'NONE' });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'CRYPTO_CYCLE_FAILED', message: (error as Error).message });
  }
});

cryptoRouter.post('/paper/capital', async (req, res) => {
  try {
    const market = parseMarket(req.body?.market);
    if (!market) { res.status(400).json({ ok: false, error: 'INVALID_MARKET' }); return; }
    if (req.body?.confirm !== PAPER_CAPITAL_CONFIRMATION) {
      res.status(400).json({ ok: false, error: 'CONFIRM_REQUIRED', confirmation: PAPER_CAPITAL_CONFIRMATION });
      return;
    }
    const initialCapital = Number(req.body?.initialCapital);
    if (!Number.isFinite(initialCapital) || initialCapital <= 0) { res.status(400).json({ ok: false, error: 'INVALID_CAPITAL' }); return; }
    const config = await setPaperCapital({
      stateDir: resolveCryptoStateDir(), market, initialCapital,
      capitalSource: String(req.body?.capitalSource ?? 'operator-api-setting').slice(0, 120),
      configuredBy: String(req.body?.configuredBy ?? 'operator').slice(0, 60),
      confirm: PAPER_CAPITAL_CONFIRMATION, nowMs: Date.now(),
    });
    res.json({ ok: true, executionAuthority: 'NONE', config });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'CRYPTO_PAPER_CAPITAL_FAILED', message: (error as Error).message });
  }
});
