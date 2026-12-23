#!/usr/bin/env node
/**
 * attach-verifiable-commands.mjs — "검증 가능한 작업"으로 만들어 자율 루프가 실제로 일하게 한다.
 *
 * 배경(실측):
 *   실행 가능(approvalRequired=false) OPEN 항목 대부분에 runCommand 가 없어서
 *   run-ai-dev-cycle 이 TASKS_NOT_VERIFIABLE 로 즉시 종료됐다(AI 호출 0회).
 *   반대로 runCommand 를 아무렇게나 붙이면 "통과해도 아무것도 검증하지 않는" 가짜 검증이 된다.
 *
 * 원칙:
 *   1) 실제로 존재하는 테스트 파일만 후보로 삼는다(파일 없으면 붙이지 않는다).
 *   2) 항목 id/제목 키워드와 테스트 파일 경로의 일치 점수가 임계값 이상일 때만 붙인다.
 *   3) 명령은 patch-executor 의 허용 목록(resolveAllowedTestCommandV1)을 통과해야 한다.
 *   4) 기본은 dry-run. --apply 일 때만 planItemUpdateV1 로 큐에 기록한다(승인된 변경 경로).
 *
 * 사용:
 *   node tools/app-audit/attach-verifiable-commands.mjs                 # dry-run
 *   node tools/app-audit/attach-verifiable-commands.mjs --apply
 *   node tools/app-audit/attach-verifiable-commands.mjs --json
 *   node tools/app-audit/attach-verifiable-commands.mjs --min-score 3 --apply
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, resolve, dirname } from 'node:path';
import { planItemUpdateV1, writeJsonAtomicV1 } from './lib/ai-dev-loop/queue-merge-writer.mjs';
import { resolveAllowedTestCommandV1 } from './lib/ai-dev-loop/patch-executor.mjs';
import { verifiableCommandOf } from './lib/ai-dev-loop/task-verifiability.mjs';

const REPO = resolve(dirname(new URL(import.meta.url).pathname), '../..');
const argv = process.argv.slice(2);
const hasFlag = (flag) => argv.includes(flag);
const argValue = (flag, fallback = null) => { const i = argv.indexOf(flag); return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback; };

const QUEUE_PATH = resolve(REPO, argValue('--queue', 'docs/app-audit-next-queue.json'));
const APPLY = hasFlag('--apply');
const JSON_OUT = hasFlag('--json');
const MIN_SCORE = Number(argValue('--min-score', '3'));

/** 테스트 파일 수집(제외 디렉터리 준수). */
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.turbo', '__pycache__', 'data', 'logs']);
function collectTestFiles(root) {
  const out = [];
  const walk = (dir, depth) => {
    if (depth > 6 || out.length > 4000) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) { walk(full, depth + 1); continue; }
      if (/\.(test|spec)\.(ts|tsx|mjs|js)$/u.test(entry.name)) out.push(relative(root, full));
    }
  };
  walk(root, 0);
  return out;
}

const STOPWORDS = new Set(['p0', 'p1', 'p2', 'p3', 'p', 'the', 'and', 'for', 'with', 'auto', 'round', 'r91', 'r92', 'open', 'fix', 'ai', 'ui', 'api']);

function tokensOf(text) {
  return String(text ?? '')
    .toLowerCase()
    .split(/[^a-z0-9가-힣]+/u)
    .filter((token) => token.length >= 3 && !STOPWORDS.has(token));
}

/**
 * 항목 id/제목 ↔ 테스트 파일 경로의 일치 점수.
 * 부분 문자열 매칭은 "oss" ⊂ "gross" 같은 오탐을 만든다 → 경로를 토큰으로 쪼개 정확히 비교한다.
 * 5자 이상 토큰만 "고유 토큰"으로 인정하고, 고유 토큰이 하나도 안 맞으면 후보가 아니다.
 */
