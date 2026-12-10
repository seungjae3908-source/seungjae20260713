# 22차 자율 실행 사이클 — P3-SIGNAL-EVAL-RECOVERY-LEDGER

- 완료 시각: 2026-12-02T22:50Z (KST 2026-12-03 07:50)
- 계보: 21차 P3-SIGNAL-EVAL-MISSING-BAR-RECOVERY → **22차 P3-SIGNAL-EVAL-RECOVERY-LEDGER**
- 21차에서 남긴 HONEST_LIMIT(F4, "복구 리포트가 메모리 전용이라 재시작 후 같은 슬롯을 다시 조회한다")를 해소하는 라운드다. 별도 Stage 신설 없음.

---

## 1. 복구 영속 원장 구조

새 모듈: `api-server/src/services/scanner-recovery-ledger.service.ts` (`RECOVERY_LEDGER_VERSION = 'recovery-ledger-v1'`)

| 요소 | 구현 |
|---|---|
| 저장 형식 | append-only **JSONL** 한 파일(레코드 = 한 줄). |
| 원자성 | append 시 **전체 파일을 임시파일에 쓰고 `renameSync`로 교체**. 실패하면 이전 파일 그대로, temp 정리, `SCANNER_RECOVERY_LEDGER_WRITE_FAILED` 예외. |
| 동시성 | lock 파일(`openSync(lockPath,'wx')`)로 **프로세스 간 직렬화** + 기존 idempotencyKey 확인. 락 실패는 `SCANNER_RECOVERY_LEDGER_LOCK_TIMEOUT`으로 명시(조용한 통과 없음). |
| 멱등키 | `idempotencyKey = recover-<sha256(signalId|calendarId|slots).slice(0,32)>` (21차 산식 그대로). 같은 키면 아무 것도 쓰지 않고 기존 레코드 반환. |
| 손상 대응 | `corruptLines` / `reversals` / `duplicateKeys` / `truncatedTail`로 **명시 노출**하고 `read/get/summarize`는 `RecoveryLedgerIntegrityError`로 **fail-closed**. 빈 상태로 덮어쓰지 않는다(10차 원장 규약 재사용). |
| 데이터 식별 | `barHash = sha256(sourceTimestamp|open|high|low|close)`. 레코드 생성 시 **실제 원천 봉을 찾아 OHLC·원본 timestamp·슬롯 시각을 대조**하고, 부재·불일치면 `RecoveryLedgerDataMismatchError`로 **기록 자체를 거부**. |
| 재사용 | `ledger.get(key)`가 `VERIFIED` 레코드면 원천 재조회 없이 `rawBarsFromRecord()`(해시 재검증)로 봉을 복원. |

레코드 필드: `sequence · recordedAt · idempotencyKey · signalId · symbol · market · granularity · barMs · calendarId · source · window{fromIso,toIso} · missingSlotsBefore · recovered[{slotIso,sourceTimestamp,normalizedIso,open,high,low,close,barHash}] · residualSlots[] · unresolvedByFetchFailure[] · recoveredCount/residualCount/unresolvedCount · attemptCount · outcome · dataIntegrity · executionAuthority='NONE' · profitabilityClaimed=false`

기존 21차 모듈 수정은 **최소**: `RecoveryLedgerPort` / `RecoveryLedgerStatus` 추가, `recoverMissingBars`가 재사용·기록을 수행하고 실패를 `ledger.error`로만 노출(성공 위장 금지), `runScannerOutcomeBatchWithRecovery`가 `ledgerTotals{recorded,reused,failed}`를 반환. 봉 OHLC까지 원장에 보존해 0으로 채우는 가짜 봉을 만들지 않았다.

**연결 범위**: 스케줄러·API 라우트·DB에 연결하지 않았다(오프라인 계약만 검증). 원장 쓰기는 probe의 temp 디렉터리에만 발생했다.

---

## 2. 5대 필수 검증 — 전부 실측 PASS

probe: `tools/app-audit/out/probe-signal-eval-recovery-ledger.ts` → `.json` (애플리케이션/거래 경로 쓰기 0)

### ① 원자성

| 항목 | 결과 |
|---|---|
| 실패 주입 | `renameSync` → `EIO` |
| 예외 | `SCANNER_RECOVERY_LEDGER_WRITE_FAILED:EIO` |
| 원장 바이트 | **불변**(sha256 동일) |
| temp 잔여물 | **0** |
| 재시도 | 성공, 레코드 2건 |

