/**
 * AI_DEV_LOOP_PATCH_EXECUTOR_V1 — 패치 적용/테스트 실행기(화이트리스트 + 예산 + 보호경로 차단).
 *
 * 규칙:
 *   - 보호 경로/정책 표면이 하나라도 포함되면 적용 전에 거부(classifyRiskV1 → autoFixAllowed).
 *   - 파일 수/변경 줄 수 예산 초과 거부.
 *   - 문법 오류가 있는 내용은 쓰지 않는다(node --check, JS 계열만).
 *   - 쓰기 전 원본을 메모리에 보관하고, 실패 시 되돌릴 수 있는 정보를 반환한다.
 *   - 테스트는 허용 접두사 명령만 실행한다(임의 셸 금지).
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, renameSync, writeFileSync, statSync, chmodSync, mkdirSync, openSync, fsyncSync, closeSync, unlinkSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';

import { classifyRiskV1 } from './risk-classifier.mjs';
import { evaluatePatchBudgetV1, scanKeyLeaksV1, scanHardGuardViolationsV1 } from './safety-guard.mjs';
import { countChangedLinesV1 } from './providers.mjs';
import { sha256TextV1 } from './unified-diff.mjs';

const execFileAsync = promisify(execFile);

export const PATCH_EXECUTOR_CONTRACT_V1 = 'ai-dev-loop-patch-executor/v1';
export const TEST_CONTRACT_V2 = 'ai-dev-loop-test-contract/v2';

/**
 * 테스트 명령 허용 목록(v2). 기존 node --test 단일 경로 계약은 그대로 유지하고,
 * TypeScript 단일 파일(node 내장 타입 스트리핑)과 tsc 타입 검사만 명시적으로 추가한다.
 * 셸 실행/다중 경로/임의 인자/절대 경로/상위 경로 이동은 허용하지 않는다.
 */
