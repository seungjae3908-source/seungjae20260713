import { lazy, Suspense, useEffect, useState } from 'react';
import { Redirect, Route, Switch, Router as WouterRouter, useLocation, useRoute } from 'wouter';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Toaster } from '@/components/ui/toaster';
import { TooltipProvider } from '@/components/ui/tooltip';
import { SettingsProvider } from '@/lib/settings';
import { AuthProvider, useAuth } from '@/lib/auth';
import { CapabilityGate } from '@/components/capability-gate';
import { AppBackground } from '@/components/app-background';
import { OfflineBanner } from '@/components/offline-banner';
import { OrderbookRouteDock } from '@/components/orderbook-route-dock';
import { useSettingsModal } from '@/lib/settings-modal';
import { useAccountLinkModal } from '@/lib/account-link-modal';
import { useAutoTradeModal } from '@/lib/auto-trade-modal';
import { DesktopSidebarMountedContext } from '@/lib/desktop-shell-context';
import { PageFallback } from '@/components/data-state';
import { AppErrorBoundary, RouteErrorBoundary } from '@/components/app-error-boundary';
import { AutoBackupSync } from '@/lib/backup-sync';
import FloorPage from '@/pages/floor';
import { resolveAssetDetailPath } from '@/lib/asset-navigation';
import { E2E_LEGACY_ROUTES, E2E_PHASE_ROUTES } from '@/e2e-legacy-routes';

/*
 * 2026-12-13 대표 결정: 화면은 사무실(/office) · 트레이딩(/trading) · 연구실(/lab) 세 개만 남긴다.
 * 삭제한 화면(검색기 · 자동매매 별도 화면 · AI차트 · 과거검증 · 모의매매 · 전략승격 · 관심종목 ·
 * 가격알림 · 지수/시황 · AI 정보 · 연구센터 · AI 리서치 팀 · 포트폴리오 · 관리자 · 화면 배치 편집 등)은
 * 라우트 · 컴포넌트 · import 를 모두 제거했다. 예전 링크는 404 대신 /office 로 보낸다.
 */
const AccountPage = lazy(() => import('@/pages/account'));
/*
 * 설정·계좌연동·자동매매설정 팝업은 사용자가 열 때만 내려받는다.
 * (첫 화면 JS 에서 세 팝업 코드를 빼서 로딩을 줄인다. 열린 뒤에는 캐시되어 즉시 뜬다.)
 */
const SettingsModalHost = lazy(() => import('@/components/settings-modal').then((m) => ({ default: m.SettingsModalHost })));
const AccountLinkModalHost = lazy(() => import('@/components/account-link-modal').then((m) => ({ default: m.AccountLinkModalHost })));
const AutoTradeModalHost = lazy(() => import('@/components/auto-trade-modal').then((m) => ({ default: m.AutoTradeModalHost })));

/** 한 번이라도 열린 팝업은 계속 마운트해 둔다(닫기는 즉시 반영). */
function DeferredModalHosts() {
  const settings = useSettingsModal();
  const accountLink = useAccountLinkModal();
  const autoTrade = useAutoTradeModal();
  const [opened, setOpened] = useState({ settings: false, accountLink: false, autoTrade: false });
  useEffect(() => {
    setOpened((prev) => ({
      settings: prev.settings || settings.open,
      accountLink: prev.accountLink || accountLink.open,
      autoTrade: prev.autoTrade || autoTrade.open,
    }));
  }, [settings.open, accountLink.open, autoTrade.open]);
  return (
    <Suspense fallback={null}>
      {opened.settings ? <SettingsModalHost /> : null}
      {opened.accountLink ? <AccountLinkModalHost /> : null}
      {opened.autoTrade ? <AutoTradeModalHost /> : null}
    </Suspense>
  );
}

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { refetchOnWindowFocus: true, refetchOnReconnect: true, staleTime: 0, gcTime: 30 * 60 * 1000, retry: 2 },
  },
});

function AppShell({ children }: { children: React.ReactNode }) {
  // 대표 지시(2026-12-19): PC 화면에서도 왼쪽 사이드바를 없앤다. 상단 탭(연구실·분석실·신호검색기·트레이딩·환경설정)이
  // 모든 메뉴를 담당하므로 본문이 화면 전체 폭을 쓴다.
  return (
    <div data-testid="app-shell" className="relative h-[100dvh] w-full overflow-hidden text-foreground">
      <AppBackground />
      <div className="relative z-10 mx-auto flex h-[100dvh] min-h-0 w-full max-w-none overflow-hidden bg-background">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <OfflineBanner />
          <div className="min-h-0 flex-1 overflow-hidden">
            <DesktopSidebarMountedContext.Provider value={false}>{children}</DesktopSidebarMountedContext.Provider>
          </div>
        </div>
      </div>
      {/* 읽기 전용 호가창 독: /stock-info·/__phase13-orderbook-e2e 경로에서만 렌더된다(주문 기능 없음). */}
      <OrderbookRouteDock />
      <DeferredModalHosts />
    </div>
  );
}

function FloorAccess() {
  return <FloorPage />;
}


/** 레거시 /stock/:ticker 호환 리다이렉트: 공유 자산 라우터(/stock-info)로 정확히 보낸다(3화면 밖 상세 진입 호환). */
function LegacyStockDetailRedirect() {
  const [location, navigate] = useLocation();
  const [, params] = useRoute('/stock/:ticker') as [boolean, { ticker?: string } | null];
  const ticker = String(params?.ticker ?? '').trim().toUpperCase();
  const query = location.includes('?') ? location.slice(location.indexOf('?')) : '';
  const backPath = new URLSearchParams(query.slice(1)).get('back')?.trim() || '/office';
  let target: string | null = null;
  if (/^\d{6}$/.test(ticker)) {
    target = resolveAssetDetailPath({ assetClass: 'KR_STOCK', market: 'KR', symbol: ticker, canonicalSymbol: ticker, backPath });
  }
  useEffect(() => {
    if (target) navigate(target, { replace: true });
  }, [navigate, target]);
  return target ? <PageFallback /> : <Redirect to="/office" replace />;
}

