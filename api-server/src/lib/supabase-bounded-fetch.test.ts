import test from 'node:test';
import assert from 'node:assert/strict';
import { supabaseBoundedFetch } from './supabase';

test('GET that never settles is cut off by the bounded timeout even if abort is ignored', async () => {
  let calls = 0;
  const hangingFetch = (() => {
    calls += 1;
    return new Promise<Response>(() => { /* never settles, ignores abort */ });
  }) as unknown as typeof fetch;
  const startedAt = Date.now();
  await assert.rejects(
    supabaseBoundedFetch('https://example.invalid/rest/v1/x', { method: 'GET' }, hangingFetch, 40),
    /SUPABASE_READ_TIMEOUT/,
  );
  const elapsed = Date.now() - startedAt;
  assert.equal(calls, 2, 'retries once for idempotent GET');
  assert.ok(elapsed >= 70 && elapsed < 1500, `bounded elapsed ${elapsed}ms`);
});

test('writes are not retried or wrapped', async () => {
  let calls = 0;
  const okFetch = (async () => {
    calls += 1;
    return new Response('{}', { status: 200 });
  }) as unknown as typeof fetch;
  const res = await supabaseBoundedFetch('https://example.invalid/rest/v1/x', { method: 'POST' }, okFetch, 10);
  assert.equal(res.status, 200);
  assert.equal(calls, 1);
});
