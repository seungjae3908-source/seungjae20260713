import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Eye, RefreshCw, ShieldCheck } from 'lucide-react';
import { authorizedFetch } from '@/lib/auth-fetch';
import {
  blockerLabel,
  describePoolStatus,
  directionLabel,
  formatNetReturn,
  isValidForwardObserverDesk,
  laneLabel,
  marketLabel,
  marketOrderRows,
  timeframeLabel,
  type DeskLane,
  type DeskPool,
  type ForwardObserverDesk,
} from '@/lib/forward-observer-desk';

async function fetchDesk(signal?: AbortSignal): Promise<ForwardObserverDesk> {
  const response = await authorizedFetch('/api/research/forward-observer/desk', {
    method: 'GET', headers: { Accept: 'application/json' }, signal,
  });
  if (response.status === 401 || response.status === 403) throw new Error('로그인이 필요합니다.');
  if (!response.ok) throw new Error('관찰 기록을 불러오지 못했습니다.');
  const data: unknown = await response.json();
  if (!isValidForwardObserverDesk(data)) throw new Error('검증되지 않은 응답은 표시하지 않습니다.');
  return data;
}

function formatTime(value: string | null): string {
  if (!value) return '확인 못 함';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '확인 못 함';
  return new Intl.DateTimeFormat('ko-KR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Seoul' }).format(date);
}

function poolTitle(pool: DeskPool): string {
  return [marketLabel(pool.market), timeframeLabel(pool.timeframe), directionLabel(pool.direction)].join(' · ');
}

function PoolCard({ pool, recentWindow }: { pool: DeskPool; recentWindow: number }) {
  const status = describePoolStatus(pool);
  const settledText = pool.recentSampleSize == null
    ? `정산 ${pool.sampleSize}건 / 기준 ${pool.minimumSampleSize}건`
    : `최근 ${pool.recentSampleSize}건 기준 (정산 ${pool.sampleSize}건 / 기준 ${pool.minimumSampleSize}건)`;
  return (
    <article className="rounded-2xl border border-card-border bg-background p-3.5" data-testid="desk-pool-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-black">{poolTitle(pool)}</h3>
        <span className={`rounded-full border px-2 py-0.5 text-[11px] font-black ${
          pool.status === 'PROMOTED'
            ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
            : pool.status === 'DEMOTED'
              ? 'border-orange-500/30 bg-orange-500/10 text-orange-700 dark:text-orange-300'
              : 'border-border bg-muted/50 text-muted-foreground'
        }`}>{status.title}</span>
      </div>
      <p className="mt-2 text-xs leading-5 text-muted-foreground">{status.detail}</p>
      <dl className="mt-2.5 grid gap-1.5 text-xs sm:grid-cols-3">
        <div>
          <dt className="text-muted-foreground">정산 기록</dt>
          <dd className="font-bold">{settledText}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">비용 뺀 평균 수익</dt>
          <dd className="font-bold">{formatNetReturn(pool.expectedNetReturn)}{pool.costBps != null ? ` (비용 ${pool.costBps}bp 차감)` : ''}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">최근 {recentWindow}건 평균</dt>
          <dd className="font-bold">{formatNetReturn(pool.recentNetReturn)}</dd>
        </div>
      </dl>
      <p className="mt-2 text-[11px] text-muted-foreground">
        기록 중 {pool.observed}건 (정산 대기 {pool.pending}건) · 마지막 신호 {formatTime(pool.lastObservedAt)}
      </p>
    </article>
  );
}