### ② 동시 실행 충돌 (별도 OS 프로세스 4개)

| pid | inserted |
|---|---|
| 4178703 | **true** |
| 4178719 | false |
| 4178704 | false |
| 4178674 | false |

레코드 **1건**, `duplicateKeys []`, 모든 child가 동일 시점 `records: 1`을 관측.

### ③ 원장 손상 대응

손상 줄 삽입 → `corruptLines [3]`, `truncatedTail true`, 정상 레코드 2건은 보존, 읽기는 `RecoveryLedgerIntegrityError:SCANNER_RECOVERY_LEDGER_CORRUPT`, 원본 파일 내용 유지(빈 상태로 교체되지 않음).

### ④ 프로세스 재시작 (실제 child 프로세스)

| 항목 | 결과 |
|---|---|
| 부모 | pid 4178581, append inserted=true, 원장 sha256 `b0edb5fe…f43c` |
| child 1 | pid 4178815, `recordsBefore 1`, `reused true`, `fetches **0**` |
| child 2 | pid 4178851, `recordsBefore 1`, `reused true`, `fetches **0**` |
| 재시작 후 원장 sha256 | `b0edb5fe…f43c` → **바이트 동일** |
| idempotencyKey / 복구 봉 | 재시작 전후 **동일** (`recover-b29bfa42d1b8592fa9c63d2853727bc0`) |
| 레코드 수 / 중복 | **1건 / 중복 0**, 중복 Outcome 0 |

### ⑤ 원장–실제 데이터 정합성

원장 `barHash`를 **원천을 독립 재조회한 봉**과 대조 → 1/1 일치(`hashMismatch []`, `sourceMissing []`).
종가를 +1 변조한 봉은 `SCANNER_RECOVERY_LEDGER_VALUE_MISMATCH:2026-12-01T04:00:00.000Z`로 거부되고 원장 파일도 생성되지 않았다.

### 항등식·지표 분리

- `missingSlotsBefore = recovered + residual + unresolved` → **1 = 1 + 0 + 0**, `identityHolds true`.
- 복구 원장 건수(1)·복구 봉(1) vs **Outcome 확정 건수(12)** 를 별도 지표로 기록.

---

## 3. 실제 원천 검증 (실 캔들, 합성/보간 없음)

| 항목 | 값 |
|---|---|
| 시장/심볼/봉 | KR_STOCK 005930, 1h |
| 원천 / 달력 | `yahoo-public:chart` / KRX `krx-calendar-v1` (CURATED) |
| fetched / accepted | 12 / 11 |
| 1차 응답 전달 유실 | 1봉(원천 자체는 정상) |
| 공백 분류 | MISSING 1 / SESSION_BREAK 1 / UNVERIFIED 0 |
| 복구 | recovered **1**, residual 0, unresolved 0 |
| 원본 timestamp / 정규화 | `1796097600` (원천 초) / `2026-12-01T04:00:00.000Z` |

18차 확정 보존(원장을 배치에 연결한 상태): 같은 평가 시각 재실행 **11/11 동일**(불일치 0, 미재현 0), `input 12 = accounted 12` 항등식 성립, 확정 12 / 미결 0 / 결측 0 / 충돌 0 / 오류 0. 더 늦은 시각 재실행은 12건 CONFLICT로 분리되고 **저장 Outcome 12/12 바이트 동일**(덮어쓰기 없음).

---

## 4. 실제 수정 내역

| ID | 내용 |
|---|---|
| F1 | 원장 영속화 신규 구현(위 §1). |
| F2 | `rawBarsFromRecord`가 정규화 ISO만 돌려줘 재시작 전후 봉이 `deepEqual`이 아니던 문제 → 원본 `sourceTimestamp` + 원래 ms `timestamp`를 함께 복원. |
| F3 | `truncatedTail`이 "개행 없이 끝나는 파일"만 잡던 문제 → 마지막 논리 레코드가 손상되면 꼬리 손상으로 노출. |
| F4 | 리포트 OHLC와 실제 봉 값이 달라도 통과하던 구멍 → `VALUE_MISMATCH`로 기록 거부. |
| F5 | 관측: 24h 시장(CRYPTO_FUTURES)은 달력으로 MISSING을 증명할 수 없어 18차 배치에서 `recoveryTotals`/`ledgerTotals`가 0 — 복구 실패가 아니라 "증명 불가 구간은 재조회하지 않는다"는 계약의 결과. → **23차 과제로 등록**. |

