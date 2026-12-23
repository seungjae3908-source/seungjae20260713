import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  UNIFIED_DIFF_CONTRACT_V1, parseUnifiedDiffV1, applyUnifiedDiffV1, applyHunksToTextV1,
  countDiffChangedLinesV1, sha256TextV1, parseModelJsonV1,
} from './unified-diff.mjs';

const repo = () => mkdtempSync(join(tmpdir(), 'ai-dev-diff-'));
const BEFORE = ['line1', 'line2', 'line3', 'line4', 'line5'].join('\n');

test('unified diff 를 파싱하고 컨텍스트가 맞으면 적용한다', () => {
  const dir = repo();
  writeFileSync(join(dir, 'a.mjs'), `${BEFORE}\n`);
  const diff = [
    '--- a/a.mjs',
    '+++ b/a.mjs',
    '@@ -2,3 +2,4 @@',
    ' line2',
    '-line3',
    '+line3-fixed',
    '+line3-extra',
    ' line4',
  ].join('\n');
  const parsed = parseUnifiedDiffV1(diff);
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.files.length, 1);
  const applied = applyUnifiedDiffV1({ diffText: diff, repoRoot: dir });
  assert.equal(applied.ok, true, applied.errors.join(','));
  assert.equal(applied.files[0].content, ['line1', 'line2', 'line3-fixed', 'line3-extra', 'line4', 'line5', ''].join('\n'));
  assert.equal(applied.changedLines, 3);
  assert.equal(applied.baseHashes['a.mjs'], sha256TextV1(`${BEFORE}\n`));
  assert.equal(UNIFIED_DIFF_CONTRACT_V1, 'ai-dev-loop-unified-diff/v1');
});

test('기준 해시가 다르면 적용하지 않는다(동시 변경 충돌)', () => {
  const dir = repo();
  writeFileSync(join(dir, 'a.mjs'), `${BEFORE}\n`);
  const diff = ['--- a/a.mjs', '+++ b/a.mjs', '@@ -1,1 +1,1 @@', '-line1', '+line1-fixed'].join('\n');
  const applied = applyUnifiedDiffV1({ diffText: diff, repoRoot: dir, files: [{ path: 'a.mjs', content: 'stale\n' }] });
  assert.equal(applied.ok, false);
  assert.match(applied.errors.join(','), /PATCH_BASE_HASH_MISMATCH/u);
});

test('컨텍스트가 어긋나면 충돌로 중단한다', () => {
  const dir = repo();
  writeFileSync(join(dir, 'a.mjs'), `${BEFORE}\n`);
  const diff = ['--- a/a.mjs', '+++ b/a.mjs', '@@ -1,1 +1,1 @@', '-nope-line', '+nope-fixed'].join('\n');
  const applied = applyUnifiedDiffV1({ diffText: diff, repoRoot: dir });
  assert.equal(applied.ok, false);
  assert.match(applied.errors.join(','), /PATCH_CONTEXT_MISMATCH/u);
});

test('허용 목록 밖 경로는 적용하지 않는다(보호 경로 접근 차단)', () => {
  const dir = repo();
  writeFileSync(join(dir, 'a.mjs'), `${BEFORE}\n`);
  writeFileSync(join(dir, 'b.mjs'), `${BEFORE}\n`);
  const diff = ['--- a/b.mjs', '+++ b/b.mjs', '@@ -1,1 +1,1 @@', '-line1', '+line1-fixed'].join('\n');
  const applied = applyUnifiedDiffV1({ diffText: diff, repoRoot: dir, allowedPaths: ['a.mjs'] });
  assert.equal(applied.ok, false);
  assert.match(applied.errors.join(','), /PATCH_PATH_NOT_ALLOWED/u);
});

test('아무 것도 바뀌지 않는 diff 는 NO_OP 으로 거부한다', () => {
  const dir = repo();
  writeFileSync(join(dir, 'a.mjs'), `${BEFORE}\n`);
  const diff = ['--- a/a.mjs', '+++ b/a.mjs', '@@ -1,1 +1,1 @@', '-line1', '+line1'].join('\n');
  const applied = applyUnifiedDiffV1({ diffText: diff, repoRoot: dir });
  assert.equal(applied.ok, false);
  assert.match(applied.errors.join(','), /PATCH_NO_OP/u);
});

test('hunk 개수가 헤더와 다르면 실제 라인 수로 보정한다(적용은 컨텍스트 검증이 담당)', () => {
  const diff = ['--- a/a.mjs', '+++ b/a.mjs', '@@ -1,3 +1,3 @@', '-line1', '+line1-fixed'].join('\n');
  const parsed = parseUnifiedDiffV1(diff);
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.files[0].hunks[0].headerCountCorrected, true);
  assert.equal(parsed.files[0].hunks[0].oldCount, 1);
});

test('인근에 같은 컨텍스트가 있으면 위치를 보정해 적용한다', () => {
  const text = ['a', 'b', 'c', 'target', 'd'].join('\n');
  const hunks = [{ oldStart: 3, oldCount: 1, newStart: 3, newCount: 1, lines: [{ kind: '-', text: 'target' }, { kind: '+', text: 'fixed' }] }];
  assert.equal(applyHunksToTextV1({ text, hunks }), ['a', 'b', 'c', 'fixed', 'd'].join('\n'));
});

test('모델 응답 JSON 은 코드펜스/설명이 섞여도 추출한다', () => {
  assert.equal(parseModelJsonV1('```json\n{"diff":"x"}\n```').diff, 'x');
  assert.equal(parseModelJsonV1('설명... {"diff":"y"} 끝').diff, 'y');
  assert.equal(parseModelJsonV1('not json'), null);
  assert.equal(countDiffChangedLinesV1('a\nb\n', 'a\nc\n'), 2);
});

test('JSON 이 끊겨도 순수 unified diff 블록이면 복구한다', () => {
  const fenced = ['설명', '```diff', '--- a/x.ts', '+++ b/x.ts', '@@ -1 +1 @@', '-old', '+new', '```'].join('\n');
  const fromFence = parseModelJsonV1(fenced);
  assert.equal(fromFence.recovered, true);
  assert.match(fromFence.diff, /^--- a\/x\.ts/u);
  assert.equal(fromFence.diff.includes('```'), false);

  const bare = ['--- a/x.ts', '+++ b/x.ts', '@@ -1 +1 @@', '-old', '+new'].join('\n');
  const fromBare = parseModelJsonV1(bare);
  assert.equal(fromBare.recovered, true);
  assert.match(fromBare.diff, /^--- a\/x\.ts/u);

  // diff 가 없으면 여전히 null(fail-closed).
  assert.equal(parseModelJsonV1('{"rationale":"설명만 있고 diff 는 잘림'), null);
});
