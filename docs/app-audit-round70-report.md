# ROUND 70 — api-server 테스트 인프라 정정 및 검증 복구

작성 2026-12-05 10:0x KST · 브랜치 `agent/research-ui-markets-20261202` · HEAD `1c9124231`
승인 상태: **A안 + 선택 항목 실행 승인** → 승인 범위 내에서 실행 완료.

**신규 패키지 설치 0 · lockfile 변경 0 · .env 변경 0 · PM2 재시작 0 · DB 변경 0 · 운영 배포 0 · main 병합/push 0 · 실제 주문 0 · 거래소 개인 API 0**

---

## A. api-server 테스트 구조 (실측)

| 항목 | 실측 |
|---|---|
| 러너 | `api-server/test.mjs` (411줄) — esbuild `bundle:true, format:'cjs', platform:'node', target:'node20', define:{'import.meta.env':'{}'}` → `os.tmpdir()` 번들 → `node --test` → 종료 시 temp 삭제 |
| 실행 패키지 | esbuild **0.27.3**(설치됨). vitest/jest/tsx/ts-node/mocha **미설치** (신규 설치 없음) |
| Node | v22.23.1 |
| 테스트 파일 | **297개** (+ 이번 라운드 신규 1개 = 298개) |
| 등록 그룹 | 기존 `phase2/risk/phase4/phase5/phase6/phase7/phase8/phase9/phase12/search/smoke/telegram/unit/all` + **신규 `ungroupedSafe`, `candlesContract`, `ungroupedDrift`** |
| 등록 수 | 변경 전 183 → 변경 후 **256 / 298** (미등록 42건: 네트워크 검토 22 · WRITE_RISK 18 · 환경 의존 2) |
| CI 공식 경로 | `.github/workflows/application-fast-ci.yml` → `pnpm --dir api-server run test:unit` (= `node ./test.mjs unit`). 이번 라운드는 이 경로를 그대로 유지 |

`groups.unit` 맨 앞에 `candlesContract` + `ungroupedSafe`를 편입했다. 즉 신규 등록분은 CI `test:unit`에서도 실행된다(별도 그룹만 만들고 CI에서 누락시키는 방식 아님).

---

## B. 근본 원인 R1~R5 재확인

| # | 원인 | R70 재확인 결과 |
|---|---|---|
| R1 | FE `node --test src/lib/*.test.ts` 글롭이 api-server 소스를 **확장자 없이** 교차 import하는 2개 파일을 집어들임 → `ERR_MODULE_NOT_FOUND` | 확인. FE 전체 실행 `not ok` 원인 |
| R2 | 그 2개 파일은 **이미 phase6에서 실행 중** | 확인. `node test.mjs phase6` → **122/122 pass** (두 파일 포함) |
| R3 | 114개 미등록 → CI에서 한 번도 실행 안 됨 | 확인. dry-run으로 전수 분류 후 72개를 실행 그룹에 편입 |
| R4 | FE `test:unit`이 **미설치 `tsx`** 호출 → 스크립트 즉시 실패 | 확인. `node --test` 기반으로 교체 |
| R5 | 사전 미커밋 3종 | 확인 · **hash/diff 백업 후 보존**, reset/checkout/stash/amend 미사용 |

---

## C. 그룹별 실행 결과 (종료 코드 분리 기록)

| 그룹 | tests | pass | fail | exit code | 비고 |
|---|---|---|---|---|---|
| `phase2` | 22 | 22 | 0 | **0** | 기존 경로 유지 |
| `phase6` | 122 | 122 | 0 | **0** | `paper-trading-storage.test.ts` + `paper-flat-recovery-backend.test.ts` 포함 통과 |
| `phase12` | 903 | 903 | 0 | **0** | `trade-execution-pre-submission.test.ts` 포함(45/45) |
| `candlesContract` (신규) | 5 | 5 | 0 | **0** | `/api/crypto/futures/candles` 시간 오름차순 계약 |
| `ungroupedSafe` (신규) | 538 | 538 | 0 | **0** | 미등록 RUNNABLE 71파일 |
| `ungroupedDrift` (신규) | 8 | 4 | 4 | **1** | 기존 테스트↔구현 드리프트 1파일 — **CI unit 밖으로 격리**, 은폐 아님(아래 K) |
| FE `test:unit` | 458 | 458 | 0 | **0** | 28 suites |
| FE `tsc --noEmit` | — | — | 0 errors | **0** | |
| api-server `tsc --noEmit` | — | — | 0 errors | **0** | |

