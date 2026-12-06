import { useState } from 'react';
import { AlertTriangle, CheckCircle2, Database, FlaskConical, Info, Lock, ShieldCheck } from 'lucide-react';
import { ResearchDetailDialog } from './research-detail-dialog';
import type { ResearchCenterOverview, ResearchMarketResult, ResearchMetricBlock } from '@/lib/research-center';

type Result = NonNullable<ResearchCenterOverview['researchMarkets']>['markets'][number];

const VERDICT_LABEL: Record<string, { label: string; className: string }> = {
  SHADOW_CANDIDATE_ISOLATED: { label: 'shadow 후보 · 격리', className: 'border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300' },
  RESEARCH_HOLD: { label: '연구 보류(기존 기준선 유지)', className: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300' },
  IMPROVED_NOT_PROMOTED: { label: '개선 확인 · 승격 없음', className: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300' },
  PROMOTED: { label: '승격됨', className: 'border-destructive/30 bg-destructive/10 text-destructive' },
};

const DATA_STATUS_LABEL: Record<string, { label: string; className: string }> = {
  OK: { label: 'SHA 일치', className: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300' },
  STALE: { label: 'STALE · 오래된 결과', className: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300' },
  MISSING: { label: 'MISSING', className: 'border-card-border bg-muted text-muted-foreground' },
  INVALID: { label: 'INVALID · 스키마 거부', className: 'border-destructive/30 bg-destructive/10 text-destructive' },
  WRONG_SHA: { label: 'WRONG_SHA · 무결성 불일치', className: 'border-destructive/30 bg-destructive/10 text-destructive' },
};

function statusStyle(verdict: string) {
  return VERDICT_LABEL[verdict] ?? { label: verdict || '미확인', className: 'border-card-border bg-background text-muted-foreground' };
}

function fmt(value: number | null | undefined, digits = 3) {
  return value == null || !Number.isFinite(value) ? '—' : value.toFixed(digits);
}

function pct(value: number | null | undefined, digits = 1) {
  return value == null || !Number.isFinite(value) ? '—' : `${(value * 100).toFixed(digits)}%`;
}

function MetricRow({ label, baseline, candidate, delta, improved }: {
  label: string;
  baseline: number | null;
  candidate: number | null;
  delta: number | null;
  improved: boolean | null;
}) {
  const tone = improved === true ? 'text-emerald-700 dark:text-emerald-300' : improved === false ? 'text-rose-700 dark:text-rose-300' : 'text-muted-foreground';
  return (
    <tr className="border-t border-card-border/60">
      <th scope="row" className="py-1.5 pr-2 text-left font-bold">{label}</th>
      <td className="py-1.5 pr-2 text-right tabular-nums">{fmt(baseline, label === 'Accuracy' || label === 'Macro F1' ? 4 : 3)}</td>
      <td className="py-1.5 pr-2 text-right tabular-nums">{fmt(candidate, label === 'Accuracy' || label === 'Macro F1' ? 4 : 3)}</td>
      <td className={`py-1.5 text-right font-black tabular-nums ${tone}`}>
        {delta == null ? '—' : `${delta > 0 ? '+' : ''}${delta.toFixed(4)}`}
        {improved === true ? ' 개선' : improved === false ? ' 악화' : ''}
      </td>
    </tr>
  );
}

function metricRowData(result: Result) {
  const baseline = (result.baseline ?? {}) as Partial<ResearchMetricBlock>;
  const candidate = (result.candidate ?? {}) as Partial<ResearchMetricBlock>;
  const comparison = result.comparison;
  return [
    { label: 'LogLoss', baseline: baseline.logLoss ?? null, candidate: candidate.logLoss ?? null, delta: comparison?.logLossDelta ?? null, improved: comparison?.logLossImproved ?? null },
    { label: 'ECE', baseline: baseline.ece ?? null, candidate: candidate.ece ?? null, delta: comparison?.eceDelta ?? null, improved: comparison?.eceImproved ?? null },
    { label: 'Accuracy', baseline: baseline.accuracy ?? null, candidate: candidate.accuracy ?? null, delta: comparison?.accuracyDelta ?? null, improved: comparison?.accuracyImproved ?? null },
    { label: 'Macro F1', baseline: baseline.macroF1 ?? null, candidate: candidate.macroF1 ?? null, delta: comparison?.macroF1Delta ?? null, improved: comparison?.macroF1Improved ?? null },
  ];
}

function MarketSummary({ result }: { result: Result }) {
  const style = statusStyle(result.verdict);
  const split = result.split;
  return (
    <div className="space-y-3" data-testid={`research-market-${result.id}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className={`rounded-full border px-2 py-0.5 text-[10px] font-black ${style.className}`}>{style.label}</span>
        <span className={`rounded-full border px-2 py-0.5 text-[10px] font-black ${(DATA_STATUS_LABEL[result.dataStatus] ?? DATA_STATUS_LABEL.INVALID).className}`}>{(DATA_STATUS_LABEL[result.dataStatus] ?? DATA_STATUS_LABEL.INVALID).label}</span>
        {result.freshness.status === 'STALE' ? <span className="text-[10px] font-bold text-amber-700 dark:text-amber-300">기준 {result.freshness.artifactAt?.slice(0, 10) ?? '—'} · {result.freshness.ageDays ?? '—'}일 경과</span> : null}
        {result.oosComplete === false ? <span className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[10px] font-bold text-amber-700 dark:text-amber-300">OOS 미완료</span> : null}
        <span className="rounded-full border border-card-border bg-background px-2 py-0.5 text-[10px] font-black text-muted-foreground">
          {result.timeframe} · {result.market}
        </span>
        <span className="rounded-full border border-card-border bg-background px-2 py-0.5 text-[10px] font-bold text-muted-foreground">
          활성 모델 {result.activeModel ? '예' : '아니오'}
        </span>
        {result.shadowCandidate ? (
          <span className="rounded-full border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 text-[10px] font-bold text-sky-700 dark:text-sky-300">후보 격리 · 실시간 검색기 미적용</span>
        ) : null}
      </div>

      {result.dataStatus === 'MISSING' || result.dataStatus === 'INVALID' || result.dataStatus === 'WRONG_SHA' ? (
        <div className="rounded-xl border border-card-border bg-background p-3 text-[11px]">
          <p className="font-black">{result.dataStatus === 'MISSING' ? '산출물 없음(MISSING)' : result.dataStatus === 'WRONG_SHA' ? 'SHA 무결성 불일치(WRONG_SHA)' : '스키마 검증 실패(INVALID)'}</p>
          <p className="mt-1 text-muted-foreground">값을 0이나 PASS로 대체하지 않습니다. 원본 경로·기대 SHA와 실제 SHA를 함께 확인하세요.</p>
          {result.integrity.expectedSha256 || result.integrity.actualSha256 ? (
            <p className="mt-1 break-all font-mono text-[10px] text-muted-foreground">기대 {result.integrity.expectedSha256?.slice(0, 16) ?? '—'} / 실제 {result.integrity.actualSha256?.slice(0, 16) ?? '—'}</p>
          ) : null}
        </div>
      ) : null}

      <dl className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
        <div className="rounded-xl border border-card-border bg-background p-2">
          <dt className="text-[10px] font-bold text-muted-foreground">모델</dt>
          <dd className="mt-0.5 break-all font-mono text-[11px] font-bold">{result.model.id ?? '기준선(모델 ID 미기록)'}</dd>
        </div>
        <div className="rounded-xl border border-card-border bg-background p-2">
          <dt className="text-[10px] font-bold text-muted-foreground">TRAIN / VAL / OOS</dt>
          <dd className="mt-0.5 tabular-nums font-bold">
            {split ? `${split.train ?? '—'} / ${split.validation ?? '—'} / ${split.oos ?? '—'}` : 'MISSING'}
          </dd>
        </div>
        <div className="rounded-xl border border-card-border bg-background p-2">
          <dt className="text-[10px] font-bold text-muted-foreground">비용 반영</dt>
          <dd className="mt-0.5 font-bold">
            {result.costs.included ? `반영 · 왕복 ${result.costs.roundTripBps ?? '—'}bps` : '미반영 / 자료 없음'}
          </dd>
        </div>
        <div className="rounded-xl border border-card-border bg-background p-2">
          <dt className="text-[10px] font-bold text-muted-foreground">누수 검사</dt>
          <dd className="mt-0.5 font-bold">{result.leakage.status ?? 'UNKNOWN'}</dd>
        </div>
      </dl>

      <div className="overflow-x-auto">
        <table className="w-full min-w-[380px] text-xs">
          <caption className="sr-only">{result.label} 기준선 대비 후보 지표</caption>
          <thead>
            <tr className="text-[10px] font-black uppercase tracking-wide text-muted-foreground">
              <th scope="col" className="pb-1 text-left">지표</th>
              <th scope="col" className="pb-1 text-right">기준선</th>
              <th scope="col" className="pb-1 text-right">후보</th>
              <th scope="col" className="pb-1 text-right">변화(후보−기준)</th>
            </tr>
          </thead>
          <tbody>
            {metricRowData(result).map((row) => <MetricRow key={row.label} {...row} />)}
          </tbody>
        </table>
      </div>

      {result.reasons.length ? (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-2 text-[11px] leading-relaxed">
          <p className="flex items-center gap-1 font-black"><AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />판정 사유</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-4">
            {result.reasons.map((reason) => <li key={reason}>{reason}</li>)}
          </ul>
        </div>
      ) : null}

      {result.nextStep ? <p className="text-[11px] font-bold text-muted-foreground">{result.nextStep}</p> : null}
      <p className="break-all font-mono text-[10px] text-muted-foreground">
        근거 {result.evidence.path ?? 'MISSING'} · sha256 {(result.evidence.sha256 ?? 'MISSING').slice(0, 16)}…
      </p>
    </div>
  );
}

export function ResearchMarketsPanel({ overview }: { overview: ResearchCenterOverview }) {
  const data = overview.researchMarkets;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  if (!data || !data.markets.length) {
    return (
      <section className="rounded-2xl border border-card-border bg-card p-3 text-xs" data-testid="research-markets-panel">
        <div className="flex items-center gap-2"><FlaskConical className="h-4 w-4 text-primary" aria-hidden="true" /><h2 className="text-sm font-black">시장별 연구 결과</h2></div>
        <p className="mt-2 text-muted-foreground">연구 산출물이 아직 연결되지 않았습니다(MISSING). 값을 0으로 표시하지 않습니다.</p>
      </section>
    );
  }
  const selected = data.markets.find((market) => market.id === selectedId) ?? data.markets[0];
  const experiments = data.experiments.filter((row) => !selected || row.target === selected.id).slice(0, 6);
  const fallbackExperiments = experiments.length ? experiments : data.experiments.slice(0, 6);
  return (
    <section className="rounded-2xl border border-card-border bg-card p-3 sm:p-4" data-testid="research-markets-panel">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="flex items-center gap-2"><FlaskConical className="h-4 w-4 text-primary" aria-hidden="true" /><h2 className="text-sm font-black">시장별 연구 결과</h2></div>
          <p className="mt-1 text-[11px] text-muted-foreground">국내주식 · 미국주식 · 업비트 현물 · 코인 선물을 시간봉별로 분리 조회합니다. 실패·보류 실험도 보존됩니다.</p>
        </div>
        <span className="rounded-full border border-card-border bg-background px-2 py-1 text-[10px] font-black text-muted-foreground">읽기 전용 · 자동 승격 없음</span>
      </div>

      <div className="mt-3 flex gap-1.5 overflow-x-auto pb-1" role="tablist" aria-label="시장 선택">
        {data.markets.map((market) => (
          <button
            key={market.id}
            type="button"
            role="tab"
            aria-selected={market.id === selected.id}
            onClick={() => setSelectedId(market.id)}
            className={`whitespace-nowrap rounded-xl border px-3 py-2 text-[11px] font-black ${market.id === selected.id ? 'border-primary bg-primary/10 text-primary' : 'border-card-border bg-background text-muted-foreground'}`}
          >
            {market.label}
            <span className="ml-1 font-bold">{market.verdict === 'SHADOW_CANDIDATE_ISOLATED' ? '·후보' : market.verdict === 'RESEARCH_HOLD' ? '·보류' : ''}</span>
          </button>
        ))}
      </div>

      <div className="mt-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-black">{selected.label} <span className="font-bold text-muted-foreground">· {selected.status}</span></h3>
          <button type="button" onClick={() => setDetailOpen(true)} className="rounded-lg border border-card-border bg-background px-2 py-1 text-[10px] font-black">상세 근거</button>
        </div>
        <div className="mt-2"><MarketSummary result={selected} /></div>
      </div>

      <div className="mt-4">
        <div className="flex items-center gap-2"><Database className="h-3.5 w-3.5 text-primary" aria-hidden="true" /><h3 className="text-xs font-black">실험 이력 <span className="font-bold text-muted-foreground">(최근 {fallbackExperiments.length} / 전체 {data.experimentCount ?? '—'} 사이클)</span></h3></div>
        <ul className="mt-2 space-y-1.5">
          {fallbackExperiments.map((row, index) => (
            <li key={`${row.experimentKey ?? row.ts ?? index}`} className="rounded-xl border border-card-border bg-background p-2 text-[11px]">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className={`rounded px-1.5 py-0.5 text-[9px] font-black ${row.state === 'ABORT' || row.state === 'FAIL' ? 'bg-rose-500/10 text-rose-700 dark:text-rose-300' : row.state === 'PASS' ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300' : 'bg-muted text-muted-foreground'}`}>{row.state ?? 'UNKNOWN'}</span>
                <span className="font-mono text-[10px] text-muted-foreground">{row.ts ? new Date(row.ts).toISOString().slice(0, 16).replace('T', ' ') : '시각 미기록'}</span>
                <span className="font-bold">{row.target ?? '시장 미기록'}</span>
              </div>
              <p className="mt-1 leading-snug">{row.hypothesis ?? '가설 미기록'}</p>
              {row.reasons.length ? <p className="mt-0.5 text-[10px] font-bold text-amber-700 dark:text-amber-300">사유: {row.reasons.join(', ')}</p> : null}
            </li>
          ))}
          {!fallbackExperiments.length ? <li className="text-[11px] text-muted-foreground">실험 이력이 아직 없습니다(MISSING).</li> : null}
        </ul>
      </div>

      <div className="mt-3 grid gap-2 text-[10px] text-muted-foreground sm:grid-cols-2">
        <p className="flex items-start gap-1"><ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />실행 권한 NONE · 주문 연결 없음 · 후보 자동 활성화 없음</p>
        <p className="flex items-start gap-1"><Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />중복 실험키 {data.duplicateExperimentKeys ?? '—'}건 · 누락 시장 {data.integrity.missingMarkets.length}개 · BTC Grid는 모델 OOS에 합산하지 않음</p>
        <p className="sm:col-span-2">{data.latestRule ?? '최신 결과 = max(verifiedAt, suiteEndTime, generatedAt), 7일 초과 시 STALE'} · {data.shaRule ?? 'SHA256 기준선 대조'}</p>
      </div>

      {detailOpen ? (
        <ResearchDetailDialog title={`${selected.label} 검증 근거`} onClose={() => setDetailOpen(false)}>
          <div className="space-y-3 text-xs">
            <div className="flex items-center gap-2"><Lock className="h-4 w-4 text-primary" aria-hidden="true" /><p className="font-black">이 후보는 활성 모델이 아니며 승격 버튼/자동 활성화가 없습니다.</p></div>
            <MarketSummary result={selected} />
            <div>
              <h3 className="text-xs font-black">검증 근거</h3>
              <ul className="mt-1 space-y-1">
                <li>모델 유형: {selected.model.type ?? 'MISSING'} / 학습됨: {selected.model.trained === true ? '예' : selected.model.trained === false ? '아니오' : 'MISSING'}</li>
                <li>데이터셋: {selected.datasets.length ? selected.datasets.join(', ') : 'MISSING'}</li>
                <li>OOS 표본: {selected.split?.oos ?? selected.baseline?.samples ?? 'MISSING'}</li>
                <li>비용: {selected.costs.included ? `왕복 ${selected.costs.roundTripBps}bps · 평균 EV ${selected.costs.meanEvBps ?? '—'}bps · 거래 ${selected.costs.trades ?? '—'}건` : '비용 미반영 또는 자료 없음'}</li>
                <li>누수 검사: {selected.leakage.status ?? 'UNKNOWN'} {Object.entries(selected.leakage.checks).map(([key, value]) => `${key}=${value}`).join(' · ')}</li>
                <li>데이터 출처: {selected.provenance ?? 'UNKNOWN'} (실측 연구 산출물)</li>
                <li>원본 파일: <span className="break-all font-mono">{selected.evidence.path ?? 'MISSING'}</span></li>
                <li>SHA256: <span className="break-all font-mono">{selected.evidence.sha256 ?? 'MISSING'}</span></li>
              </ul>
            </div>
            {selected.trading ? (
              <div>
                <h3 className="text-xs font-black">거래 게이트</h3>
                <p className="mt-1">판정: {selected.trading.verdict ?? 'UNKNOWN'} {selected.trading.failReasons.length ? `· 사유: ${selected.trading.failReasons.join(', ')}` : ''}</p>
              </div>
            ) : null}
            <div className="flex items-start gap-1.5 rounded-xl border border-card-border bg-background p-2 text-[11px]">
              <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
              <p>시장별 결과는 서로 다른 시간봉·표본을 합산하지 않습니다. 표본 수가 다른 결과는 단순 비교하지 않습니다.</p>
            </div>
          </div>
        </ResearchDetailDialog>
      ) : null}
    </section>
  );
}
