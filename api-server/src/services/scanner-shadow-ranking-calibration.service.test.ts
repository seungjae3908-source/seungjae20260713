import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  clearScannerShadowRankingCalibrationCache,
  computeScannerShadowRankingCalibration,
  dedupeShadowCalibrationSamples,
  deriveScannerShadowRankingCalibration,
  loadScannerShadowRankingCalibration,
  scannerShadowQualityBand,
  shadowBandAdjustment,
  shadowKstSessionBand,
  shadowVolumeBand,
  stableContextAdjustment,
  type ShadowCalibrationSample,
} from './scanner-shadow-ranking-calibration.service';

function make(lane: string, qualityScore: number, netPct: number, count: number): ShadowCalibrationSample[] {
  return Array.from({ length: count }, () => ({ lane, qualityScore, netPct }));
}

test('품질점수 구간 키는 0-19/20-39/40-59/60-79/80-100 로 나뉜다', () => {
  assert.equal(scannerShadowQualityBand(0), '0-19');
  assert.equal(scannerShadowQualityBand(19.9), '0-19');
  assert.equal(scannerShadowQualityBand(20), '20-39');
  assert.equal(scannerShadowQualityBand(60), '60-79');
  assert.equal(scannerShadowQualityBand(80), '80-100');
  assert.equal(scannerShadowQualityBand(null), null);
});

test('구간 보정: 표본 30건 미만은 0, 승률·순손익에 따라 ±보정한다', () => {
  assert.equal(shadowBandAdjustment(make('KR', 70, 0.5, 29)), 0);
  assert.equal(shadowBandAdjustment(make('US', 30, 1.2, 30)), 6);
  assert.equal(shadowBandAdjustment(make('FUTURES', 70, 0.05, 40)), 4);
  assert.equal(shadowBandAdjustment(make('SPOT', 90, -0.7, 30)), -6);
  assert.equal(shadowBandAdjustment(make('FUTURES', 30, -0.1, 40)), -4);
  const neutral = [
    ...Array.from({ length: 20 }, () => ({ lane: 'FUTURES', qualityScore: 60, netPct: 0.1 })),
    ...Array.from({ length: 20 }, () => ({ lane: 'FUTURES', qualityScore: 60, netPct: -0.15 })),
  ];
  assert.equal(shadowBandAdjustment(neutral), 0);
});

test('시장별 표본이 부족한 구간은 전 시장 통계로 대체한다', () => {
  const samples: ShadowCalibrationSample[] = [
    ...make('US', 30, 1.2, 30),
    ...make('US', 25, 1.1, 30),
    ...make('KR', 75, -0.1, 5), // KR 표본 부족 → 전 시장(60-79) 값으로 대체
    ...make('FUTURES', 70, 0.05, 40),
  ];
  const calibration = deriveScannerShadowRankingCalibration(samples, Date.parse('2026-12-20T08:00:00Z'));
  assert.equal(calibration.globalBands['20-39'], 6);
  assert.equal(calibration.globalBands['60-79'], 4);
  assert.equal(calibration.lanes.US.bands['20-39'], 6);
  assert.equal(calibration.lanes.KR.bands['60-79'], 4);
  assert.equal(calibration.lanes.KR.samples, 5);
  assert.equal(calibration.sampleCount, 105);
});

