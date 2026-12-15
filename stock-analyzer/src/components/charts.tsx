import { useEffect, useRef } from 'react';
import {
  createChart,
  ColorType,
  CrosshairMode,
  type IChartApi,
  type IPriceLine,
  LineStyle,
  type Time,
  type LineData,
  type CandlestickData,
  type HistogramData,
  type AutoscaleInfo,
} from 'lightweight-charts';
import type { Candle, IndicatorSeries } from '@/lib/api';

// Korean convention: 상승=빨강, 하락=파랑.
const UP = '#F04452';
const DOWN = '#3485FA';
// 화이트 테마 기준값. (앱 바탕이 밝으므로 흰 글자는 보이지 않는다)
const GRID = 'rgba(24,32,46,0.07)';
const TEXT = 'rgba(24,32,46,0.62)';

const baseOptions = {
  // TradingView 로고가 모바일 차트 왼쪽 아래에서 검은 글씨로 잘려 보이던 문제 제거.
  layout: { background: { type: ColorType.Solid, color: 'transparent' }, textColor: TEXT, fontSize: 11, attributionLogo: false },
  grid: { vertLines: { color: GRID }, horzLines: { color: GRID } },
  crosshair: { mode: CrosshairMode.Normal },
  rightPriceScale: { borderColor: GRID },
  timeScale: { borderColor: GRID, timeVisible: true, secondsVisible: false },
  handleScroll: true,
  handleScale: true,
};

function useResize(ref: React.RefObject<HTMLDivElement | null>, chartRef: React.RefObject<IChartApi | null>) {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      if (chartRef.current && el) chartRef.current.applyOptions({ width: el.clientWidth });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, chartRef]);
}

function lineData(candles: Candle[], series: (number | null)[]): LineData[] {
  const out: LineData[] = [];
  for (let i = 0; i < candles.length; i++) {
    const v = series[i];
    if (v !== null && v !== undefined) out.push({ time: candles[i].time as Time, value: v });
  }
  return out;
}

// Simple moving average computed directly from the real candle close series.
// When there are fewer bars than `period`, the leading positions are null so
// the line simply starts later (no fabricated points — requirement #12).
export function movingAverage(candles: Candle[], period: number): (number | null)[] {
  const out: (number | null)[] = [];
  let sum = 0;
  for (let i = 0; i < candles.length; i++) {
    sum += candles[i].close;
    if (i >= period) sum -= candles[i - period].close;
    out.push(i >= period - 1 ? sum / period : null);
  }
  return out;
}

export type MaPeriod = 5 | 20 | 60 | 120;

export const MA_CONFIG: { period: MaPeriod; color: string; label: string }[] = [
  { period: 5, color: '#ec4899', label: '5봉' },
  { period: 20, color: '#3b82f6', label: '20봉' },
  { period: 60, color: '#f59e0b', label: '60봉' },
  { period: 120, color: '#a855f7', label: '120봉' },
];

type BandSeries = { visible: boolean; series: ReturnType<IChartApi['addLineSeries']>; color: string };

type ChartSeriesRefs = {
  candle: ReturnType<IChartApi['addCandlestickSeries']>;
  volume: ReturnType<IChartApi['addHistogramSeries']>;
  mas: Partial<Record<MaPeriod, ReturnType<IChartApi['addLineSeries']>>>;
  bands: BandSeries[];
};

export type PriceLineSpec = {
  price: number;
  color: string;
  title: string;
  style?: 'solid' | 'dashed' | 'dotted';
};

/**
 * 캔들 차트.
 *
 * 이동·확대 규칙(요청 반영):
 * - 옆으로(시간축) 이동: 마우스 드래그 · 손가락 가로 드래그
 * - 확대/축소: 휠 · 두 손가락 핀치 — 시간축만 바뀐다
 * - 위아래(가격축)는 고정: autoScale 로 항상 캔들 범위에 맞춘다
 *
 * 차트 인스턴스는 한 번만 만들고 데이터만 갈아끼운다. (다시 만들면 사용자가 옮겨둔
 * 위치가 초기화되어 '차트가 안 움직이는' 것처럼 보이기 때문)
 */
