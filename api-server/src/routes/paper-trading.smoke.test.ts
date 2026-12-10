// @ts-nocheck
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import express from 'express';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AuthenticatedRequest } from '../middleware/auth';
import { createPaperTradingRouter } from './paper-trading';
import { createPaperTradingState } from '../services/paper-trading-engine.service';
import { manualCanonicalFixture } from '../services/manual-paper-canonical-contract.fixture';
import { manualPaperEvidenceSha256 } from '../services/manual-paper-canonical-contract.service';
import {
  PAPER_STATE_RUNTIME_BINDING_VERSION,
  publishAuthenticatedPaperTradingState,
} from '../services/paper-trading-state-publisher.service';
import { createImmutablePaperTradingStateSnapshot, validateImmutablePaperTradingStateSnapshot } from '../services/paper-trading-state-snapshot.service';

const NOW = new Date('2026-08-02T02:30:00.000Z');
const DEPLOY_SHA = '0123456789abcdef0123456789abcdef01234567';
const PAPER_RUNTIME_SHA = '89abcdef0123456789abcdef0123456789abcdef';
const PUBLISHER_ACCOUNT_ID = 'paper-publisher-account-fixture';
const PUBLISHER_ACCOUNT_ID_SHA256 = createHash('sha256').update(PUBLISHER_ACCOUNT_ID).digest('hex');

