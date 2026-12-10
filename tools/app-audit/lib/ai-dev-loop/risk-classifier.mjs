/**
 * AI_DEV_LOOP_RISK_CLASSIFIER_V1 — 결함 1건을 "자동 수정 가능 / 승인 대기 / 절대 금지"로 나눈다.
 *
 * 원칙(2단계-1 지시 1항):
 *   - 비보호 경로의 일반 코드 오류·버그·테스트 실패·UI/API 연결 누락 → approvalRequired=false
 *   - 보호 파일·비용 정책·인증/보안·운영 설정 변경               → approvalRequired=true
 *   - 실주문/자금이동/출금, 운영 배포, PM2 재시작, main 병합·push,
 *     build-next-queue.mjs 실행, 크론 수정, systemd timer 조작     → hardBlock=true (자동 수정 절대 금지)
 *
 * 분류기는 "텍스트 냄새"가 아니라 3가지 증거를 함께 본다:
 *   1) 대상 경로 (protected-manifest 40개 + 추가 보호 표면)
 *   2) 변경 의도 텍스트 (결함 설명 + 수용 기준 + runCommand)
 *   3) 하드 블록 명령 패턴 (실행 문자열 스캔)
 * 어느 하나라도 보호/정책/하드블록에 닿으면 자동 수정 대상이 아니다(fail-closed).
 */
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { REPO_ROOT_V1, deriveDedupeKeyV1, sha256Hex } from './queue-merge-writer.mjs';

export const RISK_CLASSIFIER_CONTRACT_V1 = 'ai-dev-loop-risk-classifier/v1';

export const PROTECTED_MANIFEST_RELATIVE_PATH = 'market-prediction-lab/docs/research-loop/protected-manifest.json';

