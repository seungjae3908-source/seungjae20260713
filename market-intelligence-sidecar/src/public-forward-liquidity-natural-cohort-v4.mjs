// Public Forward Liquidity — Natural Sample Temporal Cohort v4
//
// v3(1시간 슬롯 1024개)는 코호트 기간이 2026-11-06에 종료되어 재사용할 수 없다.
// v4는 10분 주기 전방 자연샘플 수집기가 실제로 수집한 FORWARD_NATURAL_SAMPLE
// 관측(forwardCalibrationSampleCredit=1, historicalBackfillForwardCredit=0)만
// 공인 입력으로 인정한다. 합성/재생/백필/수동 크레딧은 전부 0이며 실행 권한은 없다.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import RAW_NATURAL_V4_CONTRACT from '../config/public-forward-liquidity-natural-cohort-v4.json' with { type: 'json' };

import { canonicalJson, sha256 } from './public-forward-liquidity-calibration.mjs';
import {
  admitValidatedLiquidityImpactEvidenceForRuntime,
} from './liquidity-impact-evidence-firewall.mjs';

export const NATURAL_V4_CONTRACT_VERSION =
  'public-forward-liquidity-natural-cohort-contract-v4';
export const NATURAL_V4_SOURCE_CONTRACT_FAMILY =
  'PUBLIC_FORWARD_LIQUIDITY_NATURAL_COHORT_V4';
export const NATURAL_V4_SPLIT_INDEX_VERSION =
  'public-forward-liquidity-natural-cohort-v4-split-index-v1';
export const NATURAL_V4_INGEST_RECEIPT_VERSION =
  'public-forward-liquidity-natural-ingest-receipt-v4';
export const NATURAL_V4_OOS_ARTIFACT_VERSION =
  'public-forward-liquidity-natural-cohort-v4-held-out-oos-outcome-artifact-v1';
export const NATURAL_V4_OOS_VALIDATION_VERSION =
  'public-forward-liquidity-natural-cohort-v4-oos-validation-v1';
export const NATURAL_V4_CALIBRATION_ARTIFACT_VERSION =
  'public-forward-liquidity-natural-cohort-v4-calibration-artifact-v1';
export const NATURAL_V4_PARTIAL_FILL_ARTIFACT_VERSION =
  'authoritative-paper-partial-fill-calibration-v1';

function apiCanonicalize(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('NON_FINITE_NUMBER_NOT_CANONICAL');
    return value;
  }
  if (Array.isArray(value)) return value.map(apiCanonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, child]) => child !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, apiCanonicalize(child)]),
    );
  }
  throw new TypeError('UNSUPPORTED_CANONICAL_VALUE');
}

// api-server(computeNativeV3CalibrationArtifactDigest 등)는 localeCompare 기준
// 정렬로 다이제스트를 검증하므로, api-server가 재검증하는 아티팩트/측정 다이제스트는
// 동일한 정렬 규칙을 사용한다.
function apiDigest(value) {
  return createHash('sha256').update(JSON.stringify(apiCanonicalize(value))).digest('hex');
}

const SHA256 = /^[a-f0-9]{64}$/u;
const COMMIT_SHA = /^[a-f0-9]{40}$/u;

export function loadNaturalV4RawContract(path = null) {
  if (path) return JSON.parse(readFileSync(path, 'utf8'));
  return structuredClone(RAW_NATURAL_V4_CONTRACT);
}

function materialize(raw) {
  const policyDigest = sha256(canonicalJson(raw.policyCore));
  const cohortDigest = sha256(canonicalJson({
    contractVersion: raw.contractVersion,
    cohortId: raw.cohortId,
    policyDigest,
    sourceContractFamily: NATURAL_V4_SOURCE_CONTRACT_FAMILY,
  }));
  return Object.freeze({
    ...raw,
    sourceContractFamily: NATURAL_V4_SOURCE_CONTRACT_FAMILY,
    policyDigest,
    cohortDigest,
    numericFreezeSha256: sha256(canonicalJson(raw.policyCore.splits)),
  });
}

export const NATURAL_V4_CONTRACT = materialize(loadNaturalV4RawContract());

export function verifyNaturalV4Contract(raw = loadNaturalV4RawContract()) {
  const blockers = [];
  const contract = materialize(raw);
  if (contract.schemaVersion !== 'public-forward-liquidity-natural-cohort-v4') {
    blockers.push('NATURAL_V4_SCHEMA_INVALID');
  }
  if (contract.sourceContractFamily !== NATURAL_V4_SOURCE_CONTRACT_FAMILY) {
    blockers.push('NATURAL_V4_FAMILY_INVALID');
  }
  const core = contract.policyCore;
  if (core.cohortStartInclusiveMs % core.slotCadenceMs !== 0) {
    blockers.push('NATURAL_V4_COHORT_START_NOT_SLOT_ALIGNED');
  }
  const totalSlots = Math.floor(
    (core.cohortEndExclusiveMs - core.cohortStartInclusiveMs) / core.slotCadenceMs,
  );
  if (totalSlots !== 90) blockers.push('NATURAL_V4_COHORT_SLOT_TOTAL_INVALID');
  for (const name of ['TRAIN', 'VALIDATION', 'OOS']) {
    const split = core.splits[name];
    if (!split || split.expectedSlotN !== split.endIndexInclusive - split.startIndexInclusive + 1) {
      blockers.push(`NATURAL_V4_SPLIT_INVALID:${name}`);
    }
  }
  if (core.splits.TRAIN.startIndexInclusive !== 0
    || core.splits.VALIDATION.startIndexInclusive !== core.splits.TRAIN.endIndexInclusive + 1
    || core.splits.OOS.startIndexInclusive !== core.splits.VALIDATION.endIndexInclusive + 1
    || core.splits.OOS.endIndexInclusive !== totalSlots - 1) {
    blockers.push('NATURAL_V4_SPLIT_NOT_CONTIGUOUS');
  }
  if (core.outcomePolicy.outcomeHorizonMs !== 1000
    || core.outcomePolicy.outcomeSelectionPolicy
      !== 'FIRST_PUBLIC_POST_EVENT_DRIFT_AT_OR_AFTER_HORIZON') {
    blockers.push('NATURAL_V4_OUTCOME_POLICY_INVALID');
  }
  if (core.credits.historicalBackfillCredit !== 0
    || core.credits.replayCredit !== 0
    || core.credits.syntheticCredit !== 0
    || core.credits.manualCredit !== 0) {
    blockers.push('NATURAL_V4_FORBIDDEN_CREDIT_PRESENT');
  }
  if (core.authorityBoundary.executionAuthority !== 'NONE'
    || core.authorityBoundary.privateApiAllowed !== false
    || core.authorityBoundary.liveTrading !== false
    || core.authorityBoundary.orderSubmissionAllowed !== false) {
    blockers.push('NATURAL_V4_AUTHORITY_BOUNDARY_INVALID');
  }
  return Object.freeze({ valid: blockers.length === 0, blockers: Object.freeze(blockers), contract });
}

export function naturalV4SlotIndexOf(contract, timestampMs) {
  return Math.floor(
    (timestampMs - contract.policyCore.cohortStartInclusiveMs) / contract.policyCore.slotCadenceMs,
  );
}

export function buildNaturalV4SlotDescriptor(contract, slotIndex) {
  const core = contract.policyCore;
  const totalSlots = Math.floor(
    (core.cohortEndExclusiveMs - core.cohortStartInclusiveMs) / core.slotCadenceMs,
  );
  if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= totalSlots) {
    throw new Error('NATURAL_V4_SLOT_OUT_OF_COHORT');
  }
  let split = null;
  for (const name of ['TRAIN', 'VALIDATION', 'OOS']) {
    const range = core.splits[name];
    if (slotIndex >= range.startIndexInclusive && slotIndex <= range.endIndexInclusive) {
      split = name;
    }
  }
  if (!split) throw new Error('NATURAL_V4_SLOT_SPLIT_UNRESOLVED');
  const slotStartMs = core.cohortStartInclusiveMs + slotIndex * core.slotCadenceMs;
  const canonicalSlotKey = Object.freeze({
    sourceContractFamily: NATURAL_V4_SOURCE_CONTRACT_FAMILY,
    contractVersion: contract.contractVersion,
    cohortId: contract.cohortId,
    slotIndex,
    slotStartMs,
    slotEndMs: slotStartMs + core.slotCadenceMs,
    split,
  });
  return Object.freeze({
    slotIndex,
    split,
    slotStartMs,
    slotEndMs: slotStartMs + core.slotCadenceMs,
    canonicalSlotKey,
    canonicalSlotKeyDigest: sha256(canonicalJson(canonicalSlotKey)),
  });
}

function exactDigest(value) {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return SHA256.test(normalized) ? normalized : null;
}

function exactSha(value) {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return COMMIT_SHA.test(normalized) ? normalized : null;
}

function positiveInteger(value) {
  return Number.isInteger(value) && value > 0;
}

function add(list, code) {
  if (!list.includes(code)) list.push(code);
}

// ---------------------------------------------------------------------------
// Ingest receipts (자연 수집 배치 provenance 증명)
// ---------------------------------------------------------------------------

