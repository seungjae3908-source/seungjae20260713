// AI_REVIEW_TO_TASK 스테이징 — 검토 지적에서 만든 작업 명세를 '승인 대기 파일'로 쌓는다.
// 큐(docs/app-audit-next-queue.json)에 직접 쓰지 않는다: 승인 게이트를 건너뛰지 않기 위함.
// append-only 는 아니지만 dedupeKey 로만 추가하고, 기존 항목은 절대 수정/삭제하지 않는다.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const REVIEW_TASK_STAGING_CONTRACT_V1 = 'AI_REVIEW_TASK_STAGING_V1';

function emptyDoc() {
  return { contract: REVIEW_TASK_STAGING_CONTRACT_V1, updatedAtIso: null, tasks: [] };
}

export async function readReviewTaskStagingV1({ filePath }) {
  if (typeof filePath !== 'string' || !filePath.trim()) throw new Error('REVIEW_STAGING_PATH_INVALID');
  try {
    const parsed = JSON.parse(await readFile(filePath, 'utf8'));
    if (!parsed || parsed.contract !== REVIEW_TASK_STAGING_CONTRACT_V1 || !Array.isArray(parsed.tasks)) {
      throw new Error('REVIEW_STAGING_DOC_INVALID');
    }
    return parsed;
  } catch (error) {
    if (error && error.code === 'ENOENT') return emptyDoc();
    throw error;
  }
}

/**
 * 새 작업 명세를 스테이징에 추가한다. dedupeKey 가 이미 있으면(스테이징 또는 queueKeys) 건너뛴다.
 * 반환: { added: [...], skipped: [...], doc }
 */
export async function stageReviewTasksV1({ filePath, specs = [], queueKeys = [], nowMs = Date.now() } = {}) {
  if (!Array.isArray(specs)) throw new Error('REVIEW_STAGING_SPECS_NOT_ARRAY');
  const doc = await readReviewTaskStagingV1({ filePath });
  const seen = new Set(doc.tasks.map((task) => String(task?.dedupeKey ?? '')).filter(Boolean));
  for (const key of Array.isArray(queueKeys) ? queueKeys : []) seen.add(String(key));

  const added = [];
  const skipped = [];
  for (const spec of specs) {
    const key = String(spec?.dedupeKey ?? '');
    if (!key || seen.has(key)) { skipped.push({ dedupeKey: key || null, reason: 'DUPLICATE_IN_STAGING_OR_QUEUE' }); continue; }
    seen.add(key);
    added.push(spec);
  }

  if (added.length === 0) return Object.freeze({ added: Object.freeze([]), skipped: Object.freeze(skipped), doc });

  const nextDoc = {
    contract: REVIEW_TASK_STAGING_CONTRACT_V1,
    updatedAtIso: new Date(nowMs).toISOString(),
    tasks: [...doc.tasks, ...added],
  };
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}`;
  await writeFile(tmp, `${JSON.stringify(nextDoc, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, filePath);
  return Object.freeze({ added: Object.freeze(added), skipped: Object.freeze(skipped), doc: nextDoc });
}
