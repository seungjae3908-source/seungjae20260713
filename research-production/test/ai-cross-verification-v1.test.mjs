import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  appendCrossVerificationOnceV1,
  appendCrossVerificationV1,
  assertPromotableV1,
  classifyCrossVerificationV1,
  deriveHypothesisIdV1,
  findCrossVerificationV1,
  normalizeHypothesisTextV1,
  readCrossVerificationLedgerV1,
} from '../src/ai-cross-verification-v1.mjs';

const NOW = Date.UTC(2026, 10, 20, 7, 0);
const ok = (decision, claims) => ({ status: 'OK', model: 'test-model', decision, claims, basis: ['evidence-1'] });

test('agreement on the same claims yields ADOPT and is promotable', () => {
  const record = classifyCrossVerificationV1({
    hypothesisId: 'h-1',
    gemini: ok('ADOPT', ['RSI divergence precedes reversal', 'volume confirms breakout']),
    groq: ok('ADOPT', ['Volume confirms breakout', 'RSI divergence precedes reversal']),
    nowMs: NOW,
  });
  assert.equal(record.finalDecision, 'ADOPT');
  assert.equal(record.agreedClaims.length, 2);
  assert.equal(record.conflictingClaims.length, 0);
  assert.equal(record.conflictReason, null);
  assert.equal(assertPromotableV1(record), true);
  assert.ok(record.calledAtIso.endsWith('Z'));
});

test('a single contradicting claim blocks promotion even when both say ADOPT', () => {
  const record = classifyCrossVerificationV1({
    hypothesisId: 'h-2',
    gemini: ok('ADOPT', ['breakout holds above VWAP']),
    groq: ok('ADOPT', ['breakout fails below VWAP']),
    nowMs: NOW,
  });
  assert.equal(record.finalDecision, 'INSUFFICIENT');
  assert.equal(record.conflictReason, 'OPINION_CONFLICT');
  assert.equal(record.conflictingClaims.length, 2);
  assert.throws(() => assertPromotableV1(record), err => err.code === 'CROSS_VERIFICATION_NOT_ADOPTED');
});

test('provider failure is recorded, not silently treated as agreement', () => {
  const record = classifyCrossVerificationV1({
    hypothesisId: 'h-3',
    gemini: ok('ADOPT', ['claim']),
    groq: { status: 'FAILED', errorCode: 'GROQ_429', model: 'test-model' },
    nowMs: NOW,
  });
  assert.equal(record.finalDecision, 'INSUFFICIENT');
  assert.equal(record.conflictReason, 'PROVIDER_FAILURE');
  assert.deepEqual(record.failures.map(f => f.provider), ['groq']);
  assert.equal(record.failures[0].code, 'GROQ_429');
});

test('rejection by either provider wins over agreement', () => {
  const record = classifyCrossVerificationV1({
    hypothesisId: 'h-4',
    gemini: ok('ADOPT', ['same claim']),
    groq: ok('REJECT', ['same claim']),
    nowMs: NOW,
  });
  assert.equal(record.finalDecision, 'REJECT');
  assert.throws(() => assertPromotableV1(record), /NOT_ADOPTED/u);
});

test('mixed ADOPT and PILOT degrades to PILOT and stays unpromoted', () => {
  const record = classifyCrossVerificationV1({
    hypothesisId: 'h-5',
    gemini: ok('ADOPT', ['c']),
    groq: ok('PILOT', ['c']),
    nowMs: NOW,
  });
  assert.equal(record.finalDecision, 'PILOT');
  assert.throws(() => assertPromotableV1(record), /NOT_ADOPTED/u);
});

test('malformed opinions are rejected instead of defaulted', () => {
  assert.throws(() => classifyCrossVerificationV1({ hypothesisId: 'h', gemini: null, groq: ok('ADOPT', ['c']) }), /GEMINI_MISSING/u);
  assert.throws(
    () => classifyCrossVerificationV1({ hypothesisId: 'h', gemini: ok('MAYBE', ['c']), groq: ok('ADOPT', ['c']) }),
    /DECISION_INVALID/u,
  );
  assert.throws(() => classifyCrossVerificationV1({ hypothesisId: '', gemini: ok('ADOPT', ['c']), groq: ok('ADOPT', ['c']) }), /HYPOTHESIS_ID_INVALID/u);
});

test('secrets never enter the record', () => {
  assert.throws(
    () => classifyCrossVerificationV1({
      hypothesisId: 'h-6',
      gemini: ok('ADOPT', ['api_key = sk-abcdefghijklmnop']),
      groq: ok('ADOPT', ['api_key = sk-abcdefghijklmnop']),
      nowMs: NOW,
    }),
    /SECRET_REJECTED/u,
  );
});

