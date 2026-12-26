/**
 * Bottom Hunter CRYPTO ULTIMATE — TYPE A: 바닥 반전형 검색 엔진(독립 모듈).
 *
 * 구조(하락 둔화·저점 갱신 실패·저점 방어·단기 저항 회복·단기 추세 전환) +
 * 수급(매도 압력 감소·매수 체결량 증가·CVD 상승 전환·거래대금 재유입·VWAP 회복) +
 * 돌파 확인(직전 단기 고점 돌파·돌파 시 거래대금 증가·돌파 후 가격 유지).
 *
 * - 필수조건이 하나라도 F 또는 U 이면 신호 없음(점수로 통과 불가).
 * - 단순 낙폭 과대만으로는 생성되지 않는다: 직전 하락 추세(A1)와 저점 방어/돌파 확인이 모두 필요하다.
 * - 데이터가 없으면 U(UNKNOWN). 0/F 로 대체하지 않는다.
 */
import { CRYPTO_STRATEGY_PARAMS, CRYPTO_TF_MS } from './crypto-config';
import type { CryptoCandle } from './crypto-data';
import {
  atrValues, averageQuoteVolume, computeCvdSeries, cvdTurnedUp, ema, lastNumber, rollingVwap,
} from './crypto-indicators';
import {
  failedIds, passedCount, unknownIds,
  type ConditionResult, type StrategyContext, type StrategyEvaluation,
} from './crypto-types';

const P = CRYPTO_STRATEGY_PARAMS.TYPE_A;
const T = P.thresholds;
export const TYPE_A_STRATEGY_VERSION = P.version;

function maxHigh(rows: readonly CryptoCandle[], from: number, toExclusive: number): number | null {
  let m: number | null = null;
  for (let i = Math.max(0, from); i < Math.min(rows.length, toExclusive); i += 1) {
    m = m === null ? rows[i].high : Math.max(m, rows[i].high);
  }
  return m;
}
function minLow(rows: readonly CryptoCandle[], from: number, toExclusive: number): number | null {
  let m: number | null = null;
  for (let i = Math.max(0, from); i < Math.min(rows.length, toExclusive); i += 1) {
    m = m === null ? rows[i].low : Math.min(m, rows[i].low);
  }
  return m;
}