test('labels.jsonl 과 candidates.jsonl 을 조인해 보정값을 계산하고 10분 캐시한다', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'scanner-shadow-cal-'));
  try {
    const candidates = [
      ...Array.from({ length: 30 }, (_, i) => JSON.stringify({ id: `us-${i}`, lane: 'US', qualityScore: 30 })),
      ...Array.from({ length: 30 }, (_, i) => JSON.stringify({ id: `fut-${i}`, lane: 'FUTURES', qualityScore: 70 })),
      JSON.stringify({ id: 'pending-1', lane: 'US', qualityScore: 30 }),
    ].join('\n');
    const labels = [
      ...Array.from({ length: 30 }, (_, i) => JSON.stringify({ id: `us-${i}`, outcome: 'TAKE', netPct: 1.2 })),
      ...Array.from({ length: 30 }, (_, i) => JSON.stringify({ id: `fut-${i}`, outcome: i < 20 ? 'TIMEOUT' : 'STOP', netPct: i < 20 ? 0.05 : -0.05 })),
      JSON.stringify({ id: 'pending-1', outcome: 'PENDING', netPct: null }),
    ].join('\n');
    await writeFile(path.join(dir, 'candidates.jsonl'), `${candidates}\n`, 'utf8');
    await writeFile(path.join(dir, 'labels.jsonl'), `${labels}\n`, 'utf8');
    clearScannerShadowRankingCalibrationCache();
    const first = await loadScannerShadowRankingCalibration({ dir, nowMs: 1_000, ttlMs: 600_000 });
    const second = await loadScannerShadowRankingCalibration({ dir, nowMs: 2_000, ttlMs: 600_000 });
    assert.equal(first?.lanes.US.bands['20-39'], 6);
    assert.equal(first?.sampleCount, 60);
    assert.equal(second, first, 'TTL 내에는 캐시된 동일 객체를 반환');
    const recomputed = await computeScannerShadowRankingCalibration(dir, 3_000);
    assert.equal(recomputed?.lanes.FUTURES.bands['60-79'], 4);
  } finally {
    clearScannerShadowRankingCalibrationCache();
    await rm(dir, { recursive: true, force: true });
  }
});

test('TTL 이 지나도 이전 보정값을 즉시 반환하고 백그라운드에서 갱신한다', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'scanner-shadow-swr-'));
  try {
    const candidates = Array.from({ length: 30 }, (_, i) => JSON.stringify({ id: `us-${i}`, lane: 'US', qualityScore: 30 })).join('\n');
    const labels = Array.from({ length: 30 }, (_, i) => JSON.stringify({ id: `us-${i}`, outcome: 'TAKE', netPct: 1.2 })).join('\n');
    await writeFile(path.join(dir, 'candidates.jsonl'), `${candidates}\n`, 'utf8');
    await writeFile(path.join(dir, 'labels.jsonl'), `${labels}\n`, 'utf8');
    clearScannerShadowRankingCalibrationCache();
    const first = await loadScannerShadowRankingCalibration({ dir, nowMs: 1_000, ttlMs: 1_000 });
    assert.equal(first?.lanes.US.bands['20-39'], 6);
    // TTL 만료 후 첫 호출은 기다리지 않고 이전 값을 즉시 돌려주고 갱신을 백그라운드로 시작한다.
    const stale = await loadScannerShadowRankingCalibration({ dir, nowMs: 5_000, ttlMs: 1_000 });
    assert.equal(stale, first);
    // 백그라운드 갱신 결과를 기다리면 캐시가 새 시각으로 교체된다.
    const refreshed = await loadScannerShadowRankingCalibration({ dir, nowMs: 5_100, ttlMs: 1_000, force: true });
    assert.equal(refreshed?.sampleCount, 30);
  } finally {
    clearScannerShadowRankingCalibrationCache();
    await rm(dir, { recursive: true, force: true });
  }
});

test('학습 파일이 없으면 null 을 반환하고 스캔을 막지 않는다', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'scanner-shadow-empty-'));
  try {
    clearScannerShadowRankingCalibrationCache();
    const value = await loadScannerShadowRankingCalibration({ dir, nowMs: 1_000 });
    assert.equal(value, null);
  } finally {
    clearScannerShadowRankingCalibrationCache();
    await rm(dir, { recursive: true, force: true });
  }
});

