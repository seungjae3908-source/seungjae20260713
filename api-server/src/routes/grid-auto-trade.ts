import { Router, type IRouter, type Response } from 'express';
import {
  emergencyStopFuturesWebGrid,
  liveExecutorFromEnv,
  readBitgetWebGridMarket,
  readWebGridRuntimeState,
  readWebGridStatus,
  runWebGridAnalysisOnDemand,
  setFuturesWebGridPaused,
} from '../services/futures-web-grid-runtime.service';
import {
  appendManualTrade,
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
import { sendWebGridPaperTradeTelegram } from '../services/futures-web-grid-telegram.service';
import { readKrwPerUsdt } from '../services/crypto-auto-pilot.service';

const GRID_CAPITAL_MIN_KRW = 5_000;
const GRID_CAPITAL_MAX_KRW = 10_000_000_000;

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

router.get('/status', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  try {
    const runtime = readWebGridRuntimeState();
    const status = readWebGridStatus({
      price: runtime.lastPrice,
      lastTick: runtime.lastTick,
    });
    return res.json({ ok: true, ...status });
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
    const leverage = DEFAULT_WEB_GRID_CONFIG.leverageMin;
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
    const raw = (req.body as { capitalKrw?: unknown } | undefined)?.capitalKrw;
    const capitalKrw = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN;
    if (!Number.isFinite(capitalKrw) || capitalKrw < GRID_CAPITAL_MIN_KRW || capitalKrw > GRID_CAPITAL_MAX_KRW) {
      return res.status(400).json({ ok: false, error: 'GRID_CAPITAL_INVALID' });
    }
    let fxRate: number | null = null;
    try { fxRate = await readKrwPerUsdt(); } catch { fxRate = null; }
    const capitalUsdt = fxRate != null && Number.isFinite(fxRate) && fxRate > 0
      ? Math.round((capitalKrw / fxRate) * 100) / 100
      : null;
    const config = {
      capitalKrw: Math.round(capitalKrw),
      capitalUsdt,
      fxRate: fxRate != null && Number.isFinite(fxRate) && fxRate > 0 ? fxRate : null,
      fxSource: fxRate != null && Number.isFinite(fxRate) && fxRate > 0 ? 'UPBIT:KRW-USDT' : null,
      updatedAt: new Date().toISOString(),
    };
    writeEngineConfig(config);
    return res.json({ ok: true, config, warning: capitalUsdt == null ? 'FX_UNAVAILABLE' : null });
  } catch (error) {
    return fail(res, error);
  }
});

router.post('/pause', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  try {
    const paused = req.body?.paused === true;
    const state = setFuturesWebGridPaused(paused, { reason: paused ? 'MANUAL_PAUSE' : null });
    return res.json({ ok: true, engine: state });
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
    if (result.events.some((event) => event.mode === 'paper')) {
      await sendWebGridPaperTradeTelegram(result.events).catch(() => null);
    }
    return res.json(result);
  } catch (error) {
    return fail(res, error);
  }
});

export default router;
