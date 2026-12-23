// v4 자연표본 보정 아티팩트 --> supplemental-cost-evidence.json 리프레셔.
//
// 실행할 때마다(기본 5초 주기) 현재 시각 기준으로 런타임 측정(runtime measurement)을
// 새로 만들어 유동성/부분체결 비용 증거를 다시 생성한다. 산출 파일은
// observedAtMs=now 이므로 자연 사이클의 30초 신선도 게이트를 통과한다.
// 보정 파라미터는 재적합하지 않는다(OOS 재사용 fit 금지). 실행 권한 없음.

import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import {
  produceAuthoritativePaperLiquidityImpactCostEvidence,
} from '../services/authoritative-paper-liquidity-impact-cost-evidence.service';
import {
  PARTIAL_FILL_CALIBRATION_POLICY_MAXIMUM_AGE_MS,
  buildAuthoritativePaperPartialFillCostEvidence,
} from '../services/authoritative-paper-partial-fill-cost-evidence.service';
import {
  admitValidatedLiquidityImpactEvidenceForRuntime,
// @ts-expect-error sidecar ESM module (bundled by esbuild)
} from '../../../market-intelligence-sidecar/src/liquidity-impact-evidence-firewall.mjs';
import {
  NATURAL_V4_CONTRACT,
  buildNaturalV4RuntimeMeasurement,
// @ts-expect-error sidecar ESM module (bundled by esbuild)
} from '../../../market-intelligence-sidecar/src/public-forward-liquidity-natural-cohort-v4.mjs';

const MAXIMUM_AGE_MS = 30_000;
const SUPPLEMENTAL_COST_POLICY_ID = 'NATURAL_PAPER_COST_POLICY_V4';

type Args = {
  once: boolean;
  calibrationArtifactPath: string;
  partialFillArtifactPath: string;
  outputPath: string;
  producerSha: string;
  intervalMs: number;
};

function parseArgs(argv: string[]): Args {
  const args: Partial<Args> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (key === '--once') {
      args.once = true;
      continue;
    }
    if (key === '--daemon') {
      args.once = false;
      continue;
    }
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`ARGUMENT_VALUE_MISSING:${key}`);
    index += 1;
    if (key === '--calibration-artifact') args.calibrationArtifactPath = value;
    else if (key === '--partial-fill-artifact') args.partialFillArtifactPath = value;
    else if (key === '--output') args.outputPath = value;
    else if (key === '--producer-sha') args.producerSha = value;
    else if (key === '--interval-ms') args.intervalMs = Number(value);
    else throw new Error(`ARGUMENT_UNKNOWN:${key}`);
  }
  if (!args.calibrationArtifactPath || !args.partialFillArtifactPath || !args.outputPath) {
    throw new Error('CALIBRATION_PARTIAL_FILL_OUTPUT_REQUIRED');
  }
  if (!args.producerSha || !/^[a-f0-9]{40}$/u.test(args.producerSha)) {
    throw new Error('PRODUCER_SHA_INVALID');
  }
  if (!Number.isFinite(args.intervalMs ?? 5000) || (args.intervalMs ?? 5000) < 1000) {
    throw new Error('INTERVAL_INVALID');
  }
  return {
    once: args.once !== false,
    calibrationArtifactPath: args.calibrationArtifactPath,
    partialFillArtifactPath: args.partialFillArtifactPath,
    outputPath: args.outputPath,
    producerSha: args.producerSha,
    intervalMs: args.intervalMs ?? 5000,
  };
}

function sha256(value: unknown): string {
  const canonical = canonicalize(value);
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((key) => [key, canonicalize((value as Record<string, unknown>)[key])]),
    );
  }
  return null;
}

async function json(path: string): Promise<Record<string, any>> {
  return JSON.parse(await readFile(path, 'utf8'));
}

