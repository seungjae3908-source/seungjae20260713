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
  type LogicalRange,
  type SeriesMarker,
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
  layout: { background: { type: ColorType.Solid, color: 'transparent' }, textColor: TEXT, fontSize: 11, attributionLogo: false, fontFamily: "'Pretendard Variable', Pretendard, 'Noto Sans KR', sans-serif" },
  grid: { vertLines: { color: GRID }, horzLines: { color: GRID } },
  crosshair: { mode: CrosshairMode.Normal },
  rightPriceScale: { borderColor: GRID },
  timeScale: { borderColor: GRID, timeVisible: true, secondsVisible: false, rightOffset: 0 },
  handleScroll: true,
  handleScale: true,
};

function useResize(ref: React.RefObject<HTMLDivElement | null>, chartRef: React.RefObject<IChartApi | null>) {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let frame: number | null = null;
    const applyWidth = () => {
      const chart = chartRef.current;
      const width = el.clientWidth;
      if (!chart || width <= 0) return;
      chart.applyOptions({ width });
      // 폭만 바꾸면 lightweight-charts 는 봉 간격(barSpacing)을 그대로 둬 캔들이 왼쪽에만
      // 몰리고 오른쪽이 비어 보인다(실측: 창을 넓히거나 첫 렌더 폭이 0일 때). 현재 보이는
      // 논리 범위를 새 폭에 다시 적용해 봉 간격을 폭에 맞춰 재계산시킨다.
      if (frame != null) window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        const target = chartRef.current;
        if (!target) return;
        const range = target.timeScale().getVisibleLogicalRange();
        if (range && Number.isFinite(range.from) && Number.isFinite(range.to) && range.to > range.from) {
          target.timeScale().setVisibleLogicalRange(range);
        } else {
          target.timeScale().fitContent();
        }
      });
    };
    const ro = new ResizeObserver(applyWidth);
    ro.observe(el);
    applyWidth();
    return () => {
      ro.disconnect();
      if (frame != null) window.cancelAnimationFrame(frame);
    };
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

// 세로(가격축) 이동·확대는 막고 가로(시간축) 이동·확대만 허용한다.
// 손가락 세로 드래그는 차트가 먹지 않고 페이지로 넘긴다(touchAction: pan-y).
const HORIZONTAL_ONLY_SCROLL = {
  mouseWheel: false,
  pressedMouseMove: true,
  horzTouchDrag: true,
  vertTouchDrag: false,
} as const;

function horizontalOnlyInteraction() {
  return {
    handleScroll: { ...HORIZONTAL_ONLY_SCROLL },
    handleScale: {
      mouseWheel: false,
      pinch: false,
      axisPressedMouseMove: { time: true, price: false },
      axisDoubleClickReset: { time: true, price: false },
    },
  };
}

const clampBarSpacing = (value: number) => Math.min(80, Math.max(1.2, value));

/** 휠·두 손가락 핀치 = 시간축만 확대/축소. 세로 스크롤은 브라우저에 맡긴다. */
function attachHorizontalZoom(chart: IChartApi, el: HTMLElement): () => void {
  el.style.touchAction = 'pan-y';
  const onWheel = (event: WheelEvent) => {
    event.preventDefault();
    const scale = chart.timeScale();
    const current = scale.options().barSpacing;
    const step = event.deltaY < 0 ? 1.12 : 1 / 1.12;
    scale.applyOptions({ barSpacing: clampBarSpacing(current * step) });
  };
  el.addEventListener('wheel', onWheel, { passive: false });

  let pinchStartDistance = 0;
  let pinchStartSpacing = 0;
  const touchDistance = (touches: TouchList) => {
    const a = touches[0];
    const b = touches[1];
    if (!a || !b) return 0;
    return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
  };
  const onTouchStart = (event: TouchEvent) => {
    if (event.touches.length !== 2) return;
    pinchStartDistance = touchDistance(event.touches);
    pinchStartSpacing = chart.timeScale().options().barSpacing;
  };
  const onTouchMove = (event: TouchEvent) => {
    if (event.touches.length !== 2 || pinchStartDistance <= 0) return;
    event.preventDefault();
    const ratio = touchDistance(event.touches) / pinchStartDistance;
    chart.timeScale().applyOptions({ barSpacing: clampBarSpacing(pinchStartSpacing * ratio) });
  };
  const onTouchEnd = () => { pinchStartDistance = 0; pinchStartSpacing = 0; };
  el.addEventListener('touchstart', onTouchStart, { passive: true });
  el.addEventListener('touchmove', onTouchMove, { passive: false });
  el.addEventListener('touchend', onTouchEnd, { passive: true });
  el.addEventListener('touchcancel', onTouchEnd, { passive: true });

  return () => {
    el.removeEventListener('wheel', onWheel);
    el.removeEventListener('touchstart', onTouchStart);
    el.removeEventListener('touchmove', onTouchMove);
    el.removeEventListener('touchend', onTouchEnd);
    el.removeEventListener('touchcancel', onTouchEnd);
  };
}

// 가격축 최소 폭 — 메인 차트와 RSI·MACD·OBV 가 모두 같은 폭을 써야
// 가로(시간) 눈금이 위아래로 정확히 맞는다. (메인은 자동 폭이라 8px 어긋나던 문제 수정)
// 모바일에서 104px 가격축이 화면 오른쪽 1/4~1/3을 비워 차트가 좁아 보였다(실측 12/21).
// 숫자 라벨(예: 178800)이 들어갈 만큼만 남긴다.
const INDICATOR_AXIS_MIN_WIDTH = 68;