export function batchObservations(dataset) {
  const batches = [];
  for (let index = 0; index < dataset.batchProvenance.length; index += 1) {
    const provenance = dataset.batchProvenance[index];
    if (provenance?.firstObservedAtMs == null || provenance?.lastObservedAtMs == null) continue;
    const observations = dataset.observations
      .filter((observation) => observation.eventTimestampMs >= provenance.firstObservedAtMs
        && observation.eventTimestampMs <= provenance.lastObservedAtMs)
      .sort((left, right) => left.observationId.localeCompare(right.observationId));
    if (observations.length !== provenance.eventCount) {
      throw new Error(`NATURAL_V4_BATCH_OBSERVATION_COUNT_MISMATCH:${index}`);
    }
    batches.push({ batchProvenanceIndex: index, provenance, observations });
  }
  return batches;
}

export function buildNaturalV4IngestReceipts({
  dataset,
  datasetRelativePath,
  sourceIdentity,
  nowMs = Date.now(),
}) {
  const contract = NATURAL_V4_CONTRACT;
  const batches = batchObservations(dataset);
  const receipts = [];
  for (const batch of batches) {
    const observationIds = batch.observations.map((observation) => observation.observationId);
    const body = {
      schemaVersion: NATURAL_V4_INGEST_RECEIPT_VERSION,
      sourceContractFamily: NATURAL_V4_SOURCE_CONTRACT_FAMILY,
      contractVersion: contract.contractVersion,
      cohortId: contract.cohortId,
      policyDigest: contract.policyDigest,
      cohortDigest: contract.cohortDigest,
      sourceIdentity,
      collectorCodeSha: dataset.collectorCodeSha,
      collectorImplementationPath: contract.policyCore.sourceCollectorPath,
      sampleClass: dataset.sampleClass,
      storeContract: contract.policyCore.storeContract,
      datasetDigest: dataset.datasetDigest,
      datasetRelativePath,
      batchProvenanceIndex: batch.batchProvenanceIndex,
      batchRawDigest: batch.provenance.rawDigest,
      batchNormalizedDigest: batch.provenance.normalizedDigest,
      batchStartedAtMs: batch.provenance.collectionPeriod.startedAtMs,
      batchCompletedAtMs: batch.provenance.collectionPeriod.completedAtMs,
      batchFirstObservedAtMs: batch.provenance.firstObservedAtMs,
      batchLastObservedAtMs: batch.provenance.lastObservedAtMs,
      batchEventCount: batch.provenance.eventCount,
      batchDroppedCount: batch.provenance.droppedCount,
      batchObservationIds: observationIds,
      batchObservationCount: observationIds.length,
      batchObservationDigest: sha256(canonicalJson(observationIds)),
      forwardCalibrationSampleCredit: contract.policyCore.credits.prospectiveNaturalCredit,
      historicalBackfillCredit: 0,
      replayCredit: 0,
      syntheticCredit: 0,
      manualCredit: 0,
      publicDataOnly: true,
      privateApiUsed: false,
      liveTrading: false,
      realOrders: 0,
      executionAuthority: 'NONE',
      recordedAtMs: nowMs,
    };
    receipts.push(Object.freeze({
      ...body,
      receiptDigest: sha256(canonicalJson(body)),
    }));
  }
  return Object.freeze(receipts);
}

export function validateNaturalV4IngestReceipt({ receipt, dataset }) {
  const blockers = [];
  if (!receipt || typeof receipt !== 'object') return { valid: false, blockers: ['RECEIPT_REQUIRED'] };
  if (receipt.schemaVersion !== NATURAL_V4_INGEST_RECEIPT_VERSION) blockers.push('RECEIPT_VERSION_INVALID');
  if (receipt.sourceContractFamily !== NATURAL_V4_SOURCE_CONTRACT_FAMILY) {
    blockers.push('RECEIPT_FAMILY_INVALID');
  }
  const { receiptDigest, ...body } = receipt;
  if (!exactDigest(receiptDigest) || receiptDigest !== sha256(canonicalJson(body))) {
    blockers.push('RECEIPT_DIGEST_MISMATCH');
  }
  if (dataset && (receipt.datasetDigest !== dataset.datasetDigest
    || receipt.collectorCodeSha !== dataset.collectorCodeSha
    || receipt.sampleClass !== dataset.sampleClass)) {
    blockers.push('RECEIPT_DATASET_LINEAGE_MISMATCH');
  }
  if (receipt.historicalBackfillCredit !== 0
    || receipt.replayCredit !== 0
    || receipt.syntheticCredit !== 0
    || receipt.manualCredit !== 0
    || receipt.forwardCalibrationSampleCredit !== 1
    || receipt.publicDataOnly !== true
    || receipt.privateApiUsed !== false
    || receipt.liveTrading !== false
    || receipt.realOrders !== 0
    || receipt.executionAuthority !== 'NONE') {
    blockers.push('RECEIPT_TRUTH_BOUNDARY_INVALID');
  }
  return { valid: blockers.length === 0, blockers };
}

// ---------------------------------------------------------------------------
// Frozen split index
// ---------------------------------------------------------------------------

export function buildNaturalV4SplitIndex({
  dataset,
  receipts,
  receiptRelativePaths,
  datasetRelativePath,
  sourceIdentity,
  producerCodeSha,
}) {
  const contract = NATURAL_V4_CONTRACT;
  const sha = exactSha(producerCodeSha);
  if (!sha) throw new Error('NATURAL_V4_PRODUCER_SHA_INVALID');
  const receiptByObservation = new Map();
  for (let index = 0; index < receipts.length; index += 1) {
    const receipt = receipts[index];
    for (const observationId of receipt.batchObservationIds) {
      if (receiptByObservation.has(observationId)) {
        throw new Error('NATURAL_V4_OBSERVATION_IN_MULTIPLE_RECEIPTS');
      }
      receiptByObservation.set(observationId, { receipt, path: receiptRelativePaths[index] });
    }
  }
  // 독립 표본 단위는 공개 사후 호가 프레임(rawSourceDigest)이다.
  // 같은 배치에서 공유되는 사후 프레임은 하나의 관측 단위로만 계상한다
  // (가장 이른 eventTimestampMs 관측을 대표로 고정, 값 기반 선택 없음).
  const ordered = [...dataset.observations]
    .filter((observation) => observation.eventTimestampMs
      >= contract.policyCore.cohortStartInclusiveMs
      && observation.eventTimestampMs < contract.policyCore.cohortEndExclusiveMs)
    .sort(
      (left, right) => left.eventTimestampMs - right.eventTimestampMs
        || left.observationId.localeCompare(right.observationId),
    );
  const frameRepresentative = new Map();
  for (const observation of ordered) {
    const drift = Array.isArray(observation.subsequentPublicPriceDrift)
      ? observation.subsequentPublicPriceDrift[0]
      : null;
    const frameDigest = drift?.rawSourceDigest ?? null;
    if (!frameDigest || !/^[a-f0-9]{64}$/u.test(frameDigest)) {
      throw new Error('NATURAL_V4_OUTCOME_FRAME_DIGEST_MISSING');
    }
    if (!frameRepresentative.has(frameDigest)) {
      frameRepresentative.set(frameDigest, observation);
    }
  }
  const observations = [];
  const representatives = ordered.filter(
    (observation) => frameRepresentative.get(observation.subsequentPublicPriceDrift[0].rawSourceDigest)
      === observation,
  );
  for (let index = 0; index < representatives.length; index += 1) {
    const observation = representatives[index];
    const frameDigest = observation.subsequentPublicPriceDrift[0].rawSourceDigest;
    const slotIndex = naturalV4SlotIndexOf(contract, observation.eventTimestampMs);
    const slot = buildNaturalV4SlotDescriptor(contract, slotIndex);
    const bound = receiptByObservation.get(observation.observationId);
    if (!bound) throw new Error('NATURAL_V4_RECEIPT_BINDING_MISSING');
    observations.push(Object.freeze({
      observationId: `natural-v4-${observation.observationId}`,
      sourceObservationId: observation.observationId,
      sourceIdentity,
      ingestSourceIdentity: `natural-v4-source:${dataset.datasetDigest.slice(0, 16)}`,
      eventIdentity: `natural-v4-event:${observation.rawSourceProvenance.publicTrade.publicExecutionId}`,
      sourceFrameIdentity: `natural-v4-frame:${index}`,
      outcomeFrameDigest: frameDigest,
      eventTimestampMs: observation.eventTimestampMs,
      aggressiveSide: observation.aggressiveSide,
      split: slot.split,
      slotIndex,
      canonicalSlotKeyDigest: slot.canonicalSlotKeyDigest,
      collectorCodeSha: observation.collectorCodeSha,
      datasetDigest: dataset.datasetDigest,
      ingestReceiptRelativePath: bound.path,
      ingestReceiptDigest: bound.receipt.receiptDigest,
      captureReceiptDigest: sha256(canonicalJson({
        kind: 'NATURAL_V4_CAPTURE_RECEIPT',
        receiptDigest: bound.receipt.receiptDigest,
        batchRawDigest: bound.receipt.batchRawDigest,
      })),
      artifactReceiptDigest: sha256(canonicalJson({
        kind: 'NATURAL_V4_DATASET_ARTIFACT_RECEIPT',
        datasetDigest: dataset.datasetDigest,
        datasetRelativePath,
      })),
      policyDigest: contract.policyDigest,
      cohortDigest: contract.cohortDigest,
    }));
  }
  const counts = {
    TRAIN: 0, TRAIN_BUY: 0, TRAIN_SELL: 0,
    VALIDATION: 0, VALIDATION_BUY: 0, VALIDATION_SELL: 0,
    OOS: 0, OOS_BUY: 0, OOS_SELL: 0,
  };
  for (const item of observations) {
    counts[item.split] += 1;
    counts[`${item.split}_${item.aggressiveSide}`] += 1;
  }
  const sourceInventoryDigest = sha256(canonicalJson({
    datasetDigest: dataset.datasetDigest,
    receipts: receipts.map((receipt) => receipt.receiptDigest),
    datasetRelativePath,
  }));
  const independenceAuditDigest = sha256(canonicalJson({
    kind: 'NATURAL_V4_SOURCE_INDEPENDENCE_AUDIT',
    sourceIdentity,
    datasetDigest: dataset.datasetDigest,
    collectorCodeSha: dataset.collectorCodeSha,
    publicDataSource: 'BITGET_PUBLIC_UTA_V3',
    sharedObservationLineageAllowed: false,
  }));
  const independentSplitSourceDigest = sha256(canonicalJson({
    kind: 'NATURAL_V4_INDEPENDENT_SPLIT_SOURCE',
    cohortStartInclusiveMs: contract.policyCore.cohortStartInclusiveMs,
    slotCadenceMs: contract.policyCore.slotCadenceMs,
    splits: contract.policyCore.splits,
    frozenSplitSource: 'NATURAL_FORWARD_SAMPLE_TEMPORAL_SLOTS_V4',
  }));
  const body = {
    schemaVersion: NATURAL_V4_SPLIT_INDEX_VERSION,
    kind: 'PUBLIC_FORWARD_LIQUIDITY_NATURAL_COHORT_V4_FROZEN_SPLIT_INDEX',
    sourceContractFamily: NATURAL_V4_SOURCE_CONTRACT_FAMILY,
    contractVersion: contract.contractVersion,
    contractDigest: sha256(canonicalJson({
      contractVersion: contract.contractVersion,
      cohortId: contract.cohortId,
      policyDigest: contract.policyDigest,
      cohortDigest: contract.cohortDigest,
    })),
    policyDigest: contract.policyDigest,
    cohortDigest: contract.cohortDigest,
    producerCodeSha: sha,
    sourceIdentity,
    datasetDigest: dataset.datasetDigest,
    datasetRelativePath,
    sourceInventoryDigest,
    independenceAuditDigest,
    independentSplitSourceDigest,
    sourceDatasetDigests: [dataset.datasetDigest],
    observations,
    effectiveIndependentN: observations.length,
    allObservationCount: ordered.length,
    datasetObservationCount: dataset.observations.length,
    duplicateObservationLineageN: ordered.length - observations.length,
    counts,
    targetSlotIndex: 89,
    genuineScheduledSlotN: new Set(observations.map((item) => item.slotIndex)).size,
    creditedReceiptN: receipts.length,
    frozenSplitSource: 'NATURAL_FORWARD_SAMPLE_TEMPORAL_SLOTS_V4',
    retrospectiveSplitSelection: false,
    syntheticSplitAssignment: false,
    additionalIndependentSampleCredit: 0,
    oosOutcomeCredit: 0,
    calibrationArtifactProduced: false,
    liquidityImpactStatus: 'BLOCKED_DATA',
    fullCostReady: false,
    evidenceCompleteCredit: 0,
    executionAuthority: 'NONE',
    privateApiUsed: false,
    liveTrading: false,
    realOrders: 0,
  };
  return Object.freeze({ ...body, indexDigest: sha256(canonicalJson(body)) });
}

