import { type KeyboardEvent, useEffect, useRef, useState } from 'react';
import { BrainCircuit, Loader2, Send, ShieldAlert, Sparkles, X } from 'lucide-react';
import { BottomNav } from '@/components/bottom-nav';
import { askTauricQuestion, fetchTauricJob, stepTone, tauricJobReasonCopy, type TauricAgentJob } from '@/lib/research-tauric-job';
import { displayCount } from '@/lib/display-count';

type Turn = {
  id: string;
  question: string;
  job: TauricAgentJob | null;
  error: string | null;
};

const AGENTS = [
  { id: 'quant', label: '퀀트 리서치', detail: '수익률 · 변동성 · 드로우다운 · 기술적', ready: true },
  { id: 'risk', label: '리스크 분석', detail: '무엇이 손실을 만드는가 · pre-mortem', ready: true },
  { id: 'equity', label: '기업 리서치', detail: '재무제표 · 공시 · 밸류에이션', ready: false },
  { id: 'macro', label: '매크로 전략', detail: '금리 · 섹터 · 자산 간 흐름', ready: false },
] as const;

const QUICK_PROMPTS = [
  '보유 중인 종목에서 잃을 수 있는 시나리오 3가지는?',
  '이 포지션이 틀렸다는 걸 가장 먼저 보여줄 신호는?',
  '레버리지를 낮춰야 한다면 그 이유는?',
];

