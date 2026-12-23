import { Router, type IRouter, type Response } from 'express';
import type { AuthenticatedRequest } from '../middleware/auth';
import {
  FuturesMarketDataError,
  getFuturesCandles,
  getFuturesMarketFlow,
  getFuturesMarketSnapshot,
  getFuturesMarketStatus,
  getFuturesOpenInterestHistory,
} from '../services/futures-market-data.service';
import { getFuturesContractRules } from '../services/futures-contract-rules.service';
import { providerFailureOutcome, summarizeMarketDataOutcome } from '../services/market-data-outcome.service';
import {
  CryptoFuturesDirectionalScannerService,
  type FuturesDirectionalView,
} from '../services/crypto-futures-directional-scanner.service';
import {
  scannerStrategyForTimeframe,
  scannerStrategyTimeframeAllowed,
} from '../services/scanner-quant-strategy.service';
import {
  ScannerRequestGuardError,
  scannerRequestGuard,
} from '../services/scanner-request-guard.service';
import type { ScannerStrategyMode } from '../services/scanner-signal.types';

const router: IRouter = Router();

function sendError(res: Response, error: unknown) {
  if (error instanceof FuturesMarketDataError) {
    return res.status(error.statusCode).json({
      ok: false,
      code: error.code,
      message: error.message,
    });
  }
  return res.status(500).json({
    ok: false,
    code: 'FUTURES_MARKET_DATA_ERROR',
    message: '선물 시장 데이터를 처리하지 못했습니다.',
  });
}

function number(value: unknown, minimum: number, maximum: number): number | undefined {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.min(maximum, Math.max(minimum, parsed)) : undefined;
}

function directionalTimeframe(value: unknown): string | null {
  const normalized = String(value ?? '15m') === '1H' ? '60m' : String(value ?? '15m');
  return ['1m', '3m', '5m', '15m', '60m', '4H', '1D'].includes(normalized) ? normalized : null;
}

function directionalStrategy(value: unknown, timeframe: string): ScannerStrategyMode | null {
  const requested = String(value ?? '').trim().toLowerCase();
  const selected = requested === ''
    ? scannerStrategyForTimeframe(timeframe)
    : requested === 'scalping' || requested === 'swing' || requested === 'position'
      ? requested
      : null;
  if (!selected || !scannerStrategyTimeframeAllowed(selected, timeframe)) return null;
  return selected;
}

function directionalView(value: unknown): FuturesDirectionalView | null {
  const normalized = String(value ?? 'both').trim().toLowerCase();
  if (normalized === 'long') return 'LONG';
  if (normalized === 'short') return 'SHORT';
  if (normalized === 'both') return 'BOTH';
  return null;
}

function directionalCondition(value: unknown): 'trend' | 'volume' | 'breakout' | 'pullback' | null {
  const normalized = String(value ?? 'trend').trim().toLowerCase();
  return ['trend', 'volume', 'breakout', 'pullback'].includes(normalized)
    ? normalized as 'trend' | 'volume' | 'breakout' | 'pullback'
    : null;
}

router.use('/crypto/futures', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  next();
});

router.get('/crypto/futures/status', async (_req, res) => {
  try {
    const [registry, probe] = await Promise.all([
      getFuturesMarketStatus(),
      getFuturesMarketSnapshot('BTCUSDT'),
    ]);
    return res.json({
      ...registry,
      status: probe.status,
      connection: probe.status,
      updatedAt: probe.updatedAt,
      warnings: [...new Set([...registry.warnings, ...probe.warnings])],
      publicDataOnly: true,
      orderCapability: false,
    });
  } catch (error) {
    return sendError(res, error);
  }
});

