import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { runAndPublishSanitizedVideoResearchSnapshotV1 } from '../../packages/external-research/src/video-intelligence-phase3-snapshot-caller.js';
import { preflightResearchProduction } from './engine.mjs';
import { resolveInvocationContext } from './research-invocation-context-v1.mjs';
import { resolveResearchVideoDiscoveryQueries } from './research-video-discovery-policy.mjs';
const MAX_RESULTS = 3;

export const RESEARCH_VIDEO_DISCOVERY_SAFETY = Object.freeze({
  researchOnly: true,
  metadataDiscoveryOnly: true,
  transcriptDownloadEnabled: false,
  automaticGeminiExecution: false,
  automaticGroqExecution: false,
  automaticAdoption: false,
  paidFallback: false,
  economicEvidenceCredit: 0,
  profitabilityCredit: 0,
  executionAuthority: 'NONE',
  liveTrading: false,
  privateTradingApiAllowed: false,
  realOrderEnabled: false,
});

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function parseDiscoveryScope(env) {
  const regionRaw = String(env.RESEARCH_VIDEO_DISCOVERY_REGION_CODE ?? '').trim().toUpperCase();
  const languageRaw = String(env.RESEARCH_VIDEO_DISCOVERY_RELEVANCE_LANGUAGE ?? '').trim();
  if (regionRaw && !/^[A-Z]{2}$/.test(regionRaw)) throw new Error('VIDEO_DISCOVERY_REGION_INVALID');
  if (languageRaw && !/^[A-Za-z]{2,3}(?:-[A-Za-z]{2})?$/.test(languageRaw)) {
    throw new Error('VIDEO_DISCOVERY_LANGUAGE_INVALID');
  }
  const publishedAfterHours = Number(env.RESEARCH_VIDEO_DISCOVERY_PUBLISHED_AFTER_HOURS ?? 720);
  if (!Number.isSafeInteger(publishedAfterHours) || publishedAfterHours < 1 || publishedAfterHours > 2160) {
    throw new Error('VIDEO_DISCOVERY_FRESHNESS_WINDOW_INVALID');
  }
  return Object.freeze({
    regionCode: regionRaw || null,
    relevanceLanguage: languageRaw || null,
    publishedAfterHours,
  });
}

function safeError(error) {
  const code = String(error?.code ?? error?.message ?? 'VIDEO_DISCOVERY_UNAVAILABLE')
    .trim().toUpperCase().replace(/[^A-Z0-9_:-]/g, '_').slice(0, 120);
  return code || 'VIDEO_DISCOVERY_UNAVAILABLE';
}

function iso(value) {
  if (typeof value !== 'string') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString() === value ? value : null;
}

async function readJsonOptional(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
}

async function atomicJson(path, value, env) {
  const serialized = JSON.stringify(value, null, 2);
  for (const secret of [env.YOUTUBE_DATA_API_KEY].map((item) => String(item ?? '').trim()).filter(Boolean)) {
    if (serialized.includes(secret)) throw new Error('VIDEO_DISCOVERY_SECRET_SERIALIZATION_FORBIDDEN');
  }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(temp, `${serialized}\n`, { mode: 0o600, flag: 'wx' });
  await rename(temp, path);
}

