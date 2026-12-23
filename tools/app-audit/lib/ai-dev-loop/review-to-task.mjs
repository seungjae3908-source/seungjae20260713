// AI_REVIEW_TO_TASK_V1 — AI 검토 지적을 '작업 명세'로 바꾸는 순수 모듈.
// 원칙:
//   1) 지적이 없으면 작업을 만들지 않는다(빈 작업 금지).
//   2) 같은 지적은 같은 dedupeKey → 중복 등록 금지.
//   3) 생성된 작업은 반드시 approvalRequired=true 로 OPEN 상태로만 만든다(자동 실행 금지).
//   4) 보호 파일·실주문·배포가 걸린 지적은 자동 작업이 아니라 오퍼레이터 승인 대기로 분류한다.
//   5) 작업 명세에는 runCommand 를 넣지 않는다. 검증 명령은 승인 단계에서 사람이 붙인다.
import { createHash } from 'node:crypto';

export const AI_REVIEW_TO_TASK_CONTRACT_V1 = 'AI_REVIEW_TO_TASK_V1';
export const REVIEW_TASK_ID_PREFIX = 'AUTO-REV-';

// 이 경로가 지적에 포함되면 자동 수정 금지(보호 파일).
export const PROTECTED_PATH_PATTERNS_V1 = Object.freeze([
  /(^|\/)\.env(\.|$)/iu,
  /protected-manifest\.json$/iu,
  /(^|\/)ecosystem\.config\.(js|cjs|mjs)$/iu,
  /(^|\/)package\.json$/iu,
]);

// 실행 권한을 건드리는 단어가 지적에 있으면 실행 경로 작업으로 만들지 않는다.
const EXECUTION_RISK_PATTERNS_V1 = Object.freeze([
  /\b(real[_ -]?order|live[_ -]?trading|place[_ -]?order|주문\s*실행|실거래)\b/iu,
  /\b(deploy|배포|pm2\s+(restart|reload)|release)\b/iu,
]);

const SEVERITY_BY_DECISION = Object.freeze({ REJECT: 'HIGH', NEEDS_FIX: 'MEDIUM', PILOT: 'LOW', ADOPT: 'NONE' });