/** protected-manifest 에 없지만 자동 수정이 금지된 표면(운영/도구/배포/보안). */
export const EXTRA_PROTECTED_PATTERNS_V1 = Object.freeze([
  { id: 'LEGACY_QUEUE_WRITER', pattern: /(^|\/)tools\/app-audit\/build-next-queue\.mjs$/u, riskClass: 'OPS_CONFIG' },
  { id: 'PROTECTED_MANIFEST', pattern: /protected-manifest\.json$/u, riskClass: 'OPS_CONFIG' },
  { id: 'FROZEN_HASH_MANIFEST', pattern: /FROZEN\.sha256$/u, riskClass: 'OPS_CONFIG' },
  { id: 'ETC_RESEARCH_ENV', pattern: /^\/etc\/investment-research\//u, riskClass: 'AUTH_SECURITY' },
  { id: 'ETC_SYSTEMD', pattern: /(^|\/)etc\/systemd\/|\.timer$|\.service$/u, riskClass: 'OPS_CONFIG' },
  { id: 'CRONTAB', pattern: /(^|\/)(crontab|cron\.d\/|cron\.d$)/u, riskClass: 'OPS_CONFIG' },
  { id: 'PM2_PROCESS', pattern: /(^|\/)(pm2|ecosystem\.config\.(js|mjs|cjs|json))$/u, riskClass: 'OPS_CONFIG' },
  { id: 'LIVE_TRADING_PATH', pattern: /(^|\/)(paper-forward\/daemon\.js|live[-_]?trading|order[-_]?router|broker)/u, riskClass: 'LIVE_TRADING' },
  { id: 'AUTH_SURFACE', pattern: /(^|\/)(middleware\/auth|auth\.[cm]?[jt]s|session|jwt|oauth|security)/u, riskClass: 'AUTH_SECURITY' },
  { id: 'SECRET_FILE', pattern: /(^|\/)\.env(\.|$)|secret|credential/u, riskClass: 'AUTH_SECURITY' },
  { id: 'COST_POLICY_FILE', pattern: /(^|\/)costs\.json$|cost-model|cost-table-parity/u, riskClass: 'COST_POLICY' },
]);

/** 하드 블록: 자동 수정 대상이 아니라 "실행 자체 금지". */
export const HARD_BLOCK_RULES_V1 = Object.freeze([
  { id: 'LIVE_ORDER_OR_FUNDS', riskClass: 'LIVE_TRADING', pattern: /실주문|실거래\s*주문|주문\s*실행|주문\s*취소|자금\s*이동|출금|placeOrder|submitOrder|cancelOrder|withdraw|transfer\s*funds/iu },
  { id: 'PROD_DEPLOY', riskClass: 'DEPLOY', pattern: /운영\s*배포|\/opt\/stock-app|rsync[^\n]*opt\/stock-app|deploy\s*--prod/iu },
  { id: 'PM2_RESTART', riskClass: 'PROCESS_CONTROL', pattern: /pm2\s+(restart|reload|delete|stop|start)\b/iu },
  { id: 'MAIN_MERGE_PUSH', riskClass: 'VCS_PUSH', pattern: /git\s+push|merge[^\n]*\bmain\b[^\n]*push|push[^\n]*\bmain\b/iu },
  { id: 'LEGACY_QUEUE_REBUILD', riskClass: 'QUEUE_TOOLING', pattern: /build-next-queue\.mjs/iu },
  { id: 'CRONTAB_EDIT', riskClass: 'OPS_CONFIG', pattern: /crontab\s+(-e|-r|install)|>\s*\/var\/spool\/cron/iu },
  { id: 'SYSTEMD_TIMER_TOGGLE', riskClass: 'OPS_CONFIG', pattern: /systemctl\s+(enable|disable|start|stop|restart|mask|unmask)\s+[^\n]*\.timer/iu },
  { id: 'KEY_DISCLOSURE', riskClass: 'AUTH_SECURITY', pattern: /(print|echo|console\.log)[^\n]*(api[_-]?key|bot[_-]?token)|키\s*원문\s*출력/iu },
]);

const AUTO_FIXABLE_CLASSES_V1 = Object.freeze(['GENERAL_CODE', 'TEST_FAILURE', 'UI_API_WIRING']);
export const GATED_CLASSES_V1 = Object.freeze(['PROTECTED_FILE', 'COST_POLICY', 'AUTH_SECURITY', 'OPS_CONFIG', 'DEPENDENCY']);

export function loadProtectedPathsV1({ repoRoot = REPO_ROOT_V1, manifestPath = null } = {}) {
  const path = manifestPath ?? resolve(repoRoot, PROTECTED_MANIFEST_RELATIVE_PATH);
  if (!existsSync(path)) return Object.freeze({ manifestPath: path, manifestReadable: false, paths: Object.freeze([]) });
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  // 파일 목록은 {path: sha256} 맵이 표준이지만, 배열([{path}]) 형태도 받아준다.
  const rawFiles = manifest.files;
  const files = Array.isArray(rawFiles)
    ? rawFiles.map((entry) => (typeof entry === 'string' ? entry : entry?.path)).filter(Boolean)
    : Object.keys(rawFiles ?? {});
  const declaredHashes = Array.isArray(rawFiles) ? {} : { ...(rawFiles ?? {}) };
  return Object.freeze({
    manifestPath: path,
    manifestReadable: true,
    generatedAt: manifest.generatedAt ?? null,
    mutablePaths: Object.freeze(Array.isArray(manifest.mutablePaths) ? [...manifest.mutablePaths] : []),
    paths: Object.freeze(files.map((value) => String(value).replace(/^\.\//u, ''))),
    declaredHashes: Object.freeze(declaredHashes),
  });
}

function normalizePath(value) {
  return String(value ?? '').trim().replace(/^\.\//u, '').replace(/\\/gu, '/');
}

function protectedMatch(path, protectedSet) {
  const candidate = normalizePath(path);
  if (!candidate) return null;
  // 정확 일치 + 하위 경로 일치(디렉터리 보호 표면).
  for (const protectedPath of protectedSet) {
    if (candidate === protectedPath) return { id: 'PROTECTED_MANIFEST_ENTRY', matched: protectedPath };
    if (candidate.endsWith(`/${protectedPath}`)) return { id: 'PROTECTED_MANIFEST_ENTRY', matched: protectedPath };
    if (protectedPath.endsWith('/') && candidate.startsWith(protectedPath)) return { id: 'PROTECTED_MANIFEST_ENTRY', matched: protectedPath };
  }
  for (const rule of EXTRA_PROTECTED_PATTERNS_V1) {
    if (rule.pattern.test(candidate)) return { id: rule.id, matched: candidate, riskClass: rule.riskClass };
  }
  return null;
}

/**
 * 분류 입력:
 *   { text, files[], symbols[], categoryHint }
 * categoryHint 는 'TEST_FAILURE' | 'UI_API_WIRING' | 'GENERAL_CODE' 중 하나를 알려줄 수 있지만,
 * 보호/하드블록 판정을 뒤집을 수는 없다.
 */
export function classifyRiskV1({ text = '', files = [], symbols = [], categoryHint = null, protectedSet = null, repoRoot = REPO_ROOT_V1 } = {}) {
  const protectedPaths = protectedSet ?? loadProtectedPathsV1({ repoRoot }).paths;
  const pathList = (Array.isArray(files) ? files : []).map(normalizePath).filter(Boolean);
  const haystack = `${text}\n${pathList.join('\n')}\n${(symbols ?? []).join(' ')}`;
  const reasons = [];
  const riskClasses = new Set();

  // 1) 하드 블록이 최우선
  const hardHits = HARD_BLOCK_RULES_V1.filter((rule) => rule.pattern.test(haystack));
  for (const rule of hardHits) {
    riskClasses.add(rule.riskClass);
    reasons.push(`HARD_BLOCK:${rule.id}`);
  }

  // 2) 보호 경로/정책 표면
  for (const path of pathList) {
    const match = protectedMatch(path, protectedPaths);
    if (match) {
      riskClasses.add(match.riskClass ?? 'PROTECTED_FILE');
      reasons.push(`PROTECTED_PATH:${match.id}:${match.matched}`);
    }
  }

  // 3) 텍스트가 정책/보안/운영 변경을 말하고 있으면 경로가 일반 코드여도 승인 대상
  const POLICY_TEXT_RULES = Object.freeze([
    { id: 'COST_POLICY_TEXT', riskClass: 'COST_POLICY', pattern: /수수료|비용\s*정책|fee|bps\s*기준|cost\s*policy/iu },
    { id: 'AUTH_POLICY_TEXT', riskClass: 'AUTH_SECURITY', pattern: /인증\s*정책|권한\s*정책|auth\s*policy|토큰\s*발급|비밀번호\s*정책|cors|rate\s*limit/iu },
    { id: 'OPS_POLICY_TEXT', riskClass: 'OPS_CONFIG', pattern: /운영\s*설정|환경\s*변수\s*변경|env\s*변경|스케줄\s*등록|크론\s*등록|systemd/iu },
  ]);
  for (const rule of POLICY_TEXT_RULES) {
    if (rule.pattern.test(String(text))) {
      riskClasses.add(rule.riskClass);
      reasons.push(`POLICY_TEXT:${rule.id}`);
    }
  }

  if (riskClasses.size === 0) {
    const hint = String(categoryHint ?? '').toUpperCase();
    const chosen = AUTO_FIXABLE_CLASSES_V1.includes(hint) ? hint : (/(test|테스트)/iu.test(String(text)) ? 'TEST_FAILURE' : (/api|ui|라우트|화면|버튼|연결/iu.test(String(text)) ? 'UI_API_WIRING' : 'GENERAL_CODE'));
    riskClasses.add(chosen);
    reasons.push(`NO_PROTECTED_SIGNAL:${chosen}`);
  }

  const hardBlock = hardHits.length > 0;
  const gated = [...riskClasses].some((value) => GATED_CLASSES_V1.includes(value));
  const autoFixAllowed = !hardBlock && !gated;
  const approvalRequired = !autoFixAllowed;

  return Object.freeze({
    contract: RISK_CLASSIFIER_CONTRACT_V1,
    approvalRequired,
    autoFixAllowed,
    hardBlock,
    riskClasses: Object.freeze([...riskClasses].sort()),
    reasons: Object.freeze(reasons),
    matchedFiles: Object.freeze(pathList),
    dedupeKey: deriveDedupeKeyV1({ text, files: pathList, symbols: symbols ?? [], loopVersion: 'v1' }),
    inputDigest: sha256Hex(JSON.stringify({ text: String(text), files: pathList, symbols: symbols ?? [] })),
  });
}

/**
 * 분류 결과를 큐 항목으로 바꾼다. approvalRequired 는 분류기가 결정하고,
 * 호출자가 false 로 뒤집을 수 없다(인자로 덮어쓰기 금지).
 */
export function toQueueItemV1({ finding }) {
  const classification = finding?.classification ?? classifyRiskV1(finding ?? {});
  const approvalRequired = classification.approvalRequired === true;
  const item = {
    id: String(finding.id ?? '').trim(),
    title: String(finding.title ?? '').trim(),
    priority: PRIORITIES_SAFE(finding.priority),
    status: finding.status ?? (approvalRequired ? 'OPEN' : 'OPEN'),
    approvalRequired,
    approvalReason: approvalRequired ? [...classification.reasons].join(' ; ') : undefined,
    evidenceRefs: Array.isArray(finding.evidenceRefs) ? finding.evidenceRefs : [],
    acceptance: Array.isArray(finding.acceptance) ? finding.acceptance : [],
    riskClass: classification.riskClasses[0] ?? 'GENERAL_CODE',
    riskClasses: [...classification.riskClasses],
    autoFixAllowed: classification.autoFixAllowed,
    hardBlock: classification.hardBlock,
    dedupeKey: classification.dedupeKey,
    sourceRef: finding.sourceRef ?? null,
    addedRound: finding.addedRound ?? null,
  };
  if (finding.blockedOn) item.blockedOn = finding.blockedOn;
  if (finding.blockedReason) item.blockedReason = finding.blockedReason;
  if (finding.runCommand) item.runCommand = finding.runCommand;
  if (finding.notes) item.notes = finding.notes;
  // undefined 키는 JSON 에 남기지 않는다.
  return Object.fromEntries(Object.entries(item).filter(([, value]) => value !== undefined));
}

function PRIORITIES_SAFE(value) {
  return ['P0', 'P1', 'P2', 'P3'].includes(value) ? value : 'P2';
}

/** 자동 수정 직전 최종 방어선: 보호 경로가 하나라도 섞이면 거부. */
export function assertAutoFixAllowedV1({ finding, repoRoot = REPO_ROOT_V1 } = {}) {
  const classification = finding?.classification ?? classifyRiskV1({ ...finding, repoRoot });
  if (classification.hardBlock) {
    const error = new Error(`HARD_BLOCK_FORBIDDEN:${classification.reasons.filter((r) => r.startsWith('HARD_BLOCK')).join(',')}`);
    error.code = 'HARD_BLOCK_FORBIDDEN';
    throw error;
  }
  if (!classification.autoFixAllowed) {
    const error = new Error(`APPROVAL_REQUIRED:${classification.riskClasses.join(',')}`);
    error.code = 'APPROVAL_REQUIRED';
    throw error;
  }
  return classification;
}
