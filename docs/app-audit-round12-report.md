# 12차 자율 실행 사이클 — P3-4MARKET-SIGNAL-EVAL

4개 시장(한국 주식 · 미국 주식 · 업비트 현물 · Bitget 선물)의 signal-eval 자연 표본을 **읽기 전용**으로 재집계하고,
평가 가능 표본과 MISSING 표본을 분리했다. 결론은 **"표본 부족"이 아니라 "평가 필요 데이터 결측(MISSING)"** 이다.
평가하지 못한 표본을 승/패/0으로 바꾸거나 수익성을 주장하지 않는다(profitabilityClaimAllowed=false, executionAuthority=NONE).

## 1. 4시장 자연 표본 재집계 (읽기 전용, 쓰기 0회)

출처: `api-server/latest_scanner_signals.json`(100 스냅샷), `/opt/stock-app/ops/shadow-multi/state/*/trades.jsonl`,
`*/paper-ledger.jsonl`, `api-server/candidates.json`, `market-prediction-lab/docs/research-loop/paper-forward/*.json`.
평가 규칙은 신규 `signalEvaluability()`(진입가·손절가·목표1·신호 시각·데이터 시각) 그대로 적용했다.
probe: `tools/app-audit/out/probe-4market-signal-eval.ts` → `probe-4market-signal-eval.json` (writesPerformed 0).

| 시장 | 방향 정책 | 자연 표본 | 평가 가능 | MISSING | 방향 위반 | 결측 사유(건수) |
|---|---|---|---|---|---|---|
| KR_STOCK | LONG_ONLY | 1,939 (피드 800 + shadow trade 1,139) | 0 | 1,939 | 0 | STOP_LOSS_MISSING 1,939 · TARGET1_MISSING 1,939 · DATA_TIMESTAMP_INVALID 1,939 · ENTRY_PRICE_INVALID 1,139 |
| US_STOCK | LONG_ONLY | 1,555 (피드 1,000 + trade 467 + shadow ledger 88) | 0 | 1,555 | 0 | 위와 동일(ENTRY_PRICE_INVALID 555) |
| CRYPTO_SPOT | LONG_ONLY | 2,260 (피드 2,000 + trade 260) | 0 | 2,260 | 0 | 위와 동일(ENTRY_PRICE_INVALID 1,256) |
| CRYPTO_FUTURES | LONG_SHORT | 3,007 (피드 3,000 + 후보 7) | 0 | 3,007 | 0 | STOP_LOSS_MISSING 3,000 · TARGET1_MISSING 3,007 · DATA_TIMESTAMP_INVALID 3,007 (후보는 진입가·손절가 존재) |
| **합계** | — | **8,761** | **0** | **8,761** | **0** | — |

- 자연 표본은 4시장 모두 30건 이상(`sampleSizeSufficient=true`)이지만, **평가 가능 표본은 0건**(`evaluableSampleSufficient=false`)이다.
- paper-forward 증거: KR/US/SPOT `ABSENT`(ledger 0), US는 `SHADOW_ONLY`(69/69, 전방 아님) → 전방 Paper 정산 표본 0.
- 인증 세션 없이 접근 가능한 지속 signal-performance 이벤트는 0건이며, 0건을 정상 표본으로 간주하지 않는다(`P1-AUTHENTICATED-READONLY-PROBE` BLOCKED 유지).
- 방향 일관성: 현물성 3시장은 LONG만 관측되어 위반 0. 방향 판정은 토큰(BUY/LONG)이 아니라 **부호**(`directionSign`: BUY·LONG=+1, SELL·SHORT=−1) 기준이며, 이는 `evaluateSignalOutcome`과 동일 규칙이다.

## 2. 발견 및 조치

