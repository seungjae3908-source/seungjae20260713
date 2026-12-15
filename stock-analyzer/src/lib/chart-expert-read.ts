/**
 * 실시간분석 10항목 — 화면에 보이는 실제 지표값만으로 만든다.
 *
 * 원칙:
 * - 숫자를 지어내지 않는다. 계산에 쓴 값을 그대로 문장에 인용한다.
 * - 값이 없으면(null) 그 항목은 목록에서 빼버린다('데이터 부족'·'계산 불가' 줄을 만들지 않는다).
 *   → 실제 값이 있는 항목만 화면에 남는다.
 * - 해석(문장)은 값의 구간(band)에서 기계적으로 파생시킨다. LLM 흉내가 아니라 규칙이다.
 */
import type { ChartBoardSummary } from './chart-summary.ts';
import { formatChartPrice, formatChartPercent } from './chart-display.ts';
import type { AnalysisMarket } from './analysis-selection.ts';

export type ExpertTone = 'ok' | 'warn' | 'error' | 'idle';

export type ExpertRead = {
  key: string;
  label: string;
  value: string;
  read: string;
  tone: ExpertTone;
};

function finite(value: number | null | undefined): value is number {
  return value != null && Number.isFinite(value);
}

function pctText(value: number, digits = 2): string {
  return `${value >= 0 ? '+' : ''}${value.toFixed(digits)}%`;
}

function distancePercent(from: number, to: number): number | null {
  if (!finite(from) || !finite(to) || from <= 0) return null;
  return ((to - from) / from) * 100;
}

