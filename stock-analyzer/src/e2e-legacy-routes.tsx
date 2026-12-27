import { lazy, Suspense } from 'react';
import { Route } from 'wouter';
import { BrokerageAccountConnections } from '@/components/brokerage-account-connections';
import { AssetModeProvider } from '@/lib/asset-mode';
import { AnalysisSelectionProvider } from '@/lib/analysis-selection';

/*
 * E2E 전용 레거시/픽스처 라우트.
 *
 * 2026-12-13 대표 결정으로 사용자 화면은 사무실·트레이딩·연구실 3개만 남겼고,
 * 삭제한 화면의 경로는 App.tsx 의 승인 라우터에서 /office 로 접는다.
 * 그런데 브라우저 필수 회귀 테스트(critical browser journeys · runtime capability drift)는
 * 3화면 축소 이전에 만들어진 픽스처/레거시 경로를 직접 방문해 같은 기능을 검증한다.
 *
 * 그래서 이 모듈은 E2E Vite 서버가 명시적으로 켠 플래그(VITE_PHASE*_E2E, DEV 빌드)에서만
 * 레거시 화면과 픽스처 경로를 추가로 마운트한다. 프로덕션 빌드에서는 DEV=false 로
 * 전체가 제거되며, 사용자 라우터(App.tsx)의 3화면 계약은 그대로 유지된다.
 */
const env = import.meta.env;

const phase4 = env.DEV && env.VITE_PHASE4_E2E === 'true';
const phase5 = env.DEV && env.VITE_PHASE5_E2E === 'true';
const phase6 = env.DEV && env.VITE_PHASE6_E2E === 'true';
const phase7 = env.DEV && env.VITE_PHASE7_E2E === 'true';
const phase8 = env.DEV && env.VITE_PHASE8_E2E === 'true';
const phase9 = env.DEV && env.VITE_PHASE9_E2E === 'true';
const phase11 = env.DEV && env.VITE_PHASE11_E2E === 'true';
const phase12 = env.DEV && env.VITE_PHASE12_E2E === 'true';
/** 레거시 사용자 화면 회귀 스펙은 E2E 서버(모든 phase 플래그 on)에서만 돈다. */
const legacyEnabled = phase6 || phase7 || phase11 || phase12;

const Phase4RiskE2EPage = lazy(() => import('@/pages/phase4-risk-e2e'));
const Phase5BacktestE2EPage = lazy(() => import('@/pages/phase5-backtest-e2e'));
const Phase6PaperTradingE2EPage = lazy(() => import('@/pages/phase6-paper-trading-e2e'));
const Phase7JournalSyncE2EPage = lazy(() => import('@/pages/phase7-journal-sync-e2e'));
const Phase8ReleaseCandidateE2EPage = lazy(() => import('@/pages/phase8-release-candidate-e2e'));
const Phase9AiReviewE2EPage = lazy(() => import('@/pages/phase9-ai-review-e2e'));
const Phase12TradeAutomationE2EPage = lazy(() => import('@/pages/phase12-trade-automation-e2e'));

const UnifiedAssetSearchPage = lazy(() => import('@/pages/unified-asset-search'));
const ScannerPage = lazy(() => import('@/pages/scanner'));
const AiChatPage = lazy(() => import('@/pages/ai-chat'));
const AiChartPage = lazy(() => import('@/pages/ai-chart'));
const TechnicalWorkspacePage = lazy(() => import('@/pages/technical-workspace'));
const AutoTradingPage = lazy(() => import('@/pages/auto-trading'));
const AlertsPage = lazy(() => import('@/pages/alerts'));
const PortfolioPage = lazy(() => import('@/pages/portfolio'));
const PortfolioV2Page = lazy(() => import('@/pages/portfolio-v2'));
const AccountPage = lazy(() => import('@/pages/account'));

/** 3화면 축소 전 계정 화면: 계정 관리 + 실계좌 조회 연결(읽기 전용)이 함께 있었다. */
function LegacyAccountPage() {
  return (
    <div className="h-full overflow-y-auto bg-background">
      <Suspense fallback={null}><AccountPage /></Suspense>
      <div className="mx-auto w-full max-w-3xl min-w-0 px-3 pb-28 sm:px-5">
        <BrokerageAccountConnections />
      </div>
    </div>
  );
}
const ResearchCenterPage = lazy(() => import('@/pages/research-center-workspace'));
const MarketOverviewPage = lazy(() => import('@/pages/market-overview'));
const BacktestsPage = lazy(() => import('@/pages/backtests'));
const StrategyPromotionPage = lazy(() => import('@/pages/strategy-promotion'));
const WatchlistPage = lazy(() => import('@/pages/watchlist'));
const PaperTradingPage = lazy(() => import('@/pages/paper-trading'));
const MorePage = lazy(() => import('@/pages/more'));
const HomePage = lazy(() => import('@/pages/home'));

function withLegacyProviders(children: React.ReactNode) {
  return (
    <AssetModeProvider>
      <AnalysisSelectionProvider>{children}</AnalysisSelectionProvider>
    </AssetModeProvider>
  );
}

function Phase13OrderbookE2EPage() {
  return <main data-testid="phase13-orderbook-e2e" className="h-full bg-background" aria-label="Orderbook E2E surface" />;
}

