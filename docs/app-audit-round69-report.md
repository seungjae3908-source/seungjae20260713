# ROUND 69 — api-server 테스트 러너 공백 조사 (읽기 전용, 승인 대기)

작성 2026-12-05 · 브랜치 `agent/research-ui-markets-20261202` · HEAD `1c9124231` · **코드/설정/패키지 변경 0**

---

## A. api-server 현재 테스트 구조

| 항목 | 실측 |
|---|---|
| 테스트 실행 스크립트 | `package.json`: `"test": "node ./test.mjs all"`, `"test:unit": "node ./test.mjs unit"`, phase2~phase12/risk/smoke/telegram |
| 러너 구현 | **자체 esbuild 번들러 `test.mjs` (323줄)** — 각 `.test.ts`를 `bundle:true, format:'cjs', platform:'node', target:'node20', define:{'import.meta.env':'{}'}`로 **os.tmpdir()에 번들**한 뒤 `node --test`로 실행, 종료 시 temp 삭제 |
| 의존성 | dependencies 12종, devDependencies 10종. **esbuild 0.27.3 설치됨** |
| 러너 패키지 | vitest/jest/tsx/ts-node/mocha/supertest **전부 미설치**(루트·api-server·FE 모두) |
| lockfile | api-server 자체 lockfile **없음**. 루트 `pnpm-lock.yaml`(304,226 bytes, mtime 2026-11-18)만 존재 |
| tsconfig | `module: ESNext`, `moduleResolution: bundler`, `allowImportingTsExtensions: true`, `outDir: dist`, `include: ["src"]` |
| 테스트 파일 수 | `.test.ts`/`.test.mjs` **297개** |
| test.mjs 등록 | **183개** (미등록 **114개**) |
| FE 테스트 방식 | `package.json`에 `"test:unit": "tsx --test src/lib/*.test.ts src/hooks/*.test.ts"` 추가돼 있으나 **tsx 미설치** → 실제로는 `node --test src/lib/*.test.ts`로 실행 |
| CI | `.github/workflows/application-fast-ci.yml` 가 `pnpm --dir api-server run test:unit`, `pnpm --dir api-server run typecheck`, FE `typecheck`/`test:e2e` 실행. **자체 러너가 CI 공식 경로** |

## B. 실행 불가의 근본 원인과 재현 증거

**"러너 부재"가 아니었다.** 실제 재현 결과:

```
$ cd api-server && node test.mjs phase2
# tests 22 / pass 22 / fail 0

$ node test.mjs phase6
# tests 122 / pass 122 / fail 0   ← stock-analyzer/src/lib/paper-trading-storage.test.ts 포함
```

| # | 근본 원인 | 증거 |
|---|---|---|
| R1 | **FE 전역 `node --test src/lib/*.test.ts` 글롭이 api-server 소스를 교차 import하는 2개 파일을 집어들임**. Node ESM은 api-server의 확장자 없는 상대 import를 해석하지 못함 (`ERR_MODULE_NOT_FOUND ... paper-trading-core.service`) | FE 전체 실행 시 `not ok 41/45`. esbuild 번들 경로(phase6)에서는 **122/122 통과** |
| R2 | 위 2개 파일은 **이미 api-server 러너(phase6)가 실행 중** — 즉 실제 미실행이 아니라 **FE 글롭 문맥에서만 실패** | `test.mjs:35` 에 `stock-analyzer/src/lib/paper-trading-storage.test.ts` 등록, 해당 파일이 `./paper-flat-recovery-backend.test.ts`를 import |
| R3 | **api-server 테스트 297개 중 114개가 어떤 그룹에도 없음** → CI `test:unit`에서 **한 번도 실행되지 않음** (예: `providers/yahoo.test.ts`, `features/member-investment/*`, `services/authoritative-paper-*`, `routes/strategy-promotion.smoke.test.ts`) | test.mjs 그룹 추출 스크립트로 114개 미등록 확인 |
| R4 | FE `test:unit` 스크립트가 **설치되지 않은 `tsx`** 를 호출 → 스크립트 자체가 즉시 실패 | `node_modules/.bin/tsx` 없음, devDependencies에 tsx 없음 |
| R5 | 사전 존재 미커밋 변경: `api-server/test.mjs`(+47줄, 그룹 확장), `stock-analyzer/package.json`(+1줄, `test:unit`) | `git diff` — mtime 2026-12-04/12-02, **이번 라운드 이전** 변경 |

## C. 기존 테스트별 실행 가능성

