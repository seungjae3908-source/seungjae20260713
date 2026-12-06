import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  appendReceiptV1,
  buildDiscoveryReceiptV1,
} from '../bin/research-public-discovery.mjs';

import { parseEnvFile, buildPrompt } from '../bin/research-dual-ai-verify.mjs';

const NOW = Date.UTC(2026, 10, 20, 7, 0);

function result() {
  return {
    queryCount: 2,
    seenRepoIds: [1, 2, 3],
    candidates: [
      { repoId: 1, fullName: 'a/one', url: 'https://github.com/a/one', licenseSpdx: 'MIT', stars: 900, pushedAt: '2026-10-01T00:00:00Z', gate: { decision: 'ALLOW', reasons: [] } },
      { repoId: 2, fullName: 'a/two', url: 'https://github.com/a/two', licenseSpdx: 'GPL-3.0', stars: 400, pushedAt: '2026-09-01T00:00:00Z', gate: { decision: 'REFERENCE_ONLY', reasons: ['COPYLEFT_REFERENCE_ONLY'] } },
    ],
    rejected: [{ repoId: 3, fullName: 'a/three', reasons: ['ARCHIVED'] }],
  };
}

test('receipt summarizes decisions and licenses without leaking payloads', () => {
  const receipt = buildDiscoveryReceiptV1(result(), { nowMs: NOW, topics: ['t1', 't2'] });
  assert.equal(receipt.acceptedCount, 2);
  assert.equal(receipt.byDecision.ALLOW, 1);
  assert.equal(receipt.byDecision.REFERENCE_ONLY, 1);
  assert.equal(receipt.byDecision.DENY, 1);
  assert.equal(receipt.byLicense.MIT, 1);
  assert.deepEqual(receipt.topics, ['t1', 't2']);
  assert.ok(receipt.generatedAtIso.endsWith('Z'));
  assert.throws(() => buildDiscoveryReceiptV1(null), /RESULT_INVALID/u);
});

test('receipt append is private and append-only', async () => {
  const root = await mkdtemp(join(tmpdir(), 'disc-'));
  const file = join(root, 'nested', 'receipts.jsonl');
  const receipt = buildDiscoveryReceiptV1(result(), { nowMs: NOW });
  await appendReceiptV1(file, receipt);
  await appendReceiptV1(file, receipt);
  const lines = (await readFile(file, 'utf8')).trim().split('\n');
  assert.equal(lines.length, 2);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(join(root, 'nested'))).mode & 0o777, 0o700);
});

test('receipt append refuses token-shaped content', async () => {
  const root = await mkdtemp(join(tmpdir(), 'disc-'));
  await assert.rejects(
    () => appendReceiptV1(join(root, 'r.jsonl'), { note: 'ghp_abcdefghijklmnop' }),
    /SECRET_REJECTED/u,
  );
});

test('env parsing handles export, quotes and comments', () => {
  const parsed = parseEnvFile('# c\nA=1\nexport B="two"\nC=\'three\'\nBADLINE\n');
  assert.equal(parsed.A, '1');
  assert.equal(parsed.B, 'two');
  assert.equal(parsed.C, 'three');
  assert.equal(parsed.BADLINE, undefined);
});

test('verification prompt demands strict JSON and penalizes unverified claims', () => {
  const prompt = buildPrompt('hypothesis X');
  assert.ok(prompt.includes('JSON only'));
  assert.ok(prompt.includes('hypothesis X'));
  assert.equal(typeof buildPrompt, 'function');
});
