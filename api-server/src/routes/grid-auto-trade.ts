import { Router, type IRouter, type Response } from 'express';
import {
  cancelFuturesWebGridPendingOrders,
  emergencyStopFuturesWebGrid,
  liveExecutorFromEnv,
  readBitgetExchangeSnapshot,
  readBitgetWebGridMarket,
  readWebGridRuntimeState,
  readWebGridStatus,
  runWebGridAnalysisOnDemand,
  setFuturesWebGridPaused,
  syncFuturesWebGridProtectionOrders,
  type WebGridExchangeSnapshot,
} from '../services/futures-web-grid-runtime.service';
import {
  appendManualTrade,
  readEngineConfig,
  readEngineState,
  readManualPositions,
  readManualTrades,
  readSessionState,
  readTrades,
  writeEngineConfig,
  writeManualPositions,
  type WebGridManualPosition,
  type WebGridManualTrade,
} from '../services/futures-web-grid-store';
import { DEFAULT_WEB_GRID_CONFIG } from '../services/futures-web-grid-engine';
import { readWebGridLearningRecords, readWebGridPolicyChanges, summarizeWebGridLearning } from '../services/futures-web-grid-learning.service';
import { deriveWebGridChartCalibration, readWebGridChartPolicyChanges } from '../services/futures-web-grid-chart-learning.service';
import { deriveWebGridSignalSearchCalibration, readWebGridSignalSearchPolicyChanges } from '../services/futures-web-grid-signal-search-learning.service';
import { validateFourMarketWalkForward, type WalkForwardOptions } from '../services/four-market-strategy-validation.service';
import {
  collectFourMarketValidationTrades,
  writeFourMarketValidationReport,
} from '../services/four-market-strategy-validation-source.service';
import { webGridDataDir } from '../services/futures-web-grid-store';
import { notifyWebGridTradesWithBacklog } from '../services/futures-web-grid-telegram.service';
import { readKrwPerUsdt } from '../services/crypto-auto-pilot.service';
import { hasCapability } from '../../../packages/member-access/src/index.js';

const GRID_CAPITAL_MIN_KRW = 10_000;
const GRID_CAPITAL_STEP_KRW = 10_000;
// 관리자는 1만원 단위로 제한 없음(사실상 상한 1조), 회원은 총 운영금액 50만원 상한.
const GRID_CAPITAL_ADMIN_MAX_KRW = 1_000_000_000_000;
const GRID_CAPITAL_MEMBER_MAX_KRW = 500_000;

/**
 * 코인선물 거미줄 자동매매 API — 상태 조회 · 최근 체결 · 일시정지/재개 · 긴급정지.
 *
 * 원칙:
 *  - 상태를 못 읽으면 0 대체 없이 그대로 오류를 돌려준다.
 *  - 모든 쓰기(일시정지·긴급정지)는 서버 저장소(engine_state/positions)에 남는다.
 */

const router: IRouter = Router();

function fail(res: Response, error: unknown) {
  return res.status(500).json({
    ok: false,
    error: 'GRID_AUTO_TRADE_ERROR',
    message: error instanceof Error ? error.message : '거미줄 자동매매 처리 중 오류가 발생했습니다.',
  });
}

// 학습 데이터(1단계) 조회 — 축적된 진입·청산 스냅샷 요약과 최근 기록.
router.get('/learning', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  try {
    const records = readWebGridLearningRecords();
    const summary = summarizeWebGridLearning(records);
    const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 50) || 50));
    // 학습 기준 변경 이력(최신순) — 기준이 언제·왜 바뀌었는지 조회용.
    const policyChanges = readWebGridPolicyChanges().slice(-30).reverse();
    // 차트 학습(표시·판정 가중/필터 캘리브레이션) — 같은 학습 원장, live 기준·paper shadow.
    const chartCalibration = deriveWebGridChartCalibration(records);
    const chartPolicyChanges = readWebGridChartPolicyChanges().slice(-30).reverse();
    // 신호검색기 학습(후보 랭킹·점수 구간 보정) — 같은 학습 원장, live 기준·paper shadow.
    const signalSearchCalibration = deriveWebGridSignalSearchCalibration(records);
    const signalSearchPolicyChanges = readWebGridSignalSearchPolicyChanges().slice(-30).reverse();
    return res.json({
      ok: true, summary, policyChanges, chartCalibration, chartPolicyChanges,
      signalSearchCalibration, signalSearchPolicyChanges, recent: records.slice(-limit).reverse(),
    });
  } catch (error) {
    return fail(res, error);
  }
});

