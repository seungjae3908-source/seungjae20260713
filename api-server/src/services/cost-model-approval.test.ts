import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  COST_MODEL_APPROVAL_VERSION,
  buildAfterTaxPnlReport,
  costModelApprovalForBacktest,
  costTableMarketFor,
  engineRoundTripBps,
  evaluateCostModelApproval,
  loadCostModelState,
  parseApprovalLog,
  sha256Hex,
  splitCostComponents,
} from './cost-model-approval.service';

const NOW = new Date('2026-12-07T01:30:00.000Z');

const TABLE = {
  schemaVersion: 1,
  modelVersion: 'cost-model-v1',
  intent: 'OBSERVATION ONLY. These numbers feed telemetry. They are NOT a promotion gate.',
  markets: {
    'kr-stock-1d': {
      roundTripBps: 33,
      assumedHorizonMoveBps: 300,
      longOnly: true,
      components: {
        commissionBpsPerSide: 1.5,
        sellTaxBpsSell: 20,
        spreadBpsPerSide: 4,
        slippageBpsPerSide: 3,
      },
    },
    'crypto-futures-1h': {
      roundTripBps: 12,
      assumedHorizonMoveBps: 120,
      components: {
        feeBpsPerSide: 4.5,
        slippageBpsPerSide: 1.5,
        fundingBpsPerRoundTrip: 1,
      },
    },
    'spot-upbit-4h': {
      roundTripBps: 20,
      assumedHorizonMoveBps: 180,
      components: { feeBpsPerSide: 5, slippageBpsPerSide: 5 },
    },
  },
} as const;

const TABLE_TEXT = JSON.stringify(TABLE);
const TABLE_SHA = sha256Hex(TABLE_TEXT);
const APPROVAL_TEXT = `${JSON.stringify({
  approvedAt: '2026-11-30T05:09:17.936Z',
  approvedBy: 'operator',
  sha256: TABLE_SHA,
  note: 'fixture approval',
  tablePath: 'docs/research-loop/costs.json',
  previousSha256: null,
})}\n`;

function approval(engineCostBps: number | null = null, table: typeof TABLE | Record<string, unknown> = TABLE) {
  return evaluateCostModelApproval({
    market: 'kr-stock',
    table: table as never,
    tableSha256: TABLE_SHA,
    approvals: parseApprovalLog(APPROVAL_TEXT),
    engineCostBps,
    now: NOW,
  });
}

test('비용표 승인 체인: 해시가 로그에 있고 intent 가 gate 일 때만 승격 가능(APPROVED)', () => {
  const gateTable = {
    ...TABLE,
    intent: 'These numbers are a promotion gate.',
    markets: {
      ...TABLE.markets,
      // 구성 항목(3+20+8+6=37)과 선언값을 일치시켜 드리프트 없이 승인 경로만 검증한다.
      'kr-stock-1d': { ...TABLE.markets['kr-stock-1d'], roundTripBps: 37 },
    },
  };
  const decision = evaluateCostModelApproval({
    market: 'kr-stock',
    table: gateTable as never,
    tableSha256: TABLE_SHA,
    approvals: parseApprovalLog(APPROVAL_TEXT),
    now: NOW,
  });
  assert.equal(decision.version, COST_MODEL_APPROVAL_VERSION);
  assert.equal(decision.status, 'APPROVED');
  assert.equal(decision.promotionAllowed, true);
  assert.equal(decision.netPnlReporting, 'FULL');
  assert.equal(decision.approvedBy, 'operator');
  assert.equal(decision.intent, 'gate');
  assert.deepEqual(decision.blockCodes, []);
});

