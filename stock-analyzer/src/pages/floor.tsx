/**
 * `/` PIXEL FLOOR — 앱의 첫 화면이자 뼈대.
 *
 * 위에 큰 탭 두 개: 사무실 / 트레이딩. 사무실은 직원·방·콘솔, 트레이딩은 남긴 세 기능
 * (AI 연구소 · AI 차트분석 · 자동매매)의 입구다. 화면 전체가 픽셀 톤을 쓴다.
 *
 * 정직 규칙: 서버 상태를 못 읽으면 0 이나 '정상'이 아니라 '확인 불가'로 쓴다.
 */
import { useCallback, useEffect, useState } from 'react';
import { useLocation } from 'wouter';
import { AgentConsole, OfficeScene, type RoomState } from '@/components/pixel/office-scene';
import { PixelButton, PixelChip, PixelPanel, PixelTabs } from '@/components/pixel/ui';
import { authorizedFetch } from '@/lib/auth-fetch';
import { PIXEL, PIXEL_MONO, PIXEL_SANS, clockText, type FloorLine, type RoomId } from '@/lib/pixel-floor';
import { APP_ROUTES } from '@/lib/app-navigation';

type Tab = 'office' | 'trading';

type ResearchStatus = { kind: 'ok'; question: string; runAt: string | null; status: string } | { kind: 'unknown'; text: string };
type AutoStatus = { kind: 'ok'; active: boolean; blocked: boolean; text: string } | { kind: 'unknown'; text: string };

function unknownResearch(reason: string): ResearchStatus {
  return { kind: 'unknown', text: reason };
}

async function readResearch(signal: AbortSignal): Promise<ResearchStatus> {
  try {
    const response = await authorizedFetch('/api/research/tauric/latest', { signal });
    if (!response.ok) return unknownResearch('확인 불가');
    const body = await response.json() as {
      available?: boolean;
      reason?: string | null;
      runs?: Array<{ question?: string; runAt?: string | null; status?: string }>;
    };
    const run = body.runs?.[0];
    if (!body.available || !run?.question) return unknownResearch(oneLine(body.reason) ?? '기록 없음');
    return { kind: 'ok', question: run.question, runAt: run.runAt ?? null, status: run.status ?? 'UNKNOWN' };
  } catch {
    return unknownResearch('확인 불가');
  }
}

async function readAuto(signal: AbortSignal): Promise<AutoStatus> {
  try {
    const response = await authorizedFetch('/api/trade-automation/safety-gate', { signal });
    if (!response.ok) return { kind: 'unknown', text: '확인 불가' };
    const body = await response.json() as { overall?: string; blocked?: boolean; automaticEnabled?: boolean };
    const blocked = body.blocked === true || (typeof body.overall === 'string' && body.overall !== 'READY' && body.overall !== 'ALLOWED');
    return {
      kind: 'ok',
      active: body.automaticEnabled === true,
      blocked,
      text: blocked ? '차단' : body.automaticEnabled === true ? '가동' : '대기',
    };
  } catch {
    return { kind: 'unknown', text: '확인 불가' };
  }
}

function oneLine(value: string | null | undefined): string | null {
  if (!value) return null;
  const text = value.replace(/_/gu, ' ').trim();
  return text.length ? text : null;
}

