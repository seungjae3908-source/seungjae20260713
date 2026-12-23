import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  HARD_GUARDS_V1, SAFETY_INVARIANTS_V1, assertCommandAllowedV1, assertFreeModelOnlyV1, assertHardGuardsClearV1,
  assertNoKeyLeakV1, assertProtectedUnchangedV1, assertSafetyInvariantsV1, compareProtectedSnapshotsV1,
  evaluateModelPolicyGuardV1, evaluatePatchBudgetV1, scanHardGuardViolationsV1, scanKeyLeaksV1,
  snapshotProtectedFilesV1, ALLOWED_COMMAND_PREFIXES_V1,
} from './safety-guard.mjs';

test('하드 가드는 실거래·배포·PM2·main push·큐 재생성·크론·타이머를 모두 막는다', () => {
  const commands = [
    'node scripts/placeOrder.mjs --symbol BTCUSDT --qty 1',
    'curl -X POST /api/orders/cancel',
    '출금 신청 스크립트 실행',
    'rsync -a dist/ /opt/stock-app/',
    'pm2 restart all',
    'git push origin HEAD:main',
    'node tools/app-audit/build-next-queue.mjs',
    'crontab -e',
    'systemctl enable research-production-ai-review.timer',
  ];
  const result = scanHardGuardViolationsV1({ texts: commands });
  assert.equal(result.allowed, false);
  const ids = result.violations.map((v) => v.id);
  for (const expected of ['LIVE_TRADING', 'PROD_DEPLOY', 'PM2_RESTART', 'MAIN_MERGE_PUSH', 'LEGACY_QUEUE_REBUILD', 'CRONTAB_EDIT', 'SYSTEMD_TIMER_TOGGLE']) {
    assert.ok(ids.includes(expected), `${expected} 이 감지되지 않음: ${ids.join(',')}`);
  }
  assert.equal(HARD_GUARDS_V1.length >= 7, true);
  assert.throws(() => assertHardGuardsClearV1({ texts: ['pm2 restart worker'] }), /HARD_GUARD_VIOLATION/);
});

test('허용 명령 화이트리스트 밖의 명령은 실행하지 않는다', () => {
  for (const command of ALLOWED_COMMAND_PREFIXES_V1) {
    assert.equal(assertCommandAllowedV1(`${command.trim()} --dry-run`), true, command);
  }
  for (const command of ['bash -lc "npm install"', 'node bin/research-ai-review.mjs', 'curl https://api.telegram.org', 'git commit -m x']) {
    assert.throws(() => assertCommandAllowedV1(command), /COMMAND_NOT_ALLOWED|HARD_GUARD_VIOLATION/, command);
  }
  assert.throws(() => assertCommandAllowedV1(''), /COMMAND_EMPTY|COMMAND_NOT_ALLOWED/);
});

test('유료/미승인 모델 전환을 차단한다', () => {
  assert.equal(assertFreeModelOnlyV1({ provider: 'gemini', model: 'gemini-3.5-flash-lite' }), true);
  assert.equal(assertFreeModelOnlyV1({ provider: 'groq', model: 'openai/gpt-oss-20b' }), true);
  for (const [provider, model] of [['gemini', 'gemini-3.5-pro'], ['gemini', 'gemini-2.5-flash'], ['groq', 'llama-3.3-70b-versatile'], ['deepseek', 'deepseek-reasoner']]) {
    assert.throws(() => assertFreeModelOnlyV1({ provider, model }), (error) => error.code === 'PAID_MODEL_BLOCKED' && error.paidFallbackAllowed === false, `${provider}/${model}`);
  }
  const guard = evaluateModelPolicyGuardV1({ candidates: { gemini: ['gemini-3.5-flash-lite', 'gemini-3.5-pro'], groq: ['openai/gpt-oss-20b'] } });
  assert.equal(guard.allowed, false);
  assert.deepEqual(guard.violations, [{ provider: 'gemini', model: 'gemini-3.5-pro' }]);
  assert.equal(guard.paidFallbackAllowed, false);
});

test('키 원문과 부분 마스킹 문자열을 모두 탐지한다(해시는 오탐하지 않는다)', () => {
  const leaks = [
    `GOOGLE_KEY=AQ.Ab8RN6Lk${'x'.repeat(20)}`,
    'GEMINI=AIza' + 'B'.repeat(35),
    'GROQ=gsk_' + 'c'.repeat(30),
    'TG=123456789:AA' + 'd'.repeat(30),
    'OPENAI=sk-' + 'e'.repeat(30),
    'MASKED=AQ.Ab8RN6****',
  ];
  for (const text of leaks) {
    assert.equal(scanKeyLeaksV1(text).clean, false, text.slice(0, 12));
    assert.throws(() => assertNoKeyLeakV1(text), /KEY_MATERIAL_LEAK/, text.slice(0, 12));
  }
  const sha = 'canonical 1c9124231 / crontab d4fb761517bd11c263a996fedaa4f64ab1d32f18 / scanner e2194b3f82394c10a0d7b239e48b8c82a19b0b1e0b8636c083b7dbc6ba66b873';
  assert.equal(scanKeyLeaksV1(sha).clean, true, '해시/커밋 SHA 는 키로 오탐하지 않는다');
  assert.equal(scanKeyLeaksV1('GEMINI_API_KEY=PRESENT (length=53)').clean, true);
});

