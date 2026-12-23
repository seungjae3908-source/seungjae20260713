# 15차 자율 실행 사이클 — P3-SIGNAL-EVAL-EVENT-PRODUCER

스캐너 자연 후보를 지속 signal-eval 이벤트/아웃컴 원장으로 연결하는 **생산 경로**를 만들고, 멱등성·시각 순서·방향·결측 보존·사후 확정 원칙을 계약으로 고정했다.
실제 스캐너 이력(1,287 사이클)에 그대로 통과시켜 수치로 검증했으며, 디스크 쓰기는 0회다.

## 1. 실제 데이터 검증 (읽기 전용, 메모리 저장소만)

probe: `tools/app-audit/out/probe-signal-eval-event-plan.ts` → `probe-signal-eval-event-plan.json`

| 항목 | 결과 |
|---|---|
| 이력 사이클 | 1,287 (`/root/signals_history.jsonl`) |
| 계획된 이벤트 인스턴스 | **532** |
| 고유 signalId | **351** (중복 **181건 접힘** — 15m 스캐너가 같은 확정봉 후보를 사이클마다 재게시) |
| 결측으로 skip | **2,046건** (TARGET1_MISSING·DATA_TIMESTAMP_INVALID — targetRef 도입 이전 후보) |
| 계획 오류 | 0 |
| 현재 산출물 | 2 이벤트(MEMEUSDT·VANAUSDT, LONG, entry/stop/target·확정봉 시각 보존, SCALP, authority NONE) |
| 멱등성 | 같은 이벤트 2회 기록 → inserted 2 / unchanged 2 (중복 0) |
| 조기 확정 차단 | 확정봉 이전 평가 → `SCANNER_OUTCOME_EVALUATED_BEFORE_FIRST_CLOSED_BAR` |
| 사후 확정 경로 | 확정봉 이후 1봉으로 Outcome 생성 확인(경로 확인용 합성봉, 원장 기록 없음) |

## 2. 계약으로 고정한 원칙

- **식별자**: `signalId = scan-<sha256(symbol|barTs|side|granularity|entry|stop|target)[:32]>` — 재실행·재시작·재게시에도 동일.
- **타임스탬프 순서**: `featureCutoff = dataTimestamp(확정봉) ≤ signalTimestamp(scannedAt) ≤ createdAt`. 확정봉이 신호 시각보다 뒤면 `SCANNER_SIGNAL_DATA_AFTER_SIGNAL`, 미래 유출은 `FUTURE_LEAKAGE`.
- **방향**: `LONG_CANDIDATE`/`SHORT_CANDIDATE` → LONG/SHORT 그대로 보존(선물 시장은 양방향 허용, `directionIntegrity` 위반 0).
- **결측**: 증거 미완 후보는 이벤트화하지 않고 `skipped[{symbol, missing[]}]`로 분리 — MISSING을 승/패/0으로 바꾸지 않는다.
- **사후 확정**: 확정봉 이후 봉이 하나도 없으면 Outcome을 만들지 않는다(`SCANNER_OUTCOME_WITHOUT_POST_SIGNAL_BARS`). 평가 시각 이후 봉은 사용하지 않는다.
- **미결 처리**: 목표/손절이 정의된 신호는 결정적 히트가 없으면 **EXPIRED**(종가 표류를 WIN으로 승격하지 않음). 같은 봉에서 목표·손절 동시 도달 시 `targetBeforeStop=null`(순서 미확정).
- **수익성 정직성**: 수량·비용 모델이 없으므로 `grossPnl`·`totalCost`·`netPnl`·`netReturnPercent`는 **null**. `grossReturnPercent`·MFE/MAE만 실측 기록.
- **재평가 방지**: `outcomeId = scan-outcome:<signalId>` 고정 → 같은 신호는 1건. 값이 다른 재해석은 `IDENTITY_CONFLICT`로 실패(표본 부풀리기 차단).

## 3. 변경 파일

| 파일 | 성격 |
|---|---|
| `api-server/src/services/scanner-natural-signal.service.ts` (신규) | 후보→이벤트 계획(`planScannerSignalEvents`), 증거 판정(`scannerCandidateEvidence`), 결정론적 id, identity(파라미터 해시·코드 SHA 40자 절단), 사후 확정(`buildScannerSignalOutcome`) |
| `api-server/src/services/scanner-natural-signal.service.test.ts` (신규) | 회귀 **12건** |
| `api-server/test.mjs` | unit 레인 등록 |

기존 12차 평가 엔진(`evaluateSignalOutcome`)과 영속 계약(`buildPersistentSignalEvent/Outcome`, `persist*`)은 **재작성하지 않고 그대로 사용**했다.

## 4. 검증

- 신규 계약 테스트 **12/12 PASS**, 백엔드 unit **2845/2845 PASS**(2,833 + 12), backend typecheck **PASS**
- 프론트 typecheck **PASS**, unit **397/397 PASS**, build **PASS**

## 5. 정직 고지(변경 없음)

- KR/US/SPOT 피드는 보호 대상 실시간 검색기(`watch_*`)가 생산 → 이 경로에 연결하지 않았고 **MISSING 유지**(`P3-SCANNER-FEED-EVAL-EVIDENCE` BLOCKED).
- `bridge-sync`는 PM2 **online으로 구 코드 실행 중**이며 재시작·배포하지 않았다(수정은 자연 재시작 시 적용).
- 평가 가능 표본 ≠ 수익성: net 손익은 비용·수량 모델 부재로 null이므로 수익성 근거가 될 수 없다.
- 실주문·executionAuthority 변경 없음(NONE 유지).

## 6. 인벤토리 · 큐 갱신 및 16차 선택

- 인벤토리: `auditRound='round15'`, `audit15`(이벤트 경로 수치·테스트) 추가
- 큐: `P3-SIGNAL-EVAL-EVENT-PRODUCER` → **DONE**(round 15, evidence 4건)
- 신규 OPEN: `P3-SIGNAL-EVAL-OUTCOME-BATCH`(확정 봉 수집·Outcome 확정 오프라인 배치)
- counts: total **27** / OPEN **2** / DONE **18** / BLOCKED **7**
- BLOCKED 7건 유지: P0-DEPLOY-SHA-LINEAGE, P1-AUTHENTICATED-READONLY-PROBE, P2-2-MOBILE-PC-UI-VERIFY, E2E-AUTHENTICATED-USER-FLOW, P3-RESEARCH-LOOP-HASH, P3-STAGE6-H1, P3-SCANNER-FEED-EVAL-EVIDENCE
- `next-task.mjs` → **`P3-SIGNAL-EVAL-OUTCOME-BATCH`** (16차 자동 선택)

## 7. 보호 대상 무결성 (전후 동일)

HEAD `1c9124231` · crontab 42줄 `d4fb761517bd…` · BTC Grid 데몬 PID 4022323 생존 · funding-v2 `923103039780502db694…` · derivatives `c63bc2256862474e7eb6…` · protected-manifest `de7a7335cbdc9f373cab…` · Stage2 SHA256SUMS **42/42 OK** · PM2 **26 online** · healthz **200**(:8080).
배포 0 · PM2 재시작 0 · main 병합 0 · push 0 · 실주문 0.
