/**
 * Bottom Hunter CRYPTO ULTIMATE — TYPE B: 눌림목 돌파형 검색 엔진(독립 모듈).
 *
 * 상승 추세(4H/1H 구조적 고점·저점 상승, 추세 지지 유지) +
 * 눌림(정상 조정, 조정 폭 사전 범위, 지지 유지, 조정 구간 거래량 감소, 매도 압력 약화) +
 * 재상승(매수 흐름 회복, CVD 상승 전환, VWAP 재회복, 직전 단기 고점 돌파, 돌파 시 거래대금 증가).
 *
 * - 상승 추세가 무너진 종목(구조 붕괴)은 필수조건 F + VETO 로 눌림목 오분류를 차단한다.
 * - 필수조건 F/U 가 하나라도 있으면 신호 없음.
 */
import { CRYPTO_STRATEGY_PARAMS, CRYPTO_TF_MS } from './crypto-config';
import type { CryptoCandle } from './crypto-data';
import {
  atrValues, averageQuoteVolume, computeCvdSeries, cvdTurnedUp, ema, lastNumber, rollingVwap,
  structureState,
} from './crypto-indicators';
import {
  failedIds, passedCount, unknownIds,
  type ConditionResult, type StrategyContext, type StrategyEvaluation,
} from './crypto-types';

const P = CRYPTO_STRATEGY_PARAMS.TYPE_B;
const T = P.thresholds;
export const TYPE_B_STRATEGY_VERSION = P.version;

function maxHighIndex(rows: readonly CryptoCandle[], from: number, toExclusive: number): number | null {
  let idx: number | null = null;
  for (let i = Math.max(0, from); i < Math.min(rows.length, toExclusive); i += 1) {
    if (idx === null || rows[i].high > rows[idx].high) idx = i;
  }
  return idx;
}
function minLowIndex(rows: readonly CryptoCandle[], from: number, toExclusive: number): number | null {
  let idx: number | null = null;
  for (let i = Math.max(0, from); i < Math.min(rows.length, toExclusive); i += 1) {
    if (idx === null || rows[i].low < rows[idx].low) idx = i;
  }
  return idx;
}
function maxHigh(rows: readonly CryptoCandle[], from: number, toExclusive: number): number | null {
  const idx = maxHighIndex(rows, from, toExclusive);
  return idx === null ? null : rows[idx].high;
}
function minLow(rows: readonly CryptoCandle[], from: number, toExclusive: number): number | null {
  const idx = minLowIndex(rows, from, toExclusive);
  return idx === null ? null : rows[idx].low;
}