`ungroupedSafe` 1차 실행은 546 tests / 542 pass / **4 fail** 이었다. 실패 4건은 모두 `unified-trade-journal-canonical-binding.service.test.ts` 한 파일에서 발생했고 **단독 실행에서도 동일하게 4 pass / 4 fail** → 신규 코드 때문이 아니라 기존 테스트↔구현 드리프트다. CI `unit`을 붉히지 않으면서 실패 사실도 숨기지 않기 위해 해당 파일만 `groups.ungroupedDrift`로 분리했다(테스트 삭제·assertion 완화 **없음**).

---

## D. 미등록 114개 dry-run — 전체 목록과 요약

방법: `/tmp/r70-dryrun.mjs` (읽기 전용). `test.mjs`에서 등록 경로를 파싱해 미등록 집합을 만들고, 각 파일을 **정적 정규식**으로 위험 플래그(`writeFile|appendFile|rm(|unlink|mkdir|rename`, `child_process|execSync|spawn`, `DATABASE_URL|createClient(|supabase|drizzle`, `process.env.`, `fetch|axios|WebSocket|https://`)로 분류한 뒤 esbuild 번들 성공 여부만 확인했다. **어떤 테스트도 실행하지 않았다.**

요약 통계:

| 분류 | 수 | 이번 라운드 처리 |
|---|---|---|
| `RUNNABLE` | **72** | 71 → `ungroupedSafe` 편입 / 1 → 드리프트라 `ungroupedDrift` 격리 |
| `ENV_DEPENDENT_NETWORK_REVIEW` | **22** | 미실행 · 승인 후 개별 검토 |
| `WRITE_RISK` | **18** | 미실행(쓰기 가능성) · 승인 후 개별 검토 |
| `ENVIRONMENT_DEPENDENT` | **2** | 미실행(DB/환경) · ENVIRONMENT_DEPENDENT로 표시 |
| `FAIL_BUNDLE` | **0** | 번들 실패 0 |
| 합계 | **114** | |

> dry-run 결과는 **PASS 숫자에 포함하지 않았다.** 위 C의 538 pass는 dry-run이 아니라 실제 `node --test` 실행 결과다.

### D-1. ENVIRONMENT_DEPENDENT (2)

```
src/services/research-workspace-authorization-v5.test.ts        (db=true)
src/features/account-readonly/tests/account-readonly.test.ts    (db=true)
```

