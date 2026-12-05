/**
 * UNIFIED_DIFF_V1 — DeepSeek 패치 계약(unified diff) 파서/적용기.
 *
 * 라운드42 지시(3·4·5): 전체 파일 JSON 문자열 반환은 사용하지 않는다.
 *   - unified diff 만 허용하고, 적용 전에 대상 파일·기준 해시·변경 범위를 검증한다.
 *   - 범위 이탈/파싱 실패/컨텍스트 충돌/보호 경로 접근이면 적용하지 않고 중단한다.
 *
 * 계약(모델 응답): STRICT JSON {"rationale":"...","diff":"--- a/<path>\n+++ b/<path>\n@@ ..."}
 * 적용 결과는 기존 실행기와 동일한 { files:[{path, content}] } 형태로 돌려준다.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';

export const UNIFIED_DIFF_CONTRACT_V1 = 'ai-dev-loop-unified-diff/v1';

export class PatchContractError extends Error {
  constructor(code, message = code) {
    super(message);
    this.code = code;
  }
}

export function sha256TextV1(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u;

/**
 * unified diff 텍스트를 파일별 hunk 목록으로 파싱한다.
 * 반환: { files:[{path, fromPath, hunks:[{oldStart, oldCount, newStart, newCount, lines:[{kind, text}]}]}], errors:[] }
 * lines[].kind: ' ' | '-' | '+'
 */