async function startServer(dependencies: Parameters<typeof createPaperTradingRouter>[0] = {}) {
  const app = express();
  app.use(express.json({ limit: '256kb' }));
  app.use((request, _response, next) => {
    (request as AuthenticatedRequest).member = { id: PUBLISHER_ACCOUNT_ID } as AuthenticatedRequest['member'];
    next();
  });
  app.use('/api', createPaperTradingRouter(dependencies));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const address = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function safeJson(response: Response) {
  const text = await response.text();
  assert.match(response.headers.get('content-type') ?? '', /application\/json/i);
  assert.doesNotMatch(text, /(?:stack|api[_-]?key|secret|authorization|bearer|crypto-auto|place-order)/i);
  return JSON.parse(text);
}

const action = {
  type: 'mark_price',
  eventId: 'smoke-mark',
  symbol: 'BTCUSDT',
  price: 101,
  at: NOW.toISOString(),
};

test('actual evaluate route rejects client receipt/canonical claims when server owner source is absent', async () => {
  const state = createPaperTradingState(10_000, NOW);
  const f = await manualCanonicalFixture(state);
  const { server, baseUrl } = await startServer();
  try {
    const response = await fetch(`${baseUrl}/api/paper-trading/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state, now: f.now.toISOString(), canonicalEvidence: f.evidence,
        action: { type: 'place_order', eventId: 'client-claim', request: { canonicalIdentity: f.canonicalIdentity } } }) });
    const body = await safeJson(response);
    assert.equal(response.status, 400);
    assert.equal(body.code, 'SERVER_OWNED_CANONICAL_PAPER_EVIDENCE_REQUIRED');
    assert.equal(body.orderSubmitted, false);
    assert.equal(body.exchangeRequestSent, false);
  } finally { await new Promise<void>(resolve => server.close(resolve)); }
});

test('actual authenticated route passes owner-resolved evidence to manual action/order/position and settlement journal', async () => {
  // Real existing writer/reader, isolated local file; fixture is not issuer proof.
  const root = await mkdtemp(join(tmpdir(), 'paper-canonical-settlement-roundtrip-'));
  const snapshotPath = join(root, 'paper-state.json');
  // APP_ENV=test 가 없으면 퍼블리셔가 운영 바인딩(/opt/stock-app-data/paper-forward-v1)을 자동 발견해
  // 계정이 어긋난다(운영 파일 의존 금지). 테스트는 자기 임시 경로만 본다.
  const env = Object.freeze({ APP_ENV: 'test', PAPER_FORWARD_PAPER_STATE_SNAPSHOT_PATH: snapshotPath,
    PAPER_FORWARD_PAPER_STATE_PUBLISHER_ACCOUNT_ID_SHA256: PUBLISHER_ACCOUNT_ID_SHA256 });
  const state = createPaperTradingState(10_000, NOW);
  const f = await manualCanonicalFixture(state);
  let reads = 0;
  let ownerState = state;
  let ownerNow = f.now;
  const { server, baseUrl } = await startServer({
    canonicalClock: () => ownerNow,
    async canonicalEvidenceSource(input) {
      reads += 1;
      assert.equal(input.authenticatedAccountId, PUBLISHER_ACCOUNT_ID);
      assert.equal(input.nowMs, ownerNow.getTime());
      assert.equal(input.candidateId, f.canonicalIdentity.candidateId);
      return { ...(input.action.type === 'close_position' ? f.exitEvidence : f.evidence), authenticatedAccountId: input.authenticatedAccountId,
        paperStateSha256: manualPaperEvidenceSha256(ownerState) };
    },
    publishState: input => publishAuthenticatedPaperTradingState({ ...input, sourceSha: DEPLOY_SHA }, { env }),
  });
  const evaluate = async (currentState, currentAction, now) => {
    const response = await fetch(`${baseUrl}/api/paper-trading/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: currentState, action: currentAction, now: NOW.toISOString() }) });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.result.orderSubmitted, false);
    assert.equal(body.result.exchangeRequestSent, false);
    return body.result;
  };
  try {
    const opened = await evaluate(state, { type: 'place_order', eventId: 'route-canonical-entry',
      request: { symbol: f.canonicalIdentity.symbol, side: 'long', leverage: f.canonicalIdentity.leverage,
        stopLossPrice: f.evidence.candidate.signal.learningSnapshot.stopLoss, orderType: 'market', canonicalIdentity: f.canonicalIdentity },
      market: { warnings: [] }, contractRules: { warnings: [] }, riskInput: {} }, f.now);
    assert.deepEqual(opened.position.canonicalPaper.identity, f.canonicalIdentity);
    ownerState = opened.state;
    ownerNow = f.exitNow;
    const settled = await evaluate(opened.state, { type: 'close_position', eventId: 'route-canonical-exit',
      positionId: opened.position.id, market: { symbol: f.canonicalIdentity.symbol, status: 'live',
        bidPrice: 105, updatedAt: f.exitNow.toISOString(), warnings: [] } }, f.exitNow);
    const journal = settled.state.journal[0];
    assert.deepEqual(journal.canonicalPaper.identity, f.canonicalIdentity);
    assert.deepEqual(journal.canonicalPaper.validationReceipt.receipt, f.evidence.validationReceipt);
    assert.equal(journal.netPnl, journal.canonicalPaper.settlement.netPnl);
    assert.equal(journal.canonicalPaper.fullCost.fullCostReady, true);
    assert.equal(journal.canonicalPaper.naturalSampleCredit, 0);
    assert.equal(reads, 2);
    // Load the existing ESM reader as ESM: the API test runner bundles tests
    // as CJS, while the runtime package legitimately uses import.meta.url.
    const readerModuleUrl = pathToFileURL(resolve(process.cwd(), 'market-prediction-lab/src/authoritative-paper-runtime-package-v1.js')).href;
    const { createLosslessPaperStateSnapshotFileOwner } = await import(readerModuleUrl);
    const reader = createLosslessPaperStateSnapshotFileOwner({ snapshotPath,
      expectedPublisherAccountIdSha256: PUBLISHER_ACCOUNT_ID_SHA256,
      runtimePackage: { createImmutablePaperTradingStateSnapshot, validateImmutablePaperTradingStateSnapshot },
      now: () => ownerNow.getTime() });
    const readback = await reader.paperStateForCard();
    for (const record of [readback.positions[0], readback.fills.at(-1), readback.journal[0]]) {
      assert.deepEqual(record.canonicalPaper.settlement, journal.canonicalPaper.settlement);
      assert.deepEqual(record.canonicalPaper.identity, f.canonicalIdentity);
      assert.deepEqual(record.canonicalPaper.fullCost, journal.canonicalPaper.fullCost);
    }
    assert.equal(readback.journal[0].netPnl, journal.netPnl);
    assert.match(readback.journal[0].canonicalPaper.settlement.settlementId, /^[0-9a-f]{64}$/);
    assert.equal(reader.executionAuthority, 'NONE');
    assert.equal(reader.privateApiAllowed, false);
    assert.equal(reader.liveTrading, false);
  } finally {
    await new Promise<void>(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test('paper evaluate returns simulation-only safety contract', async () => {
  const { server, baseUrl } = await startServer();
  try {
    const response = await fetch(`${baseUrl}/api/paper-trading/evaluate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: createPaperTradingState(10_000, NOW), action, now: NOW.toISOString() }),
    });
    assert.equal(response.status, 200);
    const body = await safeJson(response);
    assert.equal(body.ok, true);
    assert.equal(body.mode, 'paper-only');
    assert.equal(body.orderSubmitted, false);
    assert.equal(body.exchangeRequestSent, false);
    assert.equal(body.result.mode, 'paper-only');
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

test('paper evaluate rejects malformed body with safe 400', async () => {
  const { server, baseUrl } = await startServer();
  try {
    const response = await fetch(`${baseUrl}/api/paper-trading/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(response.status, 400);
    const body = await safeJson(response);
    assert.equal(body.code, 'INVALID_PAPER_REQUEST');
    assert.equal(body.exchangeRequestSent, false);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

test('paper evaluate rejects invalid timestamp', async () => {
  const { server, baseUrl } = await startServer();
  try {
    const response = await fetch(`${baseUrl}/api/paper-trading/evaluate`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: createPaperTradingState(10_000, NOW), action, now: 'not-a-date' }),
    });
    assert.equal(response.status, 400);
    assert.equal((await safeJson(response)).code, 'INVALID_TIMESTAMP');
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

test('paper evaluate rejects oversized request before execution', async () => {
  let called = false;
  const { server, baseUrl } = await startServer({ evaluate: () => { called = true; throw new Error('unexpected'); } });
  try {
    const response = await fetch(`${baseUrl}/api/paper-trading/evaluate`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: createPaperTradingState(10_000, NOW), action, padding: 'x'.repeat(140_000) }),
    });
    assert.equal(response.status, 413);
    assert.equal((await safeJson(response)).code, 'REQUEST_TOO_LARGE');
    assert.equal(called, false);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

test('paper evaluate generalizes unexpected errors', async () => {
  const { server, baseUrl } = await startServer({ evaluate: () => { throw new Error('secret stack database detail'); } });
  try {
    const response = await fetch(`${baseUrl}/api/paper-trading/evaluate`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: createPaperTradingState(10_000, NOW), action }),
    });
    assert.equal(response.status, 500);
    const body = await safeJson(response);
    assert.equal(body.code, 'PAPER_TRADING_EVALUATION_FAILED');
    assert.doesNotMatch(body.message, /secret|database|stack/i);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

test('authenticated exact-account publisher writes canonical snapshot-v2 atomically', async () => {
  const root = await mkdtemp(join(tmpdir(), 'paper-state-transport-v2-'));
  const snapshotPath = join(root, 'canonical-paper-state.json');
  const env = Object.freeze({
    APP_ENV: 'test',
    PAPER_FORWARD_PAPER_STATE_SNAPSHOT_PATH: snapshotPath,
    PAPER_FORWARD_PAPER_STATE_PUBLISHER_ACCOUNT_ID_SHA256: PUBLISHER_ACCOUNT_ID_SHA256,
    PAPER_FORWARD_PAPER_STATE_MAXIMUM_AGE_MS: '3900000',
  });
  const { server, baseUrl } = await startServer({
    publishState: (input) => publishAuthenticatedPaperTradingState(
      { ...input, sourceSha: DEPLOY_SHA },
      { env },
    ),
  });
  try {
    const response = await fetch(`${baseUrl}/api/paper-trading/evaluate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: createPaperTradingState(10_000, NOW), action, now: NOW.toISOString() }),
    });
    assert.equal(response.status, 200);
    const body = await safeJson(response);
    assert.equal(body.paperStateTransport.status, 'PUBLISHED');
    assert.equal(body.paperStateTransport.invoked, true);
    assert.equal(body.paperStateTransport.callbackEligible, true);
    assert.equal(body.paperStateTransport.publisherAccountBound, true);
    assert.equal(body.paperStateTransport.unknownIsZero, false);

    const persisted = validateImmutablePaperTradingStateSnapshot(
      JSON.parse(await readFile(snapshotPath, 'utf8')),
      NOW.getTime(),
    );
    assert.equal(persisted.schemaVersion, 'paper-trading-state-snapshot-v2');
    assert.equal(persisted.market, 'CRYPTO_FUTURES');
    assert.equal(persisted.currency, 'USDT');
    assert.equal(persisted.sourceSha, DEPLOY_SHA);
    assert.equal(persisted.accountId, body.result.state.account.id);
    assert.match(persisted.publisherAccountIdSha256, /^[0-9a-f]{64}$/u);
    assert.deepEqual(persisted.provenance, [
      'authenticated-member-session',
      'paper-trading-engine-result',
      'lossless-atomic-shared-path',
    ]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('protected runtime binding publishes target Paper SHA without mutating application deploy identity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'paper-runtime-binding-v1-'));
  const bindingPath = join(root, 'publisher-binding.json');
  const snapshotPath = join(root, 'publisher', 'paper-state-v2.json');
  await writeFile(bindingPath, `${JSON.stringify({
    schemaVersion: PAPER_STATE_RUNTIME_BINDING_VERSION,
    paperRuntimeSourceSha: PAPER_RUNTIME_SHA,
    snapshotPath,
    publisherAccountIdSha256: PUBLISHER_ACCOUNT_ID_SHA256,
    immutable: true,
    executionAuthority: 'NONE',
    privateApiAllowed: false,
    liveTrading: false,
    financialMutationAllowed: false,
  }, null, 2)}\n`, { mode: 0o600 });

  const { server, baseUrl } = await startServer({
    publishState: (input) => publishAuthenticatedPaperTradingState(
      { ...input, sourceSha: DEPLOY_SHA },
      {
        env: Object.freeze({
          PAPER_FORWARD_STATE_ROOT: root,
          PAPER_FORWARD_PAPER_STATE_MAXIMUM_AGE_MS: '3900000',
        }),
      },
    ),
  });
  try {
    const response = await fetch(`${baseUrl}/api/paper-trading/evaluate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: createPaperTradingState(10_000, NOW), action, now: NOW.toISOString() }),
    });
    assert.equal(response.status, 200);
    const body = await safeJson(response);
    assert.equal(body.paperStateTransport.status, 'PUBLISHED');
    const persisted = validateImmutablePaperTradingStateSnapshot(
      JSON.parse(await readFile(snapshotPath, 'utf8')),
      NOW.getTime(),
    );
    assert.equal(persisted.sourceSha, PAPER_RUNTIME_SHA);
    assert.notEqual(persisted.sourceSha, DEPLOY_SHA);
    assert.equal(persisted.publisherAccountIdSha256, PUBLISHER_ACCOUNT_ID_SHA256);
    assert.deepEqual(persisted.provenance, [
      'authenticated-member-session',
      'paper-trading-engine-result',
      'lossless-atomic-shared-path',
      'paper-runtime-source-binding',
    ]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('invalid protected runtime binding never falls back to legacy publisher configuration', async () => {
  const root = await mkdtemp(join(tmpdir(), 'paper-runtime-binding-invalid-'));
  const bindingPath = join(root, 'publisher-binding.json');
  const legacySnapshotPath = join(root, 'legacy-paper-state.json');
  await writeFile(bindingPath, `${JSON.stringify({
    schemaVersion: 'wrong-runtime-binding',
    paperRuntimeSourceSha: PAPER_RUNTIME_SHA,
    snapshotPath: join(root, 'publisher', 'paper-state-v2.json'),
    publisherAccountIdSha256: PUBLISHER_ACCOUNT_ID_SHA256,
    immutable: true,
    executionAuthority: 'NONE',
    privateApiAllowed: false,
    liveTrading: false,
    financialMutationAllowed: false,
  })}\n`, { mode: 0o600 });

  const result = await publishAuthenticatedPaperTradingState({
    state: createPaperTradingState(10_000, NOW),
    authenticatedPublisherAccountId: PUBLISHER_ACCOUNT_ID,
    sourceSha: DEPLOY_SHA,
    observedAtMs: NOW.getTime(),
  }, {
    env: Object.freeze({
      PAPER_FORWARD_STATE_ROOT: root,
      PAPER_FORWARD_PAPER_STATE_SNAPSHOT_PATH: legacySnapshotPath,
      PAPER_FORWARD_PAPER_STATE_PUBLISHER_ACCOUNT_ID_SHA256: PUBLISHER_ACCOUNT_ID_SHA256,
      PAPER_FORWARD_PAPER_STATE_MAXIMUM_AGE_MS: '3900000',
    }),
  });

  assert.equal(result.status, 'BLOCKED_DATA');
  assert.equal(result.reason, 'PAPER_STATE_RUNTIME_BINDING_INVALID');
  await assert.rejects(readFile(legacySnapshotPath, 'utf8'), /ENOENT/u);
  await rm(root, { recursive: true, force: true });
});

test('publisher account mismatch stays BLOCKED_DATA and writes no snapshot', async () => {
  const root = await mkdtemp(join(tmpdir(), 'paper-state-account-binding-'));
  const snapshotPath = join(root, 'canonical-paper-state.json');
  const { server, baseUrl } = await startServer({
    publishState: (input) => publishAuthenticatedPaperTradingState(
      { ...input, sourceSha: DEPLOY_SHA },
      {
        env: Object.freeze({
          PAPER_FORWARD_PAPER_STATE_SNAPSHOT_PATH: snapshotPath,
          PAPER_FORWARD_PAPER_STATE_PUBLISHER_ACCOUNT_ID_SHA256: createHash('sha256')
            .update('different-account')
            .digest('hex'),
        }),
      },
    ),
  });
  try {
    const response = await fetch(`${baseUrl}/api/paper-trading/evaluate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: createPaperTradingState(10_000, NOW), action, now: NOW.toISOString() }),
    });
    const body = await safeJson(response);
    assert.equal(response.status, 200);
    assert.equal(body.paperStateTransport.status, 'BLOCKED_DATA');
    assert.equal(body.paperStateTransport.reason, 'PAPER_STATE_PUBLISHER_ACCOUNT_MISMATCH');
    assert.equal(body.paperStateTransport.invoked, false);
    await assert.rejects(readFile(snapshotPath, 'utf8'), /ENOENT/u);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('paper evaluate never performs an outbound exchange request', async () => {
  const nativeFetch = globalThis.fetch;
  let outboundCalls = 0;
  const { server, baseUrl } = await startServer();
  try {
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input);
      if (!url.startsWith(baseUrl)) {
        outboundCalls += 1;
        throw new Error('outbound request blocked');
      }
      return nativeFetch(input, init);
    }) as typeof fetch;
    const response = await globalThis.fetch(`${baseUrl}/api/paper-trading/evaluate`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: createPaperTradingState(10_000, NOW), action }),
    });
    assert.equal(response.status, 200);
    assert.equal(outboundCalls, 0);
  } finally {
    globalThis.fetch = nativeFetch;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});


test('accepted Backtest reference is server-bound and injected into canonical Paper execution', async () => {
  const state = createPaperTradingState(10_000, NOW);
  const candidate = Object.freeze({
    schemaVersion: 'backtest-paper-reference-v1',
    source: 'backtest-result',
    status: 'REFERENCE_ONLY',
    candidateId: `paper-candidate-v1:${'1'.repeat(64)}`,
    strategyId: 'BACKTEST_ENGINE:breakout',
    parameterHash: '2'.repeat(64),
    market: 'CRYPTO_FUTURES',
    symbol: 'BTCUSDT',
    timeframe: '15m',
    side: 'LONG',
    leverage: 2,
    riskPolicyRef: `backtest-risk-v1:${'3'.repeat(64)}`,
    costPolicyRef: `backtest-cost-v1:${'4'.repeat(64)}`,
    exitPolicyRef: `backtest-exit-v1:${'5'.repeat(64)}`,
    blockers: ['NATURAL_PAPER_EVIDENCE_NOT_PROVEN'],
    executionAuthority: 'NONE',
    evidenceCredit: 0,
    orderSubmitted: false,
    privateTradingApiAllowed: false,
  });
  const strategyIdentityInput = Object.freeze({
    strategyId: candidate.strategyId,
    strategyFamily: 'BACKTEST_ENGINE',
    strategyVersion: 'phase5-backtest-v1',
    market: candidate.market,
    direction: candidate.side,
    timeframe: candidate.timeframe,
    parameterHash: candidate.parameterHash,
    researchCodeSha: DEPLOY_SHA,
    formulaIdentity: { strategy: 'breakout', parameters: { lookback: 20 } },
    datasetId: 'backtest-candles:test-fixture',
    datasetDigest: '6'.repeat(64),
    datasetStart: '2026-01-01T00:00:00.000Z',
    datasetEnd: '2026-01-02T00:00:00.000Z',
    costPolicyVersion: candidate.costPolicyRef,
    riskPolicyVersion: candidate.riskPolicyRef,
    evidenceSchemaVersion: candidate.schemaVersion,
  });
  let sourceReads = 0;
  let ownerReads = 0;
  let injected = null;
  const { server, baseUrl } = await startServer({
    researchCodeSha: () => DEPLOY_SHA,
    sourceRegistry: {
      resolveBacktest(accountId, value, currentSha) {
        sourceReads += 1;
        assert.equal(accountId, PUBLISHER_ACCOUNT_ID);
        assert.equal(currentSha, DEPLOY_SHA);
        assert.equal(value.mode, 'approval');
        assert.equal(value.accountMode, 'paper');
        assert.equal(value.adapter, 'paper');
        assert.equal(value.backtestRunId, '11111111-1111-1111-1111-111111111111');
        assert.deepEqual(value.backtestCandidate, candidate);
        return { sourceSha: DEPLOY_SHA, handoff: candidate, strategyIdentityInput };
      },
    },
    async canonicalEvidenceSource(input) {
      ownerReads += 1;
      assert.equal(input.candidateId, candidate.candidateId);
      return { authenticatedAccountId: input.authenticatedAccountId };
    },
    evaluate(currentState, currentAction) {
      assert.equal(currentAction.type, 'place_order');
      injected = currentAction.request.backtestCandidate;
      assert.deepEqual(injected, {
        candidateId: candidate.candidateId,
        strategyId: candidate.strategyId,
        parameterHash: candidate.parameterHash,
        market: candidate.market,
        symbol: candidate.symbol,
        timeframe: candidate.timeframe,
        side: candidate.side,
        leverage: candidate.leverage,
        riskPolicyRef: candidate.riskPolicyRef,
        costPolicyRef: candidate.costPolicyRef,
        exitPolicyRef: candidate.exitPolicyRef,
      });
      return {
        ok: true,
        mode: 'paper-only',
        orderSubmitted: false,
        exchangeRequestSent: false,
        state: currentState,
        order: { backtestCandidate: injected },
        position: { backtestCandidate: injected },
        fills: [],
        warnings: [],
        duplicateEvent: false,
      };
    },
  });
  try {
    const response = await fetch(`${baseUrl}/api/paper-trading/evaluate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'approval',
        accountMode: 'paper',
        adapter: 'paper',
        backtestRunId: '11111111-1111-1111-1111-111111111111',
        backtestCandidate: candidate,
        state,
        now: NOW.toISOString(),
        action: {
          type: 'place_order',
          eventId: 'backtest-canonical-entry',
          request: { symbol: 'BTCUSDT', side: 'long', leverage: 2, stopLossPrice: 95, orderType: 'market' },
          market: { warnings: [] },
          contractRules: { warnings: [] },
          riskInput: {},
        },
      }),
    });
    const body = await safeJson(response);
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(sourceReads, 1);
    assert.equal(ownerReads, 1);
    assert.deepEqual(body.result.position.backtestCandidate, injected);
    assert.equal(body.orderSubmitted, false);
    assert.equal(body.exchangeRequestSent, false);

    const forged = await fetch(`${baseUrl}/api/paper-trading/evaluate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        state,
        action: {
          type: 'place_order',
          eventId: 'forged-backtest-lineage',
          request: {
            symbol: 'BTCUSDT', side: 'long', leverage: 2, stopLossPrice: 95, orderType: 'market',
            backtestCandidate: injected,
          },
          market: { warnings: [] },
          contractRules: { warnings: [] },
          riskInput: {},
        },
      }),
    });
    const forgedBody = await safeJson(forged);
    assert.equal(forged.status, 400);
    assert.equal(forgedBody.code, 'CLIENT_BACKTEST_PAPER_AUTHORITY_FORBIDDEN');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
