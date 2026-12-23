import express from 'express';
import cors from 'cors';
import path from 'node:path';
import { getDefaultAutoSelectFamilyAttemptTimeout, setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import apiRouter from './routes';
import { rejectPaperJournalQueryIdentity } from './middleware/paper-journal-query-identity';
import {
  readUserTelegramDeliveryWorkerHealth,
  startUserTelegramDeliveryWorker,
} from './features/user-broker-telegram/user-broker-telegram.worker';
import { startPriceAlertMonitor } from './services/notification.service';
import { startEventLoopLagMonitor } from './lib/event-loop-lag-monitor';
import { startTradeRecoveryWorker, readTradeRecoveryRuntimeHealth } from './services/trade-recovery-worker.service';
import { startMarketBoardWarmup } from './services/market-board-warmup.service';
import { startChartWarmup } from './services/chart-warmup.service';
import { startCryptoAutoPilot } from './services/crypto-auto-pilot.service';
import { startFuturesWebGridWorker } from './services/futures-web-grid-runtime.service';
import { startCryptoLiveArmRenewer } from './services/crypto-live-arm-renew.service';

// Node fetch(undici) 의 happy-eyeballs 자동선택은 기본 250ms 안에 IPv6 시도를 끝내지
// 못하면 연결을 포기한다. 이 서버에서는 api.telegram.org IPv6 시도가 멈춰 체결 알림이
// 'fetch failed'(ETIMEDOUT) 로 유실됐다(2026-12-22 확인 — 2500ms 또는 비활성화 시 정상).
// 프로세스 시작 시 한 번 올려 두어 실행 환경(NODE_OPTIONS)과 무관하게 적용한다.
if (getDefaultAutoSelectFamilyAttemptTimeout() < 2500) {
  setDefaultAutoSelectFamilyAttemptTimeout(2500);
}
import {
  readMemberAutoTradingBackgroundRuntimeHealth,
  startMemberAutoTradingBackgroundWorker,
} from './services/member-auto-trading-background-worker.service';
import {
  readTelegramIntelligenceWorkerHealth,
  startTelegramIntelligenceWorker,
} from './services/telegram-intelligence-worker.service';
import {
  readSignalIntelligenceTelegramSubscriberRuntimeHealth,
  startSignalIntelligenceTelegramSubscriber,
} from './services/signal-intelligence-telegram-subscriber.service';
import {
  readSignalIntelligenceAiWatchRuntimeHealth,
  startSignalIntelligenceAiWatch,
} from './services/signal-intelligence-ai-watch.service';
import { embeddedTelegramWorkersAllowed } from './lib/telegram-worker-ownership';
import {
  areBackgroundWorkersEnabled,
  resolveApiBindHost,
} from './lib/api-bind-host';
import { readRuntimeDeploymentIdentity } from './lib/deployment-identity';
import { processWideProviderAdmission } from './lib/provider-admission-control';
import { yahooGateSnapshot } from './providers/yahoo';
import {
  FRONTEND_REVALIDATE_CACHE_CONTROL,
  setFrontendStaticCacheHeaders,
} from './lib/frontend-static-cache';
import { runPublicForwardPartialFillCalibrationProductionReadback } from './services/public-forward-partial-fill-calibration-production-caller.service';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();

const port = Number(
  process.env.PORT ??
    process.env.API_PORT ??
    8080,
);
const backgroundWorkersEnabled = areBackgroundWorkersEnabled();
const embeddedTelegramOwner = embeddedTelegramWorkersAllowed(process.env);
const bindHost = resolveApiBindHost();

const deployMarkerPath = process.env.DEPLOY_MARKER_PATH?.trim()
  || path.resolve(__dirname, '../../.deploy/current-sha');

const LEARNING_STATUS_PATH = process.env.SIGNAL_LEARNING_STATUS_PATH?.trim()
  || path.resolve(process.cwd(), 'data', 'ml', 'signal-shadow', 'pipeline-status.json');
const LEARNING_ACTION_MAX_AGE_MS: Record<string, number> = {
  collect: 90 * 60_000,
  resolve: 45 * 60_000,
  train: 4.5 * 60 * 60_000,
};

/**
 * 4시장 자동 검증 파이프라인 심장박동. 수집·결산·학습 틱이 예상 주기 안에
 * 갱신됐는지, 라벨이 얼마나 쌓였는지, 활성 필터가 몇 개인지 읽기만 한다.
 */
async function readLearningPipeline(): Promise<Record<string, unknown>> {
  try {
    const raw = await readFile(LEARNING_STATUS_PATH, 'utf8');
    const status = JSON.parse(raw) as {
      updatedAt?: string;
      actions?: Record<string, { at?: string; ok?: boolean }>;
      labels?: Record<string, number>;
      labelsLast24h?: Record<string, number>;
      candidates?: Record<string, unknown>;
      rejectReasons?: unknown[];
      activeFilters?: Record<string, unknown>;
      note?: string;
    };
    const actions = status.actions ?? {};
    const stale: string[] = [];
    for (const [action, maxAge] of Object.entries(LEARNING_ACTION_MAX_AGE_MS)) {
      const at = actions[action]?.at ? Date.parse(actions[action].at as string) : Number.NaN;
      if (!Number.isFinite(at) || Date.now() - at > maxAge) stale.push(action);
    }
    return {
      available: true,
      healthy: stale.length === 0,
      updatedAt: status.updatedAt ?? null,
      stale,
      actions,
      labels: status.labels ?? {},
      labelsLast24h: status.labelsLast24h ?? {},
      candidates: status.candidates ?? {},
      rejectReasons: status.rejectReasons ?? [],
      activeFilters: status.activeFilters ?? {},
      note: status.note ?? null,
    };
  } catch {
    return { available: false, healthy: false, stale: ['collect', 'resolve', 'train'], note: '파이프라인 상태 파일이 아직 없습니다.' };
  }
}

function healthPayload(route: '/health' | '/api/health') {
  const identity = readRuntimeDeploymentIdentity(process.env.DEPLOY_SHA, deployMarkerPath);
  return {
    ok: true,
    service: 'api-server',
    route,
    deploySha: identity.processDeploySha,
    processDeploySha: identity.processDeploySha,
    deployMarkerSha: identity.deployMarkerSha,
    identityMatch: identity.identityMatch,
    identityStatus: identity.identityStatus,
    bindHost,
    backgroundWorkersEnabled,
    autoTradingBackground: readMemberAutoTradingBackgroundRuntimeHealth(),
    tradeRecoveryWorker: readTradeRecoveryRuntimeHealth(),
    userTelegramDelivery: readUserTelegramDeliveryWorkerHealth(),
    telegramIntelligenceWorker: readTelegramIntelligenceWorkerHealth(),
    signalTelegramSubscriber: readSignalIntelligenceTelegramSubscriberRuntimeHealth(),
    telegramAiWatch: readSignalIntelligenceAiWatchRuntimeHealth(),
    telegramWorkerOwner: embeddedTelegramOwner ? 'embedded' : 'isolated',
    time: new Date().toISOString(),
  };
}

app.disable('x-powered-by');

// Baseline browser hardening for every response (API and the static web app).
// No CSP here: the web app talks to several exchange and data hosts, so a CSP
// needs its own allowlist before it can be turned on without breaking charts.
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

// Production API responses are readable only by this site's own origin (the
// request's host) or an explicitly configured origin. Requests without an
// Origin header (server-to-server, same-origin GET) are unaffected.
function corsOriginAllowed(
  origin: string | undefined,
  requestHost: string | undefined,
  production: boolean,
  configured: ReadonlySet<string> = new Set(),
): boolean {
  if (!origin || !production) return true;
  if (configured.has(origin)) return true;
  const host = requestHost?.split(',')[0]?.trim().toLowerCase();
  if (!host) return false;
  try {
    return new URL(origin).host.toLowerCase() === host;
  } catch {
    return false;
  }
}

const configuredCorsOrigins = new Set(
  (process.env.CORS_ALLOWED_ORIGINS ?? '').split(',').map((value) => value.trim()).filter(Boolean),
);

// Reflect only this site's own origin (and any configured extra origins) in
// production; any other web page gets no CORS headers, so a browser will not
// hand it this API's responses.
app.use(
  cors((req, callback) => {
    const forwardedHost = req.headers['x-forwarded-host'];
    const requestHost = (Array.isArray(forwardedHost) ? forwardedHost[0] : forwardedHost) || req.headers.host;
    callback(null, {
      origin: corsOriginAllowed(req.headers.origin, requestHost, process.env.NODE_ENV === 'production', configuredCorsOrigins),
      credentials: true,
    });
  }),
);

app.use(
  express.json({
    limit: '5mb',
  }),
);

app.use(
  express.urlencoded({
    extended: true,
  }),
);

app.get('/health', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.json(healthPayload('/health'));
});