| ID | 내용 | 상태 |
|---|---|---|
| F1 | read model이 자연/평가가능/MISSING을 분리하지 못함 → `SignalPerformanceMarketBreakdown`, `evaluableSignals`, `missingSignals`, `missingReasons`, `pendingSignals`, `outcomeCoverage`, `directionIntegrity`, `markets` 추가 | FIXED |
| F2 | 결측 사유 코드 부재 → `signalEvaluability()`(7종 사유) + `countReasons` 추가 | FIXED |
| F3 | 시장별 방향 정책/위반 미노출 → `directionPolicyOf`, `NEGATIVE_DIRECTIONS`, `directionIntegrity{violations, byMarket}` 추가 | FIXED |
| F4 | `signal-performance-persistence.service.test.ts` 16건이 `test.mjs` 어느 그룹에도 등록되지 않아 **CI에서 한 번도 실행되지 않음** → unit 레인 phase9 등록 | FIXED |
| F5 | 원천(스캐너·shadow trade·paper ledger)에 손절가·목표가·확정 데이터 시각이 없음 | NO_CHANGE_VERIFIED — 데이터 생산 공백이며 이번 라운드에서 생산 로직을 재작성하지 않음. 후속 OPEN `P3-SIGNAL-EVAL-SAMPLE-PRODUCER` 등록 |

변경 파일(3): `api-server/src/services/signal-performance-persistence.service.ts`(+108), `...service.test.ts`(+165/−2, 신규 6 테스트), `api-server/test.mjs`(+9 등록).
신규 산출물: `tools/app-audit/out/probe-4market-signal-eval.ts`, `probe-4market-signal-eval.json`, `verification-round12.json`.

## 3. 회귀 테스트

신규 6건(총 16/16 PASS):
1. 4시장 자연/평가가능/pending/MISSING 분리 집계 (KR 2/1/1, US 1/1/0, SPOT 1/1/0, FUT 2/2/0)
2. MISSING 표본을 승/패/0 버킷에 넣지 않고 사유 코드로 보고 (`STOP_LOSS_MISSING:1`, hitRate null, evidenceState INSUFFICIENT_SAMPLE)
3. LONG_ONLY 시장 SELL/SHORT → `directionIntegrity.violations=3`, CRYPTO_FUTURES SHORT는 위반 아님
4. `outcomeCoverage`가 실제 존재하는 증거만 계수(totalCosts는 일부 결측 시 null, 0으로 대체 금지)
5. 표본 없는 시장도 4행 유지(0/0/0/0, INSUFFICIENT_SAMPLE)
6. `signalEvaluability` 사유 코드(가격 0·음수, 시각 파싱 불가, 손절/목표 null)

## 4. 전체 검증

- backend typecheck **PASS** (`tsc -p tsconfig.json --noEmit`)
- backend unit **2827/2827 PASS**
- frontend typecheck **PASS** / frontend unit **397/397 PASS** / frontend build **PASS**
- 10차에서 보고한 bounded-work-pool 플레이크는 이번 전체 실행에서 **재발하지 않았으나** 미해결로 OPEN 유지(PASS 위장 없음)

## 5. 보호 대상 무결성 (전후 동일)

HEAD `1c9124231` · 브랜치 `agent/research-ui-markets-20261202` · crontab 42줄 `d4fb761517bd…` · BTC Grid 데몬 PID 4022323 생존 ·
funding-v2 `923103039780502db694…` · derivatives `c63bc2256862474e7eb6…` · protected-manifest `de7a7335cbdc9f373cab…` · Stage2 SHA256SUMS **42/42 OK** ·
PM2 **26 online** · healthz **200**(:8080). 배포 0 · PM2 재시작 0 · main 병합 0 · push 0 · 실주문 0 · executionAuthority NONE 유지.
`FROZEN.sha256`는 이 작업 트리에서 발견되지 않아 **확인 불가**로 기록한다(이전 기대값 유지 주장 없음).

## 6. 인벤토리 · 큐 갱신 및 13차 선택

- 인벤토리: `auditRound='round12'`, `audit12`(probe·markets·tests·nextAutoSelection) 추가
- 큐: `P3-4MARKET-SIGNAL-EVAL` → **DONE**(completedRound 12), 신규 OPEN `P3-SIGNAL-EVAL-SAMPLE-PRODUCER`
- counts: total **24** / OPEN **3** / DONE **15** / BLOCKED **6**
- BLOCKED 유지: P0-DEPLOY-SHA-LINEAGE, P1-AUTHENTICATED-READONLY-PROBE, P2-2-MOBILE-PC-UI-VERIFY, E2E-AUTHENTICATED-USER-FLOW, P3-RESEARCH-LOOP-HASH, P3-STAGE6-H1
- `next-task.mjs` → **`P3-WORK-POOL-TIMING-FLAKE`** (13차 자동 선택)
