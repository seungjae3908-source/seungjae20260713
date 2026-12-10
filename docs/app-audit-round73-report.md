# ROUND 73 — WRITE_RISK 18건 쓰기 대상 읽기 전용 감사

작성 2026-12-05 · 브랜치 `agent/research-ui-markets-20261202` · HEAD `1c9124231`
**테스트 실행 0건 · 파일/디렉터리 생성·수정·삭제 0건 · DB/큐 변경 0건 · 네트워크 요청 0건 · 제품 코드 변경 0줄**
상태: **READ_ONLY_AUDIT_COMPLETE**

---

## 1. 보호 상태 사전 확인 (Round 72 종료와 대조)

| 항목 | Round 72 종료 | Round 73 시작 | 판정 |
|---|---|---|---|
| branch / HEAD | agent/…20261202 / 1c9124231 | 동일 | ✅ |
| manifest | 39/40 (diff=`scripts/run-research-loop.js`) | 39/40 동일 | ✅ |
| cron | 42줄 / d4fb761517bd | 42 / d4fb761517bd | ✅ |
| PM2 | 26/26 | 26/26 | ✅ |
| health | 200/200 | 200/200 | ✅ |
| BTC Grid | PID 4022323 | 4022323 | ✅ |
| queue | 82/11/63/8, c1f5efd3a17c | 동일 | ✅ |
| 대시보드 | P8/S76/B46/N1 | 동일 | ✅ |
| `scripts/run-research-loop.js` | a68fe057… | **무변경** | ✅ |
| 안전 잠금·환경 설정 | NONE/false | 변경 시도 0 | ✅ |

→ 차이 0. 조사 계속.

---

## 2. 감사 대상 18건 확정

출처: **Round 70 원본 산출물 `/tmp/r70-dryrun.out`** 의 `"classification":"WRITE_RISK"` 18건(추측·대체 없음). 파일명은 전부 `api-server/` 기준 상대경로.

```
src/routes/research-workspace-pit-minute-coverage.smoke.test.ts
src/services/signal-intelligence-telegram-subscriber.service.test.ts
src/services/forward-observer-scanner-quality-consumer.service.test.ts
src/services/public-forward-partial-fill-calibration-runtime-locator-activation.service.test.ts
src/services/public-forward-partial-fill-calibration-split-audit.service.test.ts
src/services/telegram-v3-signal-followup.service.test.ts
src/services/public-forward-partial-fill-calibration-runtime-binding-resolver.service.test.ts
src/services/research-bundle-file-store.test.mjs
src/services/public-forward-partial-fill-calibration-production-reader.service.test.ts
src/services/research-paper-dataset-identity-prewire.test.ts
src/services/strategy-promotion.service.test.ts
src/services/forward-observer-validation-receipt-owner.service.test.ts
src/services/public-forward-partial-fill-calibration-runtime-binding-contract.test.ts
src/services/public-forward-partial-fill-calibration-pointer-recovery.service.test.ts
src/services/public-forward-partial-fill-calibration-production-caller.service.test.ts
src/services/public-forward-partial-fill-calibration-dataset-store.service.test.ts
src/services/fast-profitability-evidence-runtime.service.test.ts
src/services/public-forward-partial-fill-calibration-capture-ingest.service.test.ts
```

**분류기 오탐 규명**: Round 70 정적 정규식은 `rm\(`·`mkdir`을 쓰기 플래그로 사용했다. `rm\(` 문자열은 `confirm(`, `form(` 등과도 매칭되며, 이번 18건 중 **1건(전략 승격)은 쓰기 API가 전혀 없다**. 또한 `rm(`/`mkdir(`만 있는 파일은 "쓰기"가 아니라 **cleanup**인 경우가 있다.

---

## 3. 18건 판정 표

