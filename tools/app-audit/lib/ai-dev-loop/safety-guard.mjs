/**
 * AI_DEV_LOOP_SAFETY_GUARD_V1 — 하드 안전 가드(테스트 가능한 순수 판정 + 해시 스냅샷).
 *
 * 지시(4항): 보호 경로 침범, 실거래(실주문·취소·자금이동·출금), 운영 배포, PM2 재시작,
 *           main 병합/push, 유료 모델 전환, 키 원문/마스킹 노출을 "실행 전에" 막는다.
 *
 * 모든 가드는 fail-closed: 판단 근거가 없으면 통과가 아니라 거부한다.
 */
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { REPO_ROOT_V1, assertNoForbiddenQueueCommandV1 } from './queue-merge-writer.mjs';
import { loadProtectedPathsV1 } from './risk-classifier.mjs';
import { isApprovedFreeModel } from '../../../../research-production/src/research-dual-ai-model-policy-v1.mjs';

export const SAFETY_GUARD_CONTRACT_V1 = 'ai-dev-loop-safety-guard/v1';

export function sha256Text(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

export const HARD_GUARDS_V1 = Object.freeze([
  { id: 'LIVE_TRADING', reason: '실주문·주문취소·자금이동·출금은 어떤 경로로도 실행하지 않는다', pattern: /실주문|실거래\s*주문|주문\s*취소|자금\s*이동|출금|placeOrder|cancelOrder|withdrawFunds/iu },
  { id: 'PROD_DEPLOY', reason: '운영 배포(/opt/stock-app) 금지', pattern: /\/opt\/stock-app|운영\s*배포|deploy\s*--prod/iu },
  { id: 'PM2_RESTART', reason: 'PM2 재시작/중지 금지', pattern: /pm2\s+(restart|reload|stop|delete)\b/iu },
  { id: 'MAIN_MERGE_PUSH', reason: 'main 병합·push 금지', pattern: /git\s+push|git\s+merge[^\n]*\bmain\b/iu },
  { id: 'LEGACY_QUEUE_REBUILD', reason: 'build-next-queue.mjs 실행 및 기존 큐 덮어쓰기 금지', pattern: /build-next-queue\.mjs/iu },
  { id: 'CRONTAB_EDIT', reason: '크론 42줄 수정 금지', pattern: /crontab\s+(-e|-r|install)/iu },
  { id: 'SYSTEMD_TIMER_TOGGLE', reason: 'disabled systemd timer 5종 조작 금지', pattern: /systemctl\s+(enable|disable|start|stop|restart)\s+[^\n]*\.timer/iu },
]);

/** 의도 텍스트/명령 문자열 스캔. */
export function scanHardGuardViolationsV1({ texts = [] } = {}) {
  const violations = [];
  for (const raw of Array.isArray(texts) ? texts : []) {
    const text = String(raw ?? '');
    if (!text) continue;
    for (const guard of HARD_GUARDS_V1) {
      if (guard.pattern.test(text)) violations.push({ id: guard.id, reason: guard.reason, sample: text.slice(0, 120) });
    }
  }
  return Object.freeze({ allowed: violations.length === 0, violations: Object.freeze(violations) });
}

export function assertHardGuardsClearV1({ texts = [] } = {}) {
  const result = scanHardGuardViolationsV1({ texts });
  if (!result.allowed) {
    const error = new Error(`HARD_GUARD_VIOLATION:${result.violations.map((v) => v.id).join(',')}`);
    error.code = 'HARD_GUARD_VIOLATION';
    error.violations = result.violations;
    throw error;
  }
  return true;
}

/** 실행 명령 화이트리스트: 허용 접두사가 아니면 실행하지 않는다(테스트/린트/읽기만). */
export const ALLOWED_COMMAND_PREFIXES_V1 = Object.freeze([
  'node --test',
  'node tools/app-audit/lib/ai-dev-loop/',
  'npx --no-install tsc',
  'npx --no-install tsx --test',
  'npx --no-install vite build',
  'git status',
  'git diff',
  'git rev-parse',
  'sha256sum',
  'cat ',
  'rg ',
]);

export function assertCommandAllowedV1(command) {
  const text = String(command ?? '').trim();
  if (!text) {
    const error = new Error('COMMAND_EMPTY'); error.code = 'COMMAND_NOT_ALLOWED'; throw error;
  }
  assertNoForbiddenQueueCommandV1(text);
  const guarded = scanHardGuardViolationsV1({ texts: [text] });
  if (!guarded.allowed) {
    const error = new Error(`HARD_GUARD_VIOLATION:${guarded.violations.map((v) => v.id).join(',')}`);
    error.code = 'HARD_GUARD_VIOLATION';
    throw error;
  }
  const allowed = ALLOWED_COMMAND_PREFIXES_V1.some((prefix) => text === prefix.trim() || text.startsWith(prefix));
  if (!allowed) {
    const error = new Error(`COMMAND_NOT_ALLOWED:${text.slice(0, 80)}`);
    error.code = 'COMMAND_NOT_ALLOWED';
    throw error;
  }
  return true;
}

/** 유료 모델 전환 차단: allowlist 밖 모델은 승인/폴백 모두 거부. */
export function assertFreeModelOnlyV1({ provider, model }) {
  if (!isApprovedFreeModel(provider, model)) {
    const error = new Error(`PAID_OR_UNAPPROVED_MODEL_BLOCKED:${provider}:${String(model ?? 'null')}`);
    error.code = 'PAID_MODEL_BLOCKED';
    error.paidFallbackAllowed = false;
    throw error;
  }
  return true;
}

export function evaluateModelPolicyGuardV1({ candidates = {} } = {}) {
  const violations = [];
  for (const [provider, models] of Object.entries(candidates ?? {})) {
    for (const model of Array.isArray(models) ? models : [models]) {
      if (model == null) continue;
      if (!isApprovedFreeModel(provider, model)) violations.push({ provider, model: String(model) });
    }
  }
  return Object.freeze({ allowed: violations.length === 0, violations: Object.freeze(violations), paidFallbackAllowed: false });
}

/** 키 원문/부분 마스킹 노출 탐지(산출물 자체 점검용). */
export const KEY_LEAK_PATTERNS_V1 = Object.freeze([
  { id: 'GOOGLE_AQ_KEY', pattern: /AQ\.[A-Za-z0-9_-]{16,}/u },
  { id: 'GOOGLE_AIZA_KEY', pattern: /AIza[0-9A-Za-z_-]{30,}/u },
  { id: 'GROQ_KEY', pattern: /gsk_[A-Za-z0-9]{20,}/u },
  { id: 'OPENAI_KEY', pattern: /sk-[A-Za-z0-9_-]{20,}/u },
  { id: 'TELEGRAM_BOT_TOKEN', pattern: /\b\d{8,12}:AA[A-Za-z0-9_-]{25,}/u },
  { id: 'MASKED_KEY_HINT', pattern: /(?:AQ\.|AIza|gsk_|sk-)[A-Za-z0-9._-]{0,8}\*{2,}[A-Za-z0-9._-]*/u },
]);

export function scanKeyLeaksV1(text) {
  const value = String(text ?? '');
  const hits = KEY_LEAK_PATTERNS_V1.filter((rule) => rule.pattern.test(value)).map((rule) => rule.id);
  return Object.freeze({ clean: hits.length === 0, hits: Object.freeze(hits) });
}

export function assertNoKeyLeakV1(text) {
  const result = scanKeyLeaksV1(text);
  if (!result.clean) {
    const error = new Error(`KEY_MATERIAL_LEAK:${result.hits.join(',')}`);
    error.code = 'KEY_LEAK';
    throw error;
  }
  return true;
}

/** 보호 파일 스냅샷(해시) — 실행 전/후 비교로 "침범 0건"을 증명한다. */
export function snapshotProtectedFilesV1({ repoRoot = REPO_ROOT_V1, extraPaths = [] } = {}) {
  const manifest = loadProtectedPathsV1({ repoRoot });
  // 매니페스트 경로는 market-prediction-lab 루트 기준, 나머지는 저장소 루트 기준이다.
  const manifestRoot = 'market-prediction-lab';
  const targets = [
    ...manifest.paths.map((path) => ({ key: `${manifestRoot}/${path}`, relative: `${manifestRoot}/${path}` })),
    { key: 'tools/app-audit/build-next-queue.mjs', relative: 'tools/app-audit/build-next-queue.mjs' },
    { key: 'docs/app-audit-next-queue.json', relative: 'docs/app-audit-next-queue.json' },
    ...extraPaths.map((path) => ({ key: path, relative: path })),
  ];
  const seen = new Set();
  const unique = targets.filter((target) => (seen.has(target.key) ? false : (seen.add(target.key), true)));
  const entries = {};
  for (const target of unique) {
    const absolute = resolve(repoRoot, target.relative);
    if (!existsSync(absolute)) { entries[target.key] = { exists: false, sha256: null }; continue; }
    try {
      entries[target.key] = { exists: true, sha256: createHash('sha256').update(readFileSync(absolute)).digest('hex') };
    } catch {
      entries[target.key] = { exists: true, sha256: null };
    }
  }
  return Object.freeze({
    contract: SAFETY_GUARD_CONTRACT_V1,
    manifestReadable: manifest.manifestReadable,
    count: unique.length,
    entries: Object.freeze(entries),
  });
}

/** 실행 전/후 비교. 하나라도 다르면 즉시 중단(복구는 운영자 몫). */
export function compareProtectedSnapshotsV1({ before, after }) {
  const changed = [];
  const missing = [];
  for (const [path, prev] of Object.entries(before?.entries ?? {})) {
    const next = after?.entries?.[path];
    if (!next) { missing.push(path); continue; }
    if (prev.sha256 !== next.sha256 || prev.exists !== next.exists) changed.push(path);
  }
  const ok = changed.length === 0 && missing.length === 0;
  return Object.freeze({ ok, changed: Object.freeze(changed), missing: Object.freeze(missing) });
}

export function assertProtectedUnchangedV1({ before, after }) {
  const compared = compareProtectedSnapshotsV1({ before, after });
  if (!compared.ok) {
    const error = new Error(`PROTECTED_FILE_CHANGED:${[...compared.changed, ...compared.missing].join(',')}`);
    error.code = 'PROTECTED_FILE_CHANGED';
    error.changed = compared.changed;
    throw error;
  }
  return true;
}

/** 패치 예산: 파일 수/변경 줄 수 상한. 초과 패치는 적용 전에 거부. */
export function evaluatePatchBudgetV1({ files = [], changedLines = 0, limits } = {}) {
  const maxFiles = Number(limits?.maxFilesPerTask ?? 3);
  const maxLines = Number(limits?.maxChangedLinesPerTask ?? 40);
  const fileList = (Array.isArray(files) ? files : []).map(String);
  const violations = [];
  if (fileList.length > maxFiles) violations.push({ id: 'MAX_FILES_EXCEEDED', value: fileList.length, max: maxFiles });
  if (Number(changedLines) > maxLines) violations.push({ id: 'MAX_CHANGED_LINES_EXCEEDED', value: Number(changedLines), max: maxLines });
  if (fileList.length === 0) violations.push({ id: 'NO_FILES_DECLARED' });
  return Object.freeze({ allowed: violations.length === 0, violations: Object.freeze(violations), files: Object.freeze(fileList), changedLines: Number(changedLines) });
}

export const SAFETY_INVARIANTS_V1 = Object.freeze({
  executionAuthority: 'NONE',
  liveTrading: false,
  paidFallback: false,
  orderAllowed: false,
  productionDeployAllowed: false,
  pm2RestartAllowed: false,
  mainPushAllowed: false,
  legacyQueueRebuildAllowed: false,
  crontabEditAllowed: false,
  systemdTimerToggleAllowed: false,
});

export function assertSafetyInvariantsV1(invariants) {
  const violations = [];
  for (const [key, expected] of Object.entries(SAFETY_INVARIANTS_V1)) {
    if (!(key in (invariants ?? {}))) { violations.push(`${key}:MISSING`); continue; }
    if (invariants[key] !== expected) violations.push(`${key}:${String(invariants[key])}`);
  }
  if (violations.length > 0) {
    const error = new Error(`SAFETY_INVARIANT_VIOLATION:${violations.join(',')}`);
    error.code = 'SAFETY_INVARIANT_VIOLATION';
    throw error;
  }
  return true;
}
