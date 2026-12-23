#!/usr/bin/env node
// v4 자연표본 시간 코호트 빌더 (오프라인, 네트워크 없음)
// 1) 전방 자연샘플 데이터셋에서 배치별 수집 영수증 생성
// 2) 고정 달력 슬롯 기준 TRAIN/VALIDATION/OOS 분할 인덱스 생성
// 3) OOS 결과 아티팩트 생성(사후 공개 drift, 1000ms 지평)
// 4) 유동성 잔여 영향 보정 아티팩트 생성 (OOS는 검증에만 사용)
// 5) 부분체결 보정 아티팩트 생성 (전 표본 공개 호가잔량 내 완전체결 = 측정 0)
// 산출물은 --state-root 내부에만 원자적으로 기록한다.

import { mkdir, open, readFile, rename, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { canonicalJson, sha256 } from '../src/public-forward-liquidity-calibration.mjs';
import {
  NATURAL_V4_CONTRACT,
  buildNaturalV4IngestReceipts,
  validateNaturalV4IngestReceipt,
  buildNaturalV4SplitIndex,
  validateNaturalV4SplitIndex,
  produceNaturalV4HeldOutOosArtifact,
  buildNaturalV4LiquidityCalibrationArtifact,
  buildNaturalV4PartialFillCalibrationArtifact,
  validateNaturalV4CalibrationArtifact,
  verifyNaturalV4Contract,
} from '../src/public-forward-liquidity-natural-cohort-v4.mjs';

const HELP = `Usage:
  node market-intelligence-sidecar/scripts/run-public-forward-liquidity-natural-cohort-v4.mjs \\
    --state-root <research-state-root-abs> \\
    --dataset <forward-natural-sample-dataset-json-abs> \\
    --producer-sha <exact-40-character-git-sha> \\
    [--now-ms <epoch-ms>]

오프라인 전용. 네트워크/실주문/개인 API 없음. executionAuthority=NONE.`;

function parse(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (key === '--help' || key === '-h') return { help: true };
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`ARGUMENT_VALUE_MISSING:${key}`);
    index += 1;
    if (key === '--state-root') args.stateRoot = value;
    else if (key === '--dataset') args.dataset = value;
    else if (key === '--producer-sha') args.producerSha = value;
    else if (key === '--now-ms') args.nowMs = Number(value);
    else throw new Error(`ARGUMENT_UNKNOWN:${key}`);
  }
  for (const key of ['stateRoot', 'dataset', 'producerSha']) {
    if (!args[key]) throw new Error(`ARGUMENT_REQUIRED:${key}`);
  }
  if (!isAbsolute(args.stateRoot) || !isAbsolute(args.dataset)) {
    throw new Error('ABSOLUTE_PATHS_REQUIRED');
  }
  if (!/^[a-f0-9]{40}$/u.test(args.producerSha)) throw new Error('PRODUCER_SHA_INVALID');
  return args;
}

function inside(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel.replaceAll(sep, '/') : null;
}

async function writeJson(path, value) {
  const tmp = `${path}.tmp-${process.pid}`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await rename(tmp, path);
}

