import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { authorizedFetch } from '@/lib/auth-fetch';
import { PIXEL, PIXEL_MONO, PIXEL_SANS } from '@/lib/pixel-floor';
import { describeErrorForDisplay } from '@/lib/error-reason';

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
  liveArmMarketsRemoved?: string[];
  positionsKept?: boolean;
  signalPipeline?: {
    entryCount?: number;
    status?: string | null;
    ageMinutes?: number | null;
    stale?: boolean;
    blockers?: string[];
  } | null;
};

type ResultPopup = { tone: 'ok' | 'stop'; title: string; body: string; detail: string };
const disabledReason = '';

const ERROR_TEXT: Record<string, string> = {
  GLOBAL_EMERGENCY_STOP_ACTIVE: '서버 전체 비상정지 중이라 시작할 수 없습니다.',
  MEMBER_TRADING_RESUME_REQUIRED: '긴급정지 상태입니다. 설정 탭에서 재개 준비를 먼저 해주세요.',
  AUTO_RUN_MARKET_REQUIRED: '자동매매를 켤 시장이 없습니다. 설정 탭에서 시장을 먼저 켜고 저장해주세요.',
  AUTO_RUN_LIVE_CONFIRMATION_REQUIRED: '실거래 시장은 한 번 확인이 필요합니다.',
  STOCK_LIVE_TRADING_BLOCKED: '주식 실거래가 차단되어 시작할 수 없습니다.',
  // 잔고·자금 부족은 '왜 주문이 안 나가는지'를 화면에서 바로 알 수 있게 별도 문구로 알린다.
  BALANCE_UNAVAILABLE: '잔액이 부족하거나 잔고를 읽을 수 없어 주문할 수 없습니다. 거래소 입금·연결 상태를 확인하세요.',
  INSUFFICIENT_BALANCE: '잔액이 부족해 주문할 수 없습니다. 입금 후 다시 시도하세요.',
  INSUFFICIENT_FUNDS: '잔액이 부족해 주문할 수 없습니다. 입금 후 다시 시도하세요.',
  AVAILABLE_BALANCE_INSUFFICIENT: '주문 가능 금액이 부족합니다. 입금 또는 보유 수량을 확인하세요.',
  CASH_BALANCE_UNAVAILABLE: '예수금(현금 잔고)을 읽을 수 없습니다. 계좌 연결을 확인하세요.',
};

/** 서버가 돌려주는 차단 코드를 대표가 읽을 수 있는 말로 바꾼다. */
const BLOCKER_TEXT: Record<string, string> = {
  BALANCE_UNAVAILABLE: '잔액 부족',
  INSUFFICIENT_BALANCE: '잔액 부족',
  INSUFFICIENT_FUNDS: '잔액 부족',
  AVAILABLE_BALANCE_INSUFFICIENT: '주문가능금액 부족',
  CASH_BALANCE_UNAVAILABLE: '예수금 조회 불가',
  SERVER_PROFITABILITY_ATTESTATION_REQUIRED: '수익성 증거 미비',
  SERVER_STRATEGY_PROMOTION_NOT_FOUND: '전략 승격 증거 부족(페이퍼 검증 누적 필요)',
  ECONOMICS_REQUIRED: '비용·기대값 근거 필요',
  CORRELATED_EXPOSURE_REQUIRED: '상관 노출 근거 필요',
  RISK_BUDGET_EXCEEDED: '리스크 예산 초과',
  PILOT_FORMULA_AI_EXCEPTION_REQUIRED: '파일럿 예외 승인 필요',
  PROVIDER_NOT_VERIFIED: '거래소 연결 재검증 필요',
  OWNERSHIP_REQUIRED: '자동 보유 대조 필요',
};

function blockerText(code: string) {
  return BLOCKER_TEXT[code] ?? code;
}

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

/** 13인 AI 에이전트 회의 팝업용 타입 — /api/grid-auto-trade/status 의 저장된 최신 파이프라인 기록을 그대로 쓴다. */
type MeetingOpinion = Record<string, unknown> | null | undefined;
type MeetingRun = {
  id?: string; symbol?: string; final_decision?: string; confidence?: number | null;
  entry_price?: number | null; stop_loss?: number | null; take_profit?: number | null;
  rationale?: string; status?: string; grid_type?: string | null; completed_at?: string;
  taro_json?: MeetingOpinion; diana_json?: MeetingOpinion; nova_json?: MeetingOpinion; vibe_json?: MeetingOpinion;
  bull_json?: MeetingOpinion; bear_json?: MeetingOpinion; bull2_json?: MeetingOpinion; ace_json?: MeetingOpinion;
  risky_json?: MeetingOpinion; safe_json?: MeetingOpinion; neutral_json?: MeetingOpinion; pm_json?: MeetingOpinion;
};
type MeetingRegime = {
  regime?: string; score?: number; btcChange24hPct?: number | null; breadthUpPct?: number | null; reasons?: string[];
} | null;