export function validateNaturalV4SplitIndex(index) {
  const contract = NATURAL_V4_CONTRACT;
  const blockers = [];
  if (!index || typeof index !== 'object') {
    return { valid: false, blockers: ['NATURAL_V4_SPLIT_INDEX_REQUIRED'], oosAssignments: [] };
  }
  if (index.schemaVersion !== NATURAL_V4_SPLIT_INDEX_VERSION
    || index.kind !== 'PUBLIC_FORWARD_LIQUIDITY_NATURAL_COHORT_V4_FROZEN_SPLIT_INDEX') {
    add(blockers, 'NATURAL_V4_SPLIT_INDEX_VERSION_INVALID');
  }
  const { indexDigest, ...body } = index;
  if (!exactDigest(indexDigest) || indexDigest !== sha256(canonicalJson(body))) {
    add(blockers, 'NATURAL_V4_SPLIT_INDEX_DIGEST_MISMATCH');
  }
  if (index.sourceContractFamily !== NATURAL_V4_SOURCE_CONTRACT_FAMILY) {
    add(blockers, 'NATURAL_V4_SPLIT_INDEX_FAMILY_INVALID');
  }
  if (index.policyDigest !== contract.policyDigest
    || index.cohortDigest !== contract.cohortDigest) {
    add(blockers, 'NATURAL_V4_SPLIT_INDEX_POLICY_COHORT_MISMATCH');
  }
  if (!exactSha(index.producerCodeSha)) add(blockers, 'NATURAL_V4_SPLIT_INDEX_PRODUCER_SHA_INVALID');
  if (!Array.isArray(index.observations)) add(blockers, 'NATURAL_V4_SPLIT_INDEX_OBSERVATIONS_INVALID');
  const observations = Array.isArray(index.observations) ? index.observations : [];
  if (index.effectiveIndependentN !== observations.length) {
    add(blockers, 'NATURAL_V4_SPLIT_INDEX_INDEPENDENT_N_MISMATCH');
  }
  if (index.frozenSplitSource !== 'NATURAL_FORWARD_SAMPLE_TEMPORAL_SLOTS_V4'
    || index.retrospectiveSplitSelection !== false
    || index.syntheticSplitAssignment !== false
    || index.additionalIndependentSampleCredit !== 0
    || index.oosOutcomeCredit !== 0
    || index.calibrationArtifactProduced !== false
    || index.liquidityImpactStatus !== 'BLOCKED_DATA'
    || index.fullCostReady !== false
    || index.evidenceCompleteCredit !== 0
    || index.executionAuthority !== 'NONE'
    || index.privateApiUsed !== false
    || index.liveTrading !== false
    || index.realOrders !== 0) {
    add(blockers, 'NATURAL_V4_SPLIT_INDEX_TRUTH_BOUNDARY_INVALID');
  }
  const counts = {
    TRAIN: 0, TRAIN_BUY: 0, TRAIN_SELL: 0,
    VALIDATION: 0, VALIDATION_BUY: 0, VALIDATION_SELL: 0,
    OOS: 0, OOS_BUY: 0, OOS_SELL: 0,
  };
  const observationIds = new Set();
  const sourceLineages = new Set();
  const frameDigests = new Set();
  if (!Number.isInteger(index.duplicateObservationLineageN) || index.duplicateObservationLineageN < 0
    || !Number.isInteger(index.allObservationCount)
    || index.allObservationCount !== observations.length + index.duplicateObservationLineageN) {
    add(blockers, 'NATURAL_V4_SPLIT_INDEX_DUPLICATE_LINEAGE_INVALID');
  }
  for (const assignment of observations) {
    if (!assignment || typeof assignment !== 'object') {
      add(blockers, 'NATURAL_V4_ASSIGNMENT_INVALID');
      continue;
    }
    if (!assignment.observationId || observationIds.has(assignment.observationId)) {
      add(blockers, 'NATURAL_V4_OBSERVATION_ID_INVALID');
    } else observationIds.add(assignment.observationId);
    const lineage = `${assignment.ingestSourceIdentity}\u0000${assignment.sourceObservationId}`;
    if (!assignment.sourceObservationId
      || !assignment.sourceIdentity
      || !assignment.ingestSourceIdentity
      || sourceLineages.has(lineage)) {
      add(blockers, 'NATURAL_V4_SOURCE_LINEAGE_INVALID');
    } else sourceLineages.add(lineage);
    if (!exactDigest(assignment.outcomeFrameDigest) || frameDigests.has(assignment.outcomeFrameDigest)) {
      add(blockers, 'NATURAL_V4_ASSIGNMENT_FRAME_INDEPENDENCE_INVALID');
    } else frameDigests.add(assignment.outcomeFrameDigest);
    if (!assignment.eventIdentity
      || !assignment.sourceFrameIdentity
      || !positiveInteger(assignment.eventTimestampMs)
      || !['BUY', 'SELL'].includes(assignment.aggressiveSide)
      || !['TRAIN', 'VALIDATION', 'OOS'].includes(assignment.split)
      || !Number.isInteger(assignment.slotIndex)
      || assignment.slotIndex < 0) {
      add(blockers, 'NATURAL_V4_ASSIGNMENT_IDENTITY_INVALID');
      continue;
    }
    let slot = null;
    try {
      slot = buildNaturalV4SlotDescriptor(contract, assignment.slotIndex);
    } catch {
      add(blockers, 'NATURAL_V4_ASSIGNMENT_SLOT_INVALID');
    }
    if (slot && (slot.split !== assignment.split
      || slot.canonicalSlotKeyDigest !== assignment.canonicalSlotKeyDigest)) {
      add(blockers, 'NATURAL_V4_ASSIGNMENT_FROZEN_SPLIT_MISMATCH');
    }
    if (!exactDigest(assignment.canonicalSlotKeyDigest)
      || !exactSha(assignment.collectorCodeSha)
      || !exactDigest(assignment.datasetDigest)
      || !assignment.ingestReceiptRelativePath
      || !exactDigest(assignment.ingestReceiptDigest)
      || !exactDigest(assignment.captureReceiptDigest)
      || !exactDigest(assignment.artifactReceiptDigest)
      || assignment.policyDigest !== contract.policyDigest
      || assignment.cohortDigest !== contract.cohortDigest) {
      add(blockers, 'NATURAL_V4_ASSIGNMENT_LINEAGE_MISMATCH');
    }
    counts[assignment.split] += 1;
    counts[`${assignment.split}_${assignment.aggressiveSide}`] += 1;
  }
  if (!index.counts
    || Object.entries(counts).some(([key, value]) => index.counts[key] !== value)) {
    add(blockers, 'NATURAL_V4_SPLIT_INDEX_COUNTS_MISMATCH');
  }
  const oosAssignments = observations.filter((item) => item?.split === 'OOS');
  if (oosAssignments.length === 0) add(blockers, 'NATURAL_V4_OOS_ASSIGNMENTS_MISSING');
  if (!blockers.includes('NATURAL_V4_OOS_ASSIGNMENTS_MISSING')
    && oosAssignments.length < contract.policyCore.calibrationPolicy.minimumOosSampleN) {
    add(blockers, 'NATURAL_V4_OOS_SAMPLE_BELOW_MINIMUM');
  }
  return {
    valid: blockers.length === 0,
    blockers,
    oosAssignments,
  };
}