/** 메인·보조지표 차트가 같은 시장 시간대로 시간축 라벨을 그리게 한다(KST/ET 등). */
function applyMarketTimeZone(chart: IChartApi, timeZone: string) {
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
}

/**
 * OBV 눈금 표기 — 값이 수십억 단위라 그대로 쓰면 축 칸을 넘친다.
 * 소수 둘째 자리까지 + 단위(K/M/B/T)로 줄여 '00.00' 형태로 읽히게 한다.
 */
export function formatObvAxisValue(value: number): string {
  if (!Number.isFinite(value)) return '0.00';
  const abs = Math.abs(value);
  const sign = value < 0 ? '-' : '';
  if (abs >= 1e12) return `${sign}${(abs / 1e12).toFixed(2)}T`;
  if (abs >= 1e9) return `${sign}${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${sign}${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${sign}${(abs / 1e3).toFixed(2)}K`;
  return `${sign}${abs.toFixed(2)}`;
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
  /** 슈퍼트렌드·일목·돈치안·VWAP 등 캔들 위에 겹쳐 그리는 선(최대 12개) */
  overlayPool: Array<ReturnType<IChartApi['addLineSeries']>>;
};

/** 캔들 위에 겹쳐 그리는 보조지표 선 하나. 값이 null인 봉은 건너뛴다. */
export type ChartOverlay = {
  key: string;
  label?: string;
  color: string;
  lineWidth?: 1 | 2 | 3 | 4;
  dashed?: boolean;
  data: ReadonlyArray<number | null>;
};

export type PriceLineSpec = {
  price: number;
  color: string;
  title: string;
  style?: 'solid' | 'dashed' | 'dotted';
  /** false면 가격축 라벨을 그리지 않는다(가까운 선끼리 라벨 겹침 방지). */
  axisLabelVisible?: boolean;
};

/** 매매 마커 — 진입/추가/청산 시점을 캔들 위에 표시한다(실제 체결 기록만). */
export type PriceMarkerSpec = {
  time: number;
  position: 'aboveBar' | 'belowBar';
  color: string;
  shape: 'arrowUp' | 'arrowDown' | 'circle';
  text?: string;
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

/** 메인·보조지표 차트가 같은 종목·시간봉이면 같은 가로 범위를 보도록 맞춘다. */
const CHART_RANGE_EVENT = 'floor-chart-range';
const CHART_RANGE_REQUEST_EVENT = 'floor-chart-range-request';
function useChartRangeSync(
  chartRef: { current: IChartApi | null },
  resetKey: string | undefined,
  authority = false,
) {
  const applyingRef = useRef(false);
  const suppressTimerRef = useRef<number | null>(null);
  const keyRef = useRef(resetKey);
  keyRef.current = resetKey;
  // 프로그램으로 범위를 맞추는 동안에는 이 차트가 다시 범위 이벤트를 쏘지 않게 막는다.
  // (즉시 해제하면 lightweight-charts 가 다음 프레임에 쏘는 이벤트로 차트끼리 범위를 되돌리며
  //  시간축이 서로 어긋나던 문제를 막는다)
  const suppressEmit = () => {
    applyingRef.current = true;
    if (suppressTimerRef.current != null) window.clearTimeout(suppressTimerRef.current);
    suppressTimerRef.current = window.setTimeout(() => {
      applyingRef.current = false;
      suppressTimerRef.current = null;
    }, 200);
  };
  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ key?: string; from?: number; to?: number }>).detail;
      const chart = chartRef.current;
      if (!chart || !detail || !keyRef.current || detail.key !== keyRef.current) return;
      if (typeof detail.from !== 'number' || typeof detail.to !== 'number') return;
      suppressEmit();
      try { chart.timeScale().setVisibleLogicalRange({ from: detail.from, to: detail.to }); } catch { /* 무시 */ }
    };
    // 메인 차트만 범위 요청에 응답한다(새로 켠 보조지표가 메인의 현재 범위를 따라오게).
    const requestHandler = (event: Event) => {
      if (!authority) return;
      const detail = (event as CustomEvent<{ key?: string }>).detail;
      const chart = chartRef.current;
      if (!chart || !detail || !keyRef.current || detail.key !== keyRef.current) return;
      const range = chart.timeScale().getVisibleLogicalRange();
      if (!range) return;
      window.dispatchEvent(new CustomEvent(CHART_RANGE_EVENT, {
        detail: { key: keyRef.current, from: range.from, to: range.to },
      }));
    };
    window.addEventListener(CHART_RANGE_EVENT, handler);
    window.addEventListener(CHART_RANGE_REQUEST_EVENT, requestHandler);
    return () => {
      window.removeEventListener(CHART_RANGE_EVENT, handler);
      window.removeEventListener(CHART_RANGE_REQUEST_EVENT, requestHandler);
      if (suppressTimerRef.current != null) window.clearTimeout(suppressTimerRef.current);
    };
  }, [chartRef, authority]);
  const applyInitialRange = (chart: IChartApi, count: number, visibleBars?: number) => {
    suppressEmit();
    if (visibleBars && visibleBars > 0 && count > visibleBars) {
      // 마지막 봉 뒤 여백(+1칸)을 없애고, 좌우에 반 봉씩만 남겨 화면 폭을 꽉 채운다.
      chart.timeScale().setVisibleLogicalRange({ from: count - visibleBars - 0.5, to: count - 0.5 });
    } else {
      chart.timeScale().fitContent();
    }
    // 레이아웃 폭이 아직 확정되지 않은 첫 프레임이면 봉 간격이 작게 고정될 수 있어
    // 다음 프레임에 한 번 더 같은 범위를 적용해 폭에 맞게 다시 계산시킨다.
    window.requestAnimationFrame(() => {
      if (!chartRef.current) return;
      const range = chart.timeScale().getVisibleLogicalRange();
      if (range) chart.timeScale().setVisibleLogicalRange(range);
    });
    if (keyRef.current) {
      window.setTimeout(() => {
        if (authority) {
          // 메인 차트가 초기 범위를 잡으면 보조지표들도 그 범위로 맞춘다.
          const range = chart.timeScale().getVisibleLogicalRange();
          if (range) {
            window.dispatchEvent(new CustomEvent(CHART_RANGE_EVENT, {
              detail: { key: keyRef.current, from: range.from, to: range.to },
            }));
          }
        } else {
          // 보조지표가 새로 붙으면 메인 차트에 현재 가로 범위를 요청해 즉시 맞춘다.
          window.dispatchEvent(new CustomEvent(CHART_RANGE_REQUEST_EVENT, { detail: { key: keyRef.current } }));
        }
      }, 0);
    }
  };
  const bind = (chart: IChartApi | null) => {
    if (!chart) return () => {};
    const listener = (range: LogicalRange | null) => {
      if (!range || applyingRef.current || !keyRef.current) return;
      window.dispatchEvent(new CustomEvent(CHART_RANGE_EVENT, { detail: { key: keyRef.current, from: range.from, to: range.to } }));
    };
    chart.timeScale().subscribeVisibleLogicalRangeChange(listener);
    return () => { try { chart.timeScale().unsubscribeVisibleLogicalRangeChange(listener); } catch { /* 이미 제거 */ } };
  };
  return { bind, applyInitialRange };
}

