# 35차 자율 실행 보고 — 인증 없는 검증 · AI 감사 · 재발견 3회 반복

- 브랜치 `agent/research-ui-markets-20261202` / HEAD `1c9124231` (커밋·병합·push 없음)
- 큐 **53 / OPEN 2 / DONE 42 / BLOCKED 8** (OPEN 2건은 모두 운영자 승인 대기)
- 산출물: `wiring-matrix-round35.json`, `ai-usage-audit-round35.json`, `rediscovery-round35.json`, `verification-round35.json`

## A. 기능 연결 감사 (10개 모듈, 정적 + 무세션 실측)

| 모듈 | 페이지 | 백엔드 라우트 | 관련 테스트 파일 |
|---|---|---|---|
| 백테스터 | `pages/backtests.tsx` | `routes/backtests.ts` | 7 |
| 모의매매 | `pages/paper-trading.tsx` | `routes/paper-trading.ts` | 4 |
| 자동매매 | `pages/auto-trading.tsx` | `routes/trade-automation.ts` | 12 |
| 신호 검색기 | `pages/scanner.tsx` | `bounded-market-scan.ts`, `crypto-signal-scan.ts` | 53 |
| AI 연구센터 | `pages/research-center.tsx` | `research-overview.ts`, `research-copilot.ts` | 15 |
| 대시보드 | `pages/home.tsx` | `market.ts`, `news.route.ts` | **0** |
| 4시장 데이터 | `pages/market-overview.tsx` | `market-information.ts`, `futures-market-data.ts`, `crypto.ts` | 29 |
| 매매일지 | `pages/portfolio.tsx` | `paper-journal.ts` (컴포넌트명과 파일명 불일치) | 18 |
| 계정 연결 | `pages/account.tsx` | `account-connections.ts`, `user-broker-telegram.ts` | 3 |
| 공통 API/인증 | `app-runtime.tsx`, `lib/api.ts` | `middleware/auth.ts`, `routes/index.ts` | 4 |

발견: **대시보드(home) 전용 테스트 0건** — 별도 회귀 가드가 없어 홈 화면 데이터 계약 변경을 잡지 못한다(P3, 미등록 결함 아님·개선 항목으로 기록). 매매일지는 서비스명과 라우트 파일명이 달라 오해 소지가 있어 산출물에 매핑 주석을 남겼다. 정적 개수는 실제 호출 성공의 증명이 아니다.

## B. 인증 없는 검증 (신규 테스트 4/4 PASS + 라이브 실측)

라이브(:8080) 무세션 실측 — 보호 경로에 데이터가 새지 않는다.

| 요청 | 결과 |
|---|---|
| `GET /api/healthz`, `GET /api` | 200 (공개 프로브) |
| `GET /api/auth/profile`, `/trade-automation/status`, `/paper-trading/summary`, `/backtest/history` | **401 LOGIN_REQUIRED** |
| `POST /api/backup/latest`, `/paper-trading/orders`, `/trade-automation/arm` | **401** (쓰기 차단) |
| 존재하지 않는 `/api/nowhere-xyz` | 401 — 인증이 라우팅보다 선행(문서화된 불변식) |

신규 `api-server/src/routes/api-auth-boundary.test.ts`:
1. 공개 프로브만 200
2. 보호 읽기 8경로 fail-closed(401 또는 미구성 시 503 `AUTH_NOT_CONFIGURED`) + 인증 오류 코드 확인
3. 인증 없는 쓰기 5경로는 **절대 2xx 아님**
4. `requireAuthenticated` 직접 호출: 무토큰 401 `LOGIN_REQUIRED`, Supabase 미구성 503 `AUTH_NOT_CONFIGURED`, `next()` 미호출

403(권한 부족)은 실제 등급 세션이 필요 → **BLOCKED 유지**. 대체 라우트 미들웨어 검사로 `requireCapability` 마운트(`/trade-automation`, `/paper-trading`, `/backtests`, `/crypto`, `/futures`)를 확인했다.

## C. 무료 AI 협업 자동화 감사 (`ai-usage-audit-v1`)

