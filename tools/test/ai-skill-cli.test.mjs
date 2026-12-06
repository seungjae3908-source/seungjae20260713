/**
 * ai-skill-cli.test.mjs — 스킬 CLI 스모크(네트워크·키 없이 돌아야 한다).
 *
 * 계약:
 *   1) `list` 는 전역/레포 스킬을 발견해 JSON 으로 낸다.
 *   2) `doctor` 는 키 **존재 여부만** 말하고 값은 출력하지 않는다.
 *   3) `--live` 없는 `ask` 는 실제 호출 없이 dry-run 으로 끝난다.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = join(REPO, 'tools', 'ai-skill-cli.mjs');

function run(args, { allowFail = false } = {}) {
  try {
    return execFileSync(process.execPath, [CLI, ...args], { cwd: REPO, encoding: 'utf8', timeout: 60_000 });
  } catch (error) {
    if (!allowFail) throw error;
    return `${error.stdout ?? ''}${error.stderr ?? ''}`;
  }
}

test('list --json 은 스킬을 발견하고 최소 1개 이상을 보고한다', () => {
  const out = run(['list', '--json']);
  const parsed = JSON.parse(out);
  const items = Array.isArray(parsed) ? parsed : (parsed.skills ?? parsed.shared ?? []);
  assert.ok(items.length >= 1, `스킬이 하나도 없다: ${out.slice(0, 300)}`);
  const names = items.map((item) => item.name);
  assert.ok(names.includes('signal-search'), `대표 스킬 누락: ${names.slice(0, 10).join(',')}`);
});

test('doctor 는 키 값을 출력하지 않는다(존재 여부만)', () => {
  const out = run(['doctor'], { allowFail: true });
  assert.match(out, /"gemini"|"groq"/u);
  assert.doesNotMatch(out, /\b(sk-|gsk_|AIza)[A-Za-z0-9_-]{16,}/u, 'API 키 형태의 문자열이 출력됐다');
});

test('--live 없는 ask 는 dry-run 으로 끝나고 네트워크를 타지 않는다', () => {
  const out = run(['ask', '--skill', 'signal-search', '--provider', 'groq', '--question', '스모크'], { allowFail: true });
  assert.match(out, /dry[- ]?run|DRY_RUN|live/iu, `dry-run 안내가 없다: ${out.slice(0, 300)}`);
});