export default function FloorPage({ forceTab }: { forceTab?: Tab } = {}) {
  const [location, navigate] = useLocation();
  const tab: Tab = forceTab ?? (location.startsWith('/trading') ? 'trading' : 'office');
  const [research, setResearch] = useState<ResearchStatus>({ kind: 'unknown', text: '불러오는 중' });
  const [auto, setAuto] = useState<AutoStatus>({ kind: 'unknown', text: '불러오는 중' });

  useEffect(() => {
    const controller = new AbortController();
    void readResearch(controller.signal).then((next) => { if (!controller.signal.aborted) setResearch(next); });
    void readAuto(controller.signal).then((next) => { if (!controller.signal.aborted) setAuto(next); });
    return () => controller.abort();
  }, []);

  const openRoom = useCallback((href: string) => navigate(href), [navigate]);

  const states: Record<RoomId, RoomState> = {
    research: research.kind === 'ok'
      ? { text: `최근 조사 ${clockText(research.runAt)}`, tone: 'ok' }
      : { text: research.text, tone: 'idle' },
    chart: { text: '상태 미연결', tone: 'idle' },
    auto: auto.kind === 'ok'
      ? { text: auto.text, tone: auto.blocked ? 'error' : auto.active ? 'ok' : 'warn' }
      : { text: auto.text, tone: 'idle' },
    desk: { text: '요약은 콘솔에', tone: 'idle' },
  };

  const lines: FloorLine[] = [];
  if (research.kind === 'ok') {
    lines.push({ room: 'research', text: `최근 조사 ${clockText(research.runAt)} · ${research.status} · ${research.question}`, tone: 'ok' });
  } else {
    lines.push({ room: 'research', text: `리서치 기록 ${research.text}`, tone: 'idle' });
  }
  if (auto.kind === 'ok') {
    lines.push({ room: 'auto', text: auto.blocked ? '안전 게이트가 주문을 막고 있습니다' : auto.active ? '자동매매 가동 중' : '자동매매 대기 (자동 실행 꺼짐)', tone: auto.blocked ? 'error' : auto.active ? 'ok' : 'warn' });
  } else {
    lines.push({ room: 'auto', text: `자동매매 상태 ${auto.text}`, tone: 'idle' });
  }
  lines.push({ room: 'chart', text: '차트분석은 화면에서 직접 요청합니다 (자동 실행 없음)', tone: 'idle' });
  lines.push({ room: 'desk', text: '연구·차트·자동매매 결과는 증거가 아니며, 주문 권한은 회원 설정과 게이트를 따릅니다', tone: 'idle' });

  return (
    <div
      data-testid="pixel-floor-page"
      style={{
        height: '100%',
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        background: PIXEL.bg,
        color: PIXEL.text,
        fontFamily: PIXEL_SANS,
      }}
    >
      {/* 상단 바 — 큰 탭 두 개 */}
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
            style={{
              width: 44,
              border: `1px solid ${PIXEL.line}`,
              background: PIXEL.panel,
              color: PIXEL.textMuted,
              fontSize: 18,
              cursor: 'pointer',
            }}
          >
            ⚙
          </button>
        </div>
      </header>

      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain', padding: 10, display: 'flex', flexDirection: 'column', gap: 10 }}>
        {tab === 'office' ? (
          <>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <h1 style={{ margin: 0, fontSize: 17, color: PIXEL.gold, letterSpacing: '0.02em' }}>PIXEL TRADING FLOOR</h1>
              <PixelChip tone="idle">직원 {Object.keys(states).length}명</PixelChip>
              <span style={{ marginLeft: 'auto', fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>실제 상태만 표시</span>
            </div>
            <div className="px-scanlines" style={{ flex: '0 0 auto', display: 'flex' }}>
              <div style={{ flex: 1, minWidth: 0, display: 'flex' }}>
                <OfficeScene states={states} onOpenRoom={openRoom} />
              </div>
            </div>
            <div style={{ flex: '1 1 auto', minHeight: 150, display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'stretch' }}>
              <AgentConsole lines={lines} empty="아직 표시할 상태가 없습니다" style={{ flex: '1 1 320px' }} />
              <PixelPanel title="오늘 요약" style={{ flex: '0 1 300px', minWidth: 240 }}>
                <dl style={{ margin: 0, display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '4px 10px', fontFamily: PIXEL_MONO, fontSize: 11 }}>
                  <dt style={{ color: PIXEL.textMuted }}>리서치</dt>
                  <dd style={{ margin: 0, color: research.kind === 'ok' ? PIXEL.text : PIXEL.textMuted }}>
                    {research.kind === 'ok' ? `최근 ${clockText(research.runAt)}` : research.text}
                  </dd>
                  <dt style={{ color: PIXEL.textMuted }}>자동매매</dt>
                  <dd style={{ margin: 0, color: PIXEL.textMuted }}>{auto.kind === 'ok' ? auto.text : auto.text}</dd>
                  <dt style={{ color: PIXEL.textMuted }}>주문 권한</dt>
                  <dd style={{ margin: 0, color: PIXEL.textMuted }}>게이트가 막으면 실행 안 됨</dd>
                </dl>
              </PixelPanel>
            </div>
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
                subtitle="비트겟 실주문 · 업비트 현물 · 키움 주식"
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