function scoreItem(item, testFile) {
  const itemTokens = new Set([...tokensOf(item.id), ...tokensOf(item.title)].slice(0, 24));
  const fileTokens = new Set(String(testFile).toLowerCase().split(/[^a-z0-9가-힣]+/u).filter(Boolean));
  let score = 0;
  const matched = [];
  let distinctive = 0;
  for (const token of itemTokens) {
    if (fileTokens.has(token)) {
      score += token.length >= 5 ? 4 : 2;
      if (token.length >= 5) distinctive += 1;
      matched.push(token);
      continue;
    }
    if (token.length >= 6) {
      const prefixed = [...fileTokens].find((fileToken) => fileToken.startsWith(token) || token.startsWith(fileToken) && fileToken.length >= 5);
      if (prefixed) { score += 2; distinctive += 1; matched.push(`${token}~${prefixed}`); }
    }
  }
  return { score, matched, distinctive };
}

function pickCandidate(item, testFiles) {
  const scored = testFiles
    .map((file) => ({ file, ...scoreItem(item, file) }))
    .filter((entry) => entry.score >= MIN_SCORE && entry.distinctive >= 1)
    .sort((left, right) => right.score - left.score || left.file.length - right.file.length);
  if (scored.length === 0) return { ok: false, reason: 'NO_MATCHING_TEST_FILE' };
  const best = scored[0];
  // 1등이 2등보다 확실히 우수할 때만 자동 부착한다(동점이면 사람이 정한다).
  if (scored[1] && scored[1].score === best.score) {
    return { ok: false, reason: 'AMBIGUOUS_MATCH', candidates: scored.slice(0, 3).map((entry) => entry.file) };
  }
  const command = `node --test ${best.file}`;
  const resolved = resolveAllowedTestCommandV1(command);
  if (!resolved.allowed) return { ok: false, reason: `COMMAND_NOT_ALLOWED:${resolved.reason}`, file: best.file };
  if (!existsSync(resolve(REPO, best.file))) return { ok: false, reason: 'TEST_FILE_MISSING_ON_DISK', file: best.file };
  return { ok: true, file: best.file, command, score: best.score, matched: best.matched };
}

function main() {
  const doc = JSON.parse(readFileSync(QUEUE_PATH, 'utf8'));
  const items = Array.isArray(doc.nextQueue) ? doc.nextQueue : [];
  const testFiles = collectTestFiles(REPO);
  const decisions = [];
  const alreadyVerifiable = [];
  let next = doc;

  for (const item of items) {
    if (item?.status !== 'OPEN') continue;
    if (item.approvalRequired !== false) continue;
    if (verifiableCommandOf(item).ok) { alreadyVerifiable.push(item.id); continue; }

    const candidate = pickCandidate(item, testFiles);
    if (!candidate.ok) {
      decisions.push({ id: item.id, priority: item.priority, action: 'SKIP', reason: candidate.reason, candidates: candidate.candidates ?? null });
      continue;
    }
    decisions.push({ id: item.id, priority: item.priority, action: 'ATTACH', command: candidate.command, score: candidate.score, matched: candidate.matched });
    if (APPLY) {
      const plan = planItemUpdateV1(next, { id: item.id, patch: { runCommand: candidate.command } });
      if (plan?.ok === false) { decisions.at(-1).action = 'PLAN_REJECTED'; decisions.at(-1).reason = plan.reason ?? 'PLAN_REJECTED'; continue; }
      next = plan.doc ?? plan;
    }
  }

  if (APPLY) writeJsonAtomicV1(QUEUE_PATH, next);

  const summary = {
    contract: 'ai-dev-loop-verifiable-harness/v1',
    applied: APPLY,
    minScore: MIN_SCORE,
    testFilesScanned: testFiles.length,
    alreadyVerifiable: alreadyVerifiable.length,
    attached: decisions.filter((entry) => entry.action === 'ATTACH').length,
    skipped: decisions.filter((entry) => entry.action === 'SKIP').length,
    decisions,
  };
  if (JSON_OUT) { process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`); return; }
  process.stdout.write([
    `검증 명령 부착 하네스 ${APPLY ? '(적용)' : '(dry-run)'} — 테스트 파일 ${testFiles.length}개 스캔`,
    `• 이미 검증 가능: ${alreadyVerifiable.length}건 / 부착: ${summary.attached}건 / 건너뜀: ${summary.skipped}건`,
    ...decisions.map((entry) => entry.action === 'ATTACH'
      ? `  ✅ ${entry.id} → ${entry.command} (score ${entry.score})`
      : `  ⏭ ${entry.id} — ${entry.reason}${entry.candidates ? ` (후보: ${entry.candidates.join(', ')})` : ''}`),
  ].join('\n'));
}

main();