app.get('/api/health', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  const payload = { ...healthPayload('/api/health'), learningPipeline: await readLearningPipeline() };
  if (req.query.diagnostics === '1') {
    res.json({
      ...payload,
      providerAdmission: processWideProviderAdmission.snapshot(),
      yahooGate: yahooGateSnapshot(),
    });
    return;
  }
  res.json(payload);
});

/* API routes remain before frontend static files. Scanner authentication and
 * capability checks are owned by the API router instead of a public bypass. */
app.use('/api/paper-journal', rejectPaperJournalQueryIdentity);
app.use('/api', apiRouter);

const frontendDistCandidates = [
  path.resolve(
    __dirname,
    '../../stock-analyzer/dist/public',
  ),

  path.resolve(
    __dirname,
    '../../stock-analyzer/dist',
  ),

  path.resolve(
    __dirname,
    '../../../stock-analyzer/dist/public',
  ),

  path.resolve(
    __dirname,
    '../../../stock-analyzer/dist',
  ),

  path.resolve(
    process.cwd(),
    '../stock-analyzer/dist/public',
  ),

  path.resolve(
    process.cwd(),
    '../stock-analyzer/dist',
  ),

  path.resolve(
    process.cwd(),
    'artifacts/stock-analyzer/dist/public',
  ),

  path.resolve(
    process.cwd(),
    'artifacts/stock-analyzer/dist',
  ),

  path.resolve(
    process.cwd(),
    'stock-analyzer/dist/public',
  ),

  path.resolve(
    process.cwd(),
    'stock-analyzer/dist',
  ),
];