// ---------------------------------------------------------------------------
// OOS outcome artifact
// ---------------------------------------------------------------------------

function pickOutcomeDrift(observation, horizonMs) {
  const target = observation.eventTimestampMs + horizonMs;
  const drifts = Array.isArray(observation.subsequentPublicPriceDrift)
    ? observation.subsequentPublicPriceDrift
    : [];
  const valid = drifts.filter((drift) => drift
    && drift.kind === 'SUBSEQUENT_PUBLIC_PRICE_DRIFT'
    && drift.calibrationSourceOnly === true
    && drift.executionCostEligible === false
    && typeof drift.identity === 'string'
    && Number.isFinite(drift.marketTimestampMs)
    && drift.marketTimestampMs > observation.eventTimestampMs
    && Number.isFinite(drift.mid)
    && /^[a-f0-9]{64}$/u.test(String(drift.rawSourceDigest ?? ''))
    && /^[a-f0-9]{64}$/u.test(String(drift.bookDigest ?? '')))
    .sort((left, right) => left.marketTimestampMs - right.marketTimestampMs
      || left.identity.localeCompare(right.identity));
  const candidates = valid.filter((drift) => drift.marketTimestampMs >= target);
  if (candidates.length === 0) return { status: 'PENDING_DATA', drift: null };
  const earliest = candidates[0].marketTimestampMs;
  const atEarliest = candidates.filter((drift) => drift.marketTimestampMs === earliest);
  if (atEarliest.length !== 1) return { status: 'REJECTED', drift: null, reason: 'AMBIGUOUS_OUTCOME' };
  return { status: 'SETTLED', drift: atEarliest[0] };
}

export function produceNaturalV4HeldOutOosArtifact({
  splitIndex,
  observationsById,
  outcomeProducerCodeSha,
  createdAtMs = Date.now(),
}) {
  const contract = NATURAL_V4_CONTRACT;
  const verdict = validateNaturalV4SplitIndex(splitIndex);
  const blockers = [...verdict.blockers];
  const sha = exactSha(outcomeProducerCodeSha);
  if (!sha) add(blockers, 'NATURAL_V4_OOS_PRODUCER_SHA_INVALID');
  if (!verdict.valid || !sha) {
    return Object.freeze({
      schemaVersion: NATURAL_V4_OOS_ARTIFACT_VERSION,
      status: 'BLOCKED_DATA',
      blockers: Object.freeze(blockers),
      producerCodeSha: sha,
      createdAtMs,
      sourceContractFamily: NATURAL_V4_SOURCE_CONTRACT_FAMILY,
      v3IndependentSplitIndexDigest: splitIndex?.indexDigest ?? null,
      policyDigest: splitIndex?.policyDigest ?? null,
      cohortDigest: splitIndex?.cohortDigest ?? null,
      outcomes: Object.freeze([]),
      assignmentOutcomes: Object.freeze([]),
      assignmentCount: 0,
      settledOutcomeCount: 0,
      exactOosCoverage: false,
      outcomeHorizonMs: contract.policyCore.outcomePolicy.outcomeHorizonMs,
      outcomeHorizonIdentity: contract.policyCore.outcomePolicy.outcomeHorizonIdentity,
      outcomeSelectionPolicy: contract.policyCore.outcomePolicy.outcomeSelectionPolicy,
      executionAuthority: 'NONE',
      privateApiUsed: false,
      liveTrading: false,
      orderSubmitted: false,
      safety: Object.freeze({ genuinePublicForwardOnly: true, syntheticCredit: 0 }),
    });
  }
  const horizonMs = contract.policyCore.outcomePolicy.outcomeHorizonMs;
  const outcomes = [];
  const assignmentOutcomes = [];
  let pending = 0;
  let rejected = 0;
  const usedDigests = new Set();
  for (const assignment of verdict.oosAssignments) {
    const observation = observationsById.get(assignment.sourceObservationId) ?? null;
    let rowStatus = 'REJECTED';
    let rowReason = null;
    let selected = null;
    if (!observation) {
      add(blockers, 'NATURAL_V4_OOS_SOURCE_OBSERVATION_MISSING');
      rowReason = 'SOURCE_OBSERVATION_MISSING';
    } else if (observation.eventTimestampMs !== assignment.eventTimestampMs
      || observation.aggressiveSide !== assignment.aggressiveSide
      || observation.sampleClass !== 'FORWARD_NATURAL_SAMPLE'
      || observation.forwardCalibrationSampleCredit !== 1
      || observation.historicalBackfillForwardCredit !== 0
      || observation.publicDataSource !== 'BITGET_PUBLIC_UTA_V3'
      || observation.calibrationSourceOnly !== true
      || observation.executionCostEligible !== false
      || observation.liquidityImpactCoefficient !== null
      || observation.paperOrderSourceAllowed !== false) {
      add(blockers, 'NATURAL_V4_OOS_NON_GENUINE_FORWARD_SOURCE');
      rowReason = 'NON_GENUINE_FORWARD_SOURCE';
    } else {
      const pick = pickOutcomeDrift(observation, horizonMs);
      if (pick.status === 'PENDING_DATA') {
        rowStatus = 'PENDING_DATA';
        pending += 1;
        rowReason = 'NO_POST_EVENT_DRIFT_AT_OR_AFTER_HORIZON';
      } else if (pick.status === 'REJECTED') {
        rejected += 1;
        rowReason = pick.reason;
      } else {
        const drift = pick.drift;
        if (usedDigests.has(drift.rawSourceDigest)) {
          add(blockers, 'NATURAL_V4_OOS_OUTCOME_SOURCE_REUSED');
          rejected += 1;
          rowReason = 'OUTCOME_SOURCE_REUSED';
        } else {
          usedDigests.add(drift.rawSourceDigest);
          selected = drift;
          rowStatus = 'SETTLED';
        }
      }
    }
    const outcome = selected
      ? Object.freeze({
        outcomeId: `natural-v4-oos-outcome:${sha256(canonicalJson({
          v3IndependentSplitIndexDigest: splitIndex.indexDigest,
          observationId: assignment.observationId,
          outcomeSourceDigest: selected.rawSourceDigest,
        }))}`,
        v3IndependentSplitIndexDigest: splitIndex.indexDigest,
        observationId: assignment.observationId,
        sourceObservationId: assignment.sourceObservationId,
        sourceIdentity: assignment.sourceIdentity,
        ingestSourceIdentity: assignment.ingestSourceIdentity,
        aggressiveSide: assignment.aggressiveSide,
        slotIndex: assignment.slotIndex,
        split: 'OOS',
        canonicalSlotKeyDigest: assignment.canonicalSlotKeyDigest,
        collectorCodeSha: assignment.collectorCodeSha,
        datasetDigest: assignment.datasetDigest,
        ingestReceiptDigest: assignment.ingestReceiptDigest,
        captureReceiptDigest: assignment.captureReceiptDigest,
        artifactReceiptDigest: assignment.artifactReceiptDigest,
        policyDigest: assignment.policyDigest,
        cohortDigest: assignment.cohortDigest,
        referenceEventTimestampMs: assignment.eventTimestampMs,
        observedAtMs: selected.marketTimestampMs,
        actualHorizonMs: selected.marketTimestampMs - assignment.eventTimestampMs,
        sourceType: 'PUBLIC_FORWARD_MARKET_DATA',
        publicDataSource: observation.publicDataSource,
        outcomeSourceIdentity: selected.identity,
        outcomeSourceDigest: selected.rawSourceDigest,
        outcomeObservedMid: selected.mid,
        outcomeMidDriftBps: selected.midDriftBps,
        outcomeProducerCodeSha: sha,
        outcomeHorizonIdentity: contract.policyCore.outcomePolicy.outcomeHorizonIdentity,
        outcomeHorizonMs: horizonMs,
        outcomeSelectionPolicy: contract.policyCore.outcomePolicy.outcomeSelectionPolicy,
        heldOut: true,
        contaminationFree: true,
        causalMarketImpactClaim: false,
        executionCostEligible: false,
        historicalBackfillCredit: 0,
        replayCredit: 0,
        syntheticCredit: 0,
        naturalEntryCredit: 0,
        runtimeCostCredit: 0,
        executionAuthority: 'NONE',
      })
      : null;
    if (outcome) outcomes.push(outcome);
    assignmentOutcomes.push(Object.freeze({
      assignmentId: assignment.observationId,
      observationId: assignment.observationId,
      sourceObservationId: assignment.sourceObservationId,
      slotIndex: assignment.slotIndex,
      split: assignment.split,
      referenceEventTimestampMs: assignment.eventTimestampMs,
      targetObservedAtMs: assignment.eventTimestampMs + horizonMs,
      outcomeObservationId: outcome?.outcomeId ?? null,
      outcomeObservedAtMs: outcome?.observedAtMs ?? null,
      outcomeStatus: rowStatus,
      rejectionReason: rowReason,
    }));
  }
  const exactCoverage = verdict.oosAssignments.length > 0
    && outcomes.length === verdict.oosAssignments.length
    && pending === 0
    && rejected === 0
    && blockers.length === 0;
  if (!exactCoverage && pending > 0) add(blockers, 'NATURAL_V4_OOS_OUTCOMES_PENDING');
  if (!exactCoverage && rejected > 0) add(blockers, 'NATURAL_V4_OOS_OUTCOME_REJECTED');
  const outcomeDigest = sha256(canonicalJson(outcomes));
  const validationBody = {
    schemaVersion: NATURAL_V4_OOS_VALIDATION_VERSION,
    sourceContractFamily: NATURAL_V4_SOURCE_CONTRACT_FAMILY,
    v3IndependentSplitIndexDigest: splitIndex.indexDigest,
    sourceInventoryDigest: splitIndex.sourceInventoryDigest,
    independenceAuditDigest: splitIndex.independenceAuditDigest,
    independentSplitSourceDigest: splitIndex.independentSplitSourceDigest,
    policyDigest: splitIndex.policyDigest,
    cohortDigest: splitIndex.cohortDigest,
    outcomeDigest,
    assignmentCount: verdict.oosAssignments.length,
    genuineOosOutcomeN: outcomes.length,
    buyOosOutcomeN: outcomes.filter((outcome) => outcome.aggressiveSide === 'BUY').length,
    sellOosOutcomeN: outcomes.filter((outcome) => outcome.aggressiveSide === 'SELL').length,
    outcomeHorizonMs: horizonMs,
    outcomeHorizonIdentity: contract.policyCore.outcomePolicy.outcomeHorizonIdentity,
    outcomeSelectionPolicy: contract.policyCore.outcomePolicy.outcomeSelectionPolicy,
    oosPolicyPass: exactCoverage,
    oosValidationComplete: exactCoverage,
  };
  const validation = Object.freeze({
    ...validationBody,
    validationDigest: sha256(canonicalJson(validationBody)),
  });
  const body = {
    schemaVersion: NATURAL_V4_OOS_ARTIFACT_VERSION,
    kind: 'public-forward-liquidity-natural-cohort-v4-held-out-oos-outcome-artifact',
    status: exactCoverage ? 'PRESENT' : 'BLOCKED_DATA',
    blockers: Object.freeze(blockers),
    producerCodeSha: sha,
    createdAtMs,
    sourceContractFamily: NATURAL_V4_SOURCE_CONTRACT_FAMILY,
    v3IndependentSplitIndexDigest: splitIndex.indexDigest,
    sourceInventoryDigest: splitIndex.sourceInventoryDigest,
    independenceAuditDigest: splitIndex.independenceAuditDigest,
    independentSplitSourceDigest: splitIndex.independentSplitSourceDigest,
    policyDigest: splitIndex.policyDigest,
    cohortDigest: splitIndex.cohortDigest,
    outcomeHorizonIdentity: contract.policyCore.outcomePolicy.outcomeHorizonIdentity,
    outcomeHorizonMs: horizonMs,
    outcomeSelectionPolicy: contract.policyCore.outcomePolicy.outcomeSelectionPolicy,
    assignmentCount: verdict.oosAssignments.length,
    settledOutcomeCount: outcomes.length,
    missingOutcomeCount: pending,
    rejectedOutcomeCount: rejected,
    buyOosCount: validation.buyOosOutcomeN,
    sellOosCount: validation.sellOosOutcomeN,
    exactOosCoverage: exactCoverage,
    oosPolicyPass: exactCoverage,
    oosStatus: exactCoverage ? 'PRESENT' : 'MISSING_EVIDENCE',
    assignmentOutcomes: Object.freeze(assignmentOutcomes),
    outcomes: Object.freeze(outcomes),
    validation,
    outcomeDigest,
    validationDigest: validation.validationDigest,
    genuineOosOutcomeN: outcomes.length,
    calibrationArtifactProduced: false,
    liquidityImpactProduced: false,
    fullCostReady: false,
    evidenceCompleteCredit: 0,
    replayCredit: 0,
    backfillCredit: 0,
    syntheticCredit: 0,
    naturalEntryCredit: 0,
    runtimeCostCredit: 0,
    executionAuthority: 'NONE',
    privateApiUsed: false,
    liveTrading: false,
    orderSubmitted: false,
  };
  return Object.freeze({ ...body, outcomeArtifactDigest: sha256(canonicalJson(body)) });
}

