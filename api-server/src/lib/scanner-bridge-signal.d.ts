declare module '*scanner-bridge-signal.mjs' {
  export function toBridgeSignal(candidate: unknown): {
    symbol: unknown; side: 'LONG' | 'SHORT'; entry: number | null; stop: number | null;
    target: number | null; targetPct: number | null; stopDistPct: number | null;
    barTime: string | null; dataTimestamp: string | null; grade: string | null;
    score: number | null; reason: string;
  } | null;
  export function naturalSampleEvidence(candidate: unknown, scannedAtIso: string | null): Readonly<{
    side: 'LONG' | 'SHORT' | null;
    entryPrice: number | null; stopLoss: number | null; target1: number | null;
    signalTimestamp: string | null; dataTimestamp: string | null;
    missing: readonly string[]; evaluable: boolean;
  }>;
  export function toBridgePayload(scan: unknown, nowMs?: number): {
    timestamp: string; regime: null; leverage: 1; source: string; status: 'NO_SCAN' | 'STALE_SCAN' | 'NO_SIGNAL' | 'SIGNALS';
    reason?: string; scanAt?: string; scannedCount?: number | null; signals: unknown[];
  };
}
