import './decision-quality-view.test.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { acceptAiChatSelectionReply, aiChatSelectionContext, aiChatSelectionKey } from './ai-chat-selection.ts';
import {
  normalizeAnalysisSelection,
  selectionFromSearch,
  selectionQuery,
} from './analysis-selection-core.ts';

test('analysis selection keeps the shared search-to-chart contract', () => {
  const selection = normalizeAnalysisSelection({
    assetType: 'stock',
    market: 'KR',
    ticker: '005930',
    displayName: '삼성전자',
    timeframe: '15m',
    searchRunId: 'scan:KR:15m:1',
    signalScore: 87,
    signalRank: 2,
    confidence: 78,
    riskLevel: 'LOW',
    action: 'BUY',
    pricePlan: {
      entryZone: { from: 65080, to: 65120 },
      invalidation: 64790,
      stopLoss: 64780,
      targets: [65650, 66100],
      riskReward: 1.8,
    },
    matchedSignals: ['거래량 증가'],
    reasons: ['거래량이 평균보다 증가'],
    selectedAt: '2026-08-03T00:00:00.000Z',
  });
  assert.ok(selection);
  assert.equal(selection.symbol, '005930');
  assert.equal(selection.signalScore, 87);
  assert.equal(selection.action, 'BUY');
  assert.deepEqual(selection.pricePlan?.entryZone, { from: 65080, to: 65120 });
  assert.equal(selection.pricePlan?.stopLoss, 64780);
  assert.deepEqual(selection.pricePlan?.targets, [65650, 66100]);
  assert.equal(selection.pricePlan?.riskReward, 1.8);
  assert.deepEqual(selection.matchedSignals, ['거래량 증가']);
});

test('analysis selection preserves missing plan values without inventing zero', () => {
  const selection = normalizeAnalysisSelection({
    assetType: 'coin_futures',
    market: 'BITGET',
    ticker: 'BTCUSDT',
    displayName: 'BTCUSDT',
    timeframe: '5m',
    action: 'SHORT',
    pricePlan: { entryZone: null, invalidation: null, stopLoss: null, targets: [], riskReward: null },
    selectedAt: '2026-08-10T00:00:00.000Z',
  });
  assert.ok(selection);
  assert.equal(selection.action, 'SHORT');
  assert.equal(selection.pricePlan?.entryZone, null);
  assert.equal(selection.pricePlan?.stopLoss, null);
  assert.deepEqual(selection.pricePlan?.targets, []);
  assert.equal(selection.pricePlan?.riskReward, null);
});

test('analysis selection URL contains identity fields but not plan or free-form reasons', () => {
  const selection = normalizeAnalysisSelection({
    market: 'US', ticker: 'nvda', displayName: 'NVIDIA', timeframe: '1D',
    searchRunId: 'scan:US:1D:1', action: 'BUY',
    pricePlan: { entryZone: { from: 120, to: 121 }, stopLoss: 115, targets: [130], riskReward: 1.8 },
    reasons: ['private-free-form'],
    selectedAt: '2026-08-20T00:00:00.000Z',
  });
  assert.ok(selection);
  const query = selectionQuery(selection);
  assert.match(query, /ticker=NVDA/);
  assert.doesNotMatch(query, /private-free-form/);
  assert.doesNotMatch(query, /stopLoss|targets|riskReward/);
  const restored = selectionFromSearch(query);
  assert.equal(restored?.ticker, 'NVDA');
  assert.equal(restored?.searchRunId, 'scan:US:1D:1');
  assert.equal(restored?.action, 'BUY');
  assert.ok(restored?.selectedAt);
});

test('analysis selection rejects missing or invalid selectedAt instead of fabricating now', () => {
  const base = {
    assetType: 'stock',
    market: 'KR',
    ticker: '005930',
    displayName: '삼성전자',
    timeframe: '15m',
  };

  assert.equal(normalizeAnalysisSelection(base), null);
  assert.equal(normalizeAnalysisSelection({ ...base, selectedAt: '' }), null);
  assert.equal(normalizeAnalysisSelection({ ...base, selectedAt: 'not-a-time' }), null);
});

test('analysis selection rejects future freshness timestamps', () => {
  const future = new Date(Date.now() + 60_000).toISOString();
  const selection = normalizeAnalysisSelection({
    assetType: 'stock',
    market: 'US',
    ticker: 'NVDA',
    displayName: 'NVIDIA',
    timeframe: '1D',
    selectedAt: future,
  });

  assert.equal(selection, null);
});

test('AI Chat serializes shared selection identity and partitions every selection scope', () => {
  const selected = normalizeAnalysisSelection({ market: 'BITGET', ticker: 'BTCUSDT', timeframe: '15m', action: 'SHORT', selectedAt: '2026-09-01T00:00:00.000Z' });
  assert.ok(selected);
  const context = aiChatSelectionContext(selected)!;
  assert.equal(context.timeframe, '15m'); assert.equal(context.action, 'SHORT');
  for (const [field, value] of [['market', 'KR'], ['symbol', 'ETHUSDT'], ['ticker', 'ETHUSDT'], ['timeframe', '4H'], ['action', 'LONG'], ['selectedAt', '2026-09-02T00:00:00.000Z']] as const) {
    const changed = { ...selected, [field]: value };
    assert.notEqual(aiChatSelectionKey(changed), aiChatSelectionKey(selected), field);
    assert.equal(acceptAiChatSelectionReply({ ...context, [field]: value }, context, new AbortController().signal), false, field);
  }
  assert.equal(acceptAiChatSelectionReply(context, context, new AbortController().signal), true);
  assert.equal(acceptAiChatSelectionReply(undefined, context, new AbortController().signal), false);
});

test('AI Chat refuses late cancelled responses even with matching selection echo', () => {
  const selected = normalizeAnalysisSelection({ market: 'US', ticker: 'AAPL', timeframe: '1D', selectedAt: '2026-09-01T00:00:00.000Z' });
  assert.ok(selected);
  const context = aiChatSelectionContext(selected);
  assert.equal(context?.action, null);
  const controller = new AbortController(); controller.abort();
  assert.equal(acceptAiChatSelectionReply(context, context, controller.signal), false);
  assert.equal(aiChatSelectionContext(null), undefined);
  assert.equal(acceptAiChatSelectionReply({}, undefined, new AbortController().signal), true);
  assert.equal(acceptAiChatSelectionReply(context, undefined, new AbortController().signal), false);
});
