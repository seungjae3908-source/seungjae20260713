/**
 * 종합분석 소견 — 다중 시간봉(1분~일봉) + 차트 지표 + 재무·수급·공시·뉴스 + 내 평단을
 * 합쳐 "지금 사도 되는지 / 보유해도 되는지 / 팔아야 하는지"를 규칙으로 판정한다.
 *
 * 원칙:
 * - 숫자를 지어내지 않는다. 계산된 값(가중점수·RSI·지지/저항·평단)만 문장에 인용한다.
 * - 외부 자료(재무·수급·뉴스·공시)는 값이 있을 때만 근거 줄을 만들고, 방향 점수는
 *   시간봉 추세 가중치로만 계산한다(뉴스 감성 추정 금지).
 * - 결과는 참고 의견이다. 수익을 보장하지 않으며 주문 지시가 아니다.
 * - 숏 모드(코인 선물)에서는 같은 숫자를 숏 포지션 관점으로만 해석한다.
 */
import type { AnalysisMarket } from './analysis-selection.ts';
import type { ChartBoardSummary } from './chart-summary.ts';
import {
  directionSignalLabel,
  directionTrendNote,
  directionTrendTone,
  directionVerdictLabel,
  directionVerdictTone,
  type TradeDirection,
} from './chart-direction.ts';
import { higherTimeframeVerdict, type TimeframeRow, type TimeframeVerdict } from './timeframe-verdict.ts';
import { formatChartPrice, formatChartPercent, marketDisclaimer } from './chart-display.ts';
import type { FinancialEvidence, FlowEvidence } from './market-evidence.ts';

/** MACD 값 표시 — 1 이상은 정수로 자르고, 작은 코인 값만 유효숫자를 남긴다. */
export function macdReadText(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1) return `${value > 0 ? '+' : '-'}${Math.round(abs)}`;
  const digits = abs >= 0.01 ? 2 : abs >= 0.0001 ? 4 : 6;
  return `${value > 0 ? '+' : ''}${value.toFixed(digits)}`;
}

/** 고시간봉 점수 표시 — 소수 1자리까지만, .0 은 떼어낸다. */
function scoreLabel(value: number): string {
  const fixed = Math.abs(value).toFixed(1).replace(/\.0$/u, '');
  return `${value >= 0 ? '+' : '-'}${fixed}`;
}

/** 방향 투표·신규 진입에서 제외하는 노이즈 분봉. 진입은 5분·15분 완료봉을 쓴다. */
const timeoutFrameKeys = new Set(['1m', '3m']);

export type OpinionTone = 'ok' | 'warn' | 'error' | 'idle';

export type OpinionLine = {
  key: string;
  label: string;
  value: string;
  read: string;
  tone: OpinionTone;
};

export type OpinionAction = 'buy' | 'hold' | 'reduce' | 'wait' | 'insufficient';

export type HoldingInput = {
  averageEntryPrice?: number | null;
  quantity?: number | null;
  /** 보유의 실제 포지션 방향(계좌 기준). 없으면 분석 모드 방향을 쓴다. */
  side?: 'long' | 'short' | string | null;
  /** 실제 적용 레버리지(양수, 1보다 클 때만 곱한다). 미확인은 적용하지 않는다. */
  leverage?: number | null;
} | null;

export type ExternalEvidenceInput = {
  financials?: FinancialEvidence | null;
  /** 시장별 수급 근거 1~2개(선물 OI·펀딩 + 롱숏, 현물 호가 + 거래대금, 국내 투자자 수급 등) */
  flow?: FlowEvidence | FlowEvidence[] | null;
  newsCount?: number | null;
  disclosureCount?: number | null;
  cautionKeywords?: string[];
  committee?: {
    decision: 'CONSENSUS_SUPPORT' | 'CONTESTED' | 'DISSENT' | 'BLOCK';
    consensusScore: number;
    support: number;
    oppose: number;
    neutral: number;
    chairNote: string;
  } | null;
} | null;

export type ComprehensiveOpinion = {
  action: OpinionAction;
  actionLabel: string;
  actionTone: OpinionTone;
  /** 한 줄 결론 */
  headline: string;
  /** 판단 근거(다중 시간봉·현재 봉·지지/저항·재무·수급·뉴스/공시) */
  lines: OpinionLine[];
  /** 내 평단 응대(평단·추가매수 조건·손절/청산 기준) */
  holdingLines: OpinionLine[];
  disclaimer: string;
};


