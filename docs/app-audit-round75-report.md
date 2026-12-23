# Round 75 — NETWORK / ENVIRONMENT / DB 의존 테스트 읽기 전용 감사

- 라운드: 75
- 성격: **읽기 전용 감사** (테스트 실행 0 · 네트워크 요청 0 · DB 접속 0 · 소스/설정 변경 0)
- 대상: 미등록 26건 중 NETWORK 의존 22건 + ENVIRONMENT/DB 의존 2건 = **24건** (나머지 2건 #3·#6은 cleanup 재확인 대상)
- 최종 상태: **READ_ONLY_AUDIT_COMPLETE**

---

## 1. 사전 보호 상태 (Round 74 종료 대조)

| 항목 | 기대값 | 실측 | 판정 |
|---|---|---|---|
| Branch | agent/research-ui-markets-20261202 | 동일 | ✅ |
| HEAD | 1c9124231 | 1c9124231 | ✅ |
| Manifest | 39/40 | 39/40, diff=`scripts/run-research-loop.js` | ✅ |
| run-research-loop.js | a68fe0574353ac3d… | a68fe0574353ac3d… (미커밋 diff 보존) | ✅ |
| Cron | 42 / d4fb761517bd | 42 / d4fb761517bd | ✅ |
| PM2 | 26/26 | 26/26 online | ✅ |
| Health | 200/200 | healthz=200, api=200 | ✅ |
| BTC Grid PID | 4022323 | 4022323 | ✅ |
| Queue | 82 / 11 / 63 / 8 · c1f5efd3a17c | 82 / OPEN 11 / DONE 63 / BLOCKED 8 · c1f5efd3a17c | ✅ |
| 대시보드 | P8/S76/B46/N1 | 6.2% | ✅ |

불일치 0건 → 조사 진행. 보호 상태 임의 복원 없음.

## 2. 24건 확정 근거

1. **원본 분류**: `/tmp/r70-dryrun.out` 헤더 `UNREGISTERED 114 SUMMARY {"ENV_DEPENDENT_NETWORK_REVIEW":22,"ENVIRONMENT_DEPENDENT":2,…}` → 22건·2건의 실제 파일명을 JSON 라인에서 그대로 추출(추측 0).
2. **최신 등록 상태 대조**: Round 74 반영 후 `test.mjs` 참조를 재계산 → 미등록 26건 = 22 + 2 + #3 + #6. 24건 전부 **미등록 확인**(참조 0회).
3. ENVIRONMENT_DEPENDENT 2건 = `src/services/research-workspace-authorization-v5.test.ts`(db=True), `src/features/account-readonly/tests/account-readonly.test.ts`(db=True).

## 3. 감사 방법 (정적, 실행 없음)

- 테스트 파일의 import 그래프를 해석해 **하위 제품 모듈**을 실제 경로로 해석한 뒤, 각 모듈의 `fetch(`·`createClient(`·`new Pool(`·`redis`·`globalThis.fetch` 발생 지점을 계수했다.
- 각 테스트가 **외부 경계를 주입(injection)하는지 / 전역 fetch를 교체하는지 / 교체 없이 실제 호출하는지**를 구분했다.
- 전역 교체의 경우 **교체 시점이 첫 호출보다 앞서는지**, **afterEach/finally 복원이 있는지**, **비-GET·비허용 URL을 차단하는지**를 확인했다.
- 안전성 증거로 인정하지 않은 것: 테스트 이름의 mock/offline 문구, 환경변수가 현재 비어 있다는 사실, 과거 실패 이력, 브라우저 측 차단.

---

## 4. 24건 개별 판정표

| # | 테스트 파일 | 의존성 | 직접 호출 | Mock/Stub 범위 | 실호출 가능성 | 공유상태 | 금융 부작용 | 최종 |
|---|---|---|---|---|---|---|---|---|
| 1 | src/providers/naver.test.ts | NETWORK | `globalThis.fetch` 대체(L36/59/83/107), afterEach 복원(L30) | 전역 fetch 완전 대체, 호출 전 설치 | 없음 | 없음 | 없음 | **A** |
| 2 | src/providers/finnhub.test.ts | NETWORK+ENV | `globalThis.fetch` 대체(L40/61/82), afterEach 복원(L29–32), `FINNHUB_API_KEY` 더미 설정/복원 | 전역 fetch 완전 대체 + 키 미설정 시 fetch 이전에 `NOT_CONFIGURED` throw | 없음 | 없음(모듈 캐시만) | 없음 | **A** |
| 3 | src/providers/yahoo.test.ts | NETWORK | `globalThis.fetch` 대체(8곳), afterEach 복원(L54) | 전역 fetch 완전 대체 | 없음 | 없음 | 없음 | **A** |
| 4 | src/routes/strategy-promotion.smoke.test.ts | NETWORK(loopback) | `app.listen(0,'127.0.0.1')` L15, loopback fetch L23/31/38/43/44 | 서비스·라우터 fetch 0, 외부 egress 없음 | 없음(loopback만) | 없음 | 쓰기 라우트 404 검증 | **A** |
| 5 | src/routes/trade-execution-ledger.route.test.ts | NETWORK(loopback) | loopback server L144, fetch L167 | `InMemoryTradingRepository` L7 주입, `setTradeAutomationRepositoryFactoryForTests` L156 정리 | 없음 | 없음(메모리) | 0(조회 전용, 주문/취소 없음) | **A** |
| 6 | src/routes/research-overview.test.ts | NETWORK(차단) | `read` fetch **주입**(L23), 고정 URL 단언 L30 | 핸들러가 주입된 read만 사용, 공격자 쿼리 `https://attacker.invalid` 무시 검증 | 없음 | 없음 | 없음 | **A** |
| 7 | src/routes/market-intelligence-news-disclosure.test.ts | NETWORK(loopback) | `server.listen(0,'127.0.0.1')` L46, loopback fetch L51 | `collect` 콜백 **주입**(L59~), 라우터 자체 fetch 0 | 없음 | 없음 | 없음(읽기 전용) | **A** |
| 8 | src/services/research-center-readonly-contract.service.test.ts | NETWORK | 없음(URL은 L383 리터럴) | 해당 없음(순수 계약 검증) | 없음 | 없음 | 없음 | **A** |
| 9 | src/services/public-forward-partial-fill-statistical-calibration-admission.service.test.ts | NETWORK | 없음(URL 리터럴 L190/197) | 해당 없음(순수 빌더) | 없음 | 없음 | 없음 | **A (구조 예외)** |
| 10 | src/services/research-workspace-authorization-v5.test.ts | ENV/DB | `getSupabase`/`getUserSupabase` **가짜 객체 주입**(L13–37) | Supabase 클라이언트 생성 자체를 하지 않음(`createClient` 0) | 없음 | 없음 | 없음 | **A** |
| 11 | src/services/authoritative-paper-latency-cost-evidence.service.test.ts | NETWORK | fetch **주입**(L275–283 `requestedUrls` 캡처) | 주입 fetch만 사용, URL 단언은 캡처값(L300–305) | 없음 | 없음 | 없음 | **A** |
| 12 | src/services/trade-execution-bitget-verification.test.ts | NETWORK+ENV | `globalThis.fetch` 전면 교체(L34), finally 복원(L93–95) | 비-GET이면 예외(`TEST_FINANCIAL_MUTATION_FORBIDDEN` L44) | **구조적 차단** | 없음 | 0(비-GET throws, 금융 변이 카운터 0 단언) | **A** |
| 13 | src/services/public-forward-partial-fill-calibration-collector.service.test.ts | NETWORK | 없음 — `import type { fetchPublicMarketJson }`(L4, 타입 전용) | 순수 normalize/build 함수만 호출 | 없음 | 없음 | 없음 | **A** |
| 14 | src/services/telegram-signal-message-v2.service.test.ts | NETWORK(메시지 렌더) | 없음(렌더 함수만) | 전송 경계 자체가 없음 | 없음 | 없음 | 0(전송 호출 없음) | **A** |
| 15 | src/services/trade-automation-run-control.service.test.ts | ENV | `globalThis.fetch` 를 **outbound 차단 스텁**으로 교체(L256), finally 복원(L264–266) | 어떤 URL이든 `outbound blocked` throw | **구조적 차단** | 없음 | 0 | **A** |
| 16 | src/services/news-disclosure-market-intelligence.service.test.ts | NETWORK | 없음(라우트/AI 결과 **인자 주입**) | 순수 집계 함수 | 없음 | 없음 | 없음 | **A** |
| 17 | src/services/automatic-paper-journal-mirror.service.test.ts | ENV | loopback server+fetch(L366), 저장소 인자 주입(L345–357) | `repositoryFactory`·`accountHistoryReader` 주입, `DEPLOY_SHA` 삭제 후 복원(L360–378) | 없음(loopback만) | 없음(메모리) | 0(조회) | **A** |
| 18 | src/services/public-forward-partial-fill-business-tolerance-decision-evidence.service.test.ts | NETWORK | 없음(URL 리터럴 L21) | 순수 빌더·다이제스트 | 없음 | 없음 | 없음 | **A** |
| 19 | src/services/trade-execution-kiwoom-verification.test.ts | NETWORK+ENV | `globalThis.fetch` 전면 교체(L33), finally 복원(L90–92) | `/ordr` 경로면 예외(L44), 토큰/계좌는 스텁 응답 | **구조적 차단** | 없음 | 0(주문 경로 throws) | **A** |
| 20 | src/services/scanner-news-disclosure-intelligence.service.test.ts | NETWORK | 없음(결과 객체 주입) | 순수 enrich 함수 | 없음 | 없음 | 없음 | **A** |
| 21 | src/features/account-readonly/account-readonly.journal-history.test.ts | NETWORK | `fetchImpl` **주입**(L31–48, 카운터로 0 단언) | 리더 생성 시 fetch 대체, 미설정 경로에서 호출 0 검증 | 없음 | 없음 | 없음 | **A** |
| 22 | src/features/account-readonly/tests/account-readonly.test.ts | ENV/DB | `ReadonlyTransport` **주입**(L152/163/173/187/195/210–212) | `createTossReadonlyTransport` 사용 0회 — 실 fetch 경로 미사용 | 없음 | 없음(리포지토리 가짜) | 0(읽기 전용 경로만) | **A** |
| 23 | src/features/member-investment/member-investment.route.test.ts | NETWORK(loopback) | loopback server L35, fetch L36/39/54/65 | 서비스 객체 전체 **가짜 주입**(L17–27) | 없음 | 없음 | 0 — 실행 라우트 전부 `423 REAL_ORDER_EXECUTION_DISABLED` 단언 | **A** |
| 24 | src/features/member-investment/member-investment.test.ts | ENV | 없음(전부 InMemory·PreviewOnly) | `InMemoryCredentialVaultRepository`/`InMemoryMemberInvestmentRepository`/`PreviewOnlyExecutionProviderAdapter`, 마스터키 로컬 설정·복원(L71–85) | 없음 | 없음(메모리) | 0(미리보기 전용 어댑터) | **A** |

**A 판정 24건 / B~G 0건.**

---

## 5. 판정 근거 상세 (핵심 6건)

### 5-1. #2 finnhub — 환경변수 의존이 실호출로 이어지지 않는 이유
- `getFinnhubKey()` (`src/lib/config.ts:5–8`)는 키가 없으면 `ProviderError('NOT_CONFIGURED')` 를 **fetch 이전에** 던진다.
- `fetchJson`(`src/lib/http.ts:16`)가 유일한 egress 지점이며 전역 `fetch` 를 쓰는데, 테스트가 `globalThis.fetch` 를 대체(L40/61/82)한 뒤에만 `getQuote` 를 호출한다.
- 키는 테스트가 더미 값으로 설정하고 afterEach 에서 원복(L29–32). **주변 환경값에 의존하지 않는다.**

### 5-2. #12/#19 거래소 검증 테스트 — 금융 부작용 구조적 차단
- 두 테스트 모두 `globalThis.fetch` 를 **전면 교체**하고, `method !== 'GET'`(bitget L44) 또는 `/ordr` 경로(kiwoom L44)면 즉시 예외를 던진 뒤 `financialMutationRequests` 를 증가시켜 **0 임을 단언**한다.
- `TradeExecutionService` 의 egress 는 `fetchExchangeJson`(`trade-execution.service.ts:160–179`) 단일 지점이며 전역 fetch 를 사용하므로 교체가 전체 경로를 덮는다.
- `finally` 에서 원복(L93–95 / L90–92) — 테스트 실패 시에도 전역 오염 없음.

### 5-3. #6 research-overview — 주입된 read 만 사용
- 핸들러는 인자로 받은 `read` 만 호출하고, URL은 `http://127.0.0.1:18090/api/research/overview` **고정**(L30 단언), `init.method==='GET'`, `signal` 존재까지 단언.
- 사용자 입력(`?url=https://attacker.invalid`)이 업스트림 URL에 반영되지 않음을 테스트가 직접 검증 → SSRF 차단 근거.
- 단, 3번째 테스트는 `process.cwd()` 기준으로 `src/routes/index.ts` 를 **읽기**(L48–49). 저장소 파일 읽기이며 cwd 두 경우(api-server/루트)를 모두 처리하므로 실행환경 의존 위험은 낮다(기록).

### 5-4. #10 research-workspace-authorization-v5 — 정적 db=True 는 오탐
- 테스트는 `getSupabase`/`getUserSupabase` 를 **가짜 객체로 주입**하고, `requireAuthenticated` 의 4번째 인자(dependencies)로 전달한다.
- 저장소 전체에서 `createClient(` 호출 0 → **실제 Supabase/PostgreSQL 연결 경로 없음**. 정적 스캐너가 `supabase` 식별자만 보고 db=True 로 분류한 오탐이다.

### 5-5. #22 account-readonly — transport 주입이 전 경로를 덮음
- `TossReadonlyProvider(transport, tokenManager)` 형태로 **transport 를 생성자 주입**하고, `readUpbitSnapshot/readBitgetSnapshot(credentials, transport, …)` 도 transport 인자를 필수로 받는다.
- 테스트에서 `createTossReadonlyTransport`(실 fetch 기본값 보유) 사용 **0회** → 실 네트워크 경로가 실행되지 않는다.
- 계좌 스냅샷 서비스는 `{toss: async () => …}` 형태의 가짜 리더와 `InMemory*` 저장소로 구성.

### 5-6. #9 statistical-calibration-admission — 구조 예외(중요)
- 이 파일은 `test()` 를 **한 번도 호출하지 않는다**(정적 `test(` 0건). 421줄 전체가 **모듈 로드 시점 top-level assert** 이고 마지막 줄이 `console.log('… tests: PASS')` 이다.
- 네트워크·DB·쓰기 0 이므로 위험도는 A 이지만, `node --test` 로 실행하면 **subtest 0건**으로 집계된다(assert 실패 시 파일 로드 실패로 드러남).
- 따라서 편입은 가능하나 **테스트 수 증가 0** 이며, "테스트가 실제로 수행되었다"는 착시를 만들 수 있어 별도 표기한다.

---

## 6. 22건 NETWORK 감사 집계

| 항목 | 건수 | 파일 |
|---|---|---|
| 전역 `fetch` 전면 교체 | 7 | naver, finnhub, yahoo, bitget-verification, run-control, kiwoom-verification (+ 계열 1) |
| fetch/transport **주입** | 5 | research-overview, authoritative-latency-cost, journal-history, account-readonly, market-intelligence-route(collect) |
| loopback self-server 만 사용 | 5 | strategy-promotion.smoke, trade-execution-ledger.route, market-intelligence-news-disclosure, automatic-paper-journal-mirror, member-investment.route |
| 네트워크 호출 자체 없음(순수 함수/리터럴 URL) | 7 | research-center-readonly-contract, statistical-admission, collector, telegram-signal-message-v2, news-disclosure-service, business-tolerance, scanner-news-disclosure |

- **외부 egress 가능 항목: 0건**
- 실패 시 외부 fallback 코드: 해당 없음(모든 fallback 이 스텁 내부 분기)
- 인증정보 없이 남는 실호출 경로: **0건** (finnhub 는 키 부재 시 fetch 이전 throw)

## 7. 2건 ENV/DB 감사 집계

| 파일 | 정적 분류 | 실제 판정 | 근거 |
|---|---|---|---|
| research-workspace-authorization-v5.test.ts | ENVIRONMENT_DEPENDENT(db=True) | **A** | Supabase 의존성 객체 주입, `createClient` 0 |
| account-readonly.test.ts | ENVIRONMENT_DEPENDENT(db=True) | **A** | transport 주입, `createTossReadonlyTransport` 0회, InMemory 저장소 |

- `.env` 접근: 24건 중 0건. `process.env` 접근은 6건(finnhub/bitget/kiwoom/run-control/member-investment.test/mirror)이며 모두 **테스트 내부에서 설정 후 복원**한다.
- 테이블 쓰기·마이그레이션·큐/캐시/원장 공유 상태 접근: **0건**.
- DB 부재 시 동작: DB 연결 코드 자체가 없으므로 해당 없음.

## 8. #3 · #6 cleanup 재확인

| 항목 | #3 forward-observer-scanner-quality-consumer | #6 telegram-v3-signal-followup |
|---|---|---|
| cleanup 코드 유지 | ✅ `finally { await rm(root,{recursive:true,force:true}) }` L140–141, L161–162 | ✅ `after(...)` L34–36 + `temporaryDirectories.push(dir)` L40 |
| 파일 해시 (Round 74 종료와 동일) | cc8cea2ca72dab5a… | bbe727e4b345a8b1… |
| 네트워크/DB/공유상태 | 없음(로컬 파일 root 만) | 없음(로컬 상태 파일만) |
| 금융 부작용 | 없음 | 없음 |
| 재판정 | **A (ISOLATED_TEMP + MOCK_CONFIRMED)** | **A** |
| 다음 라운드 편입 | **후보 포함** | **후보 포함** |

## 9. 편입 후보 (그룹 변경은 하지 않음)

조건 1~7을 모두 만족한 항목만 후보로 제안한다.

| 구분 | 건수 | 파일 |
|---|---|---|
| **후보** | **26** | 24건 전체 + #3 + #6 |
| 구조 예외 후보 | 1 | #9 statistical-calibration-admission (subtest 0, 모듈 로드 assert) |
| 제외 | 0 | — |
| 추가 조사 필요 | 0 | — |

- 다음 라운드 편입 시 **정적 `test()` 기준 약 235건**(24건 223 + #3 7 + #6 5)이 `ungroupedSafe` 에 추가될 것으로 **추정**된다(실행 전 추정치이며 PASS 근거가 아니다). #9 는 이 수치에 기여하지 않는다.
- 남는 미등록: 26 − 26 = **0건** → 전량 해소 예정.

## 10. 금지 사항 준수

| 금지 | 수행 |
|---|---|
| 테스트 실행 / dry-run | 0건 |
| 실제 네트워크 요청 | 0건 |
| DB 접속·쿼리 | 0건 |
| Redis·큐 변경 | 0건 |
| 소스·테스트·설정 파일 생성/수정/삭제 | 0건 (문서 산출물 3종 제외 — 아래) |
| 환경변수 주입 / `.env` 수정 | 0건 |
| 패키지 설치 / lockfile | 0건 |
| 테스트 그룹 변경 | 0건 (`test.mjs` 무변경) |
| QA 로그인 / storageState | 0건 |
| PM2·cron·배포·서버 변경 | 0건 |
| 거래소 개인 API / 실제 주문 | 0건 |
| 보호 파일·기존 미커밋 변경 수정 | 0건 |

문서 산출물: `docs/app-audit-round75-report.md`(본 문서), `tools/app-audit/out/ai-dev-loop-round75.json`, `docs/app-audit-master-dashboard.md` §13. **코드·설정·데이터 변경은 0줄.**

## 11. 완료 판정

| 조건 | 결과 |
|---|---|
| 24건 전체 파일 목록 확정 | ✅ (원본 dry-run + 최신 등록 상태 대조) |
| 24건 각각 정적 호출 경로 추적 | ✅ (표 4 + 상세 5) |
| 위험 분류 및 근거 제시 | ✅ (A 24 / B~G 0) |
| #3·#6 cleanup 재확인 | ✅ (해시·코드 동일) |
| 테스트 실행 0건 | ✅ |
| 네트워크 요청 0건 | ✅ |
| DB 연결·쓰기 0건 | ✅ |
| 파일·큐·운영 변경 0건 | ✅ (문서 3종만) |
| 보호 상태 전후 동일 | ✅ |

**최종 상태: READ_ONLY_AUDIT_COMPLETE**

다음 라운드는 별도 승인 후 `ungroupedSafe` 에 26건(24 + #3 + #6)을 등록하고 실제 실행으로 검증해야 한다. 이번 라운드에서는 어떤 테스트도 실행하지 않았으므로 **어떤 항목도 PASS 로 계산하지 않는다**.
