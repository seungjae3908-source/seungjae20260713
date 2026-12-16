// Supabase server-side client (api-server).
//
// Uses SUPABASE_URL + SUPABASE_ANON_KEY from the environment. The anon
// (publishable) key is safe to use server-side for operations permitted by
// Row Level Security. If a service-role key is added later (SUPABASE_SERVICE_ROLE_KEY,
// keep it in Secrets — never expose it to the frontend), it takes precedence so
// the server can bypass RLS for trusted admin operations.
//
// The client is created lazily and memoized; callers get an honest error when
// Supabase is not configured instead of a silently broken client.
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

let client: SupabaseClient | null = null;

// Bounded, retrying transport for Supabase reads. A pooled keep-alive socket
// that the remote side already closed can leave a GET hanging until the
// browser gives up (staging showed a single /api/auth/profile stalled for the
// full client deadline while neighbouring requests took <0.1s). Only
// idempotent GET/HEAD requests are bounded and retried once; writes are left
// untouched so a timeout can never duplicate a mutation.
const SUPABASE_READ_ATTEMPT_TIMEOUT_MS = 3_500;

export async function supabaseBoundedFetch(
	input: Parameters<typeof fetch>[0],
	init?: Parameters<typeof fetch>[1],
	fetchImpl: typeof fetch = fetch,
	attemptTimeoutMs: number = SUPABASE_READ_ATTEMPT_TIMEOUT_MS,
): Promise<Response> {
	const method = String(init?.method ?? (typeof input === 'object' && 'method' in input ? input.method : 'GET')).toUpperCase();
	if (method !== 'GET' && method !== 'HEAD') return fetchImpl(input, init);

	const callerSignal = init?.signal ?? undefined;
	let lastError: unknown;
	for (let attempt = 0; attempt < 2; attempt += 1) {
		if (callerSignal?.aborted) throw callerSignal.reason ?? new DOMException('Aborted', 'AbortError');
		const attemptSignal = AbortSignal.timeout(attemptTimeoutMs);
		const signal = callerSignal ? AbortSignal.any([callerSignal, attemptSignal]) : attemptSignal;
		const attemptStartedAt = Date.now();
		// 실제 fetch 프로미스와 본문 읽기(res.text)는 abort 신호를 받아도 정리되지 않는
		// 사례가 있어(실측: Yahoo 게이트와 같은 패턴, 자동매매 상태 읽기가 45초 상한까지
		// 매달림) 시도 시작 기준 남은 예산으로 반드시 깨어나도록 race 가드를 둔다.
		const attempt = Promise.resolve().then(() => fetchImpl(input, { ...init, signal }));
		attempt.catch(() => undefined);
		try {
			const res = await raceReadDeadline(attempt, attemptStartedAt, attemptTimeoutMs);
			const contentType = res.headers.get('content-type') ?? '';
			const noBody = res.status === 204 || res.status === 205 || res.status === 304 || method === 'HEAD';
			// PostgREST/JSON·텍스트 응답은 본문까지 예산 안에 읽어 새 Response 로 돌려준다.
			// 그래야 헤더만 오고 본문에서 멈추는 소켓도 같은 예산으로 재시도할 수 있다.
			if (noBody || !/json|text|xml|javascript/iu.test(contentType)) return res;
			const bodyPromise = res.text();
			bodyPromise.catch(() => undefined);
			const body = await raceReadDeadline(bodyPromise, attemptStartedAt, attemptTimeoutMs);
			const headers = new Headers(res.headers);
			headers.delete('content-encoding');
			headers.delete('content-length');
			headers.delete('transfer-encoding');
			return new Response(body, { status: res.status, statusText: res.statusText, headers });
		} catch (error) {
			if (callerSignal?.aborted) throw error;
			lastError = error;
		}
	}
	throw lastError;
}

function raceReadDeadline<T>(
	promise: Promise<T>,
	startedAt: number,
	timeoutMs: number,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const guard = new Promise<never>((_resolve, reject) => {
		const remaining = Math.max(1, startedAt + timeoutMs - Date.now());
		timer = setTimeout(() => reject(new Error('SUPABASE_READ_TIMEOUT')), remaining);
	});
	return Promise.race([promise, guard]).finally(() => {
		if (timer) clearTimeout(timer);
	});
}

function serverKey(): string | undefined {
	return process.env.SUPABASE_SECRET_KEY ?? process.env.SUPABASE_SERVICE_ROLE_KEY;
}

export function isSupabaseConfigured(): boolean {
	return Boolean(process.env.SUPABASE_URL) &&
		Boolean(serverKey() ?? process.env.SUPABASE_ANON_KEY);
}

// True when a secret (service) key is present — required for the RLS-locked
// tables (watchlist_items, market_cache) that have no anon policies.
export function hasSupabaseServerKey(): boolean {
	return Boolean(process.env.SUPABASE_URL) && Boolean(serverKey());
}

export function getSupabase(): SupabaseClient {
	if (client) return client;

	const url = process.env.SUPABASE_URL;
	const key = serverKey() ?? process.env.SUPABASE_ANON_KEY;

	if (!url || !key) {
		throw new Error(
			'Supabase is not configured: set SUPABASE_URL and SUPABASE_ANON_KEY (or SUPABASE_SERVICE_ROLE_KEY).',
		);
	}

	client = createClient(url, key, {
		global: { fetch: supabaseBoundedFetch },
		auth: {
			// Server context: no browser session persistence.
			persistSession: false,
			autoRefreshToken: false,
		},
	});

	return client;
}

export function getUserSupabase(accessToken: string): SupabaseClient {
	const url = process.env.SUPABASE_URL;
	const key = process.env.SUPABASE_ANON_KEY ?? serverKey();

	if (!url || !key || !accessToken) {
		throw new Error('User-scoped Supabase is not configured.');
	}

	return createClient(url, key, {
		global: {
			headers: { Authorization: `Bearer ${accessToken}` },
			fetch: supabaseBoundedFetch,
		},
		auth: {
			persistSession: false,
			autoRefreshToken: false,
		},
	});
}
