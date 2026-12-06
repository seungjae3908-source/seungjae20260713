import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  appendCrossVerificationV1,
  assertPromotableV1,
  classifyCrossVerificationV1,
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
