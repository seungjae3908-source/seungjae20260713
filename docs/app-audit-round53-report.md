# 라운드 53 보고 — E2E 게이트 정리 (Playwright·인증 세션·읽기 전용 시나리오)

> 2026-12-05 · 브랜치 `agent/research-ui-markets-20261202` · HEAD `1c91242316`

## 1. 보호 무결성 (전/후 동일)

| 항목 | 전 | 후 |
|---|---|---|
| 브랜치 / HEAD | agent/research-ui-markets-20261202 / 1c91242316 | 동일 |
| 크론 | 42줄 `d4fb7615…d32f18` | 동일 |
| disabled research 타이머 | 9종 | 9종 |
| PM2 | 26/26 online | 26/26(재시작 0) |
| /healthz · /api/health | 200 / 200 | 200 / 200 |
| BTC Grid PID | 4022323 | 4022323 |
| 검색기 sha256 | `e2194b3f…b873` | 동일 |
| 보호 스냅샷 | manifest 40/40(HEAD) | 40/40 |
| run-research-loop.js | 2026-12-01 선행 미커밋 | 그대로 |
| 안전 잠금 | NONE/false/false | 동일 |

신규 파일 3개만 추가했고 **기존 코드 수정 0건**이다.

## 2. E2E 환경·인증 세션 점검 (실측)

| 항목 | 결과 |
|---|---|
| Playwright | 1.61.1 설치, 기존 spec 232개·config 23개 |
| 번들 브라우저 | **없음** → 기본 `npm run test:e2e` 실행 불가 |
| 시스템 chromium | `/usr/bin/chromium-browser` 로 **headless 구동 확인** |
| Vite E2E 서버 | `127.0.0.1:4173` 기동 확인(Vite 6.4.3) |
| API | `127.0.0.1:8080` `/healthz` 200 · `/api/health` 200 |
| 인증 구조 | Supabase 토큰을 `localStorage` `sb-<ref>-auth-token` 에 저장, `browser-session-api.ts` 가 Bearer 로 읽음(값 비노출), 자격증명은 환경변수 |
| 세션 확보 | **불가(자격증명 미제공)** — 우회·임의 계정 생성하지 않음 |

## 3. 게이트 규칙 (문서: `docs/app-audit-e2e-gate.md`)

1. PASS = 브라우저에서 화면 렌더링+데이터 표시까지 확인한 경우만.
2. **API 200 단독은 API_ONLY 이며 PASS 아님.**
3. 인증 세션 없음/만료 → `test.skip(BLOCKED)`, PASS 로 집계하지 않음.
4. 실행 실패·타임아웃은 BLOCKED 가 아니라 **FAIL**.
5. 읽기 전용: 페이지 이동·GET 조회·요소 확인만. 주문/취소/자금이동/출금/키 등록·회전/자동매매 시작·중지/설정 저장 금지. 민감정보 기록 금지.

## 4. 10대 영역 시나리오 실행 결과 (실측)

명령: `PLAYWRIGHT_CHROMIUM_EXECUTABLE=/usr/bin/chromium-browser node_modules/.bin/playwright test -c playwright.readonly-gate.config.ts`
결과: **3 passed / 10 skipped(BLOCKED) / 0 failed / 23.7s**

| 영역 | 상태 |
|---|---|
| 공통 API 헬스(200/200), 루트(/) 로그인 게이트, /journal 무인증 데이터 미노출 | **실행 PASS (3)** |
| 로그인, 대시보드, 4개 시장, AI 연구센터, 신호검색기, 백테스터, 모의매매, 매매일지(화면), 거래소 연결, 회원 기능 | **BLOCKED (10)** — 인증 세션 없음 |

관찰: 무인증에서 `/`, `/login`, `/journal`, `/research-center` 모두 계정(로그인) 안내 화면으로 수렴(URL 유지), pageerror 0, HTTP 오류 0. 2.5초에는 스켈레톤 → 9초에 게이트 정착(대기 상한 25초).

## 5. 비보호 결함·큐 상태

- **코드 결함 0건** → 신규 큐 등록 없음(억지 생성 금지).
- Playwright 번들 브라우저 부재는 **환경 제약**이며 시스템 chromium 경로 지정으로 우회(문서화). 큐 항목 아님.
- 큐: **82 / OPEN 11 / DONE 63 / BLOCKED 8**, sha `c1f5efd3a17c…` — 라운드52와 동일(변경 0)
- 승인 대기 11건·BLOCKED 8건·`RESEARCH_OPS_TELEGRAM_*` 401 미변경, orphan 141개 미변경, `build-next-queue.mjs` 미실행, 실주문/재시작/배포/push 0

## 6. 정직 기록
- 실행된 것은 공개 구간 3건뿐이며, 10대 영역 화면 검증은 BLOCKED 다.
- API 200 확인을 화면 PASS 로 계산하지 않았다.
- 기본 Playwright 명령은 브라우저 부재로 실행되지 않는다(경로 지정 필수).
- 자격증명·토큰은 어떤 형태로도 출력하지 않았다.

## 7. 다음 단계
1. 테스트 계정 자격증명 확보 → `storageState` 저장 후 동일 게이트 재실행(10건 BLOCKED 해제).
2. 해제 후에도 읽기 전용 원칙 유지, 실패 시 FAIL 로 기록.
3. 화면 PASS 확인 후에만 잔여 영역의 "실제 응답 미확인" 표기를 해제.