| 테스트 | 등록 여부 | 독립 실행 결과(esbuild 번들) | 차단 원인 | 환경 의존 |
|---|---|---|---|---|
| `trade-execution-pre-submission.test.ts` | **등록됨** | **45/45 pass** | 없음 | env만(테스트 내부에서 설정/복원). DB·네트워크 불필요 |
| `paper-trading-storage.test.ts` (FE) | phase6 등록 | **phase6 122/122 pass** | FE `node --test` 글롭에서만 실패(R1) | 없음 |
| `paper-flat-recovery-backend.test.ts` (FE) | storage가 import | phase6 내 포함 통과 | FE 글롭에서만 실패(R1) | 없음 |
| `/api/crypto/futures/candles` 정렬 계약 | **BE 라우트 테스트 없음** | — | 테스트 자체가 없음(Round 68에서 FE 정적 계약 테스트만 추가) | — |
| 미등록 114개 중 표본 14개 | 미등록 | **14/14 pass, 58 tests** (yahoo, rss-date, finnhub, naver, device-trust, member-investment, automatic-live-owner-policy, strategy-promotion.smoke, research-overview, provider-failure-log, intelligence-v2, authoritative-paper-partial-fill, trade-execution-ledger.route, trade-execution-pre-submission) | 등록 누락(R3) | 샘플 중 DB/실거래소 필수 없음 |
| DB/Supabase 참조 테스트 | 일부 | 미실행 | 환경 의존 | `DATABASE_URL`/`createClient` 참조 4개 파일, 네트워크 fetch 참조 64개 파일(대부분 mock) |

## D. A/B/C 최소 복구 대안 비교

| 항목 | **A안: 기존 자산만 재사용** | B안: 러너 패키지 1종 추가(tsx 또는 vitest) | C안: 별도 최소 래퍼/설정 신설 |
|---|---|---|---|
| 변경 파일 | `api-server/test.mjs`(그룹 추가), `stock-analyzer/package.json`(script 정리) | `stock-analyzer/package.json` + 루트 `pnpm-lock.yaml` | 새 스크립트 1개(예: `scripts/run-ungrouped-tests.mjs`) + package.json |
| 추가 패키지 | **0** | 1 (tsx 또는 vitest) | 0 (esbuild 재사용) |
| 버전·호환 | esbuild 0.27.3(설치됨), Node 22.23.1 | tsx 최신 / vitest는 jsdom·vite 의존까지 끌어옴 | esbuild 0.27.3 |
| lockfile 변경 | **없음** | 있음(pnpm-lock 1건 이상, 재설치 필요) | 없음 |
| 빌드·런타임 영향 | 없음(temp 번들) | 없음(dev 전용) | 없음 |
| FE 테스트 영향 | 2개 교차 import 파일을 FE 글롭에서 제외하거나 그대로 두고 문서화 | tsx 설치 시 FE `test:unit` 정상화(부수 효과) | 영향 없음 |
| CI 영향 | `test:unit`이 새 그룹을 자동 포함 → **커버리지 증가** | lockfile 변경 → CI 캐시/설치 단계 영향 | CI 스크립트 추가 필요 |
| 격리성 | 파일 단위 bundle+`node --test`(이미 검증) | 동일 수준 | 동일 수준 |
| 롤백 | 파일 1~2개 revert | 패키지 제거 + lockfile revert | 파일 1개 삭제 |
| 예상 작업량 | 1~2시간(선별 포함) | 0.5시간 + 설치/검증 리스크 | 2~3시간(중복 러너 유지보수) |
| 위험도 | 낮음(단, 미등록 114개 중 환경 의존 파일 선별 필요) | 중간(신규 의존성·lockfile·버전 드리프트) | 중간(러너 이중화) |

## E. 권장 대안과 근거

**A안**을 권장한다.
1. 러너는 이미 존재하고 **CI 공식 경로**이며, phase2 22/22·phase6 122/122·표본 14/14로 **작동이 실측 확인**됐다.
2. 미설치 패키지를 추가할 이유가 없다(B안의 이점이 tsx 스크립트 정리 하나뿐).
3. C안은 A안과 기능이 같으면서 유지보수 대상만 늘린다.
4. "BLOCKED_TEST_INFRA 2건"은 실제 미실행이 아니라 **FE 글롭 문맥 실패**이므로, 제품 결함이 아니라 **테스트 배선 문제**로 재분류해야 한다.

## F. 변경 예상 파일·패키지 (승인 후)

