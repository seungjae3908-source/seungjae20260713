/**
 * alerting-rules v1 — 알림은 "상태 변화"만 알린다.
 *
 * 이 모듈이 메우는 구멍:
 *  1) 접수(ACK)/완료/실패 3종이 코드상 구분되지 않으면 "끝난 건지 모르겠다"가 반복된다.
 *  2) 긴 작업을 접수 메시지 **편집**으로만 끝내면 텔레그램이 푸시를 보내지 않아
 *     사용자는 완료 사실을 알 수 없다(실측 2026-12-07: 9분 36초 무알림).
 *  3) "실패"만 보내면 재현이 불가능하다. code/reason 이 없으면 알림을 만들지 않는다.
 *  4) 리서치/점검 알림이 매수·매도 지시나 수익 보장처럼 읽히면 안 된다.
 *
 * 중복 억제 창·무음 시간은 이미 telegram-alert-policy.service.ts 가 담당한다.
 * 여기서 다시 구현하지 않고, 그 결정을 뒤집지 않는 선에서 상태/문구/승격만 판정한다.
 */

export const ALERT_DELIVERY_RULES_VERSION = 'alerting-rules-v1' as const;

export const ALERT_KINDS = ['ACCEPTED', 'DONE', 'FAILED'] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];

export type AlertDelivery = 'PUSH' | 'EDIT' | 'BLOCKED';

export type AlertWordingViolation = {
  code: 'TRADE_INSTRUCTION' | 'GUARANTEED_RETURN' | 'UNVERIFIED_RETURN_FIGURE' | 'CERTAINTY_CLAIM';
  excerpt: string;
};

const WORDING_PATTERNS: ReadonlyArray<{ code: AlertWordingViolation['code']; pattern: RegExp; researchOnly: boolean }> = [
  // "매수하세요/매도 추천" 처럼 행동을 지시하는 문구. 단순 방향 표기("매수 신호")는 통과시킨다.
  { code: 'TRADE_INSTRUCTION', pattern: /(매수|매도)\s*(하세요|하십시오|하시기|추천|권장|해야)/u, researchOnly: true },
  { code: 'GUARANTEED_RETURN', pattern: /(수익|수익률|이익|원금)\s*(보장|확정|보전)/u, researchOnly: false },
  { code: 'UNVERIFIED_RETURN_FIGURE', pattern: /(예상|목표)\s*수익(률)?\s*[:：=]?\s*\d/u, researchOnly: false },
  { code: 'CERTAINTY_CLAIM', pattern: /(급등|폭등|상승|하락)\s*(확실|확정)|무조건\s*(오릅니다|상승|하락)/u, researchOnly: false },
];

/** 정상/실패/중단/접수를 3종으로 접는다. '중단'은 실패와 구분해 기록하되 알림 종류는 FAILED 다. */
export function alertKindForTurn(input: { ok: boolean; cancelled?: boolean; accepted?: boolean }): AlertKind {
  if (input.accepted === true) return 'ACCEPTED';
  if (input.cancelled === true) return 'FAILED';
  return input.ok === true ? 'DONE' : 'FAILED';
}

/** 가격대 버킷(유효숫자 2자리). 같은 버킷이면 같은 신호로 보고 억제 키를 공유한다. */
export function priceBucketKrw(price: number | null | undefined): string | null {
  if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) return null;
  const step = 10 ** (Math.floor(Math.log10(price)) - 1);
  const bucketed = Math.floor(price / step) * step;
  return String(Number(bucketed.toPrecision(12)));
}

export function normalizeAlertPart(value: string | null | undefined): string | null {
  const normalized = value?.normalize('NFKC').trim().toUpperCase();
  return normalized ? normalized.slice(0, 64) : null;
}

/**
 * 억제 키: 시장+심볼+신호종류+가격대+상태.
 * 상태를 키에 포함하는 이유: 접수와 완료는 같은 사건의 다른 상태이므로,
 * 접수를 보냈다고 완료까지 억제하면 사용자는 끝을 영영 모른다.
 */