| 항목 | 실측 |
|---|---|
| 사용 모델(gemini) | registry 검증 **3.5-flash-lite**(200, FREE_CONFIRMED) / 앱 기본값 **3.1-flash-lite** → **불일치** |
| 사용 모델(groq) | `openai/gpt-oss-20b` — 일치 |
| 무료 상태 | 둘 다 `FREE_CONFIRMED`(registry 기준) |
| 남은 한도 | **UNKNOWN** — 공급자가 잔여량을 내려주지 않음(추정 금지) |
| 429 처리 | `rate_limited` 분류 + `Retry-After` 파싱(최대 1시간 상한) 확인 |
| Retry-After 실제 대기 | **없음** — 대기 없이 다음 모델/공급자로 failover |
| 중복/무한 호출 방지 | `AI_LIMITS`(provider 2회·총 4회·코드별 1회) + auto-dev-loop duplicate guard 존재 |
| 체크포인트 재개 | auto-dev-loop 에 checkpoint/resume 구현 없음 |
| DeepSeek | registry·router 에 **없음 → NOT_CONFIGURED** (완료 이벤트 연동은 해당 없음) |
| 호출량/비용 | `null` — 로컬 호출 원장 없음(`NO_USAGE_LEDGER`). 공급자도 클라이언트에 사용량을 주지 않음 |

테스트 `ai-usage-audit.test.js` 6/6 PASS — 남은 한도는 어떤 입력에서도 UNKNOWN, 원장이 없으면 호출/비용은 null, 원장이 있으면 provider별로만 집계(비용은 여전히 null), registry↔앱 기본값 drift 표면화, 가용성 4분류.

## D. 재발견 3회 반복 (안정성)

| 회차 | 결과 해시 |
|---|---|
| 1 | `8477f8dd753840ca` |
| 2 | `8477f8dd753840ca` |
| 3 | `8477f8dd753840ca` |

3회 모두 **바이트 단위 동일**: 미등록 라우트 0, 죽은 내부 링크 0, 원시 에러 렌더 1(개발자 도구 화이트리스트), 실행 가능 OPEN 0(`next-task` exit 2). → 같은 결함을 반복 등록하지 않는다. 새로 등록한 항목은 증거가 있는 3건뿐이다(아래).

## E. 실행·기록

- **P2-AUTH-BOUNDARY-UNAUTHENTICATED-TESTS** — DONE
- **P2-AI-USAGE-QUOTA-AUDIT** — DONE
- **P2-AI-MODEL-DRIFT-GEMINI** — OPEN, `approvalRequired=true` (실사용 모델 교체는 품질·비용 영향 → 임의 변경 금지)
- **P3-AI-RETRY-AFTER-ADHERENCE** — OPEN, 승인 대기(보호 파일 `dual-ai-router.js` 변경 필요)
- **P3-DASHBOARD-HOME-CONTRACT-TESTS** — DONE: 홈 전용 표시 계약 테스트 3/3 신규(가격 미확인/확인 중/확인 필요 구분, provider_error 비정상 단정 금지)

## F. 회귀 · 보호 대상

| 대상 | 결과 |
|---|---|
| api-server unit / tsc | **3010/3010 PASS** / 0 errors |
| market-prediction-lab | **2431/2431 PASS** (파일 303 + 신규 1) |
| 프론트 unit / tsc | **430/430 PASS** (427 + 홈 계약 3) / 0 errors |
| HEAD / branch | `1c9124231` / `agent/research-ui-markets-20261202` |
| crontab / BTC Grid / 스캐너 / Stage2 / healthz | 42줄 `d4fb7615…` / PID 4022323 / `e2194b3f…` / 42-42 OK / 200 |

PM2 재시작·배포·병합·push·실주문·자금이동 없음. executionAuthority=NONE, liveTrading=false, Virgin Holdout·1H research_hold 유지.

## G. 정직 고지

- 남은 무료 한도와 실제 호출량은 **확인 불가 → UNKNOWN/null**. 숫자를 만들어내지 않았다.
- 인증 후 403·권한부족 화면, 로그인 후 10개 모듈 실제 렌더는 **BLOCKED**(세션 필요).
- 정적 매트릭스는 "코드가 연결되어 있다"는 증거이지 "정상 동작한다"는 증거가 아니다.
- 큐 소진은 완료가 아니다: 남은 필수 항목은 인증 세션/운영자 승인 없이는 진행할 수 없다.