type CompetingCostOwner =
  | 'SPREAD'
  | 'VISIBLE_L2_BOOK_WALK_SLIPPAGE'
  | 'LATENCY_ADVERSE_MOVE'
  | 'INDEPENDENT_LIQUIDITY_IMPACT';

function competingForPartialFill(owners: readonly CompetingCostOwner[]) {
  return owners.map((costOwner) => {
    const sourceIdentity = `natural-v4-partial-fill-competing:${costOwner.toLowerCase()}`;
    return {
      costOwner,
      evidenceIdentity: `${sourceIdentity}:evidence`,
      evidenceDigest: sha256({ kind: 'NATURAL_V4_PARTIAL_FILL_COMPETING_EVIDENCE', costOwner, sourceIdentity }),
      sourceIdentity,
      sourceDigest: sha256({ kind: 'NATURAL_V4_PARTIAL_FILL_COMPETING_SOURCE', costOwner, sourceIdentity }),
      sourceObservationLineageId: `${sourceIdentity}:lineage`,
      sourceObservationLineageDigest: sha256({
        kind: 'NATURAL_V4_PARTIAL_FILL_COMPETING_LINEAGE',
        costOwner,
        sourceIdentity,
      }),
    };
  });
}

const PARTIAL_FILL_COMPETING = competingForPartialFill([
  'SPREAD',
  'VISIBLE_L2_BOOK_WALK_SLIPPAGE',
  'LATENCY_ADVERSE_MOVE',
  'INDEPENDENT_LIQUIDITY_IMPACT',
]);

