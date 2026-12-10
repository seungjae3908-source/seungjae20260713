/**
 * 다중 차트 레이아웃 상태(순수 함수).
 *
 * 왜: ROUND 92 지시의 1순위 기능인 "차트 멀티 레이아웃(2분할·4분할)"을 위해
 * 레이아웃 선택·패널 구성·저장/복원 규칙을 UI 와 분리해 단위 테스트로 고정한다.
 *
 * 원칙:
 *   - 모바일(좁은 폭)에서는 1분할만 허용한다(작은 화면에 4분할은 사용 불가).
 *   - 패널 종목은 중복 저장하지 않는다(대소문자 무시). 최대 패널 수를 넘기면 무시한다.
 *   - 저장 형식이 깨져 있으면 조용히 기본값으로 돌아간다(예외를 UI 로 던지지 않는다).
 */

export type ChartLayoutId = 'single' | 'split-2' | 'grid-4';

export const CHART_LAYOUT_IDS: readonly ChartLayoutId[] = Object.freeze(['single', 'split-2', 'grid-4']);
export const CHART_LAYOUT_STORAGE_KEY = 'ai-chart-layout.v1';
export const CHART_LAYOUT_MAX_PANES = 4;

export const CHART_LAYOUT_LABELS: Record<ChartLayoutId, string> = Object.freeze({
  single: '1분할',
  'split-2': '2분할',
  'grid-4': '4분할',
});

export function normalizeChartLayout(value: unknown): ChartLayoutId {
  const text = String(value ?? '').trim().toLowerCase();
  return (CHART_LAYOUT_IDS as readonly string[]).includes(text) ? (text as ChartLayoutId) : 'single';
}

export function paneCountForLayout(layout: unknown): 1 | 2 | 4 {
  const id = normalizeChartLayout(layout);
  if (id === 'grid-4') return 4;
  if (id === 'split-2') return 2;
  return 1;
}

/** 좁은 화면에서는 분할 레이아웃을 제공하지 않는다(모바일 단일 차트 유지). */
export function isLayoutAvailableOnViewport(width: number): boolean {
  const w = Number.isFinite(width) ? Number(width) : 0;
  return w >= 768;
}

/** 요청한 레이아웃을 화면 폭에 맞게 강제 보정한다. */
export function resolveChartLayout(layout: unknown, width: number): ChartLayoutId {
  const requested = normalizeChartLayout(layout);
  if (!isLayoutAvailableOnViewport(width) && requested !== 'single') return 'single';
  return requested;
}

export function gridClassForLayout(layout: unknown): string {
  const id = normalizeChartLayout(layout);
  if (id === 'grid-4') return 'grid grid-cols-1 gap-3 md:grid-cols-2 md:grid-rows-2';
  if (id === 'split-2') return 'grid grid-cols-1 gap-3 md:grid-cols-2';
  return 'grid grid-cols-1 gap-3';
}

function normalizeTicker(value: unknown): string {
  return String(value ?? '').trim().toUpperCase().slice(0, 24);
}

/**
 * 패널 목록 정규화: 빈 값 제거 → 대소문자 무시 중복 제거 → 최대 개수 제한.
 * 입력 순서를 유지한다(첫 패널이 사용자가 고른 종목).
 */
export function normalizePaneTickers(tickers: unknown, maxPanes: number = CHART_LAYOUT_MAX_PANES): string[] {
  const limit = Math.max(0, Math.min(CHART_LAYOUT_MAX_PANES, Math.trunc(Number(maxPanes) || 0)));
  const list = Array.isArray(tickers) ? tickers : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list) {
    const ticker = normalizeTicker(raw);
    if (!ticker || seen.has(ticker)) continue;
    seen.add(ticker);
    out.push(ticker);
    if (out.length >= limit) break;
  }
  return out;
}

export type StoredChartLayout = {
  layout: ChartLayoutId;
  panes: string[];
};