const frontendDist =
  frontendDistCandidates.find(
    (candidate) =>
      fs.existsSync(
        path.join(
          candidate,
          'index.html',
        ),
      ),
  );

if (frontendDist) {
  app.use(
    express.static(
      frontendDist,
      {
        setHeaders(response, filePath) {
          setFrontendStaticCacheHeaders(response, frontendDist, filePath);
        },
      },
    ),
  );
}

const availableRoutes = [
  '/api',
  '/api/health',
  '/api/config',
  '/api/search?q=삼성전자',
  '/api/quotes?tickers=005930,NVDA,AAPL',
  '/api/market/movers?market=KR',
  '/api/market/movers?market=US',
  '/api/market/scan?market=KR&timeframe=1D',
  '/api/crypto/scan/spot?timeframe=15m',
  '/api/crypto/scan/futures?timeframe=15m',
  '/api/kiwoom/status',
  '/api/kiwoom/token-test',
  '/api/kiwoom/test',
  '/api/kiwoom/rankings?market=KR&type=volume&limit=30',
  '/api/kiwoom/rankings?market=US&type=tradingValue&limit=30',
  '/api/stocks/005930/quote',
  '/api/watchlist',
];

app.use((req, res) => {
  if (
    req.path.startsWith(
      '/api',
    )
  ) {
    res.status(404).json({
      ok: false,
      error: 'API_ROUTE_NOT_FOUND',
      path: req.path,
      available: availableRoutes,
    });

    return;
  }

  if (frontendDist) {
    res.setHeader('Cache-Control', FRONTEND_REVALIDATE_CACHE_CONTROL);
    res.sendFile(
      path.join(
        frontendDist,
        'index.html',
      ),
    );

    return;
  }

  res.status(200).json({
    ok: true,
    service: 'api-server',
    message:
      'API server is running, but frontend dist was not found.',

    available: [
      '/health',
      ...availableRoutes,
    ],
  });
});

