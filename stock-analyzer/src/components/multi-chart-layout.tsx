import { useMemo, useState } from 'react';
import { LayoutGrid, Plus, Square, X } from 'lucide-react';

import { CanonicalMarketChart } from '@/components/canonical-market-chart';
import type { AnalysisAssetType, AnalysisMarket } from '@/lib/analysis-selection';
import {
  addPaneTicker,
  gridClassForLayout,
  isLayoutAvailableOnViewport,
  paneCountForLayout,
  resolveChartLayout,
  type ChartLayoutId,
  removePaneTicker,
} from '@/lib/chart-layout';
import { cn } from '@/lib/utils';

/**
 * 다중 차트 레이아웃(2분할·4분할).
 *
 * - 레이아웃/패널 구성은 상위(ai-chart)가 소유하고 localStorage 에 저장한다(새로고침 복원).
 * - 패널은 기존 표준 차트(CanonicalMarketChart)를 그대로 재사용한다(차트 로직 중복 구현 금지).
 * - 좁은 화면에서는 1분할만 허용하고, 그 사실을 UI 에 그대로 표시한다(숨기지 않는다).
 */
export function MultiChartLayout({
  layout,
  panes,
  market,
  assetType,
  timeframe,
  viewportWidth,
  onLayoutChange,
  onPanesChange,
  onOpenFull,
}: {
  layout: ChartLayoutId;
  panes: string[];
  market: AnalysisMarket;
  assetType: AnalysisAssetType;
  timeframe: string;
  viewportWidth: number;
  onLayoutChange: (next: ChartLayoutId) => void;
  onPanesChange: (next: string[]) => void;
  onOpenFull?: (ticker: string) => void;
}) {
  const resolved = resolveChartLayout(layout, viewportWidth);
  const available = isLayoutAvailableOnViewport(viewportWidth);
  const paneCount = paneCountForLayout(resolved);
  const visiblePanes = useMemo(() => panes.slice(0, paneCount), [panes, paneCount]);
  const [draft, setDraft] = useState('');
  void onLayoutChange;
  const [notice, setNotice] = useState<string | null>(null);

  function addPane() {
    const next = addPaneTicker(visiblePanes, draft);
    if (next.length === visiblePanes.length) {
      setNotice(draft.trim() ? '이미 있거나 패널이 가득 찼습니다.' : '종목 코드를 입력하세요.');
      return;
    }
    setNotice(null);
    onPanesChange(next);
    setDraft('');
  }

  return (
    <section data-testid="multi-chart-layout" data-layout={resolved} data-panes={visiblePanes.join(',')} className="min-w-0 space-y-3">
      {!available ? (
        <p data-testid="multi-chart-mobile-notice" className="rounded-xl border border-card-border bg-secondary px-3 py-2 text-[11px] font-bold text-muted-foreground">
          모바일에서는 1분할만 제공합니다. 태블릿·PC 에서 2분할/4분할을 사용할 수 있습니다.
        </p>
      ) : null}

      <div className={gridClassForLayout(resolved)}>
        {visiblePanes.map((ticker) => (
          <article key={ticker} data-testid={`multi-chart-pane-${ticker}`} className="min-w-0 rounded-2xl border border-card-border bg-card">
            <header className="flex items-center justify-between gap-2 px-3 py-2">
              <span className="truncate text-xs font-black">{ticker}</span>
              <div className="flex items-center gap-1">
                {onOpenFull ? (
                  <button type="button" onClick={() => onOpenFull(ticker)} className="rounded-lg border border-card-border px-2 py-1 text-[10px] font-extrabold text-muted-foreground">
                    전체 화면
                  </button>
                ) : null}
                {visiblePanes.length > 1 ? (
                  <button
                    type="button"
                    aria-label={`${ticker} 패널 닫기`}
                    data-testid={`multi-chart-remove-${ticker}`}
                    onClick={() => onPanesChange(removePaneTicker(visiblePanes, ticker))}
                    className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-card-border text-muted-foreground"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                ) : null}
              </div>
            </header>
            <div className="min-w-0 px-1 pb-2">
              <CanonicalMarketChart assetType={assetType} market={market} symbol={ticker} timeframe={timeframe} />
            </div>
          </article>
        ))}
      </div>

      {visiblePanes.length < paneCount ? (
        <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-dashed border-card-border bg-background px-3 py-2">
          <input
            type="text"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter') addPane(); }}
            placeholder={market === 'KR' ? '종목코드 (예: 005930)' : market === 'US' ? '티커 (예: AAPL)' : '심볼 (예: BTC)'}
            aria-label="패널에 추가할 종목"
            data-testid="multi-chart-add-input"
            className="min-h-9 w-40 rounded-lg border border-card-border bg-card px-2 text-xs font-bold"
          />
          <button
            type="button"
            onClick={addPane}
            data-testid="multi-chart-add-button"
            className="inline-flex min-h-9 items-center gap-1 rounded-lg bg-primary px-3 text-[11px] font-black text-primary-foreground"
          >
            <Plus className="h-3.5 w-3.5" /> 패널 추가
          </button>
          {notice ? <span role="status" data-testid="multi-chart-notice" className="text-[11px] font-bold text-muted-foreground">{notice}</span> : null}
        </div>
      ) : null}
    </section>
  );
}
