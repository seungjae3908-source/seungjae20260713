import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { authorizedFetch } from '@/lib/auth-fetch';
import { PIXEL, PIXEL_SANS } from '@/lib/pixel-floor';

/**
 * 자동매매 제어 — 단일 '자동' 버튼 + 중앙 정지 팝업 + 결과 확인 팝업.
 *
 * - '자동'  → POST /api/trade-automation/run           (자동 ON)
 * - '정지'  → 중앙 모달에서 [일시정지] / [긴급정지] 선택
 *     · 일시정지 → POST /api/trade-automation/run/pause
 *       (자동매매가 낸 미체결 진입 주문만 취소, 포지션·수동 주문 유지)
 *     · 긴급정지 → POST /api/trade-automation/run/emergency-stop
 *       (자동매매 미체결 진입 주문 취소 + 자동매매 진입 포지션만 reduce-only 청산)
 * - 결과는 화면 중앙 확인 팝업으로 보여주고 [확인]을 누르면 닫힌다.
 *   응답이 오면 화면 상태(자동 ON/OFF)를 즉시 바꾼다(서버 재조회를 기다리지 않는다).
 */

type StopResult = {
  ok?: boolean;
  error?: string;
  entryOrdersCanceled?: number;
  entryOrderCancelsPending?: number;
  entryOrderCancelFailures?: number;
  protectiveExitOrdersKept?: number;
  manualOrdersKept?: number;
  automaticPositionsFound?: number;
  automaticPositionsClosed?: number;
  automaticPositionCloseFailures?: number;
  manualPositionsTouched?: number;
  liveGate?: {
    armPresent?: boolean;
    warmupComplete?: boolean;
    entriesArmed?: boolean;
    newEntriesFailClosed?: boolean;
    marketScope?: string[];
    errorCode?: string | null;
  } | null;
  signalPipeline?: {
    entryCount?: number;
    status?: string | null;
    ageMinutes?: number | null;
    stale?: boolean;
    blockers?: string[];
  } | null;
};

type ResultPopup = { tone: 'ok' | 'stop'; title: string; body: string; detail: string };

const ERROR_TEXT: Record<string, string> = {
  GLOBAL_EMERGENCY_STOP_ACTIVE: '서버 전체 비상정지 중이라 시작할 수 없습니다.',
  MEMBER_TRADING_RESUME_REQUIRED: '긴급정지 상태입니다. 설정 탭에서 재개 준비를 먼저 해주세요.',
  AUTO_RUN_MARKET_REQUIRED: '자동매매를 켤 시장이 없습니다. 설정 탭에서 시장을 먼저 켜고 저장해주세요.',
  AUTO_RUN_LIVE_CONFIRMATION_REQUIRED: '실거래 시장은 한 번 확인이 필요합니다.',
  STOCK_LIVE_TRADING_BLOCKED: '주식 실거래가 차단되어 시작할 수 없습니다.',
};

function errorMessage(error: string | undefined) {
  return (error && ERROR_TEXT[error]) ?? '요청을 처리하지 못했습니다.';
}

/** ESC 키로 열린 팝업을 닫는다(모달 공통). */
function useEscape(active: boolean, close: () => void) {
  useEffect(() => {
    if (!active) return undefined;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, close]);
}