test('ledger appends without rewriting history and uses private permissions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xv-'));
  const filePath = join(root, 'nested', 'ledger.jsonl');
  const first = classifyCrossVerificationV1({ hypothesisId: 'h-7', gemini: ok('ADOPT', ['c']), groq: ok('ADOPT', ['c']), nowMs: NOW });
  const second = classifyCrossVerificationV1({ hypothesisId: 'h-8', gemini: ok('PILOT', ['c']), groq: ok('PILOT', ['c']), nowMs: NOW });

  const a = await appendCrossVerificationV1({ filePath, record: first });
  const b = await appendCrossVerificationV1({ filePath, record: second });
  assert.equal(a.appended, true);
  assert.equal(b.appended, true);

  const lines = (await readFile(filePath, 'utf8')).trim().split('\n');
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).hypothesisId, 'h-7');
  assert.equal(JSON.parse(lines[1]).hypothesisId, 'h-8');

  const fileMode = (await stat(filePath)).mode & 0o777;
  const dirMode = (await stat(join(root, 'nested'))).mode & 0o777;
  assert.equal(fileMode, 0o600);
  assert.equal(dirMode, 0o700);
});

// --- P2-DUAL-AI-VERIFY-DEDUPE: 같은 가설은 같은 id, 원장에는 한 번만 ---

test('가설 본문에서 만든 id 는 공백/유니코드 정규화에 흔들리지 않는다', () => {
  const a = deriveHypothesisIdV1('  Breakout   confirmed by   volume  ');
  const b = deriveHypothesisIdV1('Breakout confirmed by volume');
  const c = deriveHypothesisIdV1('Breakout confirmed by volume and rising ADX');
  assert.equal(a, b, '연속 공백 차이는 같은 id 여야 한다');
  assert.match(a, /^hyp-[0-9a-f]{32}$/u);
  assert.notEqual(a, c, '본문이 다르면 다른 id 여야 한다');
  // 전각 문자는 NFKC 로 동일 문자로 취급한다(같은 가설을 다르게 세지 않기 위함).
  assert.equal(deriveHypothesisIdV1('Ｂreakout confirmed by volume'), b, 'NFKC 동치는 같은 id 여야 한다');
});

test('빈 가설은 id 를 만들지 않고 거부한다', () => {
  assert.throws(() => deriveHypothesisIdV1('   '), /HYPOTHESIS_TEXT_INVALID/u);
  assert.throws(() => deriveHypothesisIdV1(null), /HYPOTHESIS_TEXT_INVALID/u);
  assert.throws(() => normalizeHypothesisTextV1('x'.repeat(4001)), /TOO_LONG/u);
});

test('원장 읽기는 없는 파일을 빈 원장으로, 깨진 줄은 세어서 알려준다', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xv-read-'));
  const filePath = join(root, 'ledger.jsonl');
  const empty = await readCrossVerificationLedgerV1({ filePath });
  assert.equal(empty.records.length, 0);
  assert.equal(empty.malformedLines, 0);

  const record = classifyCrossVerificationV1({ hypothesisId: 'h-9', gemini: ok('ADOPT', ['c']), groq: ok('ADOPT', ['c']), nowMs: NOW });
  await appendCrossVerificationV1({ filePath, record });
  await appendCrossVerificationV1({ filePath, record: { ...record, hypothesisId: 'h-10' } });
  const { appendFile } = await import('node:fs/promises');
  await appendFile(filePath, '{"not":"a cross verification record"}\n{broken json\n', 'utf8');

  const read = await readCrossVerificationLedgerV1({ filePath });
  assert.equal(read.records.length, 2);
  assert.equal(read.malformedLines, 2);
  assert.equal(findCrossVerificationV1(read.records, 'h-10')?.hypothesisId, 'h-10');
  assert.equal(findCrossVerificationV1(read.records, 'h-404'), null);
});

test('같은 가설 id 는 두 번 기록되지 않는다(중복 검증 차단)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xv-dedupe-'));
  const filePath = join(root, 'ledger.jsonl');
  const record = classifyCrossVerificationV1({
    hypothesisId: deriveHypothesisIdV1('Volume-confirmed breakout has positive expectancy after fees'),
    gemini: ok('ADOPT', ['fees covered']), groq: ok('ADOPT', ['fees covered']), nowMs: NOW,
  });

  const first = await appendCrossVerificationOnceV1({ filePath, record });
  const second = await appendCrossVerificationOnceV1({ filePath, record });

  assert.equal(first.appended, true);
  assert.equal(first.duplicate, false);
  assert.equal(second.appended, false, '중복은 append 하지 않는다');
  assert.equal(second.duplicate, true);
  assert.equal(second.existing.hypothesisId, record.hypothesisId);

  const lines = (await readFile(filePath, 'utf8')).trim().split('\n');
  assert.equal(lines.length, 1, '원장은 append-only 이고 중복 줄이 없어야 한다');
});

test('가설이 다르면 각각 기록된다', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xv-dedupe2-'));
  const filePath = join(root, 'ledger.jsonl');
  const mk = text => classifyCrossVerificationV1({
    hypothesisId: deriveHypothesisIdV1(text),
    gemini: ok('ADOPT', ['c']), groq: ok('ADOPT', ['c']), nowMs: NOW,
  });
  assert.equal((await appendCrossVerificationOnceV1({ filePath, record: mk('hypothesis A') })).appended, true);
  assert.equal((await appendCrossVerificationOnceV1({ filePath, record: mk('hypothesis B') })).appended, true);
  const read = await readCrossVerificationLedgerV1({ filePath });
  assert.equal(read.records.length, 2);
  assert.notEqual(read.records[0].hypothesisId, read.records[1].hypothesisId);
});