/**
 * 4시장 공통 워크포워드 검증(로드맵 4번) — 시장별 원장에서 비용 반영 순손익만 모아
 * 시간순 훈련/검증 폴드로 판정한다. 판정 결과는 참고·승격 후보 표시일 뿐 실행 권한이 없다.
 */
router.get('/strategy-validation', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  try {
    const bounded = (value: unknown, min: number, max: number, fallback: number) => {
      const n = Number(value);
      return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
    };
    const options: WalkForwardOptions = {
      minTrades: Math.round(bounded(req.query.minTrades, 1, 500, 30)),
      folds: Math.round(bounded(req.query.folds, 1, 10, 3)),
      trainFraction: bounded(req.query.trainFraction, 0.1, 0.9, 0.4),
      minWinRatePct: bounded(req.query.minWinRatePct, 0, 100, 50),
      minPositiveFolds: Math.round(bounded(req.query.minPositiveFolds, 1, 10, 2)),
    };
    const collected = collectFourMarketValidationTrades();
    const result = validateFourMarketWalkForward(collected.trades, options);
    const report = { ...result, options, sources: collected.sources };
    let persisted = false;
    try {
      writeFourMarketValidationReport({ ...report, persistedAt: new Date().toISOString() }, webGridDataDir());
      persisted = true;
    } catch {
      persisted = false;
    }
    return res.json({ ok: true, ...report, persisted });
  } catch (error) {
    return fail(res, error);
  }
});

/** 거래소 실제 계좌·포지션 스냅샷 캐시(5초) — 상태 폴링(5초)마다 거래소를 때리지 않게 한다. */
let exchangeSnapshotCache: { at: number; body: WebGridExchangeSnapshot } | null = null;
async function readExchangeSnapshotCached(): Promise<WebGridExchangeSnapshot> {
  if (exchangeSnapshotCache && Date.now() - exchangeSnapshotCache.at < 5_000) return exchangeSnapshotCache.body;
  const body = await readBitgetExchangeSnapshot();
  exchangeSnapshotCache = { at: Date.now(), body };
  return body;
}

router.get('/status', async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  try {
    const runtime = readWebGridRuntimeState();
    const status = readWebGridStatus({
      price: runtime.lastPrice,
      prices: runtime.prices,
      lastTick: runtime.lastTick,
    });
    const liveExchange = await readExchangeSnapshotCached().catch((error): WebGridExchangeSnapshot => ({
      ok: false, at: new Date().toISOString(),
      error: error instanceof Error ? error.message.slice(0, 120) : 'EXCHANGE_READ_FAILED',
    }));
    return res.json({ ok: true, ...status, liveExchange });
  } catch (error) {
    return fail(res, error);
  }
});

router.get('/trades', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  try {
    const requested = Number(req.query.limit);
    const limit = Number.isFinite(requested) ? Math.min(100, Math.max(1, Math.round(requested))) : 30;
    const status = readWebGridStatus({ lastTick: readWebGridRuntimeState().lastTick });
    const resetAt = readSessionState().resetAt;
    const resetMs = resetAt ? Date.parse(resetAt) : Number.NaN;
    const inSession = (at: string) => {
      if (!Number.isFinite(resetMs)) return true;
      const ms = Date.parse(at);
      return Number.isFinite(ms) && ms >= resetMs;
    };
    return res.json({
      ok: true,
      at: status.at,
      engine: readEngineState(),
      symbol: status.config.symbol,
      sessionResetAt: resetAt,
      trades: {
        paper: readRecent('paper', limit, inSession),
        live: readRecent('live', limit, inSession),
        manual: readManualTrades().filter((trade) => inSession(trade.at)).slice(-limit).reverse(),
      },
      manualPositions: readManualPositions().filter((row) => row.status === 'open'),
    });
  } catch (error) {
    return fail(res, error);
  }
});

function readRecent(mode: 'paper' | 'live', limit: number, filter?: (at: string) => boolean) {
  const rows = readTrades(mode).filter((trade) => !filter || filter(trade.at));
  return rows.slice(-limit).reverse();
}

