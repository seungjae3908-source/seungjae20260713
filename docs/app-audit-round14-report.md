# 14차 자율 실행 사이클 — P3-SIGNAL-EVAL-SAMPLE-PRODUCER

12차에서 발견한 "4시장 signal-eval 표본이 **표본 부족이 아니라 데이터 결측**으로 평가 불가" 문제의 **생산 공백**을 고쳤다.
원천(스캐너)은 손절가·목표가·확정 봉 시각을 이미 계산하고 있었지만, 브리지가 그중 일부를 버리고 있었다.

## 1. 원인 — 브리지가 증거를 버렸다

실제 스캐너 산출물 `/root/futures_scan_latest.json`의 후보에는 `entryRef`·`stopRef`·**`targetRef`·`targetPct`·`barTs`·`lastBarTs`·`grade`**가 모두 있었다.
그러나 `sync_bridge_candidates.mjs`는 `entryRef`/`stopRef`/`score`/`tags`만 넘겨 `candidates.json`에서 **목표가와 확정 봉 시각이 사라졌고**, 하류 signal-eval 표본은 항상 `TARGET1_MISSING`·`DATA_TIMESTAMP_INVALID`가 됐다.

## 2. 실제 이력 재집계 (읽기 전용, 쓰기 0회)

`/root/signals_history.jsonl` 1,287 사이클 · (symbol, barTs, signal) 중복 제거 **421건** 자연 후보:

| 관점 | 자연 표본 | 평가 가능 | MISSING | 결측 사유 |
|---|---|---|---|---|
| 수정 전(브리지 산출물: target/barTs 없음) | 421 | **0** | 421 | TARGET1_MISSING·DATA_TIMESTAMP_INVALID |
| 수정 후(스캐너 증거 보존) | 421 | **349 (82.9%)** | 72 | TARGET1_MISSING·DATA_TIMESTAMP_INVALID (targetRef 도입 이전 구형 후보) |

probe: `tools/app-audit/out/probe-signal-eval-producer.ts` → `probe-signal-eval-producer.json` (writesPerformed 0).

시장별: **CRYPTO_FUTURES** 자연 421 / 평가가능 0→349 / MISSING 72.
KR_STOCK·US_STOCK·CRYPTO_SPOT 피드는 보호 대상 실시간 검색기(`/root/watch_*_signals.mjs`)가 생산하므로 **이번 라운드에서 변경하지 않았고 MISSING 유지**(12차 수치: 800/1,000/2,000건 결측). 보호 조건을 우회하지 않기 위해 후속 BLOCKED 항목으로 등록했다.

## 3. 수정 내역 (최소·추가형)

| 파일 | 성격 | 내용 |
|---|---|---|
| `api-server/src/lib/scanner-bridge-signal.mjs` (신규) | 순수 변환 | `toBridgeSignal` / `naturalSampleEvidence` / `toBridgePayload`. 스캐너가 계산한 값만 전달하고, 없으면 null. 결측 사유는 12차 `signalEvaluability`와 **동일 어휘** 사용 |
| `api-server/sync_bridge_candidates.mjs` | 브리지 | 변환 로직을 순수 모듈로 위임, `target`·`targetPct`·`stopDistPct`·`barTime`·`dataTimestamp`·`grade` 필드 추가. 상태 계약(NO_SCAN/STALE_SCAN/NO_SIGNAL/SIGNALS)과 진입/손절/점수/방향 의미는 그대로 |
| `api-server/src/lib/scanner-bridge-signal.d.ts` (신규) | 타입 | `.mjs` 모듈 선언(기존 `*four-market-paper-sampler-v1.js` 패턴과 동일) |
| `api-server/src/services/scanner-bridge-natural-sample.test.ts` (신규) | 회귀 6건 | 증거 보존, 12차 규칙과 판정 동치, 결측 사유 코드, 방향 미생성, NO_SCAN/STALE/NO_SIGNAL 계약 |
| `api-server/test.mjs` | CI | 신규 계약 테스트를 unit 레인에 등록 |

안전 장치: 브리지는 **자기 실행 시에만** 타이머를 시작하도록 가드(`import` 안전), `checkAndSync` export로 테스트 가능. 값이 0/음수인 가격은 `null`로 남겨 유효하지 않은 가격이 하류로 흘러가지 않게 했다(추정·기본값 생성 없음).

## 4. 검증

- 신규 계약 테스트 **6/6 PASS**, 백엔드 unit **2833/2833 PASS**(2,827 + 6), backend typecheck **PASS**
- frontend typecheck **PASS**, unit **397/397 PASS**, build **PASS**
- 13차 타이밍 플레이크 하네스 재확인 **0/24 실패**(수정 유지)

## 5. 운영 적용 범위 (정직 고지)

- `bridge-sync`는 PM2 **online으로 구 코드를 실행 중**이다. 파일 수정은 **다음 자연 재시작부터** 적용되며, 보호 조건에 따라 **PM2 재시작·배포를 하지 않았다**. 따라서 `candidates.json`은 당분간 target/barTs 없이 생성된다(수치는 probe로만 검증).
- 스캐너 피드(KR/US/SPOT)와 `latest_scanner_signals.json`은 보호 대상 생산자 소관 → MISSING 유지, 후속 **BLOCKED** 항목 등록.
- 실주문·executionAuthority 변경 없음(NONE 유지).

## 6. 인벤토리 · 큐 갱신 및 15차 선택

- 인벤토리: `auditRound='round14'`, `audit14`(probe·시장별 표본 수치·테스트) 추가
- 큐: `P3-SIGNAL-EVAL-SAMPLE-PRODUCER` → **DONE**(round 14, evidence 5건, 결과 요약)
- 신규: `P3-SCANNER-FEED-EVAL-EVIDENCE` **BLOCKED**(승인 필요, 보호 프로세스), `P3-SIGNAL-EVAL-EVENT-PRODUCER` **OPEN**
- counts: total **26** / OPEN **2** / DONE **17** / BLOCKED **7**
- BLOCKED 유지: P0-DEPLOY-SHA-LINEAGE, P1-AUTHENTICATED-READONLY-PROBE, P2-2-MOBILE-PC-UI-VERIFY, E2E-AUTHENTICATED-USER-FLOW, P3-RESEARCH-LOOP-HASH, P3-STAGE6-H1 + 신규 P3-SCANNER-FEED-EVAL-EVIDENCE
- `next-task.mjs` → **`P3-SIGNAL-EVAL-EVENT-PRODUCER`** (15차 자동 선택)

## 7. 보호 대상 무결성 (전후 동일)

HEAD `1c9124231` · crontab 42줄 `d4fb761517bd…` · BTC Grid 데몬 PID 4022323 생존 · funding-v2 `923103039780502db694…` · derivatives `c63bc2256862474e7eb6…` · protected-manifest `de7a7335cbdc9f373cab…` · Stage2 SHA256SUMS **42/42 OK** · PM2 **26 online** · healthz **200**(:8080).
배포 0 · PM2 재시작 0 · main 병합 0 · push 0 · 실주문 0.
