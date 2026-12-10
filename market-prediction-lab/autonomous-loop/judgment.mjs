/**
 * AI 연구소 자율 판정 계층 (judgment layer)
 *
 * loop.mjs 는 "실험 → ACCEPT/REJECT + 사유"까지 수행한다. 이 모듈은 그 위에
 * §8 이 요구하는 판단 단계를 **순수 함수**로 추가한다:
 *
 *  1) 통계적 유의성 확인        → significanceOf()
 *  2) 실패 원인 분석·분류       → failureCauseOf()
 *  3) 실패 기록(원장 행) 생성   → failureRecordOf()
 *  4) 다음 연구 선택(변형 제안) → nextHypothesisFrom()
 *  5) 반복/종료 결정            → decideContinuation()
 *
 * 입력은 숫자와 문자열뿐이며 파일·네트워크·시각에 의존하지 않는다(결정적 테스트 가능).
 * 유료 모델 도입 금지 원칙에 따라 모델 정책 가드도 함께 제공한다(freeModelOnly()).
 */

export const FREE_MODEL_PATTERN = /^(gemini|groq|llama|mixtral|gemma|qwen)/i;

export function freeModelOnly(modelName) {
  const name = String(modelName ?? "").trim();
  if (!name) return { allowed: false, reason: "MODEL_UNSPECIFIED" };
  if (!FREE_MODEL_PATTERN.test(name)) return { allowed: false, reason: "PAID_OR_UNKNOWN_MODEL" };
  return { allowed: true, reason: null };
}

/* ------------------------------------------------------------ 1) 유의성 */

/**
 * 정규근사 기반 단측 검정.
 * 거래 수익률(%)의 평균이 0보다 크다는 가설을 검정한다.
 * 표본이 작으면(<30) 유의성 판정을 보류한다(과신 금지).
 */
export function significanceOf({ trades = [], minSample = 30, minZ = 1.64 } = {}) {
  const values = trades
    .map((t) => (typeof t?.netBps === "number" ? t.netBps : null))
    .filter((v) => v != null);
  const n = values.length;
  if (n < minSample) {
    return { evaluable: false, reason: `SAMPLE_TOO_SMALL(${n}<${minSample})`, n, mean: n ? mean(values) : null, z: null, significant: false };
  }
  const m = mean(values);
  const sd = stdev(values);
  if (!(sd > 0)) {
    return { evaluable: true, reason: "ZERO_VARIANCE", n, mean: round(m), z: null, significant: false };
  }
  const z = m / (sd / Math.sqrt(n));
  return {
    evaluable: true,
    reason: z >= minZ ? null : "NOT_SIGNIFICANT",
    n,
    mean: round(m),
    sd: round(sd),
    z: round(z),
    minZ,
    significant: z >= minZ,
  };
}

/* ------------------------------------------------------ 2) 실패 원인 분류 */

export const FAILURE_CAUSES = Object.freeze([
  "NO_TRADES",
  "SAMPLE_TOO_SMALL",
  "NO_RAW_EDGE",
  "COST_EROSION",
  "FOLD_CONCENTRATION",
  "NOT_SIGNIFICANT",
  "OOS_DEGRADATION",
  "DATA_QUALITY",
  "UNKNOWN",
]);

const CAUSE_FROM_REASON = [
  [/^NO_TRADES/, "NO_TRADES"],
  [/^INSUFFICIENT_SAMPLE/, "SAMPLE_TOO_SMALL"],
  [/^GROSS_EV_NOT_POSITIVE/, "NO_RAW_EDGE"],
  [/^COST_FLOOR_NOT_CLEARED/, "COST_EROSION"],
  [/^FOLD_CONCENTRATION/, "FOLD_CONCENTRATION"],
  [/^NOT_SIGNIFICANT/, "NOT_SIGNIFICANT"],
  [/^OOS_/, "OOS_DEGRADATION"],
  [/^DATA_/, "DATA_QUALITY"],
];

export function failureCauseOf(reason) {
  const text = String(reason ?? "");
  for (const [pattern, cause] of CAUSE_FROM_REASON) if (pattern.test(text)) return cause;
  return "UNKNOWN";
}

/** 원인별로 "다음에 무엇을 바꿔야 하는가"를 결정적으로 제안한다. */
export const CAUSE_REMEDY = Object.freeze({
  NO_TRADES: { field: "horizonBars", direction: "up", note: "진입 조건이 너무 빡빡하다 — 관측 구간을 늘린다" },
  SAMPLE_TOO_SMALL: { field: "window", direction: "up", note: "실험 구간을 늘려 표본을 확보한다" },
  NO_RAW_EDGE: { field: "emaFast", direction: "up", note: "신호 자체가 없다 — 추세 민감도를 올린다" },
  COST_EROSION: { field: "tpAtrMult", direction: "up", note: "비용에 잠식된다 — 목표폭을 키운다" },
  FOLD_CONCENTRATION: { field: "slAtrMult", direction: "up", note: "한 구간에 수익이 몰린다 — 손절을 넓혀 분산을 확인한다" },
  NOT_SIGNIFICANT: { field: "window", direction: "up", note: "표본 대비 효과 크기가 작다 — 구간을 늘리거나 규칙을 단순화한다" },
  OOS_DEGRADATION: { field: null, direction: null, note: "과최적화 의심 — 가설을 폐기하고 새 가설로 이동" },
  DATA_QUALITY: { field: null, direction: null, note: "데이터 품질 문제 — 수집부터 다시 점검" },
  UNKNOWN: { field: null, direction: null, note: "원인 미분류 — 수동 검토 대상" },
});

