// RESEARCH_OOS_GATE_V1 — 연구 결과의 OOS/paper-forward 승격 게이트(순수 모듈).
// 권장 기준(2026-12-09 승인):
//   - OOS 기간 최근 6개월, 워크포워드 3폴드
//   - 최소 거래 100건
//   - PBO ≤ 0.5, Deflated Sharpe > 0 (비용 반영 후)
//   - paper-forward 2주 연속 순수익 양수, 최대낙폭 15% 이내
// 원칙:
//   - 값이 없으면 0으로 대체하지 않고 INSUFFICIENT 로 남긴다(null-before-zero).
//   - 누설(look-ahead) 신호가 있으면 다른 수치와 무관하게 FAIL.
//   - 판정은 승격 허가가 아니라 '검토 가능' 표시일 뿐이며 집행 권한이 없다.

export const RESEARCH_OOS_GATE_CONTRACT_V1 = 'RESEARCH_OOS_GATE_V1';

export const OOS_GATE_DEFAULTS_V1 = Object.freeze({
  oosMonths: 6,
  walkForwardFolds: 3,
  minTrades: 100,
  maxPbo: 0.5,
  minDeflatedSharpe: 0,
  paperForwardWeeks: 2,
  maxDrawdownPct: 15,
});

export const OOS_GATE_STATES_V1 = Object.freeze(['PASS', 'INSUFFICIENT', 'FAIL']);

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function missing(field) {
  return Object.freeze({ state: 'INSUFFICIENT', reason: `FIELD_MISSING:${field}` });
}

/**
 * paper-forward 주간 시계열에서 '연속 양수 주'를 센다.
 * netReturnPct 또는 netPnlKrw 중 하나는 있어야 하며, null/누락은 끊김으로 본다.
 */
export function summarizePaperForwardV1(weeks = []) {
  if (!Array.isArray(weeks)) throw new Error('PAPER_FORWARD_WEEKS_NOT_ARRAY');
  let best = 0;
  let current = 0;
  let evaluated = 0;
  let incomplete = 0;
  for (const week of weeks) {
    const pct = num(week?.netReturnPct);
    const krw = num(week?.netPnlKrw);
    const value = pct ?? krw;
    if (value === null) { incomplete += 1; current = 0; continue; }
    evaluated += 1;
    if (value > 0) { current += 1; if (current > best) best = current; } else { current = 0; }
  }
  return Object.freeze({ bestConsecutivePositiveWeeks: best, evaluatedWeeks: evaluated, incompleteWeeks: incomplete });
}

function check(field, value, predicate, reason) {
  if (value === null) return missing(field);
  if (!predicate(value)) return Object.freeze({ state: 'FAIL', reason });
  return null;
}

/**
 * 증거를 평가한다. 반환: { state, reasons, checks, criteria, executionAuthority:'NONE' }
 * 검사는 누적하며, 하나라도 FAIL 이면 FAIL, FAIL 없이 INSUFFICIENT 가 있으면 INSUFFICIENT.
 */
export function evaluateOosGateV1({ evidence, criteria } = {}) {
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) {
    throw new Error('OOS_EVIDENCE_INVALID');
  }
  const c = Object.freeze({ ...OOS_GATE_DEFAULTS_V1, ...(criteria ?? {}) });
  const reasons = [];
  const checks = [];

  const record = (name, result) => {
    checks.push(Object.freeze({ name, state: result ? result.state : 'PASS', reason: result ? result.reason : null }));
    if (result) reasons.push(result.reason);
  };

  // 1) 데이터 누설은 즉시 FAIL (수치와 무관)
  const leakage = Array.isArray(evidence.dataLeakageFlags) ? evidence.dataLeakageFlags.filter(Boolean) : [];
  record('leakage', leakage.length > 0 ? Object.freeze({ state: 'FAIL', reason: `DATA_LEAKAGE:${leakage.join(',')}` }) : null);

  // 2) 비용 반영 필수 — 미반영 수치는 승격 근거가 될 수 없다
  const costsApplied = evidence.costsApplied;
  record('costsApplied', costsApplied === true ? null : Object.freeze({
    state: costsApplied === false ? 'FAIL' : 'INSUFFICIENT',
    reason: costsApplied === false ? 'COSTS_NOT_APPLIED' : 'FIELD_MISSING:costsApplied',
  }));

  // 3) OOS 기간 / 폴드
  record('oosMonths', check('oosMonths', num(evidence.oosMonths), (v) => v >= c.oosMonths, `OOS_WINDOW_TOO_SHORT:${evidence.oosMonths}<${c.oosMonths}`));
  record('walkForwardFolds', check('walkForwardFolds', num(evidence.walkForwardFolds), (v) => v >= c.walkForwardFolds, `WALK_FORWARD_FOLDS_TOO_FEW:${evidence.walkForwardFolds}<${c.walkForwardFolds}`));

  // 4) 표본
  record('trades', check('trades', num(evidence.trades), (v) => v >= c.minTrades, `TRADES_TOO_FEW:${evidence.trades}<${c.minTrades}`));

  // 5) 과최적화/유의성
  record('pbo', check('pbo', num(evidence.pbo), (v) => v >= 0 && v <= c.maxPbo, `PBO_TOO_HIGH:${evidence.pbo}>${c.maxPbo}`));
  record('deflatedSharpe', check('deflatedSharpe', num(evidence.deflatedSharpe), (v) => v > c.minDeflatedSharpe, `DEFLATED_SHARPE_NOT_POSITIVE:${evidence.deflatedSharpe}`));

  // 6) 낙폭
  record('maxDrawdownPct', check('maxDrawdownPct', num(evidence.maxDrawdownPct), (v) => v >= 0 && v <= c.maxDrawdownPct, `DRAWDOWN_TOO_DEEP:${evidence.maxDrawdownPct}>${c.maxDrawdownPct}`));

  // 7) paper-forward 연속 양수 주
  const weeks = Array.isArray(evidence.paperForwardWeeks) ? evidence.paperForwardWeeks : null;
  if (weeks === null) {
    record('paperForwardWeeks', missing('paperForwardWeeks'));
  } else {
    const summary = summarizePaperForwardV1(weeks);
    record('paperForwardWeeks', summary.incompleteWeeks > 0
      ? Object.freeze({ state: 'INSUFFICIENT', reason: `PAPER_FORWARD_INCOMPLETE_WEEKS:${summary.incompleteWeeks}` })
      : null);
    record('paperForwardStreak', summary.bestConsecutivePositiveWeeks >= c.paperForwardWeeks
      ? null
      : Object.freeze({ state: 'INSUFFICIENT', reason: `PAPER_FORWARD_STREAK_SHORT:${summary.bestConsecutivePositiveWeeks}<${c.paperForwardWeeks}` }));
  }

  const state = reasons.some((reason) => checks.find((entry) => entry.reason === reason)?.state === 'FAIL')
    ? 'FAIL'
    : reasons.length > 0 ? 'INSUFFICIENT' : 'PASS';

  return Object.freeze({
    contract: RESEARCH_OOS_GATE_CONTRACT_V1,
    state,
    promotable: state === 'PASS',
    reasons: Object.freeze(reasons),
    checks: Object.freeze(checks),
    criteria: c,
    executionAuthority: 'NONE',
    liveTrading: false,
  });
}
