/**
 * Cost model approval (cost model approval chain, api-server side).
 *
 * Rule: a net PnL / EV number only exists on top of a HUMAN-APPROVED cost table.
 * This module answers three questions, in this order:
 *
 *   1. Which table is this?  sha256 of `market-prediction-lab/docs/research-loop/costs.json`
 *      compared against the append-only `cost-table-approvals.jsonl`.
 *   2. May it authorize anything?  The table's own `intent` decides. The current
 *      table declares OBSERVATION ONLY, so an approval record alone does NOT
 *      create promotion authority.
 *   3. Does the engine use the same numbers?  The engine's cost (fee + slippage
 *      + sell tax) in bps must equal the table's `roundTripBps`; a difference is
 *      reported as MISMATCH rather than silently repriced.
 *
 * Cost components stay separated (commission / tax / spread / slippage /
 * funding / FX / withdrawal). A declared round-trip value that is larger than
 * the sum of its components is reported as `unallocatedBps`, never hidden.
 *
 * Nothing here reprices anything, writes to the table, or mutates a result.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export const COST_MODEL_APPROVAL_VERSION = 'cost-model-approval-v1' as const;
export const COST_TABLE_RELATIVE_PATH = 'docs/research-loop/costs.json';
export const COST_APPROVALS_RELATIVE_PATH = 'docs/research-loop/cost-table-approvals.jsonl';
export const COST_PARITY_TOLERANCE_BPS = 0.5;

export type CostModelStatus = 'APPROVED' | 'OBSERVATION_ONLY' | 'UNAPPROVED' | 'MISMATCH' | 'MISSING';
export type CostComponentSplit = Readonly<{
  commissionBps: number | null;
  taxBps: number | null;
  spreadBps: number | null;
  slippageBps: number | null;
  fundingBps: number | null;
  fxBps: number | null;
  withdrawalBps: number | null;
  /** Sum of the components that are actually declared. */
  composedBps: number;
  /** declared roundTripBps − composedBps. Negative means components exceed the declared value. */
  unallocatedBps: number | null;
}>;

export type CostModelApproval = Readonly<{
  version: typeof COST_MODEL_APPROVAL_VERSION;
  status: CostModelStatus;
  reason: string;
  blockCodes: readonly string[];
  tablePath: string;
  tableSha256: string | null;
  approved: boolean;
  approvedAt: string | null;
  approvedBy: string | null;
  intent: 'observation-only' | 'gate' | 'unknown';
  /** Table authority for promotion. Observation-only tables keep this false. */
  promotionAllowed: boolean;
  /** FULL = report net PnL; OBSERVATION_ONLY = report but never promote; BLOCKED = never report net PnL. */
  netPnlReporting: 'FULL' | 'OBSERVATION_ONLY' | 'BLOCKED';
  tableMarket: string | null;
  declaredRoundTripBps: number | null;
  components: CostComponentSplit | null;
  engineCostBps: number | null;
  parity: 'MATCH' | 'MISMATCH' | 'UNKNOWN' | 'NOT_APPLICABLE';
  deltaBps: number | null;
  checkedAt: string;
}>;

type RawTable = { markets?: Record<string, { roundTripBps?: unknown; components?: Record<string, unknown>; intent?: unknown }>; intent?: unknown };

function finiteOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function round(value: number, digits = 4) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** api-server backtest market (+ timeframe) -> costs.json market id. */
export function costTableMarketFor(market: string, timeframe?: string | null): string | null {
  const normalized = String(market ?? '').trim().toLowerCase();
  // 시간봉은 별도 키를 쓴다(왕복비용은 같지만 이름과 근거를 분리해야 감사가 된다).
  const intraday = String(timeframe ?? '').toUpperCase().endsWith('H');
  if (normalized === 'kr-stock') return intraday ? 'kr-stock-1h' : 'kr-stock-1d';
  if (normalized === 'us-stock') return intraday ? 'us-stock-1h' : 'us-stock-1d';
  if (normalized === 'crypto-spot' || normalized === 'spot') return 'spot-upbit-4h';
  if (normalized === 'crypto-futures' || normalized === 'futures') {
    return String(timeframe ?? '').includes('1h') ? 'crypto-futures-1h' : 'crypto-futures-1h';
  }
  return null;
}

export function sha256Hex(content: string | Buffer) {
  return createHash('sha256').update(content).digest('hex');
}

