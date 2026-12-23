# E2E 검증 게이트 정리 — Playwright·인증 세션·읽기 전용 시나리오

> 작성 2026-12-05 · 브랜치 `agent/research-ui-markets-20261202` · HEAD `1c91242316`
> 관련 산출물: `stock-analyzer/playwright.readonly-gate.config.ts`, `stock-analyzer/e2e/readonly-gate/public-gate.spec.ts`

## 1. 환경 점검 결과 (실측)

| 항목 | 결과 |
|---|---|
| Playwright 패키지 | `@playwright/test` 1.61.1 설치됨 (`stock-analyzer/node_modules`) |
| Playwright 번들 브라우저 | **없음** (`~/.cache/ms-playwright` 부재) → 기본 `npm run test:e2e` 는 브라우저 없이 실행 불가 |
| 시스템 브라우저 | `/usr/bin/chromium-browser`, `/snap/bin/chromium` 존재 — Playwright `executablePath` 로 **정상 구동 확인** (headless, `--no-sandbox`) |
| 기존 E2E 자산 | `e2e/*.spec.ts` 232개, `playwright*.config.ts` 23개(운영/스테이징/전용 진단 포함) |
| 로컬 웹서버 | `e2e/support/start-vite-e2e-server.mjs vite.config.ts` → `127.0.0.1:4173` **기동 확인**(Vite 6.4.3) |
| API | `127.0.0.1:8080` — `/healthz` 200, `/api/health` 200 (`ok:true`) |

### 인증 세션 구조 (확인된 사실)
- 브라우저 세션은 Supabase 토큰을 `localStorage` 의 `sb-<ref>-auth-token` 키에 보관한다.
- `e2e/support/browser-session-api.ts` 가 그 토큰을 읽어 API 요청용 Bearer 로만 사용한다(토큰 값은 출력하지 않음).
- `e2e/support/production-readonly-login.ts` 가 로그인 화면 진단·로그인 흐름을 담당하며, 자격증명은 **환경변수**로만 주입된다.
- 따라서 인증 E2E 는 ①테스트 계정 자격증명(환경변수) ②로그인 후 `storageState` 저장/재사용 두 가지가 준비되어야 실행 가능하다.
- **이번 라운드에는 자격증명이 제공되지 않아 인증 세션을 만들지 않았다**(우회·임의 계정 생성 금지).

## 2. 게이트 규칙 (문서화)

### 2-1. PASS / BLOCKED 판정
1. **PASS** 는 "화면 렌더링 + 데이터 표시" 를 실제 브라우저에서 확인했을 때만 부여한다.
2. **API 200 만 확인된 항목은 PASS 가 아니다** — `API_ONLY` 로 별도 기록한다.
3. 인증 세션이 없거나 만료·무효면 해당 시나리오는 **BLOCKED** 로 남기고 `test.skip(사유)` 로 표시한다. skip 을 PASS 로 집계하지 않는다.
4. 무인증 상태에서 데이터 UI 가 노출되면 그 자체를 **결함 후보**(정보 노출)로 기록한다.
5. 실행 실패·타임아웃은 재시도 1회까지 허용하고, 재실패 시 BLOCKED 가 아니라 **FAIL** 로 기록한다(BLOCKED 는 "검증 불가"에만 사용).

### 2-2. 읽기 전용 원칙
- 허용: 페이지 이동, 조회 API(GET), 화면 텍스트/요소 확인, 스크린샷·트레이스.
- 금지: 주문·취소·정정, 자금 이동·출금, 거래키/자격증명 등록·회전·삭제, 자동매매 시작/중지, 알림 발송, 설정 저장(POST/PUT/PATCH/DELETE 일체).
- 브라우저에서 실행되는 앱이 스스로 보내는 조회 요청은 허용하되, 게이트 코드가 **상태 변경 요청을 생성하지 않는다**.
- 민감정보(비밀번호·토큰·세션 쿠키·헤더)는 로그·리포트·산출물에 남기지 않는다.

## 3. 10대 영역 시나리오 및 실행 상태