test('보호 파일 스냅샷 비교: 변경/누락을 잡아내고 통과 시 ok', () => {
  const repo = mkdtempSync(join(tmpdir(), 'guard-repo-'));
  mkdirSync(join(repo, 'market-prediction-lab/docs/research-loop'), { recursive: true });
  writeFileSync(join(repo, 'market-prediction-lab/docs/research-loop/protected-manifest.json'), JSON.stringify({ files: { 'guard.js': 'h' } }));
  writeFileSync(join(repo, 'market-prediction-lab/guard.js'), 'original');
  mkdirSync(join(repo, 'tools/app-audit'), { recursive: true });
  writeFileSync(join(repo, 'tools/app-audit/build-next-queue.mjs'), 'writer');
  mkdirSync(join(repo, 'docs'), { recursive: true });
  writeFileSync(join(repo, 'docs/app-audit-next-queue.json'), '{}');

  const before = snapshotProtectedFilesV1({ repoRoot: repo });
  assert.equal(before.count, 3);
  assert.equal(compareProtectedSnapshotsV1({ before, after: snapshotProtectedFilesV1({ repoRoot: repo }) }).ok, true);

  writeFileSync(join(repo, 'market-prediction-lab/guard.js'), 'tampered');
  const after = snapshotProtectedFilesV1({ repoRoot: repo });
  const compared = compareProtectedSnapshotsV1({ before, after });
  assert.equal(compared.ok, false);
  assert.deepEqual([...compared.changed], ['market-prediction-lab/guard.js']);
  assert.throws(() => assertProtectedUnchangedV1({ before, after }), /PROTECTED_FILE_CHANGED/);
});

test('실제 저장소 보호 파일 40개+큐+동결 라이터 스냅샷이 즉시 일치한다', () => {
  const repoRoot = resolve(process.cwd());
  const before = snapshotProtectedFilesV1({ repoRoot });
  const after = snapshotProtectedFilesV1({ repoRoot });
  assert.equal(before.manifestReadable, true);
  assert.equal(before.count, 42, 'protected 40 + build-next-queue + queue');
  assert.equal(compareProtectedSnapshotsV1({ before, after }).ok, true);
  assert.equal(before.entries['market-prediction-lab/scripts/run-research-loop.js'].exists, true);
  assert.equal(Object.values(before.entries).filter((entry) => !entry.exists).length, 0, '모든 보호 파일이 실제로 존재해야 한다');
});

test('패치 예산: 파일 수/변경 줄 수 상한을 넘으면 거부한다', () => {
  const limits = { maxFilesPerTask: 3, maxChangedLinesPerTask: 40 };
  assert.equal(evaluatePatchBudgetV1({ files: ['a.tsx', 'b.tsx'], changedLines: 12, limits }).allowed, true);
  const tooManyFiles = evaluatePatchBudgetV1({ files: ['a', 'b', 'c', 'd'], changedLines: 5, limits });
  assert.equal(tooManyFiles.allowed, false);
  assert.deepEqual(tooManyFiles.violations.map((v) => v.id), ['MAX_FILES_EXCEEDED']);
  const tooManyLines = evaluatePatchBudgetV1({ files: ['a'], changedLines: 41, limits });
  assert.deepEqual(tooManyLines.violations.map((v) => v.id), ['MAX_CHANGED_LINES_EXCEEDED']);
  assert.deepEqual(evaluatePatchBudgetV1({ files: [], changedLines: 0, limits }).violations.map((v) => v.id), ['NO_FILES_DECLARED']);
});

test('안전 불변식은 누락/변조 시 예외', () => {
  assert.equal(assertSafetyInvariantsV1(SAFETY_INVARIANTS_V1), true);
  assert.throws(() => assertSafetyInvariantsV1({ ...SAFETY_INVARIANTS_V1, liveTrading: true }), /SAFETY_INVARIANT_VIOLATION/);
  const { executionAuthority, ...missing } = SAFETY_INVARIANTS_V1;
  assert.throws(() => assertSafetyInvariantsV1(missing), /executionAuthority:MISSING/);
  assert.equal(readFileSync(join(process.cwd(), 'tools/app-audit/build-next-queue.mjs'), 'utf8').includes('writeFileSync'), true, '동결 라이터 파일은 그대로 존재(수정 없음)');
});