/**
 * 트레이딩 탭 수동 주문 — 롱 매수 / 숏 매도 / 청산.
 * 대표 승인 범위: 코인선물, 1회 2만원 이하, 10배 고정. 모의(paper)는 즉시 가상 체결,
 * 실거래(live)는 서버 실거래 스위치·자격증명이 모두 열려 있을 때만 빗겟으로 주문한다.
 */
router.post('/manual-order', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawSymbol = typeof body.symbol === 'string' ? body.symbol.trim().toUpperCase().replace(/[^A-Z0-9]/g, '') : '';
    const symbol = rawSymbol || process.env.FUTURES_WEB_GRID_SYMBOL?.trim().toUpperCase() || 'ETHUSDT';
    if (!/^[A-Z0-9]{3,20}$/.test(symbol)) return res.status(400).json({ ok: false, error: 'SYMBOL_INVALID' });
    const side = body.side === 'long' || body.side === 'short' ? body.side : null;
    const action = body.action === 'open' || body.action === 'close' ? body.action : null;
    const mode = body.mode === 'live' ? 'live' : 'paper';
    if (!side || !action) return res.status(400).json({ ok: false, error: 'ORDER_PARAMS_INVALID' });
    const stored = readEngineConfig();
    const leverage = stored.leverage != null && stored.leverage > 0
      ? Math.min(125, Math.max(1, Math.round(stored.leverage)))
      : DEFAULT_WEB_GRID_CONFIG.leverageMin;
    const market = await readBitgetWebGridMarket(symbol).catch(() => null);
    if (!market || !Number.isFinite(market.price) || market.price <= 0) {
      return res.status(502).json({ ok: false, error: 'MARKET_UNAVAILABLE' });
    }
    const price = market.price;
    const nowMs = Date.now();
    const at = new Date(nowMs).toISOString();
    const positions = readManualPositions();

    if (action === 'open') {
      const exists = positions.some((row) => row.status === 'open' && row.mode === mode && row.symbol === symbol && row.side === side);
      if (exists) return res.status(409).json({ ok: false, error: 'MANUAL_POSITION_EXISTS' });
      const rawKrw = Number(body.amountKrw);
      const requestedKrw = Number.isFinite(rawKrw) && rawKrw > 0 ? rawKrw : 20000;
      const amountKrw = Math.min(20000, Math.max(5000, Math.round(requestedKrw)));
      let fxRate: number | null = null;
      try { fxRate = await readKrwPerUsdt(); } catch { fxRate = null; }
      if (fxRate == null || !Number.isFinite(fxRate) || fxRate <= 0) {
        return res.status(503).json({ ok: false, error: 'FX_UNAVAILABLE' });
      }
      const marginUsdt = Math.round((amountKrw / fxRate) * 100) / 100;
      const quantity = Math.round(((marginUsdt * leverage) / price) * 1e6) / 1e6;
      if (!(quantity > 0)) return res.status(400).json({ ok: false, error: 'QUANTITY_TOO_SMALL' });
      if (mode === 'live') {
        const { executor, reason } = liveExecutorFromEnv();
        if (!executor) return res.status(409).json({ ok: false, error: reason ?? 'LIVE_NOT_AVAILABLE' });
        const result = await executor({ symbol, side, action: 'open', quantity, leverage, reduceOnly: false });
        if (!result.ok) return res.status(502).json({ ok: false, error: result.error ?? 'LIVE_ORDER_FAILED' });
      }
      const position: WebGridManualPosition = {
        id: `manual-${mode}-${symbol}-${nowMs}`, mode, symbol, side,
        entryPrice: price, quantity, marginUsdt, leverage, openedAt: at, status: 'open',
        closedAt: null, closePrice: null, pnlUsdt: null,
      };
      const trade: WebGridManualTrade = {
        id: `${position.id}-open`, at, mode, symbol, side, action: 'open', price, quantity,
        marginUsdt, leverage, reason: mode === 'live' ? 'MANUAL_LIVE_OPEN' : 'MANUAL_PAPER_OPEN', pnlUsdt: null,
      };
      positions.push(position);
      writeManualPositions(positions);
      appendManualTrade(trade);
      return res.json({ ok: true, trade, position, price });
    }

    // close
    const index = positions.findIndex((row) => row.status === 'open' && row.mode === mode && row.symbol === symbol && row.side === side);
    if (index < 0) return res.status(404).json({ ok: false, error: 'MANUAL_POSITION_NOT_FOUND' });
    const position = positions[index]!;
    if (mode === 'live') {
      const { executor, reason } = liveExecutorFromEnv();
      if (!executor) return res.status(409).json({ ok: false, error: reason ?? 'LIVE_NOT_AVAILABLE' });
      const result = await executor({ symbol, side, action: 'close', quantity: position.quantity, leverage: position.leverage, reduceOnly: true });
      if (!result.ok) return res.status(502).json({ ok: false, error: result.error ?? 'LIVE_CLOSE_FAILED' });
    }
    const gross = (side === 'long' ? price - position.entryPrice : position.entryPrice - price) * position.quantity;
    const feePct = (DEFAULT_WEB_GRID_CONFIG.feeRatePct + DEFAULT_WEB_GRID_CONFIG.slippagePct) / 100;
    const fees = (position.entryPrice + price) * position.quantity * feePct;
    const pnlUsdt = Math.round((gross - fees) * 1e8) / 1e8;
    const closed: WebGridManualPosition = {
      ...position, status: 'closed', closedAt: at, closePrice: price, pnlUsdt,
    };
    positions[index] = closed;
    const trade: WebGridManualTrade = {
      id: `${position.id}-close-${nowMs}`, at, mode, symbol, side, action: 'close', price,
      quantity: position.quantity, marginUsdt: position.marginUsdt, leverage: position.leverage,
      reason: mode === 'live' ? 'MANUAL_LIVE_CLOSE' : 'MANUAL_PAPER_CLOSE', pnlUsdt,
    };
    writeManualPositions(positions);
    appendManualTrade(trade);
    return res.json({ ok: true, trade, position: closed, price });
  } catch (error) {
    return fail(res, error);
  }
});