const MEETING_AGENTS: Array<{ key: keyof MeetingRun; name: string; role: string }> = [
  { key: 'taro_json', name: '차트 분석가', role: '기술적 분석 · EMA/RSI/MACD' },
  { key: 'diana_json', name: '펀더멘털 분석가', role: '기본적 분석 · 수급/52주 고저' },
  { key: 'nova_json', name: '뉴스 분석가', role: '헤드라인 · 이벤트' },
  { key: 'vibe_json', name: '심리 분석가', role: '시장 심리 · 공포탐욕' },
  { key: 'bull_json', name: '매수 논거 연구원', role: '강세 시나리오' },
  { key: 'bear_json', name: '매도 반박 연구원', role: '약세 시나리오' },
  { key: 'bull2_json', name: '매수 재반박 연구원', role: '재반박' },
  { key: 'ace_json', name: '수석 트레이더', role: '방향·추세·확신도 판정' },
  { key: 'risky_json', name: '공격형 리스크 매니저', role: '수익 기회 점검' },
  { key: 'safe_json', name: '보수형 리스크 매니저', role: '손실 위험 점검' },
  { key: 'neutral_json', name: '중립 리스크 매니저', role: '균형 조건 제시' },
  { key: 'pm_json', name: '최종 승인 책임자', role: '포트폴리오 승인' },
];

function meetingOpinionText(value: MeetingOpinion): string {
  if (!value || typeof value !== 'object') return '응답 없음 · AI 일시 장애 또는 기록 없음';
  const pick = (key: string) => {
    const raw = (value as Record<string, unknown>)[key];
    return typeof raw === 'string' ? raw : typeof raw === 'number' ? String(raw) : null;
  };
  return pick('interpretation') ?? pick('argument') ?? pick('rationale') ?? pick('observation')
    ?? pick('claim') ?? pick('decision') ?? pick('bias') ?? pick('conditions')
    ?? JSON.stringify(value).slice(0, 140);
}

function meetingBiasColor(value: MeetingOpinion): string {
  const raw = (value ?? {}) as Record<string, unknown>;
  const bias = String(raw.bias ?? raw.decision ?? raw.position ?? '').toUpperCase();
  if (bias.includes('BULL') || bias === 'BUY' || bias === 'APPROVE' || bias === 'LONG') return PIXEL.green;
  if (bias.includes('BEAR') || bias === 'SELL' || bias === 'REJECT' || bias === 'SHORT') return PIXEL.red;
  return PIXEL.gold;
}

function regimeText(regime: MeetingRegime): string {
  if (!regime || !regime.regime) return '레짐 정보 없음(감시 대기)';
  const label = regime.regime === 'risk_on' ? '위험선호(상승장)' : regime.regime === 'risk_off' ? '위험회피(하락장)' : '중립';
  const parts = [label, `점수 ${regime.score ?? '—'}`];
  if (regime.btcChange24hPct != null) parts.push(`BTC 24h ${regime.btcChange24hPct >= 0 ? '+' : ''}${regime.btcChange24hPct.toFixed(2)}%`);
  if (regime.breadthUpPct != null) parts.push(`상승 비율 ${Math.round(regime.breadthUpPct)}%`);
  return parts.join(' · ');
}

/**
 * 13인 AI 에이전트 회의 팝업 — 저장된 최신 파이프라인 판정을 한 명씩 순서대로 보여주고,
 * 마지막에 최종 결과를 표시한다. [확인]을 누르면 닫힌다.
 */