export function parseApprovalLog(text: string) {
  return String(text ?? '').split(/\r?\n/).filter(Boolean).flatMap((line) => {
    try {
      const row = JSON.parse(line) as Record<string, unknown>;
      if (typeof row.sha256 !== 'string') return [];
      return [{
        sha256: row.sha256,
        approvedAt: typeof row.approvedAt === 'string' ? row.approvedAt : null,
        approvedBy: typeof row.approvedBy === 'string' ? row.approvedBy : null,
        tablePath: typeof row.tablePath === 'string' ? row.tablePath : null,
      }];
    } catch {
      return [];
    }
  });
}

/**
 * Splits `components` into explicit cost items. Per-side items count twice;
 * a sell-only tax counts once. Missing items stay null, never 0.
 */
export function splitCostComponents(
  components: Record<string, unknown> | null | undefined,
  declaredRoundTripBps: number | null,
): CostComponentSplit | null {
  if (!components || typeof components !== 'object') return null;
  const perSide = (key: string) => {
    const value = finiteOrNull(components[key]);
    return value == null ? null : round(value * 2);
  };
  const once = (key: string) => finiteOrNull(components[key]);
  const split: Omit<CostComponentSplit, 'composedBps' | 'unallocatedBps'> = {
    commissionBps: perSide('feeBpsPerSide') ?? perSide('commissionBpsPerSide'),
    taxBps: once('sellTaxBpsSell'),
    spreadBps: perSide('spreadBpsPerSide'),
    slippageBps: perSide('slippageBpsPerSide'),
    fundingBps: once('fundingBpsPerRoundTrip'),
    fxBps: once('fxBpsPerRoundTrip'),
    withdrawalBps: once('withdrawalBpsPerWithdrawal'),
  };
  const composedBps = round(Object.values(split).reduce((sum: number, value) => sum + (value ?? 0), 0));
  return Object.freeze({
    ...split,
    composedBps,
    unallocatedBps: declaredRoundTripBps == null ? null : round(declaredRoundTripBps - composedBps),
  });
}

/** Engine round-trip bps: fees both sides + slippage both sides + sell-only tax. */
export function engineRoundTripBps(input: {
  entryFeeRate: number;
  exitFeeRate: number;
  slippageRate: number;
  sellTaxRate?: number;
}) {
  const total = Number(input.entryFeeRate) + Number(input.exitFeeRate)
    + 2 * Number(input.slippageRate) + Number(input.sellTaxRate ?? 0);
  return Number.isFinite(total) ? round(total * 10_000) : null;
}

export type CostModelApprovalInput = Readonly<{
  market: string;
  timeframe?: string | null;
  table: RawTable | null;
  tableSha256: string | null;
  approvals: ReturnType<typeof parseApprovalLog>;
  /** Engine cost in bps. Omitted = parity NOT_APPLICABLE (no claim made). */
  engineCostBps?: number | null;
  tablePath?: string;
  now?: Date;
}>;

