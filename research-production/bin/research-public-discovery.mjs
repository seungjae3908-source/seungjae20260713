#!/usr/bin/env node
// One-shot public GitHub discovery for the research lab.
// Read-only against the public GitHub API. Never touches trading endpoints.
// Writes an append-only receipt under the research state root.
import { mkdir, open, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { discoverPublicRepositoriesV1 } from '../src/github-public-discovery-v1.mjs';

export const DEFAULT_TOPICS = Object.freeze([
  'algorithmic trading',
  'quantitative finance',
  'reinforcement learning trading',
  'market regime detection',
  'order flow trading',
  'funding rate open interest',
]);

export function buildDiscoveryReceiptV1(result, { nowMs = Date.now(), topics = DEFAULT_TOPICS } = {}) {
  if (!result || !Array.isArray(result.candidates)) throw new Error('DISCOVERY_RESULT_INVALID');
  const byDecision = { ALLOW: 0, NEEDS_REVIEW: 0, REFERENCE_ONLY: 0, DENY: 0 };
  const byLicense = {};
  for (const candidate of result.candidates) {
    byDecision[candidate.gate.decision] = (byDecision[candidate.gate.decision] ?? 0) + 1;
    byLicense[candidate.licenseSpdx] = (byLicense[candidate.licenseSpdx] ?? 0) + 1;
  }
  for (const rejected of result.rejected ?? []) byDecision.DENY += 1;
  return Object.freeze({
    contract: 'GITHUB_PUBLIC_DISCOVERY_RECEIPT_V1',
    generatedAtIso: new Date(nowMs).toISOString(),
    topics: Object.freeze([...topics]),
    queryCount: result.queryCount,
    seenCount: result.seenRepoIds?.length ?? 0,
    acceptedCount: result.candidates.length,
    byDecision: Object.freeze(byDecision),
    byLicense: Object.freeze(byLicense),
    candidates: Object.freeze(result.candidates.map(c => Object.freeze({
      repoId: c.repoId,
      fullName: c.fullName,
      url: c.url,
      license: c.licenseSpdx,
      stars: c.stars,
      pushedAt: c.pushedAt,
      decision: c.gate.decision,
      reasons: c.gate.reasons,
    }))),
    rejected: Object.freeze((result.rejected ?? []).map(r => Object.freeze({
      repoId: r.repoId, fullName: r.fullName, reasons: r.reasons,
    }))),
  });
}

export async function appendReceiptV1(filePath, receipt) {
  const line = `${JSON.stringify(receipt)}\n`;
  if (/(sk-[A-Za-z0-9_-]{10,}|bearer\s+\S+|ghp_[A-Za-z0-9]{10,})/iu.test(line)) {
    throw new Error('DISCOVERY_RECEIPT_SECRET_REJECTED');
  }
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const handle = await open(filePath, 'a', 0o600);
  try { await handle.write(line); } finally { await handle.close(); }
  return { bytes: Buffer.byteLength(line) };
}

async function main() {
  const stateRoot = resolve(process.env.RESEARCH_STATE_ROOT
    ?? join(import.meta.dirname, '..', '.state', 'github-public-discovery'));
  const maxResults = Number(process.env.GITHUB_DISCOVERY_MAX_RESULTS ?? 12);
  const minStars = Number(process.env.GITHUB_DISCOVERY_MIN_STARS ?? 50);
  const topics = process.env.GITHUB_DISCOVERY_TOPICS_JSON
    ? JSON.parse(process.env.GITHUB_DISCOVERY_TOPICS_JSON)
    : DEFAULT_TOPICS;
  const token = process.env.GITHUB_TOKEN?.trim() || null;
  const nowMs = Date.now();
  let result;
  try {
    result = await discoverPublicRepositoriesV1({ topics, minStars, maxResults, nowMs, token });
  } catch (error) {
    const code = error instanceof Error ? error.message : 'GITHUB_DISCOVERY_FAILED';
    console.log(JSON.stringify({ ok: false, status: 'DISCOVERY_DEFERRED', code,
      tokenPresent: Boolean(token), retryHint: 'run again after the rate limit window resets' }));
    return 2;
  }
  const receipt = buildDiscoveryReceiptV1(result, { nowMs, topics });
  const file = join(stateRoot, 'receipts.jsonl');
  const written = await appendReceiptV1(file, receipt);
  console.log(JSON.stringify({
    ok: true,
    status: 'DISCOVERY_COMPLETE',
    tokenPresent: Boolean(token),
    queryCount: receipt.queryCount,
    seenCount: receipt.seenCount,
    acceptedCount: receipt.acceptedCount,
    byDecision: receipt.byDecision,
    byLicense: receipt.byLicense,
    receiptPath: file,
    receiptBytes: written.bytes,
    top: receipt.candidates.slice(0, 5).map(c => `${c.fullName} (${c.license}, ${c.decision})`),
  }, null, 2));
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then(code => process.exit(code)).catch(error => {
    console.error(JSON.stringify({ ok: false, status: 'DISCOVERY_FAILED', code: error.message }));
    process.exit(1);
  });
}

export async function readLatestReceiptV1(filePath) {
  const text = await readFile(filePath, 'utf8');
  const lines = text.trim().split('\n').filter(Boolean);
  return lines.length ? JSON.parse(lines[lines.length - 1]) : null;
}
