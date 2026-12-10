# MASTER PROJECT — 13개 기능 · 4개 시장 완성도 대시보드

- 작성: 2026-12-05 (라운드 62)
- 원칙: **테스트 통과 ≠ 기능 완성**. 인증 계정이 없어 화면 데이터 검증이 불가한 항목은 `BLOCKED` 이며 `PASS` 로 계산하지 않는다.
- 산정: 13개 기능 × 필수 검증 10항목 = **필수 항목 130개**. 임의 백분율 없이 판정 개수만 센다.

---

## 0. 보호 대상 무결성 (조사 전 / 후 동일)

| 항목 | 기준값 | 현재 | 판정 |
|---|---|---|---|
| 브랜치 / HEAD | `agent/research-ui-markets-20261202` / `1c9124231` | 동일 | 유지 |
| 보호 매니페스트 | 40개 | 40개 존재 · 해시 39 일치 / 1 차이(`scripts/run-research-loop.js`) | 유지 |
| cron | 42줄 sha1 `d4fb761517bd11c263a996fedaa4f64ab1d32f18` | 동일 | 유지 |
| PM2 | 26/26 online | 26/26 online | 유지 |
| 헬스 | /healthz · /api/health 200 | 200 / 200 | 유지 |
| BTC Grid PID | 4022323 | 살아있음(node) | 유지 |
| 안전 플래그 | NONE / false ×5 | 전부 비활성 | 유지 |
| 큐 | 82 / 11 / 63 / 8, sha `c1f5efd3a17c…` | 동일 | 유지 |

### 정정: 보호 경로 미커밋 변경은 1건이 아니라 6건 (모두 선행)

| 파일 | mtime |
|---|---|
| `scripts/apply-hypothesis-params.js` | 2026-11-30 13:18 |
| `scripts/auto-dev-loop.js` | 2026-11-30 19:22 |
| `scripts/lib/auto-dev/dual-ai-router.js` | 2026-11-30 13:19 |
| `scripts/lib/auto-dev/failure-memory.js` | 2026-11-30 14:10 |
| `scripts/run-research-loop.js` | 2026-12-01 20:33 |
| `tests/auto-dev-pipeline.test.js` | 2026-11-30 13:23 |

(경로 기준 `market-prediction-lab/`)
→ 6건 모두 이번 세션(2026-12-05) 이전 mtime. 본 에이전트는 읽기만 했다(수정·삭제·체크아웃 없음). **보호 위반 아님. 라운드 57~60 보고의 "1건" 표기를 정정한다.**

---

## 1. 이번 라운드 실행 증거

| 검증 | 명령 | 결과 |
|---|---|---|
| FE 테스트 | `node --test src/lib/*.test.ts` | 417 실행 / **415 통과** / 2 실패(BLOCKED_TEST_INFRA) |
| 타입체크 | `tsc --noEmit -p tsconfig.json` (stock-analyzer) | **0 오류** |
| 타입체크 | `tsc --noEmit -p tsconfig.json` (api-server) | **0 오류** |
| E2E (mock 인증 모드) | `playwright test -c playwright.readonly-gate.config.ts feature-route-gate` | **18/18 통과** |
| E2E (프로덕션 유사 모드) | `playwright test -c playwright.gate-plain.config.ts` | **24 통과 / 1 skip(BLOCKED)** |
| 반응형 | 두 모드 공통 | /login, /ai-chart × 390 / 834 / 1440px **오버플로 0** |
| 기존 게이트 회귀 | `public-gate.spec.ts` | 통과(헬스 200/200, non-GET 차단 자체검증 포함) |

신규 파일
- `stock-analyzer/e2e/readonly-gate/feature-route-gate.spec.ts` — 13개 영역 라우트 게이트 + 4개 시장 진입 + 반응형
- `stock-analyzer/playwright.gate-plain.config.ts` — `VITE_PHASE*_E2E` 플래그 없이 Vite 직접 기동(프로덕션 유사 권한 게이트 검증)

### 관측 결과: 무인증 라우트의 `/api` 호출 = 0건
`api-observability.spec.ts` 로 11개 라우트를 각각 4초간 관측(mock 모드·프로덕션 유사 모드 양쪽)한 결과 **모든 라우트에서 `/api` 요청 0건, 쓰기 0건, 5xx 0건, pageerror 0건**.
→ 권한 게이트가 데이터 요청 이전에 동작한다는 뜻이며, "무인증에서 데이터 노출 없음"의 강한 증거다. 동시에 **FE→BE 런타임 검증은 인증 없이는 불가능**하다는 것도 확정됐다.

### 이번 라운드의 실제 발견 3건
1. **E2E 래퍼 서버는 일부 라우트를 "공개 테스트 변형"으로 렌더링한다.** `start-vite-e2e-server.mjs` 가 `VITE_PHASE11_E2E=true` 등을 주입하므로 `/ai-chart` 는 mock 모드에서 게이트 없이 열린다. → mock 모드 결과만으로 권한 검증 PASS 를 주장하면 안 된다. 그래서 **프로덕션 유사 모드 게이트를 별도로 만들어 재검증**했다.
2. **프로덕션 유사 모드에서 `/login` 은 로그인 폼이 아니라 "계정 저장소 설정이 필요합니다"를 표시한다.** 실제 `VITE_SUPABASE_*` 가 없기 때문이며, 이는 mock 을 실제처럼 보이지 않는 **정직한 상태 표시**다. 즉 로그인 폼 E2E는 mock 모드에서만 가능하고 **실제 로그인은 BLOCKED**.
3. **`자동매매` 페이지의 `fixture` 35건은 mock 데이터 노출이 아니다.** 테스트 주입 prop(`fixture?:`)과 상태값 `'fixture'` 뿐이며, 주입이 없으면 서버 상태를 조회한다. (이전 라운드 의심 항목 → 기각)

---

## 2. 기능별 10항목 매트릭스

범례 `P`=실행 검증 통과 / `S`=정적 근거만(런타임 미확인) / `B`=BLOCKED(인증·외부 의존) / `N`=해당 없음·미검증

| # | 기능 | 라우트 | 필요 권한 | 1 화면 | 2 버튼/입력 | 3 FE→BE | 4 데이터출처 | 5 로딩/빈/오류 | 6 권한 | 7 실데이터 | 8 복구 | 9 반응형 | 10 E2E |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | AI 연구센터 | /research-center | canAccessBasicInfo | S | B | S | S | S | S | B | B | B | S |
| 2 | 자동매매 | /auto-trading | canAccessAutoTrading | S | B | S | S | S | S | B | B | B | S |
| 3 | 자동 모의매매 | /paper-trading | canAccessPaperTrading | S | B | S | S | S | S | B | B | B | S |
| 4 | 자동 백테스터 | /backtests | canAccessBacktests | S | B | S | S | S | S | B | B | B | S |
| 5 | AI 차트 | /ai-chart | canAccessAiChart | **P** | S | S | S | S | S | B | B | **P** | S |
| 6 | AI 차트 실시간 | /ai-chart 내 | 동일 | S | B | S | **P** | S | S | B | **P** | B | S |
| 7 | AI 분석 | /ai-chat | canAccessBasicInfo | S | B | S | S | S | S | B | B | B | S |
| 8 | 매매일지 | /journal | 로그인 필요 | S | B | S | S | S | S | B | B | B | S |
| 9 | 회원관리 | /admin | canManageMembers | S | B | S | S | S | S | B | B | B | S |
| 10 | 신호검색기 | /scanner | canAccessBasicInfo | S | B | S | S | S | S | B | B | B | S |
| 11 | 텔레그램 | /telegram-order | canAccessBasicInfo | S | B | S | S | S | S | B | B | B | S |
| 12 | 거래소 계정 연결 | /account | 공개(로그인 화면) | **P** | **P** | S | S | **P** | N | B | B | **P** | S |
| 13 | AI 기능 통합 | /ai-chart · /ai-chat | — | S | B | S | S | B | S | B | B | B | S |

각 `P` 의 근거
- **1 화면(AI 차트·계정)**: 실제 화면 DOM 렌더 확인. AI 차트는 "종목 미선택" 빈 상태로 데이터 없음. 계정은 로그인 폼(입력 2개 + 제출 버튼) 실측.
- **2 버튼/입력(계정)**: 아이디/비밀번호 입력에 값이 들어가고 제출 버튼이 활성화됨을 확인(실제 제출·계정 생성은 금지).
- **5 로딩/빈/오류(계정)**: 로딩 스켈레톤 → "계정 저장소 설정이 필요합니다"(설정 누락) 상태가 구분되어 표시됨을 확인.
- **9 반응형(AI 차트·계정)**: 390/834/1440px 에서 가로 오버플로 0.

