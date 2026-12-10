import { Router, type IRouter } from 'express';
import { apiRouteScopeV1, unknownApiRoutePayloadV1 } from './api-route-scope';
import healthRouter from './health';
import marketRouter from './market';
import marketSummaryAvailabilityRouter from './market-summary-availability';
import marketInformationRouter from './market-information';
import newsRouter from './news.route';
import providerDebugRouter from './provider-debug';
import pushRouter from './push';
import stocksRouter from './stocks';
import watchlistRouter from './watchlist';
import kiwoomRouter from './kiwoom.routes';
import kiwoomRankingsSafeRouter from './kiwoom-rankings-safe';
import adminRouter from './admin';
import accountRecoveryRouter from './account-recovery';
import researchCopilotRouter from './research-copilot';
import researchOverviewRouter from './research-overview';
import researchApprovalRouter from './research-approval';
import researchTauricRouter from './research-tauric';
import videoResearchEvidenceRouter from './video-research-evidence';
import secRouter from './sec.routes';
import cryptoRouter from './crypto';
import futuresMarketDataRouter from './futures-market-data';
import stockOrderbookRouter from './stock-orderbook';
import tradingRiskRouter from './trading-risk';
import backtestsRouter from './backtests';
import paperTradingRouter from './paper-trading';
import paperJournalRouter from './paper-journal';
import backupRouter from './backup';
import aiChatRouter from './ai-chat';
import tradeAutomationRouter from './trade-automation';
import tradeJournalDashboardRouter from './trade-journal-dashboard';
import autoRehearsalPreviewRouter from './auto-rehearsal-preview';
import boundedMarketScanRouter from './bounded-market-scan';
import cryptoSignalScanRouter from './crypto-signal-scan';
import strategyPromotionRouter from './strategy-promotion';
import portfolioIntelligenceRouter from './portfolio-intelligence';
import unifiedSearchRouter from './unified-search';
import accountConnectionsRouter from './account-connections';
import { createAccountReadonlyRouter } from '../features/account-readonly/account-readonly.route';
import { accountReadonlyRuntimeService } from '../features/account-readonly/account-readonly.runtime-service';
import {
  manualPortfolioNotificationBridge,
  telegramWebhookRouter,
  userBrokerTelegramRouter,
} from './user-broker-telegram';
import {
  requireAdmin,
  requireAuthenticated,
  requireAuthenticatedProfileBootstrap,
  requireCapability,
  type AuthenticatedRequest,
} from '../middleware/auth';

const router: IRouter = Router();

router.get('/', (_req, res) => {
  res.json({ ok: true, service: 'seungjae-stock-api' });
});

// Health/config probes remain public. Every data or analysis route below this
// point resolves the current database profile before checking capabilities.
router.use('/', healthRouter);

// PR-only isolated rehearsal preview. This route is runtime-flagged and only
// runs synthetic safety gates plus the local Paper engine; it never reads member,
// credential, Telegram, or production data and is disabled outside staging.
router.use('/', autoRehearsalPreviewRouter);

// Telegram webhook is the only unauthenticated integration endpoint. It accepts
// only Telegram-secret-authenticated /start updates containing a short-lived,
// one-time, user-bound token; it never trusts a browser-supplied chat id.
router.use('/telegram/webhook', telegramWebhookRouter);

// Admin routes perform their own authenticated + admin capability checks.
router.use('/admin', adminRouter);
router.use('/admin/research/copilot', researchCopilotRouter);

// The deployed server mounts this router from src/index.ts. Keep the browser
// bootstrap endpoint on that runtime graph so authenticated Supabase profile
// reads cannot fall through to API_ROUTE_NOT_FOUND.
router.get('/auth/profile', requireAuthenticatedProfileBootstrap, (req: AuthenticatedRequest, res) => {
  const profile = req.member;
  const allowedStatuses = new Set(['pending', 'approved', 'rejected']);
  if (
    !profile
    || typeof profile.id !== 'string'
    || profile.id.length === 0
    || typeof profile.login_name !== 'string'
    || typeof profile.display_name !== 'string'
    || typeof profile.role !== 'string'
    || !allowedStatuses.has(profile.status)
  ) {
    return res.status(403).json({
      code: 'PROFILE_INVALID',
      message: 'Authenticated member profile is missing or invalid.',
      details: null,
      hint: null,
    });
  }

  res.setHeader('Cache-Control', 'no-store, max-age=0');
  return res.status(200).json({
    id: profile.id,
    login_name: profile.login_name,
    display_name: profile.display_name,
    role: profile.role,
    status: profile.status,
    membership_level: profile.membership_level ?? null,
    is_active: profile.is_active ?? null,
    membership_expires_at: profile.membership_expires_at ?? null,
    permissions_updated_at: profile.permissions_updated_at ?? null,
    updated_at: profile.updated_at ?? null,
  });
});

// Public account recovery (find id / password reset) must run before the auth guard.
router.use('/account', accountRecoveryRouter);

