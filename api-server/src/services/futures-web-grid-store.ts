/**
 * 코인선물 거미줄 엔진 저장소 — 파일 기반 테이블.
 *
 * 테이블(각각 JSON 파일): paper_positions / live_positions / paper_trades / live_trades /
 * risk_state / spider_grid_state. 이 서버에는 별도 SQL DB가 없어 기존 학습 산출물과 같은
 * `/opt/stock-app/data` 아래 JSON으로 원자적(tmp → rename) 저장한다.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { GridPosition, WebGridRiskState, WebGridType } from './futures-web-grid-engine';

export type WebGridTableName =
  | 'paper_positions'
  | 'live_positions'
  | 'paper_trades'
  | 'live_trades'
  | 'risk_state'
  | 'spider_grid_state'
  | 'engine_state'
  | 'engine_config'
  | 'session_state'
  | 'manual_trades'
  | 'manual_positions'
  | 'session_history';

/**
 * 환경설정의 코인선물 투입자본(원)을 환율로 환산해 엔진 운용자본(USDT)으로 연결한 값.
 * 환율을 못 읽으면 capitalUsdt 는 null 로 두고 지어내지 않는다.
 */
export type WebGridEngineConfig = {
  capitalKrw: number | null;
  capitalUsdt: number | null;
  fxRate: number | null;
  fxSource: string | null;
  updatedAt: string | null;
  /** 환경설정에서 입력한 코인선물 배율(레버리지). 없으면 env/기본값을 따른다. */
  leverage?: number | null;
  /** 환경설정에서 입력한 익절·손절(증거금 기준 %, 배율 반영). 없으면 env/기본값을 따른다. */
  tpMarginPct?: number | null;
  slMarginPct?: number | null;
};

export type WebGridEngineState = {
  /** true면 신규 진입·추가 칸 정지(기존 포지션 익절/손절/시간청산은 계속 동작) */
  paused: boolean;
  pausedAt: string | null;
  /** 긴급정지 시각 — 해제(pause=false) 전까지 진입 금지 */
  emergencyStoppedAt: string | null;
  emergencyReason: string | null;
};

export type WebGridTrade = {
  id: string;
  at: string;
  mode: 'paper' | 'live';
  symbol: string;
  side: 'long' | 'short';
  action: 'open' | 'add' | 'close';
  price: number;
  quantity: number;
  marginUsdt: number;
  leverage: number;
  slot: number;
  reason: string | null;
  pnlUsdt: number | null;
  /** 그리드 유형(상승형 up / 횡보형 sideways / 하락형 down) */
  gridType?: WebGridType | null;
};

export type SpiderGridStateRow = {
  mode: 'paper' | 'live';
  symbol: string;
  slots: number;
  maxSlots: number;
  averageEntryPrice: number | null;
  lastEntryAt: string | null;
  updatedAt: string;
};

export type WebGridRiskTables = {
  paper: WebGridRiskState;
  live: WebGridRiskState;
};

const MAX_HISTORY = 500;

export function webGridDataDir(): string {
  return process.env.FUTURES_WEB_GRID_DIR?.trim() || '/opt/stock-app/data/futures-web-grid';
}

function tablePath(dir: string, name: WebGridTableName): string {
  return path.join(dir, `${name}.json`);
}