function LaneRow({ lane }: { lane: DeskLane }) {
  const blockers = Object.entries(lane.blockers);
  const symbols = lane.failedSymbols;
  const shown = symbols.slice(0, 5);
  return (
    <li className="rounded-xl border border-card-border bg-background px-3 py-2 text-xs" data-testid="desk-lane-row">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-black">{laneLabel(lane)}</span>
        <span className="text-muted-foreground">새로 기록 {lane.recorded ?? 0}건</span>
        {lane.noTrade ? <span className="text-muted-foreground"> · 신호 없음 {lane.noTrade}건</span> : null}
        {lane.blocked ? <span className="text-amber-700 dark:text-amber-300"> · 관찰 안 함 {lane.blocked}건</span> : null}
      </div>
      {blockers.length > 0 ? (
        <p className="mt-1 text-[11px] text-muted-foreground">
          관찰 안 함 이유: {blockers.map(([code, n]) => `${blockerLabel(code)} ${n}건`).join(', ')}
        </p>
      ) : null}
      {lane.symbolFailures > 0 ? (
        <p className="mt-1 text-[11px] text-amber-700 dark:text-amber-300">
          시세를 못 받은 종목 {lane.symbolFailures}개{shown.length ? `: ${shown.join(', ')}${symbols.length > shown.length ? ` 외 ${symbols.length - shown.length}개` : ''}` : ''}
          <span className="text-muted-foreground"> — 그 종목만 빼고 나머지는 그대로 기록했습니다.</span>
        </p>
      ) : null}
      {lane.symbolFailures === 0 && blockers.length === 0 && !lane.recorded && !lane.noTrade ? (
        <p className="mt-1 text-[11px] text-muted-foreground">이번 점검에서는 확인된 신호가 없었습니다.</p>
      ) : null}
    </li>
  );
}