router.get('/crypto/futures/scanner/directional', async (req: AuthenticatedRequest, res) => {
  const timeframe = directionalTimeframe(req.query.timeframe);
  if (!timeframe) return res.status(400).json({ ok: false, error: 'FUTURES_DIRECTIONAL_TIMEFRAME_UNSUPPORTED' });
  const strategy = directionalStrategy(req.query.strategy, timeframe);
  if (!strategy) return res.status(400).json({ ok: false, error: 'FUTURES_DIRECTIONAL_STRATEGY_TIMEFRAME_MISMATCH' });
  const view = directionalView(req.query.direction ?? req.query.view);
  if (!view) return res.status(400).json({ ok: false, error: 'FUTURES_DIRECTIONAL_VIEW_UNSUPPORTED' });
  const condition = directionalCondition(req.query.condition);
  if (!condition) return res.status(400).json({ ok: false, error: 'FUTURES_DIRECTIONAL_CONDITION_UNSUPPORTED' });
  if (!req.member?.id) return res.status(401).json({ ok: false, error: 'LOGIN_REQUIRED' });

  const controller = new AbortController();
  const abort = () => {
    if (!controller.signal.aborted) controller.abort(new Error('FUTURES_DIRECTIONAL_SCAN_ABORTED'));
  };
  req.once('aborted', abort);
  res.once('close', abort);
  const requestKey = [view, strategy, timeframe, condition, String(req.query.cursor ?? 0), String(req.query.batchSize ?? 24)].join(':');
  let lease: ReturnType<typeof scannerRequestGuard.acquire> | null = null;
  try {
    lease = scannerRequestGuard.acquire(req.member.id, `futures-directional:${requestKey}`);
    const result = await CryptoFuturesDirectionalScannerService.scan({
      memberId: req.member.id,
      view,
      strategyMode: strategy,
      timeframe,
      condition,
      cursor: Math.trunc(number(req.query.cursor, 0, 1_000_000) ?? 0),
      batchSize: Math.trunc(number(req.query.batchSize, 1, 40) ?? 24),
      minimumScore: number(req.query.minimumScore, 0, 100),
      maximumRiskScore: number(req.query.maximumRiskScore, 0, 100),
      limit: Math.trunc(number(req.query.limit, 1, 20) ?? 10),
      signal: controller.signal,
    });
    if (controller.signal.aborted || res.writableEnded) return;
    return res.json(result);
  } catch (error) {
    if (controller.signal.aborted || res.writableEnded) return;
    if (error instanceof ScannerRequestGuardError) {
      res.setHeader('Retry-After', String(error.retryAfterSeconds));
      return res.status(error.status).json({
        ok: false,
        error: error.code,
        retryAfterSeconds: error.retryAfterSeconds,
        orderSubmitted: false,
        exchangeRequestSent: false,
      });
    }
    return res.status(500).json({ ok: false, error: 'FUTURES_DIRECTIONAL_SCAN_FAILED', message: error instanceof Error ? error.message : 'unknown' });
  } finally {
    lease?.release();
    req.removeListener('aborted', abort);
    res.removeListener('close', abort);
  }
});

router.get('/crypto/futures/:symbol/flow', async (req, res) => {
  try {
    const data = await getFuturesMarketFlow(req.params.symbol);
    return res.json({
      ok: true,
      publicDataOnly: true,
      orderCapability: false,
      data,
    });
  } catch (error) {
    return sendError(res, error);
  }
});

router.get('/crypto/futures/:symbol/snapshot', async (req, res) => {
  try {
    const data = await getFuturesMarketSnapshot(req.params.symbol);
    return res.json({ ok: true, data });
  } catch (error) {
    return sendError(res, error);
  }
});

router.get('/crypto/futures/:symbol/oi-history', async (req, res) => {
  try {
    const data = await getFuturesOpenInterestHistory(req.params.symbol, req.query.hours);
    return res.json({ ok: true, publicDataOnly: true, orderCapability: false, data });
  } catch (error) {
    return sendError(res, error);
  }
});

router.get('/crypto/futures/:symbol/contract-rules', async (req, res) => {
  try {
    const data = await getFuturesContractRules(req.params.symbol);
    return res.json({
      ok: true,
      publicDataOnly: true,
      orderCapability: false,
      data,
    });
  } catch (error) {
    return sendError(res, error);
  }
});

router.get('/crypto/futures/:symbol/candles', async (req, res) => {
  const requestedLimit = Math.max(1, Math.min(1000, Number(req.query.limit ?? 200) || 200));
  const requestedTimeframe = String(req.query.timeframe ?? req.query.granularity ?? '15m');
  try {
    const result = await getFuturesCandles({
      symbol: req.params.symbol,
      timeframe: req.query.timeframe ?? req.query.granularity ?? '15m',
      limit: req.query.limit ?? 200,
    });
    // 서비스 status(error/disconnected)는 데이터 없음과 같은 뜻이 아니다.
    // 캔들 자체를 판정해 0건/부분/스테일/실패를 응답에 남긴다.
    const serviceFailed = result.status === 'error' || result.status === 'disconnected';
    const dataState = serviceFailed
      ? providerFailureOutcome({ provider: 'bitget', code: `FUTURES_STATUS_${result.status.toUpperCase()}`, message: result.warnings.join(' '), timeframe: result.timeframe, requestedCount: requestedLimit })
      : summarizeMarketDataOutcome({
          provider: 'bitget',
          candles: result.data.map((candle) => ({ time: candle.timestamp })),
          requestedCount: requestedLimit,
          timeframe: result.timeframe,
        });
    return res.json({
      ok: true,
      symbol: result.symbol,
      timeframe: result.timeframe,
      status: result.status,
      data: result.data,
      warnings: result.warnings,
      updatedAt: result.updatedAt,
      dataState,
    });
  } catch (error) {
    if (error instanceof FuturesMarketDataError) {
      res.status(error.statusCode).json({
        ok: false,
        code: error.code,
        message: error.message,
        // 기존 에러 형태(code/message)는 유지하고 판정만 추가한다.
        dataState: providerFailureOutcome({
          provider: 'bitget',
          code: error.code,
          message: error.message,
          timeframe: requestedTimeframe,
          requestedCount: requestedLimit,
        }),
      });
      return;
    }
    return sendError(res, error);
  }
});

export default router;
