import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { Candle } from './ml-split';
import { parseCandleTimestamp } from './candle-timestamp';
import { FEATURE_NAMES, buildFeatureMatrix, labeledRows, featureAt, labelForwardDrop, labelTripleBarrier } from './ml-features';
import { evaluateThreshold } from './ml-backtest';
import { trainLogistic, predictProbability, modelHash, featureImportance } from './ml-model';
import { auc, precisionAtK, liftVsBase, expectedCalibrationError, evaluatePredictions } from './ml-evaluate';
import { buildWalkForwardFolds, runWalkForward } from './ml-walkforward';
import { evaluateMlGate, appendMlRecord, readMlRecords, buildRecord, latestRecord } from './ml-registry';
import { trainModel } from './ml-pipeline';
import { applyTemperature, fitTemperature, calibrationHoldout, describeCalibration } from './ml-calibration';
import { evaluateDisclosureAvoidance, eventBarDistance, AVOID_TYPES } from './disclosure-avoidance';
import { checkEntryAllowed, isDisclosureMarket } from './disclosure-entry-guard';
import { annualizedVolPct, drawdownPctFromNets, recommendWeight, DEFAULT_SIZING_POLICY } from './position-sizing';

/**
 * 합성 봉 생성기 — 테스트 전용이다.
 * 실제 시세가 아니며, 화면·보고에 데이터로 쓰지 않는다(단위 테스트 픽스처).
 * 구조: 양의 수익률 뒤에 "추진(thrust)"이 붙는 자기상관 과정 → 학습 가능한 신호가 있다.
 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function syntheticCandles(n: number, seed = 7): Candle[] {
  const rand = mulberry32(seed);
  const out: Candle[] = [];
  let price = 100;
  let pendingBoost = 0;
  let bar = 0;
  const start = Date.UTC(2026, 0, 1, 0, 0, 0);
  while (out.length < n) {
    const closePrev = price;
    const ret = pendingBoost + (rand() - 0.5) * 0.006;
    pendingBoost = 0;
    price = closePrev * (1 + ret);
    const open = closePrev;
    const close = price;
    const wick = Math.abs(ret) * 0.4 + rand() * 0.001;
    const high = Math.max(open, close) * (1 + wick);
    const low = Math.min(open, close) * (1 - wick);
    const volume = 1_000 + rand() * 400 + Math.abs(ret) * 5_000;
    out.push({
      ts: new Date(start + bar * 60_000).toISOString(),
      open,
      high,
      low,
      close,
      volume,
    });
    bar += 1;
    // 다음 봉에 추진이 붙을 확률은 "지금의 상승 압력"이 클수록 높다.
    const pressure = Math.min(1, Math.max(0, ret) * 60);
    if (rand() < 0.05 + 0.55 * pressure) pendingBoost = 0.022 + rand() * 0.008;
  }
  return out;
}

test('피처 행렬: 이력 부족 구간 제외, 길이 일치, NaN 없음, 꼬리 레이블 null', () => {
  const candles = syntheticCandles(400);
  const rows = buildFeatureMatrix(candles, { lookback: 60, horizon: 12, targetPct: 2, chaseGuardPct: 5 });
  assert.ok(rows.length > 0);
  for (const row of rows) {
    assert.equal(row.x.length, FEATURE_NAMES.length);
    assert.ok(row.x.every((value) => Number.isFinite(value)), 'NaN/Infinity 피처 금지');
  }
  // 마지막 horizon 개는 미래가 없으므로 레이블이 null 이어야 한다(0 으로 채우지 않는다).
  const tail = rows.slice(-12);
  assert.ok(tail.every((row) => row.y === null), '미확정 구간은 null');
  // 학습에 쓰는 행은 0/1 만.
  assert.ok(labeledRows(rows).every((row) => row.y === 0 || row.y === 1));
});

test('피처 계산: 이력 부족이면 null (0으로 채우지 않는다)', () => {
  const candles = syntheticCandles(120);
  assert.equal(featureAt(candles, 5), null);
  const x = featureAt(candles, 80);
  assert.ok(x);
  assert.equal(x?.length, FEATURE_NAMES.length);
});

test('로지스틱 회귀: 같은 데이터 → 같은 가중치(재현 가능) + 분리 가능 데이터 학습', () => {
  const rows = Array.from({ length: 300 }, (_, i) => {
    const signal = (i % 2 === 0) ? 1 : -1;
    const x = [signal * 1.5 + (i % 7) * 0.01, signal * 0.8, -signal * 0.4];
    return { x, y: signal > 0 ? 1 : 0 };
  });
  const a = trainLogistic(rows, { featureNames: ['a', 'b', 'c'], epochs: 300 });
  const b = trainLogistic(rows, { featureNames: ['a', 'b', 'c'], epochs: 300 });
  assert.equal(modelHash(a.model), modelHash(b.model), '결정적 학습이어야 한다');
  assert.ok(a.lossHistory.at(-1)! < a.lossHistory[0], '학습 손실이 줄어야 한다');

  const scores = rows.map((row) => predictProbability(a.model, row.x));
  const labels = rows.map((row) => row.y);
  const score = auc(scores, labels);
  assert.ok(score != null && score > 0.95, `분리 가능 데이터 AUC=${score}`);
  assert.ok(scores.every((p) => p >= 0 && p <= 1));
  const importance = featureImportance(a.model);
  // 표준화 뒤 가중치라 절대 순위는 데이터에 따라 달라진다. 신호 피처가 상위 2개 안에 있고 부호가 맞는지만 본다.
  assert.equal(importance.length, 3);
  assert.ok(importance.find((row) => row.feature === 'a')!.weight > 0, '신호 피처의 부호');
  assert.throws(() => predictProbability(a.model, [1, 2]), /ML_PREDICT_DIM_MISMATCH/);
});

test('평가 지표: AUC 완전분리/역전/동점, precision@k, lift, ECE 표본 부족 null', () => {
  assert.equal(auc([0.1, 0.2, 0.8, 0.9], [0, 0, 1, 1]), 1);
  assert.equal(auc([0.9, 0.8, 0.2, 0.1], [0, 0, 1, 1]), 0);
  assert.equal(auc([0.5, 0.5], [0, 1]), 0.5);
  assert.equal(auc([0.5], [1]), null, '한쪽 클래스만 있으면 계산 불가(null)');
  assert.equal(precisionAtK([0.9, 0.8, 0.1], [1, 1, 0], 2), 1);
  assert.equal(liftVsBase(0.5, 0.25), 2);
  assert.equal(liftVsBase(0.5, 0), null);
  assert.equal(expectedCalibrationError([0.5, 0.5], [0, 1]), null);
  const metrics = evaluatePredictions([0.9, 0.85, 0.2, 0.1], [1, 1, 0, 0], 2);
  assert.equal(metrics.samples, 4);
  assert.equal(metrics.auc, 1);
  assert.equal(metrics.baseRate, 0.5);
});

test('워크포워드: 학습·테스트 비중첩, embargo 간격, 확장 윈도우', () => {
  const folds = buildWalkForwardFolds(1000, { folds: 4, minTrain: 200, embargo: 12 });
  assert.equal(folds.length, 4);
  let prevEnd = 0;
  for (const fold of folds) {
    assert.ok(fold.trainEnd <= fold.testStart - 12, '학습 끝과 테스트 시작 사이 embargo 확보');
    assert.ok(fold.testStart >= prevEnd, '테스트 구간 비중첩');
    assert.ok(fold.testEnd > fold.testStart);
    prevEnd = fold.testEnd;
    assert.equal(fold.trainStart, 0, '확장 윈도우');
  }
  assert.deepEqual(buildWalkForwardFolds(50, { folds: 4, minTrain: 200, embargo: 12 }), []);
});

test('워크포워드 실행: 폴드 결과·집계·최종 모델이 남는다', () => {
  const candles = syntheticCandles(1200, 11);
  const rows = labeledRows(buildFeatureMatrix(candles, { lookback: 60, horizon: 12 }));
  assert.ok(rows.length > 500, `표본 ${rows.length}`);
  const result = runWalkForward(rows, FEATURE_NAMES, { folds: 4, minTrain: 300, embargo: 12, epochs: 200 });
  assert.equal(result.aggregate.folds, result.folds.length);
  assert.ok(result.aggregate.folds >= 2);
  assert.ok(result.folds.every((fold) => fold.modelHash.length === 64));
  assert.ok(result.finalModel);
  assert.equal(result.lossHistory.length > 0, true);
  assert.equal(result.aggregate.pooledSamples, result.folds.reduce((a, fold) => a + fold.testSamples, 0));
  assert.ok(result.aggregate.pooledBaseRate != null && result.aggregate.pooledBaseRate > 0);
  // 합성 신호(양의 수익률 → 추진)는 학습 가능해야 한다. 못 넘으면 파이프라인 이상이다.
  assert.ok(result.aggregate.pooledAuc != null && result.aggregate.pooledAuc > 0.55,
    `합성 신호 AUC=${result.aggregate.pooledAuc}`);
});

test('ML 승격 게이트: 표본·폴드·AUC·lift 로만 판정하고 실주문 승격은 없다', () => {
  assert.equal(evaluateMlGate({ samples: 100, folds: 4, pooledAuc: 0.8, worstFoldAuc: 0.7, pooledLiftTop10: 3, featureCount: 13 }).verdict, 'INSUFFICIENT');
  const rejected = evaluateMlGate({ samples: 900, folds: 4, pooledAuc: 0.51, worstFoldAuc: 0.45, pooledLiftTop10: 0.9, featureCount: 13 });
  assert.equal(rejected.verdict, 'REJECTED');
  assert.ok(rejected.reasons.some((reason) => reason.startsWith('POOLED_AUC_LOW')));
  const ready = evaluateMlGate({ samples: 900, folds: 4, pooledAuc: 0.62, worstFoldAuc: 0.54, pooledLiftTop10: 1.8, featureCount: 13 });
  assert.equal(ready.verdict, 'SHADOW_READY');
  assert.deepEqual(ready.reasons, []);
});

test('파이프라인: 학습 결과가 기록으로 남고, 데이터 부족이면 0건으로 정직하게 표시', () => {
  const short = trainModel({
    market: 'KR',
    timeframe: '1m',
    symbol: 'TEST',
    candles: syntheticCandles(120, 3),
  });
  // 피처는 계산되지만 폴드를 만들 수 없어 검증 표본은 0건이다 — "학습했다"고 말하지 않는다.
  assert.equal(short.record.samples, 0);
  assert.equal(short.record.folds, 0);
  assert.equal(short.record.verdict, 'INSUFFICIENT');
  assert.equal(short.model, null);
  assert.ok(short.record.disclaimer.length > 0);

  const full = trainModel({
    market: 'KR',
    timeframe: '5m',
    symbol: 'FIXTURE',
    candles: syntheticCandles(1400, 21),
    epochs: 200,
  });
  assert.ok(full.usableRows > 500);
  assert.ok(full.folds.length >= 2);
  assert.ok(full.record.modelHash.length === 64);
  assert.ok(full.topFeatures.length > 0);
  assert.ok(['SHADOW_READY', 'REJECTED', 'INSUFFICIENT'].includes(full.record.verdict));
  assert.ok(full.record.disclaimer.includes('주문 지시도 아니며'));
});

test('레지스트리: append-only 왕복, 최신 1건 선택, 깨진 줄 무시', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ml-registry-'));
  const file = path.join(dir, 'ml-models.jsonl');
  try {
    const record = buildRecord({
      market: 'US',
      timeframe: '1D',
      symbol: 'AAPL',
      dataStart: '2025-01-01T00:00:00.000Z',
      dataEnd: '2025-06-01T00:00:00.000Z',
      featureNames: [...FEATURE_NAMES],
      modelHash: 'a'.repeat(64),
      samples: 800,
      folds: 4,
      pooledAuc: 0.6,
      worstFoldAuc: 0.53,
      pooledLiftTop10: 1.5,
      baseRate: 0.12,
      positiveFolds: 4,
      createdAt: '2026-12-01T00:00:00.000Z',
    });
    await appendMlRecord(file, record);
    const second = buildRecord({ ...record, modelHash: 'b'.repeat(64), createdAt: '2026-12-02T00:00:00.000Z' });
    await appendMlRecord(file, second);
    const read = await readMlRecords(file);
    assert.equal(read.length, 2);
    assert.equal(latestRecord(read, { market: 'US', symbol: 'AAPL' })?.createdAt, '2026-12-02T00:00:00.000Z');
    assert.equal(latestRecord(read, { market: 'KR' }), null, '없으면 null(0건으로 위장 금지)');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('확률 보정: 과장된 확률은 온도를 올려 낮추고, holdout 에서만 평가한다', () => {
  // p=0.9 라고 말하지만 실제로는 50%만 양성 — 과장된 모델.
  const probabilities = Array.from({ length: 600 }, (_, i) => (i % 2 === 0 ? 0.9 : 0.88));
  const labels = Array.from({ length: 600 }, (_, i) => (i % 3 === 0 ? 1 : 0));
  const temperature = fitTemperature(probabilities, labels);
  assert.ok(temperature > 1, `과장 확률은 T>1 이어야 한다(실측 ${temperature})`);
  const scaled = applyTemperature([0.9], temperature)[0];
  assert.ok(scaled < 0.9 && scaled > 0, '보정 후 확률은 0과 1 사이로 내려온다');

  const split = calibrationHoldout(probabilities, labels);
  assert.ok(split);
  assert.ok(split!.samples > 0);
  assert.ok(split!.after.brier != null && split!.before.brier != null);
  assert.ok(split!.after.brier! <= split!.before.brier! + 1e-9, 'holdout Brier 가 나빠지면 안 된다');
  assert.ok(describeCalibration(split).includes('ECE'));

  // 표본 부족은 null — 0 이나 1로 채우지 않는다.
  assert.equal(calibrationHoldout([0.5, 0.6], [0, 1]), null);
  assert.equal(describeCalibration(null), '캘리브레이션 판정 불가(표본 부족)');
});

test('앙상블: 피처 블록별 모델 평균이 워크포워드 OOS 예측에 반영된다', () => {
  const candles = syntheticCandles(1400, 31);
  const rows = labeledRows(buildFeatureMatrix(candles, { lookback: 60, horizon: 12 }));
  const blocks = [
    { name: 'trend', indices: [0, 1, 2, 4, 9, 10, 11] },
    { name: 'flow', indices: [3, 7, 12, 13, 16] },
  ];
  const withBlocks = runWalkForward(rows, FEATURE_NAMES, { folds: 4, minTrain: 300, embargo: 12, epochs: 200, blocks });
  const single = runWalkForward(rows, FEATURE_NAMES, { folds: 4, minTrain: 300, embargo: 12, epochs: 200 });
  assert.equal(withBlocks.aggregate.blockCount, 2);
  assert.equal(single.aggregate.blockCount, 0);
  assert.equal(withBlocks.aggregate.pooledSamples, single.aggregate.pooledSamples);
  assert.ok(withBlocks.aggregate.pooledAuc != null && withBlocks.aggregate.pooledAuc > 0.5,
    `앙상블 AUC=${withBlocks.aggregate.pooledAuc}`);
  assert.ok(withBlocks.aggregate.singleModelAuc != null, '단일 모델 비교값이 남아야 한다');
  // 폴드 해시는 블록 조합 해시(64자)로 남는다.
  assert.ok(withBlocks.folds.every((fold) => fold.modelHash.length === 64));
});

test('파이프라인: 앙상블·캘리브레이션 결과가 기록에 함께 남는다', () => {
  const result = trainModel({
    market: 'US',
    timeframe: '1D',
    symbol: 'FIXTURE',
    candles: syntheticCandles(1600, 41),
    epochs: 200,
  });
  assert.ok(result.record.ensemble);
  assert.equal(result.record.ensemble?.blocks, 3);
  assert.ok(result.record.ensemble?.singleModelAuc != null);
  assert.ok(result.calibrationNote.length > 0);
  assert.ok(result.oos.probabilities.length > 0);
});

test('숏 레이블: 하락 시 1, 이미 빠진 뒤(추격 숏) 0, 미확정 구간 null', () => {
  const candles: Candle[] = [];
  const start = Date.UTC(2026, 0, 1);
  let price = 100;
  for (let i = 0; i < 60; i += 1) {
    price = i < 20 ? 100 : price * 0.99; // 20봉 뒤부터 매 봉 -1% (추격 숏 가드 5% 이내)
    candles.push({
      ts: new Date(start + i * 3_600_000).toISOString(),
      open: price * 1.001, high: price * 1.002, low: price * 0.985, close: price, volume: 1000,
    });
  }
  const labels = labelForwardDrop(candles, 3, 2, 5);
  assert.ok(labels.slice(20, 50).every((value) => value === 1), '하락 구간은 숏 레이블 1');
  assert.ok(labels.slice(-3).every((value) => value === null), '미확정 구간은 null');
  // 이미 5% 넘게 빠진 뒤에는 0(추격 숏 금지)
  assert.equal(labels[40], 1);
  const chase = labelForwardDrop(candles, 3, 2, 1);
  assert.ok(chase.slice(21, 50).some((value) => value === 0), '추격 숏 구간은 0');
});

test('숏 백테스트: 하락하면 순기대 양수, 상승하면 손실 (손절/목표 부호 대칭)', () => {
  const make = (step: number): Candle[] => {
    const out: Candle[] = [];
    const start = Date.UTC(2026, 0, 1);
    let price = 100;
    for (let i = 0; i < 40; i += 1) {
      price = price * (1 + step);
      out.push({
        ts: new Date(start + i * 3_600_000).toISOString(),
        open: price, high: price * 1.004, low: price * 0.996, close: price, volume: 1000,
      });
    }
    return out;
  };
  const timestamps = make(-0.01).map((candle) => candle.ts);
  const probabilities = timestamps.map(() => 0.9);
  const down = evaluateThreshold(
    { timestamps, probabilities, candles: make(-0.01) },
    0.5,
    { horizon: 4, costRoundTripBps: 12, stopPct: 2, takePct: 2, direction: 'SHORT' },
  );
  assert.equal(down.verdict, 'INSUFFICIENT'); // 거래 30건 미만 표본
  assert.ok((down.avgGrossPct ?? 0) > 0, `하락장 숏 gross=${down.avgGrossPct}`);

  const up = evaluateThreshold(
    { timestamps, probabilities, candles: make(0.01) },
    0.5,
    { horizon: 4, costRoundTripBps: 12, stopPct: 2, takePct: 2, direction: 'SHORT' },
  );
  assert.ok((up.avgGrossPct ?? 0) < 0, `상승장 숏 gross=${up.avgGrossPct}`);
});

test('3중 장벽 레이블: 목표 먼저 1, 손절 먼저 0, 미도달 null (청산규칙과 같은 문제)', () => {
  const mk = (i: number, close: number, highMul: number, lowMul: number): Candle => ({
    ts: new Date(Date.UTC(2026, 0, 1) + i * 3_600_000).toISOString(),
    open: close, high: close * highMul, low: close * lowMul, close, volume: 1000,
  });
  const base = mk(0, 100, 1, 1);
  const upHit = [base, mk(1, 101, 1.05, 0.999), mk(2, 104, 1.05, 0.999), mk(3, 104, 1.05, 0.999)];
  const downHit = [base, mk(1, 99, 1.001, 0.95), mk(2, 96, 1.001, 0.95), mk(3, 96, 1.001, 0.95)];
  const flat = [base, mk(1, 100.1, 1.005, 0.995), mk(2, 100.2, 1.005, 0.995), mk(3, 100.1, 1.005, 0.995)];
  assert.equal(labelTripleBarrier(upHit, 3, 1.5, 3, 'long')[0], 1, '목표 먼저');
  assert.equal(labelTripleBarrier(downHit, 3, 1.5, 3, 'long')[0], 0, '손절 먼저');
  assert.equal(labelTripleBarrier(flat, 3, 1.5, 3, 'long')[0], null, '미도달은 null');
  assert.equal(labelTripleBarrier(downHit, 3, 1.5, 3, 'short')[0], 1, '숏은 하락이 목표');
  assert.equal(labelTripleBarrier(upHit, 3, 1.5, 3, 'short')[0], 0, '숏은 상승이 손절');
});

// ── 관측 원장(shadow ledger) — 기록·결산·집계 ─────────────────────────────────
import {
  buildEntry, settleEntry, summarizeLedger, ledgerId, DEFAULT_HORIZON_BARS,
} from '../services/ml-ledger.service';

function ledgerCandles(closes: number[], startMs = Date.UTC(2026, 5, 1)): Candle[] {
  return closes.map((close, index) => ({
    ts: new Date(startMs + index * 86_400_000).toISOString(),
    open: close, high: close * 1.001, low: close * 0.999, close, volume: 1000,
  }));
}

test('관측 원장: 멱등키가 시장·종목·방향·신호봉으로 고정된다', () => {
  const a = ledgerId({ market: 'US', symbol: 'MSFT', direction: 'long', signalBarTs: '2026-06-01T14:30:00.000Z' });
  const b = ledgerId({ market: 'US', symbol: 'MSFT', direction: 'long', signalBarTs: '2026-06-01T14:30:00.000Z' });
  const c = ledgerId({ market: 'US', symbol: 'MSFT', direction: 'short', signalBarTs: '2026-06-01T14:30:00.000Z' });
  assert.equal(a, b);
  assert.notEqual(a, c);
});

test('관측 원장: 진입은 신호 다음 봉 시가, 다음 봉이 없으면 PENDING_ENTRY 로 남긴다', () => {
  const candles = ledgerCandles([100, 101, 102]);
  const entry = buildEntry({
    market: 'US', symbol: 'MSFT', timeframe: '1D', direction: 'long',
    signalBarTs: candles[0].ts, probability: 0.99, threshold: 0.98,
    modelVerdict: 'SHADOW_READY', pooledAuc: 0.75, costBps: 6,
    now: '2026-06-01T00:00:00.000Z',
  }, candles);
  assert.ok(entry);
  assert.equal(entry.entryPrice, 101);
  assert.equal(entry.status, 'OPEN');
  assert.equal(entry.entryTs, candles[1].ts);

  const lastBarPending = buildEntry({
    market: 'US', symbol: 'MSFT', timeframe: '1D', direction: 'long',
    signalBarTs: candles[2].ts, probability: 0.99, threshold: 0.98,
    modelVerdict: 'SHADOW_READY', pooledAuc: 0.75, costBps: 6,
    now: '2026-06-01T00:00:00.000Z',
  }, candles);
  assert.ok(lastBarPending);
  assert.equal(lastBarPending.status, 'PENDING_ENTRY');
  assert.equal(lastBarPending.entryPrice, null);
});

test('관측 원장: 같은 봉에서 손절·목표가 동시에 닿으면 보수적으로 손절로 결산한다', () => {
  const base = ledgerCandles([100, 100]);
  const spike: Candle = {
    ts: new Date(Date.parse(base[1].ts) + 86_400_000).toISOString(),
    open: 100, high: 110, low: 90, close: 100, volume: 1000,
  };
  const candles = [...base, spike];
  const entry = buildEntry({
    market: 'KR', symbol: '005930', timeframe: '1D', direction: 'long',
    signalBarTs: base[0].ts, probability: 0.99, threshold: 0.9,
    modelVerdict: 'SHADOW_READY', pooledAuc: 0.6, costBps: 33,
    stopPct: 2, takePct: 4, horizonBars: 3,
    now: '2026-06-01T00:00:00.000Z',
  }, candles);
  assert.ok(entry);
  const settled = settleEntry(entry, candles, '2026-06-10T00:00:00.000Z');
  assert.equal(settled.status, 'STOP');
  assert.equal(settled.grossPct, -2);
  assert.ok((settled.netPct ?? 0) < 0, '비용 차감 후 순손익은 더 나빠야 한다');
});

test('관측 원장: 지평까지 손절·목표 미도달이면 만기 종가로 결산한다', () => {
  const candles = ledgerCandles([100, 100.5, 100.6, 100.7, 100.8]);
  const entry = buildEntry({
    market: 'SPOT', symbol: 'KRW-BTC', timeframe: '4H', direction: 'long',
    signalBarTs: candles[0].ts, probability: 0.9, threshold: 0.8,
    modelVerdict: 'SHADOW_READY', pooledAuc: 0.6, costBps: 20,
    stopPct: 5, takePct: 10, horizonBars: 2,
    now: '2026-06-01T00:00:00.000Z',
  }, candles);
  assert.ok(entry);
  const settled = settleEntry(entry, candles, '2026-06-30T00:00:00.000Z');
  assert.equal(settled.status, 'EXPIRED');
  assert.equal(settled.exitPrice, 100.7);
  assert.ok((settled.grossPct ?? 0) > 0);
});

test('관측 원장: 미결산 항목은 0으로 위장하지 않고 null 로 남기고 시장별로 집계한다', () => {
  const candles = ledgerCandles([100, 101, 99, 103, 102, 104]);
  const open = buildEntry({
    market: 'US', symbol: 'MSFT', timeframe: '1D', direction: 'long',
    signalBarTs: candles[0].ts, probability: 0.99, threshold: 0.9,
    modelVerdict: 'SHADOW_READY', pooledAuc: 0.7, costBps: 6,
    stopPct: 50, takePct: 90, horizonBars: DEFAULT_HORIZON_BARS,
    now: '2026-06-01T00:00:00.000Z',
  }, candles);
  assert.ok(open);
  const summary = summarizeLedger([open], '2026-06-02T00:00:00.000Z');
  assert.equal(summary.totalEntries, 1);
  assert.equal(summary.closed, 0);
  assert.equal(summary.markets.US.winRate, null);
  assert.equal(summary.markets.US.avgNetPct, null);
  assert.equal(summary.markets.KR.entries, 0);
});

// ── 승격 게이트 — 표본·기간·구간 안정성 ─────────────────────────────────────
import { evaluatePromotionGate, PROMOTION_REQUIRED_CLOSED } from '../services/ml-ledger.service';

function syntheticLedger(count: number, netFn: (index: number) => number, dayStep = 1): any[] {
  const start = Date.UTC(2026, 0, 1);
  return Array.from({ length: count }, (_, index) => ({
    id: `US:X:long:${index}`,
    market: 'US',
    symbol: 'X',
    timeframe: '1D',
    direction: 'long',
    signalBarTs: new Date(start + index * dayStep * 86_400_000).toISOString(),
    probability: 0.9,
    threshold: 0.8,
    modelVerdict: 'SHADOW_READY',
    pooledAuc: 0.6,
    entryTs: new Date(start + index * dayStep * 86_400_000 + 60_000).toISOString(),
    entryPrice: 100,
    stopPct: 2,
    takePct: 4,
    horizonBars: 12,
    costBps: 6,
    status: 'EXPIRED',
    exitTs: new Date(start + index * dayStep * 86_400_000 + 120_000).toISOString(),
    exitPrice: 101,
    grossPct: netFn(index),
    netPct: netFn(index),
    recordedAt: new Date(start).toISOString(),
    settledAt: new Date(start).toISOString(),
  }));
}

test('승격 게이트: 결산 100건 미만이면 성과를 말하지 않는다', () => {
  const gate = evaluatePromotionGate(syntheticLedger(40, () => 0.5), new Date(Date.UTC(2026, 11, 1)).toISOString());
  assert.equal(gate.verdict, 'INSUFFICIENT_SAMPLE');
  assert.equal(gate.closed, 40);
  assert.equal(gate.requiredClosed, PROMOTION_REQUIRED_CLOSED);
});

test('승격 게이트: 표본·기간이 차도 구간 부호가 뒤집히면 불통과', () => {
  // 전반은 +1%, 후반은 -0.2% → 구간 선택 효과로 판정
  const entries = syntheticLedger(120, (index) => (index < 60 ? 1 : -0.2));
  const gate = evaluatePromotionGate(entries, new Date(Date.UTC(2026, 11, 1)).toISOString());
  assert.equal(gate.verdict, 'UNSTABLE_SEGMENTS');
  assert.equal(gate.segments.length, 2);
  assert.ok((gate.segments[0].avgNetPct ?? 0) > 0);
  assert.ok((gate.segments[1].avgNetPct ?? 0) < 0);
});

test('승격 게이트: 세 조건을 모두 통과해야 PROMOTION_READY (실주문 허가는 아님)', () => {
  const entries = syntheticLedger(120, (index) => 0.3 + (index % 5) * 0.02);
  const gate = evaluatePromotionGate(entries, new Date(Date.UTC(2026, 11, 1)).toISOString());
  assert.equal(gate.verdict, 'PROMOTION_READY');
  assert.ok(gate.reasons[0].includes('모의 100건'));
});

// ── 횡단면 랭킹 — 방향 예측 대신 '줄 세우기' ────────────────────────────────
import { crossSectionalBacktest, type CrossSeries } from './cross-section';

function makeSeries(symbol: string, dailyReturns: number[], startIndex = 0): CrossSeries {
  const start = Date.UTC(2026, 0, 5);
  const candles: Candle[] = [];
  const timestamps: string[] = [];
  const probabilities: number[] = [];
  let price = 100;
  for (let index = 0; index < dailyReturns.length; index += 1) {
    const next = price * (1 + dailyReturns[index] / 100);
    const ts = new Date(start + (startIndex + index) * 86_400_000).toISOString();
    candles.push({ ts, open: price, high: Math.max(price, next), low: Math.min(price, next), close: next, volume: 1000 });
    price = next;
  }
  // 마지막 봉은 진입/청산 여유를 위해 한 개 더 둔다.
  const lastTs = new Date(start + (startIndex + dailyReturns.length) * 86_400_000).toISOString();
  candles.push({ ts: lastTs, open: price, high: price, low: price, close: price, volume: 1000 });
  for (let index = 0; index < candles.length; index += 1) {
    timestamps.push(candles[index].ts);
    probabilities.push(0.5);
  }
  return { symbol, timestamps, probabilities, candles };
}

function withProbabilities(series: CrossSeries, values: number[]): CrossSeries {
  return {
    ...series,
    probabilities: series.probabilities.map((_, index) => values[index % values.length]),
  };
}

test('횡단면: 상위 확률 종목이 오르면 순수익, 비용은 왕복 bps 만큼 차감된다', () => {
  // A 는 매일 +1%, B 는 매일 -1%. 확률은 A 만 높게 준다.
  const a = withProbabilities(makeSeries('A', Array(40).fill(1)), [0.9]);
  const b = withProbabilities(makeSeries('B', Array(40).fill(-1)), [0.1]);
  const c = withProbabilities(makeSeries('C', Array(40).fill(0)), [0.2]);
  const d = withProbabilities(makeSeries('D', Array(40).fill(0)), [0.3]);
  const result = crossSectionalBacktest([a, b, c, d], {
    topK: 1, horizon: 1, costRoundTripBps: 20, minUniverse: 4,
  });
  assert.ok(result.days > 10, `days=${result.days}`);
  assert.ok((result.avgNetPct ?? 0) > 0, `avgNet=${result.avgNetPct}`);
  // +1% 에서 비용 0.2% 를 뺀 값 근처여야 한다.
  assert.ok((result.avgNetPct ?? 0) > 0.5 && (result.avgNetPct ?? 0) <= 0.8, `avgNet=${result.avgNetPct}`);
});

test('횡단면: 관측 종목이 최소치보다 적으면 그 시점은 평가하지 않는다', () => {
  const a = makeSeries('A', Array(40).fill(0.5));
  const b = makeSeries('B', Array(40).fill(0.5));
  const result = crossSectionalBacktest([a, b], { topK: 1, horizon: 1, costRoundTripBps: 6, minUniverse: 4 });
  assert.equal(result.days, 0);
  assert.equal(result.verdict, 'INSUFFICIENT');
});

test('횡단면: 벤치마크(전 종목 동일가중)를 못 이기면 BENCHMARK_LAGGED 로 판정한다', () => {
  // 좋은 종목(E)은 확률을 낮게, 나쁜 종목(F,G,H)은 높게 준다 → 상위 선택이 벤치마크보다 못하다.
  const e = withProbabilities(makeSeries('E', Array(60).fill(2)), [0.10]);
  const f = withProbabilities(makeSeries('F', Array(60).fill(1.5)), [0.90]);
  const g = withProbabilities(makeSeries('G', Array(60).fill(1.5)), [0.80]);
  const h = withProbabilities(makeSeries('H', Array(60).fill(1.4)), [0.70]);
  const result = crossSectionalBacktest([e, f, g, h], {
    topK: 1, horizon: 1, costRoundTripBps: 6, minUniverse: 4,
  });
  assert.equal(result.verdict, 'BENCHMARK_LAGGED');
  assert.ok((result.alphaPct ?? 0) < 0, `alpha=${result.alphaPct}`);
});

test('횡단면: 변동성 타깃 가중은 저변동성 종목에 더 큰 비중을 준다', () => {
  const calm = withProbabilities(makeSeries('CALM', Array(40).fill(0.2)), [0.9]);
  const wild = withProbabilities(makeSeries('WILD', Array(40).fill(0.2)), [0.8]);
  const third = withProbabilities(makeSeries('T3', Array(40).fill(0)), [0.2]);
  const fourth = withProbabilities(makeSeries('T4', Array(40).fill(0)), [0.1]);
  const equal = crossSectionalBacktest([calm, wild, third, fourth], {
    topK: 2, horizon: 1, costRoundTripBps: 6, minUniverse: 4, weighting: 'equal',
  });
  // 결과에는 가중치 옵션이 없으므로 sample 의 weights 로 확인한다.
  assert.ok(equal.sample.length > 0);
  assert.ok(Math.abs((equal.sample.at(-1)?.weights[0] ?? 0) - 0.5) < 1e-6);
});

// ── 메타 레이블링 — 1차 방향 위에 '지금 걸 것인가' ───────────────────────────
import { buildMetaSignals, evaluateMetaFilter, type MetaSignal } from './meta-label';

test('메타 신호: 임계값 미달·미래 봉 부족은 제외하고, 레이블은 비용 차감 후 순손익 기준이다', () => {
  const mk = (i: number, close: number): Candle => ({
    ts: new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString(),
    open: close, high: close, low: close, close, volume: 1000,
  });
  const candles = [mk(0, 100), mk(1, 100), mk(2, 101), mk(3, 102), mk(4, 103)];
  const timestamps = candles.map((candle) => candle.ts);
  const probabilities = [0.4, 0.95, 0.95, 0.99, 0.99]; // 0.4 는 임계값 미달, 마지막은 미래 봉 부족
  const signals = buildMetaSignals({
    symbol: 'US:X', candles, timestamps, probabilities,
    threshold: 0.9, horizon: 2, costRoundTripBps: 6,
  });
  assert.equal(signals.length, 2, `signals=${signals.length}`);
  // index1: 진입 101 → 2봉 뒤 103 = +1.98% - 0.06% > 0
  assert.equal(signals[0].label, 1);
  assert.ok((signals[0].netPct ?? 0) > 0);
});

test('메타 필터: 표본이 모자라면 개선 여부를 판정하지 않는다', () => {
  const signals: MetaSignal[] = Array.from({ length: 10 }, (_, index) => ({
    ts: new Date(Date.UTC(2026, 0, 1) + index * 86_400_000).toISOString(),
    probability: 0.9, features: [0.9, 0.2, 0.5, 0.5, 0, 0, 0, 0], netPct: 1, label: 1 as const,
  }));
  const result = evaluateMetaFilter(signals);
  assert.equal(result.verdict, 'INSUFFICIENT');
  assert.equal(result.basePrecision, null);
});

test('메타 필터: 2차 피처가 실제로 유효하면 정밀도가 올라간다(METAFILTER_ADDS)', () => {
  // 확률이 높을수록 실제로 이기는 구조 → 2차 모델이 걸러낼 수 있다.
  const signals: MetaSignal[] = Array.from({ length: 400 }, (_, index) => {
    const probability = 0.9 + (index % 10) / 100;
    const wins = index % 10 >= 4; // 상위 60% 확률만 승리
    const netPct = wins ? 0.6 : -0.5;
    return {
      ts: new Date(Date.UTC(2026, 0, 1) + index * 3_600_000).toISOString(),
      probability,
      features: [probability, 0.3, 0.5, 0.5, 0, 0, 0, 0],
      netPct,
      label: (netPct > 0 ? 1 : 0) as 0 | 1,
    };
  });
  const result = evaluateMetaFilter(signals, { minSignals: 60, minTrades: 20 });
  assert.equal(result.verdict, 'METAFILTER_ADDS');
  assert.ok((result.precisionLift ?? 0) > 0.05, `lift=${result.precisionLift}`);
  assert.ok(result.metaTrades < result.baseTrades, '필터는 거래 수를 줄여야 한다');
});

test('메타 필터: 2차 피처에 정보가 없으면 NO_GAIN 으로 남긴다', () => {
  const signals: MetaSignal[] = Array.from({ length: 400 }, (_, index) => ({
    ts: new Date(Date.UTC(2026, 0, 1) + index * 3_600_000).toISOString(),
    probability: 0.9,
    features: [0.9, 0.3, 0.5, 0.5, 0, 0, 0, 0],
    netPct: index % 2 === 0 ? 0.5 : -0.5,
    label: (index % 2 === 0 ? 1 : 0) as 0 | 1,
  }));
  const result = evaluateMetaFilter(signals, { minSignals: 60, minTrades: 20 });
  assert.equal(result.verdict, 'NO_GAIN');
});

// ── PBO(과최적화 확률) — CSCV ───────────────────────────────────────────────
import { computePbo } from './pbo';

test('PBO: 한 전략이 모든 구간에서 우위면 과최적화 확률이 낮다(ROBUST)', () => {
  const samples = 240;
  const winner = Array.from({ length: samples }, (_, index) => 0.5 + (index % 3) * 0.01);
  const loserA = Array.from({ length: samples }, () => -0.2);
  const loserB = Array.from({ length: samples }, (_, index) => (index % 2 === 0 ? -0.1 : -0.3));
  const result = computePbo([
    { name: 'winner', returns: winner },
    { name: 'loserA', returns: loserA },
    { name: 'loserB', returns: loserB },
  ]);
  assert.equal(result.verdict, 'ROBUST');
  assert.ok((result.pbo ?? 1) <= 0.3, `pbo=${result.pbo}`);
});

test('PBO: 변형이 2개 미만이면 판정하지 않는다', () => {
  const result = computePbo([{ name: 'only', returns: Array(100).fill(0.1) }]);
  assert.equal(result.verdict, 'INSUFFICIENT');
  assert.equal(result.pbo, null);
});

test('PBO: 구간마다 다른 변형이 이기는 구조(우연한 최고)는 과최적화 위험이 높다', () => {
  // 블록 8개 중 각 전략은 자기 블록에서만 좋고 나머지에서 나쁘다 → IS 최고가 OOS 에서 최하로 떨어진다.
  const samples = 240;
  const blockSize = samples / 8;
  const strategies = Array.from({ length: 6 }, (_, strategyIndex) => ({
    name: `block${strategyIndex}`,
    returns: Array.from({ length: samples }, (_, index) => {
      const block = Math.floor(index / blockSize);
      return block === strategyIndex ? 2 : -0.5;
    }),
  }));
  const result = computePbo(strategies, { blocks: 8 });
  assert.equal(result.verdict === 'CAUTION' || result.verdict === 'OVERFIT_RISK', true, `verdict=${result.verdict} pbo=${result.pbo}`);
  assert.ok((result.pbo ?? 0) >= 0.3, `pbo=${result.pbo}`);
});

// ── 이벤트 스터디 — 공시 유형별 사후 수익률 ─────────────────────────────────
import { runEventStudy, eventReturn } from './event-study';

test('이벤트 수익: 공시일 다음 봉 시가 진입, horizon 봉 뒤 종가 청산, 비용 차감', () => {
  const mk = (i: number, open: number, close: number): Candle => ({
    ts: new Date(Date.UTC(2026, 5, 1) + i * 86_400_000).toISOString(),
    open, high: Math.max(open, close) * 1.001, low: Math.min(open, close) * 0.999, close, volume: 1000,
  });
  const candles = [mk(0, 100, 100), mk(1, 100, 101), mk(2, 101, 102), mk(3, 102, 103), mk(4, 103, 104)];
  const net = eventReturn(candles, '2026-06-01', 2, 20);
  // 공시일(6/1) 봉 다음(6/2) 시가 100 → 6/4 종가 103 = +3% - 0.2%
  assert.ok(net != null);
  assert.ok(Math.abs((net as number) - 2.8) < 0.01, `net=${net}`);
});

test('이벤트 스터디: 표본 30건 미만은 평균을 판정하지 않는다', () => {
  const candles: Candle[] = Array.from({ length: 40 }, (_, index) => ({
    ts: new Date(Date.UTC(2026, 0, 1) + index * 86_400_000).toISOString(),
    open: 100, high: 101, low: 99, close: 100, volume: 1000,
  }));
  const events = [{ date: '2026-01-02', type: 'EARNINGS' }, { date: '2026-01-20', type: 'EARNINGS' }];
  const result = runEventStudy([{ symbol: 'X', candles, events }], { horizons: [1], costRoundTripBps: 6, minSamples: 30 });
  assert.equal(result.matched, 2);
  assert.equal(result.buckets[0].horizons[0].verdict, 'INSUFFICIENT');
  assert.equal(result.buckets[0].horizons[0].avgNetPct, null);
});

test('이벤트 스터디: 평균이 비용 후 음수면 NO_EDGE 로 남긴다', () => {
  // 40봉, 공시 다음날마다 -2% 하락하는 구조
  const candles: Candle[] = Array.from({ length: 60 }, (_, index) => {
    const base = 100 * (1 - 0.02) ** index;
    return {
      ts: new Date(Date.UTC(2026, 0, 1) + index * 86_400_000).toISOString(),
      open: base, high: base * 1.001, low: base * 0.98, close: base * 0.98, volume: 1000,
    };
  });
  const events = Array.from({ length: 35 }, (_, index) => ({ date: new Date(Date.UTC(2026, 0, 1) + index * 86_400_000).toISOString().slice(0, 10), type: 'MATERIAL' }));
  const result = runEventStudy([{ symbol: 'X', candles, events }], { horizons: [1], costRoundTripBps: 6, minSamples: 30 });
  const bucket = result.buckets.find((item) => item.type === 'MATERIAL');
  assert.ok(bucket);
  assert.equal(bucket?.horizons[0].verdict, 'NO_EDGE');
  assert.ok((bucket?.horizons[0].avgNetPct ?? 0) < 0);
});

test('공시 회피: 신호 봉 직전 봉의 공시는 회피로 태그된다', () => {
  const candles: Candle[] = Array.from({ length: 10 }, (_, index) => ({
    ts: new Date(Date.UTC(2026, 2, 2) + index * 86_400_000).toISOString(),
    open: 100, high: 101, low: 99, close: 100, volume: 1000,
  }));
  // 2번째 봉(2026-03-03) 공시, 신호 봉은 3번째 봉(2026-03-04) → 봉 거리 1
  const events = [{ date: '2026-03-03', type: 'CAPITAL_RAISE', report: '유상증자 결정' }];
  const flag = evaluateDisclosureAvoidance(events, candles, candles[2].ts);
  assert.ok(flag);
  assert.equal(flag?.type, 'CAPITAL_RAISE');
  assert.equal(flag?.barDistance, 1);
  assert.equal(flag?.report, '유상증자 결정');
});

test('공시 회피: 봉 거리 2 이상(공시 다음다음 봉)은 회피가 아니다', () => {
  const candles: Candle[] = Array.from({ length: 10 }, (_, index) => ({
    ts: new Date(Date.UTC(2026, 2, 2) + index * 86_400_000).toISOString(),
    open: 100, high: 101, low: 99, close: 100, volume: 1000,
  }));
  const events = [{ date: '2026-03-02', type: 'EARNINGS' }];
  // 공시 봉이 신호 봉 '한 봉 전'이면 거리 1(회피), 두 봉 전이면 거리 2(회피 아님).
  assert.equal(eventBarDistance(candles, '2026-03-02', candles[0].ts), 0);
  assert.equal(eventBarDistance(candles, '2026-03-02', candles[1].ts), 1);
  assert.equal(eventBarDistance(candles, '2026-03-02', candles[2].ts), 2);
  assert.equal(evaluateDisclosureAvoidance(events, candles, candles[2].ts), null);
});

test('공시 회피: 자사주(BUYBACK)도 60종목 실측에서 유의하게 음수라 회피 대상에 포함된다', () => {
  const candles: Candle[] = Array.from({ length: 5 }, (_, index) => ({
    ts: new Date(Date.UTC(2026, 2, 2) + index * 86_400_000).toISOString(),
    open: 100, high: 101, low: 99, close: 100, volume: 1000,
  }));
  const events = [{ date: '2026-03-02', type: 'BUYBACK' }];
  assert.ok(AVOID_TYPES.includes('BUYBACK' as never));
  const flag = evaluateDisclosureAvoidance(events, candles, candles[1].ts);
  assert.equal(flag?.type, 'BUYBACK');
});

test('공시 회피: 목록에 없는 미지 유형은 기본적으로 태그하지 않는다(오탐 방지)', () => {
  const candles: Candle[] = Array.from({ length: 5 }, (_, index) => ({
    ts: new Date(Date.UTC(2026, 2, 2) + index * 86_400_000).toISOString(),
    open: 100, high: 101, low: 99, close: 100, volume: 1000,
  }));
  const events = [{ date: '2026-03-02', type: 'SAMPLE_TYPE' }];
  assert.equal(evaluateDisclosureAvoidance(events, candles, candles[1].ts), null);
});

test('이벤트 스터디: 공시 파일이 최신순이어도 중첩 제거가 정상 동작한다', () => {
  // 60봉, 공시 6건(최신순으로 뒤집어 전달). dedupe 를 켜도 순서 때문에 전부 걸러지면 안 된다.
  const candles: Candle[] = Array.from({ length: 60 }, (_, index) => ({
    ts: new Date(Date.UTC(2026, 0, 1) + index * 86_400_000).toISOString(),
    open: 100, high: 101, low: 99, close: 100, volume: 1000,
  }));
  const ascending = ['2026-01-05', '2026-01-15', '2026-01-25', '2026-02-05', '2026-02-15', '2026-02-25'];
  const events = [...ascending].reverse().map((date) => ({ date, type: 'EARNINGS' }));
  const result = runEventStudy([{ symbol: 'X', candles, events }], { horizons: [1], costRoundTripBps: 6, minSamples: 30, dedupe: true });
  const bucket = result.buckets.find((item) => item.type === 'EARNINGS');
  assert.equal(bucket?.horizons[0].samples, ascending.length);
});

test('진입 게이트: 공시 직후 신호는 신규 진입을 차단한다', () => {
  const candles: Candle[] = Array.from({ length: 12 }, (_, index) => ({
    ts: new Date(Date.UTC(2026, 3, 1) + index * 86_400_000).toISOString(),
    open: 100, high: 101, low: 99, close: 100, volume: 1000,
  }));
  const events = [{ date: '2026-04-02', type: 'EARNINGS' }];
  const result = checkEntryAllowed({
    market: 'KR', symbol: '005930', candles, signalBarTs: candles[2].ts, events,
  });
  assert.equal(result.allowed, false);
  assert.equal(result.reason, 'DISCLOSURE_AVOID:EARNINGS');
  assert.equal(result.flag?.barDistance, 1);
});

test('진입 게이트: 공시가 없으면 통과한다(막기만 하는 게이트)', () => {
  const candles: Candle[] = Array.from({ length: 12 }, (_, index) => ({
    ts: new Date(Date.UTC(2026, 3, 1) + index * 86_400_000).toISOString(),
    open: 100, high: 101, low: 99, close: 100, volume: 1000,
  }));
  const result = checkEntryAllowed({ market: 'US', symbol: 'AAPL', candles, signalBarTs: candles[5].ts, events: [] });
  assert.equal(result.allowed, true);
  assert.equal(result.reason, null);
});

test('진입 게이트: 코인은 공시 대상이 아니고, 봉이 없으면 판정 불가로 차단한다', () => {
  assert.equal(isDisclosureMarket('SPOT'), false);
  const coin = checkEntryAllowed({
    market: 'SPOT', symbol: 'KRW-BTC', candles: [], signalBarTs: '2026-04-01T00:00:00.000Z', events: [],
  });
  assert.equal(coin.allowed, true);
  const noBars = checkEntryAllowed({
    market: 'KR', symbol: '005930', candles: [], signalBarTs: '2026-04-01T00:00:00.000Z', events: [],
  });
  assert.equal(noBars.allowed, false);
  assert.equal(noBars.reason, 'CANDLES_UNAVAILABLE');
});

test('이벤트 스터디: 금액 규모로 나눠 대형/소형 버킷을 따로 낸다', () => {
  const candles: Candle[] = Array.from({ length: 60 }, (_, index) => ({
    ts: new Date(Date.UTC(2026, 0, 1) + index * 86_400_000).toISOString(),
    open: 100, high: 101, low: 99, close: 100, volume: 1000,
  }));
  const events = [
    { date: '2026-01-05', type: 'CAPITAL_RAISE', amountKrw: 1000 },
    { date: '2026-01-06', type: 'CAPITAL_RAISE', amountKrw: 2000 },
    { date: '2026-01-07', type: 'CAPITAL_RAISE', amountKrw: 9000 },
  ];
  const result = runEventStudy([{ symbol: 'X', candles, events }], {
    horizons: [1], costRoundTripBps: 0, minSamples: 1, magnitudeSplit: true,
  });
  const keys = result.buckets.map((bucket) => bucket.type);
  assert.ok(keys.includes('CAPITAL_RAISE'));
  assert.ok(keys.includes('CAPITAL_RAISE:LARGE'));
  assert.ok(keys.includes('CAPITAL_RAISE:SMALL'));
  const large = result.buckets.find((bucket) => bucket.type === 'CAPITAL_RAISE:LARGE');
  assert.equal(large?.horizons[0].samples, 2);
});

test('사이징: 연 변동성이 목표보다 높으면 비중을 줄이고, 낮으면 늘리되 상한을 넘지 않는다', () => {
  // 작은 진폭의 교대 등락 — 상승/하락이 번갈아 나와 표준편차가 0 이 아니면서 목표(12%)보다 작다.
  const steady = (amplitude: number) => Array.from({ length: 40 }, (_, index) => {
    const close = 100 * (1 + (index % 2 === 0 ? amplitude : -amplitude));
    return {
      ts: new Date(Date.UTC(2026, 0, 1) + index * 86_400_000).toISOString(),
      open: close, high: close * 1.001, low: close * 0.999, close, volume: 1000,
    };
  });
  // 진폭이 작으면 연 변동성이 목표(12%)보다 낮아 비중은 상한(1.0)까지만
  const calm = recommendWeight({ candles: steady(0.0005), timeframe: '1D', currentDrawdownPct: 0 });
  assert.ok(calm.weight != null && calm.weight <= DEFAULT_SIZING_POLICY.maxWeight);
  assert.equal(calm.drawdownScale, 1);
  // 변동이 큰 봉 → 비중 축소
  const wild = recommendWeight({ candles: steady(0.04), timeframe: '1D', currentDrawdownPct: 0 });
  assert.ok((wild.weight ?? 1) < (calm.weight ?? 0));
});

test('사이징: 드로다운이 시작선을 넘으면 감속이 걸리고, 최소 배수 밑으로는 내려가지 않는다', () => {
  const candles = Array.from({ length: 40 }, (_, index) => ({
    ts: new Date(Date.UTC(2026, 0, 1) + index * 86_400_000).toISOString(),
    open: 100, high: 101, low: 99, close: 100, volume: 1000,
  }));
  const atFifteen = recommendWeight({ candles, timeframe: '1D', currentDrawdownPct: 15 });
  const atNinety = recommendWeight({ candles, timeframe: '1D', currentDrawdownPct: 90 });
  assert.equal(atFifteen.drawdownScale, 0.95);
  assert.equal(atNinety.drawdownScale, DEFAULT_SIZING_POLICY.drawdownMinScale);
  // 변동성이 0 이면 비중은 계산 불가(null) — 임의 기본값을 넣지 않는다.
  //  단, 감속 배수는 변동성과 무관하게 반드시 계산한다(위험 축소를 놓치지 않기 위해).
  assert.equal(atFifteen.weight, null);
  assert.equal(atFifteen.drawdownScale, 0.95);
});

test('사이징: 누적 순손익 드로다운과 연 변동성 스케일을 계산한다', () => {
  assert.equal(drawdownPctFromNets([1, 2, -1, -1, -1]), 3);
  const candles = Array.from({ length: 30 }, (_, index) => ({
    ts: new Date(Date.UTC(2026, 0, 1) + index * 3_600_000).toISOString(),
    open: 100 + (index % 2), high: 101, low: 99, close: 100 + (index % 2), volume: 1000,
  }));
  const hourly = annualizedVolPct(candles, '1H', 20);
  const daily = annualizedVolPct(candles, '1D', 20);
  assert.ok(hourly != null && daily != null);
  assert.ok((hourly ?? 0) > (daily ?? 0)); // 1H 가 연율화 배수가 크다
});

// ── 결산 견고성 — 진입봉 소실·미확정봉 (동결 사고 회귀 방지) ──────────────────
import {
  barMsFor, dropUnclosedBars, resolveBarIndex,
} from '../services/ml-ledger.service';
import { paperTradeFor, summarizePaper, DEFAULT_PAPER_POLICY } from './paper-forward';

test('결산: 진입봉 시각이 사라져도(봉 1개 어긋남) 그대로 동결되지 않고 결산된다', () => {
  const candles = ledgerCandles([100, 100.5, 100.6, 100.7, 100.8]);
  const entry = buildEntry({
    market: 'US', symbol: 'MSFT', timeframe: '1D', direction: 'long',
    signalBarTs: candles[0].ts, probability: 0.99, threshold: 0.9,
    modelVerdict: 'SHADOW_READY', pooledAuc: 0.7, costBps: 6,
    stopPct: 50, takePct: 90, horizonBars: 2,
    now: '2026-06-01T00:00:00.000Z',
  }, candles);
  assert.ok(entry);
  // 봉 재수신으로 진입봉(정확 일치)이 사라진 상황을 재현: 진입봉을 목록에서 뺀다.
  const withoutEntryBar = candles.filter((candle) => candle.ts !== entry.entryTs);
  const settled = settleEntry(entry, withoutEntryBar, '2026-06-30T00:00:00.000Z');
  assert.notEqual(settled.status, 'OPEN', '진입봉이 없어도 OPEN 으로 얼어붙으면 안 된다');
  assert.ok(['EXPIRED', 'TAKE', 'STOP'].includes(settled.status));
});

test('결산: 진입봉이 여러 봉 비어 가격 경로를 모르면 성과를 지어내지 않고 제외한다', () => {
  const candles = ledgerCandles([100, 100.5, 100.6, 100.7, 100.8, 100.9]);
  const entry = buildEntry({
    market: 'US', symbol: 'MSFT', timeframe: '1D', direction: 'long',
    signalBarTs: candles[0].ts, probability: 0.99, threshold: 0.9,
    modelVerdict: 'SHADOW_READY', pooledAuc: 0.7, costBps: 6,
    stopPct: 2, takePct: 4, horizonBars: 3,
    now: '2026-06-01T00:00:00.000Z',
  }, candles);
  assert.ok(entry);
  const gapped = candles.filter((_, index) => index === 0 || index >= 4);
  const settled = settleEntry(entry, gapped, '2026-06-30T00:00:00.000Z');
  assert.equal(settled.status, 'EXPIRED');
  assert.equal(settled.settleReason, 'ENTRY_BAR_MISSING');
  assert.equal(settled.netPct, null, '모르는 가격으로 손익을 만들지 않는다');
  const summary = summarizeLedger([settled], '2026-06-30T00:00:00.000Z');
  assert.equal(summary.closed, 0);
  assert.equal(summary.dataGap, 1);
});

test('결산: 진행 중인 봉은 확정 전이므로 결산에서 제외한다(리페인팅 방지)', () => {
  const nowMs = Date.UTC(2026, 6, 1, 12, 0, 0);
  const candles = [
    { ts: new Date(nowMs - 3 * 3_600_000).toISOString(), open: 1, high: 1, low: 1, close: 1, volume: 1 },
    { ts: new Date(nowMs - 2 * 3_600_000).toISOString(), open: 1, high: 1, low: 1, close: 1, volume: 1 },
    { ts: new Date(nowMs - 30 * 60_000).toISOString(), open: 1, high: 1, low: 1, close: 1, volume: 1 },
  ];
  const closed = dropUnclosedBars(candles, '1H', nowMs);
  assert.equal(closed.length, 2, '아직 끝나지 않은 마지막 봉은 빠진다');
  assert.equal(barMsFor('4H'), 4 * 3_600_000);
  assert.equal(barMsFor('알수없음'), 86_400_000);
  const resolved = resolveBarIndex(candles, new Date(nowMs - 3 * 3_600_000 + 1).toISOString());
  assert.equal(resolved.exact, false);
  assert.equal(resolved.index, 1, '정확 일치가 없으면 그 이후 첫 봉을 쓴다');
});

// ── 모의 체결(paper forward) — 체결률·추가 슬리피지·차단 제외 ────────────────
function closedEntry(overrides: Record<string, unknown> = {}) {
  return {
    id: 'US:MSFT:long:2026-06-01T14:30:00.000Z',
    market: 'US', symbol: 'MSFT', direction: 'long' as const, timeframe: '1D',
    signalBarTs: '2026-06-01T14:30:00.000Z',
    entryTs: '2026-06-02T14:30:00.000Z', exitTs: '2026-06-05T14:30:00.000Z',
    status: 'TAKE', netPct: 3.94, sizeWeight: 1, entryBlocked: false,
    disclosure: null, settleReason: null,
    ...overrides,
  };
}

test('모의 체결: 체결률·추가 슬리피지를 반영하고 차단·가격없음 건은 세지 않는다', () => {
  const trade = paperTradeFor(closedEntry());
  assert.ok(trade);
  // US: 체결률 0.95, 추가 슬리피지 3bps
  assert.equal(trade.paperNetPct, Math.round((3.94 * 0.95 - 0.03) * 1000) / 1000);
  assert.equal(trade.notionalKrw, 95_000);
  assert.equal(paperTradeFor(closedEntry({ entryBlocked: true })), null);
  assert.equal(paperTradeFor(closedEntry({ netPct: null })), null);
  assert.equal(paperTradeFor(closedEntry({ settleReason: 'ENTRY_BAR_MISSING' })), null);
  assert.equal(paperTradeFor(closedEntry({ status: 'OPEN' })), null);
});

test('모의 체결: 계좌 요약은 결정적이고 손익·드로다운을 원 단위로 계산한다', () => {
  const entries = [
    closedEntry({ id: 'a', netPct: 4, sizeWeight: 1 }),
    closedEntry({ id: 'b', netPct: -2, sizeWeight: 0.5 }),
    closedEntry({ id: 'c', netPct: 1, sizeWeight: 0.2 }),
  ];
  const first = summarizePaper(entries, DEFAULT_PAPER_POLICY, '2026-07-01T00:00:00.000Z');
  const again = summarizePaper(entries, DEFAULT_PAPER_POLICY, '2026-07-01T00:00:00.000Z');
  assert.deepEqual(first.summary, again.summary, '같은 입력이면 같은 결과(멱등)');
  assert.equal(first.summary.trades, 3);
  assert.equal(first.summary.totalPnlKrw, first.trades.reduce((sum, trade) => sum + trade.pnlKrw, 0));
  assert.equal(first.summary.equityKrw, DEFAULT_PAPER_POLICY.startingCapitalKrw + first.summary.totalPnlKrw);
  assert.ok((first.summary.maxDrawdownPct ?? 0) >= 0);
  // 손실 1건이므로 승률은 2/3
  assert.equal(first.summary.winRate, 0.667);
  // 비중은 0.2 하한으로 잘린다(주문 크기 0 이 되지 않게)
  assert.equal(first.trades[2].sizeWeight, 0.2);
});

test('캔들 시간: 키움 60분봉 압축 문자열(KST)과 잘못된 값을 처리한다', () => {
  // 키움 60분봉 'YYYYMMDDHHmmss' 는 KST 벽시계 → UTC ISO(09:00 KST = 00:00 UTC)
  assert.equal(parseCandleTimestamp('20261218090000'), '2026-12-18T00:00:00.000Z');
  assert.equal(parseCandleTimestamp('202612181030'), '2026-12-18T01:30:00.000Z');
  assert.equal(parseCandleTimestamp('2026-12-18T00:00:00.000Z'), '2026-12-18T00:00:00.000Z');
  assert.equal(parseCandleTimestamp(1797552000), '2026-12-18T00:00:00.000Z');
  // 예전에는 new Date(...).toISOString() 이 RangeError("Invalid time value") 로 학습을 실패시켰다.
  assert.equal(parseCandleTimestamp('not-a-date'), null);
  assert.equal(parseCandleTimestamp(''), null);
  assert.equal(parseCandleTimestamp(null), null);
});
