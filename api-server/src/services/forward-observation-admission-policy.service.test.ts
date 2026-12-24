import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  FORWARD_ADMISSION_POLICY_SCHEMA_VERSION,
  evaluateForwardAdmissionPolicy,
  grossReturnOf,
  admissionStatusForKey,
  resolveApprovedCostTable,
} from './forward-observation-admission-policy.service';
import type {
  ForwardObservationIdentity,
  ForwardRecommendationObservation,
} from './forward-recommendation-observer.service';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const T0 = Date.parse('2026-12-01T00:00:00.000Z');

function identity(overrides: Partial<ForwardObservationIdentity> = {}): ForwardObservationIdentity {
  return {
    strategyId: 'kr-stock-swing-v1',
    strategyVersion: 'signal-profile-v1',
    parameterHash: 'kr-swing-params-v1',
    researchCodeSha: SHA_A,
    market: 'KR_STOCK',
    symbol: '005930',
    timeframe: '60m',
    horizon: 4,
    direction: 'BUY',
    ...overrides,
  };
}

type ClassKey = 'tp' | 'sl' | 'expire';

function settled(input: {
  id: string;
  klass: ClassKey;
  identityOverrides?: Partial<ForwardObservationIdentity>;
  settledOffsetMs?: number;
}): ForwardRecommendationObservation {
  const idn = identity(input.identityOverrides);
  const long = idn.direction === 'BUY' || idn.direction === 'LONG';
  const entryPrice = 100;
  const target1 = long ? 102 : 98;
  const stopLoss = long ? 99 : 101;
  const outcome = input.klass === 'tp'
    ? { target1Hit: true, stopLossHit: false, outcome: 'WIN', returnPercent: 2 }
    : input.klass === 'sl'
      ? { target1Hit: false, stopLossHit: true, outcome: 'LOSS', returnPercent: -1 }
      : { target1Hit: false, stopLossHit: false, outcome: 'EXPIRED', returnPercent: 0.5 };
  const at = new Date(T0 + (input.settledOffsetMs ?? 0)).toISOString();
  return {
    schemaVersion: 'forward-recommendation-observation-v2',
    observationId: input.id,
    source: 'LIVE_RECOMMENDATION',
    status: 'SETTLED',
    identity: idn,
    signalGrade: 'B',
    strongSignalEligible: false,
    expiresAt: at,
    dataTimestamp: at,
    dataMaxAgeMs: 60_000,
    publicDataOnly: true,
    snapshot: {
      signalId: input.id,
      timestamp: at,
      market: idn.market,
      symbol: idn.symbol,
      direction: idn.direction,
      entryPrice,
      referencePrice: entryPrice,
      stopLoss,
      target1,
      target2: null,
      timeframes: [idn.timeframe],
      strategyProfileVersion: idn.strategyVersion,
    },
    outcome,
    settledAt: at,
    executionAuthority: 'NONE',
    simulatedOnly: true,
    financialMutationAllowed: false,
    liveOrderAllowed: false,
    privateTradingApiAllowed: false,
    orderSubmitted: false,
    exchangeRequestSent: false,
    profitabilityClaimAllowed: false,
  } as unknown as ForwardRecommendationObservation;
}

async function approvedLabRoot(roundTripBps: number | null): Promise<{ labRoot: string; cleanup: () => Promise<void> }> {
  const labRoot = await mkdtemp(path.join(tmpdir(), 'admission-cost-'));
  const dir = path.join(labRoot, 'docs', 'research-loop');
  await mkdir(dir, { recursive: true });
  const tableText = JSON.stringify({
    schemaVersion: 1,
    intent: 'OBSERVATION ONLY. test table',
    markets: roundTripBps == null ? {} : { 'kr-stock-1h': { roundTripBps } },
  }, null, 2);
  await writeFile(path.join(dir, 'costs.json'), tableText, 'utf8');
  const sha = createHash('sha256').update(tableText, 'utf8').digest('hex');
  await writeFile(
    path.join(dir, 'cost-table-approvals.jsonl'),
    `${JSON.stringify({ approvedAt: '2026-12-01T00:00:00.000Z', approvedBy: 'test', sha256: sha, tablePath: 'docs/research-loop/costs.json' })}\n`,
    'utf8',
  );
  return { labRoot, cleanup: () => rm(labRoot, { recursive: true, force: true }) };
}

