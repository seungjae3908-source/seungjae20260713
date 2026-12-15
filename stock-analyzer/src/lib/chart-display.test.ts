import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  chartDataStatus,
  chartDataStatusLabel,
  chartPricePrecision,
  formatAssetLabel,
  formatChartPercent,
  marketDisclaimer,
  type ChartDataStatus,
} from './chart-display.ts';
import type { UnifiedChartData } from './unified-chart-data.ts';

describe('chart-display: formatChartPercent', () => {
  it('양수는 + 부호와 함께 %로 표시', () => {
    assert.equal(formatChartPercent(1.234), '+1.23%');
  });

  it('음수는 - 부호와 함께 %로 표시', () => {
    assert.equal(formatChartPercent(-5.678), '-5.68%');
  });

  it('null/undefined/NaN은 - 반환', () => {
    assert.equal(formatChartPercent(null), '-');
    assert.equal(formatChartPercent(undefined), '-');
    assert.equal(formatChartPercent(NaN), '-');
  });
});

describe('chart-display: chartDataStatus', () => {
  const sampleData = (candles: number): UnifiedChartData => ({
    market: 'KR',
    symbol: '005930',
    timeframe: '1H',
    provider: 'yahoo',
    fetchedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    sourceUrl: '/api/stocks/005930/candles?tf=1H',
    normalization: {
      candles: Array.from({ length: candles }, (_, index) => ({
        time: 1_800_000_000 + index * 3_600,
        sourceTime: '2026-12-14T05:00:00.000Z',
        open: 100,
        high: 101,
        low: 99,
        close: 100,
        volume: 10,
        isClosed: true,
        closeStateSource: 'clock' as const,
      })),
      droppedRows: 0,
      duplicateRows: 0,
      futureRows: 0,
      discontinuities: [],
      warnings: [],
    },
  });

  it('첫 요청 로딩 중에는 데이터 부족이 아니라 확인 중으로 분류한다', () => {
    assert.equal(chartDataStatus(undefined, false, Date.now(), { loading: true }), 'loading');
    assert.equal(chartDataStatusLabel('loading'), '확인 중');
  });

  it('실패는 데이터 유무와 무관하게 연결 오류다', () => {
    assert.equal(chartDataStatus(sampleData(5), true, Date.now(), { loading: false }), 'unavailable');
    assert.equal(chartDataStatusLabel('unavailable'), '연결 오류');
  });

  it('실제로 봉이 2개 미만일 때만 데이터 부족이다', () => {
    assert.equal(chartDataStatus(sampleData(1), false), 'insufficient');
    assert.equal(chartDataStatus(undefined, false), 'insufficient');
    assert.equal(chartDataStatusLabel('insufficient'), '데이터 부족');
  });
});

describe('chart-display: chartPricePrecision', () => {
  it('원화는 정수 눈금(소수 0자리)', () => {
    assert.equal(chartPricePrecision('KR', 176_100), 0);
    assert.equal(chartPricePrecision('KR', null), 0);
  });

  it('미국 달러는 2자리, 1달러 미만은 4자리', () => {
    assert.equal(chartPricePrecision('US', 176.1), 2);
    assert.equal(chartPricePrecision('US', 0.9085), 4);
  });

  it('코인은 가격 크기에 따라 2~8자리', () => {
    assert.equal(chartPricePrecision('UPBIT', 46_826.8), 2);
    assert.equal(chartPricePrecision('BITGET', 12.3456), 4);
    assert.equal(chartPricePrecision('UPBIT', 0.5485), 4);
    assert.equal(chartPricePrecision('UPBIT', 0.036549), 6);
    assert.equal(chartPricePrecision('UPBIT', 0.00000123), 8);
  });
});

describe('chart-display: formatAssetLabel', () => {
  it('코인은 표시명과 심볼이 같은 자산이면 심볼 하나만 쓴다', () => {
    assert.equal(formatAssetLabel('FIGHT', 'FIGHTUSDT'), 'FIGHTUSDT');
    assert.equal(formatAssetLabel('XRP', 'KRW-XRP'), 'KRW-XRP');
    assert.equal(formatAssetLabel('BTC', 'BTCUSDT'), 'BTCUSDT');
  });

  it('주식은 회사명과 종목코드를 함께 남긴다', () => {
    assert.equal(formatAssetLabel('삼성전자', '005930'), '삼성전자 · 005930');
    assert.equal(formatAssetLabel('Apple', 'AAPL'), 'Apple · AAPL');
  });

  it('이름이 없으면 심볼, 심볼이 없으면 이름을 쓴다', () => {
    assert.equal(formatAssetLabel('', 'XRP'), 'XRP');
    assert.equal(formatAssetLabel('삼성전자', ''), '삼성전자');
  });
});

describe('chart-display: marketDisclaimer', () => {
  it('4시장 모두 공통 원칙 문구를 포함하고 시장별 특성을 덧붙인다', () => {
    for (const market of ['KR', 'US', 'UPBIT', 'BITGET'] as const) {
      const text = marketDisclaimer(market);
      assert.match(text, /수익을 보장하지 않고 주문 지시가 아닙니다/);
    }
    assert.match(marketDisclaimer('KR'), /국내주식/);
    assert.match(marketDisclaimer('US'), /미국주식/);
    assert.match(marketDisclaimer('UPBIT'), /코인 현물/);
    assert.match(marketDisclaimer('BITGET'), /코인 선물/);
  });
});