export function PriceChart({
  candles,
  visibleMas,
  bollinger,
  overlays,
  showVolume = true,
  height = 300,
  resetKey,
  priceLines,
  markers,
  dark = false,
  timeZone = 'Asia/Seoul',
  pricePrecision,
  visibleBars = 150,
  livePrice,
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
  /** 매매 체결 마커(진입·추가·청산). 서버가 준 실제 체결만 그린다. */
  markers?: readonly PriceMarkerSpec[];
  /** 캔들 위에 겹쳐 그리는 보조지표 선(슈퍼트렌드·일목·돈치안·VWAP). 켠 것만 넘긴다. */
  overlays?: readonly ChartOverlay[];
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
  /** 코인 공개 웹소켓 실시간 가격 — 들어오면 마지막 봉의 고가·저가·종가만 갱신한다(닫힌 봉은 건드리지 않는다). */
  livePrice?: number | null;
}) {  const ref = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ChartSeriesRefs | null>(null);
  const resetKeyRef = useRef<string | null>(null);
  const prevCountRef = useRef(0);
  const priceLineRefs = useRef<IPriceLine[]>([]);
  const rangeSync = useChartRangeSync(chartRef, resetKey, true);
  useResize(ref, chartRef);
  const markerSignature = (markers ?? [])
    .map((m) => `${m.time}:${m.position}:${m.color}:${m.shape}:${m.text ?? ''}`)
    .join('|');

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
        rightPriceScale: { borderColor: 'rgba(148,163,184,0.22)', autoScale: true, scaleMargins: { top: 0.1, bottom: 0.2 }, minimumWidth: INDICATOR_AXIS_MIN_WIDTH },
        timeScale: { borderColor: 'rgba(148,163,184,0.22)', timeVisible: true, secondsVisible: false },
      } : {}),
      width: el.clientWidth,
      height,
      rightPriceScale: { borderColor: dark ? 'rgba(148,163,184,0.22)' : GRID, autoScale: true, scaleMargins: { top: 0.1, bottom: 0.2 }, minimumWidth: INDICATOR_AXIS_MIN_WIDTH },
      ...horizontalOnlyInteraction(),
    });
    chartRef.current = chart;
    const detachHorizontalZoom = attachHorizontalZoom(chart, el);
    const unbindRangeSync = rangeSync.bind(chart);

    // 겹쳐 그리는 보조지표 선은 캔들보다 먼저 만들어 캔들 뒤에 깔리게 한다.
    const overlayPool: Array<ReturnType<IChartApi['addLineSeries']>> = Array.from({ length: 12 }, () => chart.addLineSeries({
      color: 'rgba(15,118,110,0.9)', lineWidth: 1, priceLineVisible: false, lastValueVisible: false, visible: false,
    }));
    const candleSeries = chart.addCandlestickSeries({
      upColor: UP,
      downColor: DOWN,
      borderUpColor: UP,
      borderDownColor: DOWN,
      wickUpColor: UP,
      wickDownColor: DOWN,
      // 현재가 선은 우리가 만든 '현재가' 선(주황) 하나만 쓴다.
      // 기본 last value 선(파랑)까지 함께 그려지면 두 줄이 겹쳐 보인다.
      priceLineVisible: false,
      lastValueVisible: false,
    });
    const volSeries = chart.addHistogramSeries({ priceScaleId: 'vol', priceFormat: { type: 'volume' } });
    // 거래량은 캔들 아래 영역을 넓게 쓰고 색을 진하게 해 한눈에 보이게 한다.
    volSeries.priceScale().applyOptions({ scaleMargins: { top: 0.75, bottom: 0 } });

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

    seriesRef.current = { candle: candleSeries, volume: volSeries, mas, bands, overlayPool };

    return () => {
      unbindRangeSync();
      detachHorizontalZoom();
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
    applyMarketTimeZone(chart, timeZone);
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

  // 실시간 가격(코인 공개 웹소켓)은 마지막 봉만 갱신한다 — 오늘 봉이 아니면(닫힌 봉이면) 건드리지 않는다.
  useEffect(() => {
    const series = seriesRef.current;
    if (!series || livePrice == null || !Number.isFinite(livePrice) || livePrice <= 0) return;
    const last = candles[candles.length - 1];
    if (!last || last.time == null) return;
    try {
      series.candle.update({
        time: last.time as Time,
        open: last.open,
        high: Math.max(last.high, livePrice),
        low: Math.min(last.low, livePrice),
        close: livePrice,
      });
    } catch { /* 차트가 이미 교체됨 */ }
  }, [livePrice, candles]);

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
          color: c.close >= c.open ? 'rgba(22,163,74,0.8)' : 'rgba(220,38,38,0.8)',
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

    // 겹쳐 그리는 보조지표(슈퍼트렌드·일목·돈치안·VWAP)
    const overlayList = overlays ?? [];
    series.overlayPool.forEach((line, index) => {
      const spec = overlayList[index];
      if (!spec) { line.applyOptions({ visible: false }); line.setData([]); return; }
      // 축 라벨(lastValueVisible)은 끈다 — 오버레이 8~10개가 같은 가격대에 겹쳐 읽을 수 없다.
      // 현재값은 차트 상단 범례(price-overlay-legend)에 한 줄로 보여준다.
      line.applyOptions({
        visible: true,
        color: spec.color,
        lineWidth: (spec.lineWidth ?? 2) as 1 | 2 | 3 | 4,
        lineStyle: spec.dashed ? LineStyle.Dashed : LineStyle.Solid,
        title: '',
        lastValueVisible: false,
        priceLineVisible: false,
      });
      line.setData(lineData(candles, spec.data as (number | null)[]));
    });

    // 마커는 setData 뒤에도 최신 목록으로 다시 붙인다(시리즈 교체·데이터 갱신 대비).
    if (markers && markers.length > 0) {
      try {
        series.candle.setMarkers(markers
          .filter((m) => Number.isFinite(m.time))
          .map((m): SeriesMarker<Time> => ({
            time: m.time as Time, position: m.position, color: m.color, shape: m.shape, text: m.text ?? '',
          })));
      } catch { /* 차트가 이미 교체됨 */ }
    } else {
      try { series.candle.setMarkers([]); } catch { /* 차트가 이미 교체됨 */ }
    }

    // 종목·시간봉이 바뀌었거나 처음 데이터가 들어온 경우에만 전체 구간으로 맞춘다.
    // (갱신될 때마다 맞추면 사용자가 옮겨둔 위치가 계속 초기화된다)
    const key = resetKey ?? '';
    const firstData = prevCountRef.current === 0 && candles.length > 0;
    prevCountRef.current = candles.length;
    if (resetKeyRef.current !== key || firstData) {
      resetKeyRef.current = key;
      rangeSync.applyInitialRange(chart, candles.length, visibleBars);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [candles, visibleMas, bollinger, overlays, showVolume, resetKey, markerSignature]);

  // 매매 마커 — 차트 시리즈에 체결 시점 표시를 반영한다(setMarkers 는 덮어쓰기).
  useEffect(() => {
    const series = seriesRef.current;
    if (!series) return;
    const list: SeriesMarker<Time>[] = (markers ?? [])
      .filter((m) => Number.isFinite(m.time))
      .map((m) => ({
        time: m.time as Time,
        position: m.position,
        color: m.color,
        shape: m.shape,
        text: m.text ?? '',
      }));
    try { series.candle.setMarkers(list); } catch { /* 차트가 이미 교체됨 */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [markerSignature]);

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
    // 같은 가격의 선은 하나만 그리고, 가격축 라벨이 서로 겹칠 만큼 가까운 선은
    // 라벨을 숨긴다(선은 그대로 그려진다 → 현재가·평단·손절/목표 라벨 겹침 방지).
    const tick = pricePrecision != null ? 10 ** -pricePrecision : 0;
    const drawnPrices: number[] = [];
    const labelledPrices: number[] = [];
    // 현재가 선을 먼저 그려 라벨 우선권을 준다 — 평단선과 가까워도 현재가 라벨이 사라지지 않게.
    const ordered = [...(priceLines ?? [])].sort((a, b) => Number(b.title === '현재가') - Number(a.title === '현재가'));
    for (const spec of ordered) {
      if (!Number.isFinite(spec.price) || spec.price <= 0) continue;
      // 같은 가격으로 볼 수 있는 범위는 아주 좁게(사실상 동일 가격)만으로 줄인다.
      const sameTol = Math.max(tick, spec.price * 0.00002, 1e-9);
      if (drawnPrices.some((price) => Math.abs(price - spec.price) < sameTol)) continue;
      drawnPrices.push(spec.price);
      const isCurrent = spec.title === '현재가';
      // 라벨 겹침 방지 범위도 0.3%로 좁혀 평단·손절선이 조금 가까워도 라벨이 유지되게 한다.
      const labelTol = Math.max(tick * 3, spec.price * 0.003, 1e-9);
      const showLabel = spec.axisLabelVisible !== false
        && (isCurrent || !labelledPrices.some((price) => Math.abs(price - spec.price) < labelTol));
      if (showLabel) labelledPrices.push(spec.price);
      const lineStyle = spec.style === 'solid'
        ? LineStyle.Solid
        : spec.style === 'dotted' ? LineStyle.Dotted : LineStyle.Dashed;
      priceLineRefs.current.push(series.candle.createPriceLine({
        price: spec.price,
        color: spec.color,
        lineWidth: 1,
        lineStyle,
        axisLabelVisible: showLabel,
        // 라벨이 숨겨진 선은 제목도 그리지 않는다(차트 위 글씨 겹침 방지).
        title: showLabel ? spec.title : '',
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

  const overlayLegend = (overlays ?? [])
    .map((spec) => ({ key: spec.key, label: spec.label ?? spec.key, color: spec.color, value: lastFinite(spec.data as (number | null)[]) }))
    .filter((item) => item.value != null);
  return (
    <div className="w-full">
      {overlayLegend.length > 0 ? (
        <div
          data-testid="price-overlay-legend"
          style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, padding: '2px 6px', fontSize: 10.5, color: TEXT, fontFamily: "'Pretendard Variable', Pretendard, 'Noto Sans KR', sans-serif" }}
        >
          {overlayLegend.map((item) => (
            <span key={item.key} style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
              <span style={{ width: 8, height: 2, background: item.color, display: 'inline-block' }} />
              <span>{item.label}</span>
              <b style={{ color: 'rgba(24,32,46,0.88)' }}>
                {(item.value as number).toLocaleString('ko-KR', { maximumFractionDigits: Math.abs(item.value as number) >= 1000 ? 0 : 2 })}
              </b>
            </span>
          ))}
        </div>
      ) : null}
      <div ref={ref} className="w-full" style={{ height }} />
    </div>
  );
}

export function RsiChart({
  candles,
  rsi,
  height = 64,
  resetKey,
  visibleBars,
  timeZone = 'Asia/Seoul',
}: {
  candles: Candle[];
  rsi: (number | null)[];
  height?: number;
  resetKey?: string;
  visibleBars?: number;
  timeZone?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ReturnType<IChartApi['addLineSeries']> | null>(null);
  const levelRef = useRef<Array<ReturnType<IChartApi['addLineSeries']>>>([]);
  const resetKeyRef = useRef<string | null>(null);
  const prevCountRef = useRef(0);
  const rangeSync = useChartRangeSync(chartRef, resetKey, false);
  useResize(ref, chartRef);

  useEffect(() => {
    chartRef.current?.applyOptions({ height });
  }, [height]);

  useEffect(() => {
    const chart = chartRef.current;
    if (chart) applyMarketTimeZone(chart, timeZone);
  }, [timeZone]);

  // 차트는 마운트 시 한 번만 만들고, 데이터가 갱신돼도 확대 위치를 유지한다.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const chart = createChart(el, {
      ...baseOptions,
      ...horizontalOnlyInteraction(),
      width: el.clientWidth,
      height,
      rightPriceScale: { borderColor: GRID, scaleMargins: { top: 0.1, bottom: 0.1 }, minimumWidth: INDICATOR_AXIS_MIN_WIDTH },
    });
    chartRef.current = chart;
    applyMarketTimeZone(chart, timeZone);
    const detach = attachHorizontalZoom(chart, el);
    const unbindRangeSync = rangeSync.bind(chart);
    seriesRef.current = chart.addLineSeries({
      color: '#3b82f6',
      lineWidth: 1,
      priceLineVisible: false,
      priceFormat: { type: 'price', precision: 2, minMove: 0.01 },
    });
    levelRef.current = [70, 30].map((level) => {
      const g = chart.addLineSeries({
        color: GRID,
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        priceLineVisible: false,
        lastValueVisible: false,
        priceFormat: { type: 'price', precision: 2, minMove: 0.01 },
      });
      g.setData(candles.map((c) => ({ time: c.time as Time, value: level })));
      return g;
    });
    return () => {
      unbindRangeSync();
      detach();
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
      levelRef.current = [];
      resetKeyRef.current = null;
      prevCountRef.current = 0;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const series = seriesRef.current;
    const chart = chartRef.current;
    if (!series || !chart) return;
    series.setData(lineData(candles, rsi));
    levelRef.current.forEach((line, index) => {
      const level = index === 0 ? 70 : 30;
      line.setData(candles.map((c) => ({ time: c.time as Time, value: level })));
    });
    // 종목·시간봉이 바뀌었거나 처음 데이터가 들어온 경우에만 전체 구간으로 맞춘다.
    const key = resetKey ?? '';
    const firstData = prevCountRef.current === 0 && candles.length > 0;
    prevCountRef.current = candles.length;
    if (resetKeyRef.current !== key || firstData) {
      resetKeyRef.current = key;
      rangeSync.applyInitialRange(chart, candles.length, visibleBars);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [candles, rsi, resetKey]);

  return <div ref={ref} className="w-full" data-testid="rsi-chart" style={{ height }} />;
}

export function ObvChart({
  candles,
  obv,
  height = 64,
  resetKey,
  visibleBars,
  timeZone = 'Asia/Seoul',
}: {
  candles: Candle[];
  obv: (number | null)[];
  height?: number;
  resetKey?: string;
  visibleBars?: number;
  timeZone?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ReturnType<IChartApi['addLineSeries']> | null>(null);
  const resetKeyRef = useRef<string | null>(null);
  const prevCountRef = useRef(0);
  const rangeSync = useChartRangeSync(chartRef, resetKey, false);
  useResize(ref, chartRef);

  useEffect(() => {
    chartRef.current?.applyOptions({ height });
  }, [height]);

  useEffect(() => {
    const chart = chartRef.current;
    if (chart) applyMarketTimeZone(chart, timeZone);
  }, [timeZone]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const chart = createChart(el, {
      ...baseOptions,
      ...horizontalOnlyInteraction(),
      width: el.clientWidth,
      height,
      rightPriceScale: { borderColor: GRID, scaleMargins: { top: 0.12, bottom: 0.12 }, minimumWidth: INDICATOR_AXIS_MIN_WIDTH },
      timeScale: { borderColor: GRID, timeVisible: true, secondsVisible: false },
    });
    chartRef.current = chart;
    applyMarketTimeZone(chart, timeZone);
    const detach = attachHorizontalZoom(chart, el);
    const unbindRangeSync = rangeSync.bind(chart);
    // OBV 는 값이 커서 기본 표기면 축 칸이 잘린다 — 소수 2자리 + K/M/B 단위로 줄여 표시한다.
    seriesRef.current = chart.addLineSeries({
      color: '#8b5cf6',
      lineWidth: 1,
      priceLineVisible: false,
      priceFormat: { type: 'custom', formatter: formatObvAxisValue, minMove: 0.01 },
    });
    return () => {
      unbindRangeSync();
      detach();
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
      resetKeyRef.current = null;
      prevCountRef.current = 0;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const series = seriesRef.current;
    const chart = chartRef.current;
    if (!series || !chart) return;
    series.setData(lineData(candles, obv));
    const key = resetKey ?? '';
    const firstData = prevCountRef.current === 0 && candles.length > 0;
    prevCountRef.current = candles.length;
    if (resetKeyRef.current !== key || firstData) {
      resetKeyRef.current = key;
      rangeSync.applyInitialRange(chart, candles.length, visibleBars);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [candles, obv, resetKey]);

  return <div ref={ref} className="w-full" data-testid="obv-chart" style={{ height }} />;
}

export function MacdChart({
  candles,
  macd,
  height = 64,
  resetKey,
  visibleBars,
  timeZone = 'Asia/Seoul',
}: {
  candles: Candle[];
  macd: { macd: (number | null)[]; signal: (number | null)[]; hist: (number | null)[] };
  height?: number;
  resetKey?: string;
  visibleBars?: number;
  timeZone?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const histRef = useRef<ReturnType<IChartApi['addHistogramSeries']> | null>(null);
  const macdRef = useRef<ReturnType<IChartApi['addLineSeries']> | null>(null);
  const signalRef = useRef<ReturnType<IChartApi['addLineSeries']> | null>(null);
  const resetKeyRef = useRef<string | null>(null);
  const prevCountRef = useRef(0);
  const rangeSync = useChartRangeSync(chartRef, resetKey, false);
  useResize(ref, chartRef);

  useEffect(() => {
    chartRef.current?.applyOptions({ height });
  }, [height]);

  useEffect(() => {
    const chart = chartRef.current;
    if (chart) applyMarketTimeZone(chart, timeZone);
  }, [timeZone]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const chart = createChart(el, {
      ...baseOptions,
      ...horizontalOnlyInteraction(),
      width: el.clientWidth,
      height,
      // MACD 는 히스토그램+두 선이 0 위아래로 움직여 위아래 여백이 부족하면 꼭짓점이 잘린다.
      rightPriceScale: { borderColor: GRID, scaleMargins: { top: 0.22, bottom: 0.22 }, minimumWidth: INDICATOR_AXIS_MIN_WIDTH },
    });
    chartRef.current = chart;
    applyMarketTimeZone(chart, timeZone);
    const detach = attachHorizontalZoom(chart, el);
    const unbindRangeSync = rangeSync.bind(chart);
    const priceFormat = { type: 'price' as const, precision: 2, minMove: 0.01 };
    histRef.current = chart.addHistogramSeries({ priceLineVisible: false, priceFormat });
    macdRef.current = chart.addLineSeries({ color: '#3b82f6', lineWidth: 1, priceLineVisible: false, lastValueVisible: false, priceFormat });
    signalRef.current = chart.addLineSeries({ color: '#f59e0b', lineWidth: 1, priceLineVisible: false, lastValueVisible: false, priceFormat });
    return () => {
      unbindRangeSync();
      detach();
      chart.remove();
      chartRef.current = null;
      histRef.current = null;
      macdRef.current = null;
      signalRef.current = null;
      resetKeyRef.current = null;
      prevCountRef.current = 0;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const hist = histRef.current;
    const macdLine = macdRef.current;
    const signalLine = signalRef.current;
    const chart = chartRef.current;
    if (!hist || !macdLine || !signalLine || !chart) return;
    // 값 크기에 맞춰 축 자릿수를 정한다(코인처럼 MACD가 0.001 단위면 2자리는 전부 0.00으로 보인다).
    let maxAbs = 0;
    for (let i = 0; i < candles.length; i++) {
      for (const series of [macd.hist[i], macd.macd[i], macd.signal[i]]) {
        if (series != null && Number.isFinite(series)) maxAbs = Math.max(maxAbs, Math.abs(series));
      }
    }
    // 0.015 같은 값도 4자리(-0.0004)까지 보이도록 유효 자릿수 기준으로 정한다.
    const precision = maxAbs <= 0 ? 2 : Math.max(2, Math.min(8, 2 - Math.floor(Math.log10(maxAbs))));
    const dynamicFormat = { type: 'price' as const, precision, minMove: Number((10 ** -precision).toFixed(precision)) };
    hist.applyOptions({ priceFormat: dynamicFormat });
    macdLine.applyOptions({ priceFormat: dynamicFormat });
    signalLine.applyOptions({ priceFormat: dynamicFormat });
    const histData: HistogramData[] = [];
    for (let i = 0; i < candles.length; i++) {
      const v = macd.hist[i];
      if (v !== null && v !== undefined)
        // 한국 관례: 상승(양수)=빨강, 하락(음수)=파랑.
        histData.push({ time: candles[i].time as Time, value: v, color: v >= 0 ? 'rgba(240,68,82,0.45)' : 'rgba(52,133,250,0.45)' });
    }
    hist.setData(histData);
    macdLine.setData(lineData(candles, macd.macd));
    signalLine.setData(lineData(candles, macd.signal));
    const key = resetKey ?? '';
    const firstData = prevCountRef.current === 0 && candles.length > 0;
    prevCountRef.current = candles.length;
    if (resetKeyRef.current !== key || firstData) {
      resetKeyRef.current = key;
      rangeSync.applyInitialRange(chart, candles.length, visibleBars);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [candles, macd, resetKey]);

  return <div ref={ref} className="w-full" data-testid="macd-chart" style={{ height }} />;
}

export type OiHistoryPoint = { time: number; openInterest: number; price?: number | null };

/**
 * 선물 미결제약정(OI) 추이 — 보조지표 패널.
 * 비트겟 공개 스냅샷에서 2분 간격으로 모은 OI 표본을 선+면으로 그린다.
 * 값이 2개 미만이면 호출부에서 안내 문구를 보여준다.
 */
export function OiChart({
  points,
  height = 92,
  timeZone = 'Asia/Seoul',
}: {
  points: OiHistoryPoint[];
  height?: number;
  timeZone?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ReturnType<IChartApi['addAreaSeries']> | null>(null);
  useResize(ref, chartRef);

  useEffect(() => {
    chartRef.current?.applyOptions({ height });
  }, [height]);

  useEffect(() => {
    const chart = chartRef.current;
    if (chart) applyMarketTimeZone(chart, timeZone);
  }, [timeZone]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const chart = createChart(el, {
      ...baseOptions,
      ...horizontalOnlyInteraction(),
      width: el.clientWidth,
      height,
      rightPriceScale: { borderColor: GRID, scaleMargins: { top: 0.12, bottom: 0.12 }, minimumWidth: INDICATOR_AXIS_MIN_WIDTH },
      timeScale: { borderColor: GRID, timeVisible: true, secondsVisible: false, rightOffset: 0 },
    });
    chartRef.current = chart;
    applyMarketTimeZone(chart, timeZone);
    const detach = attachHorizontalZoom(chart, el);
    seriesRef.current = chart.addAreaSeries({
      lineColor: '#d97706',
      topColor: 'rgba(217,119,6,0.28)',
      bottomColor: 'rgba(217,119,6,0.02)',
      lineWidth: 1,
      priceLineVisible: false,
      priceFormat: { type: 'price', precision: 2, minMove: 0.01 },
    });
    return () => {
      detach();
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const series = seriesRef.current;
    const chart = chartRef.current;
    if (!series || !chart) return;
    const sorted = points
      .filter((point) => Number.isFinite(point.time) && Number.isFinite(point.openInterest) && point.openInterest > 0)
      .map((point) => ({ time: Math.floor(point.time / 1000) as Time, value: point.openInterest }))
      .sort((a, b) => (a.time as number) - (b.time as number));
    const dedup = sorted.filter((point, index) => index === 0 || point.time !== sorted[index - 1].time);
    series.setData(dedup);
    if (dedup.length > 0) chart.timeScale().fitContent();
  }, [points]);

  return <div ref={ref} className="w-full" data-testid="oi-chart" style={{ height }} />;
}

/* ------------------------------------------------------------------ *
 * StudyChart — 오실레이터·강도 지표 공용 차트 (스토캐스틱·ADX·ATR·CCI·%R·MFI 등)
 * 실제 캔들에서 계산한 값만 그린다. 각 선의 현재 값을 차트 위에 글로 적어
 * 차트만 보고도 어떤 지표가 어떤 값인지 알 수 있게 한다.
 * ------------------------------------------------------------------ */
export type StudyChartSeries = {
  key: string;
  label?: string;
  color: string;
  lineWidth?: 1 | 2 | 3 | 4;
  data: ReadonlyArray<number | null>;
};

function lastFinite(data: ReadonlyArray<number | null>): number | null {
  for (let i = data.length - 1; i >= 0; i -= 1) {
    const v = data[i];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return null;
}

export function StudyChart({
  candles,
  series,
  levels = [],
  height = 92,
  resetKey,
  visibleBars = 120,
  timeZone = 'Asia/Seoul',
  title,
  precision = 2,
  testId = 'study-chart',
}: {
  candles: Candle[];
  series: ReadonlyArray<StudyChartSeries>;
  /** 70/30, 80/20, 0, -100/-100 등 수평 기준선 */
  levels?: ReadonlyArray<number>;
  height?: number;
  resetKey?: string;
  visibleBars?: number;
  timeZone?: string;
  title?: string;
  precision?: number;
  testId?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesMapRef = useRef<Map<string, ReturnType<IChartApi['addLineSeries']>>>(new Map());
  const levelRef = useRef<Array<ReturnType<IChartApi['addLineSeries']>>>([]);
  const resetKeyRef = useRef<string | null>(null);
  const prevCountRef = useRef(0);
  const rangeSync = useChartRangeSync(chartRef, resetKey, false);
  useResize(ref, chartRef);

  const keySignature = series.map((s) => s.key).join('|');
  const levelSignature = levels.join(',');

  useEffect(() => { chartRef.current?.applyOptions({ height }); }, [height]);
  useEffect(() => { const chart = chartRef.current; if (chart) applyMarketTimeZone(chart, timeZone); }, [timeZone]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const chart = createChart(el, {
      ...baseOptions,
      ...horizontalOnlyInteraction(),
      width: el.clientWidth,
      height,
      rightPriceScale: { borderColor: GRID, scaleMargins: { top: 0.12, bottom: 0.12 }, minimumWidth: INDICATOR_AXIS_MIN_WIDTH },
    });
    chartRef.current = chart;
    applyMarketTimeZone(chart, timeZone);
    const detach = attachHorizontalZoom(chart, el);
    const unbindRangeSync = rangeSync.bind(chart);
    return () => {
      unbindRangeSync();
      detach();
      chart.remove();
      chartRef.current = null;
      seriesMapRef.current = new Map();
      levelRef.current = [];
      resetKeyRef.current = null;
      prevCountRef.current = 0;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const map = seriesMapRef.current;
    const wanted = new Set(series.map((s) => s.key));
    for (const [key, s] of [...map.entries()]) {
      if (!wanted.has(key)) { try { chart.removeSeries(s); } catch { /* 이미 제거됨 */ } map.delete(key); }
    }
    for (const spec of series) {
      let line = map.get(spec.key);
      if (!line) {
        // 축 라벨은 끈다 — K/D·ADX/+DI/-DI 값이 같은 위치에서 겹쳐 읽을 수 없다.
        // 현재값은 패널 상단 헤더(범례)에 이미 표시된다.
        line = chart.addLineSeries({
          color: spec.color,
          lineWidth: (spec.lineWidth ?? 2) as 1 | 2 | 3 | 4,
          title: '',
          priceLineVisible: false,
          lastValueVisible: false,
          priceFormat: { type: 'price', precision, minMove: Number((10 ** -precision).toFixed(precision)) },
        });
        map.set(spec.key, line);
      }
      line.applyOptions({ color: spec.color, title: '' });
      line.setData(lineData(candles, spec.data as (number | null)[]));
    }
    // 기준선: 레벨 목록이 바뀌면 다시 만든다.
    const chartAny = chart as unknown as { removeSeries: (s: unknown) => void };
    levelRef.current.forEach((line) => { try { chartAny.removeSeries(line); } catch { /* 이미 제거됨 */ } });
    levelRef.current = [...levels].map((level) => {
      const g = chart.addLineSeries({
        color: GRID, lineWidth: 1, lineStyle: LineStyle.Dashed, priceLineVisible: false, lastValueVisible: false,
        priceFormat: { type: 'price', precision, minMove: Number((10 ** -precision).toFixed(precision)) },
      });
      g.setData(candles.map((c) => ({ time: c.time as Time, value: level })));
      return g;
    });
    const key = resetKey ?? '';
    const firstData = prevCountRef.current === 0 && candles.length > 0;
    prevCountRef.current = candles.length;
    if (resetKeyRef.current !== key || firstData) {
      resetKeyRef.current = key;
      rangeSync.applyInitialRange(chart, candles.length, visibleBars);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [candles, keySignature, levelSignature, resetKey]);

  return (
    <div data-testid={testId}>
      {(title || series.length > 0) ? (
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, padding: '2px 6px', fontSize: 10.5, color: TEXT, fontFamily: "'Pretendard Variable', Pretendard, 'IBM Plex Mono', monospace" }}>
          {title ? <b style={{ color: 'rgba(24,32,46,0.8)' }}>{title}</b> : null}
          {series.map((s) => {
            const v = lastFinite(s.data);
            return (
              <span key={s.key} style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                <span style={{ width: 8, height: 2, background: s.color, display: 'inline-block' }} />
                <span>{s.label ?? s.key}</span>
                <b style={{ color: 'rgba(24,32,46,0.88)' }}>{v == null ? '-' : v.toFixed(precision)}</b>
              </span>
            );
          })}
        </div>
      ) : null}
      <div ref={ref} className="w-full" style={{ height }} />
    </div>
  );
}
