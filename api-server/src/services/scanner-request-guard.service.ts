export type ScannerGuardErrorCode =
  | 'SCAN_DUPLICATE_REQUEST'
  | 'SCAN_CONCURRENCY_LIMIT'
  | 'SCAN_RATE_LIMITED';

export class ScannerRequestGuardError extends Error {
  constructor(
    readonly code: ScannerGuardErrorCode,
    readonly status: 409 | 429,
    readonly retryAfterSeconds: number,
  ) {
    super(code);
    this.name = 'ScannerRequestGuardError';
  }
}

type MemberState = {
  windowStartedAt: number;
  requestCount: number;
  activeCount: number;
  activeKeys: Set<string>;
  activeSince: Map<string, number>;
  lastSeenAt: number;
};

export type ScannerRequestGuardOptions = {
  windowMs?: number;
  maxRequestsPerWindow?: number;
  maxConcurrentPerMember?: number;
  stateTtlMs?: number;
  /** 활성 요청이 이 시간을 넘기면 응답이 끝나지 않았어도 잠금을 자동 해제한다(교착 방지). */
  maxLeaseMs?: number;
  now?: () => number;
};

export type ScannerRequestLease = {
  release(): void;
};

export class ScannerRequestGuard {
  private readonly states = new Map<string, MemberState>();
  private readonly windowMs: number;
  private readonly maxRequestsPerWindow: number;
  private readonly maxConcurrentPerMember: number;
  private readonly stateTtlMs: number;
  private readonly maxLeaseMs: number;
  private readonly now: () => number;

  constructor(options: ScannerRequestGuardOptions = {}) {
    this.windowMs = options.windowMs ?? 60_000;
    // 4시장 × 스윙/단타를 연달아 눌러 보는 정상 탐색(8~12회)에서 429가 뜨지 않도록
    // 분당 24회로 둔다. 동시 요청 2건 제한과 공급자 요청 게이트가 실제 부하는 막는다.
    this.maxRequestsPerWindow = options.maxRequestsPerWindow ?? 24;
    this.maxConcurrentPerMember = options.maxConcurrentPerMember ?? 2;
    this.stateTtlMs = options.stateTtlMs ?? 10 * 60_000;
    this.maxLeaseMs = options.maxLeaseMs ?? 3 * 60_000;
    this.now = options.now ?? Date.now;
  }

  acquire(memberId: string, requestKey: string): ScannerRequestLease {
    const normalizedMemberId = memberId.trim();
    const normalizedKey = requestKey.trim();
    if (!normalizedMemberId || !normalizedKey) {
      throw new ScannerRequestGuardError('SCAN_RATE_LIMITED', 429, 60);
    }

    const now = this.now();
    this.prune(now);
    let state = this.states.get(normalizedMemberId);
    if (!state) {
      state = {
        windowStartedAt: now,
        requestCount: 0,
        activeCount: 0,
        activeKeys: new Set<string>(),
        activeSince: new Map<string, number>(),
        lastSeenAt: now,
      };
      this.states.set(normalizedMemberId, state);
    }

    if (now - state.windowStartedAt >= this.windowMs) {
      state.windowStartedAt = now;
      state.requestCount = 0;
    }
    state.lastSeenAt = now;
    this.pruneActive(state, now);

    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((state.windowStartedAt + this.windowMs - now) / 1_000),
    );
    if (state.requestCount >= this.maxRequestsPerWindow) {
      throw new ScannerRequestGuardError(
        'SCAN_RATE_LIMITED',
        429,
        retryAfterSeconds,
      );
    }
    if (state.activeKeys.has(normalizedKey)) {
      throw new ScannerRequestGuardError('SCAN_DUPLICATE_REQUEST', 409, 1);
    }
    if (state.activeCount >= this.maxConcurrentPerMember) {
      throw new ScannerRequestGuardError('SCAN_CONCURRENCY_LIMIT', 429, 2);
    }

    state.requestCount += 1;
    state.activeCount += 1;
    state.activeKeys.add(normalizedKey);
    state.activeSince.set(normalizedKey, now);
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        const current = this.states.get(normalizedMemberId);
        if (!current) return;
        current.activeKeys.delete(normalizedKey);
        current.activeSince.delete(normalizedKey);
        current.activeCount = current.activeKeys.size;
        current.lastSeenAt = this.now();
      },
    };
  }

  reset(): void {
    this.states.clear();
  }

  private prune(now: number): void {
    for (const [memberId, state] of this.states) {
      this.pruneActive(state, now);
      if (state.activeCount === 0 && now - state.lastSeenAt > this.stateTtlMs) {
        this.states.delete(memberId);
      }
    }
  }

  /** 응답이 비정상 종료돼 release()가 빠진 요청도 maxLeaseMs가 지나면 잠금에서 내린다. */
  private pruneActive(state: MemberState, now: number): void {
    if (state.activeCount === 0 && state.activeSince.size === 0) return;
    let changed = false;
    for (const [key, startedAt] of state.activeSince) {
      if (now - startedAt > this.maxLeaseMs) {
        state.activeSince.delete(key);
        state.activeKeys.delete(key);
        changed = true;
      }
    }
    if (changed || state.activeCount !== state.activeKeys.size) {
      state.activeCount = state.activeKeys.size;
    }
  }
}

export const scannerRequestGuard = new ScannerRequestGuard();