### 정정: 6번(권한 검증)은 `P` 가 아니다 (라운드 62 의 18 → 6)
라운드 62 에서는 6번을 12건 `P` 로 계산했으나, 게이트 종류를 DOM 마커로 식별해 재검증한 결과 다음 두 가지가 드러났다.
1. 게이트 판정 문자열에 **로딩 문구(`화면을 불러오는 중`)** 가 섞여 있어, 아직 스켈레톤인 화면을 게이트로 오판했다.
2. 프로덕션 유사 모드(실제 Supabase 설정 없음)에서 11개 라우트 전부 **`STORAGE_NOT_CONFIGURED`**(계정 저장소 설정 누락 안내)로 폴백한다. 이는 **권한 거부가 아니라 설정 부재**다.
3. mock 인증 모드에서는 9개 라우트가 `LOGIN_REQUIRED`(로그인 폼)로 차단됐지만, mock 인증 환경이므로 프로덕션 권한 증거로 쓸 수 없다.
→ 따라서 6번은 `S`(전역 인증 가드 코드 존재 + mock 환경에서 로그인 요구 확인, **등급별 CapabilityGate 실행 검증은 미실시**)로 내린다.
→ `GATE_KIND` 로그로 라우트별 차단 사유를 산출물에 남긴다(라운드 64 보고서).

### 집계 (130개) — 라운드 64 정정 반영
| 판정 | 개수 | 비율 |
|---|---|---|
| `P` 실행 검증 통과 | **8** | 6.2% |
| `S` 정적 근거만 | 76 | 58.5% |
| `B` BLOCKED | 46 | 35.4% |
| `N` 해당 없음/미검증 | 1 | 0.8% |

- **구현률(정적)**: 13/13 화면 존재, 13/13 FE→BE 경로 정적 매칭 → 100%(정적 근거, 런타임 미확인)
- **검증률(실행)**: 8/130 = **6.2%**
- → **완성 100% 선언 불가.** 나머지 76개는 "정적 근거만", 46개는 인증 계정 부재로 BLOCKED.

---

## 3. 미완성 목록

### P0 · 외부 의존(승인 필요)
1. **인증 세션 부재** → 11개 기능의 2·7·8·10 및 대부분의 5·9 항목 BLOCKED.
   - 최소 승인: ① 승인된 QA 회원 1개 ② 로컬 Vite 에 실제 `VITE_SUPABASE_URL`/`VITE_SUPABASE_ANON_KEY` 주입(별도 승인, 미실행)
2. **`/login` 실제 로그인 불가** — 설정 누락 상태만 표시. 위 ② 없이는 어떤 형태의 실제 로그인 검증도 불가.

### P1 · 인프라 공백
3. **api-server 테스트 러너 부재** — 확장자 없는 import + `outDir: dist`(emit) 구조라 Node strip-only 실행 불가. api-server 자체 테스트 전부 실행 불가. FE 테스트 2건이 이 때문에 `BLOCKED_TEST_INFRA`:
   - `src/lib/paper-flat-recovery-backend.test.ts`
   - `src/lib/paper-trading-storage.test.ts`
   - 해결: api-server 전용 러너 도입 또는 import 확장자 정비(약 760파일) → **대량 변경, 승인 필요**

### P2 · 개선
4. `AI 차트 실시간`: 무인증 미개시는 확인. 인증 후 재연결·백오프·오류 표시 미검증.
5. `3 FE→BE`: 정적 경로 매칭은 완료(라운드 52). 이번 라운드에 브라우저 관측을 시도했으나 **무인증 상태에서는 11개 라우트 모두 `/api` 호출 0건**(권한 게이트가 데이터 접근 자체를 막음)이었다. 즉 런타임 배선 증거는 인증 세션 없이는 만들 수 없다 → `S` 유지(인증 후 `P` 승격 가능).

---

## 3-bis. 라운드 63 개발 변경 (비보호)
`/account` 설정 누락 카드를 **실행 가능한 진단 안내**로 교체:
- `src/lib/supabase-env-requirements.ts`(신규, 순수) — 필수 env **키 이름**만 계산(`missingSupabaseEnvKeys`)
- `src/lib/supabase.ts` — `missingSupabaseEnv` export(값 미접근)
- `src/pages/account.tsx` — `data-testid="account-storage-not-configured"` + 누락 키 목록 + "설정 반영 후 새로 고침" 버튼
- 검증: 단위 5/5, FE 422 실행/420 통과, tsc 0, E2E(프로덕션 유사) 통과 — **키 이름만 표시, JWT 패턴 미노출 확인**

→ `exchange-connection` 의 5번(로딩/빈/오류 구분) 항목은 이 화면 범위에서 `P` 로 유지되고, 안내 품질이 개선됐다.

## 3-ter. 라운드 65 제품 코드 수정 (비보호)
1. **알림 읽음 처리 실패 은폐 결함(P1)** — `authorizedFetch` 는 HTTP 오류에서 throw 하지 않는데 `alerts.tsx` 가 반환값을 무시해 401/500 에서도 **사용자 안내 없이 그대로**였다. `src/lib/notification-read.ts`(신규 순수 모듈)로 실패를 값으로 돌려주게 하고, 화면에 `role="alert"` 배너 + "다시 불러오기" + 처리 중 버튼 비활성화를 추가. 실패 시 화면 이동 금지.
2. `/install` 아이콘 대체텍스트 앱 이름 불일치 수정.
검증: 신규 단위 10/10 · FE 430/432 · tsc 0/0 · E2E 공개 7/7.

## 4. 다음 자동 선택 작업 (K)
1. 공개 라우트에서 실제 발생하는 GET 요청·응답 코드를 기록해 `3 FE→BE` 를 `S`→`P` 로 승격(쓰기 0 유지).
2. 4개 시장 개별 파이프라인 응답 계약을 GET 전용으로 실측(KR/US/SPOT/FUTURES).
3. P1 인프라 공백은 승인 요청 문서만 작성(대량 변경 금지 원칙).

---

## 5. 라운드 67 — AI 차트 실시간 재연결·오류 표시 (제품 코드 수정)

- **승격 2건**: 4 데이터출처 = `P`(실제 Upbit 공개 피드에서 12초 80건 실체결 수신), 8 복구 = `P`(실제 TCP 1006 단절 → RECOVERING → 1.1초 만에 LIVE_STREAM, 복구 후 231건 추가 수신, 소켓 2개·중복 없음).
- **수정 결함 6건**: RECOVERING refetch 로 인한 무한 재연결/중복 요청(D1), 수동 재시도 불가(D2), 핸드셰이크 실패 무재시도(D3), DATA_STALE 미구분(D4), 마지막 수신 시각 미표시(D5), 401/403·5xx 비-JSON 오분류(D6).
- **변경 파일**: `ai-chart-public-stream-client.ts`, `unified-analysis-chart.tsx`, `unified-chart-data.ts` (+ 테스트 1, 문서 2). 신규 제품 모듈 0.
- **검증**: 신규 14/14 · FE 458/456(2 = 기존 BLOCKED_TEST_INFRA) · tsc FE 0 / api 0 · 공개 게이트 47 passed/1 skipped.
- **남은 BLOCKED**: 인증 후 실화면 상태 배지(재연결/STALE/AUTH_REQUIRED) E2E.
- ⚠️ **보호 플래그 정정**: 운영 배포 `/opt/stock-app/api-server/.env`의 `REAL_ORDER_ENABLED=true`, `PRIVATE_TRADING_API_ALLOWED=true` (LIVE_TRADING/AUTO_TRADING/ACTIVATION=false). Round 66의 "전부 false"는 대시보드 페이로드 기준 오기였다. 지시에 따라 **미수정·보고만**.
- **다음 1순위**: 4개 시장 캔들 REST 공개 GET 실측으로 AI 차트 데이터출처/FE→BE 실행 증거 확장.

---

## 6. 라운드 68 — 4개 시장 캔들 REST 실측

