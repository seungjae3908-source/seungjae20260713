import { test } from "node:test";
import assert from "node:assert/strict";
import {
  COST_PARITY_TOLERANCE_BPS,
  COST_TABLE_PARITY_VERSION,
  auditCostTableParity,
  componentRoundTripBps,
  loadCostTableParity,
} from "../scripts/lib/auto-dev/cost-table-parity.js";
import { DEFAULT_ROUND_TRIP_BPS } from "../scripts/lib/auto-dev/cost-model.js";

const LAB_ROOT = new URL("..", import.meta.url).pathname;

const rawTable = {
  modelVersion: "cost-model-v1",
  markets: {
    "crypto-futures-1h": {
      roundTripBps: 12,
      components: { feeBpsPerSide: 4.5, slippageBpsPerSide: 1.5, fundingBpsPerRoundTrip: 1 },
      assumedHorizonMoveBps: 120,
      longOnly: false,
    },
    "spot-upbit-4h": {
      roundTripBps: 20,
      components: { feeBpsPerSide: 5, slippageBpsPerSide: 5 },
      assumedHorizonMoveBps: 180,
      longOnly: true,
    },
    "kr-stock-1d": {
      roundTripBps: 33,
      components: { commissionBpsPerSide: 1.5, sellTaxBpsSell: 20, spreadBpsPerSide: 4, slippageBpsPerSide: 3 },
      assumedHorizonMoveBps: 300,
      longOnly: true,
    },
    "us-stock-1d": {
      roundTripBps: 6,
      components: { commissionBpsPerSide: 0, spreadBpsPerSide: 2, slippageBpsPerSide: 1 },
      assumedHorizonMoveBps: 350,
      longOnly: true,
    },
  },
};

test("computes the round-trip reference sum the same way the gate does (per-side items count twice)", () => {
  assert.equal(componentRoundTripBps({ feeBpsPerSide: 4.5, slippageBpsPerSide: 1.5, fundingBpsPerRoundTrip: 1 }), 13);
  assert.equal(componentRoundTripBps({ commissionBpsPerSide: 1.5, sellTaxBpsSell: 20, spreadBpsPerSide: 4, slippageBpsPerSide: 3 }), 37);
  assert.equal(componentRoundTripBps({ feeBpsPerSide: 5, slippageBpsPerSide: 5 }), 20);
  assert.equal(componentRoundTripBps({}), null);
});

test("records the futures drift without repricing it (declared 12 vs components 13)", () => {
  const audited = auditCostTableParity(rawTable);
  const futures = audited.markets.find((row) => row.id === "crypto-futures-1h");
  assert.equal(futures.declaredRoundTripBps, 12);
  assert.equal(futures.componentRoundTripBps, 13);
  assert.equal(futures.deltaBps, 1);
  assert.equal(futures.status, "COMPONENT_SUM_DRIFT");
  assert.equal(audited.repriced, false, "the declared number is never silently changed");
  assert.equal(audited.gating, false, "parity is not a promotion gate");
});

test("records the KR drift without repricing it (declared 33 vs components 37)", () => {
  const audited = auditCostTableParity(rawTable);
  const kr = audited.markets.find((row) => row.id === "kr-stock-1d");
  assert.equal(kr.declaredRoundTripBps, 33);
  assert.equal(kr.componentRoundTripBps, 37);
  assert.equal(kr.deltaBps, 4);
  assert.equal(kr.status, "COMPONENT_SUM_DRIFT");
});

test("keeps consistent markets consistent (spot 20, us 6)", () => {
  const audited = auditCostTableParity(rawTable);
  const spot = audited.markets.find((row) => row.id === "spot-upbit-4h");
  const us = audited.markets.find((row) => row.id === "us-stock-1d");
  assert.equal(spot.status, "CONSISTENT");
  assert.equal(us.status, "CONSISTENT");
  assert.equal(audited.summary.consistent, 2);
  assert.equal(audited.summary.drift, 2);
  assert.deepEqual([...audited.summary.driftMarkets].sort(), ["crypto-futures-1h", "kr-stock-1d"]);
});

test("keeps the declared total and the composed total separate", () => {
  const audited = auditCostTableParity(rawTable);
  assert.equal(audited.summary.declaredTotalBps, 71, "12 + 20 + 33 + 6");
  assert.equal(audited.summary.composedTotalBps, 76, "13 + 20 + 37 + 6");
});