/** 관찰 데스크 — 전진 관찰 기록을 초보자용으로 요약한 읽기 전용 화면. 주문하지 않는다. */
export function ResearchForwardObserverDeskPanel({ open: openProp, onOpenChange }: { open?: boolean; onOpenChange?: (next: boolean) => void } = {}) {
  const [openState, setOpenState] = useState(false);
  const open = openProp ?? openState;
  const setOpen = (next: boolean | ((value: boolean) => boolean)) => {
    const resolved = typeof next === 'function' ? next(open) : next;
    if (openProp === undefined) setOpenState(resolved);
    onOpenChange?.(resolved);
  };
  const query = useQuery({
    queryKey: ['research-forward-observer-desk'],
    queryFn: ({ signal }) => fetchDesk(signal),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  const desk = query.isSuccess && !query.isFetching ? query.data : null;
  const lanes = desk ? [...desk.lastCycle.lanes].sort((left, right) => (left.laneId ?? '').localeCompare(right.laneId ?? '')) : [];
  const markets = desk ? marketOrderRows(desk.byMarket) : [];

  return (
    <section className="rounded-3xl border border-card-border bg-card p-4 sm:p-5" data-testid="research-forward-observer-desk" aria-labelledby="desk-heading">
      <div className="flex items-center gap-2">
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-primary/10 text-primary"><Eye className="h-4 w-4" aria-hidden="true" /></span>
        <div className="min-w-0 flex-1">
          <h2 id="desk-heading" className="text-base font-black">관찰 데스크</h2>
          <p className="text-[11px] text-muted-foreground">검색기가 찾은 신호를 기록만 하고 어떻게 됐는지 세는 곳입니다.</p>
        </div>
        <button
          type="button"
          aria-label="관찰 데스크 새로고침"
          onClick={() => void query.refetch()}
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-card-border bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        >
          <RefreshCw className={`h-4 w-4 ${query.isFetching ? 'animate-spin' : ''}`} aria-hidden="true" />
        </button>
      </div>

      {query.isPending ? (
        <p className="mt-4 text-xs text-muted-foreground">관찰 기록을 불러오는 중입니다…</p>
      ) : null}
      {query.isError ? (
        <div role="alert" className="mt-4 rounded-2xl border border-destructive/30 bg-destructive/10 p-3.5 text-xs" data-testid="desk-error">
          <p className="font-black text-destructive">관찰 기록을 불러오지 못했습니다.</p>
          <p className="mt-1 text-muted-foreground">0건이나 정상으로 바꿔 보여주지 않습니다. 잠시 뒤 다시 확인해 주세요.</p>
        </div>
      ) : null}

      {desk ? (
        <div className="mt-4 space-y-3">
          {desk.stale ? (
            <p role="status" className="rounded-2xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs font-bold text-amber-800 dark:text-amber-300">
              기록 갱신이 오래됐습니다(마지막 갱신 {formatTime(desk.generatedAt)}). 아래 숫자는 그 시점 기준입니다.
            </p>
          ) : null}

          <div className="rounded-2xl border border-card-border bg-background p-3.5">
            <p className="text-sm font-black">
              모두 {desk.totals.observed}건 기록 · 정산 대기 {desk.totals.pending}건 · 정산 완료 {desk.totals.settled}건
            </p>
            {markets.length > 0 ? (
              <p className="mt-1 text-xs text-muted-foreground">
                {markets.map((row) => `${marketLabel(row.market)} ${row.observed}건`).join(' · ')}
              </p>
            ) : null}
            <p className="mt-1 text-[11px] text-muted-foreground">마지막 점검 {formatTime(desk.generatedAt)}</p>
            <button
              type="button"
              onClick={() => setOpen((value) => !value)}
              aria-expanded={open}
              data-testid="desk-toggle"
              className="mt-2 min-h-9 rounded-xl border border-card-border px-3 text-xs font-black focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            >
              {open ? '간단히 보기' : `자세히 보기 (전략 ${desk.pools.length}개 · 점검 ${lanes.length}개)`}
            </button>
          </div>

          {open ? (
        <div className="space-y-5">
          <div>
            <h3 className="text-sm font-black">1. 어떤 전략이 통과했나</h3>
            <p className="mt-1 text-[11px] text-muted-foreground">
              비용을 뺀 결과가 {desk.admission.minimumSampleSize ?? 30}건 이상 쌓여서 플러스면 알림 후보가 됩니다. 최근 결과가 마이너스면 다시 보류됩니다.
            </p>
            {desk.pools.length === 0 ? (
              <p className="mt-2 rounded-2xl border border-card-border bg-background p-3 text-xs text-muted-foreground">
                아직 기록된 전략이 없습니다. 다음 점검에서 신호가 잡히면 여기에 쌓입니다.
              </p>
            ) : (
              <div className="mt-2.5 grid gap-2.5">
                {desk.pools.map((pool) => <PoolCard key={pool.identityKey} pool={pool} recentWindow={desk.admission.recentWindow ?? 10} />)}
              </div>
            )}
          </div>

          <div>
            <h3 className="text-sm font-black">2. 마지막 점검에서 무슨 일이 있었나</h3>
            {lanes.length === 0 ? (
              <p className="mt-2 text-xs text-muted-foreground">마지막 점검 기록이 없습니다.</p>
            ) : (
              <ul className="mt-2.5 grid gap-2">{lanes.map((lane) => <LaneRow key={lane.laneId ?? JSON.stringify(lane)} lane={lane} />)}</ul>
            )}
          </div>

          <div className="rounded-2xl border border-card-border bg-background p-3.5 text-xs">
            <div className="flex items-center gap-1.5">
              <ShieldCheck className="h-4 w-4 text-primary" aria-hidden="true" />
              <h3 className="font-black">3. 수익 계산에 쓴 비용표</h3>
            </div>
            {desk.costTable.approved ? (
              <p className="mt-1.5 text-muted-foreground">
                승인된 비용표를 쓰고 있습니다. 승인일 {formatTime(desk.costTable.approvedAt)} · 승인자 {desk.costTable.approvedBy ?? '기록 없음'} · 지문 {desk.costTable.sha256Short ?? '확인 못 함'}
              </p>
            ) : (
              <p className="mt-1.5 text-amber-700 dark:text-amber-300">
                승인된 비용표를 확인하지 못해 수익 계산을 하지 않았습니다. 승인 전에는 수익 숫자를 만들지 않습니다.
              </p>
            )}
          </div>

        </div>
          ) : null}

          <p className="rounded-2xl bg-muted/50 p-3 text-[11px] leading-5 text-muted-foreground" data-testid="desk-disclaimer">
            {desk.disclaimer} 이 화면의 숫자는 지금까지의 모의 기록일 뿐 앞으로의 결과를 약속하지 않습니다.
          </p>
        </div>
      ) : null}
    </section>
  );
}
