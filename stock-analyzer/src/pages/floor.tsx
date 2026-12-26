/**
 * `/` PIXEL FLOOR — 앱의 첫 화면이자 뼈대.
 *
 * 위에 큰 탭 두 개: 연구소 / 트레이딩. 연구소는 4시장 선택 → 차트 → 평면도(부서 6개) →
 * 차트 분석 → 에이전트 콘솔 순서이고, 트레이딩은 4시장 선택 → 차트 → 대시보드 → 자동매매 설정이다.
 *
 * 정직 규칙: 서버 상태를 못 읽으면 0 이나 '정상'이 아니라 '확인 불가'로 쓴다.
 */
import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { AnalysisSelectionProvider } from '@/lib/analysis-selection';
import { AssetModeProvider } from '@/lib/asset-mode';
import { useAuth } from '@/lib/auth';
import { useLocation } from 'wouter';
import { PixelTabs } from '@/components/pixel/ui';
import { TradingConsole, prefetchFloorCharts } from '@/components/pixel/trading-console';
import { useQueryClient } from '@tanstack/react-query';
import { ResearchLab } from '@/components/pixel/research-lab';
import { LoginGate } from '@/components/pixel/login-gate';
import { authorizedFetch } from '@/lib/auth-fetch';
import { PIXEL, PIXEL_MONO, PIXEL_SANS, clockText, wonText, type FloorLine } from '@/lib/pixel-floor';
import { APP_ROUTES } from '@/lib/app-navigation';
import { openSettingsModal } from '@/lib/settings-modal';

type Tab = 'office' | 'lab' | 'trading' | 'scanner' | 'hunter' | 'settings';

/** 신호검색기 — 4시장 스캐너 + 13인 연구위원회 합의 표시. 사용자가 탭을 열 때만 내려받는다. */
const SignalScannerPage = lazy(() => import('@/pages/signal-scanner'));

/** 바닥헌터 — 상승 초기 후보 조건검색기(관찰 전용, 주문 없음). */
const BottomHunterPage = lazy(() => import('@/pages/bottom-hunter'));

type ResearchStatus =
  | { kind: 'ok'; question: string; runAt: string | null; status: string }
  | { kind: 'unknown'; text: string };

type AutoStatus =
  | { kind: 'ok'; active: boolean; blocked: boolean; text: string }
  | { kind: 'unknown'; text: string };

type RiskStatus =
  | { kind: 'ok'; capital: number | null; dayPercent: number | null; weekPercent: number | null }
  | { kind: 'unknown'; text: string };

type OrderStatus =
  | { kind: 'ok'; connected: number; names: string[] }
  | { kind: 'unknown'; text: string };

const UNKNOWN = '확인 불가';

function oneLine(value: string | null | undefined): string | null {
  if (!value) return null;
  const text = value.replace(/_/gu, ' ').trim();
  return text.length ? text : null;
}

async function readResearch(signal: AbortSignal): Promise<ResearchStatus> {
  try {
    // 연구 현황(/api/research/overview)을 읽는다. 예전 tauric 질문 답변에는 시험 질문
    // ('비트코인을 한 문장으로 설명해줘')이 최신 연구처럼 남아 있었다(2026-12-22 지적).
    const response = await authorizedFetch('/api/research/overview', { signal });
    if (!response.ok) return { kind: 'unknown', text: UNKNOWN };
    const body = await response.json() as {
      state?: { latestCycleAt?: number | string | null };
      research?: { status?: string; failedTasks?: number; blockedDataTasks?: number };
      factory?: { firstZero?: string | null };
    };
    const research = body.research;
    if (!research?.status) return { kind: 'unknown', text: '기록 없음' };
    const latestCycle = body.state?.latestCycleAt;
    const runAt = typeof latestCycle === 'number' && Number.isFinite(latestCycle)
      ? new Date(latestCycle).toISOString()
      : typeof latestCycle === 'string' ? latestCycle : null;
    const status = research.status === 'attention'
      ? '점검 필요'
      : research.status === 'ok' || research.status === 'healthy' ? '정상' : oneLine(research.status) ?? '상태 미상';
    const question = body.factory?.firstZero === 'HUMAN_APPROVED_ADAPTIVE_POLICY_MISSING'
      ? '적응형 정책 대표 승인 대기'
      : `보류 ${research.blockedDataTasks ?? 0} · 실패 ${research.failedTasks ?? 0}`;
    return { kind: 'ok', question, runAt, status };
  } catch {
    return { kind: 'unknown', text: UNKNOWN };
  }
}