export function evaluateCostModelApproval(input: CostModelApprovalInput): CostModelApproval {
  const now = input.now ?? new Date();
  const tablePath = input.tablePath ?? COST_TABLE_RELATIVE_PATH;
  const blockCodes: string[] = [];
  const tableMarket = costTableMarketFor(input.market, input.timeframe);
  const marketEntry = tableMarket && input.table?.markets ? input.table.markets[tableMarket] : null;
  const declaredRoundTripBps = finiteOrNull(marketEntry?.roundTripBps);
  const components = splitCostComponents(marketEntry?.components, declaredRoundTripBps);
  const rawIntent = typeof input.table?.intent === 'string' ? input.table.intent : '';
  const intent: CostModelApproval['intent'] = /observation\s*only/iu.test(rawIntent)
    ? 'observation-only'
    : /gate/iu.test(rawIntent) ? 'gate' : 'unknown';
  const approval = input.tableSha256
    ? input.approvals.find((row) => row.sha256 === input.tableSha256) ?? null
    : null;

  const parity: CostModelApproval['parity'] = input.engineCostBps == null
      || declaredRoundTripBps == null
    ? 'NOT_APPLICABLE'
    : Math.abs(Number(input.engineCostBps) - declaredRoundTripBps) <= COST_PARITY_TOLERANCE_BPS
      ? 'MATCH' : 'MISMATCH';
  const deltaBps = input.engineCostBps == null || declaredRoundTripBps == null
    ? null : round(Number(input.engineCostBps) - declaredRoundTripBps);

  let status: CostModelStatus;
  let reason = '';
  if (!input.table) {
    status = 'MISSING';
    reason = 'COST_TABLE_MISSING';
  } else if (!tableMarket || !marketEntry) {
    status = 'MISSING';
    reason = 'COST_MARKET_MISSING';
  } else if (declaredRoundTripBps == null) {
    status = 'MISSING';
    reason = 'COST_ROUND_TRIP_MISSING';
  } else if (!input.tableSha256 || !approval) {
    status = 'UNAPPROVED';
    reason = 'COST_TABLE_UNAPPROVED';
  } else if (parity === 'MISMATCH') {
    status = 'MISMATCH';
    reason = 'COST_ASSUMPTION_MISMATCH';
  } else if (intent === 'observation-only') {
    status = 'OBSERVATION_ONLY';
    reason = 'COST_TABLE_INTENT_OBSERVATION_ONLY';
  } else if (intent !== 'gate') {
    status = 'OBSERVATION_ONLY';
    reason = 'COST_TABLE_INTENT_UNKNOWN';
  } else {
    status = 'APPROVED';
    reason = 'COST_TABLE_APPROVED';
  }

  if (status === 'MISSING') blockCodes.push(reason);
  if (status === 'UNAPPROVED') blockCodes.push(reason);
  if (status === 'MISMATCH') blockCodes.push(reason);
  if (intent === 'observation-only') blockCodes.push('COST_TABLE_OBSERVATION_ONLY');
  if (components && components.unallocatedBps != null
    && Math.abs(components.unallocatedBps) > COST_PARITY_TOLERANCE_BPS) {
    blockCodes.push('COST_COMPONENT_SUM_DRIFT');
  }

  return Object.freeze({
    version: COST_MODEL_APPROVAL_VERSION,
    status,
    reason,
    blockCodes: Object.freeze([...new Set(blockCodes)]),
    tablePath,
    tableSha256: input.tableSha256,
    approved: Boolean(approval),
    approvedAt: approval?.approvedAt ?? null,
    approvedBy: approval?.approvedBy ?? null,
    intent,
    promotionAllowed: status === 'APPROVED',
    netPnlReporting: status === 'APPROVED' ? 'FULL'
      : status === 'OBSERVATION_ONLY' ? 'OBSERVATION_ONLY' : 'BLOCKED',
    tableMarket,
    declaredRoundTripBps,
    components,
    engineCostBps: input.engineCostBps ?? null,
    parity,
    deltaBps,
    checkedAt: now.toISOString(),
  });
}

/** Reads the table + approval log. Never throws; a read failure is MISSING. */
function defaultLabRoot() {
  if (process.env.MARKET_PREDICTION_LAB_ROOT) return process.env.MARKET_PREDICTION_LAB_ROOT;
  const candidates = [
    path.resolve(process.cwd(), 'market-prediction-lab'),
    path.resolve(process.cwd(), '..', 'market-prediction-lab'),
  ];
  return candidates.find((candidate) => existsSync(path.join(candidate, COST_TABLE_RELATIVE_PATH))) ?? candidates[1]!;
}

export function loadCostModelState(options: { labRoot?: string; readFile?: (path: string) => string } = {}) {
  const labRoot = options.labRoot ?? defaultLabRoot();
  const read = options.readFile ?? ((target: string) => readFileSync(target, 'utf8'));
  const tablePath = path.join(labRoot, COST_TABLE_RELATIVE_PATH);
  const approvalsPath = path.join(labRoot, COST_APPROVALS_RELATIVE_PATH);
  let table: RawTable | null = null;
  let tableSha256: string | null = null;
  let approvals: ReturnType<typeof parseApprovalLog> = [];
  let tablePresent = false;
  try {
    if (existsSync(tablePath) || options.readFile) {
      const text = read(tablePath);
      tableSha256 = sha256Hex(text);
      table = JSON.parse(text) as RawTable;
      tablePresent = true;
    }
  } catch {
    table = null;
    tableSha256 = null;
  }
  try {
    if (existsSync(approvalsPath) || options.readFile) approvals = parseApprovalLog(read(approvalsPath));
  } catch {
    approvals = [];
  }
  return { table, tableSha256, approvals, tablePresent, labRoot };
}