export default function AiResearchTeamPage() {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const running = activeId !== null;
  const latest = [...turns].reverse().find((turn) => turn.job?.state === 'COMPLETED')?.job ?? null;

  useEffect(() => {
    if (!activeId) return;
    let cancelled = false;
    const tick = async () => {
      const job = await fetchTauricJob(activeId).catch(() => null);
      if (cancelled) return;
      if (!job) return;
      setTurns((prev) => prev.map((turn) => (turn.id === activeId ? { ...turn, job } : turn)));
      if (job.state !== 'RUNNING') setActiveId(null);
    };
    void tick();
    const timer = setInterval(() => { void tick(); }, 800);
    return () => { cancelled = true; clearInterval(timer); };
  }, [activeId]);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
  }, [turns]);

  async function submit(text: string) {
    const question = text.trim();
    if (!question || running) return;
    setNotice(null);
    setInput('');
    const tempId = `temp-${Date.now()}`;
    setTurns((prev) => [...prev, { id: tempId, question, job: null, error: null }]);
    try {
      const job = await askTauricQuestion(question);
      setTurns((prev) => prev.map((turn) => (turn.id === tempId ? { ...turn, id: job.id, job } : turn)));
      setActiveId(job.id);
    } catch (error) {
      const code = error instanceof Error ? error.message : 'TAURIC_ASK_FAILED';
      setTurns((prev) => prev.map((turn) => (turn.id === tempId ? { ...turn, error: tauricJobReasonCopy(code) } : turn)));
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void submit(input);
    }
  }

  return (
    <div className="min-h-[100dvh] bg-background" data-testid="ai-research-team-page">
      {/* 상단 바: 영상의 모델·모드 표시에 대응 */}
      <header className="sticky top-0 z-20 border-b border-card-border bg-background/95 backdrop-blur">
        <div className="mx-auto flex max-w-[1400px] items-center gap-2 px-3 py-2.5 sm:px-5">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
            <BrainCircuit className="h-4 w-4" aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-sm font-black">AI 리서치 팀</h1>
            <p className="truncate text-[10px] text-muted-foreground">
              {latest?.model ?? 'gemini-3.5-flash-lite'} · {running ? '조사 중' : '대기'}
            </p>
          </div>
          <span className="hidden shrink-0 rounded-full border border-card-border bg-card px-2 py-1 text-[10px] font-black text-muted-foreground sm:inline">AUTO</span>
          <span className="shrink-0 rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[10px] font-black text-amber-700 dark:text-amber-300">증거 아님</span>
        </div>
      </header>

      <div className="mx-auto grid max-w-[1400px] grid-cols-1 gap-0 lg:grid-cols-[236px_minmax(0,1fr)] xl:grid-cols-[236px_minmax(0,1fr)_288px]">
        {/* 좌: 에이전트 (모바일에서는 칩 줄) */}
        <aside className="hidden border-r border-card-border lg:block" aria-label="에이전트 팀">
          <div className="sticky top-[57px] space-y-3 p-3">
            <p className="px-1 text-[10px] font-black uppercase tracking-[0.14em] text-muted-foreground">에이전트 팀</p>
            {AGENTS.map((agent) => (
              <div key={agent.id} className="rounded-xl border border-card-border bg-card p-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-black">{agent.label}</span>
                  <span className={`h-1.5 w-1.5 rounded-full ${agent.ready ? 'bg-emerald-500' : 'bg-muted-foreground/50'}`} aria-hidden="true" />
                </div>
                <p className="mt-1 text-[10px] leading-4 text-muted-foreground">{agent.detail}</p>
                {!agent.ready ? <p className="mt-1 text-[9px] font-bold text-amber-700 dark:text-amber-300">데이터 키 없음 · 비활성</p> : null}
              </div>
            ))}
            <p className="px-1 pt-1 text-[10px] leading-4 text-muted-foreground">
              주문·승격 권한은 없습니다. 답변은 리서치 의견이며 증거가 아닙니다.
            </p>
          </div>
        </aside>

        {/* 중앙: 대화 */}
        <main className="flex min-h-[calc(100dvh-57px)] min-w-0 flex-col">
          <div className="flex gap-1.5 overflow-x-auto border-b border-card-border px-3 py-2 lg:hidden" aria-label="에이전트 팀 요약">
            {AGENTS.map((agent) => (
              <span key={agent.id} className={`shrink-0 rounded-full border px-2 py-1 text-[10px] font-bold ${
                agent.ready ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300' : 'border-card-border bg-card text-muted-foreground'
              }`}>
                {agent.label}
              </span>
            ))}
          </div>

          <div ref={scrollRef} className="flex-1 space-y-4 overflow-y-auto px-3 pb-4 pt-3 sm:px-5">
            {turns.length === 0 ? (
              <section className="rounded-2xl border border-dashed border-card-border bg-card/50 p-4">
                <p className="text-sm font-black">무엇이든 물어보세요.</p>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">
                  질문 하나로 에이전트들이 각자 조사하고, 근거에 번호를 붙여 답합니다.
                  주문은 하지 않습니다.
                </p>
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {QUICK_PROMPTS.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      onClick={() => void submit(prompt)}
                      className="rounded-full border border-card-border bg-background px-3 py-1.5 text-left text-[11px] font-bold text-muted-foreground hover:border-primary/40 hover:text-foreground"
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              </section>
            ) : null}

            {turns.map((turn) => (
              <article key={turn.id} className="space-y-2">
                <div className="flex items-start gap-2">
                  <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-[10px] font-black text-primary">Q</span>
                  <p className="min-w-0 flex-1 whitespace-pre-wrap rounded-2xl bg-muted/60 px-3 py-2 text-xs leading-5">{turn.question}</p>
                </div>

                {turn.error ? (
                  <p className="ml-8 flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 p-2.5 text-[11px] text-destructive" role="status">
                    <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />{turn.error}
                  </p>
                ) : null}

                {turn.job ? (
                  <div className="ml-8 space-y-2">
                    <ol className="space-y-1" aria-label="에이전트 진행 단계">
                      {turn.job.steps.map((step) => (
                        <li key={`${step.seq}-${step.label}`} className="flex items-start gap-2 text-[11px] text-muted-foreground">
                          <span className={`mt-1 h-1.5 w-1.5 shrink-0 rounded-full ${stepTone(step.kind)}`} aria-hidden="true" />
                          <span className="min-w-0">{step.label}</span>
                        </li>
                      ))}
                      {turn.job.state === 'RUNNING' ? (
                        <li className="flex items-center gap-2 text-[11px] font-bold text-primary">
                          <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />조사 중…
                        </li>
                      ) : null}
                    </ol>

                    {turn.job.state === 'COMPLETED' && turn.job.answer ? (
                      <div className="rounded-2xl border border-card-border bg-card p-3">
                        <p className="whitespace-pre-wrap text-xs leading-5">{turn.job.answer}</p>
                        {turn.job.sources.length > 0 ? (
                          <ol className="mt-3 space-y-1 border-t border-card-border pt-2 text-[10px] text-muted-foreground">
                            {turn.job.sources.map((source, index) => (
                              <li key={`${source.n ?? index}`} className="truncate">
                                [{displayCount(source.n)}] {source.tool ?? '도구 미확인'} · {source.label ?? '내용 미확인'}
                                {source.source ? ` (${source.source})` : ''}
                              </li>
                            ))}
                          </ol>
                        ) : null}
                        <p className="mt-2 text-[10px] text-muted-foreground">
                          {turn.job.model ?? '모델 미확인'}
                          {turn.job.durationMs == null ? '' : ` · ${(turn.job.durationMs / 1000).toFixed(1)}초`}
                          {' · '}주문 권한 없음
                        </p>
                      </div>
                    ) : null}

                    {turn.job.state === 'FAILED' || turn.job.state === 'BLOCKED' ? (
                      <p className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 p-2.5 text-[11px] text-destructive" role="status">
                        <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />{tauricJobReasonCopy(turn.job.reason)}
                      </p>
                    ) : null}
                  </div>
                ) : null}
              </article>
            ))}
          </div>

          {/* 입력 (모바일 하단 고정) */}
          <div className="sticky bottom-0 border-t border-card-border bg-background/95 px-3 pb-2 pt-2 backdrop-blur sm:px-5">
            {notice ? (
              <p className="mb-1.5 flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
                <span>{notice}</span>
                <button type="button" onClick={() => setNotice(null)} aria-label="알림 닫기"><X className="h-3 w-3" /></button>
              </p>
            ) : null}
            <div className="flex items-end gap-2">
              <textarea
                value={input}
                onChange={(event) => setInput(event.target.value.slice(0, 500))}
                onKeyDown={onKeyDown}
                rows={1}
                disabled={running}
                placeholder={running ? '조사가 끝나면 다시 물어볼 수 있습니다.' : '질문을 입력하세요 (Shift+Enter 줄바꿈)'}
                className="min-h-11 max-h-32 min-w-0 flex-1 resize-none rounded-xl border border-card-border bg-card px-3 py-2.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-60"
                aria-label="질문"
              />
              <button
                type="button"
                onClick={() => void submit(input)}
                disabled={running || !input.trim()}
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-primary text-primary-foreground disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2"
                aria-label="질문 보내기"
              >
                {running ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Send className="h-4 w-4" aria-hidden="true" />}
              </button>
            </div>
            <p className="mt-1 text-right text-[9px] text-muted-foreground">{input.length}/500</p>
          </div>
        </main>

        {/* 우: 출처 (xl 이상) */}
        <aside className="hidden border-l border-card-border xl:block" aria-label="출처와 권한">
          <div className="sticky top-[57px] space-y-3 p-3">
            <div className="flex items-center gap-1.5">
              <Sparkles className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
              <p className="text-[10px] font-black uppercase tracking-[0.14em] text-muted-foreground">이번 답변의 출처</p>
            </div>
            {latest && latest.sources.length > 0 ? (
              <ul className="space-y-2">
                {latest.sources.map((source, index) => (
                  <li key={`${source.n ?? index}`} className="rounded-xl border border-card-border bg-card p-2.5 text-[10px] leading-4">
                    <p className="font-black">[{displayCount(source.n)}] {source.tool ?? '도구 미확인'}</p>
                    <p className="mt-0.5 break-words text-muted-foreground">{source.label ?? '내용 미확인'}</p>
                    {source.source ? <p className="mt-1 font-mono text-[9px] text-muted-foreground">{source.source}</p> : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-[10px] leading-4 text-muted-foreground">
                아직 출처가 없습니다. 계산 도구를 쓰는 질문이면 여기에 번호별 근거가 쌓입니다.
              </p>
            )}
            <div className="rounded-xl border border-card-border bg-card p-2.5">
              <p className="text-[10px] font-black">권한</p>
              <ul className="mt-1 space-y-0.5 text-[10px] text-muted-foreground">
                <li>주문 · 실행: 없음</li>
                <li>숫자(손익/EV) 생성: 없음</li>
                <li>전략 승격: 제안만</li>
                <li>유료 모델 폴백: 금지</li>
              </ul>
            </div>
          </div>
        </aside>
      </div>

      <div className="lg:hidden"><BottomNav /></div>
    </div>
  );
}
