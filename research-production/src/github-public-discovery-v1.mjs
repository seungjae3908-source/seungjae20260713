// Public GitHub discovery for the research lab.
// Uses only the public GitHub Search API, deduplicates by repository id, and
// never carries credentials into returned values or error messages.
const ALLOW_LICENSES = Object.freeze(new Map([
  ['MIT', 'MIT'],
  ['APACHE-2.0', 'Apache-2.0'],
  ['BSD-2-CLAUSE', 'BSD-2-Clause'],
  ['BSD-3-CLAUSE', 'BSD-3-Clause'],
  ['ISC', 'ISC'],
  ['MPL-2.0', 'MPL-2.0'],
  ['CC0-1.0', 'CC0-1.0'],
  ['UNLICENSE', 'Unlicense'],
]));
const REFERENCE_LICENSES = Object.freeze(new Map([
  ['GPL-2.0', 'GPL-2.0'],
  ['GPL-3.0', 'GPL-3.0'],
  ['AGPL-3.0', 'AGPL-3.0'],
  ['LGPL-2.1', 'LGPL-2.1'],
  ['LGPL-3.0', 'LGPL-3.0'],
  ['SSPL-1.0', 'SSPL-1.0'],
]));
const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u;
const DAY_MS = 86_400_000;

export const GITHUB_DISCOVERY_CONTRACT_V1 = 'GITHUB_PUBLIC_DISCOVERY_V1';

function positiveInt(value, name) {
  if (!Number.isInteger(value) || value < 1) throw new Error(`GITHUB_DISCOVERY_${name}_INVALID`);
  return value;
}

export function buildGithubSearchQueryV1({ topic, minStars = 20, updatedAfterIso } = {}) {
  if (typeof topic !== 'string' || !topic.trim() || topic.length > 120) {
    throw new Error('GITHUB_DISCOVERY_TOPIC_INVALID');
  }
  const stars = positiveInt(Number(minStars), 'MIN_STARS');
  if (typeof updatedAfterIso !== 'string' || !ISO.test(updatedAfterIso)) {
    throw new Error('GITHUB_DISCOVERY_UPDATED_AFTER_INVALID');
  }
  const updated = updatedAfterIso.slice(0, 10);
  return `${topic.trim()} stars:>=${stars} pushed:>=${updated}`;
}

export function classifyLicenseV1(spdx) {
  const raw = String(spdx ?? '').trim().toUpperCase();
  if (!raw) return 'NEEDS_REVIEW';
  if (ALLOW_LICENSES.has(raw)) return 'ALLOW';
  if (REFERENCE_LICENSES.has(raw)) return 'REFERENCE_ONLY';
  return 'NEEDS_REVIEW';
}

export function normalizeLicenseV1(spdx) {
  const raw = String(spdx ?? '').trim().toUpperCase();
  if (!raw) return 'NONE';
  return ALLOW_LICENSES.get(raw) ?? REFERENCE_LICENSES.get(raw) ?? raw;
}

export function parseGithubSearchResponseV1(body) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.items)) {
    throw new Error('GITHUB_DISCOVERY_RESPONSE_INVALID');
  }
  const candidates = [];
  for (const item of body.items) {
    if (!item || typeof item !== 'object') throw new Error('GITHUB_DISCOVERY_RESPONSE_INVALID');
    const { id, full_name: fullName, html_url: url, license, stargazers_count: stars, pushed_at: pushedAt } = item;
    if (!Number.isInteger(id) || id < 1) throw new Error('GITHUB_DISCOVERY_RESPONSE_INVALID');
    if (typeof fullName !== 'string' || !REPO_NAME.test(fullName)) throw new Error('GITHUB_DISCOVERY_RESPONSE_INVALID');
    if (typeof url !== 'string' || !url.startsWith('https://github.com/')) throw new Error('GITHUB_DISCOVERY_RESPONSE_INVALID');
    if (typeof pushedAt !== 'string' || !ISO.test(pushedAt)) throw new Error('GITHUB_DISCOVERY_RESPONSE_INVALID');
    if (!Number.isInteger(stars) || stars < 0) throw new Error('GITHUB_DISCOVERY_RESPONSE_INVALID');
    if (typeof item.archived !== 'boolean' || typeof item.fork !== 'boolean') {
      throw new Error('GITHUB_DISCOVERY_RESPONSE_INVALID');
    }
    const spdx = license && typeof license === 'object' ? license.spdx_id : null;
    candidates.push(Object.freeze({
      repoId: id,
      fullName,
      url,
      description: typeof item.description === 'string' ? item.description.normalize('NFKC').slice(0, 500) : '',
      language: typeof item.language === 'string' ? item.language : '',
      licenseSpdx: normalizeLicenseV1(spdx),
      stars,
      forks: Number.isInteger(item.forks_count) && item.forks_count >= 0 ? item.forks_count : 0,
      pushedAt,
      archived: item.archived,
      fork: item.fork,
    }));
  }
  return Object.freeze(candidates);
}