| # | 테스트 파일 | 쓰기 API (직접/간접) | 쓰기 대상 | 경로 결정 근거 | 격리 | cleanup | 외부 부작용 | 분류 | 편입 |
|---|---|---|---|---|---|---|---|---|---|
| 1 | research-workspace-pit-minute-coverage.smoke.test.ts | 직접 `mkdirSync`·`writeFileSync`·`chmodSync`(+`rmSync`) | `mkdtempSync(tmpdir(),'pit-minute-http-readonly-')` 내부 `CRYPTO_SPOT/2026-09-18.json` | L71 루트 생성, L137 `RESEARCH_PIT_MINUTE_COVERAGE_ROOT=root`, L144-146 root 하위 | ✅ mkdtemp(고유) | ✅ `finally` rmSync(L172) + env 복원(L173-179) | loopback self-server(`app.listen(0,'127.0.0.1')` L89)만. Supabase는 `127.0.0.1:1`(미사용) | **A** | **가능** |
| 2 | signal-intelligence-telegram-subscriber.service.test.ts | 직접 `writeFile`, `mkdtemp` | `mkdtemp(tmpdir(),'signal-tg-*')` 내 `bad.json`·state·ledger | L60/88/139/168/194/217/237 전부 mkdtemp | ✅ | ✅ `finally rm` 7곳 | **없음** — `fetchImpl` 주입(L109 `async()=>new Response(...)`)으로 실 네트워크 0. env 복원(L111-112 등) | **A** | **가능** |
| 3 | forward-observer-scanner-quality-consumer.service.test.ts | 직접 `writeFile`×4 | `mkdtemp(tmpdir(),'forward-quality-')` 내 `quality.json`·`manifest.json` | L125/142 | ✅ | ❌ **없음(누수)** | 없음(서비스는 `artifactRoot` 읽기만) | **A (cleanup 미충족)** | **불가** |
| 4 | …calibration-runtime-locator-activation.service.test.ts | 직접 `writeFile`(tamper) | `mkdtemp(tmpdir(),'partial-fill-locator-activation-')` 하위 | `withStateRoot` L88-92 | ✅ | ✅ `finally rm` | 없음. `researchRepoRoot`(L32 고정 tmpdir)는 **입력 전용**(서비스 `stateRootMutationAllowed:false` L20) | **A** | **가능** |
| 5 | …calibration-split-audit.service.test.ts | **간접**(서비스 `persistPublicForwardPartialFillCalibrationDataset({stateRoot:root})` L150) / 직접 쓰기 0 | 동일 mkdtemp 루트 | L148-160 | ✅ | ✅ `finally rm` | 없음 | **A** | **가능** |
| 6 | telegram-v3-signal-followup.service.test.ts | 직접 `writeFile`×2 (`TelegramV3FollowupStore`도 동일 dir 상태 파일) | `mkdtemp(tmpdir(),'telegram-v3-followup-')` 내 | L32 harness, L132 corrupt.json | ✅ | ❌ **없음(누수)** | 없음 | **A (cleanup 미충족)** | **불가** |
| 7 | …runtime-binding-resolver.service.test.ts | 직접 `writeFile`·`mkdir`·`rm` 다수 | mkdtemp 루트 하위 dataset/pointer | L120 `withStateRoot` | ✅ | ✅(5) | 없음. `process.cwd()`(L651)는 `.github/workflows/*.yml` **readFile** | **A** | **가능** |
| 8 | research-bundle-file-store.test.mjs | 직접 `writeFile`·`mkdir`·`rm` | `mkdtemp(tmpdir(),'research-submission-test-'/'research-catalog-*')` 내 `submissions/`·`catalog/` | L14/120/142, 서비스 `createResearchBundleFileStore(root)` | ✅ | ✅ finally rm | 없음 | **A** | **가능** |
| 9 | …calibration-production-reader.service.test.ts | 직접 `writeFile`·`unlink`·`symlink`·`rm` | (a) mkdtemp 루트 dataset (b) `tmpdir()/partial-fill-reader-file-<pid>-<ts>` 단일 파일 | L118/146/234-248/253/348-352 | ✅ (b는 mkdtemp 아님, **pid+timestamp 고유**) | ✅ finally rm | 없음. `tmpdir()/checkouts/investment-app`(L331)은 **거부 경로 검증**(FS 접근 전 throw, L147) | **A** | **가능**(주의: 9b) |
| 10 | research-paper-dataset-identity-prewire.test.ts | 직접 `mkdir`·`writeFile` | mkdtemp 루트 내 `latest/forward.json`, `runs/run-1/paper-forward/stdout.log` | `writeRuntime(root)` L99-107, 루트 L110/144/163 | ✅ | ✅ finally rm | 없음 | **A** | **가능** |
| 11 | strategy-promotion.service.test.ts | **직접·간접 쓰기 0** (fs import 없음) | — | "unlinked-fixture" 문자열이 `unlink` 정규식에 오탐(L67) | 해당 없음 | 해당 없음 | 없음 | **A (쓰기 0 — 오분류)** | **가능** |
| 12 | forward-observer-validation-receipt-owner.service.test.ts | **간접** `createForwardObserverValidationReceiptOwner({receiptRoot: root})` → root 내 영수증 파일 1개(테스트가 `readdir(root)`로 검증 L68-72) | mkdtemp 루트 | L30/77/104/131 | ✅ | ✅ finally rm | 없음 | **A** | **가능** |
| 13 | …runtime-binding-contract.service.test.ts | 직접 `mkdir`·`writeFile`·`rename`·`utimes` | mkdtemp 루트 하위 immutable/mutable/pointer | L90 `withStateRoot`, L222-227, L321-323 | ✅ | ✅ finally rm | 없음. `researchRepoRoot`(L34)는 입력 전용 | **A** | **가능** |
| 14 | …calibration-pointer-recovery.service.test.ts | 직접 `writeFile`·`mkdir`·`rename` | mkdtemp 루트 하위 decoy/dataset | L81, L216-229 | ✅ | ✅ finally rm | 없음. `researchRepoRoot`(L28) 입력 전용(중첩 검사 L154-161) | **A** | **가능** |
| 15 | …calibration-production-caller.service.test.ts | 직접 `writeFile`·`mkdir`·`rm` | mkdtemp 루트 하위 dataset | L88-100, L173-182 | ✅ | ✅ withStateRoot rm | 없음. `process.cwd()`(L228-230)는 `src/index.ts` **readFile** | **A** | **가능** |
| 16 | …calibration-dataset-store.service.test.ts | **간접**(store 서비스) + 직접 tamper `writeFile` | mkdtemp 루트 하위 dataset | L78-82, L263 | ✅ | ✅ withStateRoot rm | 없음. `tmpdir()/missing-partial-fill-root-<pid>`(L239)는 **생성 없이 거부 기대** | **A** | **가능** |
| 17 | fast-profitability-evidence-runtime.service.test.ts | 직접 `mkdir`·`writeFile` | mkdtemp 루트 하위 `forward/shadow-state.json`·`forward/paper/state/recurring-paper-loop.json` | L360/389/472/606/671, L753-754, L806-807 | ✅ | ✅ rm 5곳 | 없음 | **A** | **가능** |
| 18 | …calibration-capture-ingest.service.test.ts | **간접**(ingest→dataset-store) | mkdtemp 루트(stateRoot) | L157/216/226/237/270 | ✅ | ✅ finally rm | 없음. `/opt/stock-app-data`·`/srv`·`/var/lib`(L191-193)는 **거부 기대**(서비스 `PROTECTED_APPLICATION_STORAGE` L18, L90-92) | **A** | **가능** |

