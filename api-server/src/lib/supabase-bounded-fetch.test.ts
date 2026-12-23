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

test('GET whose body stream never finishes is also bounded and retried', async () => {
  let calls = 0;
  const hangingBodyFetch = (async () => {
    calls += 1;
    const stream = new ReadableStream({ start() { /* never closes */ } });
    return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  const startedAt = Date.now();
  await assert.rejects(
    supabaseBoundedFetch('https://example.invalid/rest/v1/x', { method: 'GET' }, hangingBodyFetch, 40),
    /SUPABASE_READ_TIMEOUT/,
  );
  assert.equal(calls, 2);
  assert.ok(Date.now() - startedAt < 1500);
});

test('GET text/json body is preserved with range headers after bounded read', async () => {
  const okFetch = (async () => new Response('{"a":1}', {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'content-range': '0-0/1' },
  })) as unknown as typeof fetch;
  const res = await supabaseBoundedFetch('https://example.invalid/rest/v1/x', { method: 'GET' }, okFetch, 100);
  assert.equal(res.headers.get('content-range'), '0-0/1');
  assert.deepEqual(await res.json(), { a: 1 });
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