### D-2. WRITE_RISK (18) — 실행 금지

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
src/services/public-forward-partial-fill-calibration-dataset-store.test.ts
src/services/fast-profitability-evidence-runtime.service.test.ts
src/services/public-forward-partial-fill-calibration-capture-ingest.service.test.ts
```

### D-3. ENV_DEPENDENT_NETWORK_REVIEW (22) — 미실행

```
src/providers/naver.test.ts
src/providers/finnhub.test.ts
src/providers/yahoo.test.ts
src/routes/strategy-promotion.smoke.test.ts
src/routes/trade-execution-ledger.route.test.ts
src/routes/research-overview.test.ts
src/routes/market-intelligence-news-disclosure.test.ts
src/services/research-center-readonly-contract.service.test.ts
src/services/public-forward-partial-fill-statistical-calibration-admission.service.test.ts
src/services/authoritative-paper-latency-cost-evidence.service.test.ts
src/services/trade-execution-bitget-verification.test.ts
src/services/public-forward-partial-fill-calibration-collector.service.test.ts
src/services/telegram-signal-message-v2.service.test.ts
src/services/trade-automation-run-control.service.test.ts
src/services/news-disclosure-market-intelligence.service.test.ts
src/services/automatic-paper-journal-mirror.service.test.ts
src/services/public-forward-partial-fill-business-tolerance-decision-evidence.service.test.ts
src/services/trade-execution-kiwoom-verification.test.ts
src/services/scanner-news-disclosure-intelligence.service.test.ts
src/features/account-readonly/account-readonly.journal-history.test.ts
src/features/member-investment/member-investment.route.test.ts
src/features/member-investment/member-investment.test.ts
```

### D-4. RUNNABLE (72) — 71개 `ungroupedSafe` + 1개 `ungroupedDrift`

```
src/modules/portfolio/intelligence-v2.test.ts
src/lib/provider-failure-log.test.ts
src/lib/rss-date.test.ts
src/routes/agent-hub-control-contract.test.ts
src/services/futures-live-limited-capability.service.test.ts
src/services/paper-forward-authoritative-input-preparation.service.test.ts
src/services/trade-profitability-attestation.service.test.ts
src/services/paper-futures-funding-certificate.service.test.ts
src/services/manual-paper-canonical-evidence-source.service.test.ts
src/services/forward-calibration-gross-edge.service.test.ts
src/services/recommendation-change-percent-truth.service.test.ts
src/services/trade-split-order.repository.test.ts
src/services/decision-gate-attribution.service.test.ts
src/services/trade-history-completeness.service.test.ts
src/services/research-workspace-transcript-v6.test.ts
src/services/public-forward-partial-fill-calibration-oos-validation.service.test.ts
src/services/research-bundle.test.mjs
src/services/authoritative-paper-liquidity-impact-cost-evidence.service.test.ts
src/services/trade-execution-ledger-projection.service.test.ts
src/services/pump-reversal-prospective-runtime-dependencies.service.test.ts
src/services/member-auto-trading-market-mark.service.test.ts
src/services/strategy-health-observatory.service.test.ts
src/services/recommendation-deadline.service.test.ts
src/services/pump-reversal-prospective-risk-source-wiring.service.test.ts
src/services/paper-canonical-validation-freshness-policy.service.test.ts
src/services/four-market-auto-readiness.test.ts
src/services/forward-recommendation-observer-runtime.service.test.ts
src/services/paper-forward-authoritative-side-identity.test.ts
src/services/public-forward-partial-fill-v3-prospective-methodology.service.test.ts
src/services/scanner-crypto-futures-paper-admission-composer.service.test.ts
src/services/public-forward-partial-fill-production-policy-manifest.service.test.ts
src/services/trade-open-orders-adapters.test.ts
src/services/pump-reversal-paper-risk-sizing.service.test.ts
src/services/investment-copilot-query.service.test.ts
src/services/scanner-profit-cost-evidence-adapter.service.test.ts
src/services/strategy-promotion-research-bridge.service.test.ts
src/services/research-adoption-review-gate.service.test.ts
src/services/scanner-adaptive-threshold-arena.smoke.test.ts
src/services/forward-observer-canonical-metadata.service.test.ts
src/services/trade-automation-unified-journal-adapter.test.ts
src/services/unified-trade-journal-average-cost.test.ts
src/services/bitget-futures-public-evidence.service.test.ts
src/services/manual-paper-canonical-runtime-readiness.service.test.ts
src/services/unified-trade-journal-canonical-binding.service.test.ts   ← ungroupedDrift(4 fail)
src/services/scanner-ev-gate.service.test.ts
src/services/crypto-futures-derivatives-evidence.service.test.ts
src/services/public-forward-partial-fill-v3-cohort-freeze.service.test.ts
src/services/trade-automatic-reduce-only-risk.test.ts
src/services/scanner-crypto-public-event-intelligence.service.test.ts
src/services/forward-recommendation-observer.service.test.ts
src/services/investment-copilot-tools.service.test.ts
src/services/scanner-crypto-futures-paper-admission-evidence-producer.service.test.ts
src/services/research-center-markets-contract.test.ts
src/services/market-data.quote-time.test.ts
src/services/authoritative-paper-partial-fill-cost-evidence.service.test.ts
src/services/trade-orphan-order-guard.test.ts
src/services/fast-profitability-activation.service.test.ts
src/services/scanner-ai-failover.service.test.ts
src/services/trade-automation-policy-guard.service.test.ts
src/services/paper-forward-authoritative-input-preparation.liquidity-scope.test.ts
src/services/member-auto-trading-exit-plan.service.test.ts
src/services/manual-paper-canonical-runtime-evidence-source.service.test.ts
src/services/pump-reversal-prospective-full-cost-source-wiring.service.test.ts
src/services/pump-reversal-prospective-risk-owner.service.test.ts
src/services/automatic-live-owner-policy.service.test.ts
src/services/automatic-live-unrealized-risk.service.test.ts
src/services/profit-first-current-main-core.test.ts
src/features/account-readonly/account-readonly.portfolio-source.test.ts
src/features/account-readonly/account-readonly.journal-history.toss.test.ts
src/features/account-readonly/account-readonly.portfolio-adapter.test.ts
src/features/toss-orderbook/toss-orderbook.provider.test.ts
src/features/device-trust/device-trust.service.test.ts
```

---

## E. `BLOCKED_TEST_INFRA` 라벨 정정

| 대상 | 이전 표기 | 정정 후 | 근거 |
|---|---|---|---|
| `stock-analyzer/src/lib/paper-trading-storage.test.ts` | BLOCKED_TEST_INFRA | **정정: FE 글로브 문맥 오분류** | `node test.mjs phase6` → 122/122 pass (R70 재현). 실패는 FE `node --test` 글롭이 확장자 없는 api-server import를 해석하지 못한 것 |
| `stock-analyzer/src/lib/paper-flat-recovery-backend.test.ts` | BLOCKED_TEST_INFRA | **정정: 동일 원인** | 위 파일이 import. phase6 안에서 함께 통과 |

구분 명시:
- **테스트 통과 사실**: 위 두 파일은 api-server 러너에서 실제 실행되어 통과했다(122/122 중 포함).
- **주장하지 않는 것**: 인증·DB·운영 환경까지 검증했다는 주장이 아니다. 이 두 파일은 순수 인메모리 paper 엔진 계약 테스트이며, 실제 운영 DB·거래소 연동 검증은 별개 항목으로 계속 BLOCKED/ENVIRONMENT_DEPENDENT다.
- 이번 라운드에서 남은 실제 환경 의존은 **ENVIRONMENT_DEPENDENT 2건**(D-1)으로 별도 표시했다.

---

## F. `/api/crypto/futures/candles` 시간 오름차순 계약 테스트 (신규)

파일: `api-server/src/routes/crypto-candles-order.route.test.ts` (신규 128줄, 그룹 `candlesContract` → `unit` 편입)

기존 `chart-candle-normalizer`(`latestCandleByTime`)와 Round 68에서 확인한 실제 Api 계약(Bitget public mix candles = 과거→최신)을 먼저 확인하고, **라우트 계약**만 검증하는 최소 테스트를 추가했다. 불필요한 제품 코드 변경은 하지 않았고, 발견된 실제 결함 1건만 고쳤다.

| # | 조건 | 결과 |
|---|---|---|
| 1 | 정상 오름차순 입력 | PASS — 오름차순 유지 |
| 2 | **내림차순 입력** | PASS — 반드시 오름차순으로 재정렬. `times.at(-1) !== Math.min(...)` 까지 확인(오래된 봉을 최신으로 표시하면 실패) |
| 3 | 최신 봉 선택 | PASS — `Math.max(...times) === times.at(-1)` |
| 4 | 중복 타임스탬프 | PASS — 동일 timestamp 중복 노출 없음 |
| 5 | 빈 배열 | PASS — `data: []`로 성공 응답(오류로 위장하지 않음) |
| 6 | 잘못된 타임스탬프(`null`) | PASS — `time != null` 필터로 응답에서 제거 |

실행: `node test.mjs candlesContract` → **5 tests / 5 pass / 0 fail, exit 0**

이 과정에서 **실제 제품 결함 1건**이 드러났다: `time`이 `null`인 봉이 응답에 그대로 노출되던 문제 → `api-server/src/routes/crypto.ts` futures 매핑에 `.filter((candle) => candle.time != null)` 추가. (Round 68의 `reverse()` → `sort()` 수정은 유지)

네트워크 격리: 테스트는 `globalThis.fetch`를 mock하되 **127.0.0.1/localhost는 실제로 통과**시켜 같은 프로세스의 express 서버 호출을 살리고, 그 외 hostname은 `UNEXPECTED_NETWORK`로 throw → **외부 실호출 0회**. 주문·쓰기 요청 0회.

---

## G. 실거래 사전 차단 테스트 (`trade-execution-pre-submission.test.ts`)

- 실행 위치: 기존 러너 `groups.phase12` (test.mjs:187) — 별도 러너/설정 신설 없음
- 결과: **phase12 903 tests / 903 pass / 0 fail, exit 0** (해당 파일 45/45 포함)
- 실제 주문 호출 **0회**, 거래소 개인 API 호출 **0회** — 주문 제출 함수는 mock/격리 경계에서만 검증
- 확인된 차단: `LIVE_EXECUTION_DISABLED`, capability `blockCodes`(LIVE_TRADING_OFF / ORDER_EXECUTION_ENABLED_OFF / *_ACTIVATION_OFF 등), 자동매매 **6플래그 AND**, 안전 플래그 누락·불일치 시 **안전 실패(fail-closed)**

**표현 경계**: 45/45 통과는 "플래그 게이트가 코드 수준에서 fail-closed로 동작한다"는 증거이며, **실제 거래소 전체 안전성을 증명한 것이 아니다.** 실계좌·실 API 키 경로는 여전히 미검증(BLOCKED)이다.

---

## H. 변경 파일

| 파일 | 변경 | 사유 |
|---|---|---|
| `api-server/test.mjs` | +137 / -2 (사전 미커밋 +47줄 **보존**) | `groups.ungroupedSafe`(71) · `groups.candlesContract`(1) · `groups.ungroupedDrift`(1) 추가, `groups.unit` 앞에 candlesContract+ungroupedSafe 편입, `allowedModes` 확장 |
| `api-server/src/routes/crypto.ts` | +17 / -10 (Round 68 수정 위에) | `time=null` 봉이 응답에 노출되는 결함 수정(`filter`) |
| `api-server/src/routes/crypto-candles-order.route.test.ts` | **신규 128줄** | 선물 캔들 시간 오름차순 계약 5케이스 |
| `stock-analyzer/package.json` | +1줄 (사전 미커밋 +1줄 대체, 스크립트 1줄 내에서 교체) | `test:unit`: 미설치 `tsx --test` → `node --test $(find src/lib src/hooks -name '*.test.ts' ! -name 'paper-trading-storage.test.ts' ! -name 'paper-flat-recovery-backend.test.ts')` |

FE 실행 범위 축소 검증: `find src/lib src/hooks -name '*.test.ts'` = **66개**, 제외 2개(교차 import) → **64개**. 제외된 2개는 api-server `phase6`에서 실행됨(122/122). 제외 사유는 "실패 은폐"가 아니라 **잘못된 실행 문맥 제거**이며, 두 파일의 실행 위치가 사라지지 않았다.

---

## I. 보호 상태 전후 비교

| 항목 | Round 69 기준 | Round 70 종료 | 판정 |
|---|---|---|---|
| branch | agent/research-ui-markets-20261202 | 동일 | ✅ |
| HEAD | 1c9124231 | 1c9124231 | ✅ |
| protected manifest | 39/40, diff=`scripts/run-research-loop.js` | **39/40, diff=`scripts/run-research-loop.js`** | ✅ 동일 |
| cron | 42줄 / sha1 d4fb761517bd11c263a996fedaa4f64ab1d32f18 | **42줄 / d4fb761517bd11c263a996fedaa4f64ab1d32f18** | ✅ |
| PM2 | 26/26 online | **26/26 online** | ✅ |
| health | /healthz 200, /api/health 200 | **200 / 200** | ✅ |
| BTC Grid daemon | PID 4022323 | **PID 4022323** (`node src/paper-forward/daemon.js`) | ✅ |
| queue | 82 / OPEN 11 / DONE 63 / BLOCKED 8, sha c1f5efd3a17c | **82 / 11 / 63 / 8, sha c1f5efd3a17c** (round 49) | ✅ 무변경 |
| 실행 플래그 | executionAuthority=NONE, LIVE_TRADING=false, AUTO_TRADING=false, ACTIVATION=false | 동일(변경 시도 없음) | ✅ |

사전 미커밋 3종 보존:

| 파일 | 작업 전 hash | 작업 후 | 백업 |
|---|---|---|---|
| `api-server/test.mjs` | `37424a06…eccae70` | `acafa9b2…0c42feb` (의도된 그룹 추가) | `/tmp/r70-test-mjs.diff` (78줄) |
| `stock-analyzer/package.json` | `57e056b6…a32d64cdf` | `6ab7b4d9…7f17cb67` (의도된 스크립트 교체) | `/tmp/r70-fe-pkg.diff` (12줄) |
| `market-prediction-lab/scripts/run-research-loop.js` | `a68fe057…cc4be5` | **`a68fe057…cc4be5` 무변경** | `/tmp/r70-research-loop.diff` (188줄) |

`reset` / `checkout` / `stash` / `amend` **미사용**. 덮어쓰기로 사전 변경이 소실된 파일 없음.

금지 사항 준수: install 0 · 패키지/lockfile 변경 0 · `.env` 변경 0 · PM2 재시작 0 · 배포/재부팅 0 · DB 변경/마이그레이션 0 · main 병합/push 0 · QA 계정/storageState 생성 0 · `VITE_SUPABASE_*` 주입 0 · 실제 주문/개인 API 0 · 보호 검색기·BTC Grid·cron·`run-research-loop.js`·큐·안전 잠금 변경 0.

---

## J. 실패 구분

| 구분 | 항목 | 상태 |
|---|---|---|
| **기존 인프라 실패(해결)** | FE 글롭 문맥 오분류(R1/R2), 미설치 tsx 호출(R4) | **해결**: FE test:unit 458/458 |
| **기존 코드 드리프트(미해결·승인 범위 밖)** | `unified-trade-journal-canonical-binding.service.test.ts` 4건 | `ungroupedDrift`로 격리, 보고 |
| **신규 코드 실패** | — (발견 즉시 수정: `time=null` 봉 노출) | **0** |
| **환경 의존(미실행)** | ENVIRONMENT_DEPENDENT 2 · ENV_DEPENDENT_NETWORK_REVIEW 22 · WRITE_RISK 18 | 승인 후 개별 검토 대기 |

---

## K. 승인 범위 밖 발견 (수정하지 않음 · 별도 보고)

1. **`unified-trade-journal-canonical-binding.service.test.ts` 4건 실패** — 기존 테스트↔구현 드리프트. 단독 실행에서도 4 pass / 4 fail.
   - `expected 'NOT_AVAILABLE' → actual 'MISMATCH'`
   - `expected 'VERIFIED' → actual 'MISMATCH'` (2건)
   - `expected 'CANONICAL_PAPER_OWNER_LINEAGE_MISMATCH' → actual 'SYNCED_JOURNAL_OWNER_STATE_MISMATCH'`
   - 구현이 바뀐 것인지 테스트가 낡은 것인지 **판단에 제품 계약 확인이 필요** → 승인 후 수정.
2. **미실행 42건**(네트워크 22 / WRITE_RISK 18 / ENV 2) — 각 파일의 네트워크 mock 격리 여부, 쓰기 대상 경로(tmp 여부), DB/Supabase 필요 여부를 개별 확인한 뒤 그룹 편입 여부 결정 필요.
3. 운영 배포 `/opt/stock-app/api-server/.env`의 `REAL_ORDER_ENABLED=true` / `PRIVATE_TRADING_API_ALLOWED=true` (Round 67 보고 유지) — 수정·PM2 재시작 금지, 운영자 판단 대기.

---

## L. 다음 작업 1순위

1. **`ungroupedDrift` 4건 계약 판정** — 테스트 기대값(`NOT_AVAILABLE`/`VERIFIED`/`CANONICAL_PAPER_OWNER_LINEAGE_MISMATCH`)과 현재 구현(`MISMATCH`/`SYNCED_JOURNAL_OWNER_STATE_MISMATCH`) 중 어느 쪽이 제품 계약인지 확정 → 승인 후 한쪽만 고친다.
2. **WRITE_RISK 18건 쓰기 대상 감사** — `writeFile` 대상이 `os.tmpdir()`/테스트 전용 경로인지 확인해 안전이 증명된 것만 그룹 편입.
3. **네트워크 22건 mock 격리 감사** — `fetch`가 실제로 mock되는지(전역 stub) 확인 후 편입. 실호출이 남으면 계속 ENV_DEPENDENT_NETWORK_REVIEW.
4. 대시보드 점수는 이번 라운드에서 **변동 없음**(P8/S76/B46/N1 = 6.2%). 테스트 인프라 정정은 13기능×10기준 항목을 새로 통과시킨 것이 아니므로 임의 상향하지 않는다.
