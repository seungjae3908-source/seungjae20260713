# 9차 자율 실행 사이클 보고서 — E2E-BACKTEST-COST-PARITY

- 기간: 2026-12-02 (KST)
- 선택 경로: 8차 `tools/app-audit/next-task.mjs` 자동 선택 → `E2E-BACKTEST-COST-PARITY` (P3, OPEN, approvalRequired=false)
- 체인: 8차 E2E-AUTOMATION-WORKER-STATE → **9차 E2E-BACKTEST-COST-PARITY**
- 원칙 준수: 읽기 전용 probe로 불일치를 먼저 수치 확정 → 입증된 것만 최소 수정. 서비스·배포·PM2·실주문·거래소 쓰기 0건, `executionAuthority=NONE`, `liveTrading=false` 유지.

## 1. 검증 방법

`tools/app-audit/out/probe-backtest-cost-parity.mjs` (순수 계산, 코드 수정 없음)로 백테스트 가정 비용 공식과 Paper 정산 비용 공식을 **동일 입력**에 적용해 대조했다.

입력: reference 100, quantity 10, fundingRate 0.0001/8h, slippageRate 0.0005.

| 항목 | 결과 |
|---|---|
| 펀딩비 | 5/5 보유시간에서 불일치 |
| 슬리피지 | 4/4 조합 delta 0 (일치) |
| costPolicyRef 세금 | 세율 3종 → 현재 ref 1종(구분 불가) |

## 2. 점검 결과 및 실제 수정

| # | 항목 | 판정 | 근거(실측) |
|---|---|---|---|
| F1 | 펀딩 구간 floor(정수) vs 연속(소수) | **FIXED** | 4시간 보유: Paper 0.05 vs 백테스트 0. 20시간: Paper 0.25 vs 백테스트 0.2001 |
| F2 | 펀딩 기준액 슬리피지 포함 vs 참조가 | **FIXED** | 8시간: 슬리피지 포함 notional로 0.00005 초과 부과 |
| F3 | KR 매도세가 costPolicy 해시에 미포함 | **FIXED** | taxRate 0/0.002/0.003 → 동일 costPolicyRef 1개 |
| F4 | Paper 8개 비용 컴포넌트 vs 백테스트 4개 | **FIXED** | `modeledCostComponents` 4개 선언, 나머지 4개 parity 주장 차단 |
| F5 | 슬리피지 산출 방식 | **NO_CHANGE_VERIFIED** | long/short × 이익/손실 4조합 delta 0 → 재작성 불필요 |

### 최소 수정 diff (3개 파일)

`api-server/src/services/backtest-engine.service.ts` — `exitPosition()`
```diff
-const intervals = ... Math.max(0, Math.floor((exitTime - position.entryTime) / intervalMs)) ...
-const fundingCost = position.notionalValue * fundingRate * intervals * (long ? 1 : -1);
+const fundingPeriods = ... Math.max(0, (exitTime - position.entryTime) / intervalMs);
+const fundingCost = position.rawEntryPrice * position.quantity * fundingRate * fundingPeriods * (long ? 1 : -1);
```
- 경고 문구: `펀딩비는 보유시간에 비례해 연속으로 계산합니다(Paper 정산과 동일).`

`api-server/src/services/backtest-paper-handoff.service.ts`
```diff
+export function backtestCostPolicy(request) {
+  return { ...5개 기존 필드,
+    taxRate: request.taxRate ?? (kr-stock ? KR_STOCK_SELL_TAX_RATE : 0),
+    modeledCostComponents: ['commission','tax','slippage','funding'] };
+}
-const costPolicy = { ...5개 필드만 ... };
+const costPolicy = backtestCostPolicy(request);
```

`api-server/src/services/backtest-cost-parity.test.ts` (신규 8 테스트) + `api-server/test.mjs` unit 그룹 등록.

## 3. 신규 회귀 테스트 (8/8 PASS)

1. 4시간·20시간 펀딩이 연속 구간으로 부과(과거 floor=0/2구간 회귀 방지)
2. 펀딩 기준액이 슬리피지 이전 참조가 기준(슬리피지 포함 시 실패하도록 역검증)
3. **백테스트 펀딩 == 실제 Paper 엔진 정산 펀딩** (동일 4시간 보유, 단위당 비용 일치)
4. 숏 펀딩 수취 부호 및 크기
5. 슬리피지: 백테스트 `slippageCost` == Paper `adverseFillPrice` 기반 비용 (4/4)
6. 보고 합계(totalFunding/totalSlippage/totalFees) == 거래별 합
7. costPolicyRef가 세율 가정을 분리(기본 KR 세율 == 명시 0.002)
8. `modeledCostComponents`가 4개만 주장, spread/latency/liquidityImpact/partialFillImpact 미주장

## 4. 전체 검증 결과

| 항목 | 결과 |
|---|---|
| 백엔드 타입체크 | PASS |
| 백엔드 unit | **2805/2805 PASS** (8차 2797 + 신규 8) |
| 비용 parity 테스트 | 8/8 PASS |
| 프론트 타입체크 | PASS |
| 프론트 unit | 383/383 PASS |
| 프론트 빌드 | PASS |

## 5. 보호 대상 무결성 (전후 동일)

| 대상 | 값 |
|---|---|
| HEAD | `1c9124231` |
| 크론 | 42줄 / `d4fb761517bd…` |
| BTC Grid 데몬 | PID 4022323 생존 |
| FROZEN.sha256 | `e9417a2f5a33c0764a7d…` |
| PM2 | 26 online |
| healthz | 200 (:8080) |
| 15m Virgin Holdout / 1H research_hold | 봉인 유지 |
| `run-research-loop.js` | 미수정 |
| 배포·PM2 재시작·main 병합·push | 0건 |

수정 파일은 `api-server` 서비스 3개(+test.mjs)로 한정되며 `market-prediction-lab`·`/root/btc-grid-3regime`·크론·데몬은 건드리지 않았다.

## 6. BLOCKED 유지 (PASS 위장 없음)

`P0-DEPLOY-SHA-LINEAGE`, `P1-AUTHENTICATED-READONLY-PROBE`(111건 미검증 API), `P2-2-MOBILE-PC-UI-VERIFY`, `E2E-AUTHENTICATED-USER-FLOW`, `P3-RESEARCH-LOOP-HASH`, `P3-STAGE6-H1` — 승인/세션/Holdout 개봉 필요로 BLOCKED 유지.

## 7. 큐 갱신 및 10차 자동 선택

- `E2E-BACKTEST-COST-PARITY` → **DONE** (completedRound 9, evidenceRefs 추가)
- counts: total 22 / OPEN 4 / DONE 12 / BLOCKED 6
- `node tools/app-audit/next-task.mjs --json` → **`E2E-RESEARCH-RESULT-LEDGER`** (P3, OPEN, approvalRequired=false)
  - 다음 사이클: AI 연구 결과 ↔ append-only 실험 원장 일치 검증