export function alertSuppressionKey(input: {
  market?: string | null;
  symbol?: string | null;
  signalType?: string | null;
  priceKrw?: number | null;
  kind: AlertKind;
}): string {
  if (!ALERT_KINDS.includes(input.kind)) throw new Error('ALERT_KIND_INVALID');
  const bucket = priceBucketKrw(input.priceKrw);
  return [
    normalizeAlertPart(input.market) ?? 'GLOBAL',
    normalizeAlertPart(input.symbol) ?? 'GLOBAL',
    normalizeAlertPart(input.signalType) ?? 'GENERAL',
    bucket ?? 'NO_PRICE',
    input.kind,
  ].join('|');
}

/** 텔레그램 편집은 푸시를 주지 않는다. 기준 시간을 넘긴 완료는 새 메시지로 보내야 한다. */
export function shouldEscalateToNewMessage(input: {
  editOnly: boolean;
  kind: AlertKind;
  elapsedMs: number | null;
  notifyAfterMs: number;
}): boolean {
  if (input.editOnly !== true) return false;
  if (input.kind !== 'DONE') return false;
  const elapsed = input.elapsedMs;
  if (typeof elapsed !== 'number' || !Number.isFinite(elapsed)) return false;
  return elapsed >= input.notifyAfterMs;
}

/**
 * 문구 감사. 리서치/점검 알림(researchOnly)에는 행동 지시 문구를 금지한다.
 * 수익 보장·미검증 수익 수치는 신호 메시지에도 허용하지 않는다.
 */
export function auditAlertWording(
  text: string | null | undefined,
  options: { researchOnly?: boolean } = {},
): { safe: boolean; violations: AlertWordingViolation[] } {
  const source = typeof text === 'string' ? text : '';
  const researchOnly = options.researchOnly !== false;
  const violations: AlertWordingViolation[] = [];
  for (const rule of WORDING_PATTERNS) {
    if (rule.researchOnly && !researchOnly) continue;
    const match = rule.pattern.exec(source);
    if (match) violations.push({ code: rule.code, excerpt: match[0].slice(0, 40) });
  }
  return { safe: violations.length === 0, violations };
}

