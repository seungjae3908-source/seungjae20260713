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
import { DEPARTMENTS, PIXEL, PIXEL_MONO, PIXEL_SANS, toneColour, type RoomId } from '@/lib/pixel-floor';
import { SPRITE_ACCENT, type SpriteKey } from './sprites';
import { loadDept, clearDeptCache, type DeptState } from './departments-board';
import { ResearchOffice } from './research-office';

const REFRESH_MS = 45_000;

export function AgentBoard() {
  const [selected, setSelected] = useState<RoomId>('market');
  const [states, setStates] = useState<Partial<Record<RoomId, DeptState>>>({});
  const [loading, setLoading] = useState(true);
  /** 첫 순차 조회(2개씩)가 끝났는지. 끝나기 전에는 아직 안 읽은 칸을 '확인 불가'로 단정하지 않는다. */
  const [batchDone, setBatchDone] = useState(false);
  const [refreshedAt, setRefreshedAt] = useState<string | null>(null);

  const loadOne = useCallback(async (id: RoomId, signal: AbortSignal) => {
    const next = await loadDept(id, signal);
    if (signal.aborted) return;
    setStates((current) => ({ ...current, [id]: next }));
  }, []);

  // 첫 1회: 선택된 에이전트를 먼저 채우고, 나머지는 2개씩 나눠 순차로 채운다.
  // (12개를 전부 동시에 부르면 공급자 경합으로 오히려 늦어진다 — 확인됨.)
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      const selectedState = await loadDept(selected, controller.signal);
      if (controller.signal.aborted) return;
      setStates((current) => ({ ...current, [selected]: selectedState }));
      setLoading(false);
      setRefreshedAt(new Date().toISOString());

      const rest = DEPARTMENTS.filter((dept) => dept.id !== selected);
      const failed: RoomId[] = [];
      for (let index = 0; index < rest.length; index += 2) {
        const chunk = rest.slice(index, index + 2);
        // 앞 묶음이 끝난 뒤 잠깐 쉬어 공급자가 같은 자원을 두 번 계산하지 않게 한다.
        if (index > 0) await new Promise((resolve) => { window.setTimeout(resolve, 300); });
        if (controller.signal.aborted) return;
        const results = await Promise.all(chunk.map(async (dept) => [dept.id, await loadDept(dept.id, controller.signal)] as const));
        if (controller.signal.aborted) return;
        const okStates: Partial<Record<RoomId, DeptState>> = {};
        for (const [id, state] of results) {
          if ((state.status ?? '') === '확인 불가') failed.push(id);
          else okStates[id] = state;
        }
        setStates((current) => ({ ...current, ...okStates }));
      }
      // 첫 호출은 공급자 캐시가 비어 실패가 잦다. 실패한 것만 한 번 더, 순차로 시도한다.
      if (failed.length && !controller.signal.aborted) {
        await new Promise((resolve) => { window.setTimeout(resolve, 1_500); });
        for (const id of failed) {
          if (controller.signal.aborted) return;
          const retry = await loadDept(id, controller.signal);
          if (controller.signal.aborted) return;
          setStates((current) => ({ ...current, [id]: retry }));
        }
      }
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
    const entries = Object.entries(states).map(([id, state]) => [
      id,
      { text: state?.status ?? '조회 중', tone: state?.tone ?? 'idle' },
    ] as const);
    return Object.fromEntries(entries) as Partial<Record<RoomId, { text: string; tone: 'ok' | 'warn' | 'error' | 'idle' }>>;
  }, [states]);

  const failedCount = DEPARTMENTS.filter((item) => (states[item.id]?.status ?? '') === '확인 불가').length;

  async function reloadAll() {
    const controller = new AbortController();
    clearDeptCache();
    for (const item of DEPARTMENTS) {
      if (controller.signal.aborted) return;
      const next = await loadDept(item.id, controller.signal);
      if (controller.signal.aborted) return;
      setStates((current) => ({ ...current, [item.id]: next }));
    }
    setBatchDone(true);
    setRefreshedAt(new Date().toISOString());
  }

  const dept = DEPARTMENTS.find((item) => item.id === selected) ?? DEPARTMENTS[0];
  const state = states[selected] ?? null;
  const accent = SPRITE_ACCENT[dept.id as SpriteKey];
  const tone = state?.tone ?? 'idle';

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
            style={{ marginLeft: 'auto', fontFamily: PIXEL_SANS, fontSize: 11, padding: '3px 10px', border: `1px solid ${PIXEL.gold}`, background: PIXEL.shell, color: PIXEL.text, cursor: 'pointer' }}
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
            padding: '8px 12px', borderBottom: `1px solid ${PIXEL.line}`, background: PIXEL.panelAlt,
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

        <div style={{ padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 10 }}>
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
                style={{ border: `1px solid ${PIXEL.lineSoft}`, background: PIXEL.panelAlt, padding: '6px 8px', minWidth: 0 }}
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

          {(state?.details ?? []).length ? (
            <ul style={{ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 4 }}>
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
              {state?.asOf ? `기준 ${state.asOf}` : '기준 시각 확인 불가'}
              {refreshedAt ? ` · ${new Date(refreshedAt).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })} 조회` : ''}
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

    </div>
  );
}

export default AgentBoard;
