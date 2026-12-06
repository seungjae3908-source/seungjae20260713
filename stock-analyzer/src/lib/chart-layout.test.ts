import test from 'node:test';
import assert from 'node:assert/strict';

import {
  addPaneTicker,
  alertAssetTypeForMarket,
  buildPriceAlertPayload,
  CHART_LAYOUT_MAX_PANES,
  gridClassForLayout,
  isLayoutAvailableOnViewport,
  normalizeChartLayout,
  normalizePaneTickers,
  paneCountForLayout,
  panesForLayout,
  parseStoredChartLayout,
  removePaneTicker,
  resolveChartLayout,
  serializeChartLayout,
} from './chart-layout.ts';

test('레이아웃 정규화: 알 수 없는 값은 single 로 fail-safe', () => {
  assert.equal(normalizeChartLayout('split-2'), 'split-2');
  assert.equal(normalizeChartLayout('GRID-4'), 'grid-4');
  assert.equal(normalizeChartLayout('nope'), 'single');
  assert.equal(normalizeChartLayout(null), 'single');
  assert.equal(paneCountForLayout('grid-4'), 4);
  assert.equal(paneCountForLayout('split-2'), 2);
  assert.equal(paneCountForLayout('single'), 1);
});

test('모바일 폭에서는 분할 레이아웃을 강제로 1분할로 보정한다', () => {
  assert.equal(isLayoutAvailableOnViewport(390), false);
  assert.equal(isLayoutAvailableOnViewport(1024), true);
  assert.equal(resolveChartLayout('grid-4', 390), 'single');
  assert.equal(resolveChartLayout('grid-4', 1440), 'grid-4');
  assert.equal(resolveChartLayout('split-2', 834), 'split-2');
});

test('그리드 클래스는 레이아웃별로 실제 분할 클래스를 준다', () => {
  assert.match(gridClassForLayout('split-2'), /md:grid-cols-2/);
  assert.match(gridClassForLayout('grid-4'), /md:grid-cols-2/);
  assert.match(gridClassForLayout('grid-4'), /md:grid-rows-2/);
  assert.doesNotMatch(gridClassForLayout('single'), /grid-cols-2/);
});

test('패널 목록: 빈 값/중복 제거, 순서 유지, 최대 개수 제한', () => {
  assert.deepEqual(normalizePaneTickers([' aapl ', 'AAPL', '', null, 'msft']), ['AAPL', 'MSFT']);
  assert.deepEqual(normalizePaneTickers(['A', 'B', 'C', 'D', 'E']), ['A', 'B', 'C', 'D']);
  assert.equal(normalizePaneTickers(['A', 'B', 'C', 'D', 'E']).length, CHART_LAYOUT_MAX_PANES);
  assert.deepEqual(normalizePaneTickers(['A', 'B'], 1), ['A']);
  assert.deepEqual(normalizePaneTickers('not-array'), []);
});

test('저장/복원: 깨진 JSON 은 기본값으로, 정상 값은 그대로', () => {
  assert.deepEqual(parseStoredChartLayout('{ broken'), { layout: 'single', panes: [] });
  assert.deepEqual(parseStoredChartLayout(null), { layout: 'single', panes: [] });
  const raw = serializeChartLayout('grid-4', ['aapl', 'AAPL', 'msft']);
  assert.deepEqual(parseStoredChartLayout(raw), { layout: 'grid-4', panes: ['AAPL', 'MSFT'] });
});

test('분할 레이아웃 선택 시 현재 종목이 첫 패널로 채워진다', () => {
  assert.deepEqual(panesForLayout('split-2', [], '005930'), ['005930']);
  assert.deepEqual(panesForLayout('split-2', ['000660'], '005930'), ['000660']);
  assert.deepEqual(panesForLayout('single', ['AAPL', 'MSFT'], 'AAPL'), ['AAPL']);
  assert.deepEqual(panesForLayout('grid-4', [], ''), []);
});

test('패널 추가/제거: 중복·상한 초과는 조용히 무시', () => {
  assert.deepEqual(addPaneTicker(['AAPL'], 'msft'), ['AAPL', 'MSFT']);
  assert.deepEqual(addPaneTicker(['AAPL'], 'aapl'), ['AAPL']);
  assert.deepEqual(addPaneTicker(['A', 'B', 'C', 'D'], 'E'), ['A', 'B', 'C', 'D']);
  assert.deepEqual(removePaneTicker(['A', 'B'], 'a'), ['B']);
  assert.deepEqual(removePaneTicker(['A'], 'Z'), ['A']);
});

test('가격 알림 본문: 방향은 현재가 대비, 현재가 없으면 생성 거부', () => {
  const above = buildPriceAlertPayload({ assetType: 'stock', market: 'KR', symbol: '005930', targetPrice: 80000, currentPrice: 75000 });
  assert.equal(above.ok, true);
  assert.equal(above.body.direction, 'above');
  assert.equal(above.body.symbol, '005930');

  const below = buildPriceAlertPayload({ assetType: 'coin_spot', market: 'UPBIT', symbol: 'btc', targetPrice: 100, currentPrice: 120 });
  assert.equal(below.ok, true);
  assert.equal(below.body.direction, 'below');
  assert.equal(below.body.symbol, 'BTC');

  assert.equal(buildPriceAlertPayload({ assetType: 'stock', market: 'KR', symbol: '005930', targetPrice: 80000, currentPrice: null }).ok, false);
  assert.equal(buildPriceAlertPayload({ assetType: 'stock', market: 'KR', symbol: '005930', targetPrice: 0, currentPrice: 1 }).ok, false);
  assert.equal(buildPriceAlertPayload({ assetType: 'bad', market: 'KR', symbol: 'X', targetPrice: 1, currentPrice: 1 }).ok, false);
  assert.equal(buildPriceAlertPayload({ assetType: 'stock', market: 'KR', symbol: '', targetPrice: 1, currentPrice: 1 }).ok, false);
});

test('시장 → assetType 매핑은 서버 계약 값만 돌려준다', () => {
  assert.equal(alertAssetTypeForMarket('KR'), 'stock');
  assert.equal(alertAssetTypeForMarket('us'), 'stock');
  assert.equal(alertAssetTypeForMarket('UPBIT'), 'coin_spot');
  assert.equal(alertAssetTypeForMarket('BITGET'), 'coin_futures');
  assert.equal(alertAssetTypeForMarket('NASDAQ'), null);
});