test('같은 종목·시간봉·방향의 반복 관측은 결산 지평 안에서 하나의 표본으로 합친다', () => {
  const base = {
    lane: 'FUTURES', qualityScore: 70, symbol: 'SOLUSDT', timeframe: '4H', direction: 'LONG',
  };
  const hour = 3_600_000;
  const samples: ShadowCalibrationSample[] = [
    { ...base, netPct: 0.5, atMs: 1_000 },
    { ...base, netPct: 0.5, atMs: 1_000 + hour }, // 8시간 지평 안 → 제거
    { ...base, netPct: -0.2, atMs: 1_000 + 9 * hour }, // 지평 밖 → 독립 표본
    { ...base, lane: 'SPOT', netPct: 0.1, atMs: 1_000 }, // 다른 레인 → 독립
  ];
  const deduped = dedupeShadowCalibrationSamples(samples);
  assert.equal(deduped.length, 3);
  assert.deepEqual(deduped.map((item) => item.netPct), [0.5, 0.1, -0.2]);
});

test('상위 시간봉 정렬(htf) 보정: 역행 구간 손실이 앞/뒤 절반 내내 이어지면 페널티, 표본 부족 구간은 0으로 남긴다', () => {
  const baseMs = Date.parse('2026-12-19T00:00:00Z');
  const minute = 60_000;
  const samples = Array.from({ length: 60 }, (_, i) => ({
    lane: 'FUTURES', qualityScore: 70, netPct: -0.7, symbol: `S${i}`, timeframe: '4H', direction: 'LONG',
    atMs: baseMs + i * minute, volumeRatio: 1.5, htfScore: i < 55 ? -0.4 : 0.7,
  }));
  const calibration = deriveScannerShadowRankingCalibration(samples, baseMs);
  assert.equal(calibration.contextAdjustments.htfTimeframe?.['FUTURES:4H:<0'], -6);
  assert.equal(calibration.contextAdjustments.htfTimeframe?.['FUTURES:4H:>=0.5'], 0);
  assert.equal(calibration.contextAdjustments.htf?.['FUTURES:<0'], -6);
});

test('시간대·거래량 구간 키는 고정 경계를 쓴다', () => {
  assert.equal(shadowKstSessionBand(Date.parse('2026-12-19T21:00:00Z')), '06-12'); // 06:00 KST
  assert.equal(shadowKstSessionBand(Date.parse('2026-12-19T15:00:00Z')), '00-06'); // 00:00 KST
  assert.equal(shadowKstSessionBand(Date.parse('2026-12-19T03:00:00Z')), '12-18'); // 12:00 KST
  assert.equal(shadowKstSessionBand(Date.parse('2026-12-19T10:00:00Z')), '18-24'); // 19:00 KST
  assert.equal(shadowVolumeBand(0.49), '<0.5');
  assert.equal(shadowVolumeBand(0.6), '0.5-0.8');
  assert.equal(shadowVolumeBand(1.0), '0.8-1.2');
  assert.equal(shadowVolumeBand(1.2), '>=1.2');
  assert.equal(shadowVolumeBand(null), null);
});

test('컨텍스트 보정은 표본 50건 이상이고 앞/뒤 절반의 손익 부호가 같을 때만 적용한다', () => {
  const baseMs = Date.parse('2026-12-19T00:00:00Z'); // KST 09:00 → 06-12
  const minute = 60_000;
  const losing = Array.from({ length: 60 }, (_, i) => ({
    lane: 'FUTURES', qualityScore: 70, netPct: -0.7, symbol: `S${i}`, timeframe: '4H', direction: 'SHORT',
    atMs: baseMs + i * minute, volumeRatio: 1.5,
  }));
  const calibration = deriveScannerShadowRankingCalibration(losing, baseMs);
  assert.equal(calibration.contextAdjustments.timeframeDirection['FUTURES:4H:SHORT'], -6);
  assert.equal(calibration.contextAdjustments.volume['FUTURES:>=1.2'], -6);
  assert.equal(calibration.contextAdjustments.session['FUTURES:06-12'], -6);
  // 앞 절반은 이익, 뒤 절반은 손실 → 방향이 엇갈려 보정하지 않는다.
  const flipping = losing.map((sample, i) => ({ ...sample, netPct: i < 30 ? 0.6 : -0.7 }));
  assert.equal(stableContextAdjustment(flipping), 0);
  const tooFew = losing.slice(0, 49);
  assert.equal(stableContextAdjustment(tooFew), 0);
});
