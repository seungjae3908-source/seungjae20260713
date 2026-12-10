import { type FormEvent, useEffect, useRef, useState } from 'react';
import { Loader2, Send, ShieldAlert } from 'lucide-react';
import { authorizedFetch } from '@/lib/auth-fetch.ts';
import { displayCount } from '@/lib/display-count';
import { describeErrorForDisplay } from '@/lib/error-reason';

type Step = { seq: number; at: string; kind: string; label: string };
type Job = {
  id: string;
  state: 'RUNNING' | 'COMPLETED' | 'FAILED' | 'BLOCKED';
  question: string;
  provider: string;
  steps: Step[];
  answer: string | null;
  sources: Array<{ n?: number | null; tool?: string | null; label?: string | null; source?: string | null }>;
  model: string | null;
  durationMs: number | null;
  reason: string | null;
  authority: { orderAllowed: boolean; researchProposalOnly: boolean; executionAuthority: string };
};

const REASON_COPY: Readonly<Record<string, string>> = {
  TAURIC_RESEARCH_BUSY: '다른 리서치가 진행 중입니다. 잠시 후 다시 시도해 주세요.',
  TAURIC_RESEARCH_ALREADY_RUNNING: '이미 질문이 진행 중입니다.',
  TAURIC_RATE_LIMITED: '질문이 너무 잦습니다. 잠시 후 다시 시도해 주세요.',
  TAURIC_QUESTION_TOO_LONG: '질문은 500자 이내로 입력해 주세요.',
  TAURIC_RESEARCH_TIMEOUT: '시간이 초과됐습니다. 질문을 더 좁혀 보세요.',
  TAURIC_RUNNER_NO_RESULT: '엔진이 결과를 남기지 않았습니다.',
  TAURIC_EMPTY_ANSWER: '답변이 비어 있습니다.',
  TAURIC_PROVIDER_PROMPT_TOO_LARGE: '이 제공자의 무료 한도로는 엔진을 돌릴 수 없습니다.',
  TAURIC_DAILY_QUOTA_EXHAUSTED: '오늘 무료 호출 한도를 모두 썼습니다.',
};

function reasonCopy(reason: string | null): string {
  if (!reason) return '사유 미확인';
  const base = reason.split(':')[0];
  return REASON_COPY[base] ?? base;
}

/**
 * 영상과 같은 흐름: 질문 → 에이전트가 일하는 과정이 실시간으로 쌓임 → 출처 붙은 답변.
 * 주문·승격 권한은 없고, 답변은 리서치 의견이다.
 */
