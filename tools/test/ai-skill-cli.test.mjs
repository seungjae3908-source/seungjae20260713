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

/* ── 라우팅(트리거) 평가 채점 ─────────────────────────────────────────────── */

test('라우팅 응답 파서: 코드펜스·설명문이 섞여도 첫 JSON 객체를 읽는다', async () => {
  const { parseRouteResponse } = await import('../ai-skill-cli.mjs');
  const parsed = parseRouteResponse('결과입니다:\n```json\n{"1":"Chart-Analysis","2":"none","3":null}\n```', ['1', '2', '3']);
  assert.deepEqual(parsed, { 1: 'chart-analysis', 2: 'none', 3: null });
  assert.equal(parseRouteResponse('설명만 있고 JSON 없음', ['1']), null);
  assert.equal(parseRouteResponse('```{"1":"a"```', ['1']), null, '깨진 JSON 은 null');
});

test('라우팅 채점: 긍정/부정·근접 오답을 구분하고 스킬별 FP 를 센다', async () => {
  const { gradeRoute } = await import('../ai-skill-cli.mjs');
  const evals = [
    { id: '1', query: 'q1', expect: 'chart-analysis' },
    { id: '2', query: 'q2', expect: 'chart-analysis' },
    { id: '3', query: 'q3', expect: 'none' },
    { id: '4', query: 'q4', expect: 'none' },
    { id: '5', query: 'q5', expect: 'repo-preflight' },
  ];
  const grade = gradeRoute(evals, { 1: 'chart-analysis', 2: 'none', 3: 'none', 4: 'signal-search', 5: 'repo-preflight' });
  assert.equal(grade.total, 5);
  assert.equal(grade.correct, 3);
  assert.equal(grade.accuracy, 0.6);
  assert.equal(grade.negativeFalsePositive, 1, '부정 케이스에서 다른 스킬을 고른 건 FP');
  assert.deepEqual(grade.mismatches.map((row) => row.id), ['2', '4']);
  const chart = grade.perSkill.find((row) => row.skill === 'chart-analysis');
  assert.equal(chart.hit, 1);
  assert.equal(chart.missed, 1);
  const signal = grade.perSkill.find((row) => row.skill === 'signal-search');
  assert.equal(signal.falsePositive, 1);
});

test('route 는 --live 없이 dry-run 으로 끝나고 evals 를 검증한다', () => {
  const out = run(['route', '--skills', 'chart-analysis,signal-search', '--evals', 'data/skill-cli/eval/skill-routing-4.v1.json', '--provider', 'groq'], { allowFail: true });
  assert.match(out, /"mode": "dry-run"/u);
  assert.match(out, /"evalCount": 16/u);
  const bad = run(['route', '--skills', 'chart-analysis,signal-search', '--evals', 'data/skill-cli/eval/없는파일.json', '--provider', 'groq'], { allowFail: true });
  assert.match(bad, /evals_file_missing/u);
});