기존 정상 로직 재작성 없음. 15~21차 계약(확정봉 이후 확정, EXPIRED, `targetBeforeStop=null`, 금액/순수익률 null, LONG_ONLY, `scan-outcome:<signalId>` 멱등, IDENTITY_CONFLICT, 배치 항등식) 유지.

---

## 5. 테스트

| 구분 | 결과 |
|---|---|
| 신규 원장 계약 테스트 | **11/11 PASS** (`scanner-recovery-ledger.service.test.ts`, `test.mjs` unit 등록) |
| 21차 복구 테스트 회귀 | 11/11 PASS |
| 달력 / 4시장 / 사후봉 | 9/9 · 11/11 · 12/12 PASS |
| 백엔드 타입체크 | 0 errors |
| 백엔드 unit 전체 | **2912/2912 PASS** (fail 0) |
| 프론트 타입체크 | 0 errors |
| 프론트 unit | **397/397 PASS** |
| 프론트 build | vite build PASS |

---

## 6. 보호 대상 무결성 (전후 동일)

| 대상 | 값 |
|---|---|
| HEAD / 브랜치 | `1c9124231` / `agent/research-ui-markets-20261202` |
| crontab | 42줄, sha1 `d4fb761517bd11c263a996fedaa4f64ab1d32f18` |
| BTC Grid 데몬 | PID 4022323 생존 |
| funding-v2 / derivatives / manifest | `923103039780502db694` / `c63bc2256862474e7eb6` / `de7a7335cbdc9f373cab` |
| Stage2 SHA256SUMS | 42/42 OK |
| PM2 / healthz | 26 online / 200 on :8080 |
| 스캐너 원본 | `e2194b3f82394c10a0d7b239e48b8c82a19b0b1e…` (무변경) |
| FROZEN.sha256 | 이 작업 트리에서 발견되지 않아 **확인 불가**로 정직 기록 |
| PM2 재시작·배포·병합·push | 미수행 |

---

## 7. 인벤토리 / 큐 / 23차

- 인벤토리: `auditRound='round22'`, `audit22` 추가(원장 스키마·5대 검증·probe 결과·테스트·정직 고지·다음 선택).
- 큐: `P3-SIGNAL-EVAL-RECOVERY-LEDGER` → **DONE(completedRound 22)** + evidenceRefs 5건. 신규 OPEN `P3-SIGNAL-EVAL-CONTINUITY-GAP` 추가. counts **total 34 / OPEN 2 / DONE 25 / BLOCKED 7**.
- **23차 자동 선택**: `next-task.mjs` → **`P3-SIGNAL-EVAL-CONTINUITY-GAP`** (24h 시장 봉 누락을 달력 대신 연속성 근거로 감지해 원장·복구에 연결, 후보는 CANDIDATE로만 표기).
- BLOCKED 7건 유지: P0-DEPLOY-SHA-LINEAGE, P1-AUTHENTICATED-READONLY-PROBE, P2-2-MOBILE-PC-UI-VERIFY, E2E-AUTHENTICATED-USER-FLOW, P3-RESEARCH-LOOP-HASH, P3-STAGE6-H1, P3-SCANNER-FEED-EVAL-EVIDENCE.
- 승인 대기 유지: `P1-1-LOOP-SCHEDULER`(approvalRequired=true, 이번에도 미실행).
- bridge-sync는 PM2 online 구 코드로 계속 실행 중(14차 수정은 자연 재시작 시 적용) — 재시작·배포하지 않았다.

---

## 8. 정직 고지

- **복구 원장 건수 ≠ Outcome 확정 건수 ≠ 수익성**. 복구/확정 건수로 승률·수익성·예측력을 주장하지 않는다.
- MISSING 재현은 1차 응답 1봉 유실로 만들었다. 운영에서의 유실 빈도는 이 probe로 알 수 없다.
- KR/US는 자연 스캐너 표본이 없어 신호 레벨은 원천 연결·복원 검증용 **합성 신호 레벨**이다(전략 성과 아님).
- 재시작 검증은 **같은 호스트의 child 프로세스** 기준이다(노드 재부팅·컨테이너 재배치 아님). 원장은 파일 기반이며 스케줄러·API·DB에 연결하지 않았다.
- KRX 달력은 CURATED(2025–2026)이며 공식 공고 대조 재검증이 남아 있다. 실 관측 구간은 2026-12-01~03뿐이다.
- 15m Virgin Holdout(2026-09-01~2026-10-09)은 열지 않았다. 1H research_hold 유지.