export function ResearchTauricAgent() {
  const [question, setQuestion] = useState('');
  const [job, setJob] = useState<Job | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  useEffect(() => {
    if (!job || job.state !== 'RUNNING') return;
    const id = job.id;
    timer.current = setTimeout(async () => {
      try {
        const response = await authorizedFetch(`/api/research/tauric/job/${encodeURIComponent(id)}`, { method: 'GET' });
        const body = await response.json().catch(() => null) as { ok?: boolean; job?: Job } | null;
        if (body?.ok && body.job) setJob(body.job);
      } catch {
        // 일시적 네트워크 오류는 다음 폴링에서 회복한다.
      }
    }, 800);
    return () => { if (timer.current) clearTimeout(timer.current); };
  }, [job]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const text = question.trim();
    if (!text || submitting) return;
    setSubmitting(true);
    setError(null);
    setJob(null);
    try {
      const response = await authorizedFetch('/api/research/tauric/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: text }),
      });
      const body = await response.json().catch(() => null) as { ok?: boolean; code?: string; job?: Job } | null;
      if (!response.ok || !body?.ok || !body.job) {
        setError(reasonCopy(body?.code ?? `HTTP_${response.status}`));
        return;
      }
      setJob(body.job);
    } catch {
      setError('질문을 보내지 못했습니다.');
    } finally {
      setSubmitting(false);
    }
  }

  const running = job?.state === 'RUNNING';

  return (
    <section className="rounded-3xl border border-card-border bg-card p-4 shadow-sm sm:p-5" aria-label="AI 트레이딩 팀에게 질문" data-testid="research-tauric-agent">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-lg font-black">AI 리서치 팀</h2>
          <p className="mt-1 text-[11px] text-muted-foreground">질문 하나로 에이전트들이 각자 조사하고, 출처를 붙여 답합니다.</p>
        </div>
        <span className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[10px] font-black text-amber-700 dark:text-amber-300">증거 아님</span>
      </div>

      <form onSubmit={submit} className="mt-3 flex flex-col gap-2 sm:flex-row">
        <label className="sr-only" htmlFor="tauric-agent-question">질문</label>
        <input
          id="tauric-agent-question"
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
          maxLength={500}
          placeholder="예: SK하이닉스를 보유했을 때 잃을 수 있는 시나리오는?"
          className="min-h-11 min-w-0 flex-1 rounded-xl border border-card-border bg-background px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-primary"
          disabled={running}
        />
        <button
          type="submit"
          disabled={running || submitting || !question.trim()}
          className="flex min-h-11 items-center justify-center gap-2 rounded-xl bg-primary px-4 text-sm font-black text-primary-foreground disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2"
        >
          {running ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Send className="h-4 w-4" aria-hidden="true" />}
          {running ? '조사 중' : '질문'}
        </button>
      </form>

      {error ? (
        <p className="mt-3 flex items-start gap-2 text-xs text-destructive" role="status">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />{describeErrorForDisplay(error)}
        </p>
      ) : null}

      {job ? (
        <div className="mt-4 space-y-3" aria-live="polite">
          <ol className="space-y-1.5" data-testid="tauric-agent-steps">
            {job.steps.map((step) => (
              <li key={`${step.seq}-${step.label}`} className="flex items-start gap-2 text-[11px] text-muted-foreground">
                <span className={`mt-1 h-1.5 w-1.5 shrink-0 rounded-full ${
                  step.kind === 'tool-failed' ? 'bg-amber-500'
                    : step.kind === 'answered' || step.kind === 'agent-done' ? 'bg-emerald-500'
                      : step.kind === 'notice' ? 'bg-muted-foreground'
                        : 'bg-primary'
                }`} aria-hidden="true" />
                <span className="min-w-0">{step.label}</span>
              </li>
            ))}
            {running ? (
              <li className="flex items-center gap-2 text-[11px] font-bold text-primary">
                <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />조사 중…
              </li>
            ) : null}
          </ol>

          {job.state === 'COMPLETED' && job.answer ? (
            <div className="rounded-2xl border border-card-border bg-background p-3">
              <p className="whitespace-pre-wrap text-xs leading-5">{job.answer}</p>
              {job.sources.length > 0 ? (
                <ul className="mt-3 space-y-1 border-t border-card-border pt-2 text-[10px] text-muted-foreground">
                  {job.sources.map((source, index) => (
                    <li key={`${source.n ?? index}`} className="truncate">
                      [{displayCount(source.n)}] {source.tool ?? '도구 미확인'} · {source.label ?? '내용 미확인'}
                      {source.source ? ` (${source.source})` : ''}
                    </li>
                  ))}
                </ul>
              ) : null}
              <p className="mt-3 text-[10px] text-muted-foreground">
                {job.model ?? '모델 미확인'}
                {job.durationMs == null ? '' : ` · ${(job.durationMs / 1000).toFixed(1)}초`}
                {' · '}주문 권한 {job.authority.orderAllowed ? '있음' : '없음'}
                {' · '}리서치 의견(증거 아님)
              </p>
            </div>
          ) : job.state === 'FAILED' || job.state === 'BLOCKED' ? (
            <p className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive" role="status">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />{reasonCopy(job.reason)}
            </p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