export function evaluateTypeB(ctx: StrategyContext): StrategyEvaluation {
  const version = TYPE_B_STRATEGY_VERSION;
  const { m15, h1, h4, flow15m, orderbook } = ctx;
  const n = m15.length;
  const last = n > 0 ? m15[n - 1] : null;
  const required: ConditionResult[] = [];
  const confirms: ConditionResult[] = [];
  let vetoReason: string | null = null;

  if (n < 60 || !last) {
    return {
      strategy: 'TYPE_B', strategyVersion: version, signalBarTime: last?.time ?? null,
      signalBarCloseTime: last ? last.time + CRYPTO_TF_MS['15m'] : null,
      referencePrice: last?.close ?? null, direction: 'LONG',
      directionBasis: 'TYPE B 눌림목 돌파(롱 전용 패턴) — 상승 추세 재개 확인',
      required: [], confirms: [], requiredAllPassed: false,
      requiredPassedCount: 0, requiredTotal: 0, confirmPassedCount: 0, confirmTotal: 0,
      failedRequired: [], unknownRequired: [], unknownConfirms: [],
      score: null, scoreBasis: '15m 캔들 부족',
      invalidationPrice: null, invalidationSummary: 'NOT_COMPUTED_INSUFFICIENT_DATA',
      vetoReason: 'CANDLES_INSUFFICIENT', exitPolicyVersion: P.exit.version,
    };
  }

  const closes = m15.map((r) => r.close);
  const atr = lastNumber(atrValues(m15, T.atrPeriod));
  const vwapSeries = rollingVwap(m15, T.vwapWindow);
  const vwapLast = lastNumber(vwapSeries);
  const signalBarTime = last.time;
  const barMs = CRYPTO_TF_MS['15m'];
  const flowAligned = flow15m.length > 0 && flow15m[flow15m.length - 1].barTime === signalBarTime;
  const flowSeries = flowAligned ? computeCvdSeries(flow15m) : null;
  const lookback = T.flowLookbackBars;

  // ── 상승 추세 조건 ──
  const h4Struct = h4.length >= 30 ? structureState(h4, 2, 2) : null;
  const h1Struct = h1.length >= 30 ? structureState(h1, 2, 2) : null;

  // B1: 4H 상승 구조 (고점 상승 + 저점 상승 + 마지막 종가 > 마지막 스윙 저점)
  {
    let status: ConditionResult['status'] = 'U';
    let detail = '4H 데이터 부족';
    if (h4Struct && h4Struct.higherHigh !== null && h4Struct.higherLow !== null) {
      const h4LastClose = h4[h4.length - 1].close;
      const aboveSwingLow = h4Struct.lastSwingLow === null || h4LastClose > h4Struct.lastSwingLow;
      status = h4Struct.higherHigh && h4Struct.higherLow && aboveSwingLow ? 'T' : 'F';
      detail = `4H 고점 ${h4Struct.prevSwingHigh}→${h4Struct.lastSwingHigh} · 저점 ${h4Struct.prevSwingLow}→${h4Struct.lastSwingLow} · 종가 ${h4LastClose}`;
      if (!h4Struct.higherLow || !aboveSwingLow) vetoReason = 'H4_UPTREND_BROKEN';
    }
    required.push({ id: 'B1_UPTREND_4H', status, detail });
  }

  // B2: 1H 상승 구조
  {
    let status: ConditionResult['status'] = 'U';
    let detail = '1H 데이터 부족';
    if (h1Struct && h1Struct.higherHigh !== null && h1Struct.higherLow !== null) {
      const h1LastClose = h1[h1.length - 1].close;
      const aboveSwingLow = h1Struct.lastSwingLow === null || h1LastClose > h1Struct.lastSwingLow;
      status = h1Struct.higherHigh && h1Struct.higherLow && aboveSwingLow ? 'T' : 'F';
      detail = `1H 고점 ${h1Struct.prevSwingHigh}→${h1Struct.lastSwingHigh} · 저점 ${h1Struct.prevSwingLow}→${h1Struct.lastSwingLow} · 종가 ${h1LastClose}`;
      if (!h1Struct.higherLow || !aboveSwingLow) vetoReason = vetoReason ?? 'H1_UPTREND_BROKEN';
    }
    required.push({ id: 'B2_UPTREND_1H', status, detail });
  }

  // B3: 주요 추세 지지 유지 (1H 마지막 스윙 저점, 없으면 최근 12개 1H 저점)
  const supportLevel = h1Struct?.lastSwingLow ?? minLow(h1, h1.length - 12, h1.length);
  {
    let status: ConditionResult['status'] = 'U';
    let detail = '지지 레벨 데이터 부족';
    if (supportLevel !== null && supportLevel > 0 && h1.length >= 12) {
      const recentMinLow = minLow(m15, n - 12, n);
      const held = recentMinLow !== null && recentMinLow >= supportLevel * (1 - 0.005) && last.close > supportLevel;
      status = held ? 'T' : 'F';
      detail = `지지 ${supportLevel} · 최근 12봉 15m 최저 ${recentMinLow} · 종가 ${last.close}`;
      if (!held) vetoReason = vetoReason ?? 'SUPPORT_BROKEN';
    }
    required.push({ id: 'B3_SUPPORT_HELD', status, detail });
  }

  // ── 눌림 구조 계산(직전 상승 임펄스 → 조정) ──
  const impulseHighIdx = maxHighIndex(m15, n - 48, n - 4);
  let impulseHigh: number | null = null;
  let impulseStartLow: number | null = null;
  let pullbackLowIdx: number | null = null;
  let pullbackLow: number | null = null;
  let pullbackBars = 0;
  let retrace: number | null = null;
  if (impulseHighIdx !== null) {
    impulseHigh = m15[impulseHighIdx].high;
    impulseStartLow = minLow(m15, impulseHighIdx - 24, impulseHighIdx + 1);
    const plIdx = minLowIndex(m15, impulseHighIdx + 1, n);
    if (plIdx !== null) {
      pullbackLowIdx = plIdx;
      pullbackLow = m15[plIdx].low;
      pullbackBars = n - 1 - impulseHighIdx;
      if (impulseStartLow !== null && impulseHigh - impulseStartLow > 0) {
        retrace = (impulseHigh - pullbackLow) / (impulseHigh - impulseStartLow);
      }
    }
  }

  // B4: 정상 조정 — 직전 상승 이후 조정, 조정 폭이 사전 범위(20~61.8%) 이내
  {
    let status: ConditionResult['status'] = 'U';
    let detail = '임펄스/조정 구조 계산 불가';
    if (impulseHigh !== null && pullbackLow !== null && retrace !== null && pullbackBars > 0) {
      const inRange = retrace >= T.retraceMin && retrace <= T.retraceMax
        && pullbackBars >= T.pullbackMinBars && pullbackBars <= T.pullbackMaxBars
        && pullbackLow < impulseHigh;
      status = inRange ? 'T' : 'F';
      detail = `임펄스 고점 ${impulseHigh} → 조정 저점 ${pullbackLow} (${(retrace * 100).toFixed(1)}%, ${pullbackBars}봉; 허용 ${T.retraceMin * 100}~${T.retraceMax * 100}% · ${T.pullbackMinBars}~${T.pullbackMaxBars}봉)`;
    }
    required.push({ id: 'B4_NORMAL_PULLBACK', status, detail });
  }

  // B5: 조정 구간 거래대금 감소 — 조정 구간 평균 < 임펄스 구간 평균 × 0.8
  {
    let status: ConditionResult['status'] = 'U';
    let detail = '구간 거래대금 비교 불가';
    if (impulseHighIdx !== null && pullbackLowIdx !== null && pullbackLowIdx > impulseHighIdx) {
      const impulseFrom = Math.max(0, impulseHighIdx - Math.max(4, impulseHighIdx - (minLowIndex(m15, impulseHighIdx - 24, impulseHighIdx + 1) ?? impulseHighIdx - 4)));
      const impulseAvg = averageQuoteVolume(m15, impulseFrom, impulseHighIdx + 1);
      const pullbackAvg = averageQuoteVolume(m15, impulseHighIdx + 1, pullbackLowIdx + 1);
      if (impulseAvg !== null && pullbackAvg !== null && impulseAvg > 0) {
        status = pullbackAvg < impulseAvg * T.pullbackVolumeRatio ? 'T' : 'F';
        detail = `조정 평균 거래대금 ${pullbackAvg.toFixed(2)} vs 임펄스 평균 ${impulseAvg.toFixed(2)} (기준 ${T.pullbackVolumeRatio}배 미만)`;
      }
    }
    required.push({ id: 'B5_PULLBACK_VOLUME_DECLINE', status, detail });
  }

  // B6: 매도 압력 약화 (실제 taker sell volume)
  {
    let status: ConditionResult['status'] = 'U';
    let detail = 'taker 체결 데이터 없음(flow 미수집/부분 커버리지)';
    if (flowAligned && flow15m.length >= lookback + 2) {
      const m = flow15m.length;
      const avgSellRecent = (flow15m[m - 1].sellVolume + flow15m[m - 2].sellVolume) / 2;
      let prior = 0;
      for (let i = m - 2 - lookback; i < m - 2; i += 1) prior += flow15m[i].sellVolume;
      const avgSellPrior = prior / lookback;
      if (avgSellPrior > 0) {
        status = avgSellRecent < avgSellPrior * T.sellPressureRatio ? 'T' : 'F';
        detail = `최근2봉 매도체결 ${avgSellRecent.toFixed(4)} vs 이전${lookback}봉 평균 ${avgSellPrior.toFixed(4)} (기준 ${T.sellPressureRatio}배 미만)`;
      } else detail = '이전 구간 매도체결 0 — 비교 불가';
    }
    required.push({ id: 'B6_SELL_PRESSURE_WEAK', status, detail });
  }

  // B7: 매수 흐름 회복
  {
    let status: ConditionResult['status'] = 'U';
    let detail = 'taker 체결 데이터 없음(flow 미수집/부분 커버리지)';
    if (flowAligned && flow15m.length >= lookback + 2) {
      const m = flow15m.length;
      const avgBuyRecent = (flow15m[m - 1].buyVolume + flow15m[m - 2].buyVolume) / 2;
      let prior = 0;
      for (let i = m - 2 - lookback; i < m - 2; i += 1) prior += flow15m[i].buyVolume;
      const avgBuyPrior = prior / lookback;
      if (avgBuyPrior > 0) {
        status = avgBuyRecent >= avgBuyPrior * T.buyVolumeRatio ? 'T' : 'F';
        detail = `최근2봉 매수체결 ${avgBuyRecent.toFixed(4)} vs 이전${lookback}봉 평균 ${avgBuyPrior.toFixed(4)} (기준 ${T.buyVolumeRatio}배 이상)`;
      } else detail = '이전 구간 매수체결 0 — 비교 불가';
    }
    required.push({ id: 'B7_BUY_FLOW_RECOVERY', status, detail });
  }

  // B8: CVD 상승 전환
  {
    let status: ConditionResult['status'] = 'U';
    let detail = 'taker 체결 데이터 없음(flow 미수집/부분 커버리지)';
    if (flowAligned && flowSeries && flowSeries.barTimes[flowSeries.barTimes.length - 1] === signalBarTime) {
      status = cvdTurnedUp(flowSeries);
      const m = flowSeries.cvd.length;
      detail = `CVD ${flowSeries.cvd[m - 2]?.toFixed(4)} → ${flowSeries.cvd[m - 1]?.toFixed(4)} · delta ${flowSeries.delta[m - 1]?.toFixed(4)}`;
    }
    required.push({ id: 'B8_CVD_TURN_UP', status, detail });
  }

  // B9: VWAP 재회복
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
    required.push({ id: 'B9_VWAP_RECLAIM', status, detail });
  }

  // B10: 직전 단기 고점 돌파
  const breakoutLevel = maxHigh(m15, n - 1 - T.resistanceWindow, n - 1);
  {
    let status: ConditionResult['status'] = 'U';
    let detail = '저항 데이터 부족';
    if (breakoutLevel !== null) {
      status = last.close > breakoutLevel ? 'T' : 'F';
      detail = `종가 ${last.close} vs 직전${T.resistanceWindow}봉 고점 ${breakoutLevel}`;
    }
    required.push({ id: 'B10_BREAKOUT', status, detail });
  }

  // B11: 돌파 시 거래대금 증가
  {
    const avgPrev = averageQuoteVolume(m15, n - 9, n - 1);
    let status: ConditionResult['status'] = 'U';
    let detail = '거래대금 비교 데이터 부족';
    if (avgPrev !== null) {
      status = avgPrev > 0 && last.quoteVolume >= avgPrev * T.breakoutTurnoverRatio ? 'T' : 'F';
      detail = `신호봉 거래대금 ${last.quoteVolume.toFixed(2)} vs 직전8봉 평균 ${avgPrev.toFixed(2)} (기준 ${T.breakoutTurnoverRatio}배)`;
    }
    required.push({ id: 'B11_BREAKOUT_TURNOVER_INCREASE', status, detail });
  }

  // ── 추가 확인 조건 ──
  {
    let status: ConditionResult['status'] = 'U';
    let detail = '4H 데이터 부족';
    if (h4.length >= 21) {
      const e20 = lastNumber(ema(h4.map((r) => r.close), 20));
      if (e20 !== null) {
        const c = h4[h4.length - 1].close;
        status = c > e20 ? 'T' : 'F'; detail = `4H 종가 ${c} vs EMA20 ${e20.toFixed(6)}`;
      }
    }
    confirms.push({ id: 'B-C1_H4_ABOVE_EMA20', status, detail });
  }
  {
    let status: ConditionResult['status'] = 'U';
    let detail = '1H 데이터 부족';
    if (h1.length >= 50) {
      const e50 = lastNumber(ema(h1.map((r) => r.close), 50));
      if (e50 !== null) {
        const c = h1[h1.length - 1].close;
        status = c > e50 ? 'T' : 'F'; detail = `1H 종가 ${c} vs EMA50 ${e50.toFixed(6)}`;
      }
    }
    confirms.push({ id: 'B-C2_H1_ABOVE_EMA50', status, detail });
  }
  {
    let status: ConditionResult['status'] = 'U';
    let detail = '호가 스냅샷 없음';
    if (orderbook) {
      const bid = orderbook.bidDepthQuote; const ask = orderbook.askDepthQuote;
      status = bid >= ask && bid > 0 ? 'T' : 'F';
      detail = `매수잔량 ${bid.toFixed(2)} vs 매도잔량 ${ask.toFixed(2)} · 스프레드 ${orderbook.spreadBps?.toFixed(2) ?? 'UNKNOWN'}bps`;
    }
    confirms.push({ id: 'B-C3_ORDERBOOK_BID_DOMINANCE', status, detail });
  }
  {
    const higherLow = n >= 2 ? last.low > m15[n - 2].low : null;
    confirms.push({
      id: 'B-C4_HIGHER_LOW', status: higherLow === null ? 'U' : (higherLow ? 'T' : 'F'),
      detail: n >= 2 ? `신호봉 저가 ${last.low} vs 직전봉 저가 ${m15[n - 2].low}` : '봉 부족',
    });
  }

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

  let invalidationPrice: number | null = null;
  let invalidationSummary = 'NOT_COMPUTED';
  const baseLow = pullbackLow ?? minLow(m15, n - 24, n);
  if (baseLow !== null && atr !== null && atr > 0) {
    const raw = baseLow - P.exit.invalidationAtrMult * atr;
    const lowerBound = last.close * (1 - P.exit.maxStopPct);
    const upperBound = last.close * (1 - P.exit.minStopPct);
    invalidationPrice = Math.min(upperBound, Math.max(lowerBound, raw));
    invalidationSummary = `조정 저점 ${baseLow} − ${P.exit.invalidationAtrMult}×ATR ${atr.toFixed(6)} = ${raw.toFixed(6)} → 손절 범위(${(P.exit.minStopPct * 100).toFixed(1)}~${(P.exit.maxStopPct * 100).toFixed(1)}%) 클램프 ${invalidationPrice.toFixed(6)} (${P.exit.version})`;
  }

  return {
    strategy: 'TYPE_B', strategyVersion: version,
    signalBarTime, signalBarCloseTime: signalBarTime + barMs,
    referencePrice: last.close, direction: 'LONG',
    directionBasis: 'TYPE B 눌림목 돌파 롱 패턴(4H/1H 상승 구조 + 정상 조정 + 재돌파 확인)',
    required, confirms, requiredAllPassed,
    requiredPassedCount: requiredPassed, requiredTotal: required.length,
    confirmPassedCount: passedCount(confirms), confirmTotal: confirms.length,
    failedRequired: failedIds(required), unknownRequired: unknownIds(required),
    unknownConfirms: unknownIds(confirms),
    score, scoreBasis, invalidationPrice, invalidationSummary,
    vetoReason, exitPolicyVersion: P.exit.version,
  };
}
