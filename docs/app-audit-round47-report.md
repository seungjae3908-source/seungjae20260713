# 라운드 47 — 인증 세션 기반 실동작 검증(차단 사유 기록) + 라우팅·보안 조사

**한 줄 결론:** 서버 인증은 **Supabase JWT Bearer** 구조이고 **실제 회원 자격증명이 없어** 세션을 확보하지 못했다 → **6개 영역은 BLOCKED**(우회·토큰 위조 시도 없음). `P2-API-UNKNOWN-ROUTE-401` 은 **원인을 특정**했고(경로 없는 `router.use(requireAuthenticated)`), 보안 검토 결과 **404 핸들러를 인증 앞으로 옮기는 것은 권고하지 않는다**(경로 열거 오라클 + `available` 목록 노출 + 마운트 순서 취약성). **코드 변경 0건**, 큐 **74건 그대로**, 신규 등록 0건.

## 1. 보호 무결성 (수정 0건)
`agent/research-ui-markets-20261202`/`1c9124231` · crontab 42줄 `d4fb7615…f18` · 타이머 9종 무접촉 · PM2 26 online(재시작 0) · healthz 200 · BTC Grid 4022323 · 검색기 `e2194b3f…6b873` · 보호 스냅샷 42/42 · executionAuthority=NONE / liveTrading=false / paidFallback=false · **api-server 소스 변경 0건**(`git status` 무변경 확인).

## 2. 인증 세션 확보 시도 → BLOCKED
- 구조: `authorization: Bearer <supabase-jwt>` → `supabase.auth.getUser(token)` + `profiles` 행으로 권한 재산출(`middleware/auth.ts:185-230`).
- 설정: `SUPABASE_URL`/`ANON_KEY`/`SERVICE_ROLE_KEY` 존재(값 미출력).
- 실측:
  | 요청 | 응답 |
  |---|---|
  | 무토큰 `GET /api/market/summary` | `401 {"error":"LOGIN_REQUIRED"}` |
  | **위조 토큰** 동일 경로 | `401 {"error":"INVALID_SESSION"}` → Supabase 검증까지 도달 |
  | 무토큰 `GET /api/health` | **200** (공개 헬스: 배포 SHA, 워커 상태, `handoffStatus:"MISSING"`, `newEntriesFailClosed:true`) |
- 차단 사유: 로그인용 **실제 회원 자격증명 없음**(테스트/E2E 계정 변수 0건). 서비스롤로 세션 발급·위조는 **금지 우회**라 미시도.
- 따라서 다음은 **BLOCKED(미확인)**: 국내/해외 주식·현물·선물 조회, AI 연구센터 화면·API, 백테스트 실행·결과, 모의매매 주문·체결·잔고, 매매일지 저장·수정·조회, 오류/결측 UI 표시, 권한별(capability) 접근, 세션 만료.

## 3. P2-API-UNKNOWN-ROUTE-401 조사 (수정 0건)
- **원인**: `api-server/src/routes/index.ts:112` 의 `router.use(requireAuthenticated)` 가 **경로 없는 마운트** → 라우팅 매칭 이전에 모든 `/api` 요청에 적용. 404 핸들러(`index.ts:263`)는 그 뒤라 도달 불가.
- **응답 매트릭스(실측/코드추론)**
  | 인증 | 경로 | 응답 |
  |---|---|---|
  | 없음 | 존재(보호) | 401 `LOGIN_REQUIRED` ✅실측 |
  | 없음 | **미존재** | 401 `LOGIN_REQUIRED` ✅실측(현재 동작) |
  | 무효 토큰 | 존재/미존재 | 401 `INVALID_SESSION` (동일) ✅실측 |
  | 유효 | 존재 | 200 또는 403 `CAPABILITY_REQUIRED` (코드 추론) |
  | 유효 | 미존재 | 404 `API_ROUTE_NOT_FOUND` + `available` 목록 (코드 추론) |
- **404 선배치 시 보안 영향**
  1. 미인증 호출자가 **401/404 차이로 경로 존재 여부를 열거** 가능(경로 오라클)
  2. 404 본문의 `available`(공개 예시 엔드포인트 목록)가 **미인증에도 노출**
  3. 404 핸들러 뒤에 마운트되는 라우터가 **영구히 가려질 순서 취약성**
- **판정**: **현 동작(균일 401)이 보안상 더 방어적** → 404 선배치 **권고하지 않음**. UX 개선이 필요하면 ①클라이언트에서 미지 경로 401을 일반 오류로 표시 ②공개 경로 allowlist 라우터(승인 필요) ③`available` 목록은 인증 후 노출. 모두 **인증·API 계약 변경 = 승인 대상**.

## 4. 신규 비보호 결함 · 잔여 큐
- 이번 라운드 **신규 등록 0건**(비보호 0건 / 라우팅 항목은 "현 동작 타당"으로 결함 아님 판정). 억지 항목 생성 없음.
- 연속 루프: **미실행**(비보호 후보 0건, 직전 실행 `NO_CANDIDATE_TASK` 유지).
- 큐: **74건 = OPEN 10 / DONE 56 / BLOCKED 8**, round 46, sha256 `7d5062656412…`. OPEN 10건 **전부 approvalRequired=true**(기존 9 + `P2-API-UNKNOWN-ROUTE-401`) → **일괄 승인·자동 실행 0건**, BLOCKED 8건 변경 0건.
- 텔레그램 `STAGE_COMPLETE` 없음. **`RESEARCH_OPS_TELEGRAM_*` 401 미해결 유지**(토큰 무변경·값 미출력).

산출물: `tools/app-audit/out/ai-dev-loop-round47.json`, 본 보고서.
