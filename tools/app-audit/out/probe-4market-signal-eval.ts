/**
 * P3-4MARKET-SIGNAL-EVAL — 읽기 전용 재집계 probe.
 *
 * 실제 자연 표본(스캐너 피드, auto-dev shadow trade 원장, 후보 스냅샷,
 * paper-forward 증거)을 읽어 4개 시장별로
 *   - 자연 표본 수
 *   - signal-eval에 필요한 데이터(진입가·손절가·목표가·확정 시각) 존재 여부
 *   - 평가 가능(evaluable) / 결측(MISSING) 분리
 * 를 집계한다. 어떤 파일도 쓰지 않으며, 평가하지 못한 표본을 WIN/LOSS/0으로
 * 바꾸지 않는다.
 *
 * 실행: npx --no-install tsx tools/app-audit/out/probe-4market-signal-eval.ts
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  directionPolicyOf,
  signalEvaluability,
  type SignalPerformanceMarket,
} from '../../../api-server/src/services/signal-performance-persistence.service';

const REPO = resolve(import.meta.dirname, '../../..');
const APP_STATE = '/opt/stock-app/ops/shadow-multi/state';

type Pseudo = Readonly<{
  source: string;
  market: SignalPerformanceMarket;
  direction: string | null;
  entryPrice: number | null;
  stopLoss: number | null;
  target1: number | null;
  timestamp: string | null;
  dataTimestamp: string | null;
}>;

const SCANNER_MARKET: Record<string, SignalPerformanceMarket> = {
  KR: 'KR_STOCK', US: 'US_STOCK', SPOT: 'CRYPTO_SPOT', FUTURE: 'CRYPTO_FUTURES',
};
const LEDGER_MARKET: Record<string, SignalPerformanceMarket> = {
  'kr-stock-1d': 'KR_STOCK', 'spot-upbit-4h': 'CRYPTO_SPOT', 'us-stock-1d': 'US_STOCK',
};

function readJson(path: string): any {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function readJsonl(path: string): any[] {
  return readFileSync(path, 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
}

function directionOfScanner(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (raw.includes('LONG')) return 'LONG';
  if (raw.includes('SHORT')) return 'SHORT';
  return null;
}

/** signalEvaluability가 요구하는 필드만 가진 최소 스냅샷. */
function evaluabilityOf(row: Pseudo) {
  return signalEvaluability({
    entryPrice: row.entryPrice,
    stopLoss: row.stopLoss,
    target1: row.target1,
    timestamp: row.timestamp,
    dataTimestamp: row.dataTimestamp,
  } as any);
}

const samples: Pseudo[] = [];

// 1) 실제 스캐너가 저장한 자연 신호 피드 (api-server/latest_scanner_signals.json)
const scannerPath = resolve(REPO, 'api-server/latest_scanner_signals.json');
let scannerSnapshots = 0;
if (existsSync(scannerPath)) {
  for (const record of readJson(scannerPath) as any[]) {
    scannerSnapshots += 1;
    for (const signal of record.signals ?? []) {
      const market = SCANNER_MARKET[String(signal.market)];
      if (!market) continue;
      samples.push({
        source: 'scanner_feed',
        market,
        direction: directionOfScanner(signal.direction),
        entryPrice: typeof signal.price === 'number' ? signal.price : null,
        stopLoss: null,
        target1: null,
        timestamp: typeof record.timestamp === 'string' ? record.timestamp : null,
        dataTimestamp: null,
      });
    }
  }
}

// 2) auto-dev shadow trade 원장 (운영 배포 디렉터리, 읽기 전용)
const ledgerFiles: { path: string; rows: number; exists: boolean }[] = [];
for (const [dir, market] of Object.entries(LEDGER_MARKET)) {
  const tradePath = `${APP_STATE}/${dir}/trades.jsonl`;
  const exists = existsSync(tradePath);
  let rows = 0;
  if (exists) {
    for (const trade of readJsonl(tradePath)) {
      rows += 1;
      samples.push({
        source: 'shadow_trade_ledger',
        market,
        direction: typeof trade.side === 'string' ? trade.side.toUpperCase() : null,
        entryPrice: null,
        stopLoss: null,
        target1: null,
        timestamp: typeof trade.at === 'string' ? trade.at : null,
        dataTimestamp: null,
      });
    }
  }
  ledgerFiles.push({ path: tradePath, rows, exists });
  const paperPath = `${APP_STATE}/${dir}/paper-ledger.jsonl`;
  if (existsSync(paperPath)) {
    for (const row of readJsonl(paperPath)) {
      samples.push({
        source: 'paper_ledger_shadow_only',
        market,
        direction: typeof row.pred === 'string' ? (row.pred === 'bullish' ? 'LONG' : 'SHORT') : null,
        entryPrice: null,
        stopLoss: null,
        target1: null,
        timestamp: typeof row.barAt === 'string' ? row.barAt : null,
        dataTimestamp: null,
      });
    }
  }
}