---

## 4. 분류 집계

| 분류 | 건수 | 파일 |
|---|---|---|
| **A ISOLATED_TEMP_CONFIRMED** (cleanup 충족) | **16** | #1,2,4,5,7,8,9,10,11,12,13,14,15,16,17,18 |
| **A (경로 격리 확인 / cleanup 미충족)** | **2** | #3 forward-observer-scanner-quality-consumer, #6 telegram-v3-signal-followup |
| B REPOSITORY_WRITE | **0** | — |
| C EXTERNAL_PATH_WRITE | **0** | — |
| D DATABASE_OR_QUEUE_WRITE | **0** | — |
| E NETWORK_OR_SERVICE_WRITE | **0** | (#1은 loopback self-server, #9는 FS만 — 외부 쓰기 0) |
| F CONDITIONAL_WRITE | **0** (일부 해당: #1 `RESEARCH_PIT_MINUTE_COVERAGE_ROOT` env로 root 결정, 그러나 값은 temp) | — |
| G INSUFFICIENT_EVIDENCE | **0** | — |

### 4-1. 저장소·운영 경로 쓰기 0 근거
모든 write 호출의 상위 경로는 **`mkdtemp`/`mkdtempSync(tmpdir(), …)`** 로 고정되며, 고정 이름(`researchRepoRoot`)은 **전부 입력 전용(읽기/중첩검사)** 이다. 저장소 경로(`src/`, `dist/`, `docs/`)에 대한 write 호출은 18건 모두 **0**.
`/opt`·`/srv`·`/var/lib`·`checkouts` 경로는 **거부 기대 케이스**로만 등장한다(#9, #18).

### 4-2. 서비스 계층의 경로 가드 (간접 쓰기 안전 근거)
| 서비스 | 가드 |
|---|---|
| `…dataset-store.service.ts` | `BLOCKED_STORAGE:STATE_ROOT_MUST_BE_ABSOLUTE`(L381), `DATASET_PATH_OUTSIDE_STATE_ROOT`(L391), `STORE_CONTRACT_MISMATCH`, `SAMPLE_CLASS_INVALID`, `COLLECTOR_CODE_SHA_INVALID` |
| `…dataset-pointer.service.ts` | `POINTER_PROVENANCE_INVALID`(L156), `pathInside` 중첩 검사(L161) |
| `…capture-ingest.service.ts` | `PROTECTED_APPLICATION_STORAGE` 3종 거부(L18, L90-92), `researchRepoRoot/stock-analyzer` 중첩 거부(L93) |
| `…production-reader.service.ts` | `PROTECTED_PATH_SEGMENTS {checkout, checkouts}` — **FS 접근 전** `BLOCKED_READER:PROTECTED_CHECKOUT_STORAGE`(L147) |
| `research-bundle-file-store.service.ts` | `stateRoot` 하위 `submissions/`·`catalog/`만 mkdir(L72-73, L106) |

---

## 5. 편입 후보 (실제 변경은 하지 않음 — 다음 승인 필요)

**16건** — 6개 조건 전부 충족:

```
#1  research-workspace-pit-minute-coverage.smoke.test.ts
#2  signal-intelligence-telegram-subscriber.service.test.ts
#4  …runtime-locator-activation.service.test.ts
#5  …split-audit.service.test.ts
#7  …runtime-binding-resolver.service.test.ts
#8  research-bundle-file-store.test.mjs
#9  …production-reader.service.test.ts        (주의: 9b 단일 파일 루트, pid+timestamp)
#10 research-paper-dataset-identity-prewire.test.ts
#11 strategy-promotion.service.test.ts          (쓰기 0 — 오분류. 편입 시 오히려 안전)
#12 forward-observer-validation-receipt-owner.service.test.ts
#13 …runtime-binding-contract.service.test.ts
#14 …calibration-pointer-recovery.service.test.ts
#15 …calibration-production-caller.service.test.ts
#16 …calibration-dataset-store.service.test.ts
#17 fast-profitability-evidence-runtime.service.test.ts
#18 …calibration-capture-ingest.service.test.ts
```

### 제외 2건과 사유

| 파일 | 사유 | 위험도 | 해소 방법(승인 시) |
|---|---|---|---|
| #3 forward-observer-scanner-quality-consumer | **cleanup 부재** — `mkdtemp` 2회 후 `rm` 없음 → `/tmp` 누수. 경로 충돌은 없음(고유 접미사) | 낮음(위생) | 테스트에 `finally { await rm(root,{recursive:true,force:true}) }` 2곳 추가 (+2~4줄) |
| #6 telegram-v3-signal-followup | **cleanup 부재** — `harness()`가 만든 dir 미정리 | 낮음(위생) | `harness` 반환에 `dir` 있으므로 테스트 9곳에서 rm, 또는 `harness`에 `t.after` 연결 |

---

## 6. 이번 라운드 금지사항 준수

| 금지 | 결과 |
|---|---|
| 테스트 실행 / dry-run 재실행 | **0** (정적 분석·grep·sed만 사용) |
| 파일 생성·수정·삭제·이동 | **0** |
| DB·Redis·큐 쓰기 | **0** |
| 실제 네트워크 요청 / 거래소 API / 주문 | **0** |
| package.json·lockfile 수정 | **0** |
| 테스트 그룹 변경 | **0** (`test.mjs` 무변경) |
| 환경변수 주입·`.env` 수정 | **0** |
| PM2·cron·서버·배포 변경 | **0** |
| 보호 파일·기존 미커밋 변경 수정 | **0** |
| 증거 없는 안전 그룹 편입 | **0** (그룹 변경 자체를 하지 않음) |

---

## 7. 최종 집계

| 항목 | 값 |
|---|---|
| 조사 완료 | **18 / 18** |
| ISOLATED_TEMP_CONFIRMED (cleanup까지 충족) | **16** |
| 경로 격리 확인 + cleanup 미충족 | **2** |
| 위험 또는 불명확(B/C/D/E/G) | **0** |
| 추가 조사 필요 | **2** (cleanup 보강 여부 결정) — 기술적 불명확은 0 |
| 편입 후보 | **16** |
| 테스트 실행 | **0건** |
| 파일·DB·큐·운영 변경 | **0건** |
| 제품 코드 변경 | **0줄** |
| 보호 상태 | **작업 전과 동일** |

---

## 8. 다음 우선순위 제안

1. **(A1) cleanup 2줄 보강 승인** → #3·#6을 `ISOLATED_TEMP_CONFIRMED`로 승격(테스트 위생 개선, 제품 코드 0줄).
2. **(A2) 편입 실행 승인** → 위 16건을 `groups.ungroupedSafe`에 추가. 실행 전 예상 규모: 정적 계수 기준 약 **+230 tests**(파일별 상이, 실제 수치는 실행 후 확정). 편입 후 `ungroupedSafe` 전체 실행으로 **회귀 0** 확인 필요.
3. **(A3) 남은 미등록 24건**(네트워크 22 + ENV 2) 감사 — 네트워크는 `fetch`/client 주입 여부, ENV 2건은 DB 필요 여부 확인.
4. 편입 시 `phase*` 그룹과의 **중복 등록 검사** 필수(현재 18건 모두 미등록 상태).