function ApprovedRouter() {
  return (
    <Suspense fallback={<PageFallback />}>
      <Switch>
        <Route path="/" component={FloorAccess} />
        <Route path="/office" component={FloorAccess} />
        <Route path="/trading" component={FloorAccess} />
        <Route path="/lab" component={FloorAccess} />
        <Route path="/scanner" component={FloorAccess} />
        <Route path="/hunter" component={FloorAccess} />
        <Route path="/stock/:ticker" component={LegacyStockDetailRedirect} />
        {/* E2E 서버에서만 켜지는 회귀 하네스 경로. 프로덕션에서는 빈 배열이다. */}
        {E2E_LEGACY_ROUTES}
        {/* 지운 화면으로 들어오는 예전 링크는 사무실로 보낸다(404 를 만들지 않는다). */}
        <Route>
          <Redirect to="/office" replace />
        </Route>
      </Switch>
    </Suspense>
  );
}

function RootRouter() {
  return (
    <Suspense fallback={<PageFallback />}>
      <Switch>
        {E2E_PHASE_ROUTES}
        <Route path="/login" component={AccountPage} />
        <Route component={AuthenticatedApp} />
      </Switch>
    </Suspense>
  );
}

/**
 * 회원 권한 확인이 잠깐 지연될 때 보여주는 화면.
 * 계정 페이지(로그인·비밀번호·계좌/거래키 연결)로 넘어가 버리지 않고, 현재 화면 위에서
 * 다시 확인만 할 수 있게 한다. 실패 원인을 지어내지 않고 서버가 준 안내만 그대로 보여준다.
 */
function AuthBootstrapRetryScreen() {
  const auth = useAuth();
  if (auth.loading) return <PageFallback />;
  return (
    <main
      data-testid="auth-bootstrap-retry"
      className="flex h-full min-h-0 items-center justify-center overflow-y-auto bg-background p-5"
    >
      <section className="w-full max-w-sm rounded-3xl border border-card-border bg-card p-6 text-center shadow-sm">
        <h1 className="text-lg font-black text-foreground">계정 상태를 다시 확인하고 있습니다.</h1>
        <p className="mt-2 break-words text-sm leading-6 text-muted-foreground">{auth.bootstrapError ?? '잠시 후 다시 시도해 주세요.'}</p>
        <button
          type="button"
          onClick={() => auth.retryBootstrap()}
          data-testid="auth-bootstrap-retry-button"
          className="mt-4 min-h-11 w-full rounded-2xl bg-primary px-4 py-3 text-sm font-extrabold text-primary-foreground"
        >
          다시 확인
        </button>
      </section>
    </main>
  );
}

function AuthenticatedApp() {
  const auth = useAuth();
  useEffect(() => {
    if (!auth.isApproved) return;
    // 로그인 직후 로그인/계정 화면 청크를 미리 받아 둔다(오프라인 재진입 대비).
    // 첫 차트 요청과 겹치지 않도록 화면이 자리 잡은 뒤로 미룬다.
    const timer = window.setTimeout(() => { void import('@/pages/account'); }, 4_000);
    return () => window.clearTimeout(timer);
  }, [auth.isApproved]);
  useEffect(() => {
    if (!auth.isApproved) return;
    // 환경설정 버튼 반응 개선: 팝업 청크를 화면이 자리 잡은 뒤 미리 받아 둔다.
    // (처음 누를 때 청크를 내려받느라 늦게 뜨던 문제. 서로 겹치지 않게 시차를 둔다.)
    const timers = [
      window.setTimeout(() => { void import('@/components/settings-modal'); }, 1_200),
      window.setTimeout(() => { void import('@/components/auto-trade-modal'); }, 2_200),
      window.setTimeout(() => { void import('@/components/account-link-modal'); }, 3_200),
    ];
    return () => timers.forEach((timerId) => window.clearTimeout(timerId));
  }, [auth.isApproved]);
  if (auth.loading) return <PageFallback />;
  // 권한 확인 지연/실패는 계정 화면으로 보내지 않고 이 자리에서 재시도한다.
  if (auth.configured && auth.user && (auth.bootstrapError || !auth.profile)) {
    return <AuthBootstrapRetryScreen />;
  }
  if (!auth.configured || !auth.isApproved) return <Suspense fallback={<PageFallback />}><AccountPage /></Suspense>;
  // 보호된 제품 화면은 기본 정보 권한(canAccessBasicInfo)을 가진 승인 회원만 연다.
  return (
    <>
      <AutoBackupSync />
      <CapabilityGate capability="canAccessBasicInfo">
        <ApprovedRouter />
      </CapabilityGate>
    </>
  );
}

function App() {
  return (
    <AppErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <SettingsProvider>
            <TooltipProvider>
              <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, '')}>
                <AppShell>
                  <RouteErrorBoundary>
                    <RootRouter />
                  </RouteErrorBoundary>
                </AppShell>
              </WouterRouter>
              <Toaster />
            </TooltipProvider>
          </SettingsProvider>
        </AuthProvider>
      </QueryClientProvider>
    </AppErrorBoundary>
  );
}

export default App;