async function readAuto(signal: AbortSignal): Promise<AutoStatus> {
  try {
    const response = await authorizedFetch('/api/trade-automation/safety-gate', { signal });
    if (!response.ok) return { kind: 'unknown', text: UNKNOWN };
    const body = await response.json() as { overall?: string; blocked?: boolean; automaticEnabled?: boolean };
    const blocked = body.blocked === true || (typeof body.overall === 'string' && body.overall !== 'READY' && body.overall !== 'ALLOWED');
    return {
      kind: 'ok',
      active: body.automaticEnabled === true,
      blocked,
      text: blocked ? '차단' : body.automaticEnabled === true ? '가동' : '대기',
    };
  } catch {
    return { kind: 'unknown', text: UNKNOWN };
  }
}

async function readRisk(signal: AbortSignal): Promise<RiskStatus> {
  try {
    const response = await authorizedFetch('/api/trade-automation/status', { signal });
    if (!response.ok) return { kind: 'unknown', text: UNKNOWN };
    const body = await response.json() as {
      policy?: { totalCapitalKrw?: number; dailyLossLimitPercent?: number; weeklyLossLimitPercent?: number };
    };
    const policy = body.policy;
    if (!policy) return { kind: 'unknown', text: UNKNOWN };
    return {
      kind: 'ok',
      capital: typeof policy.totalCapitalKrw === 'number' ? policy.totalCapitalKrw : null,
      dayPercent: typeof policy.dailyLossLimitPercent === 'number' ? policy.dailyLossLimitPercent : null,
      weekPercent: typeof policy.weeklyLossLimitPercent === 'number' ? policy.weeklyLossLimitPercent : null,
    };
  } catch {
    return { kind: 'unknown', text: UNKNOWN };
  }
}

async function readOrders(signal: AbortSignal): Promise<OrderStatus> {
  try {
    const response = await authorizedFetch('/api/account-connections/status', { signal });
    if (!response.ok) return { kind: 'unknown', text: UNKNOWN };
    const body = await response.json() as {
      providers?: Record<string, { configured?: boolean; displayName?: string }>;
    };
    const providers = body.providers ?? {};
    const names = Object.entries(providers)
      .filter(([, value]) => value?.configured === true)
      .map(([id, value]) => value?.displayName ?? id);
    return { kind: 'ok', connected: names.length, names };
  } catch {
    return { kind: 'unknown', text: UNKNOWN };
  }
}