export function parseStoredChartLayout(raw: string | null | undefined): StoredChartLayout {
  if (!raw) return { layout: 'single', panes: [] };
  try {
    const parsed = JSON.parse(String(raw)) as { layout?: unknown; panes?: unknown };
    return {
      layout: normalizeChartLayout(parsed?.layout),
      panes: normalizePaneTickers(parsed?.panes),
    };
  } catch {
    return { layout: 'single', panes: [] };
  }
}

export function serializeChartLayout(layout: unknown, panes: unknown): string {
  return JSON.stringify({
    layout: normalizeChartLayout(layout),
    panes: normalizePaneTickers(panes),
  });
}

/**
 * 현재 종목을 기준으로 패널 목록을 보정한다.
 * 분할 레이아웃으로 바꾸면 최소 패널 수만큼 "현재 종목"을 채워 즉시 쓸 수 있게 한다.
 */
export function panesForLayout(layout: unknown, panes: unknown, currentTicker: string): string[] {
  const count = paneCountForLayout(layout);
  const base = normalizePaneTickers(panes, count);
  const ticker = normalizeTicker(currentTicker);
  if (!ticker) return base;
  if (base.length === 0) base.push(ticker);
  return base;
}

/** 패널 추가. 최대 개수 초과/중복이면 그대로 돌려준다(조용한 실패). */
export function addPaneTicker(panes: unknown, ticker: unknown): string[] {
  const current = normalizePaneTickers(panes);
  const next = normalizeTicker(ticker);
  if (!next) return current;
  if (current.includes(next)) return current;
  if (current.length >= CHART_LAYOUT_MAX_PANES) return current;
  return [...current, next];
}

export function removePaneTicker(panes: unknown, ticker: unknown): string[] {
  const next = normalizeTicker(ticker);
  return normalizePaneTickers(panes).filter((item) => item !== next);
}

/** 가격 알림 생성 요청 본문(서버 계약: assetType/market/symbol/direction/targetPrice). */
export function buildPriceAlertPayload({
  assetType,
  market,
  symbol,
  targetPrice,
  currentPrice,
  repeatEnabled = false,
}: {
  assetType: string;
  market: string;
  symbol: string;
  targetPrice: number;
  currentPrice?: number | null;
  repeatEnabled?: boolean;
}): { ok: true; body: Record<string, unknown> } | { ok: false; reason: string } {
  const type = String(assetType ?? '').trim();
  if (!['stock', 'coin_spot', 'coin_futures'].includes(type)) return { ok: false, reason: 'INVALID_ASSET_TYPE' };
  const normalizedSymbol = String(symbol ?? '').trim().toUpperCase();
  if (!normalizedSymbol) return { ok: false, reason: 'SYMBOL_REQUIRED' };
  const price = Number(targetPrice);
  if (!Number.isFinite(price) || price <= 0) return { ok: false, reason: 'INVALID_TARGET_PRICE' };
  const current = Number(currentPrice);
  // 방향은 현재가 대비로 결정한다. 현재가를 모르면 알림 조건을 만들 수 없다(추측 금지).
  if (!Number.isFinite(current) || current <= 0) return { ok: false, reason: 'CURRENT_PRICE_REQUIRED' };
  return {
    ok: true,
    body: {
      assetType: type,
      market: String(market ?? '').trim().toUpperCase(),
      symbol: normalizedSymbol,
      direction: price >= current ? 'above' : 'below',
      targetPrice: price,
      repeatEnabled: repeatEnabled === true,
      appEnabled: true,
      pushEnabled: true,
    },
  };
}

/** 차트 시장 → 가격 알림 assetType 매핑(서버 계약 값만 사용). */
export function alertAssetTypeForMarket(market: unknown): 'stock' | 'coin_spot' | 'coin_futures' | null {
  const value = String(market ?? '').trim().toUpperCase();
  if (value === 'KR' || value === 'US') return 'stock';
  if (value === 'UPBIT') return 'coin_spot';
  if (value === 'BITGET') return 'coin_futures';
  return null;
}