export function MarketRunControls({
  running,
  blocked,
  onChanged,
}: {
  running: boolean;
  blocked: boolean;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [stopOpen, setStopOpen] = useState(false);
  const [notice, setNotice] = useState('');
  const [result, setResult] = useState<ResultPopup | null>(null);
  // 서버 재조회 전에도 화면 상태가 즉시 바뀌도록 두는 지역 상태(응답 오면 덮어쓴다).
  const [localRunning, setLocalRunning] = useState<boolean | null>(null);

  useEffect(() => { setLocalRunning(null); }, [running]);
  const isRunning = localRunning ?? running;

  const closeStop = () => setStopOpen(false);
  const closeResult = () => setResult(null);
  useEscape(stopOpen, closeStop);
  useEscape(result !== null, closeResult);

  async function call(path: string, body: Record<string, unknown>) {
    setBusy(true);
    setNotice('');
    try {
      return await requestWithRetry(path, body);
    } finally {
      setBusy(false);
    }
  }

  async function requestWithRetry(path: string, body: Record<string, unknown>) {
    // 서버가 유휴 후 첫 요청에서 수십 초~2분 걸려 게이트웨이(Cloudflare)가 524를
    // 돌려주는 경우가 있다. 시작/정지 요청은 같은 값을 다시 보내도 결과가 같으므로
    // (이미 켜져 있으면 alreadyRunning) 짧은 타임아웃 + 재시도로 흡수한다.
    let lastAborted = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 45_000);
      try {
        const response = await authorizedFetch(path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        const payload = (await response.json().catch(() => null)) as (StopResult & { error?: string }) | null;
        if (!response.ok) {
          // 서버가 돌려준 사유는 그대로 보여주고 재시도하지 않는다.
          setNotice(errorMessage(payload?.error ?? undefined));
          return null;
        }
        return payload;
      } catch {
        lastAborted = controller.signal.aborted;
        if (attempt < 2) {
          setNotice('서버 응답이 느려 다시 시도하고 있습니다. 잠시만 기다려 주세요.');
          await new Promise((resolve) => setTimeout(resolve, 1200));
          continue;
        }
      } finally {
        clearTimeout(timer);
      }
    }
    setNotice(lastAborted
      ? '서버 응답이 없습니다. 잠시 후 다시 눌러 주세요.'
      : '요청이 실패했습니다. 잠시 후 다시 시도해 주세요.');
    return null;
  }

  async function startAuto() {
    const payload = await call('/api/trade-automation/run', {
      running: true,
      confirmation: { liveAutomaticWithoutPerOrderApproval: true },
    });
    if (!payload) return;
    setLocalRunning(true);
    const pipeline = payload.signalPipeline;
    // 작동 ON 직후 신호 파이프라인이 멈춰 있으면 "자동 ON인데 주문 0건"이 되므로
    // 이유를 같은 팝업에서 바로 알린다(거짓 '작동 중' 표시 방지).
    const pipelineLine = pipeline
      ? ` · 신호 ${pipeline.status ?? 'UNKNOWN'} · 진입후보 ${pipeline.entryCount ?? 0}건`
        + (pipeline.ageMinutes != null ? ` · ${pipeline.ageMinutes}분 전` : '')
        + (pipeline.stale ? ' (지연)' : '')
        + (pipeline.blockers?.length ? ` · 차단 ${pipeline.blockers.slice(0, 2).join(', ')}` : '')
      : '';
    // 실거래 게이트가 닫혀 있으면 '작동 중' 만 보여주지 않는다. 자동매매는
    // 켜졌지만 실주문이 나가지 않는 상태(무장 없음·워밍업 미완료)를 같이 알린다.
    const gate = payload.liveGate;
    const gateLine = gate
      ? gate.entriesArmed
        ? ` · 실거래 진입 가능(${(gate.marketScope ?? []).join(', ') || '범위 미설정'})`
        : ` · 실주문은 아직 나가지 않습니다(${gate.armPresent ? '워밍업/준비 미완료' : '실거래 무장 없음'})`
      : '';
    setResult({
      tone: 'ok',
      title: '자동매매 시작',
      body: gate && !gate.entriesArmed ? '자동매매가 켜졌습니다. 실주문은 준비 중입니다.' : '자동매매가 작동되었습니다.',
      detail: '켜진 시장의 적격 신호를 자동으로 처리합니다.' + gateLine + pipelineLine,
    });
    onChanged();
  }

  async function pause() {
    const payload = await call('/api/trade-automation/run/pause', {});
    if (!payload) return; // 팝업은 유지하고, 실패 사유는 팝업 안 notice 로 보여준다.
    setStopOpen(false);
    setLocalRunning(false);
    const canceled = payload.entryOrdersCanceled ?? 0;
    const kept = payload.manualOrdersKept ?? 0;
    setResult({
      tone: 'stop',
      title: '일시정지',
      body: '일시정지되었습니다. (자동매매 미체결 취소, 포지션 유지)',
      detail: `자동 미체결 ${canceled}건 취소 · 직접 낸 주문 ${kept}건은 그대로 두었습니다.`,
    });
    onChanged();
  }

  async function emergencyStop() {
    const payload = await call('/api/trade-automation/run/emergency-stop', {});
    if (!payload) return; // 팝업 유지 + 실패 사유 표시(버튼이 안 눌린 것처럼 보이지 않게).
    setStopOpen(false);
    setLocalRunning(false);
    const found = payload.automaticPositionsFound ?? 0;
    const closed = payload.automaticPositionsClosed ?? 0;
    const failed = payload.automaticPositionCloseFailures ?? 0;
    const canceled = payload.entryOrdersCanceled ?? 0;
    const kept = payload.manualOrdersKept ?? 0;
    setResult({
      tone: 'stop',
      title: '긴급정지',
      body: found === 0
        ? '긴급정지 되었습니다. (자동 진입 포지션 없음 · 미체결 취소만 수행)'
        : '긴급정지 되었습니다. (자동매매 미체결 취소 및 자동 진입 포지션 시장가 청산)',
      detail: `자동 진입 포지션 ${found}건 중 ${closed}건 청산 요청`
        + (failed > 0 ? ` · ${failed}건 실패` : '')
        + ` · 자동 미체결 ${canceled}건 취소 · 직접 낸 주문 ${kept}건 유지`,
    });
    onChanged();
  }

  const buttonStyle = (tone: 'gold' | 'red' | 'line', disabled: boolean) => ({
    padding: '6px 12px',
    border: `1px solid ${tone === 'line' ? PIXEL.line : tone === 'gold' ? PIXEL.gold : '#ef4444'}`,
    background: tone === 'line' ? 'transparent' : tone === 'gold' ? 'rgba(212,175,55,0.14)' : 'rgba(239,68,68,0.14)',
    color: tone === 'line' ? PIXEL.text : tone === 'gold' ? PIXEL.gold : '#fca5a5',
    fontFamily: PIXEL_SANS,
    fontSize: 11.5,
    fontWeight: 700,
    cursor: disabled ? 'not-allowed' : 'pointer',
    opacity: disabled ? 0.45 : 1,
    borderRadius: 6,
    whiteSpace: 'nowrap' as const,
  });

  const overlay = (onDismiss: () => void, children: React.ReactNode) => createPortal(
    <div
      data-testid="run-popup-backdrop"
      style={{
        position: 'fixed', inset: 0, zIndex: 2000,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        padding: 16, background: 'rgba(0,0,0,0.62)',
      }}
      onClick={(event) => { if (event.target === event.currentTarget) onDismiss(); }}
    >
      <div
        role="dialog"
        aria-modal="true"
        style={{
          width: 'min(420px, 100%)',
          border: `1px solid ${PIXEL.line}`,
          background: PIXEL.shell,
          borderRadius: 10,
          padding: 16,
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
          boxShadow: '0 20px 60px rgba(0,0,0,0.55)',
        }}
      >
        {children}
      </div>
    </div>,
    document.body,
  );

  return (
    <section
      aria-label="자동매매 제어"
      data-testid="market-run-controls"
      style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 6, textAlign: 'center' }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, flexWrap: 'wrap', width: '100%' }}>
        {/* 문구는 지운다. 화면에는 버튼 하나만 남기고, 상태는 버튼 라벨/색으로만 보여준다.
            (테스트가 참조하는 상태 식별자는 화면에 보이지 않게 숨겨 둔다.) */}
        <span data-testid="market-run-state" className="sr-only" aria-hidden="true">{isRunning ? 'RUNNING' : 'STOPPED'}</span>
        {/* 버튼 1개로 통일: 꺼져 있으면 '자동 시작', 켜져 있으면 '정지'.
            정지 방식(일시정지/긴급정지)은 기존 확인 팝업에서 그대로 고른다. */}
        <button
          type="button"
          data-testid={isRunning ? 'auto-run-stop' : 'auto-run-start'}
          data-auto-run-state={isRunning ? 'running' : 'stopped'}
          disabled={busy || (!isRunning && blocked)}
          onClick={() => {
            if (isRunning) { setNotice(''); setStopOpen(true); return; }
            void startAuto();
          }}
          style={{ ...buttonStyle(isRunning ? 'red' : 'gold', busy || (!isRunning && blocked)), minWidth: 132, minHeight: 36, fontSize: 13 }}
        >
          {busy ? '처리 중…' : isRunning ? '정지' : '자동 시작'}
        </button>
      </div>
      {notice ? (
        <p role="alert" data-testid="market-run-notice" style={{ margin: 0, fontFamily: PIXEL_SANS, fontSize: 11, lineHeight: 1.5, color: '#fca5a5' }}>
          {notice}
        </p>
      ) : null}

      {stopOpen ? overlay(closeStop, (
        <div data-testid="stop-choice-modal" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <h2 style={{ margin: 0, fontFamily: PIXEL_SANS, fontSize: 15, fontWeight: 800, color: PIXEL.text }}>정지 방식 선택</h2>
          <p style={{ margin: 0, fontFamily: PIXEL_SANS, fontSize: 11.5, lineHeight: 1.6, color: PIXEL.textMuted }}>
            일시정지는 자동매매가 낸 미체결 주문만 취소하고 보유 포지션은 유지합니다.
            긴급정지는 자동매매가 진입한 포지션만 시장가로 청산하며, 직접 낸 주문과 포지션은 건드리지 않습니다.
          </p>
          {notice ? (
            <p role="alert" data-testid="stop-choice-notice" style={{ margin: 0, fontFamily: PIXEL_SANS, fontSize: 11.5, lineHeight: 1.6, color: '#fca5a5', fontWeight: 700 }}>
              {notice}
            </p>
          ) : null}
          <div style={{ display: 'flex', gap: 8, justifyContent: 'center', alignItems: 'center', flexWrap: 'wrap', width: '100%' }}>
            <button type="button" data-testid="stop-choice-cancel" disabled={busy} onClick={closeStop} style={buttonStyle('line', busy)}>
              닫기
            </button>
            <button type="button" data-testid="stop-choice-pause" disabled={busy} onClick={() => void pause()} style={buttonStyle('gold', busy)}>
              {busy ? '처리 중…' : '일시정지'}
            </button>
            <button type="button" data-testid="stop-choice-emergency" disabled={busy} onClick={() => void emergencyStop()} style={buttonStyle('red', busy)}>
              {busy ? '처리 중…' : '긴급정지'}
            </button>
          </div>
        </div>
      )) : null}

      {result ? overlay(closeResult, (
        <div data-testid="run-result-modal" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <h2 style={{ margin: 0, fontFamily: PIXEL_SANS, fontSize: 15, fontWeight: 800, color: result.tone === 'ok' ? PIXEL.gold : '#fca5a5' }}>
            {result.title}
          </h2>
          <p data-testid="run-result-body" style={{ margin: 0, fontFamily: PIXEL_SANS, fontSize: 12.5, lineHeight: 1.6, color: PIXEL.text }}>
            {result.body}
          </p>
          <p data-testid="run-result-detail" style={{ margin: 0, fontFamily: PIXEL_SANS, fontSize: 11, lineHeight: 1.55, color: PIXEL.textMuted }}>
            {result.detail}
          </p>
          <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', width: '100%' }}>
            <button type="button" data-testid="run-result-confirm" onClick={closeResult} style={buttonStyle('gold', false)}>
              확인
            </button>
          </div>
        </div>
      )) : null}
    </section>
  );
}

export default MarketRunControls;