| 파일 | 변경 | 패키지 |
|---|---|---|
| `api-server/test.mjs` | (선별한) 미등록 테스트 그룹 추가, 예: `groups.ungrouped` + `unit`에 편입. **이미 사전 미커밋 +47줄이 있으므로 추가 편집은 그 위에 최소 diff로** | 없음 |
| `stock-analyzer/package.json` | `test:unit`을 `tsx --test` → `node --test src/lib/*.test.ts src/hooks/*.test.ts`로 정정하거나, 교차 import 2파일을 글롭에서 분리 | 없음 |
| (선택) `api-server/src/routes/crypto.candles-order.route.test.ts` | 4개 시장 캔들 정렬 계약 라우트 테스트 신설 | 없음 |

## G. 의존성·빌드·운영 영향

- 의존성: **변경 0**(A안). lockfile 무변경.
- 빌드: `build.mjs`/`dist` 무관 — 러너는 `os.tmpdir()`에만 쓴다. 이번 조사에서도 temp 외 파일 생성 없음.
- 운영: PM2·cron·BTC Grid·스캐너·`.env` 무접촉. 테스트는 실거래소 주문을 호출하지 않는다(§I).
- CI: 새 그룹이 `test:unit`에 자동 포함되어 커버리지가 늘고, 실패 시 CI가 정확히 알린다.

## H. 롤백 계획

1. `git checkout -- api-server/test.mjs stock-analyzer/package.json` (사전 미커밋 변경 보존을 위해 **부분 revert는 patch 단위**로 수행).
2. lockfile 변화 없음 → 재설치 불필요.
3. 신설 테스트 파일이 있으면 삭제만으로 원복.

## I. 실거래 사전 차단 테스트 복구·검증 계획 (실행 금지, 계획만)

1. 러너 자체 확인: `node test.mjs phase2` (22/22 기대).
2. 독립 단위: phase4/5 → risk → phase7~9 순차.
3. API 계약: `node test.mjs smoke`.
4. paper 저장·복구: `node test.mjs phase6` (122/122 — `paper-trading-storage` + `paper-flat-recovery-backend` 포함).
5. 캔들 정렬 계약: Round 68 수정(`crypto.ts` 오름차순)에 대한 라우트 테스트 신설 후 실행.
6. **실거래 pre-submission 차단**: `trade-execution-pre-submission.test.ts` (45/45, 네트워크 주문 0). 플래그 누락 케이스(`LIVE_TRADING`/`REAL_ORDER_ENABLED`/`PRIVATE_TRADING_API_ALLOWED` 제거)가 `LIVE_EXECUTION_DISABLED`/`*_OFF`로 차단되는지 확인.
7. 안전 실패 확인: 환경변수 미설정 상태에서 예외·차단 코드가 나오는지 확인.
- **mock/격리 결과를 실제 거래소 안전성 증명으로 표현하지 않는다.** 이 라운드에서 실제 주문·개인 API 호출은 0회.

## J. 보호 상태·안전 잠금 전후

브랜치/HEAD·매니페스트 39/40(diff=`run-research-loop.js`)·cron 42/d4fb7615·PM2 26/26·health 200/200·BTC 4022323·큐 `82/11/63/8` sha `c1f5efd3a17c` — **시작/종료 동일**. `git status` 변화 420건(이번 라운드 신규 변경 0; 보고서/JSON만 추가 예정). `.env`·PM2·환경변수·lockfile 무변경.

## K. 작업량·위험도

| 작업 | 예상 | 위험 |
|---|---|---|
| A1 FE `test:unit`/글롭 정리 | 10분 | 낮음 |
| A2 미등록 114개 선별·그룹 편입 | 1~2시간 | 낮음~중(환경 의존 파일 제외 판단) |
| A3 캔들 정렬 라우트 테스트 신설 | 30분 | 낮음 |
| 전체 | **2~3시간** | **낮음** |

## L. 승인 요청 항목

1. **A안 실행 승인** — `api-server/test.mjs` 그룹 추가(패키지 설치 0, lockfile 무변경).
2. **FE `test:unit` 스크립트 정정 승인** — `tsx`(미설치) → `node --test` 또는 교차 import 2파일 분리.
3. **"BLOCKED_TEST_INFRA" 라벨 재분류 승인** — 2건은 phase6에서 통과 중이며 FE 글롭 문맥 실패로 재분류.
4. (선택) 미등록 114개 전수 실행 dry-run 승인 — 실패/환경 의존 파일 목록을 먼저 산출한 뒤 편입.
5. (선택) 캔들 정렬 라우트 테스트 1건 신설 승인.

**이번 라운드는 위 1~5를 수행하지 않았습니다. APPROVAL_REQUIRED 상태로 종료합니다.**
