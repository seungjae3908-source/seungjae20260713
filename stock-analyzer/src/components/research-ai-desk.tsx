import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Bot, RefreshCw } from 'lucide-react';
import { authorizedFetch } from '@/lib/auth-fetch';
import {
  describeMachineLearning,
  isValidAiResearchDesk,
  providerLabel,
  roadmapStateLabel,
  verdictLabel,
  youtubeStatusLabel,
  youtubeZeroReasonLabel,
  type AiDeskFreeProvider,
  type AiDeskModelRow,
  type AiResearchDesk,
} from '@/lib/ai-research-desk';

async function fetchDesk(signal?: AbortSignal): Promise<AiResearchDesk> {
  const response = await authorizedFetch('/api/research/ai-research/desk', {
    method: 'GET', headers: { Accept: 'application/json' }, signal,
  });
  if (response.status === 401 || response.status === 403) throw new Error('로그인이 필요합니다.');
  if (!response.ok) throw new Error('AI 연구 기록을 불러오지 못했습니다.');
  const data: unknown = await response.json();
  if (!isValidAiResearchDesk(data)) throw new Error('검증되지 않은 응답은 표시하지 않습니다.');
  return data;
}

function formatTime(value: string | null): string {
  if (!value) return '확인 못 함';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '확인 못 함';
  return new Intl.DateTimeFormat('ko-KR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Seoul' }).format(date);
}

function providerLine(provider: AiDeskFreeProvider): string {
  const pause = provider.pausedUntil ? ` · ${formatTime(provider.pausedUntil)}까지 잠시 멈춤` : ' · 쉬지 않고 작동 중';
  const runs = provider.consecutiveRateLimits != null ? ` · 연속 호출 한도 ${provider.consecutiveRateLimits}회` : '';
  return `${providerLabel(provider.provider)} · 최근 연구 ${formatTime(provider.lastRunAt)}${pause}${runs}`;
}

function ModelRow({ row }: { row: AiDeskModelRow }) {
  const auc = row.pooledAuc == null ? '점수 없음' : `예측 점수 ${row.pooledAuc.toFixed(2)}`;
  const samples = row.samples == null ? '표본 수 없음' : `표본 ${row.samples}개`;
  return (
    <li className="rounded-xl border border-card-border bg-background px-3 py-2 text-xs" data-testid="ai-desk-model-row">
      <span className="font-black">{row.market} {row.symbol} {row.timeframe} {row.direction}</span>
      <span className="text-muted-foreground"> · {samples} · {auc} · </span>
      <span className="font-bold">{verdictLabel(row.verdict)}</span>
      <span className="text-muted-foreground"> · {formatTime(row.createdAt)}</span>
    </li>
  );
}