- **공개 공급원 실측(인증 불필요)**: UPBIT 5m/1D 200 ✅ · BITGET 선물 200행(오름차순 200/200) ✅ · US Yahoo AAPL 79봉(USD/NY) ✅ · KR Yahoo 005930.KS 73봉(KRW/Asia-Seoul) ✅. **키움 1순위는 사설 키 필요 → UNAVAILABLE**.
- **앱 BE 응답**: `/api/crypto/spot|candles`, `/api/crypto/futures|candles`, `/api/stocks/*/candles` 4개 모두 `LOGIN_REQUIRED` → **BLOCKED(세션 없음)**. mock 대체 없음.
- **수정 결함 2건**: (1) `/api/crypto/futures/candles`가 Bitget 오름차순 응답을 `reverse()`해 **내림차순** 반환 → 시간 오름차순 정렬로 수정(spot 계약과 통일). (2) `/stock-info` 선물 탭 `candles.at(-1)` 가정 → `latestCandleByTime()`으로 최신 봉 선택(기존 `chart-candle-normalizer.ts` 재사용, 신규 모듈 0).
- **검증**: 대상 19/19 · FE 460/458(2 = 기존 BLOCKED_TEST_INFRA) · tsc FE 0 / api 0 · `/stock-info`·`/crypto` 무인증 화면 오류 0·쓰기 0(계정 폴백, BLOCKED).
- **실거래 추적**: 주문 차단은 2중(`LIVE_EXECUTION_DISABLED`, 제출 직전 capability blockCodes) + 자동경로 6플래그 AND. 단 api-server 러너 부재로 차단 테스트 **미실행** → **SAFETY_REVIEW_REQUIRED**(PASS 선언 안 함).
- **점수 변동 없음** (P8/S76/B46/N1): 공급원은 실측했으나 BE·화면이 인증으로 BLOCKED이고 KR 1순위 미실측이라 기준 4(데이터출처)를 `P`로 올리지 않는다.
- **다음 1순위**: api-server 실행형 테스트 경로 확보(러너/계약 하네스).

---

## 7. 라운드 69 — api-server 테스트 러너 조사 (읽기 전용 · APPROVAL_REQUIRED)

- **러너는 이미 존재**: `api-server/test.mjs`(esbuild 번들→tmp→`node --test`), CI `test:unit` 공식 경로. 실측 `phase2 22/22`, `phase6 122/122`.
- **"BLOCKED_TEST_INFRA 2건"은 오분류**: `paper-trading-storage`·`paper-flat-recovery-backend`는 phase6에서 통과. FE `node --test` 글롭 문맥에서만 api-server 확장자 없는 import 때문에 실패.
- **실제 공백**: api-server 테스트 297개 중 **114개가 어떤 그룹에도 미등록** → CI 미실행. 표본 14개(58 tests)는 **14/14 통과**, `trade-execution-pre-submission`도 **45/45 통과**(네트워크 주문 0).
- **FE `test:unit` 스크립트는 미설치 `tsx` 호출** → 스크립트 자체가 실패(우리는 `node --test`로 대체 실행 중).
- **권장 A안(신규 패키지 0, lockfile 무변경)**: (1) 미등록 테스트 선별해 `test.mjs` 그룹 추가, (2) FE 스크립트 정정/글롭 분리, (3) 라벨 재분류, (4) 캔들 정렬 라우트 테스트 신설.
- **이번 라운드 변경 0** — 패키지 설치·설정·코드·lockfile·.env·PM2 무변경, 실주문 호출 0.
- **다음 1순위**: 위 A안 승인 후 테스트 배선 복구(2~3시간, 위험 낮음).

---

## 8. 라운드 70 — api-server 테스트 인프라 정정 및 검증 복구

- **러너 재사용(A안)**: `api-server/test.mjs`에 `ungroupedSafe`(71) · `candlesContract`(1) · `ungroupedDrift`(1) 그룹 추가, `groups.unit` 선두 편입 → CI `test:unit`이 그대로 실행. **신규 패키지 0 · lockfile 무변경**.
- **등록 커버리지**: 183/297 → **256/298**. 남은 미등록 42건 = 네트워크 검토 22 · WRITE_RISK 18 · ENVIRONMENT_DEPENDENT 2 (전수 dry-run, **테스트 실행 0회**).
- **FE 글로브 정정**: `test:unit`에서 api-server 교차 import 2파일 제외 → **FE 458/458 pass(28 suites)**. 두 파일은 api-server `phase6`에서 **122/122**로 실행(실행 위치 소실 없음, PASS 숫자 조작 없음).
- **BLOCKED_TEST_INFRA 2건 소멸**: `paper-trading-storage`·`paper-flat-recovery-backend`는 phase6 통과가 확인되어 **FE 글롭 문맥 오분류**로 라벨 정정(인증/DB/운영 검증 주장 아님).
- **그룹 결과**: phase2 22/22 · phase6 122/122 · phase12 903/903(pre-submission 45/45) · candlesContract 5/5 · ungroupedSafe 538/538 · ungroupedDrift 8(4 pass / 4 fail, exit 1) — 전부 **exit code 분리 기록**.
- **신규 계약 테스트**: `/api/crypto/futures/candles` 시간 오름차순 5케이스 전부 PASS. 과정에서 **실제 제품 결함 1건**(`time=null` 봉 응답 노출) 발견 → `crypto.ts` `.filter`로 수정.
- **실거래 경계**: pre-submission 45/45, **실주문 0회 · 개인 API 0회**. 이는 "플래그 게이트가 fail-closed"라는 증거이며 실제 거래소 전체 안전성 증명이 아니다.
- **정적 검사**: FE tsc 0 / api-server tsc 0.
- **보호 무결성**: branch·HEAD·manifest 39/40(diff=`run-research-loop.js`)·cron 42/d4fb7615·PM2 26/26·health 200/200·BTC 4022323·queue 82/11/63/8(c1f5efd3a17c) **전부 작업 전과 동일**. 사전 미커밋 3종 중 `run-research-loop.js` hash 무변경, 나머지 2종은 승인 범위 내 의도된 변경(diff 백업 보관).
- **승인 범위 밖(미수정)**: `unified-trade-journal-canonical-binding.service.test.ts` 4건 기존 드리프트 → `ungroupedDrift`로 격리 후 보고.
- **점수 변동 없음**: P8 / S76 / B46 / N1 = **6.2%**. 테스트 인프라 정정은 13기능×10기준 항목을 새로 통과시킨 것이 아니므로 임의 상향하지 않는다.
- **다음 1순위**: ① `ungroupedDrift` 4건 제품 계약 판정 → 승인 후 수정 ② WRITE_RISK 18건 쓰기 대상 감사 ③ 네트워크 22건 fetch mock 격리 감사.

---

## 9. 라운드 71 — ungroupedDrift 4건 계약 판정 (읽기 전용 · APPROVAL_REQUIRED)

- **판정: 4건 모두 `DATA_FIXTURE_INVALID`.** 실제값이 4건 모두 `MISMATCH / SYNCED_JOURNAL_OWNER_STATE_MISMATCH` — 테스트가 의도한 검증 지점(lineage 부재 / VERIFIED / settlement / 배포 SHA)에 **도달하기 전** 동기화 게이트에서 종료.
- **근본 원인 3단**: ① 테스트 `syncedJournalPayload()`에 필수 필드 `orderId` 누락(`PaperJournalEntry.orderId: string` 필수) ② 14분 뒤 구현 커밋 `17699e12c`가 `owner.orderId === trade.initialEntry.orderId` 추가하며 fixture 미갱신 ③ 이 테스트 파일은 **어떤 CI 그룹에도 등록된 적 없어** 2026-09-24~2026-12-05 한 번도 실행되지 않음.
- **실행 증거**: `/tmp` 복사본에서 **`orderId` 1줄만 추가 → 8/8 pass**. 리포지토리 파일 무변경.
- **계약 확정**: 부재(→`NOT_AVAILABLE`) vs 불일치(→`MISMATCH`)는 분리 유지. `VERIFIED`는 **후보 identity 검증**이며 settlement/trigger/full-cost/netPnl은 별도 boolean(수익성 크레딧 항상 0). `SYNCED_JOURNAL_OWNER_STATE_MISMATCH`(교차 소스 동기화)와 `CANONICAL_PAPER_OWNER_LINEAGE_MISMATCH`(레코드 내부 lineage)는 **다른 계층 — 병합 금지**.
- **최소 수정안**: 테스트 fixture `orderId: 'order-1'` **+1줄** (제품 코드 0줄). 선택: orderId 위조/누락 회귀 테스트 2건, `ungroupedDrift` → `unit` 승격.
- **잔여 모호성(보류)**: 필드 "누락"도 `MISMATCH`로 표현되는 문제 — 실제 사례 미확인, enum 확장은 비용 대비 효익 낮아 이번 범위 밖.
- **보호 무결성**: branch/HEAD/manifest 39-40/cron 42-d4fb7615/PM2 26-26/health 200-200/BTC 4022323/queue 82-11-63-8(c1f5efd3a17c) 전부 동일. **리포지토리 변경 0줄**(조사 산출물 문서/JSON 제외).
- **점수 변동 없음**: P8 / S76 / B46 / N1 = **6.2%**.
- **다음 1순위**: A1(fixture 1줄) 승인 → `ungroupedDrift` 8/8 → A2 회귀 테스트 → A3 CI 승격.

---