app.listen(
  port,
  bindHost,
  () => {
    console.log(
      `[api-server] listening on ${bindHost}:${port}`,
    );

    console.log(
      '[api-server] Kiwoom routes enabled at /api/kiwoom',
    );
    startEventLoopLagMonitor();

    void runPublicForwardPartialFillCalibrationProductionReadback().then((result) => {
      const report = {
        status: result.status,
        productionCallerConnected: result.productionCallerConnected,
        productionPolicyAuthorityConnected: result.productionPolicyAuthorityConnected,
        calibrationSampleSufficient: result.calibrationSampleSufficient,
        blocker: result.status === 'BLOCKED' ? result.blocker : null,
        readerError: result.status === 'BLOCKED' ? result.readerError : null,
      };
      if (result.status === 'BLOCKED') {
        console.warn('[api-server] partial-fill production readback blocked', report);
      } else {
        console.log('[api-server] partial-fill production readback complete', report);
      }
    });

    if (!backgroundWorkersEnabled) {
      console.log('[api-server] background workers disabled by runtime safety policy');
    } else {
      startPriceAlertMonitor();
      startTradeRecoveryWorker();
      // /lab 현황판 목록을 미리 계산해 두어 첫 화면이 3~17초 기다리지 않게 한다(공개 시세 읽기만).
      startMarketBoardWarmup();
      // 트레이딩 탭 기본 종목·시간봉 캔들을 미리 받아 첫 차트가 기다리지 않게 한다(공개 시세 읽기만).
      startChartWarmup();
      // '매수 근거 상위' 다이제스트는 중지 — 텔레그램에는 종목추천(신호)만 보낸다.
      startMemberAutoTradingBackgroundWorker();
      // 코인선물 거미줄 엔진: 모의는 항상, 실거래는 FUTURES_WEB_GRID_LIVE=true + 선물 실주문 스위치가 모두 켜졌을 때만.
      startFuturesWebGridWorker();
      // 24/7 자동매매: autoRenew 코인 실거래 무장을 만료 전에 서버가 직접 연장한다(브라우저 닫아도 유지).
      startCryptoLiveArmRenewer();
      // 대표님 무장(arm)이 살아있는 동안 5분마다 닫힌 캔들 신호로 코인 자동 진입.
      // 무장이 없으면 tick 은 아무 것도 하지 않는다.
      if (process.env.CRYPTO_AUTO_PILOT_ENABLED === 'true') {
        const pilotUserIds = String(process.env.CRYPTO_AUTO_PILOT_USER_IDS ?? '')
          .split(',').map((value) => value.trim()).filter(Boolean);
        if (pilotUserIds.length === 0) {
          console.log('[crypto-auto-pilot] disabled; CRYPTO_AUTO_PILOT_USER_IDS is empty');
        } else {
          void startCryptoAutoPilot({ userIds: pilotUserIds }).catch((error) => {
            console.error('[crypto-auto-pilot] start failed',
              error instanceof Error ? error.message.split(':')[0] : 'UNKNOWN');
          });
        }
      }
      if (embeddedTelegramOwner) {
        startUserTelegramDeliveryWorker();
        startTelegramIntelligenceWorker();
        startSignalIntelligenceTelegramSubscriber();
        startSignalIntelligenceAiWatch();
      } else {
        console.log('[api-server] Telegram send-capable workers owned by separately approved isolated process');
      }
    }

    if (frontendDist) {
      console.log(
        `[api-server] serving frontend from ${frontendDist}`,
      );
    } else {
      console.log(
        '[api-server] frontend dist not found, api only mode',
      );
    }
  },
);
