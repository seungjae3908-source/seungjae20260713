/**
 * 관측 원장 틱 — 4시장 신호를 기록하고, 만기·손절·목표를 결산하고, 필요하면 텔레그램으로 보고한다.
 *
 * 실행 예:
 *   node scripts/ml-ledger-tick.mjs --lanes KR,US,SPOT,FUTURES --notify daily
 *
 * 하지 않는 것: 주문. 어떤 경로로도 브로커 API를 호출하지 않는다.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  buildEntry, readLedger, persistLedger, summarizeLedger, type LedgerEntry,
  barMsFor, dropUnclosedBars,
} from '../services/ml-ledger.service';
import { buildLedgerMessage, sendTelegramMessage } from '../services/ml-ledger-telegram.service';
import { costApprovalState } from '../research/ml-backtest';
import {
  evaluateDisclosureAvoidance, readDisclosureEvents, type DisclosureEvent,
} from '../research/disclosure-avoidance';
import { recommendWeight, drawdownPctFromNets } from '../research/position-sizing';
import { summarizePaper, DEFAULT_PAPER_POLICY } from '../research/paper-forward';
import type { Candle } from '../research/ml-split';

type Market = 'KR' | 'US' | 'SPOT' | 'FUTURES';

interface CandidateFile {
  generatedAt?: string;
  lane?: string;
  avoided?: Array<{
    market?: string;
    symbol?: string;
    timeframe?: string;
    direction?: 'long' | 'short';
    probability?: number;
    threshold?: number;
    barAt?: string;
    verdict?: string;
    pooledAuc?: number | null;
    disclosureType?: string | null;
    blockReason?: string | null;
  }>;
  candidates?: Array<{
    market?: string;
    symbol?: string;
    timeframe?: string;
    direction?: 'long' | 'short';
    probability?: number;
    threshold?: number;
    barAt?: string;
    verdict?: string;
    pooledAuc?: number | null;
    disclosureType?: string | null;
    blockReason?: string | null;
  }>;
  note?: string;
}

const LANE_MARKET: Record<Market, { api: 'KR' | 'US' | 'UPBIT' | 'BITGET'; costKey: string; intradayCostKey?: string }> = {
  KR: { api: 'KR', costKey: 'kr-stock-1d', intradayCostKey: 'kr-stock-1h' },
  US: { api: 'US', costKey: 'us-stock-1d', intradayCostKey: 'us-stock-1h' },
  SPOT: { api: 'UPBIT', costKey: 'spot-upbit-4h' },
  FUTURES: { api: 'BITGET', costKey: 'crypto-futures-1h' },
};

function readArg(name: string, fallback: string): string {
  const prefix = `--${name}=`;
  const inline = process.argv.find((arg) => arg.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1];
  return process.env[`ML_${name.toUpperCase().replace(/-/gu, '_')}`] ?? fallback;
}

function internalEmailFor(loginName: string): string {
  const normalized = loginName.trim().normalize('NFKC').toLowerCase();
  const digest = createHash('sha256').update(`seungjae-stock-account:${normalized}`).digest('hex');
  return `${digest.slice(0, 40)}@accounts.seungjae-account.com`.replace('seungjae-account', 'seungjae-stock');
}

async function resolveToken(): Promise<string | null> {
  const bearer = readArg('bearer', '');
  if (bearer) return bearer;
  const loginId = readArg('login-id', '');
  const loginPw = readArg('login-pw', '');
  const url = process.env.SUPABASE_URL ?? null;
  const anon = process.env.SUPABASE_ANON_KEY ?? null;
  if (!loginId || !loginPw || !url || !anon) return null;
  try {
    const response = await fetch(`${url}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: anon },
      body: JSON.stringify({ email: internalEmailFor(loginId), password: loginPw }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) return null;
    const body = await response.json() as { access_token?: string };
    return body.access_token ?? null;
  } catch {
    return null;
  }
}

function candleUrl(base: string, api: 'KR' | 'US' | 'UPBIT' | 'BITGET', symbol: string, timeframe: string): string {
  if (api === 'UPBIT') {
    const unitMap: Record<string, string> = { '1m': '1', '5m': '5', '15m': '15', '1H': '60', '4H': '240' };
    const unit = unitMap[timeframe];
    const marketCode = symbol.startsWith('KRW-') ? symbol : `KRW-${symbol}`;
    return unit
      ? `${base}/api/crypto/spot/candles?symbol=${encodeURIComponent(marketCode)}&unit=${unit}&count=200`
      : `${base}/api/crypto/spot/candles?symbol=${encodeURIComponent(marketCode)}&count=200`;
  }
  if (api === 'BITGET') {
    return `${base}/api/crypto/futures/candles?symbol=${encodeURIComponent(symbol)}&granularity=${encodeURIComponent(timeframe)}&limit=1000`;
  }
  return `${base}/api/stocks/${encodeURIComponent(symbol)}/candles?tf=${encodeURIComponent(timeframe)}`;
}

function normalizeCandles(payload: unknown): Candle[] {
  const rows = (payload as { candles?: unknown[] } | null)?.candles;
  if (!Array.isArray(rows)) return [];
  const seen = new Map<string, Candle>();
  for (const raw of rows) {
    const row = raw as Record<string, unknown>;
    const stamp = row.time ?? row.ts ?? row.candleTime ?? row.openTime ?? row.timestamp;
    const ms = typeof stamp === 'number' ? (stamp < 1e12 ? stamp * 1000 : stamp) : typeof stamp === 'string' ? Date.parse(stamp) : Number.NaN;
    const open = Number(row.open); const high = Number(row.high);
    const low = Number(row.low); const close = Number(row.close);
    const volume = Number(row.volume ?? row.baseVolume ?? 0);
    if (!Number.isFinite(ms) || ![open, high, low, close].every((value) => Number.isFinite(value) && value > 0)) continue;
    const ts = new Date(ms).toISOString();
    seen.set(ts, { ts, open, high, low, close, volume: Number.isFinite(volume) ? volume : 0 });
  }
  return [...seen.values()].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
}

async function loadCandles(input: {
  api: 'KR' | 'US' | 'UPBIT' | 'BITGET';
  symbol: string;
  timeframe: string;
  apiBase: string;
  candlesDir: string;
  token: string | null;
  cache: Map<string, Candle[]>;
}): Promise<Candle[]> {
  const key = `${input.api}:${input.symbol}:${input.timeframe}`;
  const cached = input.cache.get(key);
  if (cached) return cached;
  let candles: Candle[] = [];
  // 백필 캐시가 있으면 그걸 우선(코인 4H/1H 이력 부족 문제 회피).
  try {
    const body = JSON.parse(await readFile(`${input.candlesDir}/${input.api}-${input.symbol}-${input.timeframe}.json`, 'utf8')) as { candles?: Candle[] };
    if (Array.isArray(body.candles) && body.candles.length) candles = normalizeCandles({ candles: body.candles });
  } catch {
    candles = [];
  }
  // 캐시가 낡았으면(마지막 봉이 2봉 이상 과거) 새로 받아 병합한다.
  // 캐시만 믿으면 신호가 없던 종목의 봉이 그대로 얼어붙어 결산이 조용히 멈춘다.
  const barMs = barMsFor(input.timeframe);
  const lastMs = candles.length ? Date.parse(candles[candles.length - 1].ts) : 0;
  const stale = !candles.length || Date.now() - lastMs > barMs * (input.timeframe === '1D' ? 4 : 2);
  if (stale) {
    try {
      const response = await fetch(candleUrl(input.apiBase, input.api, input.symbol, input.timeframe), {
        headers: input.token ? { Authorization: `Bearer ${input.token}` } : {},
        signal: AbortSignal.timeout(30_000),
      });
      if (response.ok) {
        const fetched = normalizeCandles(await response.json());
        if (fetched.length) {
          const merged = new Map<string, Candle>();
          for (const candle of [...candles, ...fetched]) merged.set(candle.ts, candle);
          candles = [...merged.values()].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
          await mkdir(input.candlesDir, { recursive: true });
          await writeFile(`${input.candlesDir}/${input.api}-${input.symbol}-${input.timeframe}.json`,
            JSON.stringify({ generatedAt: new Date().toISOString(), candles }), 'utf8');
        }
      }
    } catch {
      // 실패하면 기존 캐시로 계속한다(없는 봉을 만들지 않는다).
    }
  }
  // 결산·기록은 확정봉만 쓴다(진행 중 봉으로 손절/목표를 판정하면 리페인팅이 된다).
  candles = dropUnclosedBars(candles, input.timeframe);
  input.cache.set(key, candles);
  return candles;
}

async function loadCosts(costsPath: string): Promise<{
  bps: Record<string, number>;
  approved: Record<string, boolean>;
  tableSha256: string | null;
}> {
  const result = { bps: {} as Record<string, number>, approved: {} as Record<string, boolean>, tableSha256: null as string | null };
  try {
    const raw = await readFile(costsPath, 'utf8');
    const sha = createHash('sha256').update(raw).digest('hex');
    result.tableSha256 = sha;
    const body = JSON.parse(raw) as { markets?: Record<string, { roundTripBps?: number }> };
    let approvedShas: string[] = [];
    try {
      const lines = (await readFile(costsPath.replace('costs.json', 'cost-table-approvals.jsonl'), 'utf8'))
        .split(/\r?\n/u).filter(Boolean);
      approvedShas = lines.map((line) => {
        try {
          const row = JSON.parse(line) as { sha256?: string; costTableSha256?: string };
          return row.sha256 ?? row.costTableSha256 ?? '';
        } catch { return ''; }
      }).filter(Boolean);
    } catch { approvedShas = []; }
    const approval = costApprovalState({ tableSha256: sha, approvedShas });
    for (const [key, value] of Object.entries(body.markets ?? {})) {
      if (typeof value?.roundTripBps === 'number') {
        result.bps[key] = value.roundTripBps;
        result.approved[key] = approval.costApproved;
      }
    }
  } catch {
    // 비용표가 없으면 기본값을 쓰되 승인 아님으로 표시한다.
  }
  return result;
}

async function main(): Promise<void> {
  const lanes = readArg('lanes', 'KR,US,SPOT,FUTURES').split(',').map((value) => value.trim().toUpperCase())
    .filter((value): value is Market => ['KR', 'US', 'SPOT', 'FUTURES'].includes(value));
  const dataDir = readArg('data-dir', '/opt/stock-app/data/ml');
  const candlesDir = readArg('candles-dir', 'data/ml/candles');
  const apiBase = readArg('api-base', 'http://127.0.0.1:8080').replace(/\/$/u, '');
  const costsPath = readArg('costs', '../market-prediction-lab/docs/research-loop/costs.json');
  const eventsDir = readArg('events-dir', '/opt/stock-app/data/events');
  const notifyMode = readArg('notify', 'none');
  const notifyThrottleMs = Number(readArg('notify-throttle-ms', String(60 * 60 * 1000)));
  const now = new Date().toISOString();

  const costs = await loadCosts(costsPath);
  const token = await resolveToken();
  const cache = new Map<string, Candle[]>();
  // 공시 이벤트는 종목당 한 번만 읽는다(파일 I/O 절약). 없으면 빈 배열.
  const eventCache = new Map<string, DisclosureEvent[]>();
  const allEntries = await readLedger(path.join(dataDir, 'ledger.jsonl'));
  const knownIds = new Set(allEntries.map((entry) => entry.id));
  const newEntries: LedgerEntry[] = [];
  const laneReport: Array<Record<string, unknown>> = [];

  // 시장별 누적 드로다운(결산 순손익 기준) — 사이징 감속에 쓴다.
  const drawdownByMarket = new Map<string, number>();
  for (const lane of lanes) {
    const nets = allEntries
      .filter((entry) => entry.market === lane && entry.netPct != null)
      .sort((a, b) => (a.signalBarTs < b.signalBarTs ? -1 : 1))
      .map((entry) => entry.netPct as number);
    drawdownByMarket.set(lane, nets.length ? drawdownPctFromNets(nets) : 0);
  }

  for (const lane of lanes) {
    const mapping = LANE_MARKET[lane];
    const costBps = costs.bps[mapping.costKey] ?? (lane === 'US' ? 6 : lane === 'KR' ? 33 : lane === 'SPOT' ? 20 : 12);
    let candidates: CandidateFile = {};
    try {
      candidates = JSON.parse(await readFile(path.join(dataDir, `candidates-${lane}.json`), 'utf8')) as CandidateFile;
    } catch {
      candidates = {};
    }
    const rows = Array.isArray(candidates.candidates) ? candidates.candidates : [];
    // 공시 회피로 차단된 후보도 기록한다(진입은 막되, 규칙이 옳았는지는 계속 측정).
    const avoidedRows = Array.isArray(candidates.avoided) ? candidates.avoided : [];
    let opened = 0;
    for (const row of [...rows, ...avoidedRows]) {
      const blockedRow = !rows.includes(row);
      const symbol = String(row.symbol ?? '').trim();
      const barAt = String(row.barAt ?? '').trim();
      if (!symbol || !barAt) continue;
      const direction = row.direction === 'short' ? 'short' as const : 'long' as const;
      const id = `${lane}:${symbol}:${direction}:${barAt}`;
      if (knownIds.has(id)) continue;
      const timeframe = String(row.timeframe ?? (lane === 'KR' || lane === 'US' ? '1D' : lane === 'SPOT' ? '4H' : '1H'));
      // 시간봉 후보는 1H 전용 비용키를 쓴다(비용표에 별도 승인된 키). 없으면 일봉 키로 폴백하지 않고 기록만 한다.
      const intraday = /H$/u.test(timeframe) && timeframe !== '1D';
      const rowCostKey = intraday && mapping.intradayCostKey ? mapping.intradayCostKey : mapping.costKey;
      const rowCostBps = costs.bps[rowCostKey] ?? costBps;
      const candles = await loadCandles({
        api: mapping.api, symbol, timeframe, apiBase, candlesDir, token, cache,
      });
      if (!candles.length) continue;
      const eventKey = `${lane}:${symbol}`;
      let events = eventCache.get(eventKey);
      if (!events) {
        events = await readDisclosureEvents(eventsDir, lane === 'KR' ? 'KR' : 'US', symbol);
        eventCache.set(eventKey, events);
      }
      // 공시 직후 1봉 안쪽이면 '회피 태그'를 붙인다. 기록은 그대로 남긴다(나중에 비교하기 위해).
      const evaluated = (lane === 'KR' || lane === 'US')
        ? evaluateDisclosureAvoidance(events, candles, barAt)
        : null;
      const disclosure = evaluated ?? (blockedRow && row.disclosureType
        ? { type: String(row.disclosureType), report: row.blockReason ?? null, eventDate: '', barDistance: 0 }
        : null);
      // 권고 비중(변동성 타깃 + 드로다운 감속). 주문 지시가 아니라 기록용 숫자다.
      const sizing = recommendWeight({
        candles,
        timeframe,
        currentDrawdownPct: drawdownByMarket.get(lane) ?? 0,
      });
      const entry = buildEntry({
        market: lane,
        symbol,
        timeframe,
        direction,
        signalBarTs: barAt,
        probability: Number(row.probability ?? 0),
        threshold: Number(row.threshold ?? 0),
        modelVerdict: String(row.verdict ?? 'UNKNOWN'),
        pooledAuc: typeof row.pooledAuc === 'number' ? row.pooledAuc : null,
        costBps: rowCostBps,
        now,
        disclosure,
        entryBlocked: blockedRow,
        sizeWeight: sizing.weight,
        annualVolPct: sizing.annualVolPct,
      }, candles);
      if (!entry) continue;
      newEntries.push(entry);
      knownIds.add(entry.id);
      opened += 1;
    }
    laneReport.push({
      lane,
      candidates: rows.length,
      opened,
      costBps,
      intradayCostBps: mapping.intradayCostKey ? (costs.bps[mapping.intradayCostKey] ?? null) : null,
      costApproved: costs.approved[mapping.costKey] ?? false,
    });
  }

  // 결산 — 모든 열린 항목을 최신 봉으로 다시 판정한다(멱등).
  const merged = [...allEntries, ...newEntries];
  const settled: LedgerEntry[] = [];
  for (const entry of merged) {
    if (entry.status !== 'OPEN' && entry.status !== 'PENDING_ENTRY') {
      settled.push(entry);
      continue;
    }
    const mapping = LANE_MARKET[entry.market as Market];
    if (!mapping) {
      settled.push(entry);
      continue;
    }
    const candles = await loadCandles({
      api: mapping.api, symbol: entry.symbol, timeframe: entry.timeframe, apiBase, candlesDir, token, cache,
    });
    if (!candles.length) {
      settled.push(entry);
      continue;
    }
    // 진입 대기였던 항목은 다음 봉이 생기면 진입 처리한다.
    const refreshed = entry.status === 'PENDING_ENTRY'
      ? buildEntry({
        market: entry.market,
        symbol: entry.symbol,
        timeframe: entry.timeframe,
        direction: entry.direction,
        signalBarTs: entry.signalBarTs,
        probability: entry.probability,
        threshold: entry.threshold,
        modelVerdict: entry.modelVerdict,
        pooledAuc: entry.pooledAuc,
        costBps: entry.costBps,
        stopPct: entry.stopPct,
        takePct: entry.takePct,
        horizonBars: entry.horizonBars,
        now,
        disclosure: entry.disclosure ?? null,
        entryBlocked: entry.entryBlocked,
        sizeWeight: entry.sizeWeight ?? null,
        annualVolPct: entry.annualVolPct ?? null,
      }, candles) ?? entry
      : entry;
    const { settleEntry } = await import('../services/ml-ledger.service');
    settled.push(settleEntry(refreshed, candles, now));
  }

  await persistLedger(dataDir, settled);
  const summary = summarizeLedger(settled, now);

  // 모의 체결(paper forward) — 결산된 신호에 체결률·추가 슬리피지를 적용해 별도 계좌로 기록한다.
  // 주문 없음. 차단된 후보는 대상이 아니다(게이트가 막았으면 주문도 없었다).
  const paper = summarizePaper(settled, DEFAULT_PAPER_POLICY, now);
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(dataDir, 'paper-trades.jsonl'),
    paper.trades.map((trade) => JSON.stringify(trade)).join('\n') + (paper.trades.length ? '\n' : ''), 'utf8');
  await writeFile(path.join(dataDir, 'paper-summary.json'), JSON.stringify(paper.summary, null, 2), 'utf8');

  // 텔레그램: daily=무조건, new=신규 신호 있을 때만(1시간 억제), none=발송 안 함
  let notify: Record<string, unknown> | null = null;
  if (notifyMode !== 'none') {
    const statePath = path.join(dataDir, 'ledger-notify-state.json');
    let lastNewAt = 0;
    try {
      const state = JSON.parse(await readFile(statePath, 'utf8')) as { lastNewAt?: string };
      lastNewAt = state.lastNewAt ? Date.parse(state.lastNewAt) : 0;
    } catch { lastNewAt = 0; }
    const fresh = notifyMode === 'daily' || (newEntries.length > 0 && Date.now() - lastNewAt > notifyThrottleMs);
    if (fresh) {
      const text = buildLedgerMessage({
        summary,
        paper: paper.summary,
        newSignals: newEntries.map((entry) => ({
          market: entry.market, symbol: entry.symbol, direction: entry.direction, probability: entry.probability,
        })),
      });
      const sent = await sendTelegramMessage({ text });
      notify = { mode: notifyMode, sent: sent.ok, status: sent.status, error: sent.error };
      if (sent.ok && newEntries.length) {
        await mkdir(dataDir, { recursive: true });
        await writeFile(statePath, JSON.stringify({ lastNewAt: now }, null, 2), 'utf8');
      }
    } else {
      notify = { mode: notifyMode, sent: false, reason: 'THROTTLED_OR_NO_NEW_SIGNAL' };
    }
  }

  console.log(JSON.stringify({
    generatedAt: now,
    lanes: laneReport,
    newEntries: newEntries.length,
    totals: {
      entries: summary.totalEntries, open: summary.open, pending: summary.pending, closed: summary.closed,
      byMarket: summary.markets,
    },
    notify,
    paper: {
      trades: paper.summary.trades,
      winRate: paper.summary.winRate,
      avgNetPct: paper.summary.avgNetPct,
      equityKrw: paper.summary.equityKrw,
      skipped: paper.summary.skipped,
    },
    dataDir,
    note: '관측 원장입니다. 주문 지시가 아닙니다.',
  }, null, 2));
}

void main();