## 10. 라운드 72 — fixture 복구 + 그룹 재분류 (A1+A2)

- **A1**: `syncedJournalPayload()`에 **`orderId: 'order-1'`(+주석 4줄)** 추가 — 값은 같은 테스트의 인증 원장 항목이 쓰는 **실제 주문 식별자**이며, `PaperJournalEntry.orderId`는 필수 필드. assertion·기대 상태 변경 **0**. → 대상 **8/8 pass, RC=0**.
- **A2**: 대상 파일을 `ungroupedDrift` → **`ungroupedSafe`로 이동(정확히 1회 등록, 중복 0)**. 마지막 구성원 이동으로 빈 그룹이 되어 `node --test` 인자 0개(cwd 스캔) 위험이 생기므로 **그룹과 모드를 함께 제거**(모드 호출 시 RC=1 `Unknown test mode`). 다른 파일 재분류 0, 실행 범위 확대·축소 0.
- **그룹 결과**: `ungroupedSafe` **72파일 / 546 tests / 546 pass / 0 fail (RC=0)** — R70의 538에 **+8**(대상 8개). `phase2` 22/22(RC=0) 회귀 canary 통과. `phase6` 122/122·`phase12` 903/903은 이번 diff와 무관(R70 실측 유지).
- **타입 검사**: api-server **0 errors** · FE **0 errors** · `node --check test.mjs` OK · `git diff --check` clean.
- **제품 코드 0줄**: `unified-trade-journal-canonical-binding.service.ts` sha256 `ed0d2afe…` **전후 동일**, git status 0.
- **등록 커버리지**: 256/298 (미등록 42 = WRITE_RISK 18 / 네트워크 22 / ENV 2) — 이번 라운드는 **분류 위치만 정상화**, 미실행 항목은 그대로 미실행.
- **보호 무결성**: branch/HEAD/manifest 39-40/cron 42-d4fb7615/PM2 26-26/health 200-200/BTC 4022323/queue 82-11-63-8(c1f5efd3a17c) 전부 동일. `run-research-loop.js`·`package.json` 해시 무변경.
- **점수 변동 없음**: P8 / S76 / B46 / N1 = **6.2%** (테스트 인프라 정상화 — 13기능×10기준 신규 통과 항목 없음).
- **다음 1순위**: WRITE_RISK 18건 쓰기 대상 감사 → 안전 증명분만 그룹 편입.

---

## 11. 라운드 73 — WRITE_RISK 18건 읽기 전용 감사

- **18/18 전수 조사 완료** (Round 70 원본 `/tmp/r70-dryrun.out` 기준, 파일 대체·추측 0). **테스트 실행 0 · 파일/DB/큐/네트워크 변경 0.**
- **분류**: `A ISOLATED_TEMP_CONFIRMED` **16** / `A(cleanup 미충족)` **2** / B·C·D·E·F·G **0**. 저장소·운영 경로 쓰기 **0**, DB·큐 쓰기 **0**, 외부 서비스 쓰기 **0**.
- **근거 요약**: 18건 모두 write 상위 경로가 `mkdtemp(tmpdir(), …)`이며 고정 이름(`researchRepoRoot`)은 **입력 전용**. `/opt`·`/srv`·`/var/lib`·`checkouts`는 **거부 기대 케이스**(서비스 가드: `PROTECTED_APPLICATION_STORAGE`, `PROTECTED_PATH_SEGMENTS`, `pathInside`). #1은 loopback self-server만, #2는 `fetchImpl` 주입으로 실 네트워크 0.
- **오탐 규명**: Round 70 정규식이 `rm(`를 쓰기로 간주 → `confirm(`/`form(`/`unlinked-fixture` 오탐. `strategy-promotion.service.test.ts`는 **쓰기 API 0**, `split-audit`은 직접 쓰기 0(간접만).
- **편입 후보 16건**, **제외 2건** = #3 `forward-observer-scanner-quality-consumer`, #6 `telegram-v3-signal-followup` — 둘 다 **cleanup 부재(/tmp 누수)**. 위험도 낮음(위생), 보강은 각 2~4줄.
- **보호 무결성**: branch/HEAD/manifest 39-40/cron 42-d4fb7615/PM2 26-26/health 200-200/BTC 4022323/queue c1f5efd3a17c **전후 동일**. `test.mjs` 무변경(그룹 변경 0).
- **점수 변동 없음**: P8 / S76 / B46 / N1 = **6.2%**.
- **다음 1순위**: A1(cleanup 보강) → A2(16건 `ungroupedSafe` 편입) → A3(남은 미등록 24건 감사).

---

## 12. 라운드 74 — WRITE_RISK cleanup 보강 + 안전 테스트 16건 등록 (A1+A2)