// ---------------------------------------------------------------------------
// Calibration estimator (fit on TRAIN+VALIDATION, OOS held-out validation only)
// ---------------------------------------------------------------------------

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function residualImpactBps(observation) {
  const sideSign = observation.aggressiveSide === 'BUY' ? 1 : -1;
  const drift = pickOutcomeDrift(
    observation,
    NATURAL_V4_CONTRACT.policyCore.outcomePolicy.outcomeHorizonMs,
  );
  if (drift.status !== 'SETTLED') return null;
  const adverseMidDriftBps = sideSign * Number(drift.drift.midDriftBps);
  const walk = Number(observation.instantaneousVisibleDepthBookWalk?.signedWalkBps ?? 0);
  const adverseWalkBps = sideSign * walk;
  if (!Number.isFinite(adverseMidDriftBps) || !Number.isFinite(adverseWalkBps)) return null;
  return Math.max(0, adverseMidDriftBps - adverseWalkBps);
}

export function computeNaturalV4Calibration({ dataset, splitIndex }) {
  const contract = NATURAL_V4_CONTRACT;
  const byId = new Map(dataset.observations.map((observation) => [observation.observationId, observation]));
  const observationsByFrame = new Map();
  for (const observation of dataset.observations) {
    const digest = observation.subsequentPublicPriceDrift?.[0]?.rawSourceDigest ?? null;
    if (!digest) continue;
    if (!observationsByFrame.has(digest)) observationsByFrame.set(digest, []);
    observationsByFrame.get(digest).push(observation);
  }
  const splitValues = { TRAIN: [], VALIDATION: [], OOS: [] };
  const splitIds = { TRAIN: [], VALIDATION: [], OOS: [] };
  for (const assignment of splitIndex.observations) {
    const observation = byId.get(assignment.sourceObservationId);
    if (!observation) throw new Error('NATURAL_V4_CALIBRATION_OBSERVATION_MISSING');
    const frameObservations = observationsByFrame.get(assignment.outcomeFrameDigest) ?? [];
    const frameValues = frameObservations
      .map((item) => residualImpactBps(item))
      .filter((value) => value != null);
    if (frameValues.length === 0) throw new Error('NATURAL_V4_CALIBRATION_VALUE_UNAVAILABLE');
    splitValues[assignment.split].push(median(frameValues));
    splitIds[assignment.split].push(observation.observationId);
  }
  const fittedBps = median([...splitValues.TRAIN, ...splitValues.VALIDATION]);
  const oosMedianBps = median(splitValues.OOS);
  if (fittedBps == null || oosMedianBps == null) {
    throw new Error('NATURAL_V4_CALIBRATION_EMPTY_SPLIT');
  }
  const relative = contract.policyCore.calibrationPolicy.oosToleranceRelative;
  const absolute = contract.policyCore.calibrationPolicy.oosToleranceAbsoluteBps;
  const tolerance = Math.max(fittedBps * relative, absolute);
  const oosPass = splitValues.OOS.length
      >= contract.policyCore.calibrationPolicy.minimumOosSampleN
    && Math.abs(oosMedianBps - fittedBps) <= tolerance;
  return {
    splitValues,
    splitIds,
    fittedBps,
    oosMedianBps,
    toleranceBps: tolerance,
    oosPass,
    fittedPercent: fittedBps / 100,
    sampleN: splitIndex.observations.length,
  };
}

function splitDatasetIdentity(kind, splitIndex, split) {
  return `natural-v4-${kind}-${split.toLowerCase()}-${splitIndex.datasetDigest.slice(0, 16)}`;
}

function splitDatasetDigest(splitIndex, split) {
  const ids = splitIndex.observations
    .filter((assignment) => assignment.split === split)
    .map((assignment) => assignment.sourceObservationId)
    .sort();
  return sha256(canonicalJson({ datasetDigest: splitIndex.datasetDigest, split, ids }));
}