// 존재하지 않는 /api 경로는 인증 전에 404 로 끝낸다(P2-API-UNKNOWN-ROUTE-401).
// 알려진 표면은 기존 인증/권한 규칙을 그대로 따른다.
router.use((req, res, next) => {
  if (apiRouteScopeV1(req.path) === 'UNKNOWN') {
    res.status(404).json(unknownApiRoutePayloadV1());
    return;
  }
  next();
});

router.use(requireAuthenticated);

// Approved active members can read sanitized shared research. Administrative
// research operations and AI generation retain their independent admin guard.
// External research (Tauric engine) is a separate read-only surface: it is not
// evidence, cannot place orders, and is mounted before the overview router so
// `/research/:anything` never swallows it.
router.use('/research/tauric', requireCapability('canAccessBasicInfo'), researchTauricRouter);
// AI 교차검증 승인(Gemini+Groq 둘 다 ADOPT 일 때만 승인) — overview 보다 먼저 마운트.
router.use('/research/approval', requireCapability('canAccessBasicInfo'), researchApprovalRouter);
router.use('/research', requireCapability('canAccessBasicInfo'), researchOverviewRouter);

// Read pre-existing sanitized research only; the nested workspace requires admin access.
router.use('/research/video/evidence', requireCapability('canAccessBasicInfo'), videoResearchEvidenceRouter);

// Broker connectivity is metadata-only in Release V4.2. It reads only the
// authenticated user's vault connection metadata and never falls back to a
// server credential or sends a private provider request.
router.use('/account-connections', accountConnectionsRouter);
// Private account reads are a separate, authenticated, read-only surface. All
// providers fail closed unless their explicit feature flag is exactly `true`.
// Upbit and Bitget readers load only the authenticated user's encrypted vault
// credentials and use a GET-only, host/path allowlisted transport. Toss stays
// fail-closed until its separate credential contract is wired and verified.
router.use(
  '/accounts/read-only',
  requireCapability('canAccessBasicInfo'),
  createAccountReadonlyRouter(accountReadonlyRuntimeService),
);

// Canonical AI Scanner routes must be registered before the legacy market
// router. This makes /api/market/scan authenticated, capability protected,
// bounded and cancellation aware. The legacy handler is no longer reachable.
router.use('/market/scan', boundedMarketScanRouter);
router.use('/scanner/crypto', cryptoSignalScanRouter);
router.use('/strategy-promotion', requireCapability('canAccessBacktests'));
router.use('/', strategyPromotionRouter);

const privateExchangeDisabled = (_req: unknown, res: any) => res.status(403).json({
  ok: false,
  error: 'PRIVATE_EXCHANGE_API_DISABLED',
  orderSubmitted: false,
  exchangeRequestSent: false,
  message: 'Release Candidate에서는 거래소 비공개 계좌·포지션·주문 API를 호출하지 않습니다.',
});

// Explicitly block every existing private/actual-trading path before the
// legacy crypto router can reach it. crypto-auto.ts itself remains untouched.
router.use('/crypto/futures/auto', privateExchangeDisabled);
router.get('/crypto/spot/accounts', privateExchangeDisabled);
router.get('/crypto/futures/account', privateExchangeDisabled);
router.get('/crypto/futures/positions', privateExchangeDisabled);
// Legacy stock auto-order endpoints include US live-order support and a shared
// execution key. They stay blocked; the member-scoped trade-automation router
// below is the only supported integration surface.
router.use('/stocks/auto-trade', privateExchangeDisabled);

// Market information rooms are read-only and capability-scoped. The service
// itself only permits whitelisted public GET endpoints; private exchange paths
// are neither imported nor reachable from this router.
router.use('/market-information/coins-spot', requireCapability('canAccessSpot'));
router.use('/market-information/coins-futures', requireCapability('canAccessFutures'));
router.use('/market-information', requireCapability('canAccessBasicInfo'), marketInformationRouter);

// Canonical orderbook is public-provider/read-only, but still respects the
// same member capability boundary as the underlying market surface.
router.use('/orderbook', (req, res, next) => {
  const assetClass = String(req.query.assetClass ?? '').trim().toLowerCase();
  const capability = assetClass === 'crypto_futures'
    ? 'canAccessFutures'
    : assetClass === 'crypto_spot'
      ? 'canAccessSpot'
      : 'canAccessBasicInfo';
  requireCapability(capability)(req, res, next);
});
router.use('/stocks/:ticker/orderbook', requireCapability('canAccessBasicInfo'));
router.use('/', stockOrderbookRouter);

router.use('/crypto/spot', requireCapability('canAccessSpot'));
router.use('/crypto/futures', (req, res, next) => {
  const aiChartPublicRead = req.method === 'GET'
    && (
      req.path === '/tickers'
      || req.path === '/candles'
      || /^\/[^/]+\/(?:snapshot|flow)$/u.test(req.path)
    );
  return requireCapability(aiChartPublicRead ? 'canAccessAiChart' : 'canAccessFutures')(req, res, next);
});
router.use('/crypto', requireCapability('canAccessBasicInfo'));
router.use('/', cryptoRouter);