function sha256Hex(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function normalizeText(value, max = 400) {
  if (typeof value !== 'string') return '';
  return value.normalize('NFKC').trim().replace(/\s+/gu, ' ').slice(0, max);
}

function normalizeFiles(value) {
  if (!Array.isArray(value)) return Object.freeze([]);
  const files = value
    .filter((item) => typeof item === 'string' && item.trim())
    .map((item) => normalizeText(item, 240).replace(/^\.\//u, ''))
    .filter((item) => item && !item.includes('..'));
  return Object.freeze([...new Set(files)].sort());
}

function isProtectedPath(path) {
  return PROTECTED_PATH_PATTERNS_V1.some((pattern) => pattern.test(path));
}

/**
 * 검토 결과 1건(공급자 1다리)을 정규화한다.
 * 형식이 맞지 않으면 null — 예외를 던져 파이프라인을 멈추지 않는다(잘못된 입력 1건이 전체를 막으면 안 됨).
 */
export function normalizeReviewFindingV1(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const decision = normalizeText(input.decision, 16).toUpperCase();
  const ok = input.ok === true;
  const errorCode = normalizeText(input.errorCode, 80) || null;

  // 정상 ADOPT 는 지적이 아니다. 실패(ok=false) 또는 REJECT/NEEDS_FIX/PILOT 만 지적 후보.
  // 정상 ADOPT 는 '지적 없음'이며 형식 오류가 아니다 → isFinding:false 로 구분한다.
  const isFinding = !ok || ['REJECT', 'NEEDS_FIX', 'PILOT'].includes(decision);
  if (ok && !['REJECT', 'NEEDS_FIX', 'PILOT'].includes(decision)) {
    if (decision !== 'ADOPT') return null;
    return Object.freeze({ contract: AI_REVIEW_TO_TASK_CONTRACT_V1, isFinding: false, provider: normalizeText(input.provider, 32).toLowerCase() || 'unknown', decision });
  }

  const summary = normalizeText(input.summary ?? input.reason ?? (Array.isArray(input.reasons) ? input.reasons.join('; ') : ''), 400)
    || normalizeText(errorCode, 400);
  if (!summary) return null;

  const taskId = normalizeText(input.taskId ?? input.id, 120) || null;
  const provider = normalizeText(input.provider, 32).toLowerCase() || 'unknown';
  const files = normalizeFiles(input.files ?? input.changedFiles);

  const finding = {
    contract: AI_REVIEW_TO_TASK_CONTRACT_V1,
    source: normalizeText(input.source, 40) || 'AI_CROSS_REVIEW',
    provider,
    taskId,
    decision: decision || (ok ? 'PILOT' : 'REJECT'),
    ok,
    errorCode,
    severity: ok ? SEVERITY_BY_DECISION[decision] ?? 'LOW' : 'HIGH',
    summary,
    files,
  };
  return Object.freeze({ ...finding, dedupeKey: deriveFindingDedupeKeyV1(finding) });
}

/**
 * dedupe 키 = 지적 해시 + 파일 목록. 같은 지적이 회차만 바뀌어 반복되어도 한 번만 등록된다.
 * (taskId 는 의도적으로 넣지 않는다 — 같은 지적이 다른 작업에서 재발하면 그것도 한 번만 추적.)
 */
export function deriveFindingDedupeKeyV1(finding) {
  const parts = [
    AI_REVIEW_TO_TASK_CONTRACT_V1,
    normalizeText(finding?.source, 40) || 'AI_CROSS_REVIEW',
    normalizeText(finding?.provider, 32).toLowerCase(),
    normalizeText(finding?.errorCode, 80).toLowerCase(),
    normalizeText(finding?.summary, 400).toLowerCase(),
    normalizeFiles(finding?.files).join(','),
  ];
  return sha256Hex(parts.join('|'));
}

function classifySafety(finding) {
  const reasons = [];
  if (finding.files.some(isProtectedPath)) reasons.push('PROTECTED_FILE');
  const haystack = `${finding.summary} ${finding.files.join(' ')}`;
  if (EXECUTION_RISK_PATTERNS_V1.some((pattern) => pattern.test(haystack))) reasons.push('EXECUTION_OR_DEPLOY_PATH');
  return Object.freeze(reasons);
}

/**
 * 작업 명세 1건. 승인 없이는 실행 불가(approvalRequired=true, status OPEN, runCommand 없음).
 */
export function buildReviewTaskSpecV1(finding) {
  if (!finding || finding.contract !== AI_REVIEW_TO_TASK_CONTRACT_V1 || !finding.dedupeKey) {
    throw new Error('REVIEW_FINDING_INVALID');
  }
  const safetyReasons = classifySafety(finding);
  const requiresOperatorApproval = safetyReasons.length > 0;
  const shortKey = finding.dedupeKey.slice(0, 12);
  return Object.freeze({
    id: `${REVIEW_TASK_ID_PREFIX}${shortKey}`,
    title: `[AI검토] ${finding.provider.toUpperCase()} ${finding.decision}: ${finding.summary.slice(0, 100)}`,
    priority: requiresOperatorApproval ? 'P1' : 'P2',
    status: 'OPEN',
    approvalRequired: true,
    approvalReason: requiresOperatorApproval
      ? `보호 파일/실행 경로 지적(${safetyReasons.join(',')}) — 오퍼레이터 승인 필수`
      : 'AI 검토 지적 자동 등록 — 실행 전 승인 필요',
    addedRound: null,
    source: 'AI_REVIEW',
    dedupeKey: finding.dedupeKey,
    evidenceRefs: finding.files.length > 0 ? [...finding.files] : [`review:${finding.provider}:${finding.taskId ?? 'unknown'}`],
    acceptance: requiresOperatorApproval
      ? [`지적 내용 확인: ${finding.summary}`, '보호 파일/실행 경로 변경은 오퍼레이터 승인 후에만 진행', '수정 후 동일 공급자 재검토로 지적 해소 확인']
      : [`지적 내용 해소: ${finding.summary}`, '검증 명령(runCommand)은 승인 시 부착', '수정 후 Gemini/Groq 재검토에서 지적 미재발 확인'],
    safety: Object.freeze({
      autoExecution: false,
      runCommand: null,
      protectedFileTouched: safetyReasons.includes('PROTECTED_FILE'),
      executionPathTouched: safetyReasons.includes('EXECUTION_OR_DEPLOY_PATH'),
      requiresOperatorApproval,
      executionAuthority: 'NONE',
      liveTrading: false,
      orderAllowed: false,
      deployAllowed: false,
    }),
  });
}

/**
 * 검토 결과 묶음 → 신규 작업 명세 + 건너뛴 지적.
 * existingKeys 는 이미 큐/스테이징에 있는 dedupeKey 집합(중복 차단).
 */
export function reviewToTaskSpecsV1({ findings = [], existingKeys = [] } = {}) {
  if (!Array.isArray(findings)) throw new Error('REVIEW_FINDINGS_NOT_ARRAY');
  const seen = new Set((Array.isArray(existingKeys) ? existingKeys : []).map(String));
  const tasks = [];
  const skipped = [];
  const invalid = [];

  for (const raw of findings) {
    const finding = raw && raw.contract === AI_REVIEW_TO_TASK_CONTRACT_V1 ? raw : normalizeReviewFindingV1(raw);
    if (!finding) { invalid.push(raw ?? null); continue; }
    if (finding.isFinding === false) continue;
    if (seen.has(finding.dedupeKey)) { skipped.push({ dedupeKey: finding.dedupeKey, reason: 'DUPLICATE_FINDING' }); continue; }
    seen.add(finding.dedupeKey);
    tasks.push(buildReviewTaskSpecV1(finding));
  }

  return Object.freeze({
    contract: AI_REVIEW_TO_TASK_CONTRACT_V1,
    tasks: Object.freeze(tasks),
    skipped: Object.freeze(skipped),
    invalidCount: invalid.length,
  });
}

/** 교차검토 결과(gemini/groq 다리)에서 지적만 뽑아 작업 명세로 바꾼다. */
export function reviewReportToTaskSpecsV1({ taskId = null, review = {}, existingKeys = [] } = {}) {
  const findings = [];
  for (const provider of ['gemini', 'groq']) {
    const leg = review?.[provider];
    if (!leg || typeof leg !== 'object') continue;
    findings.push({
      provider,
      taskId: taskId ?? leg.taskId ?? null,
      ok: leg.ok === true,
      decision: leg.decision ?? (leg.ok === true ? 'ADOPT' : 'REJECT'),
      errorCode: leg.errorCode ?? null,
      reasons: leg.reasons ?? [],
      summary: Array.isArray(leg.reasons) && leg.reasons.length > 0 ? leg.reasons.join('; ') : null,
      files: review?.files ?? [],
    });
  }
  return reviewToTaskSpecsV1({ findings, existingKeys });
}
