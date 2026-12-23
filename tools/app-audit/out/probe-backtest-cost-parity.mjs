// 9차 E2E-BACKTEST-COST-PARITY 읽기 전용 probe.
// 백테스트(가정) 비용 공식 ↔ Paper(실측 정산) 비용 공식을 동일 입력에 적용해 수치 차이를 확정한다.
// 코드 수정 없음. 순수 계산만 수행한다.
import { sha256Canonical } from '../../../market-prediction-lab/src/research-cache-provenance.js';

const round = (value) => Number.parseFloat(Number(value).toFixed(12));

// --- Paper (authoritative settlement, paper-trading-position.service fundingCost) ---
function paperFunding({ reference, quantity, rate, holdHours, intervalHours, side }) {
  const periods = intervalHours > 0 ? holdHours / intervalHours : 0;
  const signed = reference * quantity * rate * periods;
  return side === 'long' ? signed : -signed;
}

// --- Backtest (assumption, backtest-engine.service exitPosition) ---
function backtestFunding({ rawEntryPrice, quantity, rate, holdHours, intervalHours, side, slippageRate }) {
  const entryPrice = side === 'long' ? rawEntryPrice * (1 + slippageRate) : rawEntryPrice * (1 - slippageRate);
  const notionalValue = entryPrice * quantity;               // risk.notionalValue = entryPrice * qty
  const intervalMs = intervalHours * 3_600_000;
  const intervals = Number.isFinite(intervalMs) ? Math.max(0, Math.floor((holdHours * 3_600_000) / intervalMs)) : 0;
  const fundingCost = notionalValue * rate * intervals * (side === 'long' ? 1 : -1);
  return { entryPrice, notionalValue, intervals, fundingCost };
}

// --- Slippage parity: backtest raw/filled split vs Paper adverseFillPrice ---
function backtestSlippage({ rawEntry, rawExit, quantity, rate, side }) {
  const entryPrice = side === 'long' ? rawEntry * (1 + rate) : rawEntry * (1 - rate);
  const exitPrice = side === 'long' ? rawExit * (1 - rate) : rawExit * (1 + rate);
  const rawGrossPnl = side === 'long' ? (rawExit - rawEntry) * quantity : (rawEntry - rawExit) * quantity;
  const filledGrossPnl = side === 'long' ? (exitPrice - entryPrice) * quantity : (entryPrice - exitPrice) * quantity;
  return { entryPrice, exitPrice, cost: Math.max(0, rawGrossPnl - filledGrossPnl) };
}
function paperSlippage({ referenceEntry, referenceExit, quantity, rate, side }) {
  const entryFill = side === 'long' ? referenceEntry * (1 + rate) : referenceEntry * (1 - rate);
  const exitFill = side === 'long' ? referenceExit * (1 - rate) : referenceExit * (1 + rate);
  return { entryFill, exitFill, cost: Math.abs(entryFill - referenceEntry) * quantity + Math.abs(exitFill - referenceExit) * quantity };
}

const base = { reference: 100, rawEntryPrice: 100, quantity: 10, rate: 0.0001, intervalHours: 8, slippageRate: 0.0005 };

const fundingRows = [1, 4, 8, 16, 20].map((holdHours) => {
  for (const side of ['long', 'short']) {
    const p = paperFunding({ ...base, holdHours, side });
    const b = backtestFunding({ ...base, holdHours, side });
    return { holdHours, side, paper: round(p), backtest: round(b.fundingCost), delta: round(b.fundingCost - p), backtestIntervals: b.intervals };
  }
});

const slippageRows = [['long', 100, 110], ['long', 100, 90], ['short', 100, 90], ['short', 100, 110]].map(([side, rawEntry, rawExit]) => {
  const b = backtestSlippage({ rawEntry, rawExit, quantity: 10, rate: 0.0005, side });
  const p = paperSlippage({ referenceEntry: rawEntry, referenceExit: rawExit, quantity: 10, rate: 0.0005, side });
  return { side, rawEntry, rawExit, backtest: round(b.cost), paper: round(p.cost), delta: round(b.cost - p.cost) };
});

// --- costPolicyRef: does a different KR sell tax produce a different reference? ---
// 현재 구현(backtest-paper-handoff.service)의 costPolicy에는 taxRate가 없다.
const costPolicyBase = { entryFeeRate: 0.0006, exitFeeRate: 0.0006, slippageRate: 0.0005, fundingRatePerInterval: 0, fundingIntervalHours: 8 };
const currentRef = () => `backtest-cost-v1:${sha256Canonical(costPolicyBase)}`;
const proposedRef = (taxRate) => `backtest-cost-v1:${sha256Canonical({ ...costPolicyBase, taxRate })}`;
const taxRefs = [0, 0.002, 0.003].map((taxRate) => ({ taxRate, current: currentRef(), proposed: proposedRef(taxRate) }));

console.log(JSON.stringify({
  kind: 'E2E-BACKTEST-COST-PARITY-probe',
  generatedAt: new Date().toISOString(),
  inputs: base,
  funding: { rows: fundingRows, mismatchedRows: fundingRows.filter((row) => Math.abs(row.delta) > 1e-9).length },
  slippage: { rows: slippageRows, mismatchedRows: slippageRows.filter((row) => Math.abs(row.delta) > 1e-9).length },
  taxPolicyRef: {
    rows: taxRefs,
    currentDistinctRefs: new Set(taxRefs.map((row) => row.current)).size,
    proposedDistinctRefs: new Set(taxRefs.map((row) => row.proposed)).size,
  },
}, null, 2));