/* -------------------------------------------------------- 3) 실패 기록 */

export function failureRecordOf({ hypothesis, evaluation, significance, at } = {}) {
  const reason = evaluation?.reason ?? null;
  const cause = failureCauseOf(reason);
  return {
    kind: "FAILURE",
    at: at ?? null,
    hypothesisId: hypothesis?.id ?? null,
    dedupeKey: hypothesis?.dedupeKey ?? null,
    spec: hypothesis?.spec ?? null,
    window: hypothesis?.window ?? null,
    outcome: evaluation?.outcome ?? "REJECT",
    reason,
    cause,
    remedy: CAUSE_REMEDY[cause] ?? CAUSE_REMEDY.UNKNOWN,
    metrics: evaluation?.metrics ?? null,
    significance: significance ?? null,
  };
}

/* -------------------------------------------------- 4) 다음 연구 선택 */

const NUMERIC_INCREMENTS = Object.freeze({
  horizonBars: 4,
  emaFast: 2,
  emaSlow: 4,
  tpAtrMult: 0.5,
  slAtrMult: 0.5,
});

/**
 * 실패 원인에 따라 같은 가설의 파라미터 하나만 바꾼 변형을 만든다.
 * OOS_DEGRADATION / DATA_QUALITY / UNKNOWN 은 변형하지 않고 폐기한다(과최적화 방지).
 */
export function nextHypothesisFrom({ hypothesis, failureRecord } = {}) {
  if (!hypothesis?.spec) return null;
  const cause = failureRecord?.cause ?? "UNKNOWN";
  if (cause === "OOS_DEGRADATION" || cause === "DATA_QUALITY" || cause === "UNKNOWN") {
    return { hypothesis: null, cause, action: "ABANDON_AND_MOVE_ON" };
  }
  const remedy = CAUSE_REMEDY[cause];
  if (!remedy?.field) return { hypothesis: null, cause, action: "ABANDON_AND_MOVE_ON" };
  const field = remedy.field;

  // 표본 부족·유의성 부족은 파라미터가 아니라 실험 구간(window)을 늘려 해결한다.
  if (field === "window") {
    const w = hypothesis.window ?? {};
    if (typeof w.from !== "number" || typeof w.to !== "number") {
      return { hypothesis: null, cause, action: "WINDOW_NOT_NUMERIC" };
    }
    const extendMs = 7 * 24 * 60 * 60 * 1000;
    return {
      cause,
      action: "EXTEND_WINDOW_7D",
      hypothesis: {
        ...hypothesis,
        id: `${hypothesis.id}~window+7d`,
        window: { from: w.from, to: w.to + extendMs },
        parentId: hypothesis.id,
      },
    };
  }

  // 문자열 "32" 같은 값은 조용히 숫자로 강제하지 않는다(원장 오염 방지).
  const raw = hypothesis.spec[field];
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return { hypothesis: null, cause, action: "FIELD_NOT_NUMERIC" };
  }
  const current = raw;
  const step = NUMERIC_INCREMENTS[field] ?? 1;
  const nextSpec = { ...hypothesis.spec, [field]: round(current + step) };
  return {
    cause,
    action: `VARY_${field.toUpperCase()}`,
    hypothesis: {
      ...hypothesis,
      id: `${hypothesis.id}~${field}${remedy.direction === "up" ? "+" : "-"}${step}`,
      spec: nextSpec,
      parentId: hypothesis.id,
    },
  };
}

/* ------------------------------------------------------ 5) 반복/종료 결정 */

