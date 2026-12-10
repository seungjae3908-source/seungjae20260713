import { useQuery } from '@tanstack/react-query';
import { FlaskConical, ShieldAlert } from 'lucide-react';
import { displayCount, displayCountUnit } from '@/lib/display-count';
import { fetchTauricResearch, tauricReasonCopy } from '@/lib/research-tauric';

/**
 * 외부 리서치(Tauric Research 엔진) 실행 기록 패널.
 *
 * 표시 원칙:
 *  - 증거가 아니다. 비용표·원장·paper forward 와 결속되지 않았음을 항상 함께 보여준다.
 *  - 없으면 0건이 아니라 사유를 보여준다.
 *  - 주문·승격·숫자 권한이 없다는 사실을 화면에 남긴다.
 */
export function ResearchTauricPanel() {
  const query = useQuery({
    queryKey: ['research', 'tauric', 'latest'],
    queryFn: ({ signal }) => fetchTauricResearch(signal),
    staleTime: 60_000,
    retry: false,
  });

  const data = query.data;
  const latest = data?.runs?.[0] ?? null;

  return (
    <section
      className="rounded-3xl border border-card-border bg-card p-4 shadow-sm"
      aria-label="외부 리서치 기록"
      data-testid="research-tauric-panel"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex items-center gap-2">
          <FlaskConical className="h-4 w-4 text-primary" aria-hidden="true" />
          <h2 className="text-sm font-black">외부 리서치 · Tauric Research</h2>
        </div>
        <span className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[10px] font-black text-amber-700 dark:text-amber-300">
          증거 아님
        </span>
      </div>

      {query.isPending ? (
        <p className="mt-3 text-xs text-muted-foreground" aria-live="polite">불러오는 중…</p>
      ) : query.isError ? (
        <p className="mt-3 flex items-start gap-2 text-xs text-destructive" role="status">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          리서치 기록을 불러오지 못했습니다. 0건으로 표시하지 않습니다.
        </p>
      ) : !data?.available ? (
        <p className="mt-3 text-xs text-muted-foreground" role="status">
          {tauricReasonCopy(data?.reason)}
          {data?.skippedLines ? ` · 해석하지 못한 줄 ${displayCountUnit(data.skippedLines)}` : ''}
        </p>
      ) : latest ? (
        <div className="mt-3 space-y-3">
          <div className="flex flex-wrap items-center gap-2 text-[10px] text-muted-foreground">
            <span className="rounded-full border border-card-border bg-background px-2 py-0.5 font-black">{latest.status}</span>
            <span className="font-mono">{latest.model ?? '모델 미확인'}</span>
            <span>{latest.durationMs == null ? '소요시간 미확인' : `${(latest.durationMs / 1000).toFixed(1)}초`}</span>
            <span>도구 {displayCountUnit(latest.toolCount, '회')}</span>
          </div>

          <p className="rounded-xl border border-card-border bg-background p-3 text-[11px] font-bold text-muted-foreground">
            Q. {latest.question}
          </p>

          <p className="whitespace-pre-wrap text-xs leading-5">{latest.answer ?? '답변 미수집'}</p>

          {latest.sources.length > 0 ? (
            <ul className="space-y-1 text-[10px] text-muted-foreground">
              {latest.sources.map((source, index) => (
                <li key={`${source.n ?? index}-${source.tool ?? ''}`} className="truncate">
                  [{displayCount(source.n)}] {source.tool ?? '도구 미확인'} · {source.label ?? '내용 미확인'}
                  {source.source ? ` (${source.source})` : ''}
                </li>
              ))}
            </ul>
          ) : null}

          <p className="text-[10px] leading-4 text-muted-foreground">
            {data.evidence.note} · 주문 권한 {data.authority.orderAllowed ? '있음' : '없음'} · 승격 권한{' '}
            {data.authority.researchProposalOnly ? '제안만' : '미확인'} · 누적 {displayCountUnit(data.totalRuns)}
          </p>
        </div>
      ) : (
        <p className="mt-3 text-xs text-muted-foreground">표시할 실행이 없습니다.</p>
      )}
    </section>
  );
}