test("never turns missing components into zero", () => {
  const audited = auditCostTableParity({ markets: { "crypto-futures-1h": { roundTripBps: 12 } } });
  const row = audited.markets[0];
  assert.equal(row.componentRoundTripBps, null);
  assert.equal(row.deltaBps, null);
  assert.equal(row.status, "MISSING_COMPONENTS");
  assert.equal(audited.summary.missingComponents, 1);
  assert.equal(audited.summary.composedTotalBps, 0, "missing is excluded, not counted as a real zero-cost market");
});

test("uses a 0.5 bps tolerance and reports the raw delta either way", () => {
  const within = auditCostTableParity({ markets: { m: { roundTripBps: 10, components: { feeBpsPerSide: 2.6, slippageBpsPerSide: 2.4 } } } });
  assert.equal(within.markets[0].deltaBps, 0);
  assert.equal(within.markets[0].status, "CONSISTENT");
  assert.equal(COST_PARITY_TOLERANCE_BPS, 0.5);
  const outside = auditCostTableParity({ markets: { m: { roundTripBps: 10, components: { feeBpsPerSide: 3, slippageBpsPerSide: 2.5 } } } });
  assert.equal(outside.markets[0].deltaBps, 1);
  assert.equal(outside.markets[0].status, "COMPONENT_SUM_DRIFT");
});

test("flags fallback-table drift separately from component drift", () => {
  const audited = auditCostTableParity({ markets: { "us-stock-1d": { roundTripBps: 7, components: { spreadBpsPerSide: 3.5 } } } }, {
    fallbackRoundTripBps: { "us-stock-1d": 6 },
  });
  const row = audited.markets[0];
  assert.equal(row.fallbackMatchesDeclared, false);
  assert.deepEqual(audited.summary.fallbackMismatchMarkets, ["us-stock-1d"]);
  assert.equal(audited.markets[0].status, "CONSISTENT", "component parity and fallback parity are separate axes");
});

test("keeps the model version and unit explicit, and tolerates a missing table", () => {
  const audited = auditCostTableParity(rawTable);
  assert.equal(audited.schemaVersion, COST_TABLE_PARITY_VERSION);
  assert.equal(audited.modelVersion, "cost-model-v1");
  assert.ok(audited.markets.every((row) => row.unit === "BPS"));
  const missing = loadCostTableParity("/tmp/definitely-missing-lab-root");
  assert.equal(missing.tablePresent, false);
  assert.equal(missing.markets.length, 0);
  assert.equal(missing.summary.drift, 0);
  assert.equal(missing.repriced, false);
});

test("audits the real costs.json and pins the current parity state (no silent reprice)", () => {
  const audited = loadCostTableParity(LAB_ROOT, { fallbackRoundTripBps: DEFAULT_ROUND_TRIP_BPS });
  assert.equal(audited.tablePresent, true);
  assert.equal(audited.modelVersion, "cost-model-v1");
  assert.equal(audited.summary.markets, 4);
  const byId = Object.fromEntries(audited.markets.map((row) => [row.id, row]));
  assert.equal(byId["crypto-futures-1h"].declaredRoundTripBps, 12);
  assert.equal(byId["crypto-futures-1h"].componentRoundTripBps, 13);
  assert.equal(byId["crypto-futures-1h"].status, "COMPONENT_SUM_DRIFT");
  assert.equal(byId["kr-stock-1d"].declaredRoundTripBps, 33);
  assert.equal(byId["kr-stock-1d"].componentRoundTripBps, 37);
  assert.equal(byId["kr-stock-1d"].status, "COMPONENT_SUM_DRIFT");
  assert.equal(byId["spot-upbit-4h"].status, "CONSISTENT");
  assert.equal(byId["us-stock-1d"].status, "CONSISTENT");
  assert.equal(audited.repriced, false);
  assert.equal(audited.gating, false);
  assert.equal(audited.meaning, "PARITY_AUDIT_ONLY_NO_REPRICING");
  // 선언값이 바뀌면 여기서 먼저 실패한다(운영자 결정 없이 조용히 변하지 않게 고정).
  assert.equal(audited.summary.declaredTotalBps, 71);
  assert.equal(audited.summary.composedTotalBps, 76);
  assert.deepEqual(audited.summary.fallbackMismatchMarkets, [], "cost-model fallback still mirrors the declared table");
});
