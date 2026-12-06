/**
 * P3-SIGNAL-EVAL-SAMPLE-PRODUCER — 읽기 전용 재집계 probe.
 *
 * 실제 스캐너 산출물(/root/futures_scan_latest.json)을 새 브리지 매핑으로 변환해
 * "손절가·목표가·확정 봉 시각이 보존되면 signal-eval 표본이 평가 가능해지는가"를
 * 측정한다. 동시에 현재 candidates.json(구 브리지 산출물)의 증거 결측도 대조한다.
 * 어떤 파일도 쓰지 않는다.
 *
 * 실행: npx --no-install tsx tools/app-audit/out/probe-signal-eval-producer.ts
 */
import { existsSync, readFileSync } from 'node:fs';
import {
  naturalSampleEvidence,
  toBridgePayload,
} from '../../../api-server/src/lib/scanner-bridge-signal.mjs';
import { signalEvaluability } from '../../../api-server/src/services/signal-performance-persistence.service';

const SCAN_PATH = '/root/futures_scan_latest.json';
const HISTORY_PATH = '/root/signals_history.jsonl';
const CANDIDATES_PATH = '/root/seungjae20260713/api-server/candidates.json';

function readJson(path: string): any {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

function readJsonl(path: string): any[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
}

const scan = readJson(SCAN_PATH);
const bridgePayload = scan ? toBridgePayload(scan, Date.now()) : null;
const candidates = readJson(CANDIDATES_PATH);

type Row = {
  symbol: string;
  side: string | null;
  entryPrice: number | null;
  stopLoss: number | null;
  target1: number | null;
  dataTimestamp: string | null;
  missing: string[];
  evaluable: boolean;
};

function evaluateSignals(rows: readonly any[], scannedAt: string | null): Row[] {
  return rows.map((row) => {
    // 브리지 신호(정규화됨)와 스캐너 후보(원값) 모두 같은 규칙으로 판정한다.
    const evidence = naturalSampleEvidence(
      {
        signal: row.side ?? row.signal ?? '',
        entryRef: row.entry ?? row.entryRef,
        stopRef: row.stop ?? row.stopRef,
        targetRef: row.target ?? row.targetRef,
        barTs: row.dataTimestamp ? Date.parse(row.dataTimestamp) : row.barTs,
        lastBarTs: row.dataTimestamp ? Date.parse(row.dataTimestamp) : row.lastBarTs,
      },
      scannedAt,
    );
    const rule = signalEvaluability({
      entryPrice: evidence.entryPrice,
      stopLoss: evidence.stopLoss,
      target1: evidence.target1,
      timestamp: evidence.signalTimestamp,
      dataTimestamp: evidence.dataTimestamp,
    } as any);
    return {
      symbol: String(row.symbol ?? ''),
      side: evidence.side,
      entryPrice: evidence.entryPrice,
      stopLoss: evidence.stopLoss,
      target1: evidence.target1,
      dataTimestamp: evidence.dataTimestamp,
      missing: [...rule.reasons],
      evaluable: rule.evaluable,
    };
  });
}

const afterRows: Row[] = scan ? evaluateSignals(scan.candidates ?? [], scan.scannedAt ?? null) : [];
const currentRows: Row[] = candidates ? evaluateSignals(candidates.signals ?? [], scan?.scannedAt ?? null) : [];

const summarize = (rows: Row[]) => ({
  natural: rows.length,
  evaluable: rows.filter((row) => row.evaluable).length,
  missing: rows.filter((row) => !row.evaluable).length,
  missingReasons: rows.reduce<Record<string, number>>((acc, row) => {
    for (const reason of row.missing) acc[reason] = (acc[reason] ?? 0) + 1;
    return acc;
  }, {}),
});

// 실제 스캐너 이력(자연 표본 원천) — 사이클별 후보를 (symbol, barTs, signal)로 중복 제거.
const history = readJsonl(HISTORY_PATH).filter((row) => Array.isArray(row.candidates));
const seen = new Set<string>();
const uniqueCandidates: Array<{ candidate: any; scannedAt: string | null }> = [];
for (const cycle of history) {
  for (const candidate of cycle.candidates) {
    const key = `${candidate.symbol}:${candidate.barTs}:${candidate.signal}`;
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueCandidates.push({ candidate, scannedAt: typeof cycle.scannedAt === 'string' ? cycle.scannedAt : null });
  }
}
const historyAfter: Row[] = uniqueCandidates.map(({ candidate, scannedAt }) => {
  const evidence = naturalSampleEvidence(candidate, scannedAt);
  const rule = signalEvaluability({
    entryPrice: evidence.entryPrice, stopLoss: evidence.stopLoss, target1: evidence.target1,
    timestamp: evidence.signalTimestamp, dataTimestamp: evidence.dataTimestamp,
  } as any);
  return {
    symbol: String(candidate.symbol ?? ''), side: evidence.side,
    entryPrice: evidence.entryPrice, stopLoss: evidence.stopLoss, target1: evidence.target1,
    dataTimestamp: evidence.dataTimestamp, missing: [...rule.reasons], evaluable: rule.evaluable,
  };
});
// 구 브리지가 하던 것처럼 target/barTs를 버린 표본 — 같은 규칙으로 평가하면 전부 MISSING이 된다.
const historyBefore: Row[] = historyAfter.map((row) => {
  const stripped = {
    ...row,
    target1: null,
    dataTimestamp: null,
    missing: [...row.missing, 'TARGET1_MISSING', 'DATA_TIMESTAMP_INVALID'],
    evaluable: false,
  };
  return stripped;
});

console.log(JSON.stringify({
  probe: 'P3-SIGNAL-EVAL-SAMPLE-PRODUCER',
  generatedAtIso: new Date().toISOString(),
  readOnly: true,
  writesPerformed: 0,
  sources: {
    scannerOutput: { path: SCAN_PATH, exists: existsSync(SCAN_PATH), scannedAt: scan?.scannedAt ?? null, scannedCount: scan?.scannedCount ?? null, candidates: (scan?.candidates ?? []).length },
    currentBridgeOutput: { path: CANDIDATES_PATH, exists: existsSync(CANDIDATES_PATH), status: candidates?.status ?? null, signals: (candidates?.signals ?? []).length },
  },
  beforeFixCurrentBridge: { summary: summarize(currentRows), rows: currentRows },
  afterFixScannerEvidence: { summary: summarize(afterRows), rows: afterRows },
  history: {
    path: HISTORY_PATH,
    cycles: history.length,
    uniqueCandidates: uniqueCandidates.length,
    beforeFixBridgeView: summarize(historyBefore),
    afterFixScannerEvidence: summarize(historyAfter),
    sampleRows: historyAfter.slice(-3),
  },
  bridgePayloadPreview: bridgePayload ? { status: bridgePayload.status, scanAt: bridgePayload.scanAt, signals: bridgePayload.signals.length } : null,
  notes: [
    '브리지 프로세스(bridge-sync, PM2 online)는 수정 전 코드로 실행 중이다. 파일 수정은 다음 자연 재시작부터 적용되며, 이번 라운드에서는 PM2 재시작을 하지 않았다.',
    '스캐너 피드(latest_scanner_signals.json)는 보호 대상 실시간 검색기(/root/watch_*_signals.mjs)가 생산하므로 이번 라운드에서 변경하지 않았다. 해당 피드는 여전히 손절가·목표가를 담지 않는다(MISSING 유지).',
  ],
  executionAuthority: 'NONE',
}, null, 2));