/** 실패 알림은 원인 없이 만들 수 없다. */
export function buildFailureAlertText(input: {
  code?: string | null;
  reason?: string | null;
  rawLine?: string | null;
  maxLength?: number;
}): string {
  const code = typeof input.code === 'string' ? input.code.trim() : '';
  const reason = typeof input.reason === 'string' ? input.reason.replace(/\s+/gu, ' ').trim() : '';
  if (!code && !reason) throw new Error('FAILURE_REASON_REQUIRED');
  const maxLength = Number.isFinite(input.maxLength) ? Math.max(40, Number(input.maxLength)) : 300;
  const raw = typeof input.rawLine === 'string' ? input.rawLine.replace(/\s+/gu, ' ').trim() : '';
  const head = code ? `⚠️ 실패 (code=${code})` : '⚠️ 실패';
  const body = reason || '사유 미기재';
  const text = `${head} — ${body}${raw ? `\n원문: ${raw.slice(0, Math.floor(maxLength / 2))}` : ''}`;
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

export type AlertDeliveryDecision = {
  version: typeof ALERT_DELIVERY_RULES_VERSION;
  kind: AlertKind;
  delivery: AlertDelivery;
  requiresNewMessage: boolean;
  reason:
    | 'ACCEPTED_NOTICE'
    | 'SHORT_TURN_EDIT'
    | 'LONG_TURN_NEW_MESSAGE'
    | 'DONE_NOTICE'
    | 'FAILURE_WITH_CAUSE'
    | 'TRADE_SIGNAL_MESSAGE';
  blockCodes: string[];
  violations: AlertWordingViolation[];
  checkedAt: string;
};

/**
 * 상태 알림의 전달 방식만 판정한다(중복/무음은 기존 정책 서비스가 선행 판정).
 * - FAILED: code/reason 없으면 BLOCKED.
 * - 문구 위반: BLOCKED(리서치/점검은 행동 지시 금지, 모든 알림은 수익 보장 금지).
 * - 긴 턴 완료를 편집으로만 끝내려 하면 PUSH + requiresNewMessage.
 */
export function decideAlertDelivery(
  input: {
    kind: AlertKind;
    text?: string | null;
    failure?: { code?: string | null; reason?: string | null } | null;
    editOnly?: boolean;
    elapsedMs?: number | null;
    isTradeSignal?: boolean;
    nowMs?: number;
  },
  options: { notifyAfterMs?: number } = {},
): AlertDeliveryDecision {
  const nowMs = Number.isFinite(input.nowMs) ? Number(input.nowMs) : Date.now();
  const checkedAt = new Date(nowMs).toISOString();
  const notifyAfterMs = Number.isFinite(options.notifyAfterMs)
    ? Math.max(0, Number(options.notifyAfterMs))
    : 60_000;
  const blockCodes: string[] = [];

  if (!ALERT_KINDS.includes(input.kind)) {
    return {
      version: ALERT_DELIVERY_RULES_VERSION,
      kind: input.kind,
      delivery: 'BLOCKED',
      requiresNewMessage: false,
      reason: 'FAILURE_WITH_CAUSE',
      blockCodes: ['ALERT_KIND_INVALID'],
      violations: [],
      checkedAt,
    };
  }

  if (input.kind === 'FAILED') {
    const code = input.failure?.code?.trim() ?? '';
    const reason = input.failure?.reason?.trim() ?? '';
    // 실패 본문에 이미 code/reason 이 있으면 failure 객체 없이도 허용한다.
    const textCarriesCause = /code=|사유|원인/u.test(input.text ?? '');
    if (!code && !reason && !textCarriesCause) blockCodes.push('FAILURE_REASON_MISSING');
  }

  const audit = auditAlertWording(input.text, { researchOnly: input.isTradeSignal !== true });
  if (!audit.safe) blockCodes.push('ALERT_WORDING_UNSAFE');

  if (blockCodes.length > 0) {
    return {
      version: ALERT_DELIVERY_RULES_VERSION,
      kind: input.kind,
      delivery: 'BLOCKED',
      requiresNewMessage: false,
      reason: input.kind === 'FAILED' ? 'FAILURE_WITH_CAUSE' : 'ACCEPTED_NOTICE',
      blockCodes,
      violations: audit.violations,
      checkedAt,
    };
  }

  if (input.isTradeSignal === true) {
    return {
      version: ALERT_DELIVERY_RULES_VERSION,
      kind: input.kind,
      delivery: 'PUSH',
      requiresNewMessage: false,
      reason: 'TRADE_SIGNAL_MESSAGE',
      blockCodes: [],
      violations: [],
      checkedAt,
    };
  }

  if (input.kind === 'FAILED') {
    return {
      version: ALERT_DELIVERY_RULES_VERSION,
      kind: input.kind,
      delivery: 'PUSH',
      requiresNewMessage: false,
      reason: 'FAILURE_WITH_CAUSE',
      blockCodes: [],
      violations: [],
      checkedAt,
    };
  }

  if (input.kind === 'ACCEPTED') {
    return {
      version: ALERT_DELIVERY_RULES_VERSION,
      kind: input.kind,
      delivery: input.editOnly === true ? 'EDIT' : 'PUSH',
      requiresNewMessage: false,
      reason: 'ACCEPTED_NOTICE',
      blockCodes: [],
      violations: [],
      checkedAt,
    };
  }

  const escalate = shouldEscalateToNewMessage({
    editOnly: input.editOnly === true,
    kind: input.kind,
    elapsedMs: input.elapsedMs ?? null,
    notifyAfterMs,
  });
  return {
    version: ALERT_DELIVERY_RULES_VERSION,
    kind: input.kind,
    delivery: escalate || input.editOnly !== true ? 'PUSH' : 'EDIT',
    requiresNewMessage: escalate,
    reason: escalate ? 'LONG_TURN_NEW_MESSAGE' : input.editOnly === true ? 'SHORT_TURN_EDIT' : 'DONE_NOTICE',
    blockCodes: [],
    violations: [],
    checkedAt,
  };
}
