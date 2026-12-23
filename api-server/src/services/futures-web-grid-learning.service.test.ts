import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  deriveWebGridAiClosePolicy,
  deriveWebGridEntryPolicy,
  readWebGridLearningRecords,
  recordWebGridLearningEntry,
  recordWebGridLearningExit,
  summarizeWebGridLearning,
  type WebGridLearningRecord,
} from './futures-web-grid-learning.service';

const position = {
  id: 'live-SOLUSDT-1', mode: 'live' as const, symbol: 'SOLUSDT', side: 'long' as const, gridType: 'up' as const,
  leverage: 5, averageEntryPrice: 58.794, quantity: 6.3, marginUsdt: 150, entries: [{ slot: 1, at: '2026-12-19T00:32:54.947Z', price: 58.794, marginUsdt: 150, quantity: 6.3 }],
  openedAt: '2026-12-19T00:32:54.947Z', lastEntryAt: '2026-12-19T00:32:54.947Z', timeStopAt: '2026-12-20T00:32:54.947Z',
  signalId: 'pipeline-SOLUSDT-1', signalAt: '2026-12-19T00:32:00.000Z', status: 'open' as const,
};

test('학습 레코드: 진입 스냅샷 저장 후 청산 결과로 갱신된다', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'grid-learning-'));
  try {
    recordWebGridLearningEntry({
      position, signal: { signalId: 'pipeline-SOLUSDT-1', source: 'pipeline:ai13', decision: 'BUY', confidence: 85, gridType: 'up', side: 'long' },
      pipelineRun: {
        id: 'pipeline-SOLUSDT-1', symbol: 'SOLUSDT', created_at: '2026-12-19T00:32:00.000Z',
        taro_json: { bias: 'bullish' }, diana_json: null, nova_json: null, vibe_json: null, bull_json: null, bear_json: null,
        ace_json: { decision: 'BUY' }, risky_json: null, safe_json: null, neutral_json: null, pm_json: null,
        final_decision: 'BUY', confidence: 85, entry_price: 58.79, stop_loss: 57.8, take_profit: 61.1,
        rationale: '상승 추세', status: 'signal', completed_at: '2026-12-19T00:32:01.000Z',
        expires_at: '2026-12-19T00:37:01.000Z', source: 'ai_pipeline', grid_type: 'up',
        market_context: { price: 58.794, atrPct: 0.25, change24hPct: 5.4, indicators: { ema20: 57.8, ema60: 57.6, rsi14: 78.5, macdHistogram: 0.1, atrPct: 0.25, trend: 'up', high52w: 58.5, low52w: 54.6 }, sentiment: { fearGreedIndex: 30, label: 'fear' }, newsCount: 3 },
      },
      btcChange24hPct: 1.2, dir, nowMs: Date.parse('2026-12-19T00:32:55.000Z'),
    });
    let rows = readWebGridLearningRecords(dir);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.status, 'open');
    assert.equal(rows[0]!.signal?.confidence, 85);
    assert.equal(rows[0]!.signal?.agentBiases?.taro, 'bullish');
    assert.equal(rows[0]!.market?.rsi14, 78.5);
    assert.equal(rows[0]!.market?.btcChange24hPct, 1.2);

    recordWebGridLearningExit({
      position: { ...position, status: 'closed' }, exitPrice: 58.818, exitReason: 'ai_close', pnlUsdt: -0.44,
      exitAi: { action: 'CLOSE', side: 'long', confidence: 85, source: 'gemini', reason: '추세 훼손' },
      dir, nowMs: Date.parse('2026-12-19T01:08:14.854Z'),
    });
    rows = readWebGridLearningRecords(dir);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.status, 'closed');
    assert.equal(rows[0]!.exitReason, 'ai_close');
    assert.equal(rows[0]!.pnlUsdt, -0.44);
    assert.equal(rows[0]!.pnlPctMargin, -0.3);
    assert.equal(rows[0]!.holdMinutes, 35);
    assert.equal(rows[0]!.exitAi?.action, 'CLOSE');
    assert.equal(rows[0]!.signal?.confidence, 85);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('학습 요약: 확신도 구간별 승률·손익 집계', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'grid-learning-'));
  try {
    for (const [i, pnl, conf] of [[1, 30, 85], [2, -10, 72], [3, 12, 80]] as const) {
      const pos = { ...position, id: `live-${i}`, openedAt: '2026-12-19T00:00:00.000Z' };
      recordWebGridLearningEntry({ position: pos, signal: { signalId: `s-${i}`, source: 'pipeline:ai13', decision: 'BUY', confidence: conf, gridType: 'up', side: 'long' }, dir });
      recordWebGridLearningExit({ position: pos, exitPrice: 60, exitReason: 'take_profit', pnlUsdt: pnl, dir, nowMs: Date.parse('2026-12-19T01:00:00.000Z') });
    }
    const summary = summarizeWebGridLearning(readWebGridLearningRecords(dir));
    assert.equal(summary.closed, 3);
    assert.equal(summary.wins, 2);
    assert.equal(summary.totalPnlUsdt, 32);
    assert.equal(summary.byConfidence.find((row) => row.bucket === '85-100')?.count, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('학습 레코드: 피처·MFE/MAE·비용·에이전트 적중 통계가 채워진다', async () => {
  const { trackWebGridPositionExtreme } = await import('./futures-web-grid-learning.service');
  const dir = mkdtempSync(path.join(tmpdir(), 'grid-learning-'));
  try {
    const pos = { ...position, id: 'live-ETHUSDT-9', symbol: 'ETHUSDT', averageEntryPrice: 100, quantity: 1, marginUsdt: 20, leverage: 5 };
    recordWebGridLearningEntry({
      position: pos,
      signal: { signalId: 's-9', source: 'pipeline:ai13', decision: 'BUY', confidence: 82, gridType: 'up', side: 'long' },
      pipelineRun: {
        id: 's-9', symbol: 'ETHUSDT', created_at: '2026-12-19T00:32:00.000Z', expires_at: '2026-12-20T00:32:00.000Z',
        taro_json: { bias: 'bullish' }, diana_json: null, nova_json: null, vibe_json: null, bull_json: null, bear_json: null,
        ace_json: { decision: 'BUY' }, risky_json: null, safe_json: null, neutral_json: null, pm_json: null,
        final_decision: 'BUY', confidence: 82, entry_price: 100, stop_loss: 96, take_profit: 110,
        rationale: '상승 추세', status: 'signal', completed_at: '2026-12-19T00:32:01.000Z', source: 'ai_pipeline', grid_type: 'up',
        market_context: { price: 100, atrPct: 1.2, change24hPct: 3.5, indicators: { ema20: 98, ema60: 95, rsi14: 62, macdHistogram: 0.4, atrPct: 1.2, trend: 'up', high52w: 110, low52w: 80 }, sentiment: { fearGreedIndex: 55, label: 'neutral' }, newsCount: 2 },
      },
      btcChange24hPct: 1.1, dir, nowMs: Date.parse('2026-12-19T01:00:00.000Z'),
    });
    trackWebGridPositionExtreme({ id: pos.id, price: 104, dir });
    trackWebGridPositionExtreme({ id: pos.id, price: 98, dir });
    trackWebGridPositionExtreme({ id: pos.id, price: 101, dir }); // 범위 안 — 기록 유지
    recordWebGridLearningExit({
      position: { ...pos, status: 'closed' }, exitPrice: 102, exitReason: 'take_profit', pnlUsdt: 0.5,
      config: { feeRatePct: 0.06, slippagePct: 0.02 }, dir, nowMs: Date.parse('2026-12-19T02:00:00.000Z'),
    });
    const row = readWebGridLearningRecords(dir)[0]!;
    assert.equal(row.features?.ema20DistPct, 2);
    assert.equal(row.features?.ema60DistPct, 5);
    assert.equal(row.features?.rsiZone, 'neutral');
    assert.equal(row.features?.lane, 'crypto_futures');
    // long: 최고 104(+4%), 최저 98(-2%), 레버리지 5배 → MFE +20%, MAE -10%
    assert.equal(row.excursions?.maxPrice, 104);
    assert.equal(row.excursions?.minPrice, 98);
    assert.equal(row.excursions?.mfePctMargin, 20);
    assert.equal(row.excursions?.maePctMargin, -10);
    assert.equal(row.costs?.feeRatePct, 0.06);
    assert.equal(row.costs?.slippagePct, 0.02);
    assert.equal(row.costs?.totalCostUsdt, 0.16); // 100 * (0.08/100) * 2
    assert.equal(row.costs?.fundingUsdt, null);
    assert.equal(row.costs?.netPnlUsdt, 0.5);
    const summary = summarizeWebGridLearning(readWebGridLearningRecords(dir));
    assert.equal(summary.avgMfePctMargin, 20);
    assert.equal(summary.byAgent.find((r) => r.agent === 'taro' && r.bias === 'bullish')?.count, 1);
    assert.equal(summary.byExitReason[0]?.reason, 'take_profit');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('학습 기반 AI 청산 기준: 손실 AI 청산이 쌓이면 확신도·최소보유를 올리고, 성과가 좋으면 완화한다', () => {
  const mk = (i: number, pnl: number, exitReason: string): WebGridLearningRecord => ({
    id: `r-${i}`, mode: 'paper', symbol: 'BTCUSDT', side: 'long', gridType: 'up', status: 'closed',
    openedAt: '2026-12-19T00:00:00.000Z', closedAt: '2026-12-19T00:10:00.000Z', holdMinutes: 3,
    leverage: 5, slotCount: 1, marginUsdt: 100, averageEntryPrice: 100, exitPrice: 99,
    exitReason, pnlUsdt: pnl, pnlPctMargin: pnl, signal: null, market: null, exitAi: null,
    updatedAt: '2026-12-19T00:10:00.000Z',
  });
  // 표본 4건: 아직 기본값 유지
  const small = Array.from({ length: 4 }, (_, i) => mk(i, -1, 'ai_close'));
  const basePolicy = deriveWebGridAiClosePolicy(small);
  assert.equal(basePolicy.minCloseConfidence, 75);
  assert.equal(basePolicy.minHoldMinutes, 5);

  // 5건 모두 손실 → 상향(80+, 10분+)
  const bad = Array.from({ length: 5 }, (_, i) => mk(i, -1, 'ai_close'));
  const badPolicy = deriveWebGridAiClosePolicy(bad);
  assert.equal(badPolicy.minCloseConfidence, 80);
  assert.equal(badPolicy.minHoldMinutes, 30);
  assert.equal(badPolicy.samples, 5);

  // 10건 중 6건 익절 → 완화(70+, 5분+)
  const good = [
    ...Array.from({ length: 6 }, (_, i) => mk(i, 2, 'ai_close')),
    ...Array.from({ length: 4 }, (_, i) => mk(10 + i, -0.5, 'ai_reversal')),
  ];
  const goodPolicy = deriveWebGridAiClosePolicy(good);
  assert.equal(goodPolicy.samples, 10);
  assert.equal(goodPolicy.minCloseConfidence, 70);
  assert.equal(goodPolicy.minHoldMinutes, 5);
  // 조기청산이 아닌 기록(익절/손절 하드 청산)은 정책 표본에 넣지 않는다
  const ignored = deriveWebGridAiClosePolicy([...bad, ...Array.from({ length: 20 }, (_, i) => mk(30 + i, 5, 'take_profit'))]);
  assert.equal(ignored.samples, 5);

  // 10건 중 2건만 익절(승률 20%) — 평균이 플러스여도 기준을 강하게 올린다(85+, 15분+)
  const outlierWin = deriveWebGridAiClosePolicy([
    ...Array.from({ length: 2 }, (_, i) => mk(i, 50, 'ai_close')),
    ...Array.from({ length: 8 }, (_, i) => mk(i + 2, -1, 'ai_close')),
  ]);
  assert.equal(outlierWin.samples, 10);
  assert.equal(outlierWin.minCloseConfidence, 85);
  assert.equal(outlierWin.minHoldMinutes, 60);
});

test('학습 기반 진입 기준: 저확신(70~79) AI 신호가 부진하면 최소 확신도를 80으로 올린다', () => {
  const mk = (i: number, pnl: number, confidence: number): WebGridLearningRecord => ({
    id: `e-${i}`, mode: 'live', symbol: 'BTCUSDT', side: 'long', gridType: 'up', status: 'closed',
    openedAt: '2026-12-19T00:00:00.000Z', closedAt: '2026-12-19T01:00:00.000Z', holdMinutes: 60,
    leverage: 5, slotCount: 1, marginUsdt: 100, averageEntryPrice: 100, exitPrice: 99,
    exitReason: 'ai_close', pnlUsdt: pnl, pnlPctMargin: pnl,
    signal: {
      id: `s-${i}`, source: 'pipeline:ai13', decision: 'BUY', confidence, gridType: 'up',
      side: 'long', rationale: null, entryPrice: null, stopLoss: null, takeProfit: null,
    },
    market: null, exitAi: null, updatedAt: '2026-12-19T01:00:00.000Z',
  });
  // 표본 부족(4건) → 기본 70 유지
  assert.equal(deriveWebGridEntryPolicy(Array.from({ length: 4 }, (_, i) => mk(i, -1, 75))).minEntryConfidence, 70);
  // 저확신 10건 모두 손실 → 80+
  const lowLoss = deriveWebGridEntryPolicy(Array.from({ length: 10 }, (_, i) => mk(i, -1, 75)));
  assert.equal(lowLoss.minEntryConfidence, 80);
  assert.equal(lowLoss.lowBucketPnlUsdt, -10);
  // 저확신 부진 + 중확신(80~84)도 부진 → 85+
  const allBad = deriveWebGridEntryPolicy([
    ...Array.from({ length: 8 }, (_, i) => mk(i, -1, 75)),
    ...Array.from({ length: 8 }, (_, i) => mk(10 + i, -1, 82)),
  ]);
  assert.equal(allBad.minEntryConfidence, 85);
  // 저확신은 부진하지만 중확신이 우수 → 80 유지
  const mixed = deriveWebGridEntryPolicy([
    ...Array.from({ length: 8 }, (_, i) => mk(i, -1, 75)),
    ...Array.from({ length: 8 }, (_, i) => mk(10 + i, 2, 82)),
  ]);
  assert.equal(mixed.minEntryConfidence, 80);
});

test('deriveWebGridEntryPolicy: paper 70~79 표본은 live 기준과 분리해 목표(20건) 도달을 추적한다', () => {
  const mk = (i: number, mode: 'paper' | 'live', pnl: number, confidence: number): WebGridLearningRecord => ({
    id: `${mode}-${i}`, mode, symbol: 'BTCUSDT', side: 'long', gridType: 'up', status: 'closed',
    openedAt: '2026-12-19T00:00:00.000Z', closedAt: '2026-12-19T01:00:00.000Z', holdMinutes: 60,
    leverage: 5, slotCount: 1, marginUsdt: 100, averageEntryPrice: 100, exitPrice: 99,
    exitReason: 'ai_close', pnlUsdt: pnl, pnlPctMargin: pnl,
    signal: {
      id: `s-${i}`, source: 'pipeline:ai13', decision: 'BUY', confidence, gridType: 'up',
      side: 'long', rationale: null, entryPrice: null, stopLoss: null, takeProfit: null,
    },
    market: null, exitAi: null, updatedAt: '2026-12-19T01:00:00.000Z',
  });
  // paper 저확신 12건 손실만 있으면 live 기준은 기본 70 유지, paper 표본만 12/20 누적
  const paperOnly = Array.from({ length: 12 }, (_, i) => mk(i, 'paper', -1, 70));
  const policy = deriveWebGridEntryPolicy(paperOnly);
  assert.equal(policy.minEntryConfidence, 70);
  assert.equal(policy.paperLowBucketSamples, 12);
  assert.equal(policy.paperLowBucketTarget, 20);
  assert.equal(policy.paperLowBucketWinRatePct, 0);
  assert.equal(policy.paperLowBucketPnlUsdt, -12);
  assert.equal(policy.paperLowBucketReady, false);
  assert.ok(policy.note.includes('paper 70~79 표본 12/20'));
  // live 저확신 부진 8건 + paper 12건 → live 기준은 80, paper 표본은 12건 그대로(혼합 없음)
  const mixedModes = [...Array.from({ length: 8 }, (_, i) => mk(i, 'live', -1, 75)), ...paperOnly];
  const mixedPolicy = deriveWebGridEntryPolicy(mixedModes);
  assert.equal(mixedPolicy.minEntryConfidence, 80);
  assert.equal(mixedPolicy.paperLowBucketSamples, 12);
  // paper 저확신 20건 도달 → 재조정 검토 플래그
  const reached = deriveWebGridEntryPolicy([
    ...Array.from({ length: 18 }, (_, i) => mk(i, 'paper', -1, 70)),
    ...Array.from({ length: 2 }, (_, i) => mk(20 + i, 'paper', 2, 75)),
  ]);
  assert.equal(reached.paperLowBucketSamples, 20);
  assert.equal(reached.paperLowBucketReady, true);
  // 20건 중 2승(10%)·합계 -16 → 완화 근거 없음: 현 기준 유지 권고
  assert.equal(reached.paperLowBucketVerdict, 'PAPER_DOES_NOT_SUPPORT_LOWER_LIVE');
  assert.equal(reached.paperRecommendedLiveConfidence, reached.minEntryConfidence);
  assert.ok(reached.note.includes('완화 근거 부족'));
  // 표본 20건, 승률 50%·합계 플러스 → 완화 근거 충족(live 75 권고, 자동 적용 아님)
  const strongPaper = deriveWebGridEntryPolicy(Array.from({ length: 20 }, (_, i) => mk(i, 'paper', i < 10 ? 1 : -0.2, 72)));
  assert.equal(strongPaper.paperLowBucketVerdict, 'PAPER_SUPPORTS_LOWER_LIVE');
  assert.equal(strongPaper.paperRecommendedLiveConfidence, 75);
  assert.ok(strongPaper.note.includes('완화 근거 충족'));
});

test('학습 레코드: 진입 시점 시장 레짐을 features 에 남긴다', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'grid-learning-'));
  try {
    recordWebGridLearningEntry({
      position, signal: { signalId: 's-regime', source: 'pipeline:ai13', decision: 'BUY', confidence: 70, gridType: 'up', side: 'long' },
      dir, marketRegime: 'risk_off', nowMs: Date.parse('2026-12-19T00:32:55.000Z'),
    });
    const row = readWebGridLearningRecords(dir)[0]!;
    assert.equal(row.features?.marketRegime, 'risk_off');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('정책 변경 이력: 기준이 바뀔 때만 append 하고 유지되면 기록하지 않는다', async () => {
  const { readWebGridPolicyChanges, syncWebGridPolicyLedger } = await import('./futures-web-grid-learning.service');
  const dir = mkdtempSync(path.join(tmpdir(), 'grid-learning-'));
  try {
    // live 확신도 정책은 live 표본만으로 산정하므로 정책 이력 테스트도 live 레코드를 쓴다.
    const mkRec = (i: number, pnl: number, conf: number): WebGridLearningRecord => ({
      id: `p-${i}`, mode: 'live', symbol: 'BTCUSDT', side: 'long', gridType: 'up', status: 'closed',
      openedAt: '2026-12-19T00:00:00.000Z', closedAt: '2026-12-19T01:00:00.000Z', holdMinutes: 60,
      leverage: 5, slotCount: 1, marginUsdt: 100, averageEntryPrice: 100, exitPrice: 99,
      exitReason: 'ai_close', pnlUsdt: pnl, pnlPctMargin: pnl,
      signal: { id: `s-${i}`, source: 'pipeline:ai13', decision: 'BUY', confidence: conf, gridType: 'up', side: 'long', rationale: null, entryPrice: null, stopLoss: null, takeProfit: null },
      market: null, exitAi: null, updatedAt: '2026-12-19T01:00:00.000Z',
    });
    const small = [mkRec(0, -1, 75), mkRec(1, -1, 75)];
    const first = syncWebGridPolicyLedger(small, { dir, nowMs: Date.parse('2026-12-19T01:00:00.000Z') });
    assert.ok(first);
    assert.deepEqual(first!.changed, ['initial']);
    // 같은 데이터로 다시 계산 → 변화 없음 → append 하지 않는다
    assert.equal(syncWebGridPolicyLedger(small, { dir, nowMs: Date.parse('2026-12-19T02:00:00.000Z') }), null);
    // 저확신 8건 모두 손실 → 최소 확신도 70→80 으로 바뀜 → 이력 추가
    const bad = Array.from({ length: 8 }, (_, i) => mkRec(i, -1, 75));
    const second = syncWebGridPolicyLedger(bad, { dir, nowMs: Date.parse('2026-12-19T03:00:00.000Z') });
    assert.ok(second);
    assert.ok(second!.changed.includes('entry.minEntryConfidence'));
    assert.equal(second!.entry.minEntryConfidence, 80);
    const history = readWebGridPolicyChanges(dir);
    assert.equal(history.length, 2);
    assert.equal(history[0]!.changed[0], 'initial');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deriveWebGridEntryPolicy: 규칙 폴백 진입도 표본 5건 이상에서 부진하면 차단한다', () => {
  const mk = (i: number, pnl: number): WebGridLearningRecord => ({
    id: `f-${i}`, mode: 'live', symbol: 'BTCUSDT', side: 'long', gridType: 'up', status: 'closed',
    openedAt: '2026-12-19T00:00:00.000Z', closedAt: '2026-12-19T01:00:00.000Z', holdMinutes: 60,
    leverage: 5, slotCount: 1, marginUsdt: 100, averageEntryPrice: 100, exitPrice: 99,
    exitReason: 'exchange_closed', pnlUsdt: pnl, pnlPctMargin: pnl,
    signal: {
      id: `s-${i}`, source: 'pipeline:rule_fallback', decision: 'BUY', confidence: 70, gridType: 'up',
      side: 'long', rationale: null, entryPrice: null, stopLoss: null, takeProfit: null,
    },
    market: null, exitAi: null, updatedAt: '2026-12-19T01:00:00.000Z',
  });
  const fb = (i: number, pnl: number) => mk(i, pnl);
  // 표본 4건 → 아직 차단하지 않는다
  const few = deriveWebGridEntryPolicy(Array.from({ length: 4 }, (_, i) => fb(i, -1)));
  assert.equal(few.fallbackSamples, 4);
  assert.equal(few.fallbackBlocked, false);
  // 5건 모두 손실 → 차단
  const bad = deriveWebGridEntryPolicy(Array.from({ length: 5 }, (_, i) => fb(i, -1)));
  assert.equal(bad.fallbackSamples, 5);
  assert.equal(bad.fallbackBlocked, true);
  assert.equal(bad.fallbackPnlUsdt, -5);
  // 5건 중 4승 → 유지
  const good = deriveWebGridEntryPolicy(Array.from({ length: 5 }, (_, i) => fb(i, i === 0 ? -1 : 2)));
  assert.equal(good.fallbackBlocked, false);
});

test('paper 70~79 표본 20건 도달 시 shadow 판정이 바뀌고 정책 이력에 남는다', async () => {
  const { readWebGridPolicyChanges, syncWebGridPolicyLedger } = await import('./futures-web-grid-learning.service');
  const dir = mkdtempSync(path.join(tmpdir(), 'grid-learning-'));
  try {
    const mkPaper = (i: number) => ({
      id: `pp-${i}`, mode: 'paper' as const, symbol: 'BTCUSDT', side: 'long' as const, gridType: 'up', status: 'closed' as const,
      openedAt: '2026-12-19T00:00:00.000Z', closedAt: '2026-12-19T01:00:00.000Z', holdMinutes: 60,
      leverage: 5, slotCount: 1, marginUsdt: 100, averageEntryPrice: 100, exitPrice: 99,
      exitReason: 'ai_close', pnlUsdt: -1, pnlPctMargin: -1,
      signal: { id: `sp-${i}`, source: 'pipeline:ai13', decision: 'BUY', confidence: 72, gridType: 'up', side: 'long', rationale: null, entryPrice: null, stopLoss: null, takeProfit: null },
      market: null, exitAi: null, updatedAt: '2026-12-19T01:00:00.000Z',
    });
    const at19 = Array.from({ length: 19 }, (_, i) => mkPaper(i));
    const first = syncWebGridPolicyLedger(at19, { dir, nowMs: Date.parse('2026-12-19T01:00:00.000Z') });
    assert.ok(first);
    assert.equal(first!.entry.paperLowBucketSamples, 19);
    assert.equal(first!.entry.paperLowBucketReady, false);
    assert.equal(first!.entry.paperLowBucketVerdict, 'INSUFFICIENT');

    const at20 = Array.from({ length: 20 }, (_, i) => mkPaper(i));
    const second = syncWebGridPolicyLedger(at20, { dir, nowMs: Date.parse('2026-12-19T02:00:00.000Z') });
    assert.ok(second);
    assert.ok(second!.changed.includes('entry.paperLowBucketReady'));
    assert.ok(second!.changed.includes('entry.paperLowBucketVerdict'));
    assert.equal(second!.entry.paperLowBucketReady, true);
    assert.equal(second!.entry.paperLowBucketVerdict, 'PAPER_DOES_NOT_SUPPORT_LOWER_LIVE');
    assert.equal(second!.entry.paperRecommendedLiveConfidence, second!.entry.minEntryConfidence);
    assert.equal(readWebGridPolicyChanges(dir).length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deriveWebGridEntryPolicy: 피처 기반 필터 — 야간(KST 20~23시)·RSI neutral 표본이 부진하면 진입을 차단한다', () => {
  const mkF = (
    i: number, pnl: number, kstHour: number,
    rsiZone: 'neutral' | 'overbought' | 'oversold',
  ): WebGridLearningRecord => ({
    id: `ff-${i}`, mode: 'live', symbol: 'BTCUSDT', side: 'long', gridType: 'up', status: 'closed',
    openedAt: '2026-12-19T00:00:00.000Z', closedAt: '2026-12-19T01:00:00.000Z', holdMinutes: 60,
    leverage: 5, slotCount: 1, marginUsdt: 100, averageEntryPrice: 100, exitPrice: 99,
    exitReason: 'ai_close', pnlUsdt: pnl, pnlPctMargin: pnl,
    signal: {
      id: `sf-${i}`, source: 'pipeline:ai13', decision: 'BUY', confidence: 82, gridType: 'up',
      side: 'long', rationale: null, entryPrice: null, stopLoss: null, takeProfit: null,
    },
    market: null, exitAi: null, updatedAt: '2026-12-19T01:00:00.000Z',
    features: {
      lane: 'crypto_futures', kstHour, ema20DistPct: 0.1, ema60DistPct: 0.2, rsiZone,
      trend: 'up', atrPct: 0.7, change24hPct: 0.5, btcChange24hPct: 0.3, gridType: 'up', marketRegime: 'neutral',
    },
  });
  // 야간 9건: 표본 미달 → 차단하지 않는다
  const nightFew = deriveWebGridEntryPolicy(Array.from({ length: 9 }, (_, i) => mkF(i, -1, 21, 'overbought')));
  assert.equal(nightFew.featureSamples, 9);
  assert.equal(nightFew.lateNightSamples, 9);
  assert.equal(nightFew.lateNightBlocked, false);
  // 야간 10건 모두 손실 → 차단
  const nightBad = deriveWebGridEntryPolicy(Array.from({ length: 10 }, (_, i) => mkF(i, -1, 22, 'overbought')));
  assert.equal(nightBad.lateNightSamples, 10);
  assert.equal(nightBad.lateNightWinRatePct, 0);
  assert.equal(nightBad.lateNightPnlUsdt, -10);
  assert.equal(nightBad.lateNightBlocked, true);
  // KST 19시는 야간 집계에서 제외
  assert.equal(deriveWebGridEntryPolicy(Array.from({ length: 12 }, (_, i) => mkF(i, -1, 19, 'overbought'))).lateNightSamples, 0);
  // 야간 10건 중 4승(승률 40%·합계 플러스) → 차단하지 않는다
  const nightMixed = deriveWebGridEntryPolicy(Array.from({ length: 10 }, (_, i) => mkF(i, i < 4 ? 2 : -1, 20, 'overbought')));
  assert.equal(nightMixed.lateNightBlocked, false);
  // RSI neutral 29건: 표본 미달 → 차단하지 않는다
  const neutralFew = deriveWebGridEntryPolicy(Array.from({ length: 29 }, (_, i) => mkF(i, -1, 10, 'neutral')));
  assert.equal(neutralFew.rsiNeutralSamples, 29);
  assert.equal(neutralFew.rsiNeutralBlocked, false);
  // RSI neutral 30건 모두 손실 → 차단
  const neutralBad = deriveWebGridEntryPolicy(Array.from({ length: 30 }, (_, i) => mkF(i, -1, 10, 'neutral')));
  assert.equal(neutralBad.rsiNeutralSamples, 30);
  assert.equal(neutralBad.rsiNeutralPnlUsdt, -30);
  assert.equal(neutralBad.rsiNeutralBlocked, true);
  // overbought 는 neutral 집계에서 제외
  assert.equal(deriveWebGridEntryPolicy(Array.from({ length: 40 }, (_, i) => mkF(i, -1, 10, 'overbought'))).rsiNeutralSamples, 0);
  // features 가 없는 구형 레코드는 피처 집계에서 제외한다
  const legacy: WebGridLearningRecord = {
    id: 'legacy-1', mode: 'live', symbol: 'BTCUSDT', side: 'long', gridType: 'up', status: 'closed',
    openedAt: '2026-12-18T00:00:00.000Z', closedAt: '2026-12-18T01:00:00.000Z', holdMinutes: 60,
    leverage: 5, slotCount: 1, marginUsdt: 100, averageEntryPrice: 100, exitPrice: 101,
    exitReason: 'take_profit', pnlUsdt: 1, pnlPctMargin: 1,
    signal: {
      id: 'sl-1', source: 'pipeline:ai13', decision: 'BUY', confidence: 82, gridType: 'up',
      side: 'long', rationale: null, entryPrice: null, stopLoss: null, takeProfit: null,
    },
    market: null, exitAi: null, updatedAt: '2026-12-18T01:00:00.000Z',
  };
  const mixedLegacy = deriveWebGridEntryPolicy([...Array.from({ length: 10 }, (_, i) => mkF(i, -1, 22, 'overbought')), legacy]);
  assert.equal(mixedLegacy.featureSamples, 10);
  assert.equal(mixedLegacy.lateNightSamples, 10);
  assert.equal(mixedLegacy.lateNightBlocked, true);
});

test('정책 이력: 피처 필터(야간·RSI neutral) 차단이 켜질 때 append-only 이력에 남는다', async () => {
  const { readWebGridPolicyChanges, syncWebGridPolicyLedger } = await import('./futures-web-grid-learning.service');
  const dir = mkdtempSync(path.join(tmpdir(), 'grid-ledger-feature-'));
  try {
    const mk = (i: number, kstHour: number, rsiZone: 'neutral' | 'overbought', pnl: number): WebGridLearningRecord => ({
      id: `lf-${i}`, mode: 'live', symbol: 'BTCUSDT', side: 'long', gridType: 'up', status: 'closed',
      openedAt: '2026-12-19T00:00:00.000Z', closedAt: '2026-12-19T01:00:00.000Z', holdMinutes: 60,
      leverage: 5, slotCount: 1, marginUsdt: 100, averageEntryPrice: 100, exitPrice: 99,
      exitReason: 'ai_close', pnlUsdt: pnl, pnlPctMargin: pnl,
      signal: { id: `ls-${i}`, source: 'pipeline:ai13', decision: 'BUY', confidence: 82, gridType: 'up', side: 'long', rationale: null, entryPrice: null, stopLoss: null, takeProfit: null },
      market: null, exitAi: null, updatedAt: '2026-12-19T01:00:00.000Z',
      features: { lane: 'crypto_futures', kstHour, ema20DistPct: 0.1, ema60DistPct: 0.2, rsiZone, trend: 'up', atrPct: 0.7, change24hPct: 0.5, btcChange24hPct: 0.3, gridType: 'up', marketRegime: 'neutral' },
    });
    const first = syncWebGridPolicyLedger([mk(0, 10, 'overbought', 1)], { dir, nowMs: Date.parse('2026-12-19T01:00:00.000Z') });
    assert.ok(first);
    assert.equal(first!.entry.lateNightBlocked, false);
    assert.equal(first!.entry.rsiNeutralBlocked, false);
    const next = syncWebGridPolicyLedger([
      mk(0, 10, 'overbought', 1),
      ...Array.from({ length: 10 }, (_, i) => mk(10 + i, 22, 'overbought', -1)),
      ...Array.from({ length: 30 }, (_, i) => mk(40 + i, 10, 'neutral', -1)),
    ], { dir, nowMs: Date.parse('2026-12-19T02:00:00.000Z') });
    assert.ok(next);
    assert.ok(next!.changed.includes('entry.lateNightBlocked'));
    assert.ok(next!.changed.includes('entry.rsiNeutralBlocked'));
    assert.equal(next!.entry.lateNightSamples, 10);
    assert.equal(next!.entry.rsiNeutralSamples, 30);
    assert.equal(readWebGridPolicyChanges(dir).length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