function useClock(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** 시계만 스스로 1초마다 갱신한다. (페이지 전체 리렌더 → 클릭 유실 방지) */
function FloorClock() {
  const now = useClock();
  return <span style={{ color: PIXEL.text, whiteSpace: 'nowrap' }} data-testid="floor-clock">{stampText(now)}</span>;
}

function stampText(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export default function FloorPage({ forceTab }: { forceTab?: Tab } = {}) {
  const [location, navigate] = useLocation();
  const auth = useAuth();
  const queryClient = useQueryClient();
  const memberName = auth.displayName?.trim() || '회원';
  // 연구소가 첫 화면이다. 트레이딩은 /trading 으로 들어간다.
  // 첫 화면은 연구실(가장 왼쪽 탭)이다. /office · /trading 으로 오면 그 탭을 연다.
  const tab: Tab = forceTab ?? (location.startsWith('/trading') ? 'trading' : location.startsWith('/office') ? 'office' : location.startsWith('/scanner') ? 'scanner' : location.startsWith('/hunter') ? 'hunter' : 'lab');
  // 환경설정 탭은 페이지 이동 없이 설정 팝업(자동매매·계좌연동·텔레그램)을 연다.
  const changeTab = useCallback((next: Tab) => {
    if (next === 'settings') { openSettingsModal('menu'); return; }
    if (next === 'lab') { navigate('/lab'); return; }
    if (next === 'scanner') { navigate('/scanner'); return; }
    if (next === 'hunter') { navigate('/hunter'); return; }
    navigate(next === 'office' ? '/office' : '/trading');
  }, [navigate]);
  // 차트를 보는 탭(트레이딩·분석실)에서만 백그라운드로 차트를 미리 받는다.
  // 연구실·신호검색기는 차트를 쓰지 않으므로 불필요한 4시장 차트 요청을 보내지 않는다.
  const chartsVisible = tab === 'trading' || tab === 'office';
  useEffect(() => {
    if (!auth.session || !chartsVisible) return;
    const timer = window.setTimeout(() => { prefetchFloorCharts(queryClient); }, 1200);
    return () => window.clearTimeout(timer);
  }, [auth.session, chartsVisible, queryClient]);
  const [research, setResearch] = useState<ResearchStatus>({ kind: 'unknown', text: '불러오는 중' });
  const [auto, setAuto] = useState<AutoStatus>({ kind: 'unknown', text: '불러오는 중' });
  const [risk, setRisk] = useState<RiskStatus>({ kind: 'unknown', text: '불러오는 중' });
  const [orders, setOrders] = useState<OrderStatus>({ kind: 'unknown', text: '불러오는 중' });

  useEffect(() => {
    const controller = new AbortController();
    void readResearch(controller.signal).then((next) => { if (!controller.signal.aborted) setResearch(next); });
    void readAuto(controller.signal).then((next) => { if (!controller.signal.aborted) setAuto(next); });
    void readRisk(controller.signal).then((next) => { if (!controller.signal.aborted) setRisk(next); });
    void readOrders(controller.signal).then((next) => { if (!controller.signal.aborted) setOrders(next); });
    return () => controller.abort();
  }, []);


  const riskText = risk.kind === 'ok'
    ? [
        risk.capital == null ? '자본 미확인' : wonText(risk.capital),
        risk.dayPercent == null ? '일손실 미확인' : `일 -${risk.dayPercent}%`,
        risk.weekPercent == null ? '주손실 미확인' : `주 -${risk.weekPercent}%`,
      ].join(' · ')
    : risk.text;

  const orderText = orders.kind === 'ok'
    ? orders.connected === 0 ? '연결 없음' : `연결 ${orders.connected}곳`
    : orders.text;

  // 정직 규칙: 서버 응답을 하나라도 실제로 받아야 '온라인'이라고 쓴다.
  const liveOk = research.kind === 'ok' || auto.kind === 'ok' || risk.kind === 'ok' || orders.kind === 'ok';
  // 첫 상태 요청 4개가 모두 응답 대기 중이면 실패가 아니라 '연결 중'으로 표시한다.
  // (대기 중인 1~4초 사이에 '확인 불가'가 잠깐 보이던 문제)
  const statusLoading = [research, auto, risk, orders].some((item) => item.kind === 'unknown' && item.text === '불러오는 중');

  const lines: FloorLine[] = [];
  lines.push(research.kind === 'ok'
    ? { room: 'research', text: `최근 연구 ${clockText(research.runAt)} · ${research.status} · ${research.question}`, tone: 'ok' }
    : { room: 'research', text: `연구 기록 ${research.text}`, tone: 'idle' });
  lines.push(auto.kind === 'ok'
    ? { room: 'futures', text: auto.blocked ? '안전 게이트가 주문을 막고 있습니다' : auto.active ? '자동매매 가동 중' : '자동매매 대기 (자동 실행 꺼짐)', tone: auto.blocked ? 'error' : auto.active ? 'ok' : 'warn' }
    : { room: 'futures', text: `자동매매 상태 ${auto.text}`, tone: 'idle' });
  lines.push(orders.kind === 'ok'
    ? { room: 'spot', text: orders.connected ? `거래소 연결 ${orders.connected}곳 — ${orders.names.join(', ')}` : '거래소 연결 없음 (계좌 화면에서 키 등록)', tone: orders.connected ? 'ok' : 'idle' }
    : { room: 'spot', text: `거래소 연결 ${orders.text}`, tone: 'idle' });
  lines.push(risk.kind === 'ok'
    ? { room: 'market', text: `리스크 한도 ${riskText}`, tone: 'warn' }
    : { room: 'market', text: `리스크 한도 ${risk.text}`, tone: 'idle' });

  return (
    <div
      data-testid="pixel-floor-page"
      style={{ height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column', background: PIXEL.bg, color: PIXEL.text, fontFamily: PIXEL_SANS }}
    >
      <header style={{ flexShrink: 0, borderBottom: `1px solid ${PIXEL.line}`, background: PIXEL.shell }}>
        {/* 최상단 상태 줄 — 아이디(화면 중앙) · 온라인 · 로그아웃, 시각은 로그아웃 아래 */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: '1fr auto 1fr',
            alignItems: 'center',
            gap: 8,
            padding: '4px 8px 2px',
            fontFamily: PIXEL_MONO,
            fontSize: 10.5,
            lineHeight: 1.45,
            color: PIXEL.textMuted,
            minWidth: 0,
          }}
        >
          <span aria-hidden="true" />
          <span
            data-testid="floor-member-name"
            style={{ color: PIXEL.text, maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textAlign: 'center' }}
          >
            {memberName}
          </span>
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 1, minWidth: 0 }}>
            <FloorClock />
            <span style={{ display: 'flex', alignItems: 'center', gap: 8, whiteSpace: 'nowrap' }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: liveOk ? PIXEL.green : PIXEL.textMuted }}>
                <span className={liveOk ? 'px-blink' : undefined} aria-hidden="true" style={{ width: 6, height: 6, background: liveOk ? PIXEL.green : PIXEL.textMuted, display: 'inline-block' }} />
                {liveOk ? '온라인' : statusLoading ? '연결 중' : '확인 불가'}
              </span>
              {auth.session ? (
                <button
                  type="button"
                  onClick={() => { void auth.signOut(); }}
                  data-testid="floor-logout"
                  style={{
                    fontFamily: PIXEL_SANS,
                    fontSize: 10,
                    color: PIXEL.textMuted,
                    background: 'transparent',
                    border: `1px solid ${PIXEL.line}`,
                    padding: '1px 6px',
                    cursor: 'pointer',
                  }}
                >
                  로그아웃
                </button>
              ) : null}
            </span>
          </div>
        </div>
        {/* 그 아래 큰 탭 — 연구실 · 트레이딩 · 환경설정 */}
        <div style={{ padding: '0 2px 2px' }}>
          <PixelTabs<Tab>
            size="lg"
            value={tab}
            onChange={changeTab}
            tabs={[
              { id: 'lab', label: '연구실' },
              { id: 'office', label: '분석실' },
              { id: 'scanner', label: '신호검색기' },
              { id: 'hunter', label: '바닥헌터' },
              { id: 'trading', label: '트레이딩' },
              ...(auth.session ? [{ id: 'settings' as const, label: '환경설정' }] : []),
            ]}
          />
        </div>
      </header>

      <div className="pixel-floor-body" style={{ flex: 1, minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain', padding: '2px 0', display: 'flex', flexDirection: 'column', gap: 2 }}>
        {!auth.session && !auth.loading ? (
          <LoginGate />
        ) : tab === 'lab' ? (
          // 연구실 = 4개 시장 부서 사무실 + 규칙 에이전트 리포터 보고서(2026-12-22 대표 지시).
          <ResearchLab />
        ) : tab === 'office' ? (
          <TradingConsole
            variant="office"
            onOpenAutoTrading={() => navigate(APP_ROUTES.autoTrading)}
            baseConsoleLines={lines}
          />
        ) : tab === 'scanner' ? (
          <AssetModeProvider>
            <AnalysisSelectionProvider>
              <Suspense fallback={<div style={{ padding: 16, fontFamily: PIXEL_MONO, fontSize: 12, color: PIXEL.textMuted }}>신호검색기 불러오는 중…</div>}>
                <SignalScannerPage embedded />
              </Suspense>
            </AnalysisSelectionProvider>
          </AssetModeProvider>
        ) : tab === 'hunter' ? (
          <Suspense fallback={<div style={{ padding: 16, fontFamily: PIXEL_MONO, fontSize: 12, color: PIXEL.textMuted }}>바닥헌터 불러오는 중…</div>}>
            <BottomHunterPage embedded />
          </Suspense>
        ) : (
          <TradingConsole
            onOpenAutoTrading={() => navigate(APP_ROUTES.autoTrading)}
          />
        )}
      </div>
    </div>
  );
}