test('approved cost table sha256 is required before any net return is computed', async () => {
  const { labRoot, cleanup } = await approvedLabRoot(33);
  try {
    const costModel = resolveApprovedCostTable(labRoot);
    assert.equal(costModel.tableApproved, true);
    assert.equal(costModel.costBpsFor({ market: 'KR_STOCK', timeframe: '60m' }), 33);
    assert.equal(costModel.costBpsFor({ market: 'US_STOCK', timeframe: '60m' }), null);

    // 승인 로그가 없는 labRoot: 순수익을 계산하지 않고 OBSERVE_ONLY 로 남는다.
    const unapprovedRoot = await mkdtemp(path.join(tmpdir(), 'admission-cost-unapproved-'));
    try {
      await mkdir(path.join(unapprovedRoot, 'docs', 'research-loop'), { recursive: true });
      await writeFile(path.join(unapprovedRoot, 'docs', 'research-loop', 'costs.json'), JSON.stringify({
        schemaVersion: 1,
        intent: 'OBSERVATION ONLY',
        markets: { 'kr-stock-1h': { roundTripBps: 33 } },
      }), 'utf8');
      const unapproved = resolveApprovedCostTable(unapprovedRoot);
      assert.equal(unapproved.tableApproved, false);
      assert.equal(unapproved.costBpsFor({ market: 'KR_STOCK', timeframe: '60m' }), null);
      const artifact = evaluateForwardAdmissionPolicy({
        observations: Array.from({ length: 30 }, (_, index) => settled({ id: `obs-${index}`, klass: 'tp', settledOffsetMs: index * 60_000 })),
        asOf: new Date(T0 + 40 * 60_000).toISOString(),
        costModel: unapproved,
      });
      assert.equal(artifact.entries.length, 1);
      assert.equal(artifact.entries[0]!.status, 'OBSERVE_ONLY');
      assert.ok(artifact.entries[0]!.reasons.includes('APPROVED_COST_TABLE_UNAVAILABLE'));
      assert.equal(artifact.entries[0]!.expectedNetReturn, null);
    } finally {
      await rm(unapprovedRoot, { recursive: true, force: true });
    }
  } finally {
    await cleanup();
  }
});

test('pooled strategy-parameter identity promotes only after 30 settled after-cost positive samples with positive recent window', async () => {
  const { labRoot, cleanup } = await approvedLabRoot(33);
  try {
    const costModel = resolveApprovedCostTable(labRoot);
    // 종목과 배포 SHA 는 달라도 전략 파라미터가 같으면 한 표본 풀로 묶인다.
    const observations = Array.from({ length: 30 }, (_, index) => settled({
      id: `tp-${index}`,
      klass: 'tp',
      identityOverrides: {
        symbol: index % 2 === 0 ? '005930' : '000660',
        researchCodeSha: index % 3 === 0 ? SHA_B : SHA_A,
      },
      settledOffsetMs: index * 60_000,
    }));
    const artifact = evaluateForwardAdmissionPolicy({
      observations,
      asOf: new Date(T0 + 40 * 60_000).toISOString(),
      costModel,
    });
    assert.equal(artifact.schemaVersion, FORWARD_ADMISSION_POLICY_SCHEMA_VERSION);
    assert.equal(artifact.entries.length, 1);
    const entry = artifact.entries[0]!;
    assert.equal(entry.sampleSize, 30);
    assert.equal(entry.status, 'PROMOTED');
    assert.equal(entry.costBps, 33);
    assert.equal(entry.costSource, 'APPROVED_COST_TABLE');
    assert.ok(entry.expectedNetReturn! > 0.016 && entry.expectedNetReturn! < 0.017);
    assert.equal(admissionStatusForKey(artifact, identity({ symbol: 'other' })), 'PROMOTED');
    assert.equal(admissionStatusForKey(artifact, identity({ market: 'US_STOCK' })), 'NO_POLICY');
  } finally {
    await cleanup();
  }
});