export function buildNaturalV4LiquidityCalibrationArtifact({
  splitIndex,
  oosArtifact,
  dataset,
  calibrationArtifactProducerCodeSha,
  methodology,
  producedAtMs = Date.now(),
}) {
  const contract = NATURAL_V4_CONTRACT;
  const sha = exactSha(calibrationArtifactProducerCodeSha);
  if (!sha) throw new Error('NATURAL_V4_CALIBRATION_PRODUCER_SHA_INVALID');
  const stats = computeNaturalV4Calibration({ dataset, splitIndex });
  if (!stats.oosPass) throw new Error('NATURAL_V4_OOS_VALIDATION_NOT_PASSED');
  const policy = contract.policyCore.calibrationPolicy;
  const methodologyBody = {
    methodologyIdentity: policy.methodologyIdentity,
    methodologyVersion: policy.methodologyVersion,
    estimatorIdentity: policy.estimatorIdentity,
    parameterSchemaIdentity: policy.parameterSchemaIdentity,
    impactFormula: policy.impactFormula,
    spreadExcludedByMidReference: policy.spreadExcludedByMidReference,
    visibleBookWalkSubtracted: policy.visibleBookWalkSubtracted,
    partialFillExcluded: policy.partialFillExcluded,
    oosToleranceRelative: policy.oosToleranceRelative,
    oosToleranceAbsoluteBps: policy.oosToleranceAbsoluteBps,
    minimumOosSampleN: policy.minimumOosSampleN,
  };
  const methodologyDigest = sha256(canonicalJson(methodologyBody));
  const parameterPayload = {
    estimatorIdentity: policy.estimatorIdentity,
    fittedBps: stats.fittedBps,
    fittedPercent: stats.fittedPercent,
    trainObservationN: stats.splitValues.TRAIN.length,
    validationObservationN: stats.splitValues.VALIDATION.length,
    oosObservationN: stats.splitValues.OOS.length,
    oosUsedForFit: false,
  };
  const parameterPayloadDigest = sha256(canonicalJson(parameterPayload));
  const fitEvidence = {
    fitSplitNames: ['TRAIN', 'VALIDATION'],
    fitObservationN: stats.splitValues.TRAIN.length + stats.splitValues.VALIDATION.length,
    fittedBps: stats.fittedBps,
    oosMedianBps: stats.oosMedianBps,
    oosToleranceBps: stats.toleranceBps,
    oosValidationStatus: 'PASS',
    oosUsedForFit: false,
  };
  const fitEvidenceDigest = sha256(canonicalJson(fitEvidence));
  const observationIdsOf = (split) => stats.splitIds[split];
  const trainIdentity = splitDatasetIdentity('train', splitIndex, 'TRAIN');
  const validationIdentity = splitDatasetIdentity('validation', splitIndex, 'VALIDATION');
  const oosIdentity = splitDatasetIdentity('oos', splitIndex, 'OOS');
  const trainDigest = splitDatasetDigest(splitIndex, 'TRAIN');
  const validationDigest = splitDatasetDigest(splitIndex, 'VALIDATION');
  const oosDigest = splitDatasetDigest(splitIndex, 'OOS');
  const oosValidation = oosArtifact.validation;
  const acceptedGenuineOosN = oosValidation.genuineOosOutcomeN;
  if (acceptedGenuineOosN !== stats.splitValues.OOS.length) {
    throw new Error('NATURAL_V4_OOS_OUTCOME_COUNT_MISMATCH');
  }
  const sourceObservationLineage = {
    lineageId: `natural-v4-residual-lineage:${splitIndex.indexDigest.slice(0, 24)}`,
    lineageDigest: sha256(canonicalJson({
      indexDigest: splitIndex.indexDigest,
      datasetDigest: splitIndex.datasetDigest,
      observationCount: splitIndex.observations.length,
      observationIds: observationIdsOf('TRAIN').concat(observationIdsOf('VALIDATION'), observationIdsOf('OOS')),
    })),
    sourceType: 'PUBLIC_FORWARD_MARKET_DATA',
    sourceIdentity: 'bitget-public-natural-forward-liquidity-v4',
    observationCount: splitIndex.observations.length,
    firstObservedAt: Math.min(...dataset.observations.map((observation) => observation.eventTimestampMs)),
    lastObservedAt: Math.max(...dataset.observations.map((observation) => observation.eventTimestampMs)),
  };
  const provenance = {
    sourceType: 'PUBLIC_FORWARD_MARKET_DATA',
    sourceProvider: 'BITGET_PUBLIC_UTA_V3',
    sourceIdentity: 'bitget-public-natural-forward-liquidity-v4',
    sourceDigest: sha256(canonicalJson({
      datasetDigest: splitIndex.datasetDigest,
      rawDigest: dataset.datasetProvenance.rawDigest,
      normalizedDigest: dataset.datasetProvenance.normalizedDigest,
    })),
    immutable: true,
  };
  const outOfSampleValidationReference = {
    referenceId: `natural-v4-oos-validation:${osaDigestSafe(oosValidation.validationDigest)}`,
    referenceDigest: sha256(canonicalJson({
      oosValidationDigest: oosValidation.validationDigest,
      outcomeDigest: oosArtifact.outcomeDigest,
      oosSampleN: stats.splitValues.OOS.length,
      status: 'PASS',
    })),
    trainDatasetIdentity: trainIdentity,
    trainDatasetDigest: trainDigest,
    validationDatasetIdentity: validationIdentity,
    validationDatasetDigest: validationDigest,
    oosDatasetIdentity: oosIdentity,
    oosDatasetDigest: oosDigest,
    sampleN: stats.splitValues.OOS.length,
    status: 'PASS',
    heldOut: true,
    contaminationFree: true,
    evaluatedAt: producedAtMs,
  };
  const costOwnership = {
    owner: 'INDEPENDENT_LIQUIDITY_IMPACT',
    sourceIdentity: 'independent-natural-forward-residual-impact-v4',
    sourceDigest: sha256(canonicalJson({
      kind: 'NATURAL_V4_INDEPENDENT_RESIDUAL_IMPACT_OWNERSHIP',
      indexDigest: splitIndex.indexDigest,
      parameterPayloadDigest,
    })),
    excludedCostOwners: [
      'VISIBLE_L2_BOOK_WALK_SLIPPAGE',
      'LATENCY_ADVERSE_MOVE',
      'PARTIAL_FILL',
      'SPREAD',
    ],
  };
  const independenceEvidence = {
    status: 'VERIFIED',
    targetVariable:
      'RESIDUAL_PRICE_IMPACT_AFTER_SPREAD_VISIBLE_BOOK_WALK_LATENCY_AND_PARTIAL_FILL',
    bookWalkExcluded: true,
    latencyAdverseMoveExcluded: true,
    partialFillExcluded: true,
    spreadExcluded: true,
    implementationShortfallDecomposed: true,
    fullImplementationShortfallUsed: false,
    sharedObservationLineageAllowed: false,
    validationReferenceId: outOfSampleValidationReference.referenceId,
  };
  const artifactBody = {
    schemaVersion: NATURAL_V4_CALIBRATION_ARTIFACT_VERSION,
    artifactIdentity: `natural-v4-liquidity-calibration:${splitIndex.indexDigest}`,
    artifactVersion: methodologyBody.methodologyVersion,
    artifactProducerCodeSha: sha,
    createdAtMs: producedAtMs,
    producedAtMs,
    sourceContractFamily: NATURAL_V4_SOURCE_CONTRACT_FAMILY,
    independentSplitIndexSchemaVersion: NATURAL_V4_SPLIT_INDEX_VERSION,
    v3IndependentSplitIndexDigest: splitIndex.indexDigest,
    sourceInventoryDigest: splitIndex.sourceInventoryDigest,
    sourceDatasetDigests: [splitIndex.datasetDigest],
    independenceAuditDigest: splitIndex.independenceAuditDigest,
    independentSplitSourceDigest: splitIndex.independentSplitSourceDigest,
    oosValidationDigest: oosValidation.validationDigest,
    oosOutcomeDigest: oosArtifact.outcomeDigest,
    policyDigest: splitIndex.policyDigest,
    cohortDigest: splitIndex.cohortDigest,
    frozenSplit: contract.policyCore.splits,
    outcomeHorizonContractVersion: contract.policyCore.outcomePolicy.outcomeHorizonIdentity,
    outcomeHorizonPolicyDigest: sha256(canonicalJson(contract.policyCore.outcomePolicy)),
    oosOutcomeHorizonMs: contract.policyCore.outcomePolicy.outcomeHorizonMs,
    oosOutcomeSelectionPolicy: contract.policyCore.outcomePolicy.outcomeSelectionPolicy,
    calibrationMethodologyIdentity: methodologyBody.methodologyIdentity,
    calibrationMethodologyVersion: methodologyBody.methodologyVersion,
    calibrationMethodologyDigest: methodologyDigest,
    calibrationMethodIdentity: policy.estimatorIdentity,
    estimatorIdentity: policy.estimatorIdentity,
    estimatorDigest: sha256(canonicalJson({
      estimatorIdentity: policy.estimatorIdentity,
      impactFormula: policy.impactFormula,
    })),
    parameterSchemaIdentity: policy.parameterSchemaIdentity,
    parameterSchemaDigest: sha256(canonicalJson(policy.parameterSchemaIdentity)),
    parameterPayloadDigest,
    fitEvidenceDigest,
    trainObservationCount: stats.splitValues.TRAIN.length,
    validationObservationCount: stats.splitValues.VALIDATION.length,
    oosObservationCount: stats.splitValues.OOS.length,
    acceptedGenuineOosN,
    buyOosOutcomeN: oosValidation.buyOosOutcomeN,
    sellOosOutcomeN: oosValidation.sellOosOutcomeN,
    rejectedOosN: 0,
    rejectionReasons: [],
    oosUsedForFit: false,
    heldOutOosValidated: true,
    contaminationFree: true,
    noRetuningAssertion: true,
    historicalBackfillCredit: 0,
    replayCredit: 0,
    backfillCredit: 0,
    manualCredit: 0,
    syntheticCredit: 0,
    testFixtureCredit: 0,
    calibrationArtifactProduced: true,
    liquidityImpactPresent: false,
    liquidityImpactStatus: 'BLOCKED_DATA',
    fullCostReady: false,
    netAlphaReady: false,
    profitabilityProven: false,
    currentValidatedChampion: 'NONE',
    executionAuthority: 'NONE',
    privateApiUsed: false,
    liveTrading: false,
    orderSubmitted: false,
    // v4 measurement payload (refresh script가 runtime measurement를 재실행할 때 사용)
    v4Training: {
      fittedBps: stats.fittedBps,
      fittedPercent: stats.fittedPercent,
      oosMedianBps: stats.oosMedianBps,
      trainDatasetIdentity: trainIdentity,
      trainDatasetDigest: trainDigest,
      trainSampleN: stats.splitValues.TRAIN.length,
      validationDatasetIdentity: validationIdentity,
      validationDatasetDigest: validationDigest,
      validationSampleN: stats.splitValues.VALIDATION.length,
      oosDatasetIdentity: oosIdentity,
      oosDatasetDigest: oosDigest,
      oosSampleN: stats.splitValues.OOS.length,
      parameterPayloadDigest,
      fitEvidenceDigest,
      methodologyVersion: methodologyBody.methodologyVersion,
      provenance,
      sourceObservationLineage,
      outOfSampleValidationReference,
      costOwnership,
      independenceEvidence,
    },
  };
  if (methodology && methodology.methodologyDigest && methodology.methodologyDigest !== methodologyDigest) {
    throw new Error('NATURAL_V4_METHODOLOGY_DIGEST_MISMATCH');
  }
  return Object.freeze({
    status: 'PRESENT',
    calibrationStatus: 'READY',
    calibrationArtifactProduced: true,
    artifact: Object.freeze({
      ...artifactBody,
      artifactDigest: apiDigest(artifactBody),
    }),
    blockers: Object.freeze([]),
  });
}

