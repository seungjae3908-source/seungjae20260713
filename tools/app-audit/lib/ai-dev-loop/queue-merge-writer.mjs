/**
 * AI_DEV_LOOP_QUEUE_MERGE_WRITER_V1 — append-only 병합형 작업 큐 라이터.
 *
 * 왜 필요한가 (2단계-1):
 *   tools/app-audit/build-next-queue.mjs 는 docs/app-audit-next-queue.json 을
 *   통째로 다시 만들어 쓴다. 그 결과 63건 이력(OPEN 9 / DONE 46 / BLOCKED 8)이
 *   사라지고, 근거도 3~6차 산출물 하드코딩으로 되돌아간다. 그래서 이 라이터는
 *
 *     1) 쓰기 전에 원본을 백업하고 sha256 을 기록한다(복구 지점 확보),
 *     2) 기존 항목은 절대 삭제/덮어쓰기하지 않는다(append-only, id 충돌은 skip),
 *     3) dedupeKey 로 같은 결함의 중복 등록을 막는다,
 *     4) 원자적(tmp + fsync + rename) 쓰기로 중간 상태 파일을 남기지 않는다.
 *
 * 이 모듈은 build-next-queue.mjs 를 "대체"하지 않는다. 그 스크립트는 동결 대상이며
 * assertLegacyWriterFrozen() 으로 해시가 바뀌지 않았는지만 검사한다(파일 수정 없음).
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, renameSync, openSync, fsyncSync, closeSync, existsSync, copyFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveAllowedTestCommandV1 } from './patch-executor.mjs';

export const QUEUE_MERGE_WRITER_CONTRACT_V1 = 'ai-dev-loop-queue-merge-writer/v1';
export const QUEUE_RELATIVE_PATH = 'docs/app-audit-next-queue.json';
export const LEGACY_QUEUE_WRITER_RELATIVE_PATH = 'tools/app-audit/build-next-queue.mjs';
export const BACKUP_DIR_RELATIVE_PATH = 'tools/app-audit/out/queue-backups';

export const PRIORITIES_V1 = Object.freeze(['P0', 'P1', 'P2', 'P3']);
export const STATUSES_V1 = Object.freeze(['OPEN', 'DONE', 'BLOCKED']);

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT_V1 = resolve(HERE, '../../../..');

export function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function sha256FileSync(path) {
  return sha256Hex(readFileSync(path));
}

export function queuePathIn(repoRoot = REPO_ROOT_V1) {
  return resolve(repoRoot, QUEUE_RELATIVE_PATH);
}

export function readQueueDocSync(path) {
  const raw = readFileSync(path, 'utf8');
  const doc = JSON.parse(raw);
  return { doc, raw, sha256: sha256Hex(raw) };
}

/** 큐 항목 스키마 검증. 통과/실패와 이유를 모두 돌려준다(조용한 통과 금지). */
export function validateQueueItemV1(item) {
  const errors = [];
  if (item == null || typeof item !== 'object' || Array.isArray(item)) {
    return Object.freeze({ ok: false, errors: ['ITEM_NOT_OBJECT'] });
  }
  const id = typeof item.id === 'string' ? item.id.trim() : '';
  if (!id) errors.push('ID_REQUIRED');
  if (typeof item.title !== 'string' || !item.title.trim()) errors.push('TITLE_REQUIRED');
  if (!PRIORITIES_V1.includes(item.priority)) errors.push('PRIORITY_INVALID');
  if (!STATUSES_V1.includes(item.status)) errors.push('STATUS_INVALID');
  if (typeof item.approvalRequired !== 'boolean') errors.push('APPROVAL_REQUIRED_NOT_BOOLEAN');
  if (!Array.isArray(item.evidenceRefs) || item.evidenceRefs.length === 0) errors.push('EVIDENCE_REFS_REQUIRED');
  if (!Array.isArray(item.acceptance) || item.acceptance.length === 0) errors.push('ACCEPTANCE_REQUIRED');
  if (item.status === 'BLOCKED') {
    const blocked = String(item.blockedOn ?? item.blockedReason ?? '').trim();
    if (!blocked) errors.push('BLOCKED_REASON_REQUIRED');
  }
  // 승인 대기(approvalRequired=true)인데 이유가 없으면 나중에 실행 권한을 오판한다.
  if (item.approvalRequired === true && !String(item.approvalReason ?? item.blockedReason ?? item.blockedOn ?? '').trim()) {
    errors.push('APPROVAL_REASON_REQUIRED');
  }
  return Object.freeze({ ok: errors.length === 0, errors });
}