export function parseUnifiedDiffV1(diffText) {
  const errors = [];
  const files = [];
  const lines = String(diffText ?? '').replace(/\r\n/gu, '\n').split('\n');
  let index = 0;
  if (String(diffText ?? '').trim() === '') return { files, errors: ['EMPTY_DIFF'] };

  while (index < lines.length) {
    const line = lines[index];
    if (!line.startsWith('--- ')) { index += 1; continue; }
    const fromPath = line.slice(4).trim().replace(/^a\//u, '');
    const plusLine = lines[index + 1] ?? '';
    if (!plusLine.startsWith('+++ ')) { errors.push('MISSING_PLUS_HEADER'); index += 1; continue; }
    const toPath = plusLine.slice(4).trim().replace(/^b\//u, '');
    index += 2;
    const hunks = [];
    while (index < lines.length && lines[index].startsWith('@@')) {
      const header = HUNK_HEADER.exec(lines[index]);
      if (!header) { errors.push('HUNK_HEADER_INVALID'); break; }
      const hunk = {
        oldStart: Number(header[1]),
        oldCount: header[2] === undefined ? 1 : Number(header[2]),
        newStart: Number(header[3]),
        newCount: header[4] === undefined ? 1 : Number(header[4]),
        lines: [],
      };
      index += 1;
      while (index < lines.length) {
        const current = lines[index];
        if (current.startsWith('@@') || current.startsWith('--- ')) break;
        if (current.startsWith('\\')) { index += 1; continue; } // "\ No newline at end of file"
        if (current === '' && index >= lines.length - 1) { index += 1; break; }
        const marker = current.slice(0, 1);
        if (marker !== ' ' && marker !== '-' && marker !== '+') break;
        hunk.lines.push({ kind: marker, text: current.slice(1) });
        index += 1;
      }
      // 헤더의 줄 수가 실제 hunk 라인과 다르면 헤더를 신뢰하지 않고 실제 라인 수를 쓴다.
      // (모델이 @@ 헤더 숫자를 잘못 쓰는 경우가 흔하다. 안전성은 컨텍스트 원문 일치 검사가 담당한다.)
      const oldSeen = hunk.lines.filter((l) => l.kind !== '+').length;
      const newSeen = hunk.lines.filter((l) => l.kind !== '-').length;
      if (hunk.lines.length === 0) {
        errors.push(`HUNK_EMPTY:${toPath}:${hunk.oldStart}`);
      } else if (oldSeen !== hunk.oldCount || newSeen !== hunk.newCount) {
        hunk.oldCount = oldSeen;
        hunk.newCount = newSeen;
        hunk.headerCountCorrected = true;
      }
      hunks.push(hunk);
    }
    if (toPath && toPath !== '/dev/null' && hunks.length > 0) files.push({ path: toPath, fromPath, hunks });
  }

  if (files.length === 0 && errors.length === 0) errors.push('NO_FILE_HUNKS');
  return { files, errors };
}

/** 한 파일에 hunk 들을 적용한다(엄격 컨텍스트 일치, 인근 탐색은 최대 searchWindow). */
export function applyHunksToTextV1({ text, hunks, searchWindow = 200 }) {
  const original = String(text ?? '').split('\n');
  const out = [];
  let cursor = 0; // 원본에서 이미 소비한 줄 수
  for (const hunk of hunks) {
    const oldBlock = hunk.lines.filter((l) => l.kind !== '+').map((l) => l.text);
    let target = hunk.oldStart - 1;
    if (target < cursor || !matchesAt(original, oldBlock, target)) {
      const candidates = [];
      for (let delta = 1; delta <= searchWindow; delta += 1) {
        if (target - delta >= cursor) candidates.push(target - delta);
        if (target + delta < original.length) candidates.push(target + delta);
      }
      const found = candidates.find((position) => matchesAt(original, oldBlock, position));
      if (found === undefined) throw new PatchContractError('PATCH_CONTEXT_MISMATCH', `PATCH_CONTEXT_MISMATCH:${hunk.oldStart}`);
      target = found;
    }
    // 컨텍스트 이전 구간은 그대로 복사
    for (let position = cursor; position < target; position += 1) out.push(original[position]);
    // hunk 적용
    for (const line of hunk.lines) {
      if (line.kind === ' ') out.push(line.text);
      else if (line.kind === '+') out.push(line.text);
    }
    cursor = target + oldBlock.length;
  }
  for (let position = cursor; position < original.length; position += 1) out.push(original[position]);
  return out.join('\n');
}

function matchesAt(lines, block, position) {
  if (position < 0 || position + block.length > lines.length) return false;
  for (let offset = 0; offset < block.length; offset += 1) {
    if (lines[position + offset] !== block[offset]) return false;
  }
  return true;
}

/**
 * diff 를 저장소 파일에 적용한다.
 *   files: [{ path, content, sha256? }] — 호출자가 읽은 기준 스냅샷(해시 검증용)
 * 반환: { ok, files:[{path, content}], changedLines, baseHashes, errors }
 */
export function applyUnifiedDiffV1({ diffText, files = [], repoRoot = process.cwd(), allowedPaths = null } = {}) {
  const { files: parsedFiles, errors: parseErrors } = parseUnifiedDiffV1(diffText);
  if (parseErrors.length > 0) return { ok: false, files: [], changedLines: 0, baseHashes: {}, errors: parseErrors };

  const root = resolve(repoRoot);
  const snapshot = new Map();
  for (const file of files) {
    const absolute = resolve(root, String(file.path));
    const content = typeof file.content === 'string' ? file.content : (existsSync(absolute) ? readFileSync(absolute, 'utf8') : '');
    snapshot.set(String(file.path), { content, sha256: file.sha256 ?? sha256TextV1(content) });
  }

  const errors = [];
  const results = [];
  const baseHashes = {};
  let changedLines = 0;

  for (const entry of parsedFiles) {
    const path = String(entry.path ?? '').trim().replace(/^\.\//u, '');
    const absolute = resolve(root, path);
    if (absolute !== root && !absolute.startsWith(root + sep)) { errors.push(`PATCH_PATH_ESCAPE:${path}`); continue; }
    if (allowedPaths && !allowedPaths.includes(path)) { errors.push(`PATCH_PATH_NOT_ALLOWED:${path}`); continue; }
    const known = snapshot.get(path);
    const diskContent = existsSync(absolute) ? readFileSync(absolute, 'utf8') : null;
    if (diskContent === null) { errors.push(`PATCH_TARGET_MISSING:${path}`); continue; }
    // 4) 적용 전 기준 해시 검증 — 생성 시점 스냅샷과 디스크가 다르면 충돌로 중단
    const expected = known?.sha256 ?? sha256TextV1(diskContent);
    if (sha256TextV1(diskContent) !== expected) { errors.push(`PATCH_BASE_HASH_MISMATCH:${path}`); continue; }
    let next;
    try {
      next = applyHunksToTextV1({ text: diskContent, hunks: entry.hunks });
    } catch (error) {
      errors.push(String(error?.code ?? 'PATCH_APPLY_FAILED') + `:${path}`);
      continue;
    }
    if (next === diskContent) { errors.push(`PATCH_NO_OP:${path}`); continue; }
    baseHashes[path] = expected;
    changedLines += countDiffChangedLinesV1(diskContent, next);
    results.push({ path, content: next });
  }

  if (errors.length > 0) return { ok: false, files: [], changedLines: 0, baseHashes, errors };
  return { ok: true, files: results, changedLines, baseHashes, errors: [] };
}

/** 변경 줄 수는 diff 라인 기준(-/+ 개수)으로 센다(예산 판정용). */
export function countDiffChangedLinesV1(before, after) {
  const a = String(before ?? '').split('\n');
  const b = String(after ?? '').split('\n');
  const prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i += 1) {
    let diagonal = 0;
    for (let j = 1; j <= b.length; j += 1) {
      const saved = prev[j];
      prev[j] = a[i - 1] === b[j - 1] ? diagonal + 1 : Math.max(prev[j], prev[j - 1]);
      diagonal = saved;
    }
  }
  const lcs = prev[b.length];
  return (a.length - lcs) + (b.length - lcs);
}

/** 모델 응답에서 JSON 오브젝트를 관대하게 추출한다(코드펜스/설명 혼입 대응). */
export function parseModelJsonV1(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  try { return JSON.parse(text); } catch { /* fall through */ }
  const fenced = /```(?:json)?\s*([\s\S]*?)```/u.exec(text);
  if (fenced) { try { return JSON.parse(fenced[1].trim()); } catch { /* fall through */ } }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(text.slice(start, end + 1)); } catch { /* fall through */ }
  }
  // 모델이 JSON 을 중간에 끊는 경우가 있다 — diff 필드만이라도 복구해 적용 여부를 검증기에 맡긴다.
  const diffMatch = /"diff"\s*:\s*"((?:\\.|[^"\\])*)(?:"|$)/u.exec(text);
  if (diffMatch) {
    try {
      const diff = JSON.parse(`"${diffMatch[1]}"`);
      if (typeof diff === 'string' && diff.trim()) return { rationale: '', diff, recovered: true };
    } catch { /* fall through */ }
  }
  // 2차 복구: JSON 대신 순수 unified diff 블록으로 답한 경우(펜스/헤더 기반). 적용 여부는 검증기가 판단한다.
  const diffFence = /```(?:diff|patch)\s*\n([\s\S]*?)(?:```|$)/u.exec(text);
  if (diffFence && /^---\s+\S+/mu.test(diffFence[1]) && /^\+\+\+\s+\S+/mu.test(diffFence[1])) {
    return { rationale: '', diff: diffFence[1].trim(), recovered: true };
  }
  if (/^---\s+\S+/mu.test(text) && /^\+\+\+\s+\S+/mu.test(text)) {
    const head = text.search(/^---\s+\S+/mu);
    const body = text.slice(head);
    const fenceEnd = body.indexOf('```');
    const diff = (fenceEnd >= 0 ? body.slice(0, fenceEnd) : body).trim();
    if (diff) return { rationale: text.slice(0, head).trim(), diff, recovered: true };
  }
  return null;
}