function AgentMeetingPopup({
  laneLabel, loading, error, run, regime, detail, onClose,
}: {
  laneLabel: string;
  loading: boolean;
  error: string | null;
  run: MeetingRun | null;
  regime: MeetingRegime;
  detail: string;
  onClose: () => void;
}) {
  const total = MEETING_AGENTS.length + 1; // 12명 + 시장 레짐 감시자 = 13
  const [revealed, setRevealed] = useState(loading ? 0 : 1);
  useEffect(() => {
    setRevealed(loading ? 0 : 1);
  }, [loading, run?.id]);
  useEffect(() => {
    if (loading || revealed >= total) return undefined;
    const timer = window.setTimeout(() => setRevealed((prev) => Math.min(total, prev + 1)), 420);
    return () => window.clearTimeout(timer);
  }, [loading, revealed, total]);
  useEscape(true, onClose);
  const done = !loading && revealed >= total;
  const decision = run?.final_decision ?? null;
  const decisionColor = decision === 'BUY' ? PIXEL.green : decision === 'SELL' ? PIXEL.red : PIXEL.gold;
  const gridLabel = run?.grid_type === 'up' ? '상승형' : run?.grid_type === 'down' ? '하락형' : run?.grid_type === 'sideways' ? '횡보형' : null;
  const fmtPrice = (value: number | null | undefined) => value == null || !Number.isFinite(value)
    ? null : value.toLocaleString('ko-KR', { maximumFractionDigits: 6 });
  return (
    <div role="dialog" aria-modal="true" data-testid="tdash-agent-meeting"
      style={{ position: 'fixed', inset: 0, background: '#00000088', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 70, padding: 12 }}
      onClick={onClose}>
      <div onClick={(event) => event.stopPropagation()}
        style={{ width: 'min(620px, 94vw)', maxHeight: '88vh', display: 'flex', flexDirection: 'column', background: PIXEL.shell, border: `1px solid ${PIXEL.line}`, borderRadius: 10, padding: 16 }}>
        <h2 style={{ margin: 0, textAlign: 'center', fontFamily: PIXEL_SANS, fontSize: 15, fontWeight: 800, color: PIXEL.text }}>
          13인 AI 에이전트 회의
        </h2>
        <p style={{ margin: '4px 0 0', textAlign: 'center', fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.textMuted }}>
          {laneLabel} 자동매매 작동 · {run?.symbol ?? '종목 확인 중'}
          {run?.completed_at ? ` · 판정 ${new Date(run.completed_at).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}` : ''}
        </p>
        <div style={{ marginTop: 10, flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6, paddingRight: 4 }}>
          {loading ? (
            <p style={{ margin: '18px 0', textAlign: 'center', fontFamily: PIXEL_MONO, fontSize: 11, color: PIXEL.textMuted }}>에이전트 회의 소집 중…</p>
          ) : error ? (
            <p style={{ margin: '18px 0', textAlign: 'center', fontFamily: PIXEL_MONO, fontSize: 11, color: PIXEL.red }}>{describeErrorForDisplay(error)}</p>
          ) : (
            <>
              {MEETING_AGENTS.map((agent, index) => {
                if (index >= revealed) return null;
                const value = run ? (run[agent.key] as MeetingOpinion) : null;
                return (
                  <div key={String(agent.key)} data-testid={`meeting-agent-${index + 1}`}
                    style={{ border: `1px solid ${PIXEL.line}`, background: PIXEL.panelAlt, padding: '6px 8px', fontFamily: PIXEL_MONO, fontSize: 10, lineHeight: 1.6 }}>
                    <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, flexWrap: 'wrap' }}>
                      <span style={{ color: PIXEL.textMuted }}>{index + 1}.</span>
                      <strong style={{ color: meetingBiasColor(value) }}>{agent.name}</strong>
                      <span style={{ color: PIXEL.textMuted }}>{agent.role}</span>
                    </div>
                    <p style={{ margin: '2px 0 0', color: PIXEL.text, wordBreak: 'keep-all' }}>{meetingOpinionText(value)}</p>
                  </div>
                );
              })}
              {revealed >= MEETING_AGENTS.length + 1 ? (
                <div data-testid="meeting-agent-13" style={{ border: `1px solid ${PIXEL.line}`, background: PIXEL.panelAlt, padding: '6px 8px', fontFamily: PIXEL_MONO, fontSize: 10, lineHeight: 1.6 }}>
                  <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, flexWrap: 'wrap' }}>
                    <span style={{ color: PIXEL.textMuted }}>13.</span>
                    <strong style={{ color: PIXEL.gold }}>시장 레짐 감시자</strong>
                    <span style={{ color: PIXEL.textMuted }}>시장 전체 추세·상승 종목 비율</span>
                  </div>
                  <p style={{ margin: '2px 0 0', color: PIXEL.text }}>{regimeText(regime)}</p>
                </div>
              ) : null}
            </>
          )}
        </div>
        {done ? (
          <div data-testid="meeting-final" style={{ marginTop: 10, borderTop: `1px solid ${PIXEL.line}`, paddingTop: 10, textAlign: 'center' }}>
            {run ? (
              <>
                <p style={{ margin: 0, fontFamily: PIXEL_SANS, fontSize: 13, fontWeight: 800, color: PIXEL.text }}>
                  최종 결과 <span style={{ color: decisionColor }}>{decision ?? '—'}</span>
                  {run.confidence != null ? ` · 확신도 ${run.confidence}%` : ''}
                  {gridLabel ? ` · ${gridLabel} 그리드` : ''}
                </p>
                {run.rationale ? (
                  <p style={{ margin: '4px 0 0', fontFamily: PIXEL_MONO, fontSize: 10.5, lineHeight: 1.6, color: PIXEL.textMuted }}>{run.rationale}</p>
                ) : null}
                <p style={{ margin: '4px 0 0', fontFamily: PIXEL_MONO, fontSize: 9.5, color: PIXEL.textMuted }}>
                  {run.status ? `상태 ${run.status}` : ''}
                  {fmtPrice(run.entry_price) ? ` · 진입 ${fmtPrice(run.entry_price)}` : ''}
                  {fmtPrice(run.stop_loss) ? ` · 손절 ${fmtPrice(run.stop_loss)}` : ''}
                  {fmtPrice(run.take_profit) ? ` · 목표 ${fmtPrice(run.take_profit)}` : ''}
                </p>
              </>
            ) : (
              <p style={{ margin: 0, fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.textMuted }}>
                최근 AI 회의 기록이 없습니다. 첫 신호 판정이 끝나면 이곳에 표시됩니다.
              </p>
            )}
            {detail ? (
              <p style={{ margin: '6px 0 0', fontFamily: PIXEL_MONO, fontSize: 9.5, lineHeight: 1.6, color: PIXEL.textMuted }}>{detail}</p>
            ) : null}
            <div style={{ display: 'flex', justifyContent: 'center', marginTop: 12 }}>
              <button type="button" data-testid="meeting-confirm" onClick={onClose}
                style={{ padding: '6px 18px', cursor: 'pointer', borderRadius: 6, fontWeight: 700, fontSize: 12, fontFamily: PIXEL_SANS, color: PIXEL.text, border: `1px solid ${PIXEL.line}`, background: 'transparent' }}>
                확인
              </button>
            </div>
          </div>
        ) : (
          <p data-testid="meeting-progress" style={{ margin: '10px 0 0', textAlign: 'center', fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>
            회의 진행 중… {Math.min(revealed, MEETING_AGENTS.length + 1)}/{MEETING_AGENTS.length + 1}
          </p>
        )}
      </div>
    </div>
  );
}

