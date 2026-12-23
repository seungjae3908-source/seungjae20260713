import { useState } from 'react';
import { createPortal } from 'react-dom';
import { authorizedFetch } from '@/lib/auth-fetch';
import { PIXEL, PIXEL_SANS } from '@/lib/pixel-floor';

/**
 * 자동매매 제어 — 단일 '자동' 버튼 + 중앙 정지 팝업.
 *
 * - 시장별(국내/미국/코인현물/코인선물) 카드는 화면에서 삭제했다.
 * - '수동' 버튼도 삭제했다. 남은 제어는 '자동'(시작 = 자동 ON)과 '정지' 두 개다.
 * - '정지'를 누르면 화면 정중앙 모달이 열리고 [일시정지] / [긴급정지]를 고른다.
 *   · 일시정지 → POST /api/trade-automation/run/pause   (미체결 주문만 취소, 포지션 유지)
 *   · 긴급정지 → POST /api/trade-automation/run/emergency-stop
 *     (미체결 전체 취소 + 자동매매 진입 포지션만 청산, 수동 포지션은 유지)
 */

type StopResult = {
  ok?: boolean;
  error?: string;
  entryOrdersCanceled?: number;
  entryOrderCancelsPending?: number;
  entryOrderCancelFailures?: number;
  automaticPositionsFound?: number;
  automaticPositionsClosed?: number;
  automaticPositionCloseFailures?: number;
  manualPositionsTouched?: number;
};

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

  async function call(path: string, body: Record<string, unknown>) {
    setBusy(true);
    setNotice('');
    try {
      const response = await authorizedFetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const payload = (await response.json().catch(() => null)) as StopResult | null;
      if (!response.ok) {
        setNotice(errorMessage(payload?.error));
        return null;
      }
      return payload;
    } catch {
      setNotice('요청이 실패했습니다. 잠시 후 다시 시도해 주세요.');
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function startAuto() {
    const payload = await call('/api/trade-automation/run', {
      running: true,
      confirmation: { liveAutomaticWithoutPerOrderApproval: true },
    });
    if (payload) {
      setNotice('자동매매를 켰습니다. 켜진 시장의 적격 신호를 자동으로 처리합니다.');
      onChanged();
    }
  }

  async function pause() {
    const payload = await call('/api/trade-automation/run/pause', {});
    if (payload) {
      setStopOpen(false);
      const canceled = payload.entryOrdersCanceled ?? 0;
      setNotice(`일시정지: 미체결 주문 ${canceled}건을 취소했습니다. 보유 포지션은 그대로입니다.`);
      onChanged();
    }
  }

  async function emergencyStop() {
    const payload = await call('/api/trade-automation/run/emergency-stop', {});
    if (payload) {
      setStopOpen(false);
      const closed = payload.automaticPositionsClosed ?? 0;
      const failed = payload.automaticPositionCloseFailures ?? 0;
      setNotice(
        `긴급정지: 자동 진입 포지션 ${closed}건 청산 요청`
        + (failed > 0 ? `, ${failed}건 실패` : '')
        + '. 수동 포지션은 건드리지 않았습니다.',
      );
      onChanged();
    }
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

  return (
    <section
      aria-label="자동매매 제어"
      data-testid="market-run-controls"
      style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ fontFamily: PIXEL_SANS, fontSize: 11, fontWeight: 800, color: PIXEL.text }}>자동매매 제어</span>
        <span
          data-testid="market-run-state"
          style={{ fontFamily: PIXEL_SANS, fontSize: 10.5, fontWeight: 700, color: running ? PIXEL.gold : PIXEL.textMuted }}
        >
          {running ? '자동 ON' : '자동 OFF'}
        </span>
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
          <button
            type="button"
            data-testid="auto-run-start"
            disabled={busy || running || blocked}
            onClick={() => void startAuto()}
            style={buttonStyle('gold', busy || running || blocked)}
          >
            자동
          </button>
          <button
            type="button"
            data-testid="auto-run-stop"
            disabled={busy}
            onClick={() => { setNotice(''); setStopOpen(true); }}
            style={buttonStyle('red', busy)}
          >
            정지
          </button>
        </span>
      </div>
      {notice ? (
        <p role="status" data-testid="market-run-notice" style={{ margin: 0, fontFamily: PIXEL_SANS, fontSize: 11, lineHeight: 1.5, color: PIXEL.text }}>
          {notice}
        </p>
      ) : null}

      {stopOpen && typeof document !== 'undefined' ? createPortal(
        <div
          data-testid="stop-choice-backdrop"
          style={{
            position: 'fixed', inset: 0, zIndex: 2000,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            padding: 16, background: 'rgba(0,0,0,0.62)',
          }}
          onClick={(event) => { if (event.target === event.currentTarget) setStopOpen(false); }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="정지 방식 선택"
            data-testid="stop-choice-modal"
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
            <h2 style={{ margin: 0, fontFamily: PIXEL_SANS, fontSize: 15, fontWeight: 800, color: PIXEL.text }}>정지 방식 선택</h2>
            <p style={{ margin: 0, fontFamily: PIXEL_SANS, fontSize: 11.5, lineHeight: 1.6, color: PIXEL.textMuted }}>
              일시정지는 미체결 주문만 취소하고 보유 포지션은 유지합니다.
              긴급정지는 자동매매가 진입한 포지션만 시장가로 청산하며, 직접 매수한 포지션은 건드리지 않습니다.
            </p>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
              <button
                type="button"
                data-testid="stop-choice-cancel"
                disabled={busy}
                onClick={() => setStopOpen(false)}
                style={buttonStyle('line', busy)}
              >
                닫기
              </button>
              <button
                type="button"
                data-testid="stop-choice-pause"
                disabled={busy}
                onClick={() => void pause()}
                style={buttonStyle('gold', busy)}
              >
                일시정지
              </button>
              <button
                type="button"
                data-testid="stop-choice-emergency"
                disabled={busy}
                onClick={() => void emergencyStop()}
                style={buttonStyle('red', busy)}
              >
                긴급정지
              </button>
            </div>
          </div>
        </div>,
        document.body,
      ) : null}
    </section>
  );
}

export default MarketRunControls;
