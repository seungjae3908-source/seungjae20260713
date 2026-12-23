import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  aggregateTimeframeVerdict,
  applyChartVerdictCalibration,
  higherTimeframeVerdict,
  TIMEFRAME_WEIGHTS,
  TIMEFRAME_VERDICT_LABELS,
  type TimeframeRow,
} from './timeframe-verdict.ts';
import type { ChartBoardSummary } from './chart-summary.ts';

function makeRow(key: TimeframeRow['key'], trend: '상승' | '하락' | '중립'): TimeframeRow {
  return {
    key,
    label: TIMEFRAME_VERDICT_LABELS[key],
    summary: { trend } as ChartBoardSummary,
    status: 'ok',
  };
}

describe('timeframe-verdict: 월봉(1M)', () => {
  it('월봉은 라벨·가중치 정의를 갖고 종합 판정 가중에는 넣지 않는다', () => {
    assert.equal(TIMEFRAME_VERDICT_LABELS['1M'], '월봉');
    assert.equal(TIMEFRAME_WEIGHTS['1M'], 8);
    // 1분~일봉 모두 상승, 월봉만 하락이어도 종합 판정은 1분~일봉 기준으로 상승 우위여야 한다.
    const rows: TimeframeRow[] = [
      makeRow('1m', '상승'), makeRow('5m', '상승'), makeRow('15m', '상승'), makeRow('30m', '상승'),
      makeRow('1H', '상승'), makeRow('4H', '상승'), makeRow('1D', '상승'), makeRow('1M', '하락'),
    ];
    const verdict = aggregateTimeframeVerdict(rows);
    assert.equal(verdict.verdict, '상승 우위');
    assert.equal(verdict.used, 7);
    assert.equal(verdict.total, 7);
    assert.equal(verdict.bearish, 0);
    // 방향 판정은 1H·4H·1D 만 사용한다(월봉 영향 없음).
    assert.equal(higherTimeframeVerdict(rows).score, 1);
  });
});

describe('timeframe-verdict: 합의도', () => {
  it('합의도는 중립 봉을 분모에서 빼고 방향이 있는 봉만으로 계산한다', () => {
    const rows: TimeframeRow[] = [
      makeRow('1m', '중립'), makeRow('5m', '중립'), makeRow('15m', '중립'), makeRow('30m', '중립'),
      makeRow('1H', '상승'), makeRow('4H', '상승'), makeRow('1D', '하락'),
    ];
    const verdict = aggregateTimeframeVerdict(rows);
    // 상승 2 · 하락 1 → 방향 합의도 2/3 = 67% (중립 4개를 포함하면 29%로 과소 평가됐다)
    assert.equal(verdict.agreementPercent, 67);
  });
});

describe('timeframe-verdict: 차트 학습 보정', () => {
  function dailyRow(trend: '상승' | '하락' | '중립', rsi14: number | null): TimeframeRow {
    return {
      key: '1D',
      label: TIMEFRAME_VERDICT_LABELS['1D'],
      summary: { trend, rsi14 } as ChartBoardSummary,
      status: 'ok',
    };
  }
  const calibration = {
    dimensions: [
      { dimension: 'trend', entries: [{ value: 'up', weight: 0.5 }, { value: 'down', weight: 1.2 }] },
      { dimension: 'rsiZone', entries: [{ value: 'neutral', weight: 0.5 }] },
    ],
  };

  it('일봉 추세·RSI 구간이 부진 요인과 일치하면 판정 점수에 가중을 곱하고 근거를 남긴다', () => {
    const rows: TimeframeRow[] = [
      makeRow('1m', '상승'), makeRow('1H', '상승'), makeRow('4H', '하락'), dailyRow('상승', 50),
    ];
    const base = aggregateTimeframeVerdict(rows);
    assert.equal(base.verdict, '상승 우위');
    const calibrated = applyChartVerdictCalibration(rows, base, calibration);
    // trend up(0.5) × rsiZone neutral(0.5) = 0.25 → 0.33 * 0.25 = 0.0833 → 혼조
    assert.equal(calibrated.score, Math.round(base.score * 0.25 * 10000) / 10000);
    assert.equal(calibrated.verdict, '혼조');
    assert.ok(calibrated.calibrationNote?.includes('차트 학습 보정'));
    assert.ok(calibrated.note.includes('차트 학습 보정'));
  });

  it('캘리브레이션이 없거나 일치하는 요인이 없으면 원래 판정을 그대로 돌려준다', () => {
    const rows: TimeframeRow[] = [makeRow('1H', '상승'), dailyRow('중립', 80)];
    const base = aggregateTimeframeVerdict(rows);
    assert.equal(applyChartVerdictCalibration(rows, base, null), base);
    assert.equal(applyChartVerdictCalibration(rows, base, { dimensions: [] }), base);
    const noMatch = applyChartVerdictCalibration(rows, base, {
      dimensions: [{ dimension: 'trend', entries: [{ value: 'up', weight: 0.5 }] }],
    });
    assert.equal(noMatch, base);
  });
});