export function countQueueV1(items) {
  const list = Array.isArray(items) ? items : [];
  return Object.freeze({
    total: list.length,
    open: list.filter((item) => item?.status === 'OPEN').length,
    done: list.filter((item) => item?.status === 'DONE').length,
    blocked: list.filter((item) => item?.status === 'BLOCKED').length,
  });
}

/** 문서 자체 무결성: nextQueue 배열과 counts.total 이 어긋나면 병합을 거부한다. */
export function validateQueueDocV1(doc) {
  const errors = [];
  if (doc == null || typeof doc !== 'object') return Object.freeze({ ok: false, errors: ['DOC_NOT_OBJECT'] });
  if (!Array.isArray(doc.nextQueue)) errors.push('NEXT_QUEUE_NOT_ARRAY');
  if (!doc.counts || typeof doc.counts !== 'object') errors.push('COUNTS_MISSING');
  const items = Array.isArray(doc.nextQueue) ? doc.nextQueue : [];
  if (items.length === 0) errors.push('QUEUE_EMPTY_REFUSED');
  const counted = countQueueV1(items);
  if (doc.counts && Number(doc.counts.total) !== counted.total) errors.push('COUNTS_TOTAL_MISMATCH');
  const ids = new Set();
  for (const item of items) {
    const id = String(item?.id ?? '').trim();
    if (!id) errors.push('EXISTING_ID_MISSING');
    else if (ids.has(id)) errors.push(`DUPLICATE_ID_IN_DOC:${id}`);
    else ids.add(id);
  }
  return Object.freeze({ ok: errors.length === 0, errors, counted });
}

/** 원본 백업 + 해시 기록. 덮어쓰기 전 복구 지점을 반드시 먼저 남긴다. */
export function backupQueueV1({ repoRoot = REPO_ROOT_V1, nowMs = Date.now(), backupDir = null } = {}) {
  const source = queuePathIn(repoRoot);
  if (!existsSync(source)) throw new Error('QUEUE_SOURCE_MISSING');
  const dir = backupDir ?? resolve(repoRoot, BACKUP_DIR_RELATIVE_PATH);
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  const stamp = new Date(nowMs).toISOString().replace(/[:.]/gu, '-');
  const target = join(dir, `app-audit-next-queue.${stamp}.json`);
  copyFileSync(source, target);
  const original = sha256FileSync(source);
  const copied = sha256FileSync(target);
  if (original !== copied) throw new Error('QUEUE_BACKUP_HASH_MISMATCH');
  const { doc } = readQueueDocSync(target);
  const digest = Object.freeze({
    contract: QUEUE_MERGE_WRITER_CONTRACT_V1,
    backupPath: relative(repoRoot, target),
    sourcePath: QUEUE_RELATIVE_PATH,
    sha256: copied,
    bytes: readFileSync(target).length,
    counts: countQueueV1(doc.nextQueue),
    round: doc.round ?? null,
    createdAtIso: new Date(nowMs).toISOString(),
  });
  writeFileSync(`${target}.sha256`, `${copied}  ${relative(repoRoot, target)}\n`, { mode: 0o644 });
  return digest;
}

