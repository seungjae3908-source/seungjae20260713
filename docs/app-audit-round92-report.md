# 앱 감사 라운드 92 — 2026-12-09

## 1. 완료된 작업

### 1-1. P2-API-UNKNOWN-ROUTE-401 (DONE)
- 증상: `GET /api/definitely-not-a-route` → 401 LOGIN_REQUIRED (오타/미구현과 로그인 필요 구분 불가).
- 조치: `api-server/src/routes/api-route-scope.ts` 신설 — 알려진 첫 세그먼트 목록 + `apiRouteScopeV1`.
  라우터의 인증 가드 앞에서 UNKNOWN 이면 `404 {"ok":false,"error":"API_ROUTE_NOT_FOUND"}`.
- 검증: `api-route-scope.test.ts` 4/4 PASS(404·401·정규화·마운트 드리프트), `tsc --noEmit` 0.
- 운영 반영: `/opt/stock-app/api-server` 에 파일 4개 반영 + `node build.mjs` + `pm2 restart stock-app`.
  - `/api/definitely-not-a-route-xyz` → **404 API_ROUTE_NOT_FOUND**
  - `/api/account` → **401 LOGIN_REQUIRED** (유지), `/api/health` → 200.
  - 참고: `/api/grid-auto-trade/*` 는 기존 `req.path.startsWith('/api/grid-auto-trade')` 가 마운트 상대경로(`/grid-auto-trade/...`)와
    맞지 않아 **이전부터 401** 이었다(이번 변경과 무관, 미수정).

### 1-2. P2-RESEARCH-LIVENESS (DONE)
- 원인: `research-production@<profile>` 주기 실행 수단이 없어 `latest/forward.json` 이 2026-11-19 이후 정지 →
  `lastSuccessAt=null` → liveness UNKNOWN.
- 조치 1: `git config --system safe.directory /opt/investment-research/current` (SHA 검증 fail-closed 해소).
- 조치 2: `research-production-forward.timer` 신설(`*-*-* *:05:00`, Persistent) + enable. 1회 실행 `status=complete, failedCount=0`.
- 조치 3: 앱이 읽는 Node 대시보드(`research-dashboard/server.mjs`, 127.0.0.1:18090)에 liveness 판정이 **없었다**.
  Python(`server.py`)과 동일 규칙(`UNKNOWN/INVALID/LIVE/STALE`, stale=2사이클+15분, 시계오차 5분)을 이식.
- 검증: `runtime-liveness.test.mjs` 5/5 PASS, 기존 `dashboard.test.mjs` 17/17 PASS.
  인증 API 실측 `GET /api/research/overview` → `runtimeLiveness.status=LIVE`, cycles `forward:complete/f0`.

### 1-3. P2-AUTO-DEV-LOOP-RESUME (DONE, 자율 루프)
- 승인 + `checkpoint-store.test.mjs` 검증 경로 부여 → DeepSeek 패치 생성 → 테스트 → **Gemini ADOPT / Groq ADOPT(AGREED)** → DONE.

### 1-4. P0-SAFETY 실거래 플래그 (DONE)
- `/opt/stock-app/api-server/.env` 8개 값 `false`/`NONE` 전환(chattr +i 해제→재설정), `pm2 restart --update-env` + `pm2 save`.
- 실측: stock-app·선물워커 env 모두 false/NONE, health 200, 무인증 401, 26/26 online.

## 2. 인증 실측 (테스트 계정)
- 로그인: 아이디 `test` → 내부 이메일 `sha256("seungjae-stock-account:test")[0:40]@accounts.seungjae-stock.com`, 프로덕션 Supabase 로그인 200.
- 인증 GET 결과: `/api/quotes?tickers=005930,NVDA` 200, `/api/search` 200, `/api/config` 200,
  `/api/notifications/preferences` 200, `/api/market/summary` 200, `/api/research/overview` 200(28KB).
- 특이: `/api/watchlist` **410 Gone** — 현 배포 리비전에서 폐기된 경로(프론트 사용 여부 확인 필요).

## 3. QA DB 상태
- QA 프로젝트 REST 접근 가능(`ehbwizzrhrbpmttfxbfg.supabase.co`).
- 그러나 `profiles`·`paper_accounts` 등 **테이블 미적용**(PGRST205) → 스키마 마이그레이션 선행 필요.
- 직접 psql(5432)은 호스트가 IPv6 로만 해석되어 **네트워크 도달 불가**. pooler 리전 불명.
  → Supabase 대시보드의 **pooler connection string**(예: `aws-0-<region>.pooler.supabase.com:6543`) 필요.

## 4. 남은 차단
- QA DB 스키마 미적용(연결 문자열 필요) → P1-QA-DB-ISOLATION, 인증 E2E 실쓰기 검증.
- 배포 리비전 불일치: `/opt` 소스가 워크스페이스와 다름(마운트 목록 상이, `/research/approval` 등 부재). 전체 동기화는 별도 승인/검증 필요.
- `fast-historical`·`long-history` 프로필 미스케줄.
- BTC Grid(pid 4022323) 종료 상태 — 원인 미조사.

## 5. 보호 상태
- health 200 / site 200 / PM2 26-26 online / 실거래 플래그 false·NONE 유지 / 운영 DB 쓰기 0건.
- 백업: `backups/20261209/`, `backups/deploy_20261209_080607/`, `/opt/stock-app/api-server/.env.bak.livesafety.20261209_075150`.