async function writeNewJson(path, value) {
  const handle = await open(path, 'wx', 0o600);
  try {
    await handle.writeFile(`${canonicalJson(value)}\n`, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function build(argv = process.argv.slice(2)) {
  const args = parse(argv);
  if (args.help) {
    process.stdout.write(`${HELP}\n`);
    return null;
  }
  const nowMs = Number.isFinite(args.nowMs) && args.nowMs > 0 ? args.nowMs : Date.now();
  const contract = NATURAL_V4_CONTRACT;
  const contractVerdict = verifyNaturalV4Contract();
  if (!contractVerdict.valid) {
    throw new Error(`NATURAL_V4_CONTRACT_INVALID:${contractVerdict.blockers.join(',')}`);
  }
  const datasetRelativePath = inside(args.stateRoot, args.dataset);
  if (!datasetRelativePath) throw new Error('DATASET_OUTSIDE_STATE_ROOT');
  const dataset = JSON.parse(await readFile(resolve(args.dataset), 'utf8'));
  if (dataset.sampleClass !== 'FORWARD_NATURAL_SAMPLE') {
    throw new Error('DATASET_NOT_FORWARD_NATURAL_SAMPLE');
  }
  if (dataset.collectorCodeSha !== contract.policyCore.sourceCollectorCodeSha) {
    throw new Error('DATASET_COLLECTOR_SHA_MISMATCH');
  }
  const outDir = join(
    args.stateRoot,
    'forward',
    'liquidity-calibration-v1',
    'natural-cohort-v4',
    dataset.collectorCodeSha,
  );
  await mkdir(join(outDir, 'receipts'), { recursive: true });
  const sourceIdentity = `natural-v4-source:${dataset.datasetDigest.slice(0, 16)}`;

  const receipts = buildNaturalV4IngestReceipts({
    dataset,
    datasetRelativePath,
    sourceIdentity,
    nowMs,
  });
  for (const receipt of receipts) {
    const verdict = validateNaturalV4IngestReceipt({ receipt, dataset });
    if (!verdict.valid) throw new Error(`RECEIPT_INVALID:${verdict.blockers.join(',')}`);
  }
  const receiptRelativePaths = [];
  for (let index = 0; index < receipts.length; index += 1) {
    const rel = relative(args.stateRoot, join(outDir, 'receipts', `${String(index).padStart(4, '0')}.json`))
      .replaceAll(sep, '/');
    receiptRelativePaths.push(rel);
    await writeJson(join(outDir, 'receipts', `${String(index).padStart(4, '0')}.json`), receipts[index]);
  }

  const splitIndex = buildNaturalV4SplitIndex({
    dataset,
    receipts,
    receiptRelativePaths,
    datasetRelativePath,
    sourceIdentity,
    producerCodeSha: args.producerSha,
  });
  const splitVerdict = validateNaturalV4SplitIndex(splitIndex);
  if (!splitVerdict.valid) {
    await writeJson(join(outDir, 'build-summary.json'), {
      status: 'BLOCKED_DATA',
      generatedAtMs: nowMs,
      blockers: splitVerdict.blockers,
      counts: splitIndex.counts,
    });
    process.stderr.write(`SPLIT_INDEX_INVALID:${splitVerdict.blockers.join(',')}\n`);
    process.exitCode = 2;
    return null;
  }

  const observationsById = new Map(
    dataset.observations.map((observation) => [observation.observationId, observation]),
  );
  const oosArtifact = produceNaturalV4HeldOutOosArtifact({
    splitIndex,
    observationsById,
    outcomeProducerCodeSha: args.producerSha,
    createdAtMs: nowMs,
  });
  if (oosArtifact.status !== 'PRESENT') {
    await writeJson(join(outDir, 'build-summary.json'), {
      status: 'BLOCKED_DATA',
      generatedAtMs: nowMs,
      blockers: oosArtifact.blockers,
      counts: splitIndex.counts,
      oos: {
        assignmentCount: oosArtifact.assignmentCount,
        settledOutcomeCount: oosArtifact.settledOutcomeCount,
        missingOutcomeCount: oosArtifact.missingOutcomeCount,
      },
    });
    process.stderr.write(`OOS_ARTIFACT_BLOCKED:${oosArtifact.blockers.join(',')}\n`);
    process.exitCode = 2;
    return null;
  }

  const calibration = buildNaturalV4LiquidityCalibrationArtifact({
    splitIndex,
    oosArtifact,
    dataset,
    calibrationArtifactProducerCodeSha: args.producerSha,
    producedAtMs: nowMs,
  });
  const calibrationVerdict = validateNaturalV4CalibrationArtifact({
    artifact: calibration.artifact,
    splitIndex,
  });
  if (!calibrationVerdict.valid) throw new Error(`CALIBRATION_INVALID:${calibrationVerdict.blockers.join(',')}`);

  const partialFillArtifact = buildNaturalV4PartialFillCalibrationArtifact({
    dataset,
    splitIndex,
    producerCodeSha: args.producerSha,
    calibrationCodeSha: args.producerSha,
    calibratedAtMs: nowMs,
  });

  await writeJson(join(outDir, 'split-index.json'), splitIndex);
  await writeJson(join(outDir, 'oos-outcome-artifact.json'), oosArtifact);
  await writeJson(join(outDir, 'calibration-artifact.json'), calibration.artifact);
  await writeJson(join(outDir, 'partial-fill-calibration-artifact.json'), partialFillArtifact);

  const sourceManifest = {
    schemaVersion: 'public-forward-liquidity-bound-source-manifest-v1',
    stateRoot: resolve(args.stateRoot),
    researchRepoRoot: '/root/seungjae20260713',
    sources: [{
      sourceIdentity,
      datasetPath: resolve(args.dataset),
      ingestReceiptPaths: receipts.map((_, index) => join(
        outDir,
        'receipts',
        `${String(index).padStart(4, '0')}.json`,
      )),
    }],
  };
  await writeJson(join(outDir, 'source-manifest.json'), sourceManifest);

  const summary = {
    schemaVersion: 'public-forward-liquidity-natural-cohort-v4-build-summary',
    status: 'READY',
    generatedAtMs: nowMs,
    contractVersion: contract.contractVersion,
    contractPolicyDigest: contract.policyDigest,
    cohortDigest: contract.cohortDigest,
    producerSha: args.producerSha,
    datasetDigest: dataset.datasetDigest,
    datasetRelativePath,
    counts: splitIndex.counts,
    effectiveIndependentN: splitIndex.effectiveIndependentN,
    duplicateObservationLineageN: splitIndex.duplicateObservationLineageN,
    splitIndexDigest: splitIndex.indexDigest,
    oos: {
      assignmentCount: oosArtifact.assignmentCount,
      settledOutcomeCount: oosArtifact.settledOutcomeCount,
      outcomeDigest: oosArtifact.outcomeDigest,
      validationDigest: oosArtifact.validationDigest,
    },
    calibration: {
      artifactDigest: calibration.artifact.artifactDigest,
      estimatedImpactBps: calibration.artifact.v4Training.fittedBps,
      oosMedianBps: calibration.artifact.v4Training.oosMedianBps,
      trainSampleN: calibration.artifact.trainObservationCount,
      validationSampleN: calibration.artifact.validationObservationCount,
      oosSampleN: calibration.artifact.oosObservationCount,
    },
    partialFill: {
      artifactDigest: partialFillArtifact.artifactDigest,
      sampleN: partialFillArtifact.sampleN,
      oosSampleN: partialFillArtifact.oosSampleN,
      estimatedPartialFillImpactBps: partialFillArtifact.estimatedPartialFillImpactBps,
    },
    outputs: {
      directory: outDir,
      splitIndexPath: join(outDir, 'split-index.json'),
      oosOutcomeArtifactPath: join(outDir, 'oos-outcome-artifact.json'),
      calibrationArtifactPath: join(outDir, 'calibration-artifact.json'),
      partialFillCalibrationArtifactPath: join(outDir, 'partial-fill-calibration-artifact.json'),
      sourceManifestPath: join(outDir, 'source-manifest.json'),
    },
    executionAuthority: 'NONE',
    privateApiUsed: false,
    liveTrading: false,
    realOrders: 0,
  };
  await writeJson(join(outDir, 'build-summary.json'), summary);
  process.stdout.write(`${canonicalJson(summary)}\n`);
  return summary;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  build().catch((error) => {
    process.stderr.write(`${String(error?.message ?? error)}\n`);
    process.exitCode = 1;
  });
}