export function decideContinuation({ history = [], hypotheses = [], attemptedIds = [], budget = {}, state = {} } = {}) {
  const attempts = history.filter((row) => row?.kind !== "FAILURE" || row?.outcome);
  const failures = history.filter((row) => row?.outcome === "REJECT");
  const accepts = history.filter((row) => row.outcome === "ACCEPT");

  if (budget?.maxFailures != null && failures.length >= budget.maxFailures) {
    return { decision: "STOP", reason: `MAX_FAILURES(${failures.length})` };
  }
  if (budget?.maxCycles != null && attempts.length >= budget.maxCycles) {
    return { decision: "STOP", reason: `MAX_CYCLES(${attempts.length})` };
  }
  if (accepts.length > 0 && failures.length >= 3 * accepts.length) {
    return { decision: "STOP", reason: "FAILURE_DOMINANCE" };
  }

  const untried = hypotheses.filter((h) => !attemptedIds.includes(h.id));
  if (!untried.length) {
    const lastFailure = [...history].reverse().find((row) => row?.outcome === "REJECT");
    if (lastFailure) {
      const parent = hypotheses.find((h) => h.id === lastFailure.hypothesisId);
      if (parent) {
        const variation = nextHypothesisFrom({ hypothesis: parent, failureRecord: lastFailure });
        if (variation?.hypothesis) {
          return { decision: "CONTINUE", reason: "VARIATION_OF_LAST_FAILURE", hypothesis: variation.hypothesis, cause: variation.cause };
        }
      }
    }
    return { decision: "STOP", reason: "NO_UNTRIED_HYPOTHESIS" };
  }
  return { decision: "CONTINUE", reason: "NEXT_UNTRIED_HYPOTHESIS", hypothesis: untried[0] };
}

/* ------------------------------------------------ 6) 통합 판정(오케스트레이션) */

/**
 * loop.evaluateExperiment() 의 결과 + 거래 표본을 받아
 * "유의성 → 최종 판정 → 실패 기록 → 다음 가설"을 한 번에 돌려준다.
 * loop.mjs 를 수정하지 않고도 상위에서 자율 판단 단계를 붙일 수 있게 하는 연결점이다.
 */
export function judgeExperiment({ hypothesis, evaluation, trades = [], at } = {}) {
  if (!evaluation) return { verdict: "INVALID", reason: "NO_EVALUATION" };
  const significance = significanceOf({ trades });

  let verdict = evaluation.outcome;
  let reason = evaluation.reason;
  // ACCEPT 라도 통계적으로 유의하지 않으면 승격 후보로 올리지 않는다.
  if (verdict === "ACCEPT" && significance.evaluable && !significance.significant) {
    verdict = "REJECT";
    reason = "NOT_SIGNIFICANT";
  }
  if (verdict === "ACCEPT" && !significance.evaluable) {
    verdict = "HOLD";
    reason = significance.reason;
  }

  const judged = { ...evaluation, outcome: verdict, reason };
  const failureRecord = verdict === "REJECT" ? failureRecordOf({ hypothesis, evaluation: judged, significance, at }) : null;
  const next = verdict === "REJECT" ? nextHypothesisFrom({ hypothesis, failureRecord }) : null;

  return { verdict, reason, metrics: evaluation.metrics, significance, failureRecord, next };
}

/* ------------------------------------------- 7) 실행기 래핑(loop.mjs 무수정 연결) */

/**
 * loop.runLoop() 의 executor 를 감싸서, loop.mjs 를 수정하지 않고도
 * 판정 계층(유의성 → 최종 verdict → 실패원장 → 다음 가설)을 결선한다.
 *
 * - 반환 객체의 outcome/reason/metrics 는 loop 가 그대로 원장에 기록한다.
 * - 판정 상세는 metrics.judgment 에, 실패/다음가설 기록은 onRecord 콜백으로 전달한다.
 */
export function withJudgment({ execute, judge = judgeExperiment, onRecord = () => {}, tradesOf = (evaluated) => evaluated?.trades ?? [] } = {}) {
  if (typeof execute !== "function") throw new Error("withJudgment requires an execute function");
  return async function judgedExecutor(context) {
    const evaluated = await execute(context);
    const trades = tradesOf(evaluated) ?? [];
    const judged = judge({
      hypothesis: { ...context.hypothesis, dedupeKey: context.dedupeKey ?? context.hypothesis?.dedupeKey },
      evaluation: evaluated,
      trades,
      at: new Date(context.now ? context.now() : Date.now()).toISOString(),
    });

    if (judged?.failureRecord) onRecord({ kind: "FAILURE", ...judged.failureRecord });
    if (judged?.next?.hypothesis) onRecord({ kind: "NEXT_HYPOTHESIS", at: judged.failureRecord?.at ?? null, hypothesis: judged.next.hypothesis, cause: judged.next.cause, action: judged.next.action });

    return {
      ...evaluated,
      outcome: judged?.verdict ?? evaluated?.outcome,
      reason: judged?.reason ?? evaluated?.reason,
      metrics: { ...(evaluated?.metrics ?? {}), judgment: judged ? { significance: judged.significance, verdict: judged.verdict, reason: judged.reason } : null },
      judgment: judged,
    };
  };
}

/* -------------------------------------------------------------- 유틸 */

function mean(values) {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function stdev(values) {
  if (values.length < 2) return 0;
  const m = mean(values);
  const variance = values.reduce((acc, v) => acc + (v - m) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}

function round(v) {
  return typeof v === "number" && Number.isFinite(v) ? Number(v.toFixed(4)) : v;
}
