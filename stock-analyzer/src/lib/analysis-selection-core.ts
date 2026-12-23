export type AnalysisAssetType = 'stock' | 'coin_spot' | 'coin_futures';
export type AnalysisMarket = 'KR' | 'US' | 'UPBIT' | 'BITGET';
export type AnalysisTradeAction = 'BUY' | 'SELL' | 'LONG' | 'SHORT' | 'NO_TRADE' | 'UNKNOWN' | 'NONE';

export type AnalysisPricePlan = {
  entryZone: { from: number; to: number } | null;
  invalidation: number | null;
  stopLoss: number | null;
  targets: number[];
  riskReward: number | null;
};

export type AnalysisCommitteeSummary = {
  decision: 'CONSENSUS_SUPPORT' | 'CONTESTED' | 'DISSENT' | 'BLOCK';
  consensusScore: number;
  support: number;
  oppose: number;
  neutral: number;
  chairNote: string;
};

export type AnalysisSelection = {
  assetType: AnalysisAssetType;
  market: AnalysisMarket;
  symbol: string;
  ticker: string;
  displayName: string;
  timeframe: string;
  searchRunId?: string;
  signalId?: string;
  signalScore?: number;
  signalRank?: number;
  confidence?: number;
  riskLevel?: string;
  action?: AnalysisTradeAction;
  pricePlan?: AnalysisPricePlan;
  matchedSignals?: string[];
  reasons?: string[];
  /** 스캐너 13인 연구위원회 합의 요약(있을 때만). */
  committee?: AnalysisCommitteeSummary;
  selectedAt: string;
};

export const STORAGE_KEY = 'sa-analysis-selection-v1';

function finite(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim();
  if (!normalized) return undefined;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function finiteOrNull(value: unknown): number | null {
  const parsed = finite(value);
  return parsed == null ? null : parsed;
}

function cleanString(value: unknown, max = 120): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function normalizeSelectedAt(value: unknown): string | null {
  const raw = cleanString(value, 40);
  if (!raw) return null;
  const timestamp = Date.parse(raw);
  if (!Number.isFinite(timestamp) || timestamp > Date.now()) return null;
  return new Date(timestamp).toISOString();
}

function normalizePricePlan(value: unknown): AnalysisPricePlan | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  let entryZone: AnalysisPricePlan['entryZone'] = null;
  if (row.entryZone && typeof row.entryZone === 'object' && !Array.isArray(row.entryZone)) {
    const zone = row.entryZone as Record<string, unknown>;
    const from = finite(zone.from);
    const to = finite(zone.to);
    if (from != null && to != null && from > 0 && to > 0) {
      entryZone = { from: Math.min(from, to), to: Math.max(from, to) };
    }
  }
  const targets = Array.isArray(row.targets)
    ? row.targets.map((target) => finite(target)).filter((target): target is number => target != null && target > 0).slice(0, 6)
    : [];
  return {
    entryZone,
    invalidation: finiteOrNull(row.invalidation),
    stopLoss: finiteOrNull(row.stopLoss),
    targets,
    riskReward: finiteOrNull(row.riskReward),
  };
}

export function normalizeAnalysisSelection(value: unknown): AnalysisSelection | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const assetType = row.assetType === 'coin_spot' || row.assetType === 'coin_futures'
    ? row.assetType
    : 'stock';
  const market = ['KR', 'US', 'UPBIT', 'BITGET'].includes(String(row.market))
    ? row.market as AnalysisMarket
    : null;
  const ticker = cleanString(row.ticker || row.symbol, 32).toUpperCase();
  const selectedAt = normalizeSelectedAt(row.selectedAt);
  if (!market || !ticker || !selectedAt) return null;
  const textList = (item: unknown) => Array.isArray(item)
    ? item.map((part) => cleanString(part, 160)).filter(Boolean).slice(0, 20)
    : undefined;
  const action = ['BUY', 'SELL', 'LONG', 'SHORT', 'NO_TRADE', 'UNKNOWN', 'NONE'].includes(String(row.action))
    ? row.action as AnalysisTradeAction
    : undefined;
  const committeeRaw = row.committee && typeof row.committee === 'object' && !Array.isArray(row.committee)
    ? row.committee as Record<string, unknown>
    : null;
  const committeeDecision = ['CONSENSUS_SUPPORT', 'CONTESTED', 'DISSENT', 'BLOCK'].includes(String(committeeRaw?.decision))
    ? committeeRaw!.decision as AnalysisCommitteeSummary['decision']
    : null;
  const committee = committeeRaw && committeeDecision ? {
    decision: committeeDecision,
    consensusScore: finite(committeeRaw.consensusScore) ?? 0,
    support: finite(committeeRaw.support) ?? 0,
    oppose: finite(committeeRaw.oppose) ?? 0,
    neutral: finite(committeeRaw.neutral) ?? 0,
    chairNote: cleanString(committeeRaw.chairNote, 200),
  } : undefined;
  return {
    assetType,
    market,
    symbol: cleanString(row.symbol || ticker, 32).toUpperCase(),
    ticker,
    displayName: cleanString(row.displayName || ticker, 120),
    timeframe: cleanString(row.timeframe || '1D', 12),
    searchRunId: cleanString(row.searchRunId, 80) || undefined,
    signalId: cleanString(row.signalId, 120) || undefined,
    signalScore: finite(row.signalScore),
    signalRank: finite(row.signalRank),
    confidence: finite(row.confidence),
    riskLevel: cleanString(row.riskLevel, 40) || undefined,
    action,
    pricePlan: normalizePricePlan(row.pricePlan),
    matchedSignals: textList(row.matchedSignals),
    reasons: textList(row.reasons),
    ...(committee ? { committee } : {}),
    selectedAt,
  };
}

export function readStoredSelection(): AnalysisSelection | null {
  if (typeof window === 'undefined') return null;
  try {
    return normalizeAnalysisSelection(JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? 'null'));
  } catch {
    return null;
  }
}

export function selectionFromSearch(search: string): AnalysisSelection | null {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  if (!params.get('ticker') && !params.get('symbol')) return null;
  return normalizeAnalysisSelection({
    assetType: params.get('assetType'),
    market: params.get('market'),
    symbol: params.get('symbol'),
    ticker: params.get('ticker'),
    displayName: params.get('name'),
    timeframe: params.get('timeframe'),
    action: params.get('action'),
    searchRunId: params.get('searchRunId'),
    signalId: params.get('signalId'),
    committee: (() => {
      try { return JSON.parse(params.get('committee') ?? 'null'); } catch { return undefined; }
    })(),
    selectedAt: new Date().toISOString(),
  });
}

export function selectionQuery(selection: AnalysisSelection): string {
  const params = new URLSearchParams({
    assetType: selection.assetType,
    market: selection.market,
    symbol: selection.symbol,
    ticker: selection.ticker,
    name: selection.displayName,
    timeframe: selection.timeframe,
  });
  if (selection.searchRunId) params.set('searchRunId', selection.searchRunId);
  if (selection.signalId) params.set('signalId', selection.signalId);
  if (selection.action) params.set('action', selection.action);
  if (selection.committee) params.set('committee', JSON.stringify(selection.committee));
  return params.toString();
}
