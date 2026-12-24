import test from "node:test";
import assert from "node:assert/strict";
import {
  sameCalibrationIdentity,
  validProfitCalibrationArtifact,
} from "../scripts/run-paper-forward-schedule.js";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const NOW = Date.parse("2026-12-24T06:00:00.000Z");

function identity(overrides = {}) {
  return {
    strategyId: "KR_STOCK_SWING_V1_BUY",
    strategyVersion: "signal-profile-v1",
    parameterHash: "params-hash",
    researchCodeSha: SHA_A,
    market: "KR_STOCK",
    symbol: "005930",
    timeframe: "60m",
    horizon: 3,
    direction: "BUY",
    ...overrides,
  };
}

function artifact(overrides = {}) {
  return {
    schemaVersion: "forward-observer-profit-calibration-artifact-v1",
    researchCodeSha: SHA_A,
    generatedAt: new Date(NOW - 60_000).toISOString(),
    calibrations: {},
    safety: {
      executionAuthority: "NONE",
      liveOrderAllowed: false,
      privateTradingApiAllowed: false,
      profitabilityClaimAllowed: false,
    },
    ...overrides,
  };
}

test("calibration identity matches across symbols and deploy SHAs for the same strategy parameters", () => {
  assert.equal(sameCalibrationIdentity(identity(), identity({ symbol: "000660" })), true);
  assert.equal(sameCalibrationIdentity(identity(), identity({ researchCodeSha: SHA_B })), true);

  assert.equal(sameCalibrationIdentity(identity(), identity({ strategyVersion: "signal-profile-v2" })), false);
  assert.equal(sameCalibrationIdentity(identity(), identity({ parameterHash: "params-hash-2" })), false);
  assert.equal(sameCalibrationIdentity(identity(), identity({ market: "US_STOCK" })), false);
  assert.equal(sameCalibrationIdentity(identity(), identity({ timeframe: "4H" })), false);
  assert.equal(sameCalibrationIdentity(identity(), identity({ horizon: 12 })), false);
  assert.equal(sameCalibrationIdentity(identity(), identity({ direction: "SELL" })), false);
  assert.equal(sameCalibrationIdentity(identity(), null), false);
  assert.equal(sameCalibrationIdentity(null, identity()), false);
});

test("calibration artifact is accepted across deploy SHAs when the table sha format and freshness are valid", () => {
  const maxAgeMs = 6 * 60 * 60 * 1000;
  assert.equal(validProfitCalibrationArtifact(artifact(), SHA_B, NOW, maxAgeMs), true);
  assert.equal(validProfitCalibrationArtifact(artifact(), SHA_A, NOW, maxAgeMs), true);

  // 형식이 깨진 SHA 는 계속 거부한다.
  assert.equal(validProfitCalibrationArtifact(artifact({ researchCodeSha: "not-a-sha" }), SHA_A, NOW, maxAgeMs), false);
  assert.equal(validProfitCalibrationArtifact(artifact({ researchCodeSha: null }), SHA_A, NOW, maxAgeMs), false);
  // 스키마·신선도·안전장치 계약은 그대로 유지한다.
  assert.equal(validProfitCalibrationArtifact(artifact({ schemaVersion: "other" }), SHA_A, NOW, maxAgeMs), false);
  assert.equal(validProfitCalibrationArtifact(artifact({ generatedAt: new Date(NOW - maxAgeMs - 1).toISOString() }), SHA_A, NOW, maxAgeMs), false);
  assert.equal(validProfitCalibrationArtifact(artifact({ safety: { executionAuthority: "LIVE", liveOrderAllowed: false, privateTradingApiAllowed: false, profitabilityClaimAllowed: false } }), SHA_A, NOW, maxAgeMs), false);
});