router.use('/futures', requireCapability('canAccessFutures'));
router.use('/crypto/futures', requireCapability('canAccessFutures'));
router.use('/', futuresMarketDataRouter);

router.use('/trading-risk', requireCapability('canAccessRiskPreview'));
router.use('/', tradingRiskRouter);
router.use('/backtests', requireCapability('canAccessBacktests'));
router.use('/', backtestsRouter);
router.use('/paper-trading', requireCapability('canAccessPaperTrading'));
router.use('/', paperTradingRouter);
router.use('/paper-journal', (req, res, next) => {
  const subpath = req.path;
  if (
    subpath === '/analytics'
    || subpath === '/unified-ledger'
    || subpath === '/unified-ledger/status'
  ) {
    return requireCapability('canAccessTradingAnalytics')(req, res, next);
  }
  if (
    subpath === '/review-dataset'
    || subpath.startsWith('/ai-review/')
    || subpath.startsWith('/portfolio-advisor/')
  ) {
    return requireCapability('canAccessAiTradingReview')(req, res, next);
  }
  return requireCapability('canAccessJournalSync')(req, res, next);
});
router.use('/paper-journal/sync', manualPortfolioNotificationBridge);
router.use('/', paperJournalRouter);
router.use('/trade-automation', requireCapability('canAccessAutoTrading'));
router.use('/trade-automation', tradeJournalDashboardRouter);
router.use('/trade-automation', tradeAutomationRouter);
router.use('/user-integrations', requireCapability('canConnectPersonalTelegram'));
router.use('/user-integrations', userBrokerTelegramRouter);

router.use(requireCapability('canAccessBasicInfo'));
router.use('/', portfolioIntelligenceRouter);
router.use('/', unifiedSearchRouter);
router.use('/', aiChatRouter);
// Normalize only the market-summary provider availability envelope before the
// legacy market router writes its response. Unexpected backend 5xx responses
// remain non-2xx; only the known public-provider-unavailable state is carried
// as an explicit fail-closed dataState without browser-visible fake prices.
router.use('/market/summary', marketSummaryAvailabilityRouter);
router.use('/', marketRouter);
router.use('/', newsRouter);
// The safe rankings route must run before the legacy Kiwoom router. It keeps
// the strict primary provider contract, but serves explicitly marked real-data
// fallback rows when the optional Kiwoom provider is unavailable.
router.use('/kiwoom', kiwoomRankingsSafeRouter);
router.use('/kiwoom', kiwoomRouter);
router.use('/debug', requireAdmin, providerDebugRouter);
router.use('/', pushRouter);
router.use('/', watchlistRouter);

// The coin special-feed provider is optional. A disconnected provider is an
// empty, non-fatal feature state rather than a browser-visible HTTP failure.
// This handler remains behind authentication and canAccessBasicInfo.
router.get('/stocks/special-feed', (req, res, next) => {
  const asset = String(req.query.asset ?? 'stock').trim().toLowerCase();
  if (asset !== 'coin') {
    next();
    return;
  }

  const market = String(req.query.market ?? 'spot').trim().toLowerCase() === 'futures'
    ? 'futures'
    : 'spot';

  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.status(200).json({
    ok: false,
    asset: 'coin',
    market,
    items: [],
    count: 0,
    updatedAt: new Date().toISOString(),
    message: '코인 특이정보 피드는 아직 연결되지 않았습니다.',
  });
});

// Financial statements are an optional detail panel backed by public upstream
// providers. Preserve every successful response, but convert only the exact
// provider-delay contract from this one endpoint into an explicit unavailable
// state. Other endpoints and all other 4xx/5xx responses remain untouched.
router.use('/stocks/:ticker/financials', (req, res, next) => {
  const originalJson = res.json.bind(res);
  res.json = ((body: unknown) => {
    const payload = body && typeof body === 'object'
      ? body as Record<string, unknown>
      : null;

    if (res.statusCode !== 503 || payload?.code !== 'FINANCIAL_PROVIDER_DELAY') {
      return originalJson(body);
    }

    const ticker = String(payload.ticker ?? req.params.ticker ?? '').trim().toUpperCase();
    const unavailableFinancials = {
      annual: [],
      yearly: [],
      quarterly: [],
      quarters: [],
      ratios: {},
      source: null,
      updatedAt: new Date().toISOString(),
    };

    res.statusCode = 200;
    return originalJson({
      ...payload,
      ok: false,
      available: false,
      ticker,
      financials: unavailableFinancials,
      ...unavailableFinancials,
      items: [],
      summary: '재무 데이터 제공기관의 응답이 지연되고 있습니다.',
    });
  }) as typeof res.json;

  next();
});

router.use('/stocks', stocksRouter);
router.use('/', secRouter);
router.use('/backup', backupRouter);

export default router;