async function exclusiveJson(path, value, env) {
  const serialized = JSON.stringify(value, null, 2);
  for (const secret of [env.YOUTUBE_DATA_API_KEY].map((item) => String(item ?? '').trim()).filter(Boolean)) {
    if (serialized.includes(secret)) throw new Error('VIDEO_DISCOVERY_SECRET_SERIALIZATION_FORBIDDEN');
  }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${serialized}\n`, { mode: 0o600, flag: 'wx' });
}

export function resolveResearchVideoDiscoveryPolicy(env = process.env) {
  const approved = String(env.RESEARCH_VIDEO_DISCOVERY_APPROVED ?? '').trim().toLowerCase() === 'true';
  const apiKey = String(env.YOUTUBE_DATA_API_KEY ?? '').trim();
  const queries = resolveResearchVideoDiscoveryQueries(env);
  const maxResultsRaw = Number(env.RESEARCH_VIDEO_DISCOVERY_MAX_RESULTS ?? MAX_RESULTS);
  const maxResults = Number.isSafeInteger(maxResultsRaw) && maxResultsRaw >= 1 && maxResultsRaw <= MAX_RESULTS
    ? maxResultsRaw : MAX_RESULTS;
  const scope = parseDiscoveryScope(env);
  if (!approved) return Object.freeze({ ready: false, reason: 'VIDEO_DISCOVERY_NOT_APPROVED', apiKey: null, queries, maxResults, ...scope });
  if (apiKey.length < 8 || apiKey.length > 512 || /[\s\u0000-\u001f]/u.test(apiKey)) {
    return Object.freeze({ ready: false, reason: 'YOUTUBE_PROVIDER_NOT_CONFIGURED', apiKey: null, queries, maxResults, ...scope });
  }
  return Object.freeze({ ready: true, reason: 'CONFIGURED_UNPROBED', apiKey, queries, maxResults, ...scope });
}

export async function preflightResearchVideoDiscovery({
  repoRoot,
  stateRoot,
  researchSha,
  env = process.env,
  verifyGitHead = true,
  preflight = preflightResearchProduction,
  ancestorComms = undefined,
} = {}) {
  const base = await preflight({ repoRoot, stateRoot, researchSha, env, verifyGitHead });
  const policy = resolveResearchVideoDiscoveryPolicy(env);
  const invocation = resolveInvocationContext({ env, ancestorComms });
  return Object.freeze({
    schemaVersion: 'research-video-discovery-preflight-v1',
    status: policy.ready ? 'READY_CONFIG_UNPROBED' : 'WAITING_CONFIGURATION',
    researchSha: base.researchSha,
    provider: 'YOUTUBE_DATA_API_V3',
    queryCount: policy.queries.length,
    maxResults: policy.maxResults,
    regionCode: policy.regionCode,
    relevanceLanguage: policy.relevanceLanguage,
    publishedAfterHours: policy.publishedAfterHours,
    reason: policy.reason,
    providerNetworkCalls: 0,
    invocationMode: invocation.mode,
    scheduledInvocationObserved: invocation.scheduledInvocationObserved,
    invocationDetectionSource: invocation.invocationDetectionSource,
    safety: RESEARCH_VIDEO_DISCOVERY_SAFETY,
  });
}

export async function runResearchVideoDiscoveryScan({
  repoRoot,
  stateRoot,
  researchSha,
  env = process.env,
  verifyGitHead = true,
  preflight = preflightResearchProduction,
  discover = runAndPublishSanitizedVideoResearchSnapshotV1,
  clock = () => new Date().toISOString(),
  ancestorComms = undefined,
} = {}) {
  const base = await preflight({ repoRoot, stateRoot, researchSha, env, verifyGitHead });
  const policy = resolveResearchVideoDiscoveryPolicy(env);
  const root = join(resolve(base.stateRoot), 'video-research');
  const latestPath = join(root, 'latest.json');
  const cursorPath = join(root, 'cursor.json');
  const invocation = resolveInvocationContext({ env, ancestorComms });
  const invocationMode = invocation.mode;
  const observedAt = iso(clock());
  if (!observedAt) throw new Error('VIDEO_DISCOVERY_CLOCK_INVALID');
  const publishedAfter = new Date(Date.parse(observedAt) - policy.publishedAfterHours * 60 * 60 * 1000).toISOString();

  if (!policy.ready) {
    const waiting = Object.freeze({
      schemaVersion: 'research-video-discovery-scan-v1',
      status: 'WAITING_CONFIGURATION',
      observedAt,
      researchSha: base.researchSha,
      provider: 'YOUTUBE_DATA_API_V3',
      query: null,
      queryIndex: null,
      queryCount: policy.queries.length,
      sourceCount: null,
      snapshotDigest: null,
      providerNetworkCalls: 0,
      requestOrder: 'date',
      publishedAfter,
      publishedAfterHours: policy.publishedAfterHours,
      regionCode: policy.regionCode,
      relevanceLanguage: policy.relevanceLanguage,
      zeroResultReason: null,
      invocationMode,
      scheduledInvocationObserved: invocation.scheduledInvocationObserved,
      invocationDetectionSource: invocation.invocationDetectionSource,
      reason: policy.reason,
      nextRequiredStep: 'CONFIGURE_APPROVED_READ_ONLY_YOUTUBE_DISCOVERY',
      safety: RESEARCH_VIDEO_DISCOVERY_SAFETY,
    });
    await atomicJson(latestPath, waiting, env);
    return waiting;
  }

  const cursor = await readJsonOptional(cursorPath);
  const candidateIndex = Number(cursor?.nextQueryIndex ?? 0);
  const queryIndex = Number.isSafeInteger(candidateIndex) && candidateIndex >= 0 && candidateIndex < policy.queries.length
    ? candidateIndex : 0;
  const query = policy.queries[queryIndex];
  const stagingDir = join(root, 'provider-staging', `${observedAt.replace(/[:.]/g, '-')}-${process.pid}`);

  let providerNetworkCalls = null;
  try {
    const outcome = await discover({
      query,
      outputDir: stagingDir,
      sourceHeadSha: base.researchSha,
      observedAt,
      env: { YOUTUBE_DATA_API_KEY: policy.apiKey },
      maxResults: policy.maxResults,
      relevanceLanguage: policy.relevanceLanguage,
      regionCode: policy.regionCode,
      order: 'date',
      publishedAfter,
    });
    providerNetworkCalls = Number.isSafeInteger(outcome?.providerNetworkCalls) ? outcome.providerNetworkCalls : 0;
    if (outcome?.published !== true || !outcome.snapshot) {
      const error = new Error('VIDEO_DISCOVERY_SNAPSHOT_NOT_PUBLISHED');
      error.code = 'VIDEO_DISCOVERY_SNAPSHOT_NOT_PUBLISHED';
      throw error;
    }
    const snapshot = outcome.snapshot;
    const snapshotDigest = digest(snapshot);
    const sourceCount = Number(snapshot.sourceCount ?? 0);
    const sourceIds = (Array.isArray(snapshot.records) ? snapshot.records : [])
      .map((record) => String(record.videoId ?? ''))
      .filter(Boolean)
      .sort();
    const sourceReviewDigest = sourceCount > 0 ? digest({ sourceIds }) : null;
    const historyId = `${observedAt.replace(/[:.]/g, '-')}-${snapshotDigest}`;
    await exclusiveJson(join(root, 'history', `${historyId}.json`), snapshot, env);

    const inbox = Object.freeze({
      schemaVersion: 'research-video-source-review-inbox-v1',
      createdAt: observedAt,
      researchSha: base.researchSha,
      query,
      snapshotDigest,
      sourceReviewDigest,
      sourceCount,
      sources: Object.freeze((Array.isArray(snapshot.records) ? snapshot.records : []).map((record) => Object.freeze({
        videoId: record.videoId,
        canonicalUrl: record.canonicalUrl,
        title: record.title,
        channelOrPublisher: record.channelOrPublisher,
        publishedAt: record.publishedAt,
        language: record.language,
        durationSec: record.durationSec,
        transcriptStatus: record.transcriptStatus,
        contentAccessStatus: record.contentAccessStatus,
        captionsKnownPresent: record.captionsKnownPresent,
        sourceTrustTier: record.sourceTrustTier,
        reviewStatus: 'SOURCE_REVIEW_REQUIRED',
      }))),
      nextRequiredStep: 'REVIEW_SOURCE_THEN_USE_EXISTING_V7_APPROVED_ONE_SHOT',
      economicEvidenceCredit: 0,
      profitabilityCredit: 0,
      executionAuthority: 'NONE',
    });
    let inboxCreated = false;
    if (sourceReviewDigest) {
      try {
        await exclusiveJson(join(root, 'inbox', `${sourceReviewDigest}.json`), inbox, env);
        inboxCreated = true;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
      }
    }
    await atomicJson(join(root, 'current', 'video-research-public-provider-runtime-v3.json'), snapshot, env);

    const nextQueryIndex = (queryIndex + 1) % policy.queries.length;
    await atomicJson(cursorPath, {
      schemaVersion: 'research-video-discovery-cursor-v1',
      updatedAt: observedAt,
      nextQueryIndex,
      queryCount: policy.queries.length,
    }, env);

    const zeroResultReason = sourceCount === 0
      ? 'ACTIVE_QUERY_AND_FILTERS_RETURNED_NO_PUBLIC_VIDEO'
      : null;
    const result = Object.freeze({
      schemaVersion: 'research-video-discovery-scan-v1',
      status: 'COMPLETE',
      observedAt,
      researchSha: base.researchSha,
      provider: 'YOUTUBE_DATA_API_V3',
      query,
      queryIndex,
      queryCount: policy.queries.length,
      nextQueryIndex,
      sourceCount,
      snapshotDigest,
      sourceReviewDigest,
      reviewInboxCreated: inboxCreated,
      providerNetworkCalls,
      requestOrder: 'date',
      publishedAfter,
      publishedAfterHours: policy.publishedAfterHours,
      regionCode: policy.regionCode,
      relevanceLanguage: policy.relevanceLanguage,
      zeroResultReason,
      invocationMode,
      scheduledInvocationObserved: invocation.scheduledInvocationObserved,
      invocationDetectionSource: invocation.invocationDetectionSource,
      reason: null,
      nextRequiredStep: sourceCount === 0
        ? 'ADVANCE_TO_NEXT_QUERY_ON_NEXT_SCHEDULED_SCAN'
        : 'SOURCE_REVIEW_THEN_EXISTING_GEMINI_GROQ_ORCHESTRATOR',
      safety: RESEARCH_VIDEO_DISCOVERY_SAFETY,
    });
    await atomicJson(latestPath, result, env);
    await rm(stagingDir, { recursive: true, force: true });
    return result;
  } catch (error) {
    const blocked = Object.freeze({
      schemaVersion: 'research-video-discovery-scan-v1',
      status: 'BLOCKED',
      observedAt,
      researchSha: base.researchSha,
      provider: 'YOUTUBE_DATA_API_V3',
      query,
      queryIndex,
      queryCount: policy.queries.length,
      sourceCount: null,
      snapshotDigest: null,
      providerNetworkCalls,
      requestOrder: 'date',
      publishedAfter,
      publishedAfterHours: policy.publishedAfterHours,
      regionCode: policy.regionCode,
      relevanceLanguage: policy.relevanceLanguage,
      zeroResultReason: null,
      invocationMode,
      scheduledInvocationObserved: invocation.scheduledInvocationObserved,
      invocationDetectionSource: invocation.invocationDetectionSource,
      reason: safeError(error),
      nextRequiredStep: 'RETRY_SAME_QUERY_AFTER_PROVIDER_OR_CONFIGURATION_RECOVERY',
      safety: RESEARCH_VIDEO_DISCOVERY_SAFETY,
    });
    await atomicJson(latestPath, blocked, env);
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    return blocked;
  }
}