export function MarketRunControls({
  running,
  blocked,
  statusLoading = false,
  market,
  laneLabel,
  onChanged,
}: {
  running: boolean;
  blocked: boolean;
  /** 서버 상태를 아직 못 받았으면 마지막으로 확인된 작동 상태를 보여준다(작동중→작동 오표시 방지). */
  statusLoading?: boolean;
  /** 4시장 키(trade-automation policy key). 작동/종료는 이 시장만 바꾼다. */
  market: 'domestic_stock' | 'us_stock' | 'crypto_spot' | 'crypto_futures';
  laneLabel: string;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [result, setResult] = useState<ResultPopup | null>(null);
  const [meeting, setMeeting] = useState<{
    loading: boolean; error: string | null; run: MeetingRun | null; regime: MeetingRegime; detail: string;
  } | null>(null);
  // AI 회의 팝업을 닫은 뒤에 작동 결과 팝업을 이어서 보여준다(대표 지시 2026-12-19).
  const [pendingResult, setPendingResult] = useState<ResultPopup | null>(null);
  // 서버 재조회 전에도 화면 상태가 즉시 바뀌도록 두는 지역 상태(응답 오면 덮어쓴다).
  const [localRunning, setLocalRunning] = useState<boolean | null>(null);
  // 앱을 나갔다 돌아오면 서버 상태 응답 전까지 버튼이 '작동'으로 잠깐(또는 오래) 바뀌던 문제.
  // 시장별 마지막 확인 상태를 브라우저에 남겨 두고, 서버 상태가 도착하기 전까지 그 값을 쓴다.
  const storageKey = `pixel-market-run-last:${market}`;
  const readPersisted = (): boolean | null => {
    try {
      const raw = window.localStorage.getItem(storageKey);
      return raw === '1' ? true : raw === '0' ? false : null;
    } catch { return null; }
  };
  const [persistedRunning, setPersistedRunning] = useState<boolean | null>(() => readPersisted());

  useEffect(() => { setPersistedRunning(readPersisted()); }, [storageKey]);
  useEffect(() => { setLocalRunning(null); }, [running]);
  // 서버 상태가 확인된 값만 저장한다(로딩 중의 false 로 덮어쓰지 않는다).
  useEffect(() => {
    if (statusLoading) return;
    setPersistedRunning(running);
    try { window.localStorage.setItem(storageKey, running ? '1' : '0'); } catch { /* 저장 실패는 무시 */ }
  }, [running, statusLoading, storageKey]);
  // 낙관적 표시는 15초만 유지한다. 다른 기기에서 끄면 서버값(prop)이 이긴다.
  useEffect(() => {
    if (localRunning === null) return undefined;
    const timer = setTimeout(() => setLocalRunning(null), 15_000);
    return () => clearTimeout(timer);
  }, [localRunning]);
  const serverKnown = !statusLoading || persistedRunning !== null;
  const isRunning = localRunning ?? (statusLoading ? (persistedRunning ?? false) : running);

  const closeResult = () => setResult(null);
  const closeMeeting = () => {
    setMeeting(null);
    if (pendingResult) {
      setResult(pendingResult);
      setPendingResult(null);
    }
  };
  useEscape(result !== null && meeting === null, closeResult);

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
    // 게이트웨이(Cloudflare) 524 를 흡수한다. 시작/종료는 같은 값을 다시 보내도
    // 결과가 같으므로(이미 켜져 있으면 alreadyRunning) 짧은 타임아웃 + 재시도.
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

  /**
   * 작동: 이 시장만 자동매매를 켠다.
   * - 코인 현물/선물은 서버 실거래 무장(arm)까지 이 클릭으로 연다(대표 지시).
   * - 주식은 서버 실거래 게이트(허용목록·연결검증)가 열려 있을 때만 실주문이
   *   나가고, 닫혀 있으면 자동모의매매로 돈다. 화면은 그 상태를 그대로 알린다.
   */
  type Preflight = { ok: boolean; lane: 'live' | 'paper'; lines: string[]; blockedReason: string | null };

  /**
   * 작동 전 사전 점검(2026-12-13 대표 지시).
   * 자금·연결이 준비되지 않았는데 '작동중'으로 켜지던 문제를 막는다.
   * 점검에서 막히면 작동을 켜지 않고 사유만 보여준다.
   */
  async function preflight(): Promise<Preflight | null> {
    try {
      // 상태 읽기는 서버가 느릴 때가 있다(실측 12초 초과). 자체 상한을 넘겨 점검이
      // 조용히 '통과'로 처리되지 않게 한다.
      const response = await authorizedFetch('/api/trade-automation/status', { cache: 'no-store' }, { timeoutMs: 25_000 });
      if (!response.ok) {
        return { ok: false, lane: 'paper', lines: [],
          blockedReason: `자동매매 상태를 읽지 못했습니다(HTTP ${response.status}). 잠시 후 다시 시도하세요.` };
      }
      const status = (await response.json()) as {
        policy?: {
          emergencyStopped?: boolean; newEntriesStopped?: boolean; enabledStrategies?: string[];
        };
        emergencyStopped?: boolean;
        connections?: { exchange?: string; accountMode?: string; configured?: boolean; lastVerifiedAt?: string | null }[];
        autoRun?: { markets?: Record<string, { lane?: string; exchange?: string }> };
      };
      const policy = status.policy ?? {};
      const laneInfo = status.autoRun?.markets?.[market] ?? null;
      const laneLive = laneInfo?.lane === 'live';
      const conn = (status.connections ?? []).find((row) => row.exchange === laneInfo?.exchange && row.accountMode === 'live');
      const verifiedMs = conn?.lastVerifiedAt ? Date.parse(conn.lastVerifiedAt) : Number.NaN;
      const verifiedFresh = Number.isFinite(verifiedMs) && Date.now() - verifiedMs < 30 * 86_400_000;
      const lines: string[] = [];
      let blockedReason: string | null = null;
      if (policy.emergencyStopped || policy.newEntriesStopped || status.emergencyStopped) {
        lines.push('긴급정지: 해제 필요');
        blockedReason = '긴급정지 상태입니다. 설정에서 재개 준비를 먼저 해주세요.';
      } else lines.push('긴급정지: 없음');
      if (!laneLive) lines.push('실거래: 꺼짐(모의 자동매매)');
      else if (market === 'crypto_futures') {
        // 코인선물은 서버 승인 스위치가 닫혀 있으면 실주문이 나가지 않는다(모의만 기록).
        // 설정 화면 연결 등록이 없어도 [작동]으로 모의 자동매매는 시작할 수 있게 한다.
        if (!conn?.configured) lines.push('연결(bitget): 설정 화면 미등록 · 실거래는 서버 승인 스위치로 차단');
        else if (!verifiedFresh) lines.push('연결검증(bitget): 만료 · 실거래는 서버 승인 스위치로 차단');
        else lines.push(`연결검증(bitget): 정상 ${new Date(verifiedMs).toLocaleDateString('ko-KR')}`);
      } else if (!conn?.configured) { lines.push(`연결(${laneInfo?.exchange ?? '-'}): 미설정`); blockedReason ??= '거래소 연결이 없습니다. 설정에서 API 키를 연결해 주세요.'; }
      else if (!verifiedFresh) { lines.push(`연결검증(${laneInfo?.exchange ?? '-'}): 만료`); blockedReason ??= '거래소 연결 재검증이 필요합니다(30일 경과).'; }
      else lines.push(`연결검증(${laneInfo?.exchange ?? '-'}): 정상 ${new Date(verifiedMs).toLocaleDateString('ko-KR')}`);
      if (market === 'crypto_futures') {
        // 코인선물은 AI 신호 엔진이 진입을 판단한다(전략 목록이 비어도 작동해야 한다).
        lines.push('엔진: AI 신호 자동매매');
      } else {
        const strategies = policy.enabledStrategies ?? [];
        if (strategies.length === 0) { lines.push('전략: 미설정'); blockedReason ??= '자동매매 전략이 설정되지 않았습니다.'; }
        else lines.push(`전략: ${strategies.length}개`);
      }
      return { ok: blockedReason === null, lane: laneLive ? 'live' : 'paper', lines, blockedReason };
    } catch {
      // 점검을 못 했으면 '통과'가 아니라 '작동 불가'로 처리한다(무점검 시작 금지).
      return { ok: false, lane: 'paper', lines: [],
        blockedReason: '자동매매 상태를 확인하지 못했습니다(서버 응답 지연). 잠시 후 다시 시도하세요.' };
    }
  }

  /** 코인선물: 기존 작동/정지 버튼이 거미줄 엔진의 신규 진입도 함께 멈추고 다시 연다. */
  async function setGridEnginePaused(paused: boolean): Promise<boolean> {
    if (market !== 'crypto_futures') return true;
    try {
      const response = await authorizedFetch('/api/grid-auto-trade/pause', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paused }),
      });
      const payload = await response.json().catch(() => null) as { ok?: boolean } | null;
      return response.ok && payload?.ok !== false;
    } catch {
      return false;
    }
  }

  async function startAuto() {
    const pre = await preflight();
    if (pre && !pre.ok) {
      setResult({
        tone: 'stop',
        title: `${laneLabel} 작동 불가`,
        body: pre.blockedReason ?? '사전 점검을 통과하지 못했습니다.',
        detail: pre.lines.join(' · '),
      });
      return;
    }
    const started = await call('/api/trade-automation/run', {
      running: true,
      market,
      confirmation: { liveAutomaticWithoutPerOrderApproval: true },
    });
    if (!started) return;
    if (market === 'crypto_spot' || market === 'crypto_futures') {
      await call('/api/trade-automation/crypto-live/arm', {
        confirmation: 'ARM_CRYPTO_LIVE_AUTOTRADING',
        autoRenew: true,
        maximumOrderKrw: 20000,
      });
    }
    const gridResumed = await setGridEnginePaused(false);
    setLocalRunning(true);
    try { window.localStorage.setItem(storageKey, '1'); } catch { /* 저장 실패는 무시 */ }
    const pipeline = started.signalPipeline;
    const pipelineLine = pipeline
      ? ` · 신호 ${pipeline.status ?? 'UNKNOWN'} · 진입후보 ${pipeline.entryCount ?? 0}건`
        + (pipeline.stale ? ' (지연)' : '')
        + (pipeline.blockers?.length ? ` · 차단 ${pipeline.blockers.slice(0, 3).map(blockerText).join(', ')}` : '')
      : '';
    const gate = started.liveGate;
    const gateLine = gate
      ? gate.entriesArmed
        ? ` · 실거래 진입 가능(${(gate.marketScope ?? []).join(', ') || '범위 미설정'})`
        : ` · 실주문은 준비 중(${gate.armPresent ? '워밍업/서버 게이트 미완료' : '실거래 무장 없음'})`
      : '';
    const detail = (pre ? pre.lines.join(' · ') + ' · ' : '')
      + '적격 신호를 자동으로 처리합니다. 작동중 버튼을 누르면 보유 포지션은 유지하고 자동 미체결만 취소합니다.'
      + (market === 'crypto_futures' ? (gridResumed ? ' · 선물 자동매매 재개' : ' · 선물 자동매매 재개 실패') : '')
      + gateLine + pipelineLine;
    // 대표 지시(2026-12-19): 작동을 누르면 13인 AI 검토(회의) 창을 먼저 띄워 시장·종목을 분석해 보여주고,
    // 확인을 누르면 작동 결과(회차 시작) 팝업을 보여준다. 실제 진입은 엔진이 다음 틱에서 처리한다.
    let roundNo: number | null = null;
    try {
      const journal = await authorizedFetch(
        `/api/trade-automation/journal-dashboard?page=1&pageSize=1&market=${market}`,
        { cache: 'no-store' },
        { timeoutMs: 8_000 },
      );
      if (journal.ok) {
        const body = await journal.json().catch(() => null) as { session?: { roundNo?: number | null } } | null;
        roundNo = typeof body?.session?.roundNo === 'number' ? body.session.roundNo : null;
      }
    } catch { /* 회차 번호는 없으면 그냥 생략한다 */ }
    const resultPopup: ResultPopup = {
      tone: 'ok',
      title: `${laneLabel} 작동중`,
      body: `${roundNo != null ? `${roundNo}회차 시작 — ` : ''}${laneLabel} 자동매매가 작동을 시작했습니다.`
        + (pre?.lane === 'paper' ? ' (지금은 모의 자동매매 — 실주문은 나가지 않습니다)' : ''),
      detail,
    };
    setPendingResult(resultPopup);
    setMeeting({ loading: true, error: null, run: null, regime: null, detail });
    void loadMeeting();
    onChanged();
  }

  /** 최신 AI 파이프라인 판정과 시장 레짐을 읽어 회의 팝업에 넘긴다. */
  async function loadMeeting() {
    try {
      const response = await authorizedFetch('/api/grid-auto-trade/status', { cache: 'no-store' }, { timeoutMs: 15_000 });
      const payload = await response.json().catch(() => null) as { ok?: boolean; pipeline?: MeetingRun | null; marketRegime?: MeetingRegime } | null;
      if (!response.ok || !payload?.ok) {
        setMeeting((prev) => ({ loading: false, error: 'AI 회의 기록을 읽지 못했습니다. 잠시 후 다시 눌러 주세요.', run: null, regime: null, detail: prev?.detail ?? '' }));
        return;
      }
      setMeeting((prev) => ({ loading: false, error: null, run: payload.pipeline ?? null, regime: payload.marketRegime ?? null, detail: prev?.detail ?? '' }));
    } catch {
      setMeeting((prev) => ({ loading: false, error: 'AI 회의 기록을 읽지 못했습니다. 잠시 후 다시 눌러 주세요.', run: null, regime: null, detail: prev?.detail ?? '' }));
    }
  }

  /**
   * 종료: 선택 팝업 없이 한 번에 끝낸다.
   * ①이 시장 신규 진입 중지 ②이 시장의 자동매매 미체결만 취소
   * ③보유 포지션 유지 ④이 시장 실거래 무장 해제(다른 시장 무영향)
   */
  async function stopAuto() {
    const stopped = await call('/api/trade-automation/run', { running: false, market });
    if (!stopped) return;
    const gridPaused = await setGridEnginePaused(true);
    setLocalRunning(false);
    try { window.localStorage.setItem(storageKey, '0'); } catch { /* 저장 실패는 무시 */ }
    const canceled = stopped.entryOrdersCanceled ?? 0;
    const pending = stopped.entryOrderCancelsPending ?? 0;
    const failures = stopped.entryOrderCancelFailures ?? 0;
    const manualKept = stopped.manualOrdersKept ?? 0;
    // 대표 지시(2026-12-19): '작동중'을 누르면 일시정지가 아니라 이번 회차를 끝낸다(다음 작동 시 다음 회차 시작).
    let roundNo: number | null = null;
    try {
      const journal = await authorizedFetch(
        `/api/trade-automation/journal-dashboard?page=1&pageSize=1&market=${market}`,
        { cache: 'no-store' },
        { timeoutMs: 8_000 },
      );
      if (journal.ok) {
        const body = await journal.json().catch(() => null) as { session?: { roundNo?: number | null } } | null;
        roundNo = typeof body?.session?.roundNo === 'number' ? body.session.roundNo : null;
      }
    } catch { /* 회차 번호를 못 읽으면 표기만 생략 */ }
    const roundLabel = roundNo != null ? `${roundNo}회차` : '이번 회차';
    setResult({
      tone: 'stop',
      title: `${roundLabel} 종료`,
      body: `${laneLabel} ${roundLabel} 자동매매를 종료했습니다.${roundNo != null ? ` 다음 작동 시 ${roundNo + 1}회차가 시작됩니다.` : ''}`,
      detail: `보유 포지션 유지 · 자동 미체결 취소 ${canceled}건`
        + (pending ? ` · 확인 중 ${pending}건` : '')
        + (failures ? ` · 실패 ${failures}건` : '')
        + (manualKept ? ` · 직접 낸 주문 ${manualKept}건은 유지` : '')
        + (market === 'crypto_futures' ? (gridPaused ? ' · 선물 신규 진입 중지' : ' · 선물 자동매매 정지 실패') : ''),
    });
    onChanged();
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, marginTop: 10 }} data-testid="tdash-run-control">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'center', width: '100%' }}>
        <button
          type="button"
          data-testid="tdash-run-toggle"
          disabled={busy || !serverKnown || (blocked && !isRunning)}
          onClick={() => void (isRunning ? stopAuto() : startAuto())}
          style={{
            minWidth: 150, padding: '9px 20px', cursor: busy ? 'progress' : 'pointer',
            borderRadius: 6, fontWeight: 800, fontSize: 13, fontFamily: PIXEL_SANS, textAlign: 'center',
            color: isRunning ? PIXEL.red : PIXEL.green,
            border: `1px solid ${isRunning ? PIXEL.red : PIXEL.green}`,
            background: 'transparent',
          }}
        >
          {busy ? '처리 중…' : !serverKnown ? '확인 중…' : isRunning ? '작동중' : '작동'}
        </button>
      </div>
      {disabledReason ? <span style={{ fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>{disabledReason}</span> : null}
      {notice ? <span style={{ fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>{notice}</span> : null}
      {meeting ? (
        <AgentMeetingPopup
          laneLabel={laneLabel}
          loading={meeting.loading}
          error={meeting.error}
          run={meeting.run}
          regime={meeting.regime}
          detail={meeting.detail}
          onClose={closeMeeting}
        />
      ) : null}
      {result ? (
        <div role="dialog" aria-modal="true" data-testid="tdash-run-result"
          style={{ position: 'fixed', inset: 0, background: '#00000088', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 70 }}
          onClick={closeResult}>
          <div onClick={(event) => event.stopPropagation()}
            style={{ width: 'min(460px, 92vw)', background: PIXEL.shell, border: `1px solid ${PIXEL.line}`, borderRadius: 10, padding: 16, textAlign: 'center' }}>
            <h2 style={{ margin: 0, fontFamily: PIXEL_SANS, fontSize: 15, fontWeight: 800, color: PIXEL.text, textAlign: 'center' }}>{result.title}</h2>
            <p style={{ margin: '8px 0 4px', fontFamily: PIXEL_SANS, fontSize: 12.5, fontWeight: 700, color: PIXEL.text, textAlign: 'center' }}>{result.body}</p>
            <p style={{ margin: 0, fontFamily: PIXEL_MONO, fontSize: 10.5, lineHeight: 1.7, color: PIXEL.textMuted, textAlign: 'center' }}>{result.detail}</p>
            <div style={{ display: 'flex', justifyContent: 'center', marginTop: 12 }}>
              <button type="button" onClick={closeResult}
                style={{ padding: '6px 14px', cursor: 'pointer', borderRadius: 6, fontWeight: 700, fontSize: 12, fontFamily: PIXEL_SANS, color: PIXEL.text, border: `1px solid ${PIXEL.line}`, background: 'transparent' }}>
                확인
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