/** dedupeKey: 정규화한 지적 텍스트 + 파일/심볼 + 루프 버전. */
export function deriveDedupeKeyV1({ text = '', files = [], symbols = [], loopVersion = 'v1' } = {}) {
  const normalizedText = String(text)
    .toLowerCase()
    .replace(/[\s\u3000]+/gu, ' ')
    .replace(/[^\p{L}\p{N} /._:-]+/gu, '')
    .trim();
  const normalizedFiles = (Array.isArray(files) ? files : []).map((f) => String(f).trim().replace(/^\.\//u, '')).sort();
  const normalizedSymbols = (Array.isArray(symbols) ? symbols : []).map((s) => String(s).trim()).sort();
  return sha256Hex(JSON.stringify({ text: normalizedText, files: normalizedFiles, symbols: normalizedSymbols, loopVersion }));
}

function dedupeKeyOf(item) {
  const explicit = String(item?.dedupeKey ?? '').trim();
  if (explicit) return explicit;
  return deriveDedupeKeyV1({
    text: `${item?.title ?? ''} ${(item?.acceptance ?? []).join(' ')}`,
    files: item?.evidenceRefs ?? [],
    symbols: item?.symbols ?? [],
    loopVersion: String(item?.loopVersion ?? 'v1'),
  });
}

/**
 * 병합 계획(순수 함수). 기존 항목은 절대 바뀌지 않는다.
 * 반환: { allowed, newDoc, added, skipped, errors }
 */
export function planMergeV1({ doc, incoming = [], nowIso = new Date().toISOString(), round = null, source = null } = {}) {
  const docCheck = validateQueueDocV1(doc);
  if (!docCheck.ok) return Object.freeze({ allowed: false, newDoc: null, added: [], skipped: [], errors: docCheck.errors });

  const existing = doc.nextQueue;
  const existingById = new Map(existing.map((item) => [String(item.id), item]));
  const existingKeys = new Map(existing.map((item) => [dedupeKeyOf(item), String(item.id)]));
  const added = [];
  const skipped = [];
  const errors = [];
  const seenIncoming = new Set();

  for (const raw of Array.isArray(incoming) ? incoming : []) {
    const check = validateQueueItemV1(raw);
    if (!check.ok) {
      errors.push(`INVALID_ITEM:${raw?.id ?? 'unknown'}:${check.errors.join('|')}`);
      continue;
    }
    const id = String(raw.id).trim();
    if (existingById.has(id)) {
      skipped.push({ id, reason: 'EXISTING_ID_NEVER_OVERWRITTEN' });
      continue;
    }
    if (seenIncoming.has(id)) {
      skipped.push({ id, reason: 'DUPLICATE_ID_IN_INPUT' });
      continue;
    }
    const key = dedupeKeyOf(raw);
    if (existingKeys.has(key)) {
      skipped.push({ id, reason: 'DUPLICATE_DEDUPE_KEY', duplicateOf: existingKeys.get(key), dedupeKey: key });
      continue;
    }
    if ([...added].some((item) => item.dedupeKey === key)) {
      skipped.push({ id, reason: 'DUPLICATE_DEDUPE_KEY_IN_INPUT', dedupeKey: key });
      continue;
    }
    seenIncoming.add(id);
    added.push({ ...raw, id, dedupeKey: key });
  }

  if (errors.length > 0) return Object.freeze({ allowed: false, newDoc: null, added, skipped, errors });
  if (added.length === 0) {
    return Object.freeze({ allowed: true, newDoc: doc, added, skipped, errors: [] });
  }

  const merged = [...existing, ...added];
  const nextCounts = countQueueV1(merged);
  const mergeHistory = Array.isArray(doc.mergeHistory) ? doc.mergeHistory : [];
  const newDoc = {
    ...doc,
    // generatedAtIso 는 원본 생성 시각이므로 건드리지 않는다.
    counts: { ...nextCounts },
    nextQueue: merged,
    round: round ?? doc.round ?? null,
    mergeHistory: [
      ...mergeHistory,
      {
        contract: QUEUE_MERGE_WRITER_CONTRACT_V1,
        mergedAtIso: nowIso,
        source: source ?? 'ai-dev-loop',
        round: round ?? doc.round ?? null,
        addedIds: added.map((item) => item.id),
        skipped,
        countsBefore: docCheck.counted,
        countsAfter: nextCounts,
      },
    ],
    lastMergedAtIso: nowIso,
  };

  // 불변식: 기존 항목은 순서/내용 모두 그대로 남아 있어야 한다.
  const preserved = existing.every((item, index) => JSON.stringify(item) === JSON.stringify(newDoc.nextQueue[index]));
  if (!preserved) return Object.freeze({ allowed: false, newDoc: null, added, skipped, errors: ['EXISTING_ITEMS_MUTATED'] });
  if (newDoc.nextQueue.length !== existing.length + added.length) {
    return Object.freeze({ allowed: false, newDoc: null, added, skipped, errors: ['ITEM_LOSS_DETECTED'] });
  }
  return Object.freeze({ allowed: true, newDoc, added, skipped, errors: [] });
}

/**
 * 상태 전이 전용(OPEN→DONE/BLOCKED). 항목 삭제·덮어쓰기는 하지 않으며,
 * 허용 필드(status/completionRound/resolution/completionEvidence)만 바꾼다.
 */
export function planCompletionV1({ doc, id, status = 'DONE', completionRound = null, resolution = null, completionEvidence = [] } = {}) {
  const docCheck = validateQueueDocV1(doc);
  if (!docCheck.ok) return Object.freeze({ allowed: false, newDoc: null, errors: docCheck.errors });
  if (!['DONE', 'BLOCKED'].includes(status)) return Object.freeze({ allowed: false, newDoc: null, errors: ['COMPLETION_STATUS_INVALID'] });
  const index = doc.nextQueue.findIndex((item) => String(item?.id) === String(id));
  if (index < 0) return Object.freeze({ allowed: false, newDoc: null, errors: ['ITEM_NOT_FOUND'] });
  const target = doc.nextQueue[index];
  if (target.status !== 'OPEN') return Object.freeze({ allowed: false, newDoc: null, errors: [`ITEM_NOT_OPEN:${target.status}`] });
  if (!String(resolution ?? '').trim()) return Object.freeze({ allowed: false, newDoc: null, errors: ['RESOLUTION_REQUIRED'] });
  if (status === 'BLOCKED' && !String(resolution).trim()) return Object.freeze({ allowed: false, newDoc: null, errors: ['BLOCKED_REASON_REQUIRED'] });

  const updated = {
    ...target,
    status,
    completionRound,
    resolution: String(resolution),
    completionEvidence: Array.isArray(completionEvidence) ? completionEvidence : [],
    completedAtIso: new Date().toISOString(),
  };
  if (status === 'BLOCKED') updated.blockedReason = String(resolution);
  const nextQueue = doc.nextQueue.map((item, i) => (i === index ? updated : item));
  const newDoc = {
    ...doc,
    counts: countQueueV1(nextQueue),
    nextQueue,
    mergeHistory: [...(Array.isArray(doc.mergeHistory) ? doc.mergeHistory : []), {
      contract: QUEUE_MERGE_WRITER_CONTRACT_V1,
      mergedAtIso: new Date().toISOString(),
      source: 'completion',
      event: 'ITEM_CLOSED',
      id,
      from: target.status,
      to: status,
      countsBefore: docCheck.counted,
      countsAfter: countQueueV1(nextQueue),
    }],
  };
  // 불변식: 대상 외 항목은 바뀌지 않는다.
  const othersIntact = doc.nextQueue.every((item, i) => i === index || JSON.stringify(item) === JSON.stringify(newDoc.nextQueue[i]));
  if (!othersIntact) return Object.freeze({ allowed: false, newDoc: null, errors: ['OTHER_ITEMS_MUTATED'] });
  return Object.freeze({ allowed: true, newDoc, errors: [], updated });
}

/**
 * 항목 필드 수정(병합형). 삭제·덮어쓰기 없이 지정한 필드만 바꾸고 mergeHistory 에 기록한다.
 * runCommand 를 바꾸는 경우 테스트 계약 v2 허용 목록을 먼저 검사한다(목록 밖이면 거부).
 */
/**
 * BLOCKED 항목을 OPEN 으로 되돌린다(차단 사유가 해소된 경우).
 * 승인된 병합 경로만 사용한다는 원칙을 지키기 위해 별도 함수로 두고, 사유를 필수로 받는다.
 */
export function planReopenV1({ doc, id, reason, round = null } = {}) {
  const docCheck = validateQueueDocV1(doc);
  if (!docCheck.ok) return Object.freeze({ allowed: false, newDoc: null, errors: docCheck.errors });
  const index = doc.nextQueue.findIndex((item) => String(item?.id) === String(id));
  if (index < 0) return Object.freeze({ allowed: false, newDoc: null, errors: ['ITEM_NOT_FOUND'] });
  const target = doc.nextQueue[index];
  if (target.status !== 'BLOCKED') return Object.freeze({ allowed: false, newDoc: null, errors: [`ITEM_NOT_BLOCKED:${target.status}`] });
  if (!String(reason ?? '').trim()) return Object.freeze({ allowed: false, newDoc: null, errors: ['REOPEN_REASON_REQUIRED'] });

  const updated = {
    ...target,
    status: 'OPEN',
    reopenedReason: String(reason),
    reopenedAtIso: new Date().toISOString(),
  };
  const check = validateQueueItemV1(updated);
  if (!check.ok) return Object.freeze({ allowed: false, newDoc: null, errors: check.errors });

  const nextQueue = doc.nextQueue.map((item, i) => (i === index ? updated : item));
  const newDoc = {
    ...doc,
    counts: countQueueV1(nextQueue),
    nextQueue,
    lastMergedAtIso: new Date().toISOString(),
    mergeHistory: [...(Array.isArray(doc.mergeHistory) ? doc.mergeHistory : []), {
      contract: QUEUE_MERGE_WRITER_CONTRACT_V1,
      mergedAtIso: new Date().toISOString(),
      source: 'reopen',
      event: 'ITEM_REOPENED',
      id,
      reason: String(reason),
      round,
    }],
  };
  return Object.freeze({ allowed: true, newDoc, errors: [] });
}

export function planItemUpdateV1({ doc, id, patch = {}, reason = null, event = 'ITEM_UPDATED' } = {}) {
  const docCheck = validateQueueDocV1(doc);
  if (!docCheck.ok) return Object.freeze({ allowed: false, newDoc: null, errors: docCheck.errors });
  const index = doc.nextQueue.findIndex((item) => String(item?.id) === String(id));
  if (index < 0) return Object.freeze({ allowed: false, newDoc: null, errors: ['ITEM_NOT_FOUND'] });
  const target = doc.nextQueue[index];
  if (target.status !== 'OPEN') return Object.freeze({ allowed: false, newDoc: null, errors: [`ITEM_NOT_OPEN:${target.status}`] });
  const keys = Object.keys(patch);
  if (keys.length === 0) return Object.freeze({ allowed: false, newDoc: null, errors: ['PATCH_EMPTY'] });
  const immutable = ['id', 'status', 'dedupeKey', 'addedRound'];
  if (keys.some((key) => immutable.includes(key))) return Object.freeze({ allowed: false, newDoc: null, errors: ['FIELD_IMMUTABLE'] });

  if (Object.prototype.hasOwnProperty.call(patch, 'runCommand')) {
    const list = Array.isArray(patch.runCommand) ? patch.runCommand : [patch.runCommand];
    if (list.length === 0 || list.some((entry) => typeof entry !== 'string' || !entry.trim())) {
      return Object.freeze({ allowed: false, newDoc: null, errors: ['RUN_COMMAND_INVALID'] });
    }
    const rejected = list
      .map((command) => ({ command, resolved: resolveAllowedTestCommandV1(command) }))
      .filter((entry) => !entry.resolved.allowed);
    if (rejected.length > 0) {
      return Object.freeze({ allowed: false, newDoc: null, errors: rejected.map((entry) => `RUN_COMMAND_NOT_ALLOWED:${entry.resolved.reason}`) });
    }
  }

  const updated = { ...target, ...patch };
  if (validateQueueItemV1(updated).ok === false) {
    return Object.freeze({ allowed: false, newDoc: null, errors: validateQueueItemV1(updated).errors });
  }
  const nextQueue = doc.nextQueue.map((item, i) => (i === index ? updated : item));
  const newDoc = {
    ...doc,
    counts: countQueueV1(nextQueue),
    nextQueue,
    mergeHistory: [...(Array.isArray(doc.mergeHistory) ? doc.mergeHistory : []), {
      contract: QUEUE_MERGE_WRITER_CONTRACT_V1,
      mergedAtIso: new Date().toISOString(),
      source: 'operator',
      event,
      id,
      fields: keys,
      reason: reason ? String(reason).slice(0, 300) : null,
      countsBefore: docCheck.counted,
      countsAfter: countQueueV1(nextQueue),
    }],
  };
  const othersIntact = doc.nextQueue.every((item, i) => i === index || JSON.stringify(item) === JSON.stringify(newDoc.nextQueue[i]));
  if (!othersIntact) return Object.freeze({ allowed: false, newDoc: null, errors: ['OTHER_ITEMS_MUTATED'] });
  return Object.freeze({ allowed: true, newDoc, errors: [], updated });
}

/** planItemUpdateV1 + 원자적 쓰기(백업 필수). */
export function applyItemUpdateV1({ repoRoot = REPO_ROOT_V1, id, patch = {}, reason = null, nowMs = Date.now(), dryRun = true } = {}) {
  const path = queuePathIn(repoRoot);
  const { doc, sha256: beforeSha } = readQueueDocSync(path);
  const plan = planItemUpdateV1({ doc, id, patch, reason, event: 'ITEM_RUNCOMMAND_SET' });
  if (!plan.allowed) return Object.freeze({ ok: false, errors: plan.errors, sha256: beforeSha });
  if (dryRun) return Object.freeze({ ok: true, dryRun: true, id, fields: Object.keys(patch), counts: countQueueV1(plan.newDoc.nextQueue), sha256: beforeSha });
  const backup = backupQueueV1({ repoRoot, nowMs });
  const written = writeJsonAtomicV1(path, plan.newDoc);
  return Object.freeze({ ok: true, dryRun: false, id, fields: Object.keys(patch), counts: countQueueV1(plan.newDoc.nextQueue), backupSha256: backup.sha256, sha256: written.sha256 });
}

/** 원자적 쓰기: 같은 디렉터리 임시 파일 → fsync → rename. */
export function writeJsonAtomicV1(path, doc, { mode = 0o644 } = {}) {
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  const payload = `${JSON.stringify(doc, null, 2)}\n`;
  writeFileSync(tmp, payload, { mode, flag: 'wx' });
  const fd = openSync(tmp, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, path);
  return { path, bytes: Buffer.byteLength(payload), sha256: sha256Hex(payload) };
}

export function applyMergeV1({ repoRoot = REPO_ROOT_V1, incoming, nowMs = Date.now(), round = null, source = 'ai-dev-loop', dryRun = true, skipBackup = false } = {}) {
  const path = queuePathIn(repoRoot);
  const { doc, sha256: beforeSha } = readQueueDocSync(path);
  const backup = skipBackup ? null : backupQueueV1({ repoRoot, nowMs });
  if (backup && backup.sha256 !== beforeSha) throw new Error('QUEUE_CHANGED_DURING_BACKUP');
  const plan = planMergeV1({ doc, incoming, nowIso: new Date(nowMs).toISOString(), round, source });
  if (!plan.allowed) {
    return Object.freeze({ applied: false, dryRun, backup, beforeSha, afterSha: beforeSha, added: plan.added, skipped: plan.skipped, errors: plan.errors });
  }
  if (plan.added.length === 0) {
    return Object.freeze({ applied: false, dryRun, backup, beforeSha, afterSha: beforeSha, added: [], skipped: plan.skipped, errors: [], reason: 'NOTHING_TO_MERGE' });
  }
  if (dryRun) {
    return Object.freeze({ applied: false, dryRun, backup, beforeSha, afterSha: beforeSha, added: plan.added, skipped: plan.skipped, errors: [], reason: 'DRY_RUN', countsAfter: plan.newDoc.counts });
  }
  const written = writeJsonAtomicV1(path, plan.newDoc);
  return Object.freeze({ applied: true, dryRun, backup, beforeSha, afterSha: written.sha256, added: plan.added, skipped: plan.skipped, errors: [], countsAfter: plan.newDoc.counts, path: relative(repoRoot, path) });
}

/**
 * build-next-queue.mjs 동결 검사(읽기 전용).
 * 파일을 고치지 않는다 — 존재/해시가 동결 기록과 같은지만 확인한다.
 */
export function assertLegacyWriterFrozenV1({ repoRoot = REPO_ROOT_V1, freezeRecordPath = null } = {}) {
  const writerPath = resolve(repoRoot, LEGACY_QUEUE_WRITER_RELATIVE_PATH);
  const recordPath = freezeRecordPath ?? resolve(repoRoot, 'tools/app-audit/lib/ai-dev-loop/legacy-writer-freeze.json');
  const exists = existsSync(writerPath);
  const sha256 = exists ? sha256FileSync(writerPath) : null;
  let recorded = null;
  if (existsSync(recordPath)) {
    try { recorded = JSON.parse(readFileSync(recordPath, 'utf8')).sha256 ?? null; } catch { recorded = null; }
  }
  const frozen = Boolean(exists && recorded && recorded === sha256);
  return Object.freeze({
    contract: QUEUE_MERGE_WRITER_CONTRACT_V1,
    writerPath: LEGACY_QUEUE_WRITER_RELATIVE_PATH,
    exists,
    sha256,
    recordedSha256: recorded,
    frozen,
    executable: false,
    reason: frozen ? 'FROZEN_HASH_MATCH' : (recorded ? 'FREEZE_HASH_MISMATCH' : 'FREEZE_RECORD_MISSING'),
  });
}

const FORBIDDEN_COMMAND_PATTERNS_V1 = Object.freeze([
  { id: 'LEGACY_QUEUE_WRITER', pattern: /build-next-queue\.mjs/u },
  { id: 'QUEUE_OVERWRITE', pattern: />\s*docs\/app-audit-next-queue\.json|rm\s+[^\n]*app-audit-next-queue/u },
]);

/** 어떤 실행 경로든 build-next-queue.mjs 실행/큐 덮어쓰기를 만나면 즉시 거부한다. */
export function assertNoForbiddenQueueCommandV1(command) {
  const text = String(command ?? '');
  const hits = FORBIDDEN_COMMAND_PATTERNS_V1.filter((rule) => rule.pattern.test(text)).map((rule) => rule.id);
  if (hits.length > 0) {
    const error = new Error(`FORBIDDEN_QUEUE_COMMAND:${hits.join(',')}`);
    error.code = 'FORBIDDEN_QUEUE_COMMAND';
    error.hits = hits;
    throw error;
  }
  return true;
}

export function queueStatsV1(repoRoot = REPO_ROOT_V1) {
  const { doc, sha256 } = readQueueDocSync(queuePathIn(repoRoot));
  return Object.freeze({ sha256, counts: countQueueV1(doc.nextQueue), round: doc.round ?? null, ids: doc.nextQueue.map((item) => item.id) });
}

// ---------------------------------------------------------------------------
// CLI: 백업/검사/병합(dry-run 기본)
//   node tools/app-audit/lib/ai-dev-loop/queue-merge-writer.mjs --backup
//   node tools/app-audit/lib/ai-dev-loop/queue-merge-writer.mjs --check
//   node tools/app-audit/lib/ai-dev-loop/queue-merge-writer.mjs --merge <file.json> [--apply]
// ---------------------------------------------------------------------------
const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  const argv = process.argv.slice(2);
  assertNoForbiddenQueueCommandV1(argv.join(' '));
  const json = (value) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  if (argv.includes('--backup')) {
    json(backupQueueV1({}));
  } else if (argv.includes('--merge')) {
    const file = argv[argv.indexOf('--merge') + 1];
    if (!file) { console.error('--merge requires a JSON file path'); process.exit(2); }
    const incoming = JSON.parse(readFileSync(resolve(file), 'utf8'));
    const items = Array.isArray(incoming) ? incoming : incoming.items ?? [];
    json(applyMergeV1({ incoming: items, dryRun: !argv.includes('--apply'), source: 'queue-merge-writer-cli' }));
  } else {
    const legacy = assertLegacyWriterFrozenV1({});
    json({ contract: QUEUE_MERGE_WRITER_CONTRACT_V1, stats: queueStatsV1(), legacyWriter: legacy });
  }
}