/** AI 데스크 — AI 연구소가 실제로 남긴 기록만 초보자용으로 요약한 읽기 전용 화면. 주문하지 않는다. */
export function ResearchAiDeskPanel() {
  const [open, setOpen] = useState(false);
  const query = useQuery({
    queryKey: ['research-ai-research-desk'],
    queryFn: ({ signal }) => fetchDesk(signal),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  const desk = query.isSuccess && !query.isFetching ? query.data : null;
  const providers = desk ? desk.freeAi.providers : [];
  const youtube = desk?.youtube ?? null;

  return (
    <section className="rounded-3xl border border-card-border bg-card p-4 sm:p-5" data-testid="research-ai-desk" aria-labelledby="ai-desk-heading">
      <div className="flex items-center gap-2">
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-primary/10 text-primary"><Bot className="h-4 w-4" aria-hidden="true" /></span>
        <div className="min-w-0 flex-1">
          <h2 id="ai-desk-heading" className="text-base font-black">AI 데스크</h2>
          <p className="text-[11px] text-muted-foreground">무료 AI와 머신러닝이 무엇을 연구했는지 기록으로 보여주는 곳입니다.</p>
        </div>
        <button
          type="button"
          aria-label="AI 데스크 새로고침"
          onClick={() => void query.refetch()}
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-card-border bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        >
          <RefreshCw className={`h-4 w-4 ${query.isFetching ? 'animate-spin' : ''}`} aria-hidden="true" />
        </button>
      </div>

      {query.isPending ? (
        <p className="mt-4 text-xs text-muted-foreground">AI 연구 기록을 불러오는 중입니다…</p>
      ) : null}
      {query.isError ? (
        <div role="alert" className="mt-4 rounded-2xl border border-destructive/30 bg-destructive/10 p-3.5 text-xs" data-testid="ai-desk-error">
          <p className="font-black text-destructive">AI 연구 기록을 불러오지 못했습니다.</p>
          <p className="mt-1 text-muted-foreground">기록이 없는 것을 정상으로 바꿔 보여주지 않습니다. 잠시 뒤 다시 확인해 주세요.</p>
        </div>
      ) : null}

      {desk ? (
        <div className="mt-4 space-y-3">
          <div className="rounded-2xl border border-card-border bg-background p-3.5">
            <p className="text-sm font-black" data-testid="ai-desk-summary">
              무료 AI {providers.length > 0 ? `${providers.map((row) => providerLabel(row.provider)).join(', ')} 작동 기록 있음` : '기록 없음'}
              {desk.freeAi.groqRecorded ? ' · 그록 기록 있음' : ' · 그록 기록 없음'}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">{describeMachineLearning(desk.machineLearning)}</p>
            <p className="mt-1 text-xs text-muted-foreground">
              유튜브 영상 조사: {youtubeStatusLabel(youtube?.status ?? null)}
              {youtube && youtube.newVideos != null ? ` · 새로 얻은 영상 ${youtube.newVideos}건` : ''}
            </p>
            <p className="mt-1 text-[11px] text-muted-foreground">마지막 확인 {formatTime(desk.generatedAt)}</p>
            <button
              type="button"
              onClick={() => setOpen((value) => !value)}
              aria-expanded={open}
              data-testid="ai-desk-toggle"
              className="mt-2 min-h-9 rounded-xl border border-card-border px-3 text-xs font-black focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            >
              {open ? '간단히 보기' : '자세히 보기'}
            </button>
          </div>

          {open ? (
            <div className="space-y-5">
              <div>
                <h3 className="text-sm font-black">1. 무료 AI 퀀트 연구</h3>
                <p className="mt-1 text-[11px] text-muted-foreground">제미나이·그록 같은 무료 AI에게 전략 아이디어를 묻는 담당입니다.</p>
                <ul className="mt-2 space-y-1.5 text-xs">
                  {providers.length === 0 ? (
                    <li className="rounded-xl border border-card-border bg-background px-3 py-2 text-muted-foreground">아직 연구 기록이 없습니다.</li>
                  ) : providers.map((row) => (
                    <li key={row.provider} className="rounded-xl border border-card-border bg-background px-3 py-2">{providerLine(row)}</li>
                  ))}
                </ul>
                {!desk.freeAi.groqRecorded ? (
                  <p className="mt-1.5 text-[11px] text-amber-700 dark:text-amber-300">그록은 아직 기록 파일이 없습니다. 실제로 호출되기 전까지는 정상이라고 표시하지 않습니다.</p>
                ) : null}
              </div>

              <div>
                <h3 className="text-sm font-black">2. 머신러닝 자체 모델 학습</h3>
                <p className="mt-1 text-[11px] text-muted-foreground">우리 데이터로 직접 모델을 학습시키는 담당입니다. 점수는 문제 난이도 0.5보다 높을 때만 의미가 있습니다.</p>
                <p className="mt-2 text-xs font-bold">{describeMachineLearning(desk.machineLearning)}</p>
                <p className="mt-0.5 text-[11px] text-muted-foreground">가장 최근 학습 {formatTime(desk.machineLearning.latestTrainedAt)}</p>
                {desk.machineLearning.recent.length > 0 ? (
                  <ul className="mt-2 space-y-1.5">
                    {desk.machineLearning.recent.map((row) => <ModelRow key={row.id} row={row} />)}
                  </ul>
                ) : null}
              </div>

              <div>
                <h3 className="text-sm font-black">3. 유튜브 AI 영상 조사</h3>
                <p className="mt-1 text-[11px] text-muted-foreground">유튜브에서 매매 관련 영상을 찾아 연구 재료로 모으는 담당입니다.</p>
                {youtube ? (
                  <p className="mt-2 text-xs">
                    {youtubeStatusLabel(youtube.status)}
                    {youtube.scanned != null ? ` · 살펴본 영상 ${youtube.scanned}개` : ''}
                    {youtube.newVideos != null ? ` · 새로 얻은 영상 ${youtube.newVideos}개` : ''}
                    {youtube.zeroResultReason ? ` — ${youtubeZeroReasonLabel(youtube.zeroResultReason)}` : ''}
                  </p>
                ) : (
                  <p className="mt-2 text-xs text-muted-foreground">아직 조사 기록이 없습니다.</p>
                )}
              </div>

              <div>
                <h3 className="text-sm font-black">4. 앞으로 할 연구</h3>
                <ul className="mt-2 space-y-1.5 text-xs">
                  {desk.roadmap.map((row) => (
                    <li key={row.step} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-card-border bg-background px-3 py-2">
                      <span>{row.step}</span>
                      <span className="font-black text-muted-foreground">{roadmapStateLabel(row.state)}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <p className="text-[11px] text-muted-foreground" data-testid="ai-desk-disclaimer">{desk.disclaimer}</p>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