export type AfterTaxPnlReport = Readonly<{
  version: typeof COST_MODEL_APPROVAL_VERSION;
  currency: 'KRW';
  grossPnlKrw: number | null;
  commissionKrw: number | null;
  taxKrw: number | null;
  spreadKrw: number | null;
  slippageKrw: number | null;
  fundingKrw: number | null;
  fxKrw: number | null;
  withdrawalKrw: number | null;
  totalKnownCostKrw: number | null;
  preTaxNetPnlKrw: number | null;
  postTaxNetPnlKrw: number | null;
  /** True only when the cost table authorized reporting. */
  reportable: boolean;
  promotionAllowed: boolean;
  status: CostModelStatus;
  notes: readonly string[];
}>;

/**
 * Splits a completed backtest into pre-tax and post-tax PnL.
 *
 * `totalFeesKrw` from the engine already contains the sell tax (it is charged
 * inside the exit fee), so the tax is separated out again here rather than
 * double counted. Spread / FX / withdrawal are `null` because the engine does
 * not measure them — unknown is never zero.
 */
export function buildAfterTaxPnlReport(input: {
  approval: CostModelApproval;
  netPnlKrw: number;
  totalFeesKrw: number;
  totalSlippageKrw: number;
  totalFundingKrw: number;
  /** Sum of exitPrice × quantity × sellTaxRate over long exits. */
  taxKrw: number;
}): AfterTaxPnlReport {
  const netPnl = Number(input.netPnlKrw);
  const fees = Number(input.totalFeesKrw);
  const slippage = Number(input.totalSlippageKrw);
  const funding = Number(input.totalFundingKrw);
  const tax = Math.max(0, Number(input.taxKrw));
  const notes: string[] = [];
  const valid = [netPnl, fees, slippage, funding].every((value) => Number.isFinite(value));
  const commission = valid ? round(Math.max(0, fees - tax), 2) : null;
  const gross = valid ? round(netPnl + fees + slippage + funding, 2) : null;
  const preTax = valid ? round(gross! - commission! - slippage - funding, 2) : null;
  const postTax = valid ? round(netPnl, 2) : null;
  const totalKnown = valid ? round(commission! + tax + slippage + funding, 2) : null;
  if (!input.approval.components?.spreadBps && input.approval.components?.spreadBps !== 0) {
    notes.push('SPREAD_NOT_MEASURED_BY_ENGINE');
  }
  if (input.approval.status !== 'APPROVED') {
    notes.push(`COST_REPORTING_${input.approval.netPnlReporting}:${input.approval.reason}`);
  }
  const reportable = input.approval.netPnlReporting !== 'BLOCKED' && valid;
  return Object.freeze({
    version: COST_MODEL_APPROVAL_VERSION,
    currency: 'KRW',
    grossPnlKrw: reportable ? gross : null,
    commissionKrw: reportable ? commission : null,
    taxKrw: reportable ? tax : null,
    spreadKrw: null,
    slippageKrw: reportable ? round(slippage, 2) : null,
    fundingKrw: reportable ? round(funding, 2) : null,
    fxKrw: null,
    withdrawalKrw: null,
    totalKnownCostKrw: reportable ? totalKnown : null,
    preTaxNetPnlKrw: reportable ? preTax : null,
    postTaxNetPnlKrw: reportable ? postTax : null,
    reportable,
    promotionAllowed: input.approval.promotionAllowed,
    status: input.approval.status,
    notes: Object.freeze(notes),
  });
}

export function costModelApprovalForBacktest(
  request: { market: string; timeframe?: string | null; entryFeeRate: number; exitFeeRate: number; slippageRate: number; taxRate?: number; },
  options: { labRoot?: string; readFile?: (path: string) => string; now?: Date } = {},
): CostModelApproval {
  const state = loadCostModelState(options);
  const sellTaxRate = request.taxRate ?? (request.market === 'kr-stock' ? 0.002 : 0);
  return evaluateCostModelApproval({
    market: request.market,
    timeframe: request.timeframe,
    table: state.table,
    tableSha256: state.tableSha256,
    approvals: state.approvals,
    engineCostBps: engineRoundTripBps({ ...request, sellTaxRate }),
    now: options.now,
  });
}