test('로컬 정본: 현재 costs.json 은 승인 해시와 일치하지만 OBSERVATION ONLY 라 승격 권한이 없다', () => {
  // 테스트는 저장소 루트에서도, api-server 에서도 실행될 수 있다.
  const labRoot = [path.resolve(process.cwd(), 'market-prediction-lab'),
    path.resolve(process.cwd(), '..', 'market-prediction-lab')]
    .find((candidate) => existsSync(path.join(candidate, 'docs/research-loop/costs.json')))!;
  const state = loadCostModelState({ labRoot });
  assert.equal(state.tablePresent, true);
  assert.ok(state.tableSha256);
  assert.ok(state.approvals.some((row) => row.sha256 === state.tableSha256));
  const decision = evaluateCostModelApproval({
    market: 'kr-stock',
    table: state.table,
    tableSha256: state.tableSha256,
    approvals: state.approvals,
    now: NOW,
  });
  assert.equal(decision.approved, true);
  assert.equal(decision.status, 'OBSERVATION_ONLY');
  assert.equal(decision.promotionAllowed, false);
  assert.equal(decision.netPnlReporting, 'OBSERVATION_ONLY');
  assert.ok(decision.blockCodes.includes('COST_TABLE_OBSERVATION_ONLY'));
  // 선언 33bp vs 구성 항목 합계 37bp — 표 안의 드리프트도 숨기지 않는다.
  assert.equal(decision.components?.composedBps, 37);
  assert.equal(decision.components?.unallocatedBps, -4);
  assert.ok(decision.blockCodes.includes('COST_COMPONENT_SUM_DRIFT'));
});

test('승인 로그에 없는 해시는 UNAPPROVED 이며 순손익 보고를 차단한다', () => {
  const decision = evaluateCostModelApproval({
    market: 'kr-stock',
    table: TABLE as never,
    tableSha256: 'f'.repeat(64),
    approvals: parseApprovalLog(APPROVAL_TEXT),
    now: NOW,
  });
  assert.equal(decision.status, 'UNAPPROVED');
  assert.equal(decision.netPnlReporting, 'BLOCKED');
  assert.ok(decision.blockCodes.includes('COST_TABLE_UNAPPROVED'));
  assert.equal(decision.promotionAllowed, false);
});

test('표에 없는 시장/값은 MISSING 이며 0으로 대체하지 않는다', () => {
  const noMarket = evaluateCostModelApproval({
    market: 'us-stock', table: TABLE as never, tableSha256: TABLE_SHA,
    approvals: parseApprovalLog(APPROVAL_TEXT), now: NOW,
  });
  assert.equal(noMarket.status, 'MISSING');
  assert.equal(noMarket.reason, 'COST_MARKET_MISSING');
  assert.equal(noMarket.declaredRoundTripBps, null);

  const noTable = evaluateCostModelApproval({
    market: 'kr-stock', table: null, tableSha256: null, approvals: [], now: NOW,
  });
  assert.equal(noTable.status, 'MISSING');
  assert.equal(noTable.reason, 'COST_TABLE_MISSING');
});

test('엔진 비용이 표와 다르면 MISMATCH, 0.5bp 이내면 MATCH 로 판정한다', () => {
  const mismatch = approval(20);
  assert.equal(mismatch.parity, 'MISMATCH');
  assert.equal(mismatch.status, 'MISMATCH');
  assert.equal(mismatch.deltaBps, -13);
  assert.ok(mismatch.blockCodes.includes('COST_ASSUMPTION_MISMATCH'));
  assert.ok(mismatch.blockCodes.includes('COST_TABLE_OBSERVATION_ONLY'));
  assert.equal(mismatch.promotionAllowed, false);

  const match = approval(33.4);
  assert.equal(match.parity, 'MATCH');
  assert.equal(match.deltaBps, 0.4);
  assert.equal(match.status, 'OBSERVATION_ONLY');
});

test('엔진 round-trip bps: 수수료 양측 + 슬리피지 양측 + 매도세 1회', () => {
  assert.equal(engineRoundTripBps({
    entryFeeRate: 0.0006, exitFeeRate: 0.0006, slippageRate: 0.0005, sellTaxRate: 0.002,
  }), 42);
  assert.equal(engineRoundTripBps({
    entryFeeRate: 0, exitFeeRate: 0, slippageRate: 0,
  }), 0);
});