test('recent window turning negative after costs demotes a previously positive pool', async () => {
  const { labRoot, cleanup } = await approvedLabRoot(33);
  try {
    const costModel = resolveApprovedCostTable(labRoot);
    const observations = [
      ...Array.from({ length: 20 }, (_, index) => settled({ id: `tp-${index}`, klass: 'tp', settledOffsetMs: index * 60_000 })),
      ...Array.from({ length: 10 }, (_, index) => settled({ id: `sl-${index}`, klass: 'sl', settledOffsetMs: (20 + index) * 60_000 })),
    ];
    const artifact = evaluateForwardAdmissionPolicy({
      observations,
      asOf: new Date(T0 + 40 * 60_000).toISOString(),
      costModel,
    });
    const entry = artifact.entries[0]!;
    assert.ok(entry.expectedNetReturn! > 0);
    assert.ok(entry.recentNetReturn! < 0);
    assert.equal(entry.status, 'DEMOTED');
    assert.ok(entry.reasons.includes('RECENT_NET_RETURN_NOT_POSITIVE'));
  } finally {
    await cleanup();
  }
});

test('insufficient sample stays INSUFFICIENT_SAMPLE and overall negative net stays OBSERVE_ONLY', async () => {
  const { labRoot, cleanup } = await approvedLabRoot(33);
  try {
    const costModel = resolveApprovedCostTable(labRoot);
    const short = evaluateForwardAdmissionPolicy({
      observations: Array.from({ length: 29 }, (_, index) => settled({ id: `obs-${index}`, klass: 'tp', settledOffsetMs: index * 60_000 })),
      asOf: new Date(T0 + 40 * 60_000).toISOString(),
      costModel,
    });
    assert.equal(short.entries[0]!.status, 'INSUFFICIENT_SAMPLE');
    assert.ok(short.entries[0]!.reasons.includes('MINIMUM_SAMPLE_SIZE_NOT_REACHED'));

    const negative = evaluateForwardAdmissionPolicy({
      observations: [
        ...Array.from({ length: 10 }, (_, index) => settled({ id: `tp-${index}`, klass: 'tp', settledOffsetMs: index * 60_000 })),
        ...Array.from({ length: 20 }, (_, index) => settled({ id: `sl-${index}`, klass: 'sl', settledOffsetMs: (10 + index) * 60_000 })),
      ],
      asOf: new Date(T0 + 40 * 60_000).toISOString(),
      costModel,
    });
    const entry = negative.entries[0]!;
    assert.ok(entry.expectedNetReturn! < 0);
    assert.equal(entry.status, 'OBSERVE_ONLY');
    assert.ok(entry.reasons.includes('NET_EXPECTED_RETURN_NOT_POSITIVE'));
  } finally {
    await cleanup();
  }
});

test('short direction sign is respected when computing returns', () => {
  const shortTp = settled({ id: 'short-tp', klass: 'tp', identityOverrides: { direction: 'SHORT' } });
  assert.ok(Math.abs(grossReturnOf(shortTp)! - 0.02) < 1e-9);
  const shortSl = settled({ id: 'short-sl', klass: 'sl', identityOverrides: { direction: 'SHORT' } });
  assert.ok(Math.abs(grossReturnOf(shortSl)! - -0.01) < 1e-9);
  const expired = settled({ id: 'expire', klass: 'expire' });
  assert.ok(Math.abs(grossReturnOf(expired)! - 0.005) < 1e-9);
});