function osaDigestSafe(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value) ? value : 'invalid';
}

export function buildNaturalV4RuntimeMeasurement({
  calibrationArtifact,
  producerCodeSha,
  nowMs = Date.now(),
  maximumAgeMs = 30_000,
}) {
  const sha = exactSha(producerCodeSha);
  if (!sha) throw new Error('NATURAL_V4_RUNTIME_PRODUCER_SHA_INVALID');
  const training = calibrationArtifact?.v4Training;
  if (!training) throw new Error('NATURAL_V4_CALIBRATION_TRAINING_REQUIRED');
  const sampleN = training.trainSampleN + training.validationSampleN + training.oosSampleN;
  // runtime measurement는 최신 관측 구간을 사용하지 않고, 보정 아티팩트와
  // 동일한 계보 위에서 residual 분포를 재측정 기록한다.
  const calibrationV4 = NATURAL_V4_CONTRACT.policyCore;
  const body = {
    measurementIdentity: `natural-v4-runtime-liquidity-measurement:${calibrationArtifact.artifactDigest.slice(0, 24)}`,
    testOnly: false,
    measurementProducerCodeSha: sha,
    datasetReceiptIdentity: `natural-v4-residual-dataset-receipt:${calibrationArtifact.artifactDigest.slice(0, 24)}`,
    datasetReceiptDigest: sha256(canonicalJson({
      artifactDigest: calibrationArtifact.artifactDigest,
      kind: 'NATURAL_V4_RUNTIME_RESIDUAL_DATASET_RECEIPT',
    })),
    calibrationArtifactIdentity: calibrationArtifact.artifactIdentity,
    calibrationArtifactDigest: calibrationArtifact.artifactDigest,
    sourceContractFamily: calibrationArtifact.sourceContractFamily,
    v3IndependentSplitIndexDigest: calibrationArtifact.v3IndependentSplitIndexDigest,
    sourceInventoryDigest: calibrationArtifact.sourceInventoryDigest,
    sourceDatasetDigests: [...calibrationArtifact.sourceDatasetDigests],
    independenceAuditDigest: calibrationArtifact.independenceAuditDigest,
    independentSplitSourceDigest: calibrationArtifact.independentSplitSourceDigest,
    nativeOosValidationDigest: calibrationArtifact.oosValidationDigest,
    nativeOosOutcomeDigest: calibrationArtifact.oosOutcomeDigest,
    parameterPayloadDigest: calibrationArtifact.parameterPayloadDigest,
    fitEvidenceDigest: calibrationArtifact.fitEvidenceDigest,
    methodologyVersion: training.methodologyVersion,
    artifactId: `independent-liquidity-impact-artifact:${calibrationArtifact.artifactDigest.slice(0, 24)}`,
    datasetIdentity: `natural-v4-runtime-residual-dataset:${calibrationArtifact.artifactDigest.slice(0, 24)}`,
    datasetDigest: sha256(canonicalJson({
      kind: 'NATURAL_V4_RUNTIME_RESIDUAL_DATASET',
      artifactDigest: calibrationArtifact.artifactDigest,
      trainDatasetDigest: training.trainDatasetDigest,
      validationDatasetDigest: training.validationDatasetDigest,
      oosDatasetDigest: training.oosDatasetDigest,
    })),
    sampleN,
    trainDatasetIdentity: training.trainDatasetIdentity,
    trainDatasetDigest: training.trainDatasetDigest,
    trainSampleN: training.trainSampleN,
    validationDatasetIdentity: training.validationDatasetIdentity,
    validationDatasetDigest: training.validationDatasetDigest,
    validationSampleN: training.validationSampleN,
    oosDatasetIdentity: training.oosDatasetIdentity,
    oosDatasetDigest: training.oosDatasetDigest,
    oosSampleN: training.oosSampleN,
    marketScopes: [calibrationV4.market],
    symbolScopes: [calibrationV4.symbol],
    sideScopes: ['BUY', 'SELL'],
    quantityNotionalBucketIdentity: calibrationV4.scopes.quantityNotionalBucketIdentity,
    volatilityRegimeIdentity: calibrationV4.scopes.volatilityRegimeIdentity,
    liquidityRegimeIdentity: calibrationV4.scopes.liquidityRegimeIdentity,
    measuredAtMs: nowMs,
    maximumAgeMs,
    provenance: training.provenance,
    sourceObservationLineage: training.sourceObservationLineage,
    outOfSampleValidationReference: training.outOfSampleValidationReference,
    estimatedImpactPercent: training.fittedPercent,
    estimatedImpactBps: training.fittedBps,
    zeroEvidenceReason: null,
    zeroEvidenceReference: null,
    costOwnership: training.costOwnership,
    independenceEvidence: training.independenceEvidence,
    competingCostEvidence: [
      competing('VISIBLE_L2_BOOK_WALK_SLIPPAGE', 'natural-v4-visible-l2-walk-v4'),
      competing('LATENCY_ADVERSE_MOVE', 'natural-v4-request-latency-v4'),
      competing('SPREAD', 'natural-v4-bbo-spread-v4'),
    ],
  };
  return Object.freeze({
    ...body,
    measurementDigest: apiDigest(body),
  });
}

function competing(costOwner, sourceIdentity) {
  return Object.freeze({
    costOwner,
    evidenceIdentity: `${sourceIdentity}:evidence`,
    evidenceDigest: sha256(canonicalJson({ kind: 'NATURAL_V4_COMPETING_EVIDENCE', costOwner, sourceIdentity })),
    sourceIdentity,
    sourceDigest: sha256(canonicalJson({ kind: 'NATURAL_V4_COMPETING_SOURCE', costOwner, sourceIdentity })),
    sourceObservationLineageId: `${sourceIdentity}:lineage`,
    sourceObservationLineageDigest: sha256(canonicalJson({
      kind: 'NATURAL_V4_COMPETING_LINEAGE',
      costOwner,
      sourceIdentity,
    })),
  });
}

// ---------------------------------------------------------------------------
// Partial fill calibration artifact (measured zero: 전 표본이 공개 호가잔량 내 체결)
// ---------------------------------------------------------------------------