/** 인증 밖(RootRouter)에서 열리는 픽스처 경로. 프로덕션에서는 항상 빈 배열. */
export const E2E_PHASE_ROUTES: React.ReactNode[] = [
  phase4 ? <Route key="e2e-phase4" path="/__phase4-risk-e2e">
        {withLegacyProviders(<Phase4RiskE2EPage />)}
      </Route> : null,
  phase5 ? <Route key="e2e-phase5" path="/__phase5-backtest-e2e">
        {withLegacyProviders(<Phase5BacktestE2EPage />)}
      </Route> : null,
  phase6 ? <Route key="e2e-phase6" path="/__phase6-paper-trading-e2e">
        {withLegacyProviders(<Phase6PaperTradingE2EPage />)}
      </Route> : null,
  phase7 ? <Route key="e2e-phase7" path="/__phase7-journal-sync-e2e">
        {withLegacyProviders(<Phase7JournalSyncE2EPage />)}
      </Route> : null,
  phase8 ? <Route key="e2e-phase8" path="/__phase8-release-candidate-e2e">
        {withLegacyProviders(<Phase8ReleaseCandidateE2EPage />)}
      </Route> : null,
  phase9 ? <Route key="e2e-phase9" path="/__phase9-ai-review-e2e">
        {withLegacyProviders(<Phase9AiReviewE2EPage />)}
      </Route> : null,
  phase11 ? <Route key="e2e-phase11-search" path="/__phase11-unified-search-e2e">
        {withLegacyProviders(<UnifiedAssetSearchPage />)}
      </Route> : null,
  phase11 ? <Route key="e2e-phase11-scanner" path="/__phase11-ai-workspace-e2e">{withLegacyProviders(<ScannerPage />)}</Route> : null,
  phase11 ? <Route key="e2e-phase11-chat" path="/__phase11-ai-chat-e2e">{withLegacyProviders(<AiChatPage />)}</Route> : null,
  phase11 ? (
    <Route key="e2e-phase11-tech" path="/__phase11-technical-workspace-e2e">
      {withLegacyProviders(<TechnicalWorkspacePage />)}
    </Route>
  ) : null,
  phase11 ? <Route key="e2e-phase11-auto" path="/auto-trading">{withLegacyProviders(<AutoTradingPage />)}</Route> : null,
  phase11 ? <Route key="e2e-phase11-chart" path="/ai-chart" component={() => withLegacyProviders(<AiChartPage />)} /> : null,
  phase12 ? (
    <Route key="e2e-phase12" path="/__phase12-trade-automation-e2e">
        {withLegacyProviders(<Phase12TradeAutomationE2EPage />)}
      </Route>
  ) : null,
  phase12 ? <Route key="e2e-phase13" path="/__phase13-orderbook-e2e" component={Phase13OrderbookE2EPage} /> : null,
].filter(Boolean) as React.ReactNode[];

/** 승인 회원 라우터(ApprovedRouter) 안쪽에서만 열리는 레거시 화면 경로. */
export const E2E_LEGACY_ROUTES: React.ReactNode[] = legacyEnabled
  ? ([
      <Route key="e2e-stocks" path="/stocks">
        {withLegacyProviders(<UnifiedAssetSearchPage />)}
      </Route>,
      <Route key="e2e-search" path="/search">
        {withLegacyProviders(<UnifiedAssetSearchPage />)}
      </Route>,
      <Route key="e2e-alerts" path="/alerts">
        {withLegacyProviders(<AlertsPage />)}
      </Route>,
      <Route key="e2e-portfolio" path="/portfolio">{withLegacyProviders(<PortfolioV2Page />)}</Route>,
      <Route key="e2e-assets" path="/assets">{withLegacyProviders(<PortfolioV2Page />)}</Route>,
      <Route key="e2e-position" path="/position">{withLegacyProviders(<PortfolioPage />)}</Route>,
      <Route key="e2e-account" path="/account">
        {withLegacyProviders(<LegacyAccountPage />)}
      </Route>,
      <Route key="e2e-research" path="/research-center">
        {withLegacyProviders(<ResearchCenterPage />)}
      </Route>,
      <Route key="e2e-market-overview" path="/market-overview">{withLegacyProviders(<MarketOverviewPage />)}</Route>,
      <Route key="e2e-backtests" path="/backtests">
        {withLegacyProviders(<BacktestsPage />)}
      </Route>,
      <Route key="e2e-strategy" path="/strategy-promotion">
        {withLegacyProviders(<StrategyPromotionPage />)}
      </Route>,
      <Route key="e2e-watchlist" path="/watchlist">
        {withLegacyProviders(<WatchlistPage />)}
      </Route>,
      <Route key="e2e-paper" path="/paper-trading">
        {withLegacyProviders(<PaperTradingPage />)}
      </Route>,
      <Route key="e2e-more" path="/more">
        {withLegacyProviders(<MorePage />)}
      </Route>,
      <Route key="e2e-settings" path="/settings">
        {withLegacyProviders(<MorePage />)}
      </Route>,
      <Route key="e2e-home" path="/home">{withLegacyProviders(<HomePage />)}</Route>,
    ] as React.ReactNode[])
  : [];

/** 테스트에서 게이트 자체를 검증할 수 있게 노출한다. */
export const E2E_HARNESS_FLAGS = Object.freeze({ phase4, phase5, phase6, phase7, phase8, phase9, phase11, phase12, legacyEnabled });
