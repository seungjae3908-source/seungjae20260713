/**
 * `/` PIXEL FLOOR — 앱의 첫 화면이자 뼈대.
 *
 * 위에 큰 탭 두 개: 사무실 / 트레이딩. 사무실은 한 층짜리 평면도(부서 6개 + 로비 콘솔),
 * 트레이딩은 남긴 세 기능(연구소·차트분석·자동매매)의 입구다.
 *
 * 정직 규칙: 서버 상태를 못 읽으면 0 이나 '정상'이 아니라 '확인 불가'로 쓴다.
 */
import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '@/lib/auth';
import { useLocation } from 'wouter';
import { OfficeFloor, type RoomState } from '@/components/pixel/office-scene';
import { PixelButton, PixelChip, PixelPanel, PixelTabs } from '@/components/pixel/ui';
import { authorizedFetch } from '@/lib/auth-fetch';
import { PIXEL, PIXEL_MONO, PIXEL_SANS, clockText, wonText, type FloorLine, type RoomId } from '@/lib/pixel-floor';
import { APP_ROUTES } from '@/lib/app-navigation';

type Tab = 'office' | 'trading';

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
    const response = await authorizedFetch('/api/research/tauric/latest', { signal });
    if (!response.ok) return { kind: 'unknown', text: UNKNOWN };
    const body = await response.json() as {
      available?: boolean;
      reason?: string | null;
      runs?: Array<{ question?: string; runAt?: string | null; status?: string }>;
    };
    const run = body.runs?.[0];
    if (!body.available || !run?.question) return { kind: 'unknown', text: oneLine(body.reason) ?? '기록 없음' };
    return { kind: 'ok', question: run.question, runAt: run.runAt ?? null, status: run.status ?? 'UNKNOWN' };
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