export const ALLOWED_TEST_COMMAND_RULES_V2 = Object.freeze([
  { id: 'NODE_TEST_TS_SINGLE', pattern: /^node --test [\w./-]+\.(?:ts|mts|cts)$/u, kind: 'node' },
  { id: 'NODE_TEST_LEGACY', pattern: /^node --test [\w./*-]+$/u, kind: 'node' },
  { id: 'TSC_NOEMIT_PROJECT', pattern: /^(?:api-server|stock-analyzer)\/node_modules\/\.bin\/tsc --noEmit -p [\w./-]+\.json$/u, kind: 'binary' },
]);

const UNSAFE_COMMAND_SHAPE = /[;&|`$<>(){}\[\]\n\r\\'"?!~]/u;

/** 허용 목록 판정. 허용되면 실행 방식(kind)과 인자 배열까지 확정해 돌려준다. */
export function resolveAllowedTestCommandV1(command) {
  const text = String(command ?? '').trim();
  if (!text) return Object.freeze({ allowed: false, reason: 'TEST_COMMAND_NOT_CONFIGURED' });
  if (UNSAFE_COMMAND_SHAPE.test(text)) return Object.freeze({ allowed: false, reason: 'TEST_COMMAND_UNSAFE_SHAPE' });
  if (text.includes('..')) return Object.freeze({ allowed: false, reason: 'TEST_COMMAND_PATH_ESCAPE' });
  const tokens = text.split(/\s+/u);
  if (tokens.some((token) => token.startsWith('/') || token.includes('..'))) {
    return Object.freeze({ allowed: false, reason: tokens.some((token) => token.startsWith('/')) ? 'TEST_COMMAND_ABSOLUTE_PATH' : 'TEST_COMMAND_PATH_ESCAPE' });
  }
  const rule = ALLOWED_TEST_COMMAND_RULES_V2.find((entry) => entry.pattern.test(text));
  if (!rule) return Object.freeze({ allowed: false, reason: 'TEST_COMMAND_NOT_ALLOWED' });
  const binary = rule.kind === 'binary' ? tokens[0] : null;
  const args = rule.kind === 'binary' ? tokens.slice(1) : tokens.slice(1);
  return Object.freeze({ allowed: true, rule: rule.id, kind: rule.kind, binary, args: Object.freeze(args) });
}

function writeAtomicPreservingMode(path, content) {
  const mode = existsSync(path) ? statSync(path).mode & 0o777 : 0o644;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-ai-dev-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, content, { mode, flag: 'wx' });
  const fd = openSync(tmp, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, path);
  chmodSync(path, mode);
}

/** 실패 시 원본 복원(쓰기 전 스냅샷 기준). 원자적 쓰기 + 모드 보존. */
export function restoreOriginalsV1({ originals = [] } = {}) {
  const restored = [];
  const failed = [];
  for (const entry of originals) {
    const absolute = String(entry?.absolute ?? '');
    if (!absolute) { failed.push({ path: entry?.path ?? 'UNKNOWN', reason: 'ABSOLUTE_PATH_UNKNOWN' }); continue; }
    try {
      writeAtomicPreservingMode(absolute, String(entry?.before ?? ''));
      restored.push(entry?.path ?? absolute);
    } catch (error) {
      failed.push({ path: entry?.path ?? absolute, reason: String(error?.code ?? error?.message ?? 'RESTORE_FAILED').slice(0, 120) });
    }
  }
  return Object.freeze({ attempted: originals.length, restored: Object.freeze(restored), failed: Object.freeze(failed) });
}

/** 간단한 미리보기: 변경된 줄만 앞부분 위주로 보여준다(프롬프트 크기 제한). */
export function buildDiffPreviewV1({ before = '', after = '', path = '', limit = 120 } = {}) {
  const a = String(before).split('\n');
  const b = String(after).split('\n');
  const lines = [`--- ${path}`, `+++ ${path}`];
  const max = Math.min(Math.max(a.length, b.length), limit);
  for (let i = 0; i < max; i += 1) {
    if (a[i] === b[i]) continue;
    if (a[i] !== undefined) lines.push(`- ${a[i]}`);
    if (b[i] !== undefined) lines.push(`+ ${b[i]}`);
    if (lines.length > limit) { lines.push('... (truncated)'); break; }
  }
  return lines.join('\n');
}

export function createPatchExecutorV1({ repoRoot = process.cwd(), limits = {}, runTestsCommand = null, env = process.env } = {}) {
  return Object.freeze({
    contract: PATCH_EXECUTOR_CONTRACT_V1,

    /** 적용 전 검증만 수행(부작용 없음). */
    validatePatch({ task = {}, patch = {} } = {}) {
      const files = Array.isArray(patch.files) ? patch.files : [];
      const errors = [];
      if (files.length === 0) errors.push('NO_FILES');

      const budget = evaluatePatchBudgetV1({ files: files.map((file) => file.path), changedLines: patch.changedLines ?? 0, limits });
      if (!budget.allowed) errors.push(...budget.violations.map((violation) => violation.id));

      const prepared = [];
      for (const file of files) {
        const path = String(file?.path ?? '').trim();
        if (!path || path.startsWith('/') || path.includes('..')) { errors.push(`PATH_INVALID:${path}`); continue; }
        const absolute = resolve(repoRoot, path);
        if (!absolute.startsWith(resolve(repoRoot))) { errors.push(`PATH_ESCAPE:${path}`); continue; }

        const classification = classifyRiskV1({ text: `${task.title ?? ''} ${(task.acceptance ?? []).join(' ')}`, files: [path], repoRoot });
        if (!classification.autoFixAllowed) {
          errors.push(`NOT_AUTOFIXABLE:${path}:${classification.riskClasses.join(',')}`);
          continue;
        }
        // 하드 가드/키 유출 스캔 대상: diff 가 있으면 "추가된 줄"만 본다.
        // (파일 전체를 스캔하면 liveTrading=false 같은 안전 문구가 들어있는 파일은 어떤 패치도 통과 못 한다.)
        const addedLines = typeof patch?.diffText === 'string'
          ? patch.diffText.split('\n').filter((line) => line.startsWith('+') && !line.startsWith('+++')).map((line) => line.slice(1)).join('\n')
          : '';
        const scanText = addedLines.trim() ? addedLines : String(file?.content ?? '');
        const guard = scanHardGuardViolationsV1({ texts: [scanText] });
        if (!guard.allowed) { errors.push(`HARD_GUARD_IN_CONTENT:${guard.violations.map((violation) => violation.id).join(',')}`); continue; }
        const leak = scanKeyLeaksV1(scanText);
        if (!leak.clean) { errors.push(`KEY_MATERIAL_IN_CONTENT:${leak.hits.join(',')}`); continue; }

        const before = existsSync(absolute) ? readFileSync(absolute, 'utf8') : '';
        // 라운드42: 적용 직전 기준 해시 재검증(생성 시점 스냅샷과 다르면 충돌로 거부).
        const expectedBase = patch?.baseHashes?.[path];
        if (expectedBase && sha256TextV1(before) !== expectedBase) { errors.push(`BASE_HASH_MISMATCH:${path}`); continue; }
        prepared.push({ path, absolute, before, after: String(file.content ?? ''), changedLines: countChangedLinesV1(before, String(file.content ?? '')) });
      }

      const totalChanged = prepared.reduce((sum, file) => sum + file.changedLines, 0);
      if (totalChanged > Number(limits.maxChangedLinesPerTask ?? 40)) errors.push('RECOMPUTED_CHANGED_LINES_EXCEEDED');
      if (prepared.some((file) => file.before === file.after)) errors.push('NO_OP_PATCH');

      return Object.freeze({
        ok: errors.length === 0,
        errors: Object.freeze(errors),
        prepared: Object.freeze(prepared.map(({ path, changedLines }) => ({ path, changedLines }))),
        totalChangedLines: totalChanged,
      });
    },

    /** 검증 통과 시 적용. 문법 오류면 아무 것도 쓰지 않는다. */
    async applyPatch({ task = {}, patch = {} } = {}) {
      const validation = this.validatePatch({ task, patch });
      if (!validation.ok) {
        const error = new Error(`PATCH_REJECTED:${validation.errors.join(',')}`);
        error.code = 'PATCH_REJECTED';
        error.errors = validation.errors;
        throw error;
      }
      const originals = [];
      const written = [];
      for (const file of patch.files) {
        const absolute = resolve(repoRoot, file.path);
        const before = readFileSync(absolute, 'utf8');
        const after = String(file.content ?? '');
        if (/\.(mjs|cjs|js)$/u.test(file.path)) {
          const tmpCheck = `${absolute}.syntax-${process.pid}.mjs`;
          writeFileSync(tmpCheck, after, { mode: 0o600 });
          try {
            await execFileAsync(process.execPath, ['--check', tmpCheck], { timeout: 30_000 });
          } catch (error) {
            const syntax = new Error(`SYNTAX_CHECK_FAILED:${file.path}`);
            syntax.code = 'SYNTAX_CHECK_FAILED';
            syntax.detail = String(error?.stderr ?? error?.message ?? '').slice(0, 200);
            syntax.originals = Object.freeze(originals.slice());
            throw syntax;
          } finally {
            try { unlinkSync(tmpCheck); } catch { /* ignore */ }
          }
        }
        originals.push({ path: file.path, absolute, before });
        writeAtomicPreservingMode(absolute, after);
        written.push({ path: file.path, changedLines: countChangedLinesV1(before, after) });
      }
      return Object.freeze({ contract: PATCH_EXECUTOR_CONTRACT_V1, applied: true, written: Object.freeze(written), rollbackAvailable: true, originals: Object.freeze(originals) });
    },

    /** 테스트 실행(허용 명령만). 실패는 상위에서 작업 단위 격리로 처리된다. */
    async runTests({ task = {} } = {}) {
      const configured = runTestsCommand ?? task.runCommand ?? null;
      const commandList = Array.isArray(configured) ? configured.map((entry) => String(entry)) : (configured ? [String(configured)] : []);
      if (commandList.length === 0) {
        const error = new Error('TEST_COMMAND_NOT_CONFIGURED'); error.code = 'TEST_COMMAND_NOT_CONFIGURED'; throw error;
      }
      // 계약 v2: 명령별로 허용 목록을 먼저 검사한다(하나라도 목록 밖이면 아무것도 실행하지 않는다).
      const resolvedList = commandList.map((command) => ({ command, resolved: resolveAllowedTestCommandV1(command) }));
      const blocked = resolvedList.find((entry) => !entry.resolved.allowed);
      if (blocked) {
        const error = new Error(blocked.resolved.reason);
        error.code = blocked.resolved.reason;
        error.detail = blocked.command.slice(0, 200);
        throw error;
      }
      const perCommand = [];
      for (const { command, resolved } of resolvedList) {
        const single = await runOneCommand({ command, resolved, repoRoot, env });
        perCommand.push(single);
        if (single.ok !== true) {
          return Object.freeze({
            ok: false,
            reason: single.reason ?? 'TEST_FAILED',
            passed: perCommand.reduce((sum, row) => sum + Number(row.passed ?? 0), 0),
            failed: single.failed ?? 1,
            summary: `failed at: ${command}`,
            contract: TEST_CONTRACT_V2,
            commands: Object.freeze(perCommand),
          });
        }
      }
      return Object.freeze({
        ok: true,
        passed: perCommand.reduce((sum, row) => sum + Number(row.passed ?? 0), 0),
        failed: 0,
        summary: perCommand.map((row) => row.summary).join(' | '),
        contract: TEST_CONTRACT_V2,
        commands: Object.freeze(perCommand),
      });
    },
  });
}

/** 단일 허용 명령 실행. 실패해도 던지지 않고 결과 객체로 돌려준다(명령별 기록). */
async function runOneCommand({ command, resolved, repoRoot, env }) {
  const executable = resolved.kind === 'binary' ? resolve(repoRoot, String(resolved.binary)) : process.execPath;
  if (resolved.kind === 'binary' && !existsSync(executable)) {
    return { command, ok: false, reason: 'TEST_BINARY_MISSING', passed: 0, failed: 1, rule: resolved.rule, summary: 'binary missing' };
  }
  try {
        const { stdout } = await execFileAsync(executable, resolved.args, { cwd: repoRoot, timeout: 300_000, maxBuffer: 8 * 1024 * 1024, env: { ...env, NODE_OPTIONS: '' } });
        const pass = /^# pass (\d+)/mu.exec(stdout)?.[1] ?? null;
        const fail = /^# fail (\d+)/mu.exec(stdout)?.[1] ?? null;
        // tsc --noEmit 은 출력 없이 종료코드 0 이면 성공. node --test 는 pass/fail 머커가 없으면 판정 불가로 실패 처리한다.
        if (pass === null && fail === null) {
          if (resolved.kind === 'binary') return { command, ok: true, passed: 0, failed: 0, summary: 'exit=0', rule: resolved.rule, stdoutTail: stdout.slice(-800) };
          return { command, ok: false, reason: 'TEST_OUTPUT_UNPARSEABLE', passed: 0, failed: 0, summary: 'no pass/fail marker', rule: resolved.rule, stdoutTail: stdout.slice(-800) };
        }
        return { command, ok: fail === '0', passed: Number(pass ?? 0), failed: Number(fail ?? 0), summary: `pass=${pass ?? '?'} fail=${fail ?? '?'}`, rule: resolved.rule, stdoutTail: stdout.slice(-800) };
  } catch (error) {
        const stdout = String(error?.stdout ?? '');
        const fail = /^# fail (\d+)/mu.exec(stdout)?.[1] ?? null;
        const pass = /^# pass (\d+)/mu.exec(stdout)?.[1] ?? null;
        return { command, ok: false, reason: 'TEST_FAILED', passed: Number(pass ?? 0), failed: Number(fail ?? 0), summary: `pass=${pass ?? '?'} fail=${fail ?? '?'}`, rule: resolved.rule, stdoutTail: `${stdout}\n${String(error?.stderr ?? '')}`.slice(-800) };
  }
}