| # | 영역 | 경로 | 검증 내용 | 이번 라운드 상태 |
|---|---|---|---|---|
| 0 | 공통(공개) | `GET /healthz`, `/api/health` | 200 + `ok:true` | **실행 PASS** |
| 0 | 공통(공개) | `/` | 무인증 로그인 게이트 렌더, pageerror 0 | **실행 PASS** |
| 0 | 공통(공개) | `/journal` | 무인증 시 매매일지 데이터 UI 미노출 | **실행 PASS** |
| 1 | 로그인 | `/login` | 폼 표시 → 로그인 → 프로필 로드 | BLOCKED(세션 없음) |
| 2 | 대시보드 | `/` | 4시장 요약 카드 렌더 | BLOCKED |
| 3 | 4개 시장 | `/market-overview`, `/crypto` | 국내/해외/현물/선물 표시 | BLOCKED |
| 4 | AI 연구센터 | `/research-center` | 최신 결과·실패·다음 연구 | BLOCKED |
| 5 | AI 신호검색기 | `/scanner` | 결과 목록·빈/오류 구분 | BLOCKED |
| 6 | 백테스터 | `/backtests` | 실행 이력·결과 | BLOCKED |
| 7 | 모의매매 | `/paper-trading` | 잔고·계획 조회 | BLOCKED |
| 8 | 매매일지 | `/journal` | 목록·상세·빈/오류 | BLOCKED(계약 테스트로만 확인됨) |
| 9 | 거래소 연결 | `/account` | 연결 상태 조회(키 등록 금지) | BLOCKED |
| 10 | 회원 기능 | `/account`(계정) | 프로필·권한 표시 | BLOCKED |

실행 결과(실측): **3 passed / 10 skipped(BLOCKED) / 0 failed** — `10 skipped` 는 PASS 로 계산하지 않는다.

### 관찰된 무인증 동작(실측)
- `/`, `/login`, `/journal`, `/research-center` 모두 무인증에서 **계정(로그인) 안내 화면**으로 수렴하며 URL 은 유지된다.
- 2.5초 시점에는 일부 경로가 "화면을 불러오는 중입니다." 스켈레톤이었고, 9초 시점에는 게이트 화면으로 정착했다 → 게이트 대기 상한을 25초로 둔다.
- 무인증 구간에서 `pageerror` 0건, 4xx/5xx 요청 0건(리다이렉트/게이트 렌더 경로 정상).

## 4. 실행 방법

```bash
cd stock-analyzer

# 번들 브라우저가 없으므로 시스템 chromium 경로를 지정한다(기본값도 동일).
PLAYWRIGHT_CHROMIUM_EXECUTABLE=/usr/bin/chromium-browser \
  node_modules/.bin/playwright test -c playwright.readonly-gate.config.ts

# 인증 시나리오까지 실행하려면(자격증명은 환경변수로만, 출력 금지)
#  - 테스트 계정 자격증명 주입 + 로그인 후 storageState 저장
#  - 이후 동일 명령 재실행
```

## 5. 남은 BLOCKED 해제 조건
1. 테스트 계정 자격증명(운영자 제공) — 없으면 로그인/10대 영역 화면 검증 불가.
2. 로그인 후 `storageState` 저장 경로 확정(현재 `production-readonly-login.ts` 재사용 가능).
3. 해제 후에도 읽기 전용 원칙 유지: 조회만, 상태 변경 요청 생성 금지.

## 6. 인증 세션 주입 (라운드 54)

게이트는 **승인된 테스트 계정의 storageState 파일 하나**만 신뢰한다.

| 항목 | 값 |
|---|---|
| 세션 파일 경로 | 환경변수 `READONLY_GATE_STORAGE_STATE` |
| 파일 권한 | **0600 필수** (group/other 권한이 있으면 게이트가 거부) |
| 형식 | Playwright storageState JSON (`cookies` 또는 `origins` 배열 포함) |
| 자격증명 | `PRODUCTION_QA_LOGIN` / `PRODUCTION_QA_PASSWORD` (기존 `production-readonly-smoke.spec.ts` 와 동일 규약) |
| 금지 | 채팅·콘솔·리포트·스크린샷·Git 에 토큰/쿠키/비밀번호 기록 |

준비 절차(운영자):
1. 승인된 테스트 계정으로 로그인하는 일회성 스크립트를 실행해 `storageState` JSON 을 만든다.
2. `chmod 600` 으로 권한을 제한한다.
3. `READONLY_GATE_STORAGE_STATE=/absolute/path/session.json` 로 게이트를 실행한다.
4. 세션이 없으면 인증 spec 은 전부 `skip(BLOCKED)` 으로 남고 PASS 로 집계되지 않는다.

읽기 전용 강제(구현됨): `authenticated-gate.spec.ts` 가 `context.route` 로 **non-GET 요청을 물리적으로 abort** 하고 차단 목록을 주석(annotation)으로 남긴다. 차단된 쓰기 요청 수는 실행 리포트에 집계된다.

## 7. 라운드 54 실행 결과

- 세션 미제공 → 인증 spec 11건(영역 10 + 세션 확인 1) **전부 skip(BLOCKED)**, FAIL 0.
- 공개 게이트 회귀: **3 passed / 0 failed**.
- 차단된 쓰기 요청: 인증 실행이 없어 0건 관측(차단 장치 자체는 배선 완료).
- 민감정보 노출 검사: 신규 파일 4종 스캔 결과 CLEAN, 디스크에 storageState 파일 없음.