export function evaluateTypeA(ctx: StrategyContext): StrategyEvaluation {
  const version = TYPE_A_STRATEGY_VERSION;
  const { m15, h1, h4, flow15m, orderbook } = ctx;
  const n = m15.length;
  const last = n > 0 ? m15[n - 1] : null;
  const required: ConditionResult[] = [];
  const confirms: ConditionResult[] = [];
  let vetoReason: string | null = null;

  if (n < 60 || !last) {
    const base: StrategyEvaluation = {
      strategy: 'TYPE_A', strategyVersion: version, signalBarTime: last?.time ?? null,
      signalBarCloseTime: last ? last.time + CRYPTO_TF_MS['15m'] : null,
      referencePrice: last?.close ?? null, direction: 'LONG',
      directionBasis: 'TYPE A 바닥 반전(롱 전용 패턴) — 상승 전환 확인',
      required: [], confirms: [], requiredAllPassed: false,
      requiredPassedCount: 0, requiredTotal: 0, confirmPassedCount: 0, confirmTotal: 0,
      failedRequired: [], unknownRequired: [], unknownConfirms: [],
      score: null, scoreBasis: '15m 캔들 부족',
      invalidationPrice: null, invalidationSummary: 'NOT_COMPUTED_INSUFFICIENT_DATA',
      vetoReason: 'CANDLES_INSUFFICIENT', exitPolicyVersion: P.exit.version,
    };
    return base;
  }

  const closes = m15.map((r) => r.close);
  const ema9 = ema(closes, 9);
  const ema20 = ema(closes, 20);
  const atrSeries = atrValues(m15, T.atrPeriod);
  const atr = lastNumber(atrSeries);
  const vwapSeries = rollingVwap(m15, T.vwapWindow);
  const vwapLast = lastNumber(vwapSeries);
  const signalBarTime = last.time;
  const barMs = CRYPTO_TF_MS['15m'];

  // flow 조건은 신호 봉과 같은 15m 버킷의 완전 커버리지 데이터가 있어야 한다.
  const flowAligned = flow15m.length > 0 && flow15m[flow15m.length - 1].barTime === signalBarTime;
  const flowSeries = flowAligned ? computeCvdSeries(flow15m) : null;
  const lookback = T.flowLookbackBars;

  // ── 구조 조건 ──
  // A1: 직전 하락 추세 + 하락 둔화. 상승 추세 종목은 F 로 차단한다(오분류 방지).
  {
    let status: ConditionResult['status'] = 'U';
    let detail = '15m/1H 데이터 부족';
    if (n >= 17 && h1.length >= 25) {
      const retLast8 = closes[n - 1] / closes[n - 9] - 1;
      const retPrev8 = closes[n - 9] / closes[n - 17] - 1;
      const h1Now = h1[h1.length - 1].close;
      const h1Past = h1[h1.length - 25].close;
      const priorDowntrend = h1Now < h1Past;
      const decelerating = retPrev8 < 0 && retLast8 > retPrev8;
      if (!priorDowntrend) {
        status = 'F'; detail = `직전 하락 추세 없음(1H 24봉 ${((h1Now / h1Past - 1) * 100).toFixed(2)}%) — 바닥 반전 대상 아님`;
      } else {
        status = decelerating ? 'T' : 'F';
        detail = `1H 24봉 ${((h1Now / h1Past - 1) * 100).toFixed(2)}% / 15m 직전8봉 ${(retPrev8 * 100).toFixed(2)}% → 최근8봉 ${(retLast8 * 100).toFixed(2)}%`;
      }
    }
    required.push({ id: 'A1_DECLINE_DECELERATION', status, detail });
  }

  // A2: 저점 갱신 실패 — 최근 8봉 저점 > 그 이전 24봉 저점, 그리고 신호 봉이 최저점을 다시 찍지 않음
  const recentLow = minLow(m15, n - 8, n);
  const priorLow = minLow(m15, n - 32, n - 8);
  {
    let status: ConditionResult['status'] = 'U';
    let detail = '저점 비교 데이터 부족';
    if (recentLow !== null && priorLow !== null) {
      const notUpdated = recentLow > priorLow;
      const currentAboveLow = last.low > recentLow;
      status = notUpdated && currentAboveLow ? 'T' : 'F';
      detail = `최근8봉 저점 ${recentLow} vs 이전24봉 저점 ${priorLow} · 신호봉 저가 ${last.low}`;
    }
    required.push({ id: 'A2_LOW_NOT_UPDATED', status, detail });
  }

  // A3: 저점 방어 — 최저점 대비 ATR 이상 이탈하지 않고 종가 유지
  {
    let status: ConditionResult['status'] = 'U';
    let detail = 'ATR 계산 불가';
    if (recentLow !== null && atr !== null && atr > 0) {
      const defended = last.close > recentLow + 0.5 * atr
        && m15.slice(n - 4).every((row) => row.close > recentLow);
      status = defended ? 'T' : 'F';
      detail = `종가 ${last.close} vs 저점 ${recentLow}+0.5ATR(${(recentLow + 0.5 * atr).toFixed(6)})`;
    }
    required.push({ id: 'A3_LOW_DEFENDED', status, detail });
  }

  // A4: 단기 저항 회복 — 최근 3봉 내 EMA20 상향 회복 + EMA20 상승 전환
  {
    const e20Now = lastNumber(ema20);
    const e20Prev2 = lastNumber(ema20, 2);
    let status: ConditionResult['status'] = 'U';
    let detail = 'EMA20 데이터 부족';
    if (e20Now !== null && e20Prev2 !== null) {
      let reclaimed = false;
      for (let k = 1; k <= 3 && n - 1 - k >= 0; k += 1) {
        const idx = n - 1 - k;
        const e = ema20[idx];
        if (typeof e === 'number' && m15[idx].close <= e) { reclaimed = true; break; }
      }
      const rising = e20Now > e20Prev2;
      status = reclaimed && rising && last.close > e20Now ? 'T' : 'F';
      detail = `종가 ${last.close} vs EMA20 ${e20Now.toFixed(6)} · 최근3봉 내 회복 ${reclaimed} · EMA20 상승 ${rising}`;
    }
    required.push({ id: 'A4_SHORT_RESISTANCE_RECOVERED', status, detail });
  }

  // A5: 단기 추세 전환 — EMA9 > EMA20, EMA9 상승, 최근 8봉 대비 상승
  {
    const e9Now = lastNumber(ema9);
    const e9Prev2 = lastNumber(ema9, 2);
    const e20Now = lastNumber(ema20);
    let status: ConditionResult['status'] = 'U';
    let detail = 'EMA 데이터 부족';
    if (e9Now !== null && e9Prev2 !== null && e20Now !== null) {
      const turned = e9Now > e20Now && e9Now > e9Prev2 && closes[n - 1] > closes[n - 9];
      status = turned ? 'T' : 'F';
      detail = `EMA9 ${e9Now.toFixed(6)} vs EMA20 ${e20Now.toFixed(6)} · 8봉 변화 ${(((closes[n - 1] / closes[n - 9]) - 1) * 100).toFixed(2)}%`;
    }
    required.push({ id: 'A5_SHORT_TREND_TURN', status, detail });
  }

  // A6: 매도 체결 압력 감소 (실제 taker sell volume)
  {
    let status: ConditionResult['status'] = 'U';
    let detail = 'taker 체결 데이터 없음(flow 미수집/부분 커버리지)';
    if (flowAligned && flow15m.length >= lookback + 2) {
      const m = flow15m.length;
      const avgSellRecent = (flow15m[m - 1].sellVolume + flow15m[m - 2].sellVolume) / 2;
      let prior = 0;
      for (let i = m - 2 - lookback; i < m - 2; i += 1) prior += flow15m[i].sellVolume;
      const avgSellPrior = prior / lookback;
      status = avgSellPrior > 0 && avgSellRecent < avgSellPrior * T.sellPressureRatio ? 'T' : 'F';
      detail = `최근2봉 매도체결 ${avgSellRecent.toFixed(4)} vs 이전${lookback}봉 평균 ${avgSellPrior.toFixed(4)} (기준 ${T.sellPressureRatio}배 미만)`;
      if (!(avgSellPrior > 0)) { status = 'U'; detail = '이전 구간 매도체결 0 — 비교 불가'; }
    }
    required.push({ id: 'A6_SELL_PRESSURE_DECREASING', status, detail });
  }

  // A7: 매수 체결량 증가 (실제 taker buy volume)
  {
    let status: ConditionResult['status'] = 'U';
    let detail = 'taker 체결 데이터 없음(flow 미수집/부분 커버리지)';
    if (flowAligned && flow15m.length >= lookback + 2) {
      const m = flow15m.length;
      const avgBuyRecent = (flow15m[m - 1].buyVolume + flow15m[m - 2].buyVolume) / 2;
      let prior = 0;
      for (let i = m - 2 - lookback; i < m - 2; i += 1) prior += flow15m[i].buyVolume;
      const avgBuyPrior = prior / lookback;
      status = avgBuyPrior > 0 && avgBuyRecent >= avgBuyPrior * T.buyVolumeRatio ? 'T' : 'F';
      detail = `최근2봉 매수체결 ${avgBuyRecent.toFixed(4)} vs 이전${lookback}봉 평균 ${avgBuyPrior.toFixed(4)} (기준 ${T.buyVolumeRatio}배 이상)`;
      if (!(avgBuyPrior > 0)) { status = 'U'; detail = '이전 구간 매수체결 0 — 비교 불가'; }
    }
    required.push({ id: 'A7_BUY_VOLUME_INCREASING', status, detail });
  }

  // A8: CVD 상승 전환
  {
    let status: ConditionResult['status'] = 'U';
    let detail = 'taker 체결 데이터 없음(flow 미수집/부분 커버리지)';
    if (flowAligned && flowSeries && flowSeries.barTimes[flowSeries.barTimes.length - 1] === signalBarTime) {
      status = cvdTurnedUp(flowSeries);
      const m = flowSeries.cvd.length;
      detail = `CVD ${flowSeries.cvd[m - 2]?.toFixed(4)} → ${flowSeries.cvd[m - 1]?.toFixed(4)} · delta ${flowSeries.delta[m - 1]?.toFixed(4)}`;
    }
    required.push({ id: 'A8_CVD_TURN_UP', status, detail });
  }

  // A9: 거래대금 재유입 — 신호봉 거래대금 ≥ 직전 6봉 평균 × 1.5
  {
    const avgPrev = averageQuoteVolume(m15, n - 7, n - 1);
    let status: ConditionResult['status'] = 'U';
    let detail = '거래대금 비교 데이터 부족';
    if (avgPrev !== null) {
      status = avgPrev > 0 && last.quoteVolume >= avgPrev * T.turnoverReinflowRatio ? 'T' : 'F';
      detail = `신호봉 거래대금 ${last.quoteVolume.toFixed(2)} vs 직전6봉 평균 ${avgPrev.toFixed(2)} (기준 ${T.turnoverReinflowRatio}배)`;
    }
    required.push({ id: 'A9_TURNOVER_REINFLOW', status, detail });
  }

  // A10: VWAP 회복 — 직전 3봉 중 VWAP 아래 종가가 있었고 신호봉 종가가 VWAP 위
  {
    let status: ConditionResult['status'] = 'U';
    let detail = 'VWAP 계산 불가';
    if (vwapLast !== null) {
      let wasBelow = false;
      for (let k = 2; k <= 4 && n - 1 - k >= 0; k += 1) {
        const idx = n - 1 - k;
        const v = vwapSeries[idx];
        if (typeof v === 'number' && m15[idx].close < v) { wasBelow = true; break; }
      }
      status = last.close > vwapLast && wasBelow ? 'T' : 'F';
      detail = `종가 ${last.close} vs VWAP(${T.vwapWindow}봉) ${vwapLast.toFixed(6)} · 직전 VWAP 하회 이력 ${wasBelow}`;
    }
    required.push({ id: 'A10_VWAP_RECOVERY', status, detail });
  }

  // A11: 직전 단기 고점 돌파
  const breakoutLevel = maxHigh(m15, n - 1 - T.resistanceWindow, n - 1);
  {
    let status: ConditionResult['status'] = 'U';
    let detail = '저항 데이터 부족';
    if (breakoutLevel !== null) {
      status = last.close > breakoutLevel ? 'T' : 'F';
      detail = `종가 ${last.close} vs 직전${T.resistanceWindow}봉 고점 ${breakoutLevel}`;
    }
    required.push({ id: 'A11_BREAKOUT', status, detail });
  }

  // A12: 돌파 시 거래대금 증가 — 신호봉 거래대금 ≥ 직전 8봉 평균 × 1.3
  {
    const avgPrev = averageQuoteVolume(m15, n - 9, n - 1);
    let status: ConditionResult['status'] = 'U';
    let detail = '거래대금 비교 데이터 부족';
    if (avgPrev !== null) {
      status = avgPrev > 0 && last.quoteVolume >= avgPrev * T.breakoutTurnoverRatio ? 'T' : 'F';
      detail = `신호봉 거래대금 ${last.quoteVolume.toFixed(2)} vs 직전8봉 평균 ${avgPrev.toFixed(2)} (기준 ${T.breakoutTurnoverRatio}배)`;
    }
    required.push({ id: 'A12_BREAKOUT_TURNOVER_INCREASE', status, detail });
  }

  // A13: 돌파 후 가격 유지 — 종가가 돌파 레벨 위 유지 + 양봉
  {
    let status: ConditionResult['status'] = 'U';
    let detail = '돌파 레벨 계산 불가';
    if (breakoutLevel !== null) {
      const held = last.close >= breakoutLevel && last.close >= last.open;
      status = held ? 'T' : 'F';
      detail = `종가 ${last.close} ≥ 돌파레벨 ${breakoutLevel} · 양봉 ${last.close >= last.open}`;
    }
    required.push({ id: 'A13_POST_BREAKOUT_HOLD', status, detail });
  }

  // ── 추가 확인 조건(사전 등록) ──
  {
    let status: ConditionResult['status'] = 'U';
    let detail = '1H 데이터 부족';
    if (h1.length >= 21) {
      const h1Close = h1[h1.length - 1].close;
      const e20 = lastNumber(ema(h1.map((r) => r.close), 20));
      if (e20 !== null) { status = h1Close > e20 ? 'T' : 'F'; detail = `1H 종가 ${h1Close} vs EMA20 ${e20.toFixed(6)}`; }
    }
    confirms.push({ id: 'A-C1_H1_STRUCTURE_RECOVERY', status, detail });
  }
  {
    let status: ConditionResult['status'] = 'U';
    let detail = '4H 데이터 부족';
    if (h4.length >= 2) {
      const cur = h4[h4.length - 1]; const prev = h4[h4.length - 2];
      const easing = cur.close >= prev.close || cur.low > prev.low;
      status = easing ? 'T' : 'F';
      detail = `4H 종가 ${prev.close}→${cur.close} · 저가 ${prev.low}→${cur.low}`;
    }
    confirms.push({ id: 'A-C2_H4_DOWNTREND_EASING', status, detail });
  }
  {
    let status: ConditionResult['status'] = 'U';
    let detail = '호가 스냅샷 없음';
    if (orderbook) {
      const bid = orderbook.bidDepthQuote; const ask = orderbook.askDepthQuote;
      status = bid >= ask && bid > 0 ? 'T' : 'F';
      detail = `매수잔량 ${bid.toFixed(2)} vs 매도잔량 ${ask.toFixed(2)} · 스프레드 ${orderbook.spreadBps?.toFixed(2) ?? 'UNKNOWN'}bps`;
    }
    confirms.push({ id: 'A-C3_ORDERBOOK_BID_DOMINANCE', status, detail });
  }
  {
    const higherLow = n >= 2 ? last.low > m15[n - 2].low : null;
    confirms.push({
      id: 'A-C4_HIGHER_LOW', status: higherLow === null ? 'U' : (higherLow ? 'T' : 'F'),
      detail: n >= 2 ? `신호봉 저가 ${last.low} vs 직전봉 저가 ${m15[n - 2].low}` : '봉 부족',
    });
  }

  // ── 점수(모든 필수조건 T 일 때만) + 가중 정규화 ──
  const requiredPassed = passedCount(required);
  const requiredAllPassed = required.length > 0 && required.every((r) => r.status === 'T');
  let score: number | null = null;
  let scoreBasis = '필수조건 미충족 — 점수 미산출(점수로 통과 불가)';
  if (requiredAllPassed) {
    let weighted = 0; let total = 0;
    for (const r of required) { const w = P.weights[r.id] ?? 0; weighted += w * (r.status === 'T' ? 1 : 0); total += w; }
    for (const c of confirms) { const w = P.weights[c.id] ?? 0; weighted += w * (c.status === 'T' ? 1 : 0); total += w; }
    score = total > 0 ? Math.round((weighted / total) * 1000) / 10 : null;
    scoreBasis = '가중 점수(필수조건 전부 T + 추가 확인 통과율)';
  }

  // ── 무효화(손절) 가격: 최근 저점 − 0.5 ATR, 전략 손절 한도로 클램프 ──
  let invalidationPrice: number | null = null;
  let invalidationSummary = 'NOT_COMPUTED';
  if (recentLow !== null && atr !== null && atr > 0) {
    const raw = recentLow - P.exit.invalidationAtrMult * atr;
    const lowerBound = last.close * (1 - P.exit.maxStopPct);
    const upperBound = last.close * (1 - P.exit.minStopPct);
    invalidationPrice = Math.min(upperBound, Math.max(lowerBound, raw));
    invalidationSummary = `최근 8봉 저점 ${recentLow} − ${P.exit.invalidationAtrMult}×ATR ${atr.toFixed(6)} = ${raw.toFixed(6)} → 손절 범위(${(P.exit.minStopPct * 100).toFixed(1)}~${(P.exit.maxStopPct * 100).toFixed(1)}%) 클램프 ${invalidationPrice.toFixed(6)} (${P.exit.version})`;
  }

  if (required.some((r) => r.id === 'A1_DECLINE_DECELERATION' && r.status === 'F' && r.detail.includes('직전 하락 추세 없음'))) {
    vetoReason = 'NO_PRIOR_DOWNTREND';
  }

  return {
    strategy: 'TYPE_A', strategyVersion: version,
    signalBarTime, signalBarCloseTime: signalBarTime + barMs,
    referencePrice: last.close, direction: 'LONG',
    directionBasis: 'TYPE A 바닥 반전 롱 패턴(하락 둔화 + 저점 방어 + 돌파 확인)',
    required, confirms, requiredAllPassed,
    requiredPassedCount: requiredPassed, requiredTotal: required.length,
    confirmPassedCount: passedCount(confirms), confirmTotal: confirms.length,
    failedRequired: failedIds(required), unknownRequired: unknownIds(required),
    unknownConfirms: unknownIds(confirms),
    score, scoreBasis, invalidationPrice, invalidationSummary,
    vetoReason, exitPolicyVersion: P.exit.version,
  };
}
