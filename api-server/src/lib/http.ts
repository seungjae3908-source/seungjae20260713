import { ProviderError } from './errors';

interface FetchOpts {
  provider: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

/**
 * 429 를 한 번 받은 공급자는 짧게 쉰다(cooldown).
 * 같은 공급자(예: google-news)에 반복 호출을 쏘아 429 를 증폭시키지 않도록,
 * 쿨다운 중에는 실제 요청을 보내지 않고 즉시 RATE_LIMITED 로 실패한다.
 */
const PROVIDER_RATE_LIMIT_COOLDOWN_MS = 60_000;
// Google News RSS 는 한 번 429 를 받으면 분 단위로 막히므로 더 길게 쉰다.
const PROVIDER_RATE_LIMIT_COOLDOWN_OVERRIDES_MS: Record<string, number> = {
  'google-news': 10 * 60_000,
};
const providerCooldownUntil = new Map<string, number>();

function providerCooldownMs(provider: string): number {
  return PROVIDER_RATE_LIMIT_COOLDOWN_OVERRIDES_MS[provider] ?? PROVIDER_RATE_LIMIT_COOLDOWN_MS;
}

function providerRateLimitErrorOrNull(provider: string): ProviderError | null {
  const until = providerCooldownUntil.get(provider);
  if (until === undefined) return null;
  if (Date.now() >= until) {
    providerCooldownUntil.delete(provider);
    return null;
  }
  return new ProviderError('RATE_LIMITED', provider);
}

function noteProviderRateLimited(provider: string): void {
  providerCooldownUntil.set(provider, Date.now() + providerCooldownMs(provider));
}

export function __resetProviderCooldownForTest(): void {
  providerCooldownUntil.clear();
}

export async function fetchJson<T = unknown>(
  url: string,
  opts: FetchOpts,
): Promise<T> {
  const cooling = providerRateLimitErrorOrNull(opts.provider);
  if (cooling) throw cooling;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), opts.timeoutMs ?? 10000);
  try {
    const res = await fetch(url, {
      headers: opts.headers,
      signal: controller.signal,
    });
    if (res.status === 429) {
      noteProviderRateLimited(opts.provider);
      throw new ProviderError('RATE_LIMITED', opts.provider);
    }
    if (!res.ok) {
      throw new ProviderError(
        'UPSTREAM_ERROR',
        opts.provider,
        `HTTP ${res.status}`,
      );
    }
    return (await res.json()) as T;
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    if (err instanceof Error && err.name === 'AbortError') {
      throw new ProviderError('UPSTREAM_ERROR', opts.provider, 'timeout');
    }
    throw new ProviderError(
      'UPSTREAM_ERROR',
      opts.provider,
      err instanceof Error ? err.message : 'network error',
    );
  } finally {
    clearTimeout(timeout);
  }
}

export async function fetchText(
  url: string,
  opts: FetchOpts,
): Promise<string> {
  const cooling = providerRateLimitErrorOrNull(opts.provider);
  if (cooling) throw cooling;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), opts.timeoutMs ?? 10000);
  try {
    const res = await fetch(url, {
      headers: opts.headers,
      signal: controller.signal,
    });
    if (res.status === 429) {
      noteProviderRateLimited(opts.provider);
      throw new ProviderError('RATE_LIMITED', opts.provider);
    }
    if (!res.ok) {
      throw new ProviderError(
        'UPSTREAM_ERROR',
        opts.provider,
        `HTTP ${res.status}`,
      );
    }
    return await res.text();
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    if (err instanceof Error && err.name === 'AbortError') {
      throw new ProviderError('UPSTREAM_ERROR', opts.provider, 'timeout');
    }
    throw new ProviderError(
      'UPSTREAM_ERROR',
      opts.provider,
      err instanceof Error ? err.message : 'network error',
    );
  } finally {
    clearTimeout(timeout);
  }
}

export async function fetchBuffer(
  url: string,
  opts: FetchOpts,
): Promise<Buffer> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), opts.timeoutMs ?? 20000);
  try {
    const res = await fetch(url, {
      headers: opts.headers,
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new ProviderError(
        'UPSTREAM_ERROR',
        opts.provider,
        `HTTP ${res.status}`,
      );
    }
    return Buffer.from(await res.arrayBuffer());
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    throw new ProviderError(
      'UPSTREAM_ERROR',
      opts.provider,
      err instanceof Error ? err.message : 'network error',
    );
  } finally {
    clearTimeout(timeout);
  }
}