// 3) 스캐너 후보 스냅샷 (진입가·손절가는 있으나 목표가 없음)
const candidatesPath = resolve(REPO, 'api-server/candidates.json');
let candidateRows = 0;
if (existsSync(candidatesPath)) {
  const doc = readJson(candidatesPath);
  for (const signal of doc.signals ?? []) {
    candidateRows += 1;
    samples.push({
      source: 'scanner_candidates',
      market: 'CRYPTO_FUTURES',
      direction: typeof signal.side === 'string' ? signal.side.toUpperCase() : null,
      entryPrice: typeof signal.entry === 'number' ? signal.entry : null,
      stopLoss: typeof signal.stop === 'number' ? signal.stop : null,
      target1: null,
      timestamp: typeof doc.timestamp === 'string' ? doc.timestamp : null,
      dataTimestamp: null,
    });
  }
}

const MARKETS: readonly SignalPerformanceMarket[] = ['KR_STOCK', 'US_STOCK', 'CRYPTO_SPOT', 'CRYPTO_FUTURES'];
const NEGATIVE = new Set(['SELL', 'SHORT']);

const perMarket = MARKETS.map((market) => {
  const rows = samples.filter((row) => row.market === market);
  const evaluated = rows.map((row) => ({ row, ...evaluabilityOf(row) }));
  const reasons: Record<string, number> = {};
  for (const entry of evaluated) {
    if (entry.evaluable) continue;
    for (const reason of entry.reasons) reasons[reason] = (reasons[reason] ?? 0) + 1;
  }
  const policy = directionPolicyOf(market);
  const observed = [...new Set(rows.map((row) => row.direction).filter((value): value is string => value != null))].sort();
  return {
    market,
    directionPolicy: policy,
    naturalSignals: rows.length,
    bySource: Object.fromEntries(
      [...new Set(rows.map((row) => row.source))].sort().map((source) => [source, rows.filter((row) => row.source === source).length]),
    ),
    evaluableSignals: evaluated.filter((entry) => entry.evaluable).length,
    missingSignals: evaluated.filter((entry) => !entry.evaluable).length,
    missingReasons: reasons,
    observedDirections: observed,
    unsupportedDirectionSignals: policy === 'LONG_ONLY' ? rows.filter((row) => row.direction != null && NEGATIVE.has(row.direction)).length : 0,
  };
});

// paper-forward 증거(이미 집계된 실적 요약) — 표본 0/전방 아님을 그대로 보고
const paperForward = existsSync(resolve(REPO, 'market-prediction-lab/docs/research-loop/paper-forward'))
  ? Object.fromEntries(
      ['kr-stock-1d', 'us-stock-1d', 'spot-upbit-4h', 'crypto-futures-1h'].map((name) => {
        const doc = readJson(resolve(REPO, `market-prediction-lab/docs/research-loop/paper-forward/${name}.json`));
        return [name, { status: doc.status, ready: doc.ready, ledgerEntries: doc.ledger.entries, withNet: doc.ledger.withNet, blockers: doc.blockers }];
      }),
    )
  : null;

const totals = perMarket.reduce(
  (acc, row) => ({
    naturalSignals: acc.naturalSignals + row.naturalSignals,
    evaluableSignals: acc.evaluableSignals + row.evaluableSignals,
    missingSignals: acc.missingSignals + row.missingSignals,
    unsupportedDirectionSignals: acc.unsupportedDirectionSignals + row.unsupportedDirectionSignals,
  }),
  { naturalSignals: 0, evaluableSignals: 0, missingSignals: 0, unsupportedDirectionSignals: 0 },
);

const output = {
  probe: 'P3-4MARKET-SIGNAL-EVAL',
  generatedAtIso: new Date().toISOString(),
  readOnly: true,
  writesPerformed: 0,
  rule: 'signalEvaluability(entryPrice, stopLoss, target1, timestamp, dataTimestamp) — api-server/src/services/signal-performance-persistence.service.ts',
  sources: {
    scannerFeed: { path: scannerPath, snapshots: scannerSnapshots, used: existsSync(scannerPath) },
    shadowTradeLedgers: ledgerFiles,
    scannerCandidates: { path: candidatesPath, rows: candidateRows },
    paperForward,
    persistentPaperJournal: {
      status: 'NOT_ACCESSIBLE_WITHOUT_AUTH_SESSION',
      blocker: 'P1-AUTHENTICATED-READONLY-PROBE',
      note: 'GET /api/paper-journal/signal-performance 는 로그인 세션이 필요하다. 세션 없이 조회한 자연 표본은 0건이며 0건을 정상 표본으로 간주하지 않는다.',
    },
  },
  markets: perMarket,
  totals,
  verdict: {
    sampleSizeSufficient: perMarket.every((row) => row.naturalSignals >= 30),
    evaluableSampleSufficient: perMarket.every((row) => row.evaluableSignals >= 30),
    reason: '자연 표본은 충분하지만 평가에 필요한 손절가·목표가·확정 데이터 시각이 원천에 기록되지 않아 평가 가능 표본이 0이다. 표본 부족(INSUFFICIENT_SAMPLE)이 아니라 데이터 결측(MISSING)이며, 승률·손익은 산출·주장하지 않는다.',
    profitabilityClaimAllowed: false,
    executionAuthority: 'NONE',
  },
};

console.log(JSON.stringify(output, null, 2));