test('비용 항목 분리: per-side 는 2회, 매도세·펀딩은 1회, 미측정 항목은 null', () => {
  const split = splitCostComponents(TABLE.markets['crypto-futures-1h'].components, 12);
  assert.ok(split);
  assert.equal(split.commissionBps, 9);
  assert.equal(split.slippageBps, 3);
  assert.equal(split.fundingBps, 1);
  assert.equal(split.taxBps, null);
  assert.equal(split.fxBps, null);
  assert.equal(split.withdrawalBps, null);
  assert.equal(split.composedBps, 13);
  assert.equal(split.unallocatedBps, -1);

  const stock = splitCostComponents(TABLE.markets['kr-stock-1d'].components, 33);
  assert.equal(stock?.commissionBps, 3);
  assert.equal(stock?.taxBps, 20);
  assert.equal(stock?.spreadBps, 8);
  assert.equal(stock?.slippageBps, 6);
});

test('세전/세후 분리: 거래세를 수수료에서 떼어내고 미측정 비용은 0으로 만들지 않는다', () => {
  const report = buildAfterTaxPnlReport({
    approval: approval(33),
    netPnlKrw: 964,
    totalFeesKrw: 30,      // 수수료 10 + 매도세 20
    totalSlippageKrw: 5,
    totalFundingKrw: 1,
    taxKrw: 20,
  });
  assert.equal(report.commissionKrw, 10);
  assert.equal(report.taxKrw, 20);
  assert.equal(report.slippageKrw, 5);
  assert.equal(report.fundingKrw, 1);
  assert.equal(report.grossPnlKrw, 1_000);
  assert.equal(report.totalKnownCostKrw, 36);
  assert.equal(report.preTaxNetPnlKrw, 984);
  assert.equal(report.postTaxNetPnlKrw, 964);
  assert.equal(report.spreadKrw, null);
  assert.equal(report.fxKrw, null);
  assert.equal(report.withdrawalKrw, null);
  assert.equal(report.reportable, true);
  assert.equal(report.promotionAllowed, false);
  assert.ok(report.notes.some((note) => note.startsWith('COST_REPORTING_OBSERVATION_ONLY')));
});

test('승인되지 않은 비용표에서는 세전/세후 순손익을 숫자로 보고하지 않는다', () => {
  const unapproved = evaluateCostModelApproval({
    market: 'kr-stock', table: TABLE as never, tableSha256: '0'.repeat(64),
    approvals: [], now: NOW,
  });
  const report = buildAfterTaxPnlReport({
    approval: unapproved, netPnlKrw: 964, totalFeesKrw: 30,
    totalSlippageKrw: 5, totalFundingKrw: 1, taxKrw: 20,
  });
  assert.equal(report.reportable, false);
  assert.equal(report.preTaxNetPnlKrw, null);
  assert.equal(report.postTaxNetPnlKrw, null);
  assert.equal(report.grossPnlKrw, null);
  assert.ok(report.notes.some((note) => note.startsWith('COST_REPORTING_BLOCKED')));
});

test('파일을 읽지 못해도 예외를 던지지 않고 MISSING 으로 강등한다', () => {
  const decision = costModelApprovalForBacktest(
    { market: 'kr-stock', timeframe: '1d', entryFeeRate: 0.0002, exitFeeRate: 0.0002, slippageRate: 0.0003 },
    { readFile: () => { throw new Error('EACCES'); } },
  );
  assert.equal(decision.status, 'MISSING');
  assert.equal(decision.netPnlReporting, 'BLOCKED');
});

test('시장 매핑: 백테스트 시장 → 비용표 키', () => {
  assert.equal(costTableMarketFor('kr-stock'), 'kr-stock-1d');
  assert.equal(costTableMarketFor('us-stock'), 'us-stock-1d');
  assert.equal(costTableMarketFor('crypto-spot'), 'spot-upbit-4h');
  assert.equal(costTableMarketFor('crypto-futures', '1h'), 'crypto-futures-1h');
  assert.equal(costTableMarketFor('unknown-market'), null);
});