- **A1 cleanup 보강 완료**: #3 `forward-observer-scanner-quality-consumer`(테스트별 `try/finally` → `rm(mkdtemp dir)`) 7/7 PASS, 실행 중 peak 1 → 종료 후 0 (생성→정리 실측). #6 `telegram-v3-signal-followup`(파일 단위 `after()` + 레지스트리, `mkdtemp` 직후 push) 5/5 PASS, **NEW_LEAKS=0**(기존 누수 12건은 미변경). assertion·테스트 의미 변경 **0**.
- **A2 16건 편입 완료**: Round 73 보고서 표 + JSON `eligible=true` **양쪽 대조**로 파일명 확정(추측 0). #13은 보고서 표기 오기(`.service`)를 실제 파일명으로 교정. **#3·#6은 지시대로 미등록**(참조 0회 확인).
- **집계**: `ungroupedSafe` **72 → 88 파일**, **546 → 713 테스트**(+167). 개별 실행 합계 167 과 정확히 일치. 등록 api-server 파일 **256 → 272** / 미등록 **42 → 26**(= ENV 22 + ENVIRONMENT 2 + #3·#6).
- **검증**: `ungroupedSafe` **713/713 PASS RC=0**, 개별 16/16 PASS, phase2 22/22, candlesContract 5/5, api-server·stock-analyzer `tsc` 오류 0, `node --check` RC=0, `git diff --check` RC=0, **중복 등록 0**.
- **개별 실행 중 1건 실패 → 하네스 결함으로 규명(은폐 없음)**: #7 T29 가 `process.cwd()` 기준 `.github/workflows/*.yml` 을 읽는데, 임시 하네스가 `cwd=api-server` 로 실행해 ENOENT. 러너는 `cwd=repositoryRoot` 로 spawn 하므로 제품·테스트 결함이 아니며, cwd 교정 후 30/30 PASS.
- **제품 코드 0줄**: 라운드 시작 스냅샷에서 이미 `M` 이던 제품 파일들은 pre-existing. mtime(이번 라운드 11:29–11:34 vs 제품 파일 10:11 / 12-03)과 변경 파일 집합(3개)으로 증명.
- **보호 무결성**: branch/HEAD/manifest 39-40/cron 42-d4fb7615/PM2 26-26/health 200-200/BTC 4022323/queue c1f5efd3a17c **전후 동일**.
- **점수 변동 없음**: P8 / S76 / B46 / N1 = **6.2%** (테스트 인프라 라운드 — 13기능×10기준 신규 통과 항목 없음).
- **다음 1순위**: #3·#6 등록(별도 승인, +12 테스트) → A3(미등록 26건 중 ENV 22 + ENVIRONMENT 2 읽기 전용 감사).

---

## 13. 라운드 75 — NETWORK / ENVIRONMENT / DB 의존 24건 읽기 전용 감사

- **24/24 전수 조사**(22 NETWORK + 2 ENV/DB). Round 70 원본 dry-run JSON과 Round 74 최신 등록 상태를 대조해 파일명 확정, 24건 전부 미등록(참조 0회) 확인. **테스트 실행 0 · 네트워크 요청 0 · DB 접속 0.**
- **분류 결과: `A ISOLATED_MOCK_CONFIRMED` 24 / B~G 0.** 외부 egress 가능 0, 공유 상태 접근 0, 금융 부작용 가능 0.
- **구조별**: 전역 `fetch` 전면 교체 6(naver·finnhub·yahoo·bitget·kiwoom·run-control) / 경계 주입 5(research-overview·authoritative-latency·journal-history·account-readonly·market-intelligence) / loopback self-server 5 / 네트워크 호출 자체 없음 8.
- **핵심 근거**: finnhub는 키 부재 시 `getFinnhubKey()`(`lib/config.ts:5-8`)가 **fetch 이전 throw**. 거래소 검증 2건은 비-GET/`/ordr` 경로에서 예외를 던지고 `financialMutationRequests=0` 단언. `account-readonly`는 transport 생성자 주입이며 `createTossReadonlyTransport` 사용 **0회**. `research-workspace-authorization-v5`는 Supabase 의존성 가짜 주입, `createClient` **0회** → 정적 db=True 는 **오탐**.
- **구조 예외 1건**: `public-forward-partial-fill-statistical-calibration-admission.service.test.ts` 는 `test()` **0회**, 모듈 로드 top-level assert + 마지막 `console.log('… tests: PASS')`. 위험도 A 이지만 `node --test` subtest **0** → 테스트 수 증가 0, 착시 방지 위해 별도 표기.
- **#3·#6 cleanup 재확인**: `finally rm(root)` L140–141/161–162, `after()` L34–36 + push L40 유지, 해시 `cc8cea2c…`/`bbe727e4…` 로 Round 74 종료와 동일. 재판정 **A**, 편입 후보 포함.
- **편입 후보 26건**(24 + #3 + #6), 제외 0, 추가 조사 0. 다음 라운드 정적 추정 **약 +235 테스트**(실행 전 추정, PASS 아님). 편입 시 미등록 0 달성.
- **보호 무결성**: branch/HEAD/manifest 39-40/cron 42-d4fb7615/PM2 26-26/health 200-200/BTC 4022323/queue c1f5efd3a17c **전후 동일**. `test.mjs`·제품 코드·`.env`·DB 무변경(문서 3종만).
- **점수 변동 없음**: P8 / S76 / B46 / N1 = **6.2%** (감사 라운드 — 실행 검증 0).
- **다음 1순위**: 별도 승인 → 26건 `ungroupedSafe` 등록 → `ungroupedSafe` 전체 실행 + phase2/candlesContract 회귀 + 양쪽 tsc.

---

## 14. 라운드 76 — 최종 26건 등록 + Safe 그룹 전체 실행 (A1+A2)

- **미등록 26 → 0**: Round 75 A판정 24건(NETWORK 22 + ENV/DB 2) + Round 74 cleanup 보강 #3·#6 = 26건을 `ungroupedSafe` 에 **각 1회** 등록. 중복 0 · 누락 0 · 비실존 0. `test.mjs` **+33/−1**(주석 7줄 + 등록 26줄), 실행 명령·옵션·다른 그룹 **무변경**.
- **집계**: `ungroupedSafe` **88 → 114 파일**, **713 → 987 테스트**(+274). 개별 실행 subtest 합계 274 와 **정확히 일치**. 등록 api-server 파일 272 → **298/298**, 미등록 **0**.
- **실행 결과**: 26건 개별 **274/274 PASS**(rc=0), `ungroupedSafe` **987/987 PASS RC=0**(빌드 114/114), phase2 **22/22**, candlesContract **5/5**, FE `test:unit` **458/458 RC=0**, api-server·stock-analyzer `tsc` **오류 0**, `node --check`·`git diff --check` RC=0.
- **구조 예외 처리**: #9 `statistical-calibration-admission` 은 `test()` 0회 파일. 개별 실행에서 `scriptPass=true`(마지막 `console.log('… tests: PASS')` 실제 출력) + rc=0 로 **top-level assertion 실행을 별도 입증**. "파일 1건 등록 = 테스트 1건 증가"로 오인하지 않도록 분리 집계.
- **#10 mock 경계 보존**: `research-workspace-authorization-v5` 는 `createClient` 문자열이 아니라 **주입된 Supabase 가짜 의존성** 기준으로 판정, 테스트 본문 무변경.
- **#3·#6**: Round 74 cleanup (`finally rm` / `after()` 훅) 그대로 유지, 해시 `cc8cea2c…`·`bbe727e4…` 불변, 각 7/7·5/5 PASS. /tmp 누수 신규 0(기존 telegram 12건은 미변경).
- **제품 코드 0줄**: 이번 라운드 수정 파일은 `api-server/test.mjs` 1개뿐(mtime 12:32 vs #3/#6 11:29, crypto.ts 10:11). 패키지·lockfile·`.env`·`package.json` 해시 불변.
- **보호 무결성**: branch/HEAD/manifest 39-40/cron 42-d4fb7615/PM2 26-26/health 200-200/BTC 4022323/queue c1f5efd3a17c **전후 동일**.
- **점수 변동 없음**: P8 / S76 / B46 / N1 = **6.2%** (테스트 인프라 라운드 — 13기능×10기준 신규 통과 항목 없음).
- **의의**: Round 70에서 발견된 **114건 테스트 커버리지 공백이 완전 해소**(미등록 0). 이제 CI `test:unit` 경로에서 298개 api-server 테스트 파일 전체가 실행된다.
- **다음 1순위**: 인증 세션이 필요한 E2E/실측 항목은 여전히 BLOCKED. 다음 비인증 라운드는 #9 구조 정규화 여부 판단 또는 기존 크로스그룹 중복 9건 정리 검토.

---

## 15. 라운드 77 — 실거래 안전 잠금 읽기 전용 감사 (판정: SAFETY_REVIEW_REQUIRED)

- **범위**: 운영 `/opt/stock-app/api-server/.env` 의 `REAL_ORDER_ENABLED=true`·`PRIVATE_TRADING_API_ALLOWED=true` 와 나머지 잠금의 실제 차단 경로 전수 추적. **파일 수정 0 · 테스트 실행 0 · 네트워크 0 · DB 0 · 상태변경 요청 0.**
- **주문 경로 맵**: 정식 제출은 `TradeExecutionService` 4거래소(Upbit `/v1/orders`, Bitget `/api/v2/mix/order/place-order`, Kiwoom, Toss `POST /api/v1/orders`) 단일 계열. 제출 직전 게이트(`trade-execution.service.ts:1140-1158`) + 거래소별 `riskService.evaluate(serverLiveEnabled: liveExecutionEnabled)`(`risk:313 LIVE_EXECUTION_DISABLED`) **3중 차단**.
- **플래그 요구**: spot/futures 결정 함수가 `executionAuthority` + `LIVE_TRADING` + `ORDER_EXECUTION_ENABLED` + `LIVE_TRADING_ACTIVATION_APPROVED` + `*_LIMITED_ACTIVATION_APPROVED` + `REAL_ORDER_ENABLED` + `PRIVATE_TRADING_API_ALLOWED` + provider gate + allowlist 를 **모두 strict `'true'`** 로 요구 → **`REAL_ORDER_ENABLED`·`PRIVATE_TRADING_API_ALLOWED` 단독으로는 주문 불가**.
- **자동매매**: 6플래그 AND + `DEPLOY_SHA` 40hex + arm 파일(owner-only·SHA·시점) + 예산 claim + 포지션 격리까지 필요. 실효 env 에서 `automaticLiveExecutionEnabled=false`, `liveEntryArmPresent=false`.
- **레거시 직접 제출 발견**: `crypto-auto.ts:692` 가 `bitgetPrivate POST place-order` 를 직접 보유. 현재는 `routes/index.ts:154` `privateExchangeDisabled`(403)가 `:195` 마운트보다 **앞서** 등록되어 도달 불가 — 단 **마운트 1겹 의존**.
- **★ 핵심 발견 1 (R1, HIGH)**: `/opt` .env 는 `executionAuthority=SPOT_LIVE_LIMITED` + ORDER_EXECUTION_ENABLED/SPOT_LIVE_LIMITED_ACTIVATION_APPROVED/REAL_ORDER_ENABLED/PRIVATE_TRADING_API_ALLOWED/UPBIT_LIVE_ORDER_ENABLED = **true** + allowlist 에 ORDER_CREATE·CRYPTO_SPOT 포함. 남은 차단은 **`LIVE_TRADING=false` + `LIVE_TRADING_ACTIVATION_APPROVED=false` 2개뿐** → "2플래그 무장 대기".
- **★ 핵심 발견 2 (R2, HIGH)**: `stock-app` 은 `/opt/.../dist/index.mjs` 를 실행하지만 `pm_cwd=/root/seungjae20260713/api-server`. 배포 번들은 `import "dotenv/config"`(cwd 기반) → **실효 .env 는 워크스페이스 파일**(31키, 안전 플래그 0). 즉 현재 안전은 **설계가 아니라 cwd 불일치라는 배포 이상**에 의존한다.
- **기타 리스크**: R3 레거시 제출 코드 존속 / R4 `ecosystem.config.js` 의 `seungjae-staging`(cwd=/opt, env_file=/opt/.env) 미실행 정의 / R5 두 `.env` **0644 world-readable** / R6 `DEPLOY_SHA` 설정됨(자동경로 전제 1개 충족) / R7 실행 번들과 감사 소스 동일성 미증명(dotenv 유무 1 vs 0) / R8 실거래소·실계좌 미검증(금지).
- **개인/공개 API 분리**: 서명 필요 경로(JWT/HMAC/Toss/Kiwoom)와 공개 시세(`public-market-http`, 헤더 Accept·User-Agent만)가 코드·헤더 수준에서 분리, 교차 오염 0.
- **판정**: 현재 구성에서 **실주문은 fail-closed(차단)** 이나, 운영 설정이 2플래그 무장 대기이고 안전 근거가 배포 이상에 의존하므로 **SAFETY_REVIEW_REQUIRED**. 운영자 확인 6건(.env 권위 확정·명시적 무장해제·레거시 블록 제거 검토·ecosystem 정의 정리·권한 0600·번들/소스 SHA 대조).
- **보호 무결성**: branch/HEAD/manifest 39-40/cron 42-d4fb7615/PM2 26-26/health 200-200/BTC 4022323/queue c1f5efd3a17c **전후 동일**.
- **점수 변동 없음**: P8 / S76 / B46 / N1 = **6.2%** (감사 라운드 — 실행 검증 0).

## 16. 라운드 78 — R1~R8 실제 실행 환경 기준 재확인 + 처리 계획 (판정: SAFETY_REVIEW_REQUIRED 유지)

- 성격: 읽기 전용 감사 + 승인 대기 계획. 소스/테스트/설정/.env/PM2/DB/큐 변경 0건, 테스트 실행 0건, 상태변경 요청 0건.
- 보호 상태: Round 77과 완전 동일(branch 1c9124231, manifest 39/40, cron 42/d4fb7615, PM2 26/26, health 200/200, BTC Grid 4022323, queue c1f5efd3).
- 핵심 실측 1 (R2 확정): `stock-app`은 `/opt/.../dist/index.mjs`를 실행하지만 cwd는 워크스페이스이며, `/opt`의 dotenv는 npm 패키지가 아닌 **로컬 shim(16.4.5-local-shim)** 으로 `path.resolve(process.cwd(), '.env')`만 읽고 **기존 env를 절대 덮어쓰지 않음**. 따라서 유효 환경 = PM2 env ∪ 워크스페이스 .env(안전 플래그 0건). `/opt/stock-app/api-server/.env`는 **로드되지 않음**.
- 핵심 실측 2 (R1 재정의): PM2 26개 중 `REAL_ORDER_ENABLED` 보유는 stock-app 1개, `executionAuthority` 보유는 **0개**. 유효 런타임 차단 코드는 spot 7종/futures 6종/자동 2종. `/opt` 무장값이 유효화되더라도 PM2가 `LIVE_TRADING=false`를 주입하므로 남는 blocker는 정확히 2개.
- 핵심 실측 3 (R6): `/opt/stock-app/.deploy/`에 `current-sha`만 존재 → **arm 파일 부재** → `liveEntryArmPresent()` false (자동 실거래 이중 차단).
- 핵심 실측 4 (R3): crypto-auto 9개 라우트 전부 `/crypto/futures/auto/*`, 자체 HMAC `bitgetPrivate()`(:305)로 place-order(:692)/close-positions(:786)/set-leverage 등 직접 호출. capability import 0건 → 라우트 내 이중 가드 없음. 현재는 인증 401 → 미들웨어 403 → tradingEnabled/requireSafety 3중 차단으로 도달 불가.
- 핵심 실측 5 (R7): `/opt` 번들(6ae09f13, 2026-11-30) vs 워크스페이스 dist(d7476a46, 2026-11-20) 상이, 게이트 마커 8종 패리티는 동일. `DEPLOY_SHA`가 **저장소 커밋이 아님**, 번들 이후 변경된 비테스트 소스 **27개**, `latestCandleByTime` 번들 내 0건 → 실행 중 앱에 Round 68 캔들 수정 미반영.
- 처리 계획: 무재시작 R1·R4·R5·R6·R8, 재시작/배포 필요 R2·R3·R7 (모두 승인 대기, 미실행).
- 대시보드 점수: **P8 / S76 / B46 / N1 = 6.2% 변동 없음** (검증된 신규 기능 기준 0건).

## 17. 라운드 79 — 핵심 기능 E2E 검증 (읽기 전용, 판정: 7개 영역 전부 BLOCKED)

- 성격: 읽기 전용 E2E. 상태변경 요청 0건, 신규 데이터 쓰기 0건, 인증 우회 시도 0건, 거래소 개인 API 0건, 시크릿 출력 0건.
- 보호 상태: Round 78과 동일(branch 1c9124231, test.mjs 41502071, package.json 6ab7b4d9, run-research-loop a68fe057, cron 42/d4fb7615, PM2 26/26·restart_time 60 무증가, health 200/200, BTC Grid 4022323, queue c1f5efd3).
- 운영 표면 실측: `:8080` = API(/opt 번들 2026-11-30) + 정적 FE(stock-analyzer/dist/public 2026-12-04 16:11). 데스크톱 13개 + 모바일 4개 라우트 방문 결과 **전부 로그인 게이트 화면**(pageerror 0, console error 0, 인증 전 API 호출 0).
- API 실측: market-overview / KR·US·SPOT·FUTURES candles / futures tickers **전부 401 LOGIN_REQUIRED**. 공개는 /healthz·/api/health 뿐(`routes/index.ts` 의 `requireAuthenticated`가 사실상 전 엔드포인트 적용).
- 판정: PASS 0 / PARTIAL 0 / **BLOCKED 7** / FAIL 0. "공개 화면 E2E"는 제품 설계상(전 API 인증 필수) 구조적으로 불가.
- 저장 데이터 읽기 전용 감사: chart-cache 129건(전부 1D) 최신 2026-12-05 13:03, AAPL 2,514행 시간 오름차순 정상 / candidates.json 13:25 갱신 / latest_scanner_signals.json 100건 **2026-11-20 이후 미갱신(D1)** / JSON 상태파일 144건 파싱 실패 0.
- 신규 결함: D1 스캐너 산출물 15일 미갱신(P2), D2 분봉 캐시 부재(P2), D3 FE빌드>API번들 불일치(P1), D4 비로그인 공개 표면 부재(P2), D5 헤드리스 한글 폰트 부재(검증환경 한계, P3).
- 대시보드: **P8 / S76 / B46 / N1 = 6.2% 유지** (새로 검증된 기능 기준 0건, 게이트 화면/401/아티팩트 존재를 PASS로 승격하지 않음).

## 18. 라운드 80 — D1~D4 읽기 전용 정밀 조사 (조사 전용, 점수 변동 없음)

- 성격: READ-ONLY 조사. 파일·캐시·cron·PM2·번들 변경 0건, 외부 API 0건, 테스트 실행 0건.
- D1 `latest_scanner_signals.json` → **PRODUCER_NOT_REGISTERED (CONFIRMED)**: 저장소·워크스페이스 dist·/opt 번들·FE 번들 118청크·PM2 로그 224개 전수에서 참조 **0건**, `git log -S` 0커밋. mtime 2026-11-20 07:59:47 == 내부 최신 timestamp. 현재 스캐너 UI는 라이브 API(30초 재조회) 사용 → **stale 표시 위험 NOT_REPRODUCED**(orphan 산출물).
- D2 분봉 캐시 부재 → **SOURCE_EXISTS_CACHE_MISSING (CONFIRMED)**: 캐시는 timeframe 키(`ticker-timeframe.json`, 분봉 TTL 2분, 1분봉→3/5/15/30m 파생) 구조이고, BE는 spot `unit` 1~240·futures `granularity` 11종·stocks `tf` 지원. `-1D` 129건만 존재 = 인트라데이 요청 이력 부재의 결과. 기능 장애 아님, 인증 후 실측 필요(BLOCKED_AUTH_REQUIRED).
- D3 FE·API 시차 → **BUNDLE_STALE (CONFIRMED)**: FE 2026-12-04 16:11 vs /opt API 2026-11-30 09:27, 번들 이후 변경 비테스트 소스 27개, 캔들 정렬/null 제거·`latestCandleByTime` 미반영. FE API 경로 26종은 양쪽 번들 모두 존재(404 위험 근거 없음) → 부판정 COMPATIBLE_WITH_WARNINGS.
- D4 원문 복원 성공(round79:96,115 + json) = **"비로그인 공개 데이터 표면 부재"** → CONFIRMED, D1~D3와 중복 아님, 제품 정책 결정 사항.
- 추가 관찰: O1 `stage1_scanner.mjs` 25개 동시 실행(P2), O2 orphan 산출물 잔존(P3), O3 `normalizeTimeframe()` 무검증(P3), O4 FE/API 비대칭 조합(P1).
- 보호 상태: branch/HEAD·3파일 해시·cron 42/d4fb7615·PM2 26/26·health 200/200·BTC Grid 4022323·queue c1f5efd3·실거래 잠금 전부 시작=종료 동일.
- 대시보드: **P8 / S76 / B46 / N1 = 6.2% 유지** (조사 라운드, 신규 기능 기준 0건).

## 19. 라운드 81 — 인증 QA 환경 준비도 + D3 번들 계약 기록 (판정: QA_READINESS_BLOCKED)

- 성격: READ-ONLY 준비도 점검. 계정/세션 생성 0, DB 접속·쓰기 0, 빌드·배포·PM2 조작 0, 외부 API 0.
- QA 준비도 **BLOCKED** 3중 사유: ① `seungjae-staging` PM2 부재(리스닝 포트는 3000·8080 뿐) ② **QA DB 분리 없음** — `SUPABASE_URL`·`SERVICE_ROLE_KEY`가 워크스페이스/.opt/.env.production **3개 모두 동일**(단일 프로젝트 = 운영 공유) ③ **전용 QA 계정 없음** — storageState 파일 부재, QA env 키 0건 → 임의 생성·운영 로그인 금지로 BLOCKED.
- D3 계약 차이 확정: ① futures 캔들 **오름차순 정렬** 소스 반영 / **/opt 번들 미반영**(핸들러 영역에 `.sort(` 없음·`.reverse()` 존재) ② **`time=null` 제거** 소스 반영 / 번들 미반영 → Round 68 수정이 **런타임에 아직 미적용**. ③ spot `tf=1D/1W/1M`·futures granularity allowlist는 양쪽 일치. ④ `latestCandleByTime`(FE 12-05 09:41)은 FE 빌드(12-04 16:11) 이후 변경 → 미반영 후보(PARTIALLY_CONFIRMED).
- **양쪽 모두 stale**: API 번들 11-30(소스 27개 이후 변경), FE 빌드 12-04(**FE 소스 140개 이후 변경**). FE가 API보다 최신이라는 R79 표현은 상대 비교일 뿐.
- 인증 E2E 7단계 계획 수립(실행 0): 쓰기는 QA 전용 DB 확인 전 전면 금지, 기존 저장 데이터는 읽기 전용 재조회만.
- 보호 상태: 전 항목 시작=종료 동일(26/26, restart_time 60, health 200/200, BTC Grid 4022323, queue c1f5efd3, 실거래 잠금 무변동).
- 대시보드: **P8 / S76 / B46 / N1 = 6.2% 유지** (준비도·계약 기록 라운드, 신규 검증 기준 0건).

## 20. 라운드 82 — 격리 QA 환경 구축 계획 (판정: QA_ENVIRONMENT_PLAN_READY_AWAITING_APPROVAL)

- 성격: 계획 수립 + 읽기 전용 사전 점검. 외부 리소스 생성 0, DB 접속·쓰기 0, 빌드·배포 0, PM2 조작 0.
- 사전 점검 실측: 디스크 여유 **19G(74% 사용)**, 메모리 **3G total / ~1G available**, **2 core**, Node v22.23.1, **8082~8090·4180~4185 전부 FREE**. Supabase 마이그레이션 **api-server 58개 / 루트 9개**, RLS 파일 26개, **seed 스크립트 없음**. 인증은 Supabase Auth + `profiles` capability 구조. FE는 `VITE_API_BASE_URL` 오버라이드 지원.
- Staging 설계: **포트 8082**, 엔트리 `api-server/.qa-dist/index.mjs`(신규, 운영 dist·/opt 무접촉), cwd 전용 디렉터리로 운영 .env 로드 원천 차단, **PM2 무접촉 nohup** 기동, 동일 오리진 FE 서빙(CORS 불필요), `--max-old-space-size=512`. QA env는 `REAL_ORDER_ENABLED=false`·`PRIVATE_TRADING_API_ALLOWED=false`로 **운영보다 엄격**.
- QA DB: 별도 Supabase 프로젝트 + 마이그레이션 58개 재생 + 최소 시드. 혼용 차단 4원칙(전용 cwd/.env, QA_ 접두·0600, URL 동일 시 기동 중단, QA 데이터는 QA에만).
- QA 계정: `canPlaceOrders=false`(→ `POST /api/trade-automation/plans`가 **403 CAPABILITY_REQUIRED**로 차단되는 것을 검증 대상으로 활용), `canManageMembers=false`, `canAccessAutoTrading=false`; 조회용 7개 capability만 true.
- 세션: `/root/qa-staging/session/state.json` **0600**, 커밋·로그 출력 금지, 만료 3단 검증(200→401→재로그인 200), 종료 후 파일 삭제·비밀번호 회전.
- 승인 대기 10항목(E1 QA 프로젝트 생성 … E10 쓰기 검증) — 모두 `approved:false`.
- 대시보드: **P8 / S76 / B46 / N1 = 6.2% 유지** (계획 라운드, 신규 검증 기준 0건).

## 21. 라운드 83A — E1 QA Supabase 프로젝트 생성 시도 (판정: E1_BLOCKED_CREDENTIAL_UNAVAILABLE)

- 성격: E1 단독 실행 시도. E2~E10 전부 미실행. 외부 리소스 생성 **0건**, 과금 **0원**, 시크릿 출력 **0회**.
- 사전 확인: `api.supabase.com` 무인증 접근 → **HTTP 401**(엔드포인트 정상, 인증만 거부). 그러나 **supabase CLI 미설치**, `~/.supabase/access-token` **부재**, 3개 env 파일 + 셸 환경의 관리 토큰 키 **0건**, `config.toml` 없음 → **관리 자격증명 전무**.
- 결과: 쿼터·요금제 조회 불가(인증 필요) + 프로젝트 생성 불가 → **BLOCKED 확정**(추정 진행 없음).
- 분리 검증: QA 프로젝트 부재로 **N/A**. 운영 식별자 지문만 기록 — **project ref sha256/12 = `f83d89f0336d`**(값 비노출). 향후 QA ref 지문이 이와 달라야 통과.
- E2~E10: 전항목 `NOT_STARTED`(리스너 8082/4180 = 0 유지, PM2 26/26 무변경, 계정 0, 시크릿 파일 0).
- 재개 옵션: ①(권장) 전용 조직 Personal Access Token을 `/root/qa-staging/secrets/supabase-pat`(0600, 리포 밖)에 저장 → 에이전트가 org 쿼터 확인 후 `POST /v1/projects`로 비대화식 생성 ②대시보드 수동 생성 후 키를 0600 파일로 전달.
- 보호 상태: 전 항목 시작=종료 동일(HEAD 1c9124231, cron 42/d4fb7615, PM2 26/26·restart 60, health 200/200, BTC Grid 4022323, queue c1f5efd3, /opt 번들 11-30 09:27 무변경).
- 대시보드: **P8 / S76 / B46 / N1 = 6.2% 유지**.

## 22. 라운드 83B — 무료 QA DB 대안 조사(로컬 Supabase vs 격리 PostgreSQL) (판정: LOCAL_QA_DB_FEASIBILITY_ASSESSED)

- 성격: 읽기 전용 조사. 컨테이너 기동 0, 이미지 pull 0, DB 접속 0, 과금 0. E1=BLOCKED_QUOTA_AND_BILLING / E2~E10=NOT_STARTED 유지.
- 도구 실측: **docker(daemon active)·containerd·psql·pg_dump 있음** / **postgres·initdb·pg_ctl 서버 없음**, supabase CLI 없음, compose·config.toml 0건. 기존 이미지 5개(node/alpine/freqtrade/deepseek/mcp), Docker 이미지 2.018GB.
- 리소스: 메모리 **3,905MB total / available 1,761MB**, **2 core**, 디스크 여유 19G. 상위 소비 goose 603MB + node들 + **stage1_scanner 25개**.
- 가용성 판정: ① **로컬 Supabase 전체 스택 = INFEASIBLE**(2~3GB 필요) ② **로컬 최소 4컨테이너(postgres+gotrue+postgrest+kong) = FEASIBLE_WITH_RISK**(400~700MB, compose 신규 작성 필요) ③ **격리 PostgreSQL 단독 = INSUFFICIENT_FOR_AUTH**(앱 인증이 GoTrue HTTP 의존, mock은 불인정) ④ **무료 슬롯 확보 = RECOMMENDED**(과금 0, 실제 Auth 그대로).
- 스키마: 마이그레이션 총 **67**(api 58+루트 9). `auth.uid()` **29파일**, `auth.users` **16**, RLS 26, 정책 27, `storage.` **9~10**, 확장은 `pgcrypto`·`uuid`만, pg_cron/realtime 의존 0. seed 0건. supabase-js 단일 base URL → **게이트웨이(Kong) 또는 프록시 필수**.
- fail-closed 3중 설계: L1 URL ref 지문(`f83d89f0336d`) 일치 시 종료 / L2 서비스키 해시 대조 후 종료 / L3 `*.supabase.co` egress 차단(승인 항목). QA env는 `/root/qa-staging`(0600)만, 실거래 플래그 false 고정.
- 승인 대기: L1~L8(로컬 최소 스택 구축) + F1/F2(무료 슬롯 확보) — 전부 `approved:false`. **유료 전환(E1)은 비권고**.
- 보호 상태: 전 항목 시작=종료 동일(HEAD 1c9124231, cron 42/d4fb7615, PM2 26/26·restart 60, health 200/200, BTC Grid 4022323, queue c1f5efd3, /opt 번들 11-30 무변경, 8082/4180 리스너 0).
- 대시보드: **P8 / S76 / B46 / N1 = 6.2% 유지**.

## 23. E1 후속 — QA Supabase 환경 구성 및 격리 검증 (판정: E1_FOLLOWUP_BLOCKED_AWAITING_QA_KEYS)

- QA 프로젝트: ref `ehbwizzrhrbpmttfxbfg` / 지문 `1121d96f33b6` / ap-southeast-1 / `seungjae-qa-isolated`. 운영 ref `bawcbkoyovbeajkrnduq` / 지문 `f83d89f0336d` — 5개 소스(PM2 env·/proc env·ws .env·opt .env·.env.production) 전부 일치. 일시정지 `petlfbztqguuzkasfpug` 무접촉.
- 설정 로딩 경로 재확인: `pm_exec_path=/opt/stock-app/api-server/dist/index.mjs`, `pm_cwd=/root/seungjae20260713/api-server` → 실제 로드 .env는 워크스페이스(30키), `/opt` .env는 미로드. dotenv shim은 cwd 기반·fill-only.
- QA 비밀 경로: `/root/qa-staging/secrets` 700, `qa-supabase-url` 600 신규. `qa-anon-key`·`qa-service-role-key`는 **사용자 숨김 입력 대기**(`bin/store-qa-secret.sh`, 운영 키와 해시 동일 시 저장 거부).
- 분리 검증: QA ref PASS / 운영 ref PASS / 지문 비교 PASS(QA≠운영≠일시정지) / **서비스 키 SHA-256 비교 UNVERIFIED**(키 미도착) / QA 런타임 설정 내 운영 ref·지문 **0건**, 운영 소스·PM2 dump·ecosystem 내 QA ref **0건** / 설정 경로 분리 PASS.
- 실행 설계: 8082(비어 있음)·127.0.0.1·`setsid nohup`(PM2 무접촉)·`BACKGROUND_WORKERS_ENABLED=false`, `REAL_ORDER_ENABLED=false`·`PRIVATE_TRADING_API_ALLOWED=false`·`LIVE_TRADING=false`·`executionAuthority=NONE`, 거래소 개인키 빈 값+unset, QA 계정 `canPlaceOrders/canAccessAutoTrading/canManageMembers=false`. fail-closed 실증: preflight exit 3, run 스크립트 exit 2.
- 보호 상태: 시작=종료 동일(HEAD 1c9124231, test.mjs 41502071bb5a34d5, cron 42/d4fb7615, PM2 26/26·restart 60, health 200/200, BTC Grid 4022323, queue c1f5efd3, /opt 번들 11-30 무변경).
- 대시보드: **P8 / S76 / B46 / N1 = 6.2% 유지**(기능 검증 신규 0건).

---

## 24. 라운드 84 — 전체 앱 기능 완성도 감사 (판정: `APP_COMPLETENESS_AUDITED_D6_NEXT`)

- 상세: `docs/app-audit-round84-report.md` (184줄) · 기계판독: `tools/app-audit/out/ai-dev-loop-round84.json`
- **가중치 공개(9기준/100)**: 화면 10 · API 15 · DB 15 · **데이터표시 20** · **저장·재조회 15** · 빈/오류 5 · 권한 10 · 모바일 5 · E2E 5. 계수 V=1.0 / S=0.5 / B=0 / N=0.
- **두 개의 수치를 분리 표기**: 공식 검증률 **8/130 = 6.2%**(불변, 이번 라운드 신규 실행검증 0) / 구현 성숙도(가중) **29.4%** / 검증만 집계 **3.1%**(가중 40/1300). "완료"는 6.2%만 인정.
- **13기능 분포**: COMPLETE 0 · PARTIAL 2(AI차트 40.0%, 거래소 계정 연결 40.0%) · UI_ONLY 0 · API_ONLY 0 · MOCK 0 · **BLOCKED 11**(각 27.5%) · MISSING 0.
- 차단 원인 3종: ① 모든 데이터 라우터가 `requireAuthenticated`(:112) 뒤 → 무인증 6종 프로브 전부 401 ② QA DB 스키마 미적용(E2 미승인) ③ QA 스테이징 미기동(E7).
- **P0 11h / P1 31h / P2 14.5h / P3 6h = 약 62.5h**. 선행: E2(P0-1) → E4 → E6/E7 → 인증 E2E. D6(P0-5)는 독립·즉시 착수 가능.
- **신규 결함 D6**: `routes/push.ts` PUT이 `enabled_types`를 `DEFAULT_NOTIFICATION_TYPES`만으로 교체 → 텔레그램 마커·이벤트 키 소실 → 사용자가 끈 알림이 기본값(all-true)으로 부활. 계약 테스트 8/8로 실증(before=false → after=true).
- **다음 구현 1개 = D6** (3h, 2파일, 운영 .env/PM2/DB 무변경, 승인 불필요).
- QA 추적: E1 **COMPLETE**(GET 200) · B1 정적 검토 완료·미적용 · B2 제외 확정 · E2~E10 NOT_STARTED(각 별도 승인). 운영 프로젝트 접근 0회.
- 보호 상태: 시작=종료 동일(HEAD `1c9124231`, test.mjs `41502071bb5a34d5`, cron 42/`d4fb7615`, PM2 26/26·restart 60, health 200/200, BTC Grid 4022323, queue `c1f5efd3`, /opt 번들 `2026-11-30 09:27:22`).
- 대시보드: **P8 / S76 / B46 / N1 = 6.2% 유지**(신규 실행검증 0건).

---

## 25. 라운드 85 — D6 수정·운영 배포·운영 DB 실측 (판정: `D6_FIXED_AND_DEPLOYED`)

- 상세: `docs/app-audit-round85-report.md`
- **코드**: `services/notification-types-merge.ts` 신규(순수 병합), `routes/push.ts` PUT이 기존 행 선조회 후 병합(fail-closed 500). 푸시 타입은 클라이언트 권위 유지, 텔레그램 마커·이벤트 키는 승계.
- **테스트**: 신규 8/8 · `tsc --noEmit` 0 · 텔레그램 그룹 **198/198** · 운영 실데이터(26항목) 병합 후 **설정 객체 완전 동일**.
- **배포**: `/opt` 소스는 워크스페이스와 232파일 상이 → 변경 2파일만 외과 반영 후 `node build.mjs`, `pm2 restart stock-app` 단일 앱. 백업 `dist/index.mjs.bak.round85-20261205-164545`. 헬스 200/200, 무인증 401 유지, 워커 게이트 disabled 유지, BTC Grid 4022323 생존.
- **운영 DB 실측**: 테이블 **43개**(33개 데이터 보유). `notification_preferences` 실제 컬럼 = `member_id,enabled_types,app_enabled,push_enabled,updated_at` → **user_id/payload 없음**, B1 canonical=member_id 확정. 마커 보유 행 1건(26항목)이 D6 실제 피해 대상. **paper_accounts/orders/positions/fills = 0행**(정규화 미러 미사용) → P1-7 신규.
- **정정**: D3 "번들 소스 지연" → `/opt` 소스 중 dist보다 최신 파일 0개(동기 상태). 
- **미해결 차단**: 인증 E2E는 ①QA DB 비밀번호 미보유 ②운영 프로젝트 테스트 계정 생성은 사용자 데이터 영역 → 별도 승인.

### 25-1. 신규 안전 발견 (P0-SAFETY)
- 운영 실행 환경에 `REAL_ORDER_ENABLED=true`, `PRIVATE_TRADING_API_ALLOWED=true` 가 **이전부터** 설정되어 있었다(dump.pm2 12-01 저장본과 실행 환경 일치, `--update-env` 미사용 재시작).
- 임무 요구 상태(false)와 불일치 → 실거래 활성화는 없었으나 **P0-SAFETY로 등록**, 사용자 확인 후 처리.
- 유지 확인: `LIVE_TRADING=false`, `FUTURES_LIVE_EXECUTION_AUTHORITY=NONE`, `executionAuthority` 미설정.