/** 정밀 분석 — 고른 종목으로 13명 에이전트 파이프라인을 즉시 1회 실행한다(주문 없음). */
let lastAnalyzeAt = 0;
router.post('/analyze', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  try {
    const nowMs = Date.now();
    if (nowMs - lastAnalyzeAt < 4_000) {
      return res.status(429).json({ ok: false, error: 'ANALYZE_TOO_FREQUENT' });
    }
    lastAnalyzeAt = nowMs;
    const symbol = typeof req.body?.symbol === 'string' ? req.body.symbol : null;
    const outcome = await runWebGridAnalysisOnDemand({ symbol, nowMs });
    if (!outcome.ok) return res.status(502).json({ ok: false, error: outcome.error });
    return res.json({
      ok: true,
      run: outcome.run,
      orderSide: outcome.result.orderSide,
      rejectReason: outcome.result.rejectReason,
    });
  } catch (error) {
    return fail(res, error);
  }
});

/**
 * 환경설정의 코인선물 투입자본(원)을 엔진 운용자본(USDT)으로 연결한다.
 * 환율(UPBIT:KRW-USDT)을 못 읽으면 USDT 를 지어내지 않고 capitalUsdt=null 로 저장해
 * 엔진은 환경변수 기본값으로 폴백한다(응답에 warning=Fx_UNAVAILABLE).
 */
