#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""2026-12-12 사용자 확정 반영:
1) 코인선물 레버리지 상한 7배 -> 10배 (회원/관리자 공통, 최소 2배)
2) 트레이딩 탭 '방식 판정' 칸 제거
3) 차트 상단 상태(정상) 옆에 시장추세(상승추세/하락추세/횡보) 칩 추가
"""
from pathlib import Path
import sys

ROOT = Path('/root/seungjae20260713')
changed = []
missing = []


def rep(rel, old, new, count=1, optional=False):
    p = ROOT / rel
    text = p.read_text(encoding='utf-8')
    if old not in text:
        if optional:
            return
        missing.append(f'{rel}: {old[:60]!r}')
        return
    n = text.count(old)
    if n != count:
        missing.append(f'{rel}: expected {count} but found {n} for {old[:60]!r}')
        return
    p.write_text(text.replace(old, new), encoding='utf-8')
    changed.append(rel)


# ---------- 1) 레버리지 상한 10배 ----------
rep('api-server/src/services/trade-automation.types.ts',
    'export const BITGET_LEVERAGE_OPTIONS: readonly BitgetLeverage[] = Object.freeze([1, 2, 3, 4, 5, 6, 7] as const);',
    'export const BITGET_LEVERAGE_OPTIONS: readonly BitgetLeverage[] = Object.freeze([1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const);')

rep('api-server/src/services/backtest-engine.service.ts',
    'maximumConcurrentPositions: 5, maximumTradesPerDay: 100, maximumLeverage: 7 });',
    'maximumConcurrentPositions: 5, maximumTradesPerDay: 100, maximumLeverage: 10 });')
rep('api-server/src/services/backtest-engine.service.ts',
    "'코인선물 레버리지는 1~7배만 지원합니다.'",
    "'코인선물 레버리지는 1~10배만 지원합니다.'")

rep('api-server/src/services/four-market-auto-readiness.service.ts',
    '  readonly leverage: 2 | 3 | 4 | 5 | 6 | 7 | null;',
    '  readonly leverage: 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | null;')
rep('api-server/src/services/four-market-auto-readiness.service.ts',
    '    || input.providerEvidence.leverage > 7',
    '    || input.providerEvidence.leverage > 10')
rep('api-server/src/services/four-market-auto-readiness.service.ts',
    '          ? input.providerEvidence.leverage as 2 | 3 | 4 | 5 | 6 | 7',
    '          ? input.providerEvidence.leverage as 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10')

rep('api-server/src/services/owner-live-verification-order.service.ts',
    '  // Bitget 은 격리마진 + 2~7배만.',
    '  // Bitget 은 격리마진 + 2~10배만.')
rep('api-server/src/services/owner-live-verification-order.service.ts',
    'if (!Number.isInteger(leverage) || leverage < 2 || leverage > 7) {',
    'if (!Number.isInteger(leverage) || leverage < 2 || leverage > 10) {')

rep('api-server/src/services/crypto-live-arm.service.ts',
    'if (!Number.isInteger(leverage) || leverage < 2 || leverage > 7) {',
    'if (!Number.isInteger(leverage) || leverage < 2 || leverage > 10) {')

rep('api-server/src/services/evidence-backed-auto-strategy-catalog.service.ts',
    '  futuresMaxLeverage: 7;', '  futuresMaxLeverage: 10;')
rep('api-server/src/services/evidence-backed-auto-strategy-catalog.service.ts',
    '  futuresMaxLeverage: 7,', '  futuresMaxLeverage: 10,')
rep('api-server/src/services/evidence-backed-auto-strategy-catalog.service.ts',
    "'isolated margin, 2~7x 상한은 별도 Risk Engine이 강제'",
    "'isolated margin, 2~10x 상한은 별도 Risk Engine이 강제'")

rep('api-server/src/routes/crypto-auto.ts',
    "'레버리지는 2~7배 정수만 허용됩니다.'",
    "'레버리지는 2~10배 정수만 허용됩니다.'", count=2)

rep('api-server/src/services/trade-automation-risk.service.ts',
    '  // 저장 계약: 정책에 저장되는 레버리지는 항상 역할 상한(회원 3x/관리자 7x) 이내다.',
    '  // 저장 계약: 정책에 저장되는 레버리지는 항상 역할 상한(회원·관리자 10x) 이내다.')
rep('api-server/src/services/trade-automation-risk.service.ts',
    '    // Administrator 4x-7x values remain exact; member values above 3x are\n    // reduced to the member ceiling before any Paper or Live worker sees them.',
    '    // Administrator and member 1x-10x values are stored exact; anything above\n    // the role ceiling is reduced before any Paper or Live worker sees it.')

rep('api-server/scripts/verify-production-automatic-trading-gate.mjs',
    "requireText(tradeTypes, 'PRODUCTION_MEMBER_MAX_BITGET_LEVERAGE = 3', 'AUTO_GATE_MEMBER_LEVERAGE_LIMIT_MISSING');",
    "requireText(tradeTypes, 'PRODUCTION_MEMBER_MAX_BITGET_LEVERAGE = 10', 'AUTO_GATE_MEMBER_LEVERAGE_LIMIT_MISSING');")
rep('api-server/scripts/verify-production-automatic-trading-gate.mjs',
    "requireText(tradeTypes, 'PRODUCTION_ADMIN_MAX_BITGET_LEVERAGE = 7', 'AUTO_GATE_ADMIN_LEVERAGE_LIMIT_MISSING');",
    "requireText(tradeTypes, 'PRODUCTION_ADMIN_MAX_BITGET_LEVERAGE = 10', 'AUTO_GATE_ADMIN_LEVERAGE_LIMIT_MISSING');")

# --- 테스트: 상한 초과 케이스 8 -> 11 ---
rep('api-server/src/services/backtest-engine.service.test.ts',
    "test('request validation rejects more than 7x leverage', () => assert.throws(() => validateBacktestRequest(request({ leverage: 8 })), /레버리지/));",
    "test('request validation rejects more than 10x leverage', () => assert.throws(() => validateBacktestRequest(request({ leverage: 11 })), /레버리지/));")
rep('api-server/src/services/four-market-auto-readiness.test.ts',
    "test('Bitget futures requires 2x-7x isolated evidence while preserving 7x in the frozen plan', () => {",
    "test('Bitget futures requires 2x-10x isolated evidence while preserving 7x in the frozen plan', () => {")
rep('api-server/src/services/four-market-auto-readiness.test.ts',
    '    { ...(zeroFunding.providerEvidence as Extract<FourMarketAutoProviderEvidence, { kind: \'BITGET\' }>), leverage: 8 },',
    '    { ...(zeroFunding.providerEvidence as Extract<FourMarketAutoProviderEvidence, { kind: \'BITGET\' }>), leverage: 11 },')
rep('api-server/src/services/owner-live-verification-order.service.test.ts',
    "test('비트겟은 격리마진 + 2~7배만 허용한다', () => {",
    "test('비트겟은 격리마진 + 2~10배만 허용한다', () => {")
rep('api-server/src/services/owner-live-verification-order.service.test.ts',
    "    ownerVerificationOrderDecision(bitget({ leverage: 8 }), baseEnv()).reasonCode,",
    "    ownerVerificationOrderDecision(bitget({ leverage: 11 }), baseEnv()).reasonCode,")
rep('api-server/src/services/crypto-live-arm.service.test.ts',
    "  assert.equal(cryptoLiveArmDecision(plan({ leverage: 8 }), arm(), now).blockCode,",
    "  assert.equal(cryptoLiveArmDecision(plan({ leverage: 11 }), arm(), now).blockCode,")
rep('api-server/src/services/formula-ai-live-exception.service.test.ts',
    '  overLeverage.leverage = 8 as never;',
    '  overLeverage.leverage = 11 as never;')
rep('api-server/src/services/futures-live-limited-capability.service.test.ts',
    "test('futures live rejects non-Bitget, crossed margin, and leverage outside 2x-7x', () => {",
    "test('futures live rejects non-Bitget, crossed margin, and leverage outside 2x-10x', () => {")
rep('api-server/src/services/futures-live-limited-capability.service.test.ts',
    "    plan({ leverage: 8 }),\n    'ORDER_CREATE',",
    "    plan({ leverage: 11 }),\n    'ORDER_CREATE',")

# --- 통합 테스트: 회원 3배 상한 -> 10배 ---
rep('api-server/src/services/trade-automation-integration.test.ts',
    "test('Bitget caps members at 3x, preserves administrator 2x-7x, and keeps risk checks explicit', () => {\n  for (const leverage of [2, 3] as const) {\n    assert.equal(\n      normalizeTradingPolicy({ ...DEFAULT_TRADING_POLICY, bitgetLeverage: leverage }).bitgetLeverage,\n      leverage,\n    );\n  }\n  for (const leverage of [4, 5, 6, 7] as const) {\n    assert.equal(\n      normalizeTradingPolicy({ ...DEFAULT_TRADING_POLICY, bitgetLeverage: leverage }).bitgetLeverage,\n      3,\n    );\n    assert.equal(\n      normalizeTradingPolicy(\n        { ...DEFAULT_TRADING_POLICY, bitgetLeverage: leverage },\n        PRODUCTION_ADMIN_MAX_SINGLE_ENTRY_KRW,\n      ).bitgetLeverage,\n      leverage,\n    );\n  }\n  assert.throws(\n    () => normalizeTradingPolicy({ ...DEFAULT_TRADING_POLICY, bitgetLeverage: 8 as 7 }),",
    "test('Bitget keeps member and administrator leverage exact up to 10x, and keeps risk checks explicit', () => {\n  for (const leverage of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const) {\n    assert.equal(\n      normalizeTradingPolicy({ ...DEFAULT_TRADING_POLICY, bitgetLeverage: leverage }).bitgetLeverage,\n      leverage,\n    );\n    assert.equal(\n      normalizeTradingPolicy(\n        { ...DEFAULT_TRADING_POLICY, bitgetLeverage: leverage },\n        PRODUCTION_ADMIN_MAX_SINGLE_ENTRY_KRW,\n      ).bitgetLeverage,\n      leverage,\n    );\n  }\n  assert.throws(\n    () => normalizeTradingPolicy({ ...DEFAULT_TRADING_POLICY, bitgetLeverage: 11 as never }),")
rep('api-server/src/services/trade-automation-integration.test.ts',
    "  const policy = normalizeTradingPolicy(\n    { ...DEFAULT_TRADING_POLICY, bitgetLeverage: 7 },\n    PRODUCTION_ADMIN_MAX_SINGLE_ENTRY_KRW,\n  );",
    "  const policy = normalizeTradingPolicy(\n    { ...DEFAULT_TRADING_POLICY, bitgetLeverage: 10 },\n    PRODUCTION_ADMIN_MAX_SINGLE_ENTRY_KRW,\n  );")
rep('api-server/src/services/trade-automation-integration.test.ts',
    "quoteAmount: null, estimatedKrw: 100_000, leverage: 8, marginMode: 'isolated',",
    "quoteAmount: null, estimatedKrw: 100_000, leverage: 11, marginMode: 'isolated',")
rep('api-server/src/services/trade-automation-integration.test.ts',
    "  const maxAllowed = evaluateTradingPlan({ ...input, leverage: 7,\n    marketSnapshot: { ...input.marketSnapshot, existingPositionSide: null } },\n  policy, { emergencyStopped: false, serverLiveEnabled: true });",
    "  const maxAllowed = evaluateTradingPlan({ ...input, leverage: 10,\n    marketSnapshot: { ...input.marketSnapshot, existingPositionSide: null } },\n  policy, { emergencyStopped: false, serverLiveEnabled: true });")
rep('api-server/src/services/trade-automation-integration.test.ts',
    "  const memberPolicyLimit = evaluateTradingPlan({ ...input, leverage: 7,\n    marketSnapshot: { ...input.marketSnapshot, existingPositionSide: null } },\n  normalizeTradingPolicy({ ...DEFAULT_TRADING_POLICY, bitgetLeverage: 3 }),",
    "  const memberPolicyLimit = evaluateTradingPlan({ ...input, leverage: 10,\n    marketSnapshot: { ...input.marketSnapshot, existingPositionSide: null } },\n  normalizeTradingPolicy({ ...DEFAULT_TRADING_POLICY, bitgetLeverage: 3 }),")

# --- 스모크: 회원 상한 3배 -> 10배 ---
rep('api-server/src/routes/trade-automation.smoke.test.ts',
    "test('member Bitget leverage stops at 3x while an administrator can save exact 7x', async () => {",
    "test('member Bitget leverage is stored exact up to 10x while above 10x is rejected', async () => {")
rep('api-server/src/routes/trade-automation.smoke.test.ts',
    "    assert.equal(cappedBody.leverage.applied, 3);\n    assert.equal(cappedBody.leverage.maximumLeverage, 3);\n    assert.equal(cappedBody.policy.bitgetLeverage, 3);",
    "    assert.equal(cappedBody.leverage.applied, 4);\n    assert.equal(cappedBody.leverage.maximumLeverage, 10);\n    assert.equal(cappedBody.policy.bitgetLeverage, 4);")
rep('api-server/src/routes/trade-automation.smoke.test.ts',
    "    assert.equal(cappedBody.leverage.capped, true);",
    "    assert.equal(cappedBody.leverage.capped, false);")

# ---------- 2) 트레이딩 탭 방식 판정 칸 제거 ----------
tdash = ROOT / 'stock-analyzer/src/components/pixel/trading-dashboard.tsx'
text = tdash.read_text(encoding='utf-8')
start_marker = '      {/* 4) 방식 판정(그리드/추세) — 주문 없음 */}'
end_marker = '      {/* 5) 제어 스위치는 상단 MarketRunControls 한 곳으로 통합했다.'
if start_marker in text and end_marker in text:
    s = text.index(start_marker)
    e = text.index(end_marker)
    text = text[:s] + text[e:]
    changed.append('trading-dashboard: panel removed')
else:
    missing.append('trading-dashboard: regime panel markers not found')

memo_start = '  const regime = useMemo(() => {'
memo_end = '  }, [candles, capitalKrw, futures, policyLeverage, capitalSharePercent]);\n'
if memo_start in text and memo_end in text:
    s = text.index(memo_start)
    e = text.index(memo_end) + len(memo_end)
    text = text[:s] + text[e:]
    changed.append('trading-dashboard: regime memo removed')
else:
    missing.append('trading-dashboard: regime memo markers not found')

text = text.replace("import { decideRegime } from '@/lib/grid-regime-plan';\n", '')
text = text.replace(
    '  const { statusLoading, capitalKrw, marketLabel, candles, onOpenSettings, blocked, onResumed, futures, capitalSharePercent, policyLeverage } = props;',
    '  const { statusLoading, marketLabel, onOpenSettings, blocked, onResumed } = props;')
if 'useMemo' not in text.split('from \'react\'')[1]:
    text = text.replace("import { useCallback, useEffect, useMemo, useState } from 'react';",
                        "import { useCallback, useEffect, useState } from 'react';")
tdash.write_text(text, encoding='utf-8')

# ---------- 3) 차트 상단 추세 칩 ----------
tc = ROOT / 'stock-analyzer/src/components/pixel/trading-console.tsx'
text = tc.read_text(encoding='utf-8')
text = text.replace(
    "import { TradingDashboard } from '@/components/pixel/trading-dashboard';",
    "import { TradingDashboard } from '@/components/pixel/trading-dashboard';\nimport { decideRegime } from '@/lib/grid-regime-plan';", 1)
text = text.replace(
    "  const chartStatusTone = chartClosedStale ? 'idle' : STATUS_TONE[dataStatus];",
    "  const chartStatusTone = chartClosedStale ? 'idle' : STATUS_TONE[dataStatus];\n"
    "  // 차트 상단에 시장추세를 짧게 붙인다(확정봉 60개 미만이면 '관망').\n"
    "  const chartRegime = decideRegime(\n"
    "    (candles ?? []).map((row) => ({ time: row.time, open: row.open, high: row.high, low: row.low, close: row.close, volume: row.volume ?? null })),\n"
    "    policy?.totalCapitalKrw ?? null,\n"
    "    { leverage: policy?.bitgetLeverage ?? undefined, capitalSharePercent: policy?.maxAssetPercent ?? undefined },\n"
    "  );\n"
    "  const chartTrend = chartRegime.regime === 'TREND_UP'\n"
    "    ? { label: '상승추세', tone: 'ok' as const }\n"
    "    : chartRegime.regime === 'TREND_DOWN'\n"
    "      ? { label: '하락추세', tone: 'error' as const }\n"
    "      : chartRegime.regime === 'RANGE'\n"
    "        ? { label: '횡보', tone: 'warn' as const }\n"
    "        : { label: '관망', tone: 'idle' as const };", 1)
text = text.replace(
    "        right={<PixelChip tone={chartStatusTone}>{chartStatusLabel}</PixelChip>}",
    "        right={<>\n"
    "          <PixelChip tone={chartStatusTone}>{chartStatusLabel}</PixelChip>\n"
    "          <span data-testid=\"chart-trend-label\" data-chart-trend={chartRegime.regime}>\n"
    "            <PixelChip tone={chartTrend.tone}>{chartTrend.label}</PixelChip>\n"
    "          </span>\n"
    "        </>}", 1)
tc.write_text(text, encoding='utf-8')

print('CHANGED:', len(changed))
print('MISSING:', missing if missing else 'none')
sys.exit(1 if missing else 0)
