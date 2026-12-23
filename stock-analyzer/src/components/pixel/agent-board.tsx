/**
 * 연구실 현황판 — 하나의 판.
 *
 * 위: 연구실 장면(캐릭터 12명, 누르면 선택)
 * 아래: 선택한 에이전트의 실제 응답만 보여주는 상세 판
 *
 * 규칙:
 * - 모든 값은 서버 응답에서만 온다. 응답이 없으면 '확인 불가' (0·'정상'으로 지어내지 않는다).
 * - 선택된 에이전트만 주기적으로 다시 조회한다(전부를 계속 두드리지 않는다).
 * - 이 화면은 주문을 내지 않는다.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { authorizedFetch } from '@/lib/auth-fetch';
import { DEPARTMENTS, PIXEL, PIXEL_MONO, PIXEL_SANS, toneColour, type RoomId } from '@/lib/pixel-floor';
import { SPRITE_ACCENT, type SpriteKey } from './sprites';
import { loadDept, clearDeptCache, cleanRuleText, type DeptPick, type DeptState } from './departments-board';
import { ResearchOffice } from './research-office';

const REFRESH_MS = 45_000;

type CommitteeEntry = {
  id?: string;
  at?: string;
  lane?: string;
  symbol?: string;
  name?: string;
  timeframe?: string;
  direction?: string;
  price?: number | null;
  pass?: boolean;
  committee?: {
    decision?: 'CONSENSUS_SUPPORT' | 'CONTESTED' | 'DISSENT' | 'BLOCK';
    consensusScore?: number;
    support?: number;
    oppose?: number;
    neutral?: number;
    chairNote?: string;
    opinions?: Array<{ agentId?: string; name?: string; stance?: string; confidence?: number; claim?: string }>;
    rebuttals?: Array<{ fromName?: string; toName?: string; accepted?: boolean; text?: string }>;
  };
};

const COMMITTEE_DECISION_COPY: Record<string, string> = {
  CONSENSUS_SUPPORT: '합의 지지',
  CONTESTED: '의견 대립 · 보류',
  DISSENT: '반대 우세 · 보류',
  BLOCK: '차단',
};

const COMMITTEE_DECISION_SHORT: Record<string, string> = {
  CONSENSUS_SUPPORT: '합의 지지',
  CONTESTED: '대립',
  DISSENT: '반대 우세',
  BLOCK: '차단',
};

function committeeStamp(value: string | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function CommitteeDebatePanel() {
  const [entries, setEntries] = useState<CommitteeEntry[]>([]);
  const [failed, setFailed] = useState(false);
  const [pickedId, setPickedId] = useState<string | null>(null);

  useEffect(() => {
    let stopped = false;
    const load = async () => {
      try {
        const response = await authorizedFetch('/api/research/committee/latest', { headers: { accept: 'application/json' } });
        if (!response.ok) throw new Error('HTTP');
        const body = await response.json() as { entries?: CommitteeEntry[] };
        if (stopped) return;
        setEntries(Array.isArray(body.entries) ? body.entries : []);
        setFailed(false);
      } catch {
        if (!stopped) setFailed(true);
      }
    };
    void load();
    const timer = window.setInterval(() => { void load(); }, 45_000);
    return () => { stopped = true; window.clearInterval(timer); };
  }, []);

  // 최신 스캔은 대개 '차단'된 후보(예: ACTUSDT · 합의 9%)다. 최근 창에 합의 지지 후보가 있으면
  // 그것을 먼저 보여주고, 다른 후보는 눌러서 볼 수 있게 둔다.
  const consensus = entries.find((entry) => entry.committee?.decision === 'CONSENSUS_SUPPORT') ?? null;
  const latest = (pickedId ? entries.find((entry) => entry.id === pickedId) : null) ?? consensus ?? entries[0] ?? null;
  const committee = latest?.committee ?? null;
  const supportCount = entries.filter((entry) => entry.committee?.decision === 'CONSENSUS_SUPPORT').length;
  const blockCount = entries.filter((entry) => entry.committee?.decision === 'BLOCK').length;
  const opinions = (committee?.opinions ?? []).map((item) => ({ ...item, clean: cleanRuleText(item.claim, 140) }));
  const notApplicable = opinions.filter((item) => item.stance === 'NEUTRAL' && item.clean.includes('해당 없음'));
  const activeOpinions = opinions.filter((item) => !notApplicable.includes(item));
  const rebuttals = committee?.rebuttals ?? [];
  const acceptedCount = rebuttals.filter((item) => item.accepted).length;
  const chairNote = cleanRuleText(committee?.chairNote, 160);

  return (
    <section
      data-testid="agent-committee-panel"
      style={{ border: `1px solid ${PIXEL.line}`, background: PIXEL.panel, boxShadow: `0 2px 0 0 ${PIXEL.lineSoft}`, minWidth: 0 }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', padding: '3px 6px', borderBottom: `1px solid ${PIXEL.line}`, background: PIXEL.panel }}>
        <span aria-hidden style={{ width: 8, height: 8, background: PIXEL.gold, flexShrink: 0 }} />
        <span style={{ fontFamily: PIXEL_SANS, fontSize: 13.5, color: PIXEL.text }}>13인 연구위원회 토론</span>
        <span style={{ fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>
          의견 제출 → 상호 반박 → 합의 판정 · 최근 스캔 {entries.length}건
        </span>
      </div>
      <div style={{ padding: '2px 4px', display: 'flex', flexDirection: 'column', gap: 2 }}>
        {!latest || !committee ? (
          <p style={{ margin: 0, fontSize: 11, color: PIXEL.textMuted, lineHeight: 1.5 }}>
            {failed ? '위원회 기록을 불러오지 못했습니다. 잠시 후 다시 시도합니다.' : '아직 위원회 기록이 없습니다. 스캔이 실행되면 13개 에이전트 의견이 이곳에 쌓입니다.'}
          </p>
        ) : (
          <>
            {entries.length > 1 ? (
              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }} data-testid="agent-committee-picker">
                {entries.slice(0, 8).map((entry) => {
                  const decision = entry.committee?.decision ?? '';
                  const activeEntry = entry.id === latest.id;
                  const colour = decision === 'CONSENSUS_SUPPORT' ? PIXEL.green : decision === 'BLOCK' ? PIXEL.textMuted : PIXEL.gold;
                  return (
                    <button
                      key={entry.id ?? `${entry.symbol}-${entry.at}`}
                      type="button"
                      onClick={() => setPickedId(entry.id ?? null)}
                      style={{
                        fontFamily: PIXEL_MONO, fontSize: 9.5, lineHeight: 1.5, padding: '1px 6px', cursor: 'pointer',
                        border: `1px solid ${activeEntry ? colour : PIXEL.lineSoft}`,
                        background: activeEntry ? PIXEL.panelAlt : 'transparent',
                        color: activeEntry ? PIXEL.text : PIXEL.textMuted,
                      }}
                    >
                      {entry.symbol} {COMMITTEE_DECISION_SHORT[decision] ?? '미확인'}
                    </button>
                  );
                })}
              </div>
            ) : null}
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span style={{ fontFamily: PIXEL_SANS, fontSize: 12.5, fontWeight: 700, color: PIXEL.text }}>
                {latest.name && latest.name !== latest.symbol ? `${latest.name} · ${latest.symbol}` : latest.symbol}
              </span>
              <span style={{ fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>
                {latest.lane} · {latest.timeframe} · {latest.direction}
              </span>
              <span style={{ fontFamily: PIXEL_MONO, fontSize: 9.5, color: PIXEL.textMuted }}>
                {committeeStamp(latest.at)}
              </span>
              <span
                style={{
                  marginLeft: 'auto', fontFamily: PIXEL_MONO, fontSize: 10, padding: '2px 7px',
                  border: `1px solid ${committee.decision === 'CONSENSUS_SUPPORT' ? PIXEL.green : committee.decision === 'BLOCK' ? PIXEL.red : PIXEL.gold}`,
                  color: committee.decision === 'CONSENSUS_SUPPORT' ? PIXEL.green : committee.decision === 'BLOCK' ? PIXEL.red : PIXEL.gold,
                }}
              >
                {COMMITTEE_DECISION_COPY[committee.decision ?? ''] ?? '미확인'} · 합의 {Math.round((committee.consensusScore ?? 0) * 100)}%
              </span>
            </div>
            <p style={{ margin: 0, fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.text }}>
              찬성 {committee.support ?? 0} · 반대 {committee.oppose ?? 0} · 중립 {committee.neutral ?? 0} — {chairNote}
            </p>
            <div data-testid="agent-committee-opinions" style={{ display: 'grid', gap: 0 }}>
              {activeOpinions.map((item) => {
                const tone = item.stance === 'SUPPORT' ? PIXEL.green : item.stance === 'OPPOSE' ? PIXEL.red : PIXEL.textMuted;
                return (
                  <div key={item.agentId} style={{ display: 'flex', gap: 6, flexWrap: 'wrap', fontFamily: PIXEL_MONO, fontSize: 10, lineHeight: 1.5, color: PIXEL.text }}>
                    <span style={{ color: tone, minWidth: 30 }}>{item.stance === 'SUPPORT' ? '찬성' : item.stance === 'OPPOSE' ? '반대' : '중립'}</span>
                    <span style={{ color: PIXEL.text, minWidth: 110 }}>{item.name}</span>
                    <span style={{ color: PIXEL.textMuted, flex: 1, minWidth: 160 }}>{item.clean}</span>
                  </div>
                );
              })}
              {notApplicable.length ? (
                <p style={{ margin: 0, fontFamily: PIXEL_MONO, fontSize: 9.5, color: PIXEL.textMuted, lineHeight: 1.5 }}>
                  해당 없음 — {notApplicable.map((item) => (item.name ?? '').replace(/ 에이전트$/u, '')).join(' · ')} (이 시장 후보가 아님)
                </p>
              ) : null}
            </div>
            {rebuttals.length ? (
              <div data-testid="agent-committee-rebuttals" style={{ display: 'grid', gap: 2 }}>
                <details>
                  <summary style={{ fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted, cursor: 'pointer' }}>
                    상호 반박 {rebuttals.length}건 · 수용 {acceptedCount} · 기각 {rebuttals.length - acceptedCount} (눌러서 펼치기)
                  </summary>
                  <div style={{ display: 'grid', gap: 2, marginTop: 2 }}>
                    {rebuttals.map((item, index) => (
                      <p key={`${item.fromName}-${item.toName}-${index}`} style={{ margin: 0, fontFamily: PIXEL_MONO, fontSize: 10, lineHeight: 1.5, color: PIXEL.textMuted }}>
                        <span style={{ color: item.accepted ? PIXEL.gold : PIXEL.textMuted }}>{item.accepted ? '수용' : '기각'}</span>
                        {' · '}{item.fromName} → {item.toName}: {cleanRuleText(item.text, 160)}
                      </p>
                    ))}
                  </div>
                </details>
              </div>
            ) : null}
            <p style={{ margin: 0, fontFamily: PIXEL_MONO, fontSize: 9.5, color: PIXEL.textMuted }}>
              규칙 기반 의견이며 주문 지시·수익 보장이 아닙니다. 최근 판정 {entries.length}건 — 합의 지지 {supportCount} · 차단 {blockCount}.
            </p>
          </>
        )}
      </div>
    </section>
  );
}

export function AgentBoard() {
  const [selected, setSelected] = useState<RoomId>('market');
  const [states, setStates] = useState<Partial<Record<RoomId, DeptState>>>({});
  const [loading, setLoading] = useState(true);
  /** 첫 순차 조회(2개씩)가 끝났는지. 끝나기 전에는 아직 안 읽은 칸을 '확인 불가'로 단정하지 않는다. */
  const [batchDone, setBatchDone] = useState(false);
  const [refreshedAt, setRefreshedAt] = useState<string | null>(null);
  /** 종목을 눌렀을 때 뜨는 추천 이유 팝업. */
  const [pickDetail, setPickDetail] = useState<{ pick: DeptPick; deptLabel: string } | null>(null);

  const loadOne = useCallback(async (id: RoomId, signal: AbortSignal) => {
    const next = await loadDept(id, signal);
    if (signal.aborted) return;
    setStates((current) => ({ ...current, [id]: next }));
  }, []);

  // 첫 1회: 14개 에이전트를 조금씩 시차를 두고 모두 동시에 조회한다.
  // 예전에는 3개씩 묶어 '묶음 전체가 끝나야' 다음 묶음을 시작해서, 한 부서의 공급자가 늦으면
  // 나머지 11개가 그동안 '조회 중'으로 멈춰 있었다(2026-12-22 실측). 이제 각 칸은 자기 응답이 오는 즉시 채워진다.
  // 같은 경로(시장 요약·거래대금 상위 등)는 readJson 이 동시요청 병합·20초 캐시로 한 번만 부른다.
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      const ordered: RoomId[] = [selected, ...DEPARTMENTS.map((dept) => dept.id).filter((id) => id !== selected)];
      await Promise.all(ordered.map(async (id, index) => {
        if (index > 0) await new Promise((resolve) => { window.setTimeout(resolve, Math.min(index, 6) * 150); });
        if (controller.signal.aborted) return;
        const state = await loadDept(id, controller.signal);
        if (controller.signal.aborted) return;
        setStates((current) => ({ ...current, [id]: state }));
      }));
      if (controller.signal.aborted) return;
      setLoading(false);
      setBatchDone(true);
      setRefreshedAt(new Date().toISOString());
    })();
    return () => controller.abort();
    // 첫 진입에서 한 번만 돈다(선택 변경은 아래 효과가 처리한다).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 선택한 에이전트가 아직 안 불러와졌으면 바로 조회한다(배치를 기다리지 않는다).
  // 앞선 조회가 실패해 '확인 불가'로 굳은 칸도 여기서 다시 읽는다(사용자가 '다시 조회'를 누르기 전까지
  // 실패 화면이 그대로 남던 문제 — 선택 시점에 한 번 더 시도한다).
  useEffect(() => {
    const cached = states[selected];
    if (cached && cached.status !== '확인 불가') return;
    const controller = new AbortController();
    void loadOne(selected, controller.signal).then(() => {
      if (!controller.signal.aborted) setRefreshedAt(new Date().toISOString());
    });
    return () => controller.abort();
    // states 는 이 효과의 트리거가 아니다(선택 변경 시에만 확인).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected]);

  // 선택된 에이전트만 주기적으로 새로 조회한다.
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setInterval(() => {
      void loadOne(selected, controller.signal).then(() => {
        if (!controller.signal.aborted) setRefreshedAt(new Date().toISOString());
      });
    }, REFRESH_MS);
    return () => { window.clearInterval(timer); controller.abort(); };
  }, [selected, loadOne]);

  const live = useMemo(() => {
    // 응답 전에는 '연결 안 됨'이 아니라 '조회 중', 첫 조회+재시도가 끝난 뒤에도
    // 값이 없으면 '확인 불가'로 표시한다(영원히 '조회 중'으로 남지 않게).
    const pendingText = batchDone ? '확인 불가' : '조회 중';
    const entries = DEPARTMENTS.map((dept) => {
      const state = states[dept.id];
      return [
        dept.id,
        {
          text: state?.status ?? pendingText,
          tone: state?.tone ?? (batchDone ? 'warn' : 'idle') as 'ok' | 'warn' | 'error' | 'idle',
        },
      ] as const;
    });
    return Object.fromEntries(entries) as Partial<Record<RoomId, { text: string; tone: 'ok' | 'warn' | 'error' | 'idle' }>>;
  }, [states, batchDone]);

  const failedCount = DEPARTMENTS.filter((item) => (states[item.id]?.status ?? '') === '확인 불가').length;

  async function reloadAll() {
    const controller = new AbortController();
    clearDeptCache();
    await Promise.all(DEPARTMENTS.map(async (item, index) => {
      if (index > 0) await new Promise((resolve) => { window.setTimeout(resolve, Math.min(index, 6) * 150); });
      if (controller.signal.aborted) return;
      const next = await loadDept(item.id, controller.signal);
      if (controller.signal.aborted) return;
      setStates((current) => ({ ...current, [item.id]: next }));
    }));
    if (controller.signal.aborted) return;
    setBatchDone(true);
    setRefreshedAt(new Date().toISOString());
  }

  const dept = DEPARTMENTS.find((item) => item.id === selected) ?? DEPARTMENTS[0];
  const state = states[selected] ?? null;
  const accent = SPRITE_ACCENT[dept.id as SpriteKey];
  const tone = state?.tone ?? 'idle';

  /** 추천 종목을 차트 화면으로 넘긴다. 시장까지 함께 넘겨 4시장 탭이 맞춰 열린다. */
  function openChart(pick: DeptPick) {
    const market = pick.market === 'KR' ? 'domestic'
      : pick.market === 'US' ? 'us'
        : pick.market === 'SPOT' ? 'spot' : 'futures';
    const symbol = pick.market === 'SPOT' && !pick.ticker.startsWith('KRW-')
      ? `KRW-${pick.ticker}`
      : pick.ticker;
    window.location.assign(`/trading?symbol=${encodeURIComponent(symbol)}&market=${market}`);
  }

  async function refreshSelected() {
    const controller = new AbortController();
    clearDeptCache();
    setStates((current) => ({ ...current, [selected]: current[selected] as DeptState }));
    await loadOne(selected, controller.signal);
    setRefreshedAt(new Date().toISOString());
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 }}>
      <ResearchOffice live={live} selected={selected} onSelect={setSelected} />

      <CommitteeDebatePanel />

      {failedCount ? (
        <div
          data-testid="agent-board-banner"
          style={{
            display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap',
            border: `1px solid ${PIXEL.gold}`, background: PIXEL.panelAlt, padding: '6px 10px',
            fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.text,
          }}
        >
          <span>{failedCount}개 에이전트가 아직 값을 받지 못했습니다. 잠시 후 다시 확인해 주세요.</span>
          <button
            type="button"
            onClick={() => void reloadAll()}
            style={{ marginLeft: 'auto', fontFamily: PIXEL_SANS, fontSize: 12, padding: '4px 10px', border: `1px solid ${PIXEL.gold}`, background: PIXEL.shell, color: PIXEL.text, cursor: 'pointer' }}
          >
            전체 다시 조회
          </button>
        </div>
      ) : null}

      <section
        data-testid="agent-board-detail"
        style={{ border: `1px solid ${PIXEL.line}`, background: PIXEL.panel, boxShadow: `0 2px 0 0 ${PIXEL.lineSoft}`, minWidth: 0 }}
      >
        <div
          style={{
            display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap',
            padding: '3px 6px', borderBottom: `1px solid ${PIXEL.line}`, background: PIXEL.panel,
          }}
        >
          <span aria-hidden style={{ width: 8, height: 8, background: accent, flexShrink: 0 }} />
          <span data-testid="agent-board-name" style={{ fontFamily: PIXEL_SANS, fontSize: 13.5, color: PIXEL.text }}>
            {dept.agent}
          </span>
          <span style={{ fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>
            {dept.label} · {dept.who}
          </span>
          <span style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <span aria-hidden style={{ width: 6, height: 6, background: toneColour(tone) }} />
            <span style={{ fontFamily: PIXEL_MONO, fontSize: 10, color: toneColour(tone) }}>
              {state ? (tone === 'ok' ? '정상' : tone === 'warn' ? '주의' : tone === 'error' ? '위험' : '대기') : loading || !batchDone ? '조회 중' : '확인 불가'}
            </span>
          </span>
        </div>

        <div style={{ padding: '2px 4px', display: 'flex', flexDirection: 'column', gap: 2 }}>
          <p style={{ margin: 0, fontSize: 11.5, color: PIXEL.textMuted, lineHeight: 1.5 }}>{dept.agentLine}</p>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }} data-testid="agent-board-skills">
            {dept.skills.map((skill) => (
              <span
                key={skill}
                style={{
                  fontFamily: PIXEL_MONO, fontSize: 9.5, padding: '2px 7px',
                  border: `1px solid ${PIXEL.lineSoft}`, background: PIXEL.panelAlt, color: PIXEL.textMuted,
                }}
              >
                {skill}
              </span>
            ))}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div data-testid="agent-board-status" style={{ fontFamily: PIXEL_MONO, fontSize: 12, color: PIXEL.text, lineHeight: 1.5 }}>
              {state ? state.status : loading || !batchDone ? '조회 중…' : '확인 불가'}
            </div>
            {state?.badge ? (
              <span
                data-testid="agent-board-badge"
                style={{
                  fontFamily: PIXEL_MONO, fontSize: 9.5, padding: '1px 7px', lineHeight: 1.7,
                  border: `1px solid ${PIXEL.gold}`, background: PIXEL.panelAlt, color: PIXEL.gold,
                }}
              >
                {state.badge}
              </span>
            ) : null}
          </div>

          <div className="agent-metric-grid" data-testid="agent-metric-grid">
            {(state?.metrics ?? []).map((metric, index) => (
              <div
                key={`${metric.label}-${index}`}
                data-testid={`agent-metric-${index}`}
                style={{ border: `1px solid ${PIXEL.line}`, background: PIXEL.panel, padding: '3px 4px', minWidth: 0 }}
              >
                <p style={{ margin: 0, fontFamily: PIXEL_MONO, fontSize: 9.5, color: PIXEL.textMuted }}>{metric.label}</p>
                <p
                  style={{
                    margin: '2px 0 0', fontFamily: PIXEL_MONO, fontSize: 11.5,
                    color: metric.tone ? toneColour(metric.tone) : PIXEL.text,
                    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                  }}
                >
                  {metric.value}
                </p>
              </div>
            ))}
          </div>

          {(state?.picks ?? []).length ? (
            <div data-testid="agent-picks" style={{ display: 'flex', flexDirection: 'column', gap: 0 }}>
              <p style={{ margin: 0, fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>
                오늘 매수 근거 상위 — 누르면 이유와 차트로 이동
              </p>
              {(state?.picks ?? []).map((item, index) => {
                const change = item.changePercent;
                const toneColourValue = change == null ? PIXEL.textMuted : change >= 0 ? PIXEL.green : PIXEL.red;
                return (
                  <button
                    key={`${item.ticker}-${index}`}
                    type="button"
                    data-testid={`agent-pick-${index}`}
                    onClick={() => setPickDetail({ pick: item, deptLabel: dept.label })}
                    style={{
                      display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left',
                      padding: '3px 6px', border: `1px solid ${PIXEL.line}`, background: PIXEL.panel,
                      color: PIXEL.text, cursor: 'pointer', fontFamily: PIXEL_SANS, minWidth: 0,
                    }}
                  >
                    {item.direction ? (
                      <span
                        style={{
                          fontFamily: PIXEL_MONO, fontSize: 9, padding: '1px 5px', flexShrink: 0,
                          border: `1px solid ${item.direction === 'LONG' ? PIXEL.green : PIXEL.red}`,
                          color: item.direction === 'LONG' ? PIXEL.green : PIXEL.red,
                        }}
                      >
                        {item.direction === 'LONG' ? '롱' : '숏'}
                      </span>
                    ) : null}
                    <span style={{ fontSize: 12.5, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {item.name}
                    </span>
                    <span style={{ fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>{item.ticker}</span>
                    <span style={{ marginLeft: 'auto', fontFamily: PIXEL_MONO, fontSize: 11.5, color: toneColourValue }}>
                      {change == null ? '—' : `${change > 0 ? '+' : ''}${change.toFixed(2)}%`}
                    </span>
                    <span style={{ fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.blue }}>이유 →</span>
                  </button>
                );
              })}
            </div>
          ) : null}

          {(state?.details ?? []).length ? (
            <ul style={{ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 2 }}>
              {(state?.details ?? []).slice(0, 5).map((line, index) => (
                <li
                  key={`${line.label}-${index}`}
                  style={{ display: 'flex', gap: 8, fontFamily: PIXEL_MONO, fontSize: 10.5, lineHeight: 1.5, color: PIXEL.text }}
                >
                  <span style={{ color: accent, flexShrink: 0, minWidth: 58 }}>{line.label}</span>
                  {line.href ? (
                    <a
                      href={line.href}
                      target="_blank"
                      rel="noreferrer noopener"
                      data-testid={`agent-board-link-${index}`}
                      style={{
                        minWidth: 0, color: PIXEL.blue, textDecoration: 'underline',
                        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                      }}
                    >
                      {line.value}
                    </a>
                  ) : (
                    <span style={{ minWidth: 0, color: line.tone ? toneColour(line.tone) : PIXEL.textMuted }}>{line.value}</span>
                  )}
                </li>
              ))}
            </ul>
          ) : null}

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', borderTop: `1px solid ${PIXEL.lineSoft}`, paddingTop: 8 }}>
            <span style={{ fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>
              {state?.asOf
                ? `데이터 기준 ${state.asOf}`
                : refreshedAt
                  ? `${new Date(refreshedAt).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })} 조회`
                  : '조회 중'}
            </span>
            <button
              type="button"
              onClick={() => void refreshSelected()}
              data-testid="agent-board-refresh"
              style={{
                marginLeft: 'auto', fontFamily: PIXEL_SANS, fontSize: 11, padding: '4px 10px',
                border: `1px solid ${PIXEL.line}`, background: PIXEL.shell, color: PIXEL.text, cursor: 'pointer',
              }}
            >
              다시 조회
            </button>

          </div>
        </div>
      </section>

      {pickDetail ? (
        <div
          data-testid="agent-pick-modal"
          role="dialog"
          aria-modal="true"
          aria-label={`${pickDetail.pick.name} 추천 이유`}
          onClick={() => setPickDetail(null)}
          style={{
            position: 'fixed', inset: 0, background: 'rgba(8,10,14,0.72)',
            display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16, zIndex: 200,
          }}
        >
          <div
            onClick={(event) => event.stopPropagation()}
            style={{
              width: '100%', maxWidth: 420, background: PIXEL.panel, border: `1px solid ${PIXEL.line}`,
              boxShadow: `0 4px 0 0 ${PIXEL.lineSoft}`, padding: 14, display: 'flex', flexDirection: 'column', gap: 10,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
              {pickDetail.pick.direction ? (
                <span
                  style={{
                    fontFamily: PIXEL_MONO, fontSize: 9.5, padding: '1px 6px',
                    border: `1px solid ${pickDetail.pick.direction === 'LONG' ? PIXEL.green : PIXEL.red}`,
                    color: pickDetail.pick.direction === 'LONG' ? PIXEL.green : PIXEL.red,
                  }}
                >
                  {pickDetail.pick.direction === 'LONG' ? '롱 후보' : '숏 후보'}
                </span>
              ) : null}
              <strong style={{ fontSize: 15, color: PIXEL.text }}>{pickDetail.pick.name}</strong>
              <span style={{ fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.textMuted }}>
                {pickDetail.pick.ticker} · {pickDetail.deptLabel}
              </span>
              <span style={{ marginLeft: 'auto', fontFamily: PIXEL_MONO, fontSize: 12, color: (pickDetail.pick.changePercent ?? 0) >= 0 ? PIXEL.green : PIXEL.red }}>
                {pickDetail.pick.price != null ? pickDetail.pick.price.toLocaleString('ko-KR') : '가격 확인 불가'}
                {pickDetail.pick.changePercent == null ? '' : ` · ${pickDetail.pick.changePercent > 0 ? '+' : ''}${pickDetail.pick.changePercent.toFixed(2)}%`}
              </span>
            </div>

            <div>
              <p style={{ margin: '0 0 4px', fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.green }}>왜 뽑혔나</p>
              <ul style={{ margin: 0, paddingLeft: 16, fontSize: 11.5, lineHeight: 1.6, color: PIXEL.text }}>
                {pickDetail.pick.reasons.map((line, index) => <li key={`r-${index}`}>{line}</li>)}
              </ul>
            </div>

            <div>
              <p style={{ margin: '0 0 4px', fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.gold }}>위험</p>
              <ul style={{ margin: 0, paddingLeft: 16, fontSize: 11.5, lineHeight: 1.6, color: PIXEL.textMuted }}>
                {pickDetail.pick.risks.map((line, index) => <li key={`k-${index}`}>{line}</li>)}
              </ul>
            </div>

            <p style={{ margin: 0, fontFamily: PIXEL_MONO, fontSize: 9.5, color: PIXEL.textMuted, lineHeight: 1.5 }}>
              데이터 {pickDetail.pick.asOf ?? (refreshedAt ? `${new Date(refreshedAt).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })} 조회 기준` : '최근 조회 기준')} · 이 추천은 주문 지시가 아닙니다. 자동매매는 승격된 전략만 주문합니다.
            </p>

            <div style={{ display: 'flex', gap: 8 }}>
              <button
                type="button"
                data-testid="agent-pick-chart"
                onClick={() => openChart(pickDetail.pick)}
                style={{
                  flex: 1, fontFamily: PIXEL_SANS, fontSize: 12.5, fontWeight: 700, padding: '9px 10px',
                  border: `1px solid ${PIXEL.blue}`, background: PIXEL.blue, color: '#fff', cursor: 'pointer',
                }}
              >
                차트 가기
              </button>
              <button
                type="button"
                data-testid="agent-pick-close"
                onClick={() => setPickDetail(null)}
                style={{
                  flex: 1, fontFamily: PIXEL_SANS, fontSize: 12.5, padding: '9px 10px',
                  border: `1px solid ${PIXEL.line}`, background: PIXEL.shell, color: PIXEL.text, cursor: 'pointer',
                }}
              >
                닫기
              </button>
            </div>
          </div>
        </div>
      ) : null}

    </div>
  );
}

export default AgentBoard;