function finite(value: number | null | undefined): value is number {
  return value != null && Number.isFinite(value);
}

function pctText(value: number, digits = 2): string {
  return `${value >= 0 ? '+' : ''}${value.toFixed(digits)}%`;
}

export function buildComprehensiveOpinion(input: {
  market: AnalysisMarket;
  timeframe?: string;
  timeframeLabel: string;
  summary: ChartBoardSummary | null;
  rows: TimeframeRow[];
  verdict: TimeframeVerdict;
  currentPrice?: number | null;
  holding?: HoldingInput;
  evidence?: ExternalEvidenceInput;
  direction?: TradeDirection;
}): ComprehensiveOpinion {
  const direction: TradeDirection = input.direction === 'short' ? 'short' : 'long';
  const short = direction === 'short';
  const { market, timeframeLabel, summary, rows, verdict } = input;
  // 유의문구는 4시장 각각의 특성에 맞춘 공통 문구 하나를 쓴다.
  const disclaimer = marketDisclaimer(market);
  const priceText = (value: number | null | undefined) => (finite(value) ? formatChartPrice(value, market) : '—');

  const insufficient = (headline: string): ComprehensiveOpinion => ({
    action: 'insufficient',
    actionLabel: '판단 보류',
    actionTone: 'idle',
    headline,
    lines: [],
    holdingLines: [],
    disclaimer,
  });

  if (!summary) return insufficient('현재 봉 지표를 계산하지 못해 종합 판단을 보류합니다.');
  if (verdict.verdict === '판정 불가' || verdict.used === 0) {
    return insufficient('시간봉 데이터가 부족해 종합 판단을 보류합니다. 봉이 쌓이면 자동으로 갱신됩니다.');
  }

  const livePrice = finite(input.currentPrice) && input.currentPrice > 0
    ? input.currentPrice
    : summary.latestClose;
  const support = summary.support;
  const resistance = summary.resistance;
  const supportText = priceText(support);
  const resistanceText = priceText(resistance);
  const priceTextValue = priceText(livePrice);
  const distToSupport = support > 0 ? ((livePrice - support) / livePrice) * 100 : null;
  const distToResistance = resistance > 0 ? ((resistance - livePrice) / livePrice) * 100 : null;
  // 현재가 대비 지지/저항 위치(부호 포함): 지지는 보통 음수, 저항은 양수.
  const supportVsPrice = support > 0 ? ((support - livePrice) / livePrice) * 100 : null;
  const resistanceVsPrice = resistance > 0 ? ((resistance - livePrice) / livePrice) * 100 : null;
  const rangeSpan = resistance - support;
  const positionInRange = rangeSpan > 0 ? ((livePrice - support) / rangeSpan) * 100 : null;
  const positionOutOfRange = positionInRange != null && (positionInRange > 100 || positionInRange < 0);

  const verdictText = directionVerdictLabel(verdict.verdict, direction);
  const scoreText = scoreLabel(verdict.score);
  const rsi = finite(summary.rsi14) ? summary.rsi14 : null;
  const macd = finite(summary.macdHistogram) ? summary.macdHistogram : null;
  const volumeRatio = finite(summary.volumeRatio20) && summary.volumeRatio20 > 0 ? summary.volumeRatio20 : null;

  // 노이즈 필터 — 방향은 1H·4H·1D 추세가 정하고, 분봉은 진입 시점만 본다.
  const htfVerdict = higherTimeframeVerdict(rows);
  const noiseTimeframe = timeoutFrameKeys.has(input.timeframe ?? '')
    || /^[13]분/.test(input.timeframeLabel);
  const directionVerdict = verdict;
  // 비용 하한 — 왕복비용(수수료+세금+스프레드+슬리피지+펀딩+FX)의 3배 미만 목표 여지는 거래하지 않는다.
  const roundTripCostBps: Record<string, number> = { KR: 33, US: 7, SPOT: 20, FUTURES: 12 };
  const costBps = roundTripCostBps[input.market] ?? 33;
  const minTargetPct = (costBps / 100) * 3;
  const targetWidthPct = short
    ? (support > 0 ? ((livePrice - support) / livePrice) * 100 : null)
    : (resistance > 0 ? ((resistance - livePrice) / livePrice) * 100 : null);
  const costFloorBlocked = targetWidthPct == null || targetWidthPct < minTargetPct;
  // 방향 관점의 호재/악재 판정 (숏이면 하락 우위가 호재)
  const favorableScore = short ? -verdict.score : verdict.score;
  const htfFavorable = htfVerdict.used > 0 && (short ? -htfVerdict.score : htfVerdict.score) >= 0.25;
  const favorable = !costFloorBlocked && !noiseTimeframe && favorableScore >= 0.25 && htfFavorable;
  const unfavorable = favorableScore <= -0.25;
  const strong = Math.abs(verdict.score) >= 0.45 && verdict.agreementPercent >= 60 && htfFavorable;
  // 진입이 위험한 과열 구간: 롱은 RSI≥70, 숏은 RSI≤30(반등 위험)
  const overheated = rsi != null && (short ? rsi <= 30 : rsi >= 70);
  // 목표까지 남은 거리가 0~1.5%일 때만 '근접'으로 본다. 이미 목표를 넘어선 음수 거리를
  // 근접으로 잘못 읽어 "돌파 확인 전 추격 주의" 문구가 붙지 않게 한다.
  const nearTarget = short
    ? (distToSupport != null && distToSupport >= 0 && distToSupport <= 1.5)
    : (distToResistance != null && distToResistance >= 0 && distToResistance <= 1.5);

  const signalText = short ? directionSignalLabel(summary.signal, 'short') : directionSignalLabel(summary.signal, 'long');

  // 기준선(롱: 지지=무효화 / 저항=목표, 숏: 저항=무효화 / 지지=목표)
  const stopName = short ? '저항' : '지지';
  const stopLevel = short ? resistance : support;
  const stopText = short ? resistanceText : supportText;
  const targetName = short ? '지지' : '저항';
  const targetLevel = short ? support : resistance;
  const targetText = short ? supportText : resistanceText;
  const stopDistancePercent = short
    ? distToResistance
    : distToSupport;

  const holdingAvg = input.holding && finite(input.holding.averageEntryPrice) && input.holding.averageEntryPrice > 0
    ? input.holding.averageEntryPrice
    : null;
  const holdingQuantity = input.holding && finite(input.holding.quantity ?? null) ? input.holding.quantity! : null;
  const isHolding = input.holding != null;
  const hasAvg = holdingAvg != null;
  const priceVsAvg = hasAvg ? ((livePrice - holdingAvg!) / holdingAvg!) * 100 : null;
  // 보유의 실제 방향(계좌 side)이 있으면 그 방향을 우선한다 — 화면·화면 사이에 롱/숏이 갈리지 않게.
  const holdingSideRaw = String(input.holding?.side ?? '').trim().toLowerCase();
  const positionShort = holdingSideRaw === 'short' || holdingSideRaw === 'sell' || holdingSideRaw === 'sell_short'
    ? true
    : holdingSideRaw === 'long' || holdingSideRaw === 'buy' || holdingSideRaw === 'buy_long'
      ? false
      : short;
  // 레버리지는 확인된 양수(>1)일 때만 곱한다. 미확인은 원금 기준으로 계산한다.
  const holdingLeverageRaw = input.holding?.leverage;
  const holdingLeverage = finite(holdingLeverageRaw as number) && (holdingLeverageRaw as number) > 1
    ? (holdingLeverageRaw as number)
    : null;
  const pnlMultiplier = holdingLeverage ?? 1;
  // 포지션 손익: 숏은 가격 하락이 이익, 레버리지가 확인되면 등락률에 곱한다.
  const positionPnl = priceVsAvg == null ? null : (positionShort ? -priceVsAvg : priceVsAvg) * pnlMultiplier;

  // --- 결론(action) 결정 ------------------------------------------------
  let action: OpinionAction;
  let actionLabel: string;
  let actionTone: OpinionTone;
  let headline: string;

  const avgText = hasAvg ? priceText(holdingAvg) : null;
  const pnlText = positionPnl == null ? '—' : pctText(positionPnl);

  if (unfavorable) {
    if (isHolding) {
      action = 'reduce';
      actionLabel = short ? '숏 비중 축소·청산 검토' : '비중 축소·손절 검토';
      actionTone = 'error';
      headline = hasAvg
        ? `평단 ${avgText} 대비 ${pnlText} · 1분~일봉 종합 ${verdictText}(가중 ${scoreText})입니다. 종가가 ${stopName} ${stopText} ${short ? '위' : '아래'}로 마감하면 손실 확대를 막기 위해 ${short ? '숏 청산' : '비중 축소·손절'} 검토가 필요한 자리입니다.`
        : `1분~일봉 종합 ${verdictText}(가중 ${scoreText})입니다. 종가가 ${stopName} ${stopText} ${short ? '위' : '아래'}로 마감하면 ${short ? '숏 청산' : '비중 축소·손절'} 검토가 필요한 자리입니다. (평단 미확인으로 손익은 계산하지 않습니다)`;
    } else {
      action = 'wait';
      actionLabel = short ? '신규 숏 보류' : '신규 매수 보류';
      actionTone = 'error';
      // 현재가가 지지/저항 밖에 있는지 실제 값으로 확인해 문장을 만든다.
      // (하락 우위라고 해서 현재가가 항상 지지 아래에 있는 것은 아니다.)
      const belowSupport = livePrice < support;
      const aboveResistance = livePrice > resistance;
      headline = short
        ? (aboveResistance
          ? `1분~일봉 종합 ${verdictText}(가중 ${scoreText})입니다. 현재가가 저항 ${resistanceText} 위로 되돌아선 상태라 신규 숏 진입을 보류하고, 종가가 다시 저항 ${resistanceText} 아래로 마감하는지 기다리는 편이 안전합니다.`
          : `1분~일봉 종합 ${verdictText}(가중 ${scoreText})입니다. 저항 ${resistanceText} 부근까지 반등이 나오거나 종가가 저항 ${resistanceText} 아래로 마감하는지 확인한 뒤 숏 진입을 검토하는 편이 안전합니다.`)
        : (belowSupport
          ? `1분~일봉 종합 ${verdictText}(가중 ${scoreText})입니다. 현재가가 지지 ${supportText} 아래에 있어 신규 매수는 보류하고, 종가가 저항 ${resistanceText} 위로 회복될 때까지 기다리는 편이 안전합니다.`
          : `1분~일봉 종합 ${verdictText}(가중 ${scoreText})입니다. 현재가가 지지 ${supportText} 위에 있지만 하락 우위가 이어져 신규 매수는 보류하고, 지지 ${supportText} 위 반등 확인 또는 저항 ${resistanceText} 위 종가 회복을 기다리는 편이 안전합니다.`);
    }
  } else if (favorable) {
    if (isHolding) {
      if (!hasAvg) {
        action = 'hold';
        actionLabel = short ? '숏 보유 유지' : '보유 유지';
        actionTone = 'ok';
        headline = `1분~일봉 종합 ${verdictText}(가중 ${scoreText}) · 현재 ${timeframeLabel} ${summary.trend}(${directionTrendNote(summary.trend, direction)})입니다. 평단 미확인으로 손익·추가매수 기준은 계산하지 않고, ${stopName} ${stopText} ${short ? '위' : '아래'} 종가 이탈을 ${short ? '청산' : '손절'} 기준으로 봅니다.`;
      } else if (positionPnl != null && positionPnl < 0) {
        action = 'buy';
        actionLabel = short ? '숏 유지 · 추가 숏 검토' : '보유 · 추가매수 검토';
        actionTone = 'ok';
        headline = short
          ? `평단 ${avgText} 대비 ${pnlText} 구간이고 1분~일봉 종합 ${verdictText}(가중 ${scoreText})입니다. 저항 ${resistanceText} 아래에서 반등이 꺾이면 분할 추가 숏 검토 구간이고, 종가가 저항 ${resistanceText} 위로 마감하면 숏 청산 검토입니다.`
          : `평단 ${avgText} 대비 ${pnlText} 구간이고 1분~일봉 종합 ${verdictText}(가중 ${scoreText})입니다. 지지 ${supportText} 위에서 반등이 확인되면 평단을 낮추는 분할 추가매수 검토 구간이고, 종가가 지지 ${supportText} 아래로 마감하면 손절·비중 축소 검토입니다.`;
      } else {
        action = 'hold';
        actionLabel = short ? '숏 보유 유지' : '보유 유지';
        actionTone = 'ok';
        headline = short
          ? `평단 ${avgText} 대비 ${pnlText} 이익 구간 · 1분~일봉 종합 ${verdictText}(가중 ${scoreText})입니다. 하락 추세가 유지되는 동안 숏 보유 유지, 지지 ${supportText} 부근에서 일부 청산을 검토합니다.`
          : `평단 ${avgText} 대비 ${pnlText} 이익 구간 · 1분~일봉 종합 ${verdictText}(가중 ${scoreText})입니다. 추세가 유지되는 동안 보유 유지, 저항 ${resistanceText} 돌파 실패 시 일부 차익 실현을 검토합니다.`;
      }
    } else if (overheated) {
      action = 'wait';
      actionLabel = short ? '반등 대기' : '눌림 대기';
      actionTone = 'warn';
      headline = short
        ? `1분~일봉 종합 ${verdictText}(가중 ${scoreText}) · RSI ${Math.round(rsi!)}로 과매도 구간입니다. 저항 ${resistanceText} 부근까지 반등이 나오면 분할 숏 진입 검토, 지금 추격 숏은 피하는 구간입니다.`
        : `1분~일봉 종합 ${verdictText}(가중 ${scoreText}) · RSI ${Math.round(rsi!)}로 과열 구간입니다. 지지 ${supportText} 부근까지 눌림이 오면 분할 매수 검토, 지금 추격 매수는 피하는 구간입니다.`;
    } else {
      action = 'buy';
      actionLabel = short
        ? (strong ? '분할 숏 진입 검토' : '소액 분할 숏 검토')
        : (strong ? '분할 매수 검토' : '소액 분할 매수 검토');
      actionTone = 'ok';
      const targetCaution = nearTarget
        ? (short ? ` 지지 ${supportText} 부근이라 추가 하락 확인 전 추격은 주의.` : ` 저항 ${resistanceText} 부근이라 돌파 확인 전 추격은 주의.`)
        : '';
      headline = short
        ? `1분~일봉 종합 ${verdictText}(가중 ${scoreText}) · 현재 ${timeframeLabel} ${summary.trend} · 숏 신호 ${signalText}. ${stopName} ${stopText} 아래에서 분할 숏 진입 검토가 가능한 구간이고, 종가가 ${stopName} ${stopText} 위로 마감하면 무효화(손절 기준)입니다.${targetCaution}`
        : `1분~일봉 종합 ${verdictText}(가중 ${scoreText}) · 현재 ${timeframeLabel} ${summary.trend} · 신호 ${signalText}. ${stopName} ${stopText} 위에서 분할 매수 검토가 가능한 구간이고, 종가가 ${stopName} ${stopText} 아래로 마감하면 무효화(손절 기준)입니다.${targetCaution}`;
    }
  } else {
    action = isHolding ? 'hold' : 'wait';
    actionLabel = isHolding ? (short ? '숏 유지 · 관망' : '보유 유지 · 관망') : '관망';
    actionTone = 'warn';
    headline = isHolding
      ? (hasAvg
        ? `평단 ${avgText} 대비 ${pnlText} · 1분~일봉 종합 ${verdictText}(가중 ${scoreText})입니다. ${short ? '추가 숏은' : '추가매수는'} ${stopName} ${stopText} 확인 전까지 보류하고, ${targetName} ${targetText} 돌파 또는 ${stopName} ${stopText} 이탈 중 먼저 오는 신호를 따릅니다.`
        : `1분~일봉 종합 ${verdictText}(가중 ${scoreText})입니다. 평단 미확인으로 손익은 계산하지 않고, ${stopName} ${stopText} ~ ${targetName} ${targetText} 사이에서 방향 확인 전까지 보유 유지·관망이 우선입니다.`)
      : `시간봉 방향이 엇갈려 1분~일봉 종합 ${verdictText}(가중 ${scoreText})입니다. ${supportText} ~ ${resistanceText} 사이에서 돌파 또는 이탈이 확인되기 전까지 신규 진입은 관망이 우선입니다.`;
  }

  // --- 근거 줄 ----------------------------------------------------------
  const lines: OpinionLine[] = [];

  const timeframeDetail = rows
    .map((row) => (row.summary ? `${row.label} ${row.summary.trend}` : null))
    .filter((value): value is string => Boolean(value))
    .join(' · ');
  lines.push({
    key: 'timeframe',
    label: '다중 시간봉 종합',
    value: `${verdictText} ${scoreText}`,
    read: `${timeframeDetail} (사용 ${verdict.used}/${verdict.total}봉 · 상승 ${verdict.bullish} / 하락 ${verdict.bearish} / 중립 ${verdict.neutral})${verdict.calibrationNote ? ` · ${verdict.calibrationNote}` : ''}`,
    tone: directionVerdictTone(verdict.verdict, direction),
  });

  // 노이즈 필터 — 방향=1H·4H·1D 정렬, 진입=완료봉(5분·15분), 목표여지≥왕복비용×3.
  const htfScoreText = scoreLabel(htfVerdict.score);
  const noiseReasons: string[] = [];
  if (htfVerdict.used === 0) noiseReasons.push('1H·4H·1D 추세 없음 — 방향 보류');
  else if (!htfFavorable) noiseReasons.push(`1H·4H·1D ${higherTimeframeVerdict(rows).verdict}(${htfScoreText}) — 진입 방향과 불일치`);
  if (noiseTimeframe) noiseReasons.push(`${timeframeLabel}은(는) 노이즈 시간봉 — 진입은 5분·15분 완료봉`);
  if (costFloorBlocked) noiseReasons.push(`목표 여지 ${targetWidthPct == null ? '미확인' : `${Number(targetWidthPct.toFixed(1))}%`} < 왕복비용×3(${Number(minTargetPct.toFixed(1))}%, ${costBps}bp)`);
  lines.push({
    key: 'noise',
    label: '신호 노이즈 필터',
    value: noiseReasons.length ? '관찰' : '통과',
    read: noiseReasons.length
      ? `${noiseReasons.join(' · ')}. 규칙 통과 전에는 신규 진입 검토를 하지 않습니다.`
      : `방향 1H·4H·1D 정렬(${htfScoreText}) · 목표 여지 ${targetWidthPct == null ? '—' : `${Number(targetWidthPct.toFixed(1))}%`} ≥ 왕복비용×3(${Number(minTargetPct.toFixed(1))}%). 관측용 참고입니다.`,
    tone: noiseReasons.length ? 'warn' : 'ok',
  });

  // 13인 연구위원회 — 스캐너가 이 종목을 고를 때 위원회 합의가 있으면 함께 표시한다.
  const committee = input.evidence?.committee ?? null;
  if (committee) {
    const decisionLabel: Record<typeof committee.decision, string> = {
      CONSENSUS_SUPPORT: '합의 지지',
      CONTESTED: '의견 대립 · 보류',
      DISSENT: '반대 우세',
      BLOCK: '차단',
    };
    lines.push({
      key: 'committee',
      label: '13인 연구위원회',
      value: decisionLabel[committee.decision],
      read: `찬성 ${committee.support} · 반대 ${committee.oppose} · 중립 ${committee.neutral} · 합의 ${(committee.consensusScore * 100).toFixed(0)}%.${committee.chairNote ? ` ${committee.chairNote}` : ''} 규칙 기반 의견이며 주문 지시가 아닙니다.`,
      tone: committee.decision === 'CONSENSUS_SUPPORT' ? 'ok' : committee.decision === 'BLOCK' ? 'error' : 'warn',
    });
  }

  const currentReadParts: string[] = [];
  if (rsi != null) currentReadParts.push(`RSI ${Math.round(rsi)}`);
  if (macd != null) currentReadParts.push(`MACD hist ${macdReadText(macd)}`);
  if (volumeRatio != null) currentReadParts.push(`거래량 ${Number(volumeRatio.toFixed(1))}배`);
  if (summary.changePercent != null) currentReadParts.push(`직전 봉 대비 ${formatChartPercent(summary.changePercent)}`);
  lines.push({
    key: 'current',
    label: `현재 봉 (${timeframeLabel})`,
    value: `${summary.trend} · ${signalText}`,
    read: currentReadParts.length ? currentReadParts.join(' · ') : '계산된 보조지표 값이 없습니다.',
    tone: directionTrendTone(summary.trend, direction),
  });

  const rangeRead = positionInRange == null
    ? `현재가 ${priceTextValue}`
    : positionOutOfRange
      ? positionInRange! > 100
        ? `현재가가 봉 기준 저항 ${resistanceText} 위에 있습니다. 봉 마감까지 유지되면 돌파로 볼 수 있고, 다시 저항 아래로 들어오면 되돌림입니다.`
        : `현재가가 봉 기준 지지 ${supportText} 아래에 있습니다. 봉 마감까지 회복하지 못하면 이탈로 봅니다.`
      : positionInRange >= 80
        ? `범위 상단입니다. ${short ? `지지 ${supportText} 바로 위라 추가 하락이 나오면 청산 기준이 명확한 자리입니다.` : `저항 ${resistanceText} 바로 아래라 돌파 시 추세 연장, 막히면 되돌림이 나오는 자리입니다.`}`
        : positionInRange <= 20
          ? `범위 하단입니다. ${short ? `저항 ${resistanceText} 바로 아래라 반등이 나오면 숏 손절 기준이 명확한 자리입니다.` : `지지 ${supportText} 바로 위라 이탈하면 손절 기준이 명확한 자리입니다.`}`
          : `범위 중간입니다. ${supportText} ~ ${resistanceText} 사이입니다.`;
  lines.push({
    key: 'range',
    label: '지지~저항 위치',
    value: positionInRange == null
      ? priceTextValue
      : positionOutOfRange
        ? (positionInRange! > 100 ? '저항 위' : '지지 아래')
        : `${positionInRange.toFixed(0)}%`,
    read: `현재가 ${priceTextValue} · 지지 ${supportText}${supportVsPrice != null ? ` (${pctText(supportVsPrice, 1)})` : ''} · 저항 ${resistanceText}${resistanceVsPrice != null ? ` (${pctText(resistanceVsPrice, 1)})` : ''}. ${rangeRead}`,
    tone: positionOutOfRange ? 'warn' : 'idle',
  });

  const financials = input.evidence?.financials ?? null;
  if (financials) {
    const pieces: string[] = [];
    if (financials.revenueYoY != null) pieces.push(`매출 ${pctText(financials.revenueYoY, 1)}`);
    if (financials.operatingIncomeYoY != null) pieces.push(`영업이익 ${pctText(financials.operatingIncomeYoY, 1)}`);
    if (financials.netIncomeYoY != null) pieces.push(`순이익 ${pctText(financials.netIncomeYoY, 1)}`);
    const ratioPieces: string[] = [];
    if (financials.per != null) ratioPieces.push(`PER ${financials.per.toFixed(1)}배`);
    if (financials.pbr != null) ratioPieces.push(`PBR ${financials.pbr.toFixed(2)}배`);
    if (financials.roe != null) ratioPieces.push(`ROE ${financials.roe.toFixed(1)}%`);
    if (financials.debtRatio != null) ratioPieces.push(`부채비율 ${financials.debtRatio.toFixed(1)}%`);
    if (pieces.length || ratioPieces.length) {
      const solid = financials.operatingIncomeYoY ?? financials.netIncomeYoY ?? financials.revenueYoY;
      lines.push({
        key: 'financials',
        label: `재무 (${financials.period}년 연간)`,
        value: financials.revenueYoY != null
          ? `매출 ${pctText(financials.revenueYoY, 1)}`
          : pieces[0] ?? ratioPieces[0],
        read: `${[...pieces, ...ratioPieces].join(' · ') || '재무 지표 없음'} (${pieces.length ? '전년 대비, ' : ''}공시 재무 기준). 방향 점수에는 넣지 않고 실적 추세 참고로만 표시합니다.`,
        tone: solid == null ? 'idle' : solid > 0 ? 'ok' : 'error',
      });
    }
  }

  const flowRaw = input.evidence?.flow ?? null;
  const flows = Array.isArray(flowRaw) ? flowRaw.filter(Boolean) : flowRaw ? [flowRaw] : [];
  flows.forEach((flow, index) => {
    lines.push({
      // 기존 단일 수급 줄의 키('flow')는 그대로 두고, 두 번째부터만 번호를 붙인다.
      key: index === 0 ? 'flow' : `flow-${index + 1}`,
      label: flow.label,
      value: flow.value,
      read: flow.read,
      tone: flow.tone,
    });
  });

  const newsCount = input.evidence?.newsCount;
  const disclosureCount = input.evidence?.disclosureCount;
  if (newsCount != null || disclosureCount != null) {
    const caution = input.evidence?.cautionKeywords ?? [];
    // 공시 제공처가 없는 코인은 공시 0건이라고 쓰지 않고 뉴스·소셜 소식만 따로 적는다.
    const coinOnly = disclosureCount == null;
    const valueParts: string[] = [];
    if (disclosureCount != null) valueParts.push(`공시 ${disclosureCount}건`);
    if (newsCount != null) valueParts.push(`${coinOnly ? '뉴스·소셜' : '뉴스'} ${newsCount}건`);
    lines.push({
      key: 'newsDisclosure',
      label: coinOnly ? '최근 3일 코인 소식' : '최근 3일 뉴스·공시',
      value: valueParts.join(' · ') || '0건',
      read: caution.length
        ? `제목에 ${caution.map((keyword) => `'${keyword}'`).join(', ')}가 포함된 항목이 있습니다. 세부 내용은 아래 원문에서 확인하세요.`
        : '제목 기준 개수만 표시하며 뉴스·공시 방향 점수에는 넣지 않습니다.',
      tone: caution.length ? 'warn' : 'idle',
    });
  }

  // --- 내 평단 응대 ------------------------------------------------------
  const holdingLines: OpinionLine[] = [];
  if (isHolding) {
    if (hasAvg && positionPnl != null) {
      holdingLines.push({
        key: 'avg',
        label: '내 평단',
        value: `${positionShort ? '숏 평단' : '롱 평단'} ${avgText} · 현재가 대비 ${pnlText}${holdingLeverage != null ? ` (×${holdingLeverage})` : ''}`,
        read: `${positionPnl >= 0 ? '평가이익' : '평가손실'} 구간${holdingQuantity != null ? ` · 보유 수량 ${holdingQuantity.toLocaleString('ko-KR', { maximumFractionDigits: 8 })}` : ''}${holdingLeverage != null ? ` · 레버리지 ×${holdingLeverage} 반영` : ''}${positionShort ? ' (숏 포지션 기준: 가격 하락이 이익)' : ''}`,
        tone: positionPnl >= 0 ? 'ok' : 'error',
      });
    } else {
      holdingLines.push({
        key: 'avg',
        label: '내 평단',
        value: '평단 미확인',
        read: '계좌에서 평단가가 제공되지 않아 손익·추가매수·손절 가격을 계산하지 않습니다.',
        tone: 'idle',
      });
    }

    if (hasAvg && positionPnl != null) {
      holdingLines.push({
        key: 'add',
        label: short ? '추가 숏 조건' : '추가매수 조건',
        value: short
          ? `${stopName} ${stopText} 유지 + RSI 50 아래`
          : `${stopName} ${stopText} 유지 + RSI 50 위 회복`,
        read: short
          ? `종가가 ${timeframeLabel}에서 저항 ${resistanceText} 아래를 유지하고 RSI가 50 아래로 내려가면 분할 추가 숏 검토. 저항 ${resistanceText} 위로 종가 마감하면 추가 숏은 중단합니다.`
          : `종가가 ${timeframeLabel}에서 지지 ${supportText} 위를 유지하고 RSI가 50 위로 회복하면 평단을 낮추는 분할 추가매수 검토. 지지 ${supportText} 아래로 종가 마감하면 추가매수는 중단합니다.`,
        tone: 'idle',
      });
    }

    if (stopLevel > 0) {
      const hasTriggerPnl = hasAvg && holdingAvg != null;
      const triggerPnlPercent = hasTriggerPnl
        ? ((positionShort
          ? -((stopLevel - holdingAvg) / holdingAvg) * 100
          : ((stopLevel - holdingAvg) / holdingAvg) * 100)) * pnlMultiplier
        : null;
      holdingLines.push({
        key: 'stop',
        label: short ? '숏 청산(손절) 기준' : '손절 기준',
        value: `종가 ${short ? '>' : '<'} ${stopText}`,
        read: `${timeframeLabel} 종가가 ${stopName} ${stopText} ${short ? '위' : '아래'}로 마감하면 ${short ? '숏 청산' : '손절·비중 축소'} 검토.${stopDistancePercent != null ? ` 현재가에서 ${pctText(stopDistancePercent)} 거리.` : ''}${triggerPnlPercent != null ? ` 그 가격의 평단 대비 손익은 ${pctText(triggerPnlPercent)}입니다.` : ''}`,
        tone: 'warn',
      });
    }

    if (targetLevel > 0) {
      const targetDistancePercent = short
        ? (distToSupport != null ? -distToSupport : null)
        : distToResistance;
      const targetVsAvg = hasAvg && holdingAvg != null
        ? (positionShort ? -((targetLevel - holdingAvg) / holdingAvg) * 100 : ((targetLevel - holdingAvg) / holdingAvg) * 100) * pnlMultiplier
        : null;
      const targetReached = targetDistancePercent != null && targetDistancePercent < 0;
      holdingLines.push({
        key: 'target',
        label: short ? '숏 목표(익절) 참고' : '목표(익절) 참고',
        value: `${targetName} ${targetText}`,
        read: `${targetReached
          ? `현재가가 이미 ${targetName} ${targetText} ${short ? '아래' : '위'}에 있어 목표 구간에 들어왔습니다. `
          : targetDistancePercent != null ? `현재가에서 ${pctText(targetDistancePercent)} 구간. ` : ''}${targetVsAvg != null ? `그 가격의 평단 대비 손익은 ${pctText(targetVsAvg)}입니다. ` : ''}도달하면 일부 ${short ? '청산' : '차익 실현'}을 검토합니다.`,
        tone: targetReached ? 'warn' : 'idle',
      });
    }
  }

  return {
    action,
    actionLabel,
    actionTone,
    headline,
    lines,
    holdingLines,
    disclaimer,
  };
}