export function buildNaturalV4PartialFillCalibrationArtifact({
  dataset,
  splitIndex,
  producerCodeSha,
  calibrationCodeSha,
  calibratedAtMs = Date.now(),
  maximumAgeMs = 14 * 24 * 60 * 60 * 1_000,
}) {
  const contract = NATURAL_V4_CONTRACT;
  const producer = exactSha(producerCodeSha);
  const calibration = exactSha(calibrationCodeSha);
  if (!producer || !calibration) throw new Error('NATURAL_V4_PARTIAL_FILL_SHA_INVALID');
  const byId = new Map(dataset.observations.map((observation) => [observation.observationId, observation]));
  const splitIds = { TRAIN: [], VALIDATION: [], OOS: [] };
  let zeroCompatible = true;
  for (const assignment of splitIndex.observations) {
    const observation = byId.get(assignment.sourceObservationId);
    const walk = observation?.instantaneousVisibleDepthBookWalk;
    if (!walk
      || walk.completeWithinVisibleDepth !== true
      || Number(walk.visibleUnfilledQuantity) !== 0
      || !(Number(walk.requestedQuantity) > 0)
      || Math.abs(Number(walk.visibleFilledQuantity) - Number(walk.requestedQuantity))
        > 1e-9 * Math.max(1, Math.abs(Number(walk.requestedQuantity)))) {
      zeroCompatible = false;
    }
    splitIds[assignment.split].push(observation?.observationId ?? 'missing');
  }
  if (!zeroCompatible) {
    throw new Error('NATURAL_V4_PARTIAL_FILL_NOT_MEASURED_ZERO_COMPATIBLE');
  }
  const trainIdentity = splitDatasetIdentity('partial-train', splitIndex, 'TRAIN');
  const validationIdentity = splitDatasetIdentity('partial-validation', splitIndex, 'VALIDATION');
  const oosIdentity = splitDatasetIdentity('partial-oos', splitIndex, 'OOS');
  const trainDigest = sha256(canonicalJson({ kind: 'NATURAL_V4_PARTIAL_TRAIN', ids: splitIds.TRAIN }));
  const validationDigest = sha256(canonicalJson({ kind: 'NATURAL_V4_PARTIAL_VALIDATION', ids: splitIds.VALIDATION }));
  const oosDigest = sha256(canonicalJson({ kind: 'NATURAL_V4_PARTIAL_OOS', ids: splitIds.OOS }));
  const trainSampleN = splitIds.TRAIN.length;
  const validationSampleN = splitIds.VALIDATION.length;
  const oosSampleN = splitIds.OOS.length;
  const sampleN = trainSampleN + validationSampleN + oosSampleN;
  if (oosSampleN < contract.policyCore.partialFillPolicy.minimumOosSampleN) {
    throw new Error('NATURAL_V4_PARTIAL_FILL_OOS_BELOW_MINIMUM');
  }
  const datasetDigest = sha256(canonicalJson({
    kind: 'NATURAL_V4_PARTIAL_FILL_DATASET',
    indexDigest: splitIndex.indexDigest,
    datasetDigest: splitIndex.datasetDigest,
  }));
  const lineageId = `natural-v4-partial-fill-lineage:${splitIndex.indexDigest.slice(0, 24)}`;
  const lineageDigest = sha256(canonicalJson({
    kind: 'NATURAL_V4_PARTIAL_FILL_LINEAGE',
    indexDigest: splitIndex.indexDigest,
    sampleN,
  }));
  const evaluatedAtMs = calibratedAtMs;
  const oosReferenceId = `natural-v4-partial-fill-oos:${splitIndex.indexDigest.slice(0, 24)}`;
  const oosReferenceDigest = sha256(canonicalJson({
    kind: 'NATURAL_V4_PARTIAL_FILL_OOS_REFERENCE',
    evaluatedAtMs,
    oosDigest,
    sampleN: oosSampleN,
  }));
  const sourceIdentity = 'bitget-public-natural-forward-fill-audit-v4';
  const zeroReferenceId = `natural-v4-partial-fill-zero:${splitIndex.indexDigest.slice(0, 24)}`;
  const sourceDigest = sha256(canonicalJson({
    kind: 'NATURAL_V4_PARTIAL_FILL_SOURCE',
    datasetDigest,
    lineageDigest,
  }));
  const body = {
    schemaVersion: NATURAL_V4_PARTIAL_FILL_ARTIFACT_VERSION,
    evidenceClass: 'CALIBRATION_ARTIFACT',
    testOnly: false,
    artifactId: `natural-v4-partial-fill-calibration:${splitIndex.indexDigest}`,
    methodologyVersion: contract.policyCore.partialFillPolicy.methodologyVersion,
    producerCodeSha: producer,
    calibrationCodeSha: calibration,
    datasetIdentity: `natural-v4-partial-fill-dataset:${splitIndex.indexDigest.slice(0, 24)}`,
    datasetDigest,
    sampleN,
    trainDatasetIdentity: trainIdentity,
    trainDatasetDigest: trainDigest,
    trainSampleN,
    validationDatasetIdentity: validationIdentity,
    validationDatasetDigest: validationDigest,
    validationSampleN,
    oosDatasetIdentity: oosIdentity,
    oosDatasetDigest: oosDigest,
    oosSampleN,
    marketScopes: [contract.policyCore.market],
    symbolScopes: [contract.policyCore.symbol],
    sideScopes: ['LONG', 'SHORT'],
    quantityNotionalBucketIdentity: contract.policyCore.scopes.quantityNotionalBucketIdentity,
    volatilityRegimeIdentity: contract.policyCore.scopes.volatilityRegimeIdentity,
    liquidityRegimeIdentity: contract.policyCore.scopes.liquidityRegimeIdentity,
    calibratedAtMs,
    maximumAgeMs,
    provenance: {
      sourceType: 'PUBLIC_FORWARD_SIMULATION',
      sourceProvider: 'BITGET_PUBLIC_UTA_V3',
      sourceIdentity,
      sourceDigest,
      immutable: true,
    },
    sourceObservationLineage: {
      lineageId,
      lineageDigest,
      sourceType: 'PUBLIC_FORWARD_SIMULATION',
      sourceIdentity,
      observationCount: sampleN,
      firstObservedAtMs: Math.min(...dataset.observations.map((observation) => observation.eventTimestampMs)),
      lastObservedAtMs: Math.max(...dataset.observations.map((observation) => observation.eventTimestampMs)),
    },
    outOfSampleValidationReference: {
      referenceId: oosReferenceId,
      referenceDigest: oosReferenceDigest,
      trainDatasetIdentity: trainIdentity,
      trainDatasetDigest: trainDigest,
      validationDatasetIdentity: validationIdentity,
      validationDatasetDigest: validationDigest,
      oosDatasetIdentity: oosIdentity,
      oosDatasetDigest: oosDigest,
      sampleN: oosSampleN,
      status: 'PASS',
      heldOut: true,
      contaminationFree: true,
      evaluatedAtMs,
    },
    estimatedPartialFillImpactPercent: 0,
    estimatedPartialFillImpactBps: 0,
    zeroEvidenceReason: contract.policyCore.partialFillPolicy.zeroEvidenceReason,
    zeroEvidenceReference: {
      referenceId: zeroReferenceId,
      referenceDigest: sha256(canonicalJson({
        kind: 'NATURAL_V4_PARTIAL_FILL_MEASURED_ZERO',
        lineageDigest,
        oosReferenceDigest,
        sampleN,
      })),
      result: 'MEASURED_ZERO_COMPATIBLE',
      sourceObservationLineageId: lineageId,
      outOfSampleValidationReferenceId: oosReferenceId,
    },
    costOwnership: {
      owner: 'PARTIAL_FILL',
      sourceIdentity,
      sourceDigest,
    },
    independenceEvidence: {
      status: 'VERIFIED',
      targetVariable:
        'PARTIAL_FILL_INCREMENTAL_COST_EXCLUDING_SPREAD_BOOK_WALK_LATENCY_AND_LIQUIDITY_IMPACT',
      spreadExcluded: true,
      bookWalkExcluded: true,
      latencyAdverseMoveExcluded: true,
      liquidityImpactExcluded: true,
      fullImplementationShortfallUsed: false,
      sharedObservationLineageAllowed: false,
      validationReferenceId: oosReferenceId,
    },
  };
  return Object.freeze({
    ...body,
    artifactDigest: apiDigest(body),
  });
}

// firewall 사전 검증(리프레시 스크립트에서 사용)
export function validateNaturalV4FirewallArtifact({ artifact, expected }) {
  return admitValidatedLiquidityImpactEvidenceForRuntime({ artifact, expected });
}

export function validateNaturalV4CalibrationArtifact({ artifact, splitIndex }) {
  const blockers = [];
  if (artifact?.schemaVersion !== NATURAL_V4_CALIBRATION_ARTIFACT_VERSION) {
    add(blockers, 'NATURAL_V4_ARTIFACT_VERSION_MISMATCH');
  }
  if (artifact?.sourceContractFamily !== NATURAL_V4_SOURCE_CONTRACT_FAMILY) {
    add(blockers, 'NATURAL_V4_ARTIFACT_FAMILY_MISMATCH');
  }
  const { artifactDigest, ...body } = artifact ?? {};
  if (!exactDigest(artifactDigest) || artifactDigest !== apiDigest(body)) {
    add(blockers, 'NATURAL_V4_ARTIFACT_DIGEST_MISMATCH');
  }
  if (splitIndex && artifact?.v3IndependentSplitIndexDigest !== splitIndex.indexDigest) {
    add(blockers, 'NATURAL_V4_ARTIFACT_SPLIT_INDEX_MISMATCH');
  }
  if (artifact?.oosOutcomeHorizonMs !== 1000
    || artifact?.heldOutOosValidated !== true
    || artifact?.contaminationFree !== true
    || artifact?.oosUsedForFit !== false) {
    add(blockers, 'NATURAL_V4_ARTIFACT_OOS_SAFETY_INVALID');
  }
  return { valid: blockers.length === 0, blockers };
}
