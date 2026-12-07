/**
 * `/ai-research-team` — Tauric Research **Trading-R1** UI 이식 (`tui/`, Apache-2.0).
 *
 * 원본은 OpenTUI + Solid 터미널 앱이다. 여기서는 화면 구성·토큰·글리프를 원본 소스에서
 * 그대로 옮기고, 렌더러만 DOM 으로 바꿨다(레이아웃 규칙은 `lib/trading-r1-*`, 화면은
 * `components/trading-r1/*`).
 *
 * 원본과 같은 것: 웰컴(워드마크+질문 박스) → 리서치(질문 ›, parts 타임라인, Plan/Data/Sources
 * 레일, 입력 헤더, 입력, 푸터). 색·여백·문구 위치도 원본 토큰 그대로.
 *
 * 원본과 다른 것(정직하게):
 *  - 백엔드: 아직 R1 의 `/research` SSE 가 아니라 기존 `tauric-agent-job-v1` 을 쓴다.
 *    대화 모델은 원본 `applyTurnEvent` 를 그대로 옮겼으므로, 백엔드가 붙으면 어댑터만 지운다.
 *  - 모드(auto/research/analytical)는 표시 전용. 서버가 받지 않으므로 전환 버튼을 만들지 않는다.
 *  - 단축키(/ ^N ^C)는 웹에 없으므로 푸터에 광고하지 않고, 같은 자리에 권한 고지를 둔다.
 *  - 레일은 좁은 화면에서 오른쪽 → 위쪽 탭으로 **자리만** 옮긴다(내용 삭제 없음).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BottomNav } from '@/components/bottom-nav';
import { Composer, Footer, InputHeader } from '@/components/trading-r1/chrome';
import { SideRail, StackedRail, conversationSources } from '@/components/trading-r1/rails';
import { Transcript } from '@/components/trading-r1/transcript';
import { Logo } from '@/components/trading-r1/logo';
import { Welcome } from '@/components/trading-r1/welcome';
import { useColumns } from '@/components/trading-r1/use-columns';
import { askTauricQuestion, fetchTauricJob, tauricJobReasonCopy, type TauricAgentJob } from '@/lib/research-tauric-job';
import { newTurn, turnFromTauricJob, type Turn } from '@/lib/trading-r1-conversation';
import { MONO, theme } from '@/lib/trading-r1-theme';

type View = 'welcome' | 'research';

/** 턴 하나와 그 턴을 만든 잡의 id. 잡이 갱신되면 이 id 로 정확히 다시 접는다. */
type Entry = { turn: Turn; jobId: string | null };

export default function AiResearchTeamPage() {
  const [view, setView] = useState<View>('welcome');
  const [input, setInput] = useState('');
  const [entries, setEntries] = useState<Entry[]>([]);
  const [jobs, setJobs] = useState<Record<string, TauricAgentJob>>({});
  const [activeId, setActiveId] = useState<string | null>(null);
  const [startedAt, setStartedAt] = useState<number | undefined>(undefined);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const columns = useColumns(stageRef);

  const running = activeId !== null;
  const model = useMemo(() => {
    const latest = Object.values(jobs).reverse().find((job) => job.model);
    return latest?.model ?? 'gemini-3.5-flash-lite';
  }, [jobs]);

  // 잡 폴링(800ms). R1 SSE 가 붙으면 이 블록이 스트림 구독으로 바뀐다.
  useEffect(() => {
    if (!activeId) return;
    let cancelled = false;
    const tick = async () => {
      const job = await fetchTauricJob(activeId).catch(() => null);
      if (cancelled || !job) return;
      setJobs((prev) => ({ ...prev, [job.id]: job }));
      if (job.state !== 'RUNNING') setActiveId(null);
    };
    void tick();
    const timer = setInterval(() => { void tick(); }, 800);
    return () => { cancelled = true; clearInterval(timer); };
  }, [activeId]);

  // 잡이 갱신되면 그 잡을 가진 턴만 원본 리듀서 모양으로 다시 접는다.
  useEffect(() => {
    setEntries((prev) => prev.map((entry) => {
      const job = entry.jobId ? jobs[entry.jobId] : undefined;
      return job ? { turn: turnFromTauricJob(job), jobId: entry.jobId } : entry;
    }));
  }, [jobs]);

  useEffect(() => {
    const element = scrollRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [entries]);

  const submit = useCallback(async () => {
    const question = input.trim();
    if (!question || activeId) return;
    setInput('');
    setView('research');
    setStartedAt(Date.now());
    setEntries((prev) => [...prev, { turn: newTurn(question), jobId: null }]);
    try {
      const job = await askTauricQuestion(question);
      setJobs((prev) => ({ ...prev, [job.id]: job }));
      setEntries((prev) => {
        const next = prev.slice();
        const last = next[next.length - 1];
        if (last) next[next.length - 1] = { ...last, jobId: job.id };
        return next;
      });
      setActiveId(job.id);
    } catch (error) {
      const code = error instanceof Error ? error.message : 'TAURIC_ASK_FAILED';
      setEntries((prev) => {
        const next = prev.slice();
        const last = next[next.length - 1];
        if (last) next[next.length - 1] = { turn: { ...last.turn, status: 'error', error: tauricJobReasonCopy(code) }, jobId: null };
        return next;
      });
      setStartedAt(undefined);
    }
  }, [activeId, input]);

  const turns = useMemo(() => entries.map((entry) => entry.turn), [entries]);
  const lastTurn = turns.length ? turns[turns.length - 1]! : null;
  const sources = useMemo(() => conversationSources(turns), [turns]);

  return (
    <div
      data-testid="ai-research-team-page"
      data-tui="trading-r1"
      style={{
        height: '100%',
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        background: theme.background,
        color: theme.text,
        fontFamily: MONO,
        fontSize: 12.5,
      }}
    >
      <div ref={stageRef} style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
        {view === 'welcome' ? (
          <Welcome
            columns={columns}
            mode="auto"
            model={model}
            value={input}
            onChange={setInput}
            onSubmit={() => { void submit(); }}
            disabled={running}
          />
        ) : (
          <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', gap: 8, padding: '10px 12px 0' }}>
            {/* 좁은 화면: 레일을 위 탭으로 (내용은 지우지 않는다) */}
            <div className="lg:hidden">
              <StackedRail turn={lastTurn} sources={sources} status={null} />
            </div>
            <div style={{ display: 'flex', flex: 1, minHeight: 0, gap: 12 }}>
              <Transcript turns={turns} scrollRef={scrollRef} startedAt={startedAt} />
              <div className="hidden lg:flex" style={{ minHeight: 0 }}>
                <SideRail turn={lastTurn} sources={sources} status={null} />
              </div>
            </div>
            <div style={{ flexShrink: 0, paddingBottom: 2 }}>
              <InputHeader mode="auto" model={model} />
              <div style={{ height: 4 }} />
              <Composer
                value={input}
                onChange={setInput}
                onSubmit={() => { void submit(); }}
                placeholder={running ? '조사가 끝나면 다시 물어볼 수 있습니다' : '후속 질문을 입력하세요 (Shift+Enter 줄바꿈)'}
                disabled={running}
                autoFocus={false}
              />
            </div>
          </div>
        )}
      </div>

      <Footer />
      <div className="lg:hidden"><BottomNav /></div>
    </div>
  );
}