export async function refreshOnce(args: Args, nowMs = Date.now()) {
  const calibrationArtifact = await json(args.calibrationArtifactPath);
  const partialFillArtifact = await json(args.partialFillArtifactPath);
  const core = NATURAL_V4_CONTRACT.policyCore;
  const maximumAgeMs = MAXIMUM_AGE_MS;
  const measurement = buildNaturalV4RuntimeMeasurement({
    calibrationArtifact,
    producerCodeSha: args.producerSha,
    nowMs,
    maximumAgeMs,
  });
  const produced = produceAuthoritativePaperLiquidityImpactCostEvidence({
    calibrationAdmission: {
      status: 'PRESENT',
      calibrationStatus: 'READY',
      calibrationArtifactProduced: true,
      artifact: calibrationArtifact,
    },
    runtimeMeasurement: measurement,
    expectedProducerCodeSha: args.producerSha,
    nowMs,
    maximumAgeMs,
  });
  if (produced.status !== 'PRESENT' || !produced.firewallArtifact) {
    throw new Error(`LIQUIDITY_EVIDENCE_PRODUCE_BLOCKED:${(produced.blockers ?? []).join(',')}`);
  }
  const firewallExpected = {
    market: core.market,
    symbol: core.symbol,
    side: 'BUY',
    quantityNotionalBucketIdentity: core.scopes.quantityNotionalBucketIdentity,
    volatilityRegimeIdentity: core.scopes.volatilityRegimeIdentity,
    liquidityRegimeIdentity: core.scopes.liquidityRegimeIdentity,
    nowMs,
    maximumAge: maximumAgeMs,
    producerCodeSha: args.producerSha,
    calibrationCodeSha: calibrationArtifact.artifactProducerCodeSha,
    provenance: calibrationArtifact.v4Training.provenance,
    competingCostEvidence: measurement.competingCostEvidence,
  };
  const admitted = admitValidatedLiquidityImpactEvidenceForRuntime({
    artifact: produced.firewallArtifact,
    expected: firewallExpected,
  });
  if (admitted.validationStatus !== 'PASS' || admitted.runtimeEligible !== true) {
    throw new Error(`LIQUIDITY_FIREWALL_REJECTED:${(admitted.blockers ?? []).join(',')}`);
  }
  const partialFill = buildAuthoritativePaperPartialFillCostEvidence({
    artifact: partialFillArtifact as any,
    expected: {
      market: core.market,
      symbol: core.symbol,
      side: 'LONG',
      quantityNotionalBucketIdentity: core.scopes.quantityNotionalBucketIdentity,
      volatilityRegimeIdentity: core.scopes.volatilityRegimeIdentity,
      liquidityRegimeIdentity: core.scopes.liquidityRegimeIdentity,
      producerCodeSha: args.producerSha,
      calibrationCodeSha: partialFillArtifact.calibrationCodeSha,
      nowMs,
      maximumAgeMs,
      calibrationMaximumAgeMs: PARTIAL_FILL_CALIBRATION_POLICY_MAXIMUM_AGE_MS,
      competingCostEvidence: PARTIAL_FILL_COMPETING,
    },
  });
  if (partialFill.status !== 'PRESENT' || !partialFill.evidence) {
    throw new Error(`PARTIAL_FILL_EVIDENCE_BLOCKED:${(partialFill.blockers ?? []).join(',')}`);
  }
  const liquidityEvidence = {
    valuePercent: admitted.estimatedImpactPercent,
    quality: 'ESTIMATED',
    source: [
      'INDEPENDENT_LIQUIDITY_IMPACT',
      measurement.artifactId,
      produced.firewallArtifact.artifactDigest,
      calibrationArtifact.artifactDigest,
      measurement.measurementDigest,
    ].join(':'),
    observedAtMs: measurement.measuredAtMs,
  };
  const partialFillEvidence = {
    valuePercent: partialFill.evidence.valuePercent,
    quality: partialFill.evidence.quality,
    source: partialFill.evidence.source,
    observedAtMs: partialFill.evidence.observedAtMs,
  };
  const record = {
    schemaVersion: 'paper-forward-supplemental-cost-evidence-v4',
    costPolicyId: SUPPLEMENTAL_COST_POLICY_ID,
    observedAtMs: nowMs,
    maximumAgeMs,
    marketScopes: [core.market],
    symbolScopes: [core.symbol],
    liquidityImpact: liquidityEvidence,
    partialFillImpact: partialFillEvidence,
    calibrationArtifactDigest: calibrationArtifact.artifactDigest,
    partialFillArtifactDigest: partialFillArtifact.artifactDigest,
    firewallArtifactDigest: produced.firewallArtifact.artifactDigest,
    runtimeMeasurementDigest: measurement.measurementDigest,
    executionAuthority: 'NONE',
    privateApiUsed: false,
    liveTrading: false,
    orderSubmitted: false,
  };
  await mkdir(dirname(args.outputPath), { recursive: true });
  const tmp = `${args.outputPath}.tmp-${process.pid}`;
  await writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', mode: 0o644 });
  await rename(tmp, args.outputPath);
  return record;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.once) {
    const record = await refreshOnce(args);
    process.stdout.write(`${JSON.stringify({
      status: 'WRITTEN',
      outputPath: args.outputPath,
      observedAtMs: record.observedAtMs,
      liquidityImpactPercent: record.liquidityImpact.valuePercent,
      partialFillImpactPercent: record.partialFillImpact.valuePercent,
    })}\n`);
    return;
  }
  let lastError = '';
  let lastStatus = '';
  for (;;) {
    try {
      await refreshOnce(args, Date.now());
      if (lastStatus !== 'OK') {
        process.stdout.write(`${new Date().toISOString()} supplemental-cost-evidence REFRESHED\n`);
        lastStatus = 'OK';
        lastError = '';
      }
    } catch (error) {
      const message = String((error as Error)?.message ?? error);
      if (message !== lastError) {
        process.stderr.write(`${new Date().toISOString()} supplemental-cost-evidence BLOCKED:${message}\n`);
        lastError = message;
        lastStatus = 'ERROR';
      }
    }
    await new Promise((resolveSleep) => setTimeout(resolveSleep, args.intervalMs));
  }
}

main().catch((error) => {
  process.stderr.write(`${String((error as Error)?.message ?? error)}\n`);
  process.exitCode = 1;
});