export function buildExpertReads(input: {
  summary: ChartBoardSummary;
  sma5: number | null;
  sma20: number | null;
  sma60: number | null;
  macdHistogram: number | null;
  macdHistogramPrev: number | null;
  atr14: number | null;
  market: AnalysisMarket;
  timeframeLabel: string;
}): ExpertRead[] {
  const { summary, sma5, sma20, sma60, macdHistogram, macdHistogramPrev, atr14, market, timeframeLabel } = input;
  const price = (value: number | null) => (finite(value) ? formatChartPrice(value, market) : '—');
  const reads: ExpertRead[] = [];

  // 1) 추세 구조 ---------------------------------------------------------
  reads.push({
    key: 'trend',
    label: '추세 구조',
    value: summary.trend,
    read: summary.trend === '상승'
      ? `파동 기준 상승 구조입니다. ${timeframeLabel} 봉에서 고점·저점이 함께 올라가는지로 판단했고, 조정은 추세 안의 눌림으로 봅니다.`
      : summary.trend === '하락'
        ? `파동 기준 하락 구조입니다. ${timeframeLabel} 봉에서 고점·저점이 함께 내려가므로 반등은 되돌림으로 봅니다.`
        : `방향이 정해지지 않은 중립 구간입니다. ${timeframeLabel} 봉에서 고점·저점 방향이 엇갈려 추세 베팅보다 관찰이 우선입니다.`,
    tone: summary.trend === '상승' ? 'ok' : summary.trend === '하락' ? 'error' : 'idle',
  });

  // 2) 이동평균 배열 -----------------------------------------------------
  const maOrdered = finite(sma5) && finite(sma20) && finite(sma60);
  if (maOrdered) {
    const bullish = sma5 > sma20 && sma20 > sma60;
    const bearish = sma5 < sma20 && sma20 < sma60;
    const closeAbove20 = summary.latestClose > sma20;
    reads.push({
      key: 'ma',
      label: '이동평균 배열',
      value: `5선 ${price(sma5)} / 20선 ${price(sma20)} / 60선 ${price(sma60)}`,
      read: bullish
        ? `정배열입니다(5선>20선>60선). 종가가 20선 ${closeAbove20 ? '위' : '아래'}에 있어 ${closeAbove20 ? '추세 지속 쪽에 무게가 실립니다' : '배열은 좋지만 가격이 아직 20선을 회복하지 못했습니다'}.`
        : bearish
          ? `역배열입니다(5선<20선<60선). 종가가 20선 ${closeAbove20 ? '위로 올라섰지만 배열은 아직 역배열이라 반등 초기로 봅니다' : '아래에 있어 하락 압력이 우세합니다'}.`
          : `배열이 엉켜 있습니다. 5·20·60선이 붙어 있어 방향성 신호가 약하고, 돌파 확인 전까지는 신뢰도가 낮습니다.`,
      tone: bullish ? 'ok' : bearish ? 'error' : 'idle',
    });
  }

  // 3) RSI14 — 값이 없으면 항목을 만들지 않는다 ---------------------------
  const rsi = summary.rsi14;
  if (finite(rsi)) {
  reads.push({
    key: 'rsi',
    label: 'RSI14',
    value: rsi.toFixed(1),
    read: rsi >= 70
        ? `과열 구간(${rsi.toFixed(1)})입니다. 추세는 강하지만 신규 진입은 추격이 되기 쉬워 눌림을 기다리는 편이 낫습니다.`
        : rsi <= 30
          ? `과매도 구간(${rsi.toFixed(1)})입니다. 낙폭이 컸다는 뜻이며, 반등은 거래량 동반 여부로 확인해야 합니다.`
          : rsi >= 55
            ? `중립 상단(${rsi.toFixed(1)})으로 매수 우위가 유지되는 구간입니다.`
            : rsi <= 45
              ? `중립 하단(${rsi.toFixed(1)})으로 매수 힘이 약해진 구간입니다.`
              : `중립(${rsi.toFixed(1)})입니다. 방향 베팅 근거가 약합니다.`,
    tone: rsi >= 70 || rsi <= 30 ? 'warn' : rsi >= 55 ? 'ok' : rsi <= 45 ? 'error' : 'idle',
  });
  }

  // 4) MACD 모멘텀 — 값이 없으면 항목을 만들지 않는다 ---------------------
  const macd = macdHistogram;
  const macdPrev = macdHistogramPrev;
  if (finite(macd)) {
    const baseRead = !finite(macdPrev)
      ? `히스토그램이 ${macd >= 0 ? '양수' : '음수'}입니다. 직전 값이 없어 방향 전환 여부는 다음 봉에서 확인됩니다.`
      : macd >= 0 && macdPrev < 0
        ? `히스토그램이 음수에서 양수로 전환됐습니다(${macdPrev.toFixed(2)} → ${macd.toFixed(2)}). 하락 모멘텀이 꺾이는 첫 신호입니다.`
        : macd < 0 && macdPrev >= 0
          ? `히스토그램이 양수에서 음수로 전환됐습니다(${macdPrev.toFixed(2)} → ${macd.toFixed(2)}). 상승 모멘텀이 식는 신호입니다.`
          : macd > macdPrev
            ? `히스토그램이 커지는 중입니다(${macdPrev.toFixed(2)} → ${macd.toFixed(2)}). 현재 방향의 힘이 유지되고 있습니다.`
            : `히스토그램이 줄어드는 중입니다(${macdPrev.toFixed(2)} → ${macd.toFixed(2)}). 추세 지속력이 약해지고 있습니다.`;
    // 종합분석 추세와 상세 MACD 문장이 서로 반대로 읽히지 않게 관계를 명시한다.
    const sameDirection = (summary.trend === '상승' && macd >= 0)
      || (summary.trend === '하락' && macd < 0);
    const oppositeDirection = (summary.trend === '상승' && macd < 0)
      || (summary.trend === '하락' && macd >= 0);
    const read = sameDirection
      ? `${baseRead} 현재 추세(${summary.trend})와 같은 방향입니다.`
      : oppositeDirection
        ? `${baseRead} 현재 추세(${summary.trend})와 반대 부호라 추세 전환 여부는 확인이 필요합니다.`
        : baseRead;
    reads.push({
      key: 'macd',
      label: 'MACD 모멘텀',
      value: macd.toFixed(2),
      read,
      tone: sameDirection ? 'ok' : oppositeDirection ? 'warn' : macd >= 0 ? 'ok' : 'error',
    });
  }

  // 5) 거래량 강도 -------------------------------------------------------
  // 거래량이 0 이거나 아예 없으면 '거래가 말라 있다'고 단정하지 않는다(휴장·미집계 봉).
  const volumeRatio = summary.volumeRatio20;
  if (finite(volumeRatio) && volumeRatio > 0) {
  reads.push({
    key: 'volume',
    label: '거래량(20봉)',
    value: `${volumeRatio.toFixed(2)}배`,
    read: volumeRatio >= 1.5
      ? `평균의 ${volumeRatio.toFixed(2)}배로 거래가 크게 붙었습니다. 이 정도면 돌파·이탈 신호의 신뢰도가 올라갑니다.`
      : volumeRatio <= 0.6
        ? `평균의 ${volumeRatio.toFixed(2)}배로 거래가 말라 있습니다. 이 구간의 가격 움직임은 신뢰도가 낮습니다.`
        : `평균의 ${volumeRatio.toFixed(2)}배로 보통 수준입니다. 가격 신호를 거래량이 아직 뒷받침하지 않습니다.`,
    tone: volumeRatio >= 1.5 ? 'ok' : volumeRatio <= 0.6 ? 'warn' : 'idle',
  });
  }

  // 6) 가격 위치(지지~저항) ----------------------------------------------
  const span = summary.resistance - summary.support;
  const positionInRange = span > 0 ? ((summary.latestClose - summary.support) / span) * 100 : null;
  if (finite(positionInRange)) {
  reads.push({
    key: 'range',
    label: '지지~저항 위치',
    value: `${positionInRange.toFixed(0)}%`,
    read: positionInRange >= 80
        ? `저항 ${price(summary.resistance)} 바로 아래(${positionInRange.toFixed(0)}%)입니다. 돌파하면 추세 연장, 막히면 되돌림이 나오는 자리입니다.`
        : positionInRange <= 20
          ? `지지 ${price(summary.support)} 바로 위(${positionInRange.toFixed(0)}%)입니다. 지지가 깨지면 손절 기준이 명확한 자리입니다.`
          : `범위 중간(${positionInRange.toFixed(0)}%)입니다. 지지 ${price(summary.support)} / 저항 ${price(summary.resistance)} 사이에서 방향을 정하지 못했습니다.`,
    tone: positionInRange >= 80 ? 'warn' : positionInRange <= 20 ? 'warn' : 'idle',
  });
  }

  // 7) 손익비 — 계산이 안 되면 항목을 만들지 않는다 -----------------------
  const upside = distancePercent(summary.latestClose, summary.targetReference);
  const downside = distancePercent(summary.latestClose, summary.invalidationReference);
  const rr = finite(upside) && finite(downside) && downside < 0 ? Math.abs(upside / downside) : null;
  if (finite(rr)) {
  reads.push({
    key: 'rr',
    label: '목표 / 무효화 손익비',
    value: `${rr.toFixed(2)} : 1`,
    read: rr >= 2
        ? `목표까지 ${pctText(upside ?? 0)}, 무효화까지 ${pctText(downside ?? 0)}로 손익비 ${rr.toFixed(2)}:1입니다. 기준을 지킬 수 있는 자리입니다.`
        : rr >= 1
          ? `손익비 ${rr.toFixed(2)}:1로 간신히 우위입니다. 수수료·슬리피지를 감안하면 여유가 크지 않습니다.`
          : `손익비 ${rr.toFixed(2)}:1로 불리합니다. 이 자리에서 신규 진입은 권하지 않습니다.`,
    tone: rr >= 2 ? 'ok' : rr >= 1 ? 'warn' : 'error',
  });
  }

  // 8) 패턴 --------------------------------------------------------------
  reads.push({
    key: 'pattern',
    label: '가격 패턴',
    value: summary.pattern ? `${summary.pattern.label} (${summary.pattern.status === 'confirmed' ? '확인' : summary.pattern.status === 'invalidated' ? '무효' : '형성 중'})` : '없음',
    read: summary.pattern
      ? summary.pattern.status === 'confirmed'
        ? `${summary.pattern.label} 패턴이 확인됐고 방향은 ${summary.pattern.bias === 'bullish' ? '상승' : '하락'}입니다. 무효화 기준은 ${price(summary.invalidationReference)}입니다.`
        : summary.pattern.status === 'invalidated'
          ? `${summary.pattern.label} 패턴이 무효가 됐습니다. 이 패턴 근거로는 진입하지 않습니다.`
          : `${summary.pattern.label} 패턴이 형성 중입니다. 완성 전이므로 확정 전 진입은 리스크가 큽니다.`
      : '최근 캔들에서 이름 붙일 만한 패턴이 잡히지 않았습니다. 지표와 가격 레벨로만 판단합니다.',
    tone: summary.pattern?.status === 'confirmed' ? (summary.pattern.bias === 'bullish' ? 'ok' : 'error') : 'idle',
  });

  // 9) 변동성(ATR) -------------------------------------------------------
  const atrPercent = finite(atr14) && summary.latestClose > 0 ? (atr14 / summary.latestClose) * 100 : null;
  if (finite(atrPercent)) {
  reads.push({
    key: 'atr',
    label: '변동성(ATR14)',
    value: `${atrPercent.toFixed(2)}%`,
    read: atrPercent >= 3
        ? `한 봉 평균 변동이 ${atrPercent.toFixed(2)}%로 큽니다. 손절을 좁게 잡으면 노이즈에 걸리므로 ${timeframeLabel} 기준 여유가 필요합니다.`
        : atrPercent <= 0.5
          ? `한 봉 평균 변동이 ${atrPercent.toFixed(2)}%로 작습니다. 횡보·압축 구간으로, 돌파 시 변동성 확대를 확인해야 합니다.`
          : `한 봉 평균 변동이 ${atrPercent.toFixed(2)}%로 보통입니다. 손절 거리는 이 값을 기준으로 잡는 것이 합리적입니다.`,
    tone: atrPercent >= 3 ? 'warn' : 'idle',
  });
  }

  // 10) 봉 흐름 — 값이 있으면 항상 남긴다 --------------------------------
  reads.push({
    key: 'bars',
    label: '봉 흐름',
    value: `완료 ${summary.closedCandles}봉 · 직전 봉 대비 ${formatChartPercent(summary.changePercent)}`,
    read: `현재 ${timeframeLabel} 봉 기준으로 계산했습니다. 완료 봉 ${summary.closedCandles}개를 지표 기간(RSI14·거래량20)에 맞춰 씁니다.`,
    tone: summary.changePercent == null ? 'idle' : summary.changePercent >= 0 ? 'ok' : 'error',
  });

  return reads;
}