export function readWebGridTable<T>(name: WebGridTableName, fallback: T, dir = webGridDataDir()): T {
  try {
    const raw = readFileSync(tablePath(dir, name), 'utf8');
    const parsed = JSON.parse(raw) as T;
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

export function writeWebGridTable<T>(name: WebGridTableName, value: T, dir = webGridDataDir()): void {
  mkdirSync(dir, { recursive: true });
  const target = tablePath(dir, name);
  const tmp = `${target}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  renameSync(tmp, target);
}

export function readPositions(mode: 'paper' | 'live', dir = webGridDataDir()): GridPosition[] {
  const table: WebGridTableName = mode === 'paper' ? 'paper_positions' : 'live_positions';
  const rows = readWebGridTable<GridPosition[]>(table, [], dir);
  return Array.isArray(rows) ? rows : [];
}

export function writePositions(mode: 'paper' | 'live', rows: GridPosition[], dir = webGridDataDir()): void {
  const table: WebGridTableName = mode === 'paper' ? 'paper_positions' : 'live_positions';
  const open = rows.filter((row) => row.status === 'open');
  const closed = rows.filter((row) => row.status !== 'open').slice(-MAX_HISTORY);
  writeWebGridTable(table, [...closed, ...open], dir);
}

export function readTrades(mode: 'paper' | 'live', dir = webGridDataDir()): WebGridTrade[] {
  const table: WebGridTableName = mode === 'paper' ? 'paper_trades' : 'live_trades';
  const rows = readWebGridTable<WebGridTrade[]>(table, [], dir);
  return Array.isArray(rows) ? rows : [];
}

export function appendTrade(trade: WebGridTrade, dir = webGridDataDir()): void {
  const mode = trade.mode;
  const table: WebGridTableName = mode === 'paper' ? 'paper_trades' : 'live_trades';
  const rows = readTrades(mode, dir);
  rows.push(trade);
  writeWebGridTable(table, rows.slice(-MAX_HISTORY * 4), dir);
}

export function readRiskTables(dir = webGridDataDir()): WebGridRiskTables | null {
  const rows = readWebGridTable<WebGridRiskTables | null>('risk_state', null, dir);
  if (!rows || typeof rows !== 'object' || !rows.paper || !rows.live) return null;
  return rows;
}

export function writeRiskTables(tables: WebGridRiskTables, dir = webGridDataDir()): void {
  writeWebGridTable('risk_state', tables, dir);
}

export function readSpiderGridState(dir = webGridDataDir()): SpiderGridStateRow[] {
  const rows = readWebGridTable<SpiderGridStateRow[]>('spider_grid_state', [], dir);
  return Array.isArray(rows) ? rows : [];
}

export function writeSpiderGridState(rows: SpiderGridStateRow[], dir = webGridDataDir()): void {
  writeWebGridTable('spider_grid_state', rows.slice(-200), dir);
}

export function readEngineState(dir = webGridDataDir()): WebGridEngineState {
  const row = readWebGridTable<WebGridEngineState | null>('engine_state', null, dir);
  if (!row || typeof row !== 'object') {
    return { paused: false, pausedAt: null, emergencyStoppedAt: null, emergencyReason: null };
  }
  return {
    paused: Boolean(row.paused || row.emergencyStoppedAt),
    pausedAt: typeof row.pausedAt === 'string' ? row.pausedAt : null,
    emergencyStoppedAt: typeof row.emergencyStoppedAt === 'string' ? row.emergencyStoppedAt : null,
    emergencyReason: typeof row.emergencyReason === 'string' ? row.emergencyReason : null,
  };
}

export function writeEngineState(state: WebGridEngineState, dir = webGridDataDir()): void {
  writeWebGridTable('engine_state', state, dir);
}

export function readEngineConfig(dir = webGridDataDir()): WebGridEngineConfig {
  const row = readWebGridTable<WebGridEngineConfig | null>('engine_config', null, dir);
  if (!row || typeof row !== 'object') {
    return { capitalKrw: null, capitalUsdt: null, fxRate: null, fxSource: null, updatedAt: null, leverage: null };
  }
  const finite = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
  return {
    capitalKrw: finite(row.capitalKrw),
    capitalUsdt: finite(row.capitalUsdt),
    fxRate: finite(row.fxRate),
    fxSource: typeof row.fxSource === 'string' ? row.fxSource : null,
    updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : null,
    leverage: finite(row.leverage),
    tpMarginPct: finite(row.tpMarginPct),
    slMarginPct: finite(row.slMarginPct),
  };
}

export function writeEngineConfig(config: WebGridEngineConfig, dir = webGridDataDir()): void {
  writeWebGridTable('engine_config', config, dir);
}

/**
 * 세션 리셋 시각 — 자동매매를 정지하면 그 시각을 기록한다.
 * 다시 시작하면 대시보드 지표와 차트 마커는 이 시각 이후 기록만 보여준다(리셋).
 */
export type WebGridSessionState = { resetAt: string | null };

export function readSessionState(dir = webGridDataDir()): WebGridSessionState {
  const row = readWebGridTable<WebGridSessionState | null>('session_state', null, dir);
  return { resetAt: row && typeof row.resetAt === 'string' ? row.resetAt : null };
}

export function writeSessionState(state: WebGridSessionState, dir = webGridDataDir()): void {
  writeWebGridTable('session_state', state, dir);
}

/**
 * 회차(자동매매 시작~정지) 이력 — 시작·정지 때마다 한 회차씩 남긴다.
 * 정지 시 session_state.resetAt 으로 이전 내역을 지우던 문제를 없애고,
 * 매매일지 '전체'에서 회차별 내역을 계속 볼 수 있게 한다(대표 지시 2026-12-19).
 */
export type WebGridSessionRound = {
  id: string;
  startedAt: string;
  endedAt: string | null;
  stopReason: string | null;
};

export function readSessionHistory(dir = webGridDataDir()): WebGridSessionRound[] {
  const rows = readWebGridTable<WebGridSessionRound[]>('session_history', [], dir);
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((row) => row && typeof row.startedAt === 'string' && Number.isFinite(Date.parse(row.startedAt)))
    .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
}

export function writeSessionHistory(rows: WebGridSessionRound[], dir = webGridDataDir()): void {
  writeWebGridTable('session_history', rows, dir);
}

/** 자동매매 시작 — 열린 회차가 없으면 새 회차를 연다(이미 열려 있으면 그대로 둔다). */
export function startSessionRound(at: string, dir = webGridDataDir()): WebGridSessionRound[] {
  const rows = readSessionHistory(dir);
  const last = rows[rows.length - 1];
  if (last && last.endedAt == null) return rows;
  rows.push({ id: `round-${rows.length + 1}-${Date.parse(at) || Date.now()}`, startedAt: at, endedAt: null, stopReason: null });
  writeSessionHistory(rows, dir);
  return rows;
}

/** 자동매매 정지/긴급정지 — 열린 회차가 있으면 그 시각으로 닫는다(없으면 아무것도 하지 않는다). */
export function endSessionRound(at: string, reason: string | null, dir = webGridDataDir()): WebGridSessionRound[] {
  const rows = readSessionHistory(dir);
  const last = rows[rows.length - 1];
  if (!last || last.endedAt != null) return rows;
  last.endedAt = at;
  last.stopReason = reason;
  writeSessionHistory(rows, dir);
  return rows;
}

/**
 * 트레이딩 탭 수동 주문(롱 매수·숏 매도·청산) 기록.
 * 거미줄 엔진 원장과 분리해 저장한다(수동 주문이 엔진 리스크 계산을 바꾸지 않는다).
 */
export type WebGridManualTrade = {
  id: string;
  at: string;
  mode: 'paper' | 'live';
  symbol: string;
  side: 'long' | 'short';
  action: 'open' | 'close';
  price: number;
  quantity: number;
  marginUsdt: number;
  leverage: number;
  reason: string;
  pnlUsdt: number | null;
};

export type WebGridManualPosition = {
  id: string;
  mode: 'paper' | 'live';
  symbol: string;
  side: 'long' | 'short';
  entryPrice: number;
  quantity: number;
  marginUsdt: number;
  leverage: number;
  openedAt: string;
  status: 'open' | 'closed';
  closedAt?: string | null;
  closePrice?: number | null;
  pnlUsdt?: number | null;
};

export function readManualTrades(dir = webGridDataDir()): WebGridManualTrade[] {
  const rows = readWebGridTable<WebGridManualTrade[]>('manual_trades', [], dir);
  return Array.isArray(rows) ? rows : [];
}

export function appendManualTrade(trade: WebGridManualTrade, dir = webGridDataDir()): void {
  const rows = readManualTrades(dir);
  rows.push(trade);
  writeWebGridTable('manual_trades', rows.slice(-MAX_HISTORY * 4), dir);
}

export function readManualPositions(dir = webGridDataDir()): WebGridManualPosition[] {
  const rows = readWebGridTable<WebGridManualPosition[]>('manual_positions', [], dir);
  return Array.isArray(rows) ? rows : [];
}

export function writeManualPositions(rows: WebGridManualPosition[], dir = webGridDataDir()): void {
  const open = rows.filter((row) => row.status === 'open');
  const closed = rows.filter((row) => row.status !== 'open').slice(-MAX_HISTORY);
  writeWebGridTable('manual_positions', [...closed, ...open], dir);
}
