import { Router, type IRouter, type Response } from 'express';
import {
  emergencyStopFuturesWebGrid,
  readWebGridRuntimeState,
  readWebGridStatus,
  setFuturesWebGridPaused,
} from '../services/futures-web-grid-runtime.service';
import { readEngineState, readTrades } from '../services/futures-web-grid-store';
import { sendWebGridPaperTradeTelegram } from '../services/futures-web-grid-telegram.service';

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
    return res.json({
      ok: true,
      at: status.at,
      engine: readEngineState(),
      trades: {
        paper: readRecent('paper', limit),
        live: readRecent('live', limit),
      },
    });
  } catch (error) {
    return fail(res, error);
  }
});

function readRecent(mode: 'paper' | 'live', limit: number) {
  return readTrades(mode).slice(-limit).reverse();
}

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