export function applyDiscoveryGateV1(candidate, { nowMs, staleDays = 540, minStars = 20 } = {}) {
  if (!candidate || typeof candidate !== 'object') throw new Error('GITHUB_DISCOVERY_CANDIDATE_INVALID');
  if (!Number.isInteger(nowMs) || nowMs < 0) throw new Error('GITHUB_DISCOVERY_NOW_INVALID');
  const reasons = [];
  let decision = 'ALLOW';
  const escalate = next => {
    const order = ['ALLOW', 'NEEDS_REVIEW', 'REFERENCE_ONLY', 'DENY'];
    if (order.indexOf(next) > order.indexOf(decision)) decision = next;
  };
  if (candidate.archived) { reasons.push('ARCHIVED'); escalate('DENY'); }
  const license = classifyLicenseV1(candidate.licenseSpdx);
  if (license === 'REFERENCE_ONLY') { reasons.push('COPYLEFT_REFERENCE_ONLY'); escalate('REFERENCE_ONLY'); }
  if (license === 'NEEDS_REVIEW') { reasons.push('LICENSE_UNDETERMINED'); escalate('NEEDS_REVIEW'); }
  const pushedMs = Date.parse(candidate.pushedAt);
  if (!Number.isFinite(pushedMs)) { reasons.push('PUSHED_AT_INVALID'); escalate('NEEDS_REVIEW'); }
  else if (nowMs - pushedMs > staleDays * DAY_MS) { reasons.push(`STALE_${staleDays}D`); escalate('NEEDS_REVIEW'); }
  if (candidate.stars < minStars) { reasons.push('LOW_SIGNAL'); escalate('NEEDS_REVIEW'); }
  return Object.freeze({ repoId: candidate.repoId, decision, reasons: Object.freeze(reasons) });
}

export async function discoverPublicRepositoriesV1({
  topics,
  minStars = 20,
  maxResults = 20,
  staleDays = 540,
  fetchFn = globalThis.fetch,
  nowMs = Date.now(),
  token = null,
  apiBase = 'https://api.github.com',
  timeoutMs = 15_000,
} = {}) {
  if (!Array.isArray(topics) || topics.length < 1) throw new Error('GITHUB_DISCOVERY_TOPICS_INVALID');
  positiveInt(Number(maxResults), 'MAX_RESULTS');
  if (typeof fetchFn !== 'function') throw new Error('GITHUB_DISCOVERY_FETCH_INVALID');
  const updatedAfterIso = new Date(nowMs - 180 * DAY_MS).toISOString().replace(/\.\d{3}Z$/u, 'Z');
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'investment-research-lab' };
  if (token) headers.Authorization = `Bearer ${token}`;

  const seen = new Set();
  const accepted = [];
  const rejected = [];
  let queries = 0;
  for (const topic of topics) {
    if (accepted.length >= maxResults) break;
    const q = buildGithubSearchQueryV1({ topic, minStars, updatedAfterIso });
    queries += 1;
    let response;
    try {
      response = await fetchFn(`${apiBase}/search/repositories?q=${encodeURIComponent(q)}&sort=updated&order=desc&per_page=${Math.min(50, maxResults)}`, {
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new Error('GITHUB_DISCOVERY_NETWORK_ERROR');
    }
    if (!response || typeof response.status !== 'number') throw new Error('GITHUB_DISCOVERY_NETWORK_ERROR');
    if (response.status === 403 || response.status === 429) throw new Error('GITHUB_DISCOVERY_RATE_LIMITED');
    if (!response.ok) throw new Error(`GITHUB_DISCOVERY_HTTP_${response.status}`);
    let body;
    try { body = await response.json(); } catch { throw new Error('GITHUB_DISCOVERY_RESPONSE_INVALID'); }
    for (const candidate of parseGithubSearchResponseV1(body)) {
      if (seen.has(candidate.repoId)) continue;
      seen.add(candidate.repoId);
      const gate = applyDiscoveryGateV1(candidate, { nowMs, staleDays, minStars });
      if (gate.decision === 'DENY') { rejected.push(Object.freeze({ ...gate, fullName: candidate.fullName })); continue; }
      if (accepted.length >= maxResults) break;
      accepted.push(Object.freeze({ ...candidate, gate }));
    }
  }
  return Object.freeze({
    contract: GITHUB_DISCOVERY_CONTRACT_V1,
    generatedAtIso: new Date(nowMs).toISOString(),
    queryCount: queries,
    candidates: Object.freeze(accepted),
    rejected: Object.freeze(rejected),
    seenRepoIds: Object.freeze([...seen]),
  });
}