function stampText(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export default function FloorPage({ forceTab }: { forceTab?: Tab } = {}) {
  const [location, navigate] = useLocation();
  const auth = useAuth();
  const now = useClock();
  const memberName = auth.displayName?.trim() || '회원';
  const tab: Tab = forceTab ?? (location.startsWith('/trading') ? 'trading' : 'office');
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

  const openRoom = useCallback((href: string) => navigate(href), [navigate]);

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

  const states: Record<RoomId, RoomState> = {
    research: research.kind === 'ok'
      ? { text: `최근 조사 ${clockText(research.runAt)}`, tone: 'ok' }
      : { text: research.text, tone: 'idle' },
    chart: { text: '화면에서 요청', tone: 'idle' },
    auto: auto.kind === 'ok'
      ? { text: auto.text, tone: auto.blocked ? 'error' : auto.active ? 'ok' : 'warn' }
      : { text: auto.text, tone: 'idle' },
    risk: risk.kind === 'ok'
      ? { text: riskText, tone: 'warn' }
      : { text: risk.text, tone: 'idle' },
    order: orders.kind === 'ok'
      ? { text: orders.names.length ? orders.names.join('·') : '연결 없음', tone: orders.connected ? 'ok' : 'idle' }
      : { text: orders.text, tone: 'idle' },
    record: { text: '일지 화면', tone: 'idle' },
  };

  const lines: FloorLine[] = [];
  lines.push(research.kind === 'ok'
    ? { room: 'research', text: `최근 조사 ${clockText(research.runAt)} · ${research.status} · ${research.question}`, tone: 'ok' }
    : { room: 'research', text: `리서치 기록 ${research.text}`, tone: 'idle' });
  lines.push(auto.kind === 'ok'
    ? { room: 'auto', text: auto.blocked ? '안전 게이트가 주문을 막고 있습니다' : auto.active ? '자동매매 가동 중' : '자동매매 대기 (자동 실행 꺼짐)', tone: auto.blocked ? 'error' : auto.active ? 'ok' : 'warn' }
    : { room: 'auto', text: `자동매매 상태 ${auto.text}`, tone: 'idle' });
  lines.push(risk.kind === 'ok'
    ? { room: 'risk', text: riskText, tone: 'warn' }
    : { room: 'risk', text: `한도 ${risk.text}`, tone: 'idle' });
  lines.push(orders.kind === 'ok'
    ? { room: 'order', text: orders.connected ? `거래소 연결 ${orders.connected}곳 — ${orders.names.join(', ')}` : '거래소 연결 없음 (계좌 화면에서 키 등록)', tone: orders.connected ? 'ok' : 'idle' }
    : { room: 'order', text: `거래소 연결 ${orders.text}`, tone: 'idle' });
  lines.push({ room: 'chart', text: '차트분석은 화면에서 직접 요청합니다 (자동 실행 없음)', tone: 'idle' });
  lines.push({ room: 'record', text: '기록·보고는 일지 화면에서 확인합니다', tone: 'idle' });

  const bulletin = auto.kind === 'ok' && auto.blocked
    ? { text: '자동매매 차단 — 안전 게이트가 주문을 막고 있습니다', tone: 'error' as const }
    : research.kind === 'ok'
      ? { text: `최근 리서치 ${clockText(research.runAt)} · ${research.question}`, tone: 'ok' as const }
      : { text: '표시할 상태를 확인하는 중입니다', tone: 'idle' as const };

  return (
    <div
      data-testid="pixel-floor-page"
      style={{ height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column', background: PIXEL.bg, color: PIXEL.text, fontFamily: PIXEL_SANS }}
    >
      <header style={{ flexShrink: 0, borderBottom: `1px solid ${PIXEL.line}`, background: PIXEL.shell }}>
        <div style={{ display: 'flex', alignItems: 'stretch', gap: 6, padding: 6 }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <PixelTabs<Tab>
              size="lg"
              value={tab}
              onChange={(next) => navigate(next === 'office' ? '/' : '/trading')}
              tabs={[{ id: 'office', label: '사무실' }, { id: 'trading', label: '트레이딩' }]}
            />
          </div>
          <button
            type="button"
            aria-label="설정"
            onClick={() => navigate(APP_ROUTES.settings)}
            style={{ width: 44, border: `1px solid ${PIXEL.line}`, background: PIXEL.panel, color: PIXEL.textMuted, fontSize: 18, cursor: 'pointer' }}
          >
            ⚙
          </button>
        </div>
        {/* 상태 줄 — 아이디 · 온라인 · 진행 요청 · 현재 시각 (폰에서 넘치지 않게 한 줄 고정) */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '0 10px 6px',
            fontFamily: PIXEL_MONO,
            fontSize: 10.5,
            lineHeight: 1.5,
            color: PIXEL.textMuted,
            minWidth: 0,
            overflow: 'hidden',
          }}
        >
          <span style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, whiteSpace: 'nowrap' }}>
            <span style={{ color: PIXEL.text, maxWidth: 96, overflow: 'hidden', textOverflow: 'ellipsis' }}>{memberName}</span>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: PIXEL.green }}>
              <span className="px-blink" aria-hidden="true" style={{ width: 6, height: 6, background: PIXEL.green, display: 'inline-block' }} />
              온라인
            </span>
            <span>진행요청 없음</span>
            <span style={{ color: PIXEL.text }}>{stampText(now)}</span>
          </span>
        </div>
      </header>

      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain', padding: 10, display: 'flex', flexDirection: 'column', gap: 10 }}>
        {tab === 'office' ? (
          <>
            <OfficeFloor
              states={states}
              bulletin={bulletin}
              onOpenRoom={openRoom}
              consoleLines={lines}
              consoleEmpty="아직 표시할 상태가 없습니다"
            />
          </>
        ) : (
          <>
            <h1 style={{ margin: 0, fontSize: 17, color: PIXEL.gold }}>트레이딩</h1>
            <div style={{ display: 'grid', gap: 10, gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))' }}>
              <TradeCard
                title="AI 연구소"
                subtitle="질문 → 조사 → 보고서"
                status={research.kind === 'ok' ? `최근 ${clockText(research.runAt)}` : research.text}
                tone={research.kind === 'ok' ? 'ok' : 'idle'}
                onOpen={() => navigate(APP_ROUTES.aiResearchTeam)}
              />
              <TradeCard
                title="AI 차트분석"
                subtitle="차트 · 지표 · 시나리오"
                status="화면에서 요청"
                tone="idle"
                onOpen={() => navigate(APP_ROUTES.aiChart)}
              />
              <TradeCard
                title="자동매매"
                subtitle="비트겟 실주문 · 업비트 현물 · 키움·토스 주식"
                status={auto.kind === 'ok' ? auto.text : auto.text}
                tone={auto.kind === 'ok' ? (auto.blocked ? 'error' : auto.active ? 'ok' : 'warn') : 'idle'}
                onOpen={() => navigate(APP_ROUTES.autoTrading)}
              />
            </div>
            <PixelPanel title="오늘의 원칙">
              <ul style={{ margin: 0, paddingLeft: 18, fontFamily: PIXEL_MONO, fontSize: 11, lineHeight: 1.8, color: PIXEL.textMuted }}>
                <li>리서치·차트 결과는 의견입니다. 증거가 아니고 주문 권한도 아닙니다.</li>
                <li>자동매매는 안전 게이트를 통과할 때만 주문합니다. 막히면 화면에 그대로 표시합니다.</li>
                <li>모르는 값은 0 이 아니라 <span style={{ color: PIXEL.text }}>—</span> 또는 <span style={{ color: PIXEL.text }}>확인 불가</span>로 씁니다.</li>
              </ul>
            </PixelPanel>
          </>
        )}
      </div>
    </div>
  );
}

function TradeCard({
  title,
  subtitle,
  status,
  tone,
  onOpen,
}: {
  title: string;
  subtitle: string;
  status: string;
  tone: 'ok' | 'warn' | 'error' | 'idle';
  onOpen: () => void;
}) {
  return (
    <PixelPanel title={title} right={<PixelChip tone={tone}>{status}</PixelChip>}>
      <p style={{ margin: '0 0 10px', fontFamily: PIXEL_MONO, fontSize: 11, color: PIXEL.textMuted, lineHeight: 1.7 }}>{subtitle}</p>
      <PixelButton tone="gold" onClick={onOpen}>열기</PixelButton>
    </PixelPanel>
  );
}
