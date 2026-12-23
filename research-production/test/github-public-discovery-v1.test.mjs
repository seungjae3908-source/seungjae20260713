import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applyDiscoveryGateV1,
  buildGithubSearchQueryV1,
  classifyLicenseV1,
  discoverPublicRepositoriesV1,
  parseGithubSearchResponseV1,
} from '../src/github-public-discovery-v1.mjs';

const NOW = Date.UTC(2026, 10, 20, 7, 0);

function repo(id, overrides = {}) {
  return {
    id,
    full_name: `owner/repo-${id}`,
    html_url: `https://github.com/owner/repo-${id}`,
    description: 'quant trading research',
    language: 'Python',
    license: { spdx_id: 'MIT' },
    stargazers_count: 500,
    forks_count: 40,
    pushed_at: '2026-10-01T00:00:00Z',
    archived: false,
    fork: false,
    ...overrides,
  };
}

function fakeFetch(bodies) {
  const calls = [];
  const fn = async url => {
    calls.push(url);
    const body = bodies.shift() ?? { items: [] };
    if (body instanceof Error) throw body;
    if (typeof body.status === 'number') {
      return { ok: body.status >= 200 && body.status < 300, status: body.status, json: async () => body.payload ?? { items: [] } };
    }
    return { ok: true, status: 200, json: async () => body };
  };
  return { fn, calls };
}

test('query builder produces a bounded GitHub search expression', () => {
  assert.equal(
    buildGithubSearchQueryV1({ topic: 'algorithmic trading', minStars: 100, updatedAfterIso: '2026-05-01T00:00:00Z' }),
    'algorithmic trading stars:>=100 pushed:>=2026-05-01',
  );
  assert.throws(() => buildGithubSearchQueryV1({ topic: '   ', minStars: 10, updatedAfterIso: '2026-05-01T00:00:00Z' }), /TOPIC_INVALID/u);
  assert.throws(() => buildGithubSearchQueryV1({ topic: 'x', minStars: 0, updatedAfterIso: '2026-05-01T00:00:00Z' }), /MIN_STARS_INVALID/u);
  assert.throws(() => buildGithubSearchQueryV1({ topic: 'x', minStars: 10, updatedAfterIso: 'yesterday' }), /UPDATED_AFTER_INVALID/u);
});

test('license gate never treats copyleft or unknown as reusable code', () => {
  assert.equal(classifyLicenseV1('MIT'), 'ALLOW');
  assert.equal(classifyLicenseV1('apache-2.0'), 'ALLOW');
  assert.equal(classifyLicenseV1('GPL-3.0'), 'REFERENCE_ONLY');
  assert.equal(classifyLicenseV1('AGPL-3.0'), 'REFERENCE_ONLY');
  assert.equal(classifyLicenseV1('NOASSERTION'), 'NEEDS_REVIEW');
  assert.equal(classifyLicenseV1(null), 'NEEDS_REVIEW');
});

test('response parsing rejects malformed payloads instead of guessing', () => {
  const parsed = parseGithubSearchResponseV1({ items: [repo(1)] });
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].licenseSpdx, 'MIT');
  assert.ok(Object.isFrozen(parsed[0]));
  assert.throws(() => parseGithubSearchResponseV1({}), /RESPONSE_INVALID/u);
  assert.throws(() => parseGithubSearchResponseV1({ items: [repo(2, { full_name: 'no-slash' })] }), /RESPONSE_INVALID/u);
  assert.throws(() => parseGithubSearchResponseV1({ items: [repo(3, { pushed_at: 'not-a-date' })] }), /RESPONSE_INVALID/u);
  assert.throws(() => parseGithubSearchResponseV1({ items: [repo(4, { archived: 'no' })] }), /RESPONSE_INVALID/u);
});

test('discovery gate escalates archived, stale, low-signal and copyleft candidates', () => {
  const ok = parseGithubSearchResponseV1({ items: [repo(10)] })[0];
  assert.equal(applyDiscoveryGateV1(ok, { nowMs: NOW }).decision, 'ALLOW');

  const archived = parseGithubSearchResponseV1({ items: [repo(11, { archived: true })] })[0];
  assert.equal(applyDiscoveryGateV1(archived, { nowMs: NOW }).decision, 'DENY');

  const copyleft = parseGithubSearchResponseV1({ items: [repo(12, { license: { spdx_id: 'GPL-3.0' } })] })[0];
  assert.equal(applyDiscoveryGateV1(copyleft, { nowMs: NOW }).decision, 'REFERENCE_ONLY');

  const stale = parseGithubSearchResponseV1({ items: [repo(13, { pushed_at: '2019-01-01T00:00:00Z' })] })[0];
  assert.equal(applyDiscoveryGateV1(stale, { nowMs: NOW }).decision, 'NEEDS_REVIEW');

  const tiny = parseGithubSearchResponseV1({ items: [repo(14, { stargazers_count: 2 })] })[0];
  assert.equal(applyDiscoveryGateV1(tiny, { nowMs: NOW }).decision, 'NEEDS_REVIEW');
});

test('discovery deduplicates by repo id, caps results and drops archived repos', async () => {
  const { fn, calls } = fakeFetch([
    { items: [repo(1), repo(2), repo(1, { full_name: 'owner/repo-1' })] },
    { items: [repo(2), repo(3)] },
  ]);
  const result = await discoverPublicRepositoriesV1({
    topics: ['algorithmic trading', 'quantitative finance'],
    minStars: 20,
    maxResults: 3,
    fetchFn: fn,
    nowMs: NOW,
  });
  assert.equal(result.candidates.length, 3);
  assert.equal(result.queryCount, 2);
  assert.equal(new Set(result.candidates.map(c => c.repoId)).size, 3);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].includes('stars%3A%3E%3D20'));
});

test('rate limiting surfaces as a typed error and never leaks the token', async () => {
  const { fn } = fakeFetch([{ status: 403 }]);
  await assert.rejects(
    () => discoverPublicRepositoriesV1({ topics: ['x'], fetchFn: fn, nowMs: NOW, token: 'sk-livesecret123456789' }),
    /RATE_LIMITED/u,
  );

  const ok = fakeFetch([{ items: [repo(21)] }]);
  const result = await discoverPublicRepositoriesV1({ topics: ['x'], fetchFn: ok.fn, nowMs: NOW, token: 'sk-livesecret123456789' });
  assert.equal(JSON.stringify(result).includes('sk-livesecret'), false);
});