router.post('/capital', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  try {
    const body = (req.body ?? {}) as { capitalKrw?: unknown; leverage?: unknown; takeProfitPercent?: unknown; stopLossPercent?: unknown };
    const raw = body.capitalKrw;
    const rawCapital = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN;
    const member = (req as { member?: Parameters<typeof hasCapability>[0] }).member;
    const isAdmin = Boolean(member && hasCapability(member, 'canManageMembers'));
    const maxCapital = isAdmin ? GRID_CAPITAL_ADMIN_MAX_KRW : GRID_CAPITAL_MEMBER_MAX_KRW;
    if (!Number.isFinite(rawCapital) || rawCapital < GRID_CAPITAL_MIN_KRW) {
      return res.status(400).json({ ok: false, error: 'GRID_CAPITAL_INVALID' });
    }
    // 1만원 단위로 내림 정렬한다(입력값이 1만원 단위가 아니어도 1만원 단위로 저장).
    const capitalKrw = Math.floor(rawCapital / GRID_CAPITAL_STEP_KRW) * GRID_CAPITAL_STEP_KRW;
    if (capitalKrw > maxCapital) {
      return res.status(400).json({
        ok: false,
        error: isAdmin ? 'GRID_CAPITAL_INVALID' : 'MEMBER_TOTAL_CAPITAL_CAP_500000',
        maxCapitalKrw: maxCapital,
      });
    }
    // 레버리지도 환경설정 입력값을 그대로 받는다(1~125배). 없으면 기존 저장값을 유지한다.
    // 받은 배율(또는 USD 금액)은 0 으로 지어내지 않는다.
    let leverage: number | null = null;
    if (body.leverage !== undefined && body.leverage !== null && body.leverage !== '') {
      const parsedLev = typeof body.leverage === 'number' ? body.leverage : Number(body.leverage);
      if (!Number.isFinite(parsedLev) || parsedLev < 1 || parsedLev > 125) {
        return res.status(400).json({ ok: false, error: 'GRID_LEVERAGE_INVALID' });
      }
      leverage = Math.round(parsedLev);
    } else {
      const existing = readEngineConfig().leverage;
      leverage = existing != null && existing > 0 ? existing : null;
    }
    let fxRate: number | null = null;
    try { fxRate = await readKrwPerUsdt(); } catch { fxRate = null; }
    const capitalUsdt = fxRate != null && Number.isFinite(fxRate) && fxRate > 0
      ? Math.round((capitalKrw / fxRate) * 100) / 100
      : null;
    // 익절·손절(가격 변동 %) — 엔진은 증거금 기준 %로 계산하므로 배율을 곱해 저장한다.
    const pctOf = (value: unknown, max: number): number | null => {
      if (value === undefined || value === null || value === '') return null;
      const parsed = typeof value === 'number' ? value : Number(value);
      if (!Number.isFinite(parsed) || parsed <= 0 || parsed > max) return null;
      return Math.round(parsed * 100) / 100;
    };
    const tpPricePct = pctOf(body.takeProfitPercent, 100);
    const slPricePct = pctOf(body.stopLossPercent, 50);
    const existingConfig = readEngineConfig();
    const tpMarginPct = tpPricePct != null && leverage != null ? Math.round(tpPricePct * leverage * 100) / 100 : existingConfig.tpMarginPct ?? null;
    const slMarginPct = slPricePct != null && leverage != null ? Math.round(slPricePct * leverage * 100) / 100 : existingConfig.slMarginPct ?? null;
    const config = {
      capitalKrw: Math.round(capitalKrw),
      capitalUsdt,
      fxRate: fxRate != null && Number.isFinite(fxRate) && fxRate > 0 ? fxRate : null,
      fxSource: fxRate != null && Number.isFinite(fxRate) && fxRate > 0 ? 'UPBIT:KRW-USDT' : null,
      updatedAt: new Date().toISOString(),
      leverage,
      ...(tpMarginPct != null ? { tpMarginPct } : {}),
      ...(slMarginPct != null ? { slMarginPct } : {}),
    };
    writeEngineConfig(config);
    // 익절·손절이 바뀌면 기존 보유 포지션의 거래소 TP/SL 예약주문을 취소·재등록한다.
    const protection = await syncFuturesWebGridProtectionOrders().catch(() => ({ placed: 0, canceled: 0, errors: ['PROTECTION_SYNC_FAILED'] }));
    return res.json({ ok: true, config, protection, warning: capitalUsdt == null ? 'FX_UNAVAILABLE' : null });
  } catch (error) {
    return fail(res, error);
  }
});

router.post('/pause', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  try {
    const paused = req.body?.paused === true;
    const state = setFuturesWebGridPaused(paused, { reason: paused ? 'MANUAL_PAUSE' : null });
    // 정지 시 이 엔진(clientOid webgrid-)의 미체결 주문을 모두 취소한다. 수동 주문은 유지한다.
    const cancel = paused
      ? await cancelFuturesWebGridPendingOrders({ symbol: readWebGridStatus({}).config.symbol }).catch(() => ({ ok: false, canceled: 0, failed: 0, error: 'CANCEL_FAILED' }))
      : null;
    return res.json({ ok: true, engine: state, pendingCancel: cancel });
  } catch (error) {
    return fail(res, error);
  }
});

router.post('/emergency-stop', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  try {
    const result = await emergencyStopFuturesWebGrid({
      reason: typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 160) : 'MANUAL_EMERGENCY_STOP',
    });
    if (result.events.length > 0) {
      await notifyWebGridTradesWithBacklog(result.events).catch(() => null);
    }
    return res.json(result);
  } catch (error) {
    return fail(res, error);
  }
});

export default router;