const TIME_ZONE_FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function timeZoneParts(timeZone: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${timeZone}:${JSON.stringify(options)}`;
  let formatter = TIME_ZONE_FORMATTERS.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('ko-KR', { ...options, timeZone });
    TIME_ZONE_FORMATTERS.set(key, formatter);
  }
  return formatter;
}

function timeToDate(time: Time): Date | null {
  if (typeof time === 'number') {
    const ms = time * 1_000;
    return Number.isFinite(ms) ? new Date(ms) : null;
  }
  if (time && typeof time === 'object' && 'year' in time && 'month' in time && 'day' in time) {
    return new Date(Date.UTC(time.year, time.month - 1, time.day, 12));
  }
  return null;
}

/** 시장 시간대의 시:분 — 예: 18:05. */
function marketClock(time: Time, timeZone: string): string {
  const date = timeToDate(time);
  if (!date) return '';
  return timeZoneParts(timeZone, { hour: '2-digit', minute: '2-digit', hour12: false }).format(date);
}

/** 시장 시간대의 날짜 — 예: 12.14 */
function marketDay(time: Time, timeZone: string): string {
  const date = timeToDate(time);
  if (!date) return '';
  return timeZoneParts(timeZone, { month: '2-digit', day: '2-digit' }).format(date).replace(/\s/g, '');
}

export function PriceChart({
  candles,
  visibleMas,
  bollinger,
  showVolume = true,
  height = 300,
  resetKey,
  priceLines,
  dark = false,
  timeZone = 'Asia/Seoul',
  pricePrecision,
  visibleBars = 150,
}: {
  candles: Candle[];
  indicators?: IndicatorSeries;
  visibleMas?: MaPeriod[];
  /** 볼린저밴드(20, 2σ). 계산된 값만 그대로 그린다. */
  bollinger?: {
    upper: Array<{ time: number; value: number }>;
    middle: Array<{ time: number; value: number }>;
    lower: Array<{ time: number; value: number }>;
  };
  showVolume?: boolean;
  /** 차트 높이(px). 전체 화면 차트는 화면 높이에 맞춰 넘긴다. */
  height?: number;
  /** 이 값이 바뀌면 보이는 구간을 전체 캔들로 되돌린다(종목·시간봉 변경 시). */
  resetKey?: string;
  /** 손절가·목표가 등 회원 포지션 기준선. 서버가 준 값만 그린다. */
  priceLines?: readonly PriceLineSpec[];
  /** true면 다크 테마(기본은 화이트 테마). */
  dark?: boolean;
  /**
   * 시간축 라벨을 읽을 시장 시간대. lightweight-charts 기본값은 UTC 라서
   * 한국 18:00 봉이 09:00 으로 보이는 문제가 있었다. 시장 시간대로 표시한다.
   */
  timeZone?: string;
  /** 가격축 소수 자릿수. 원화는 0(230000.00 → 230,000), 달러·코인은 통화 단위에 맞춘다. */
  pricePrecision?: number;
  /**
   * 처음 보여줄 봉 수. 모든 봉을 화면 폭에 욱여넣으면 봉 폭이 1px 아래로 줄어
   * 캔들이 잘려 보인다. 최근 N봉만 보여주고 과거는 끌어서 본다(0 이하면 전체 맞춤).
   */
  visibleBars?: number;
}) {  const ref = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ChartSeriesRefs | null>(null);
  const resetKeyRef = useRef<string | null>(null);
  const prevCountRef = useRef(0);
  const priceLineRefs = useRef<IPriceLine[]>([]);
  useResize(ref, chartRef);

  // 높이 변경(전체 화면 전환)은 차트를 다시 만들지 않고 옵션만 바꾼다.
  useEffect(() => {
    chartRef.current?.applyOptions({ height });
  }, [height]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // 세로 고정 · 가로 이동/확대 전용 설정
    // - 휠/핀치 시 세로(가격축)가 움직이지 않는다. 가격축은 autoScale 로 항상 캔들 범위에 맞춘다.
    // - 확대는 아래 커스텀 핸들러가 '시간축(옆으로)'만 담당한다.
    // - 손가락 세로 드래그는 차트가 먹지 않고 페이지 스크롤로 넘긴다.
    const chart = createChart(el, {
      ...baseOptions,
      ...(dark ? {
        layout: { background: { type: ColorType.Solid, color: '#0b1018' }, textColor: 'rgba(203,213,225,0.72)', fontSize: 11, attributionLogo: false },
        grid: { vertLines: { color: 'rgba(148,163,184,0.10)' }, horzLines: { color: 'rgba(148,163,184,0.10)' } },
        rightPriceScale: { borderColor: 'rgba(148,163,184,0.22)', autoScale: true },
        timeScale: { borderColor: 'rgba(148,163,184,0.22)', timeVisible: true, secondsVisible: false },
      } : {}),
      width: el.clientWidth,
      height,
      rightPriceScale: { borderColor: dark ? 'rgba(148,163,184,0.22)' : GRID, autoScale: true },
      handleScroll: {
        mouseWheel: false,
        pressedMouseMove: true,
        horzTouchDrag: true,
        vertTouchDrag: false,
      },
      handleScale: {
        mouseWheel: false,
        pinch: false,
        axisPressedMouseMove: { time: true, price: false },
        axisDoubleClickReset: { time: true, price: false },
      },
    });
    chartRef.current = chart;
    // 세로 스크롤은 브라우저에 맡기고, 가로 제스처는 차트가 받는다.
    el.style.touchAction = 'pan-y';

    const clampSpacing = (value: number) => Math.min(80, Math.max(1.2, value));

    // 휠 = 옆으로만 확대/축소 (위아래 이동 없음). 브라우저 스크롤도 막는다.
    const onWheel = (event: WheelEvent) => {
      if (!chartRef.current) return;
      event.preventDefault();
      const scale = chartRef.current.timeScale();
      const current = scale.options().barSpacing;
      const step = event.deltaY < 0 ? 1.12 : 1 / 1.12;
      scale.applyOptions({ barSpacing: clampSpacing(current * step) });
    };
    el.addEventListener('wheel', onWheel, { passive: false });

    // 두 손가락 핀치 = 시간축만 확대/축소(세로 배율은 그대로).
    let pinchStartDistance = 0;
    let pinchStartSpacing = 0;
    const touchDistance = (touches: TouchList) => {
      const a = touches[0];
      const b = touches[1];
      if (!a || !b) return 0;
      return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    };
    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 2 || !chartRef.current) return;
      pinchStartDistance = touchDistance(event.touches);
      pinchStartSpacing = chartRef.current.timeScale().options().barSpacing;
    };
    const onTouchMove = (event: TouchEvent) => {
      if (event.touches.length !== 2 || !chartRef.current || pinchStartDistance <= 0) return;
      event.preventDefault();
      const ratio = touchDistance(event.touches) / pinchStartDistance;
      chartRef.current.timeScale().applyOptions({ barSpacing: clampSpacing(pinchStartSpacing * ratio) });
    };
    const onTouchEnd = () => { pinchStartDistance = 0; pinchStartSpacing = 0; };
    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    el.addEventListener('touchend', onTouchEnd, { passive: true });
    el.addEventListener('touchcancel', onTouchEnd, { passive: true });

    const candleSeries = chart.addCandlestickSeries({
      upColor: UP,
      downColor: DOWN,
      borderUpColor: UP,
      borderDownColor: DOWN,
      wickUpColor: UP,
      wickDownColor: DOWN,
    });
    const volSeries = chart.addHistogramSeries({ priceScaleId: 'vol', priceFormat: { type: 'volume' } });
    volSeries.priceScale().applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });

    const mas: ChartSeriesRefs['mas'] = {};
    for (const { period, color } of MA_CONFIG) {
      mas[period] = chart.addLineSeries({ color, lineWidth: 1, priceLineVisible: false, lastValueVisible: false, visible: false });
    }
    // 볼린저밴드 — 서버가 계산한 값만 그린다(캔들 수가 모자라면 선이 늦게 시작한다).
    const bands: BandSeries[] = [
      { visible: true, color: 'rgba(168,85,247,0.55)', series: chart.addLineSeries({ color: 'rgba(168,85,247,0.55)', lineWidth: 1, priceLineVisible: false, lastValueVisible: false, visible: false }) },
      { visible: true, color: 'rgba(255,255,255,0.22)', series: chart.addLineSeries({ color: 'rgba(255,255,255,0.22)', lineWidth: 1, priceLineVisible: false, lastValueVisible: false, visible: false }) },
      { visible: true, color: 'rgba(168,85,247,0.55)', series: chart.addLineSeries({ color: 'rgba(168,85,247,0.55)', lineWidth: 1, priceLineVisible: false, lastValueVisible: false, visible: false }) },
    ];

    seriesRef.current = { candle: candleSeries, volume: volSeries, mas, bands };

    return () => {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
      el.removeEventListener('touchcancel', onTouchEnd);
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
      resetKeyRef.current = null;
      prevCountRef.current = 0;
    };
    // 차트 인스턴스는 마운트 시 한 번만 만든다(높이·데이터는 아래 효과가 갱신).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 시간축 라벨을 시장 시간대로 표시한다. (기본 UTC면 한국 18:00 봉이 09:00 으로 보인다)
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    chart.applyOptions({
      localization: {
        locale: 'ko-KR',
        timeFormatter: (time: Time) => marketClock(time, timeZone),
      },
      timeScale: {
        tickMarkFormatter: (time: Time, tickMarkType: number) => (
          tickMarkType === 3 || tickMarkType === 4
            ? marketClock(time, timeZone)
            : marketDay(time, timeZone)
        ),
      },
    });
  }, [timeZone]);

  // 가격축 소수 자릿수 — 원화는 정수, 달러는 2자리, 코인은 통화 단위에 맞춘다.
  useEffect(() => {
    const series = seriesRef.current;
    if (!series || pricePrecision == null || !Number.isInteger(pricePrecision) || pricePrecision < 0 || pricePrecision > 8) return;
    series.candle.applyOptions({
      priceFormat: {
        type: 'price',
        precision: pricePrecision,
        minMove: Number((10 ** -pricePrecision).toFixed(pricePrecision)),
      },
    });
  }, [pricePrecision]);

  useEffect(() => {
    const series = seriesRef.current;
    const chart = chartRef.current;
    if (!series || !chart) return;

    series.candle.setData(
      candles.map((c): CandlestickData => ({
        time: c.time as Time,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
      })),
    );

    series.volume.setData(showVolume
      ? candles.map((c): HistogramData => ({
          time: c.time as Time,
          value: c.volume,
          color: c.close >= c.open ? 'rgba(34,197,94,0.4)' : 'rgba(239,68,68,0.4)',
        }))
      : []);
    series.volume.applyOptions({ visible: showVolume });

    const enabled = visibleMas ?? MA_CONFIG.map((m) => m.period);
    for (const { period } of MA_CONFIG) {
      const s = series.mas[period];
      if (!s) continue;
      const on = enabled.includes(period);
      s.applyOptions({ visible: on });
      s.setData(on ? lineData(candles, movingAverage(candles, period)) : []);
    }

    const bandPoints = bollinger
      ? [bollinger.upper, bollinger.middle, bollinger.lower]
      : null;
    series.bands.forEach((band, index) => {
      const points = bandPoints?.[index] ?? [];
      band.series.applyOptions({ visible: points.length > 0 });
      band.series.setData(points.map((p): LineData => ({ time: p.time as Time, value: p.value })));
    });

    // 종목·시간봉이 바뀌었거나 처음 데이터가 들어온 경우에만 전체 구간으로 맞춘다.
    // (갱신될 때마다 맞추면 사용자가 옮겨둔 위치가 계속 초기화된다)
    const key = resetKey ?? '';
    const firstData = prevCountRef.current === 0 && candles.length > 0;
    prevCountRef.current = candles.length;
    if (resetKeyRef.current !== key || firstData) {
      resetKeyRef.current = key;
      if (visibleBars > 0 && candles.length > visibleBars) {
        // 최근 N봉만 보이게 한다. 왼쪽 끝에 여유 1칸을 둬 마지막 봉이 붙지 않게 한다.
        chart.timeScale().setVisibleLogicalRange({
          from: candles.length - visibleBars,
          to: candles.length + 1,
        });
      } else {
        chart.timeScale().fitContent();
      }
    }
  }, [candles, visibleMas, bollinger, showVolume, resetKey]);

  // 손절가·목표가 기준선. 값이 바뀔 때만 기존 선을 지우고 다시 그린다.
  const priceLineSignature = (priceLines ?? [])
    .map((line) => `${line.price}:${line.color}:${line.title}:${line.style ?? 'dashed'}`)
    .join('|');
  useEffect(() => {
    const series = seriesRef.current;
    if (!series) return;
    for (const line of priceLineRefs.current) {
      try { series.candle.removePriceLine(line); } catch { /* 차트가 이미 교체됨 */ }
    }
    priceLineRefs.current = [];
    for (const spec of priceLines ?? []) {
      if (!Number.isFinite(spec.price) || spec.price <= 0) continue;
      const lineStyle = spec.style === 'solid'
        ? LineStyle.Solid
        : spec.style === 'dotted' ? LineStyle.Dotted : LineStyle.Dashed;
      priceLineRefs.current.push(series.candle.createPriceLine({
        price: spec.price,
        color: spec.color,
        lineWidth: 1,
        lineStyle,
        axisLabelVisible: true,
        title: spec.title,
      }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [priceLineSignature]);

  // 손절/목표가·지지/저항선이 캔들 범위 밖이면 선이 화면에 보이지 않는다.
  // 기준선까지 포함해 가격축을 잡되, "화면에 보이는 봉 범위(original)"를 기준으로 한다.
  // (전체 캔들 기준으로 고정하면 확대/축소해도 세로 배율이 그대로라 캔들이 납작해진다)
  useEffect(() => {
    const series = seriesRef.current;
    if (!series) return;
    const valid = (priceLines ?? []).filter((line) => Number.isFinite(line.price) && line.price > 0).map((line) => line.price);
    if (valid.length === 0 || candles.length === 0) {
      series.candle.applyOptions({ autoscaleInfoProvider: undefined });
      return;
    }
    series.candle.applyOptions({
      autoscaleInfoProvider: (original: () => AutoscaleInfo | null): AutoscaleInfo | null => {
        const base = original();
        if (!base || !base.priceRange) return base;
        const { minValue, maxValue } = base.priceRange;
        if (!Number.isFinite(minValue) || !Number.isFinite(maxValue)) return base;
        const span = maxValue - minValue || Math.abs(maxValue) * 0.01 || 1;
        // 보이는 봉 범위와 가까운 기준선만 포함한다(먼 선 하나 때문에 캔들이 줄어들지 않게).
        const near = valid.filter((price) => price >= minValue - span * 0.5 && price <= maxValue + span * 0.5);
        if (near.length === 0) return base;
        const lo = Math.min(minValue, ...near);
        const hi = Math.max(maxValue, ...near);
        const padding = (hi - lo) * 0.04 || hi * 0.01;
        return { ...base, priceRange: { minValue: lo - padding, maxValue: hi + padding } };
      },
    });
  }, [priceLineSignature, candles]);

  return <div ref={ref} className="w-full" style={{ height }} />;
}

export function RsiChart({
  candles,
  rsi,
  height = 110,
  resetKey,
}: {
  candles: Candle[];
  rsi: (number | null)[];
  height?: number;
  resetKey?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  useResize(ref, chartRef);

  useEffect(() => {
    chartRef.current?.applyOptions({ height });
  }, [height]);

  useEffect(() => {
    const el = ref.current;
    if (!el || candles.length === 0) return;
    const chart = createChart(el, {
      ...baseOptions,
      width: el.clientWidth,
      height,
      rightPriceScale: { borderColor: GRID, scaleMargins: { top: 0.1, bottom: 0.1 } },
    });
    chartRef.current = chart;
    const s = chart.addLineSeries({ color: '#3b82f6', lineWidth: 1, priceLineVisible: false });
    s.setData(lineData(candles, rsi));
    for (const level of [70, 30]) {
      const g = chart.addLineSeries({ color: GRID, lineWidth: 1, lineStyle: LineStyle.Dashed, priceLineVisible: false, lastValueVisible: false });
      g.setData(candles.map((c) => ({ time: c.time as Time, value: level })));
    }
    chart.timeScale().fitContent();
    return () => {
      chart.remove();
      chartRef.current = null;
    };
  }, [candles, rsi, height, resetKey]);

  return <div ref={ref} className="w-full" data-testid="rsi-chart" />;
}

export function ObvChart({
  candles,
  obv,
  height = 110,
  resetKey,
}: {
  candles: Candle[];
  obv: (number | null)[];
  height?: number;
  resetKey?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  useResize(ref, chartRef);

  useEffect(() => {
    chartRef.current?.applyOptions({ height });
  }, [height]);

  useEffect(() => {
    const el = ref.current;
    if (!el || candles.length === 0) return;
    const chart = createChart(el, {
      ...baseOptions,
      width: el.clientWidth,
      height,
      rightPriceScale: { borderColor: GRID, scaleMargins: { top: 0.12, bottom: 0.12 } },
      timeScale: { borderColor: GRID, timeVisible: true, secondsVisible: false },
    });
    chartRef.current = chart;
    const series = chart.addLineSeries({ color: '#8b5cf6', lineWidth: 1, priceLineVisible: false });
    series.setData(lineData(candles, obv));
    chart.timeScale().fitContent();
    return () => {
      chart.remove();
      chartRef.current = null;
    };
  }, [candles, obv, height, resetKey]);

  return <div ref={ref} className="w-full" data-testid="obv-chart" />;
}

export function MacdChart({
  candles,
  macd,
  height = 110,
  resetKey,
}: {
  candles: Candle[];
  macd: { macd: (number | null)[]; signal: (number | null)[]; hist: (number | null)[] };
  height?: number;
  resetKey?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  useResize(ref, chartRef);

  useEffect(() => {
    chartRef.current?.applyOptions({ height });
  }, [height]);

  useEffect(() => {
    const el = ref.current;
    if (!el || candles.length === 0) return;
    const chart = createChart(el, { ...baseOptions, width: el.clientWidth, height });
    chartRef.current = chart;

    const hist = chart.addHistogramSeries({ priceLineVisible: false });
    const histData: HistogramData[] = [];
    for (let i = 0; i < candles.length; i++) {
      const v = macd.hist[i];
      if (v !== null && v !== undefined)
        // 한국 관례: 상승(양수)=빨강, 하락(음수)=파랑.
        histData.push({ time: candles[i].time as Time, value: v, color: v >= 0 ? 'rgba(240,68,82,0.45)' : 'rgba(52,133,250,0.45)' });
    }
    hist.setData(histData);

    const macdLine = chart.addLineSeries({ color: '#3b82f6', lineWidth: 1, priceLineVisible: false, lastValueVisible: false });
    macdLine.setData(lineData(candles, macd.macd));
    const signalLine = chart.addLineSeries({ color: '#f59e0b', lineWidth: 1, priceLineVisible: false, lastValueVisible: false });
    signalLine.setData(lineData(candles, macd.signal));

    chart.timeScale().fitContent();
    return () => {
      chart.remove();
      chartRef.current = null;
    };
  }, [candles, macd, height, resetKey]);

  return <div ref={ref} className="w-full" data-testid="macd-chart" />;
}
