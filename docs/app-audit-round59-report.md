# 라운드 59 보고 — 읽기 전용 E2E 세션 준비(조사만)

> 2026-12-05 03:33 KST · `agent/research-ui-markets-20261202` / `1c91242316`
> 이번 라운드: **서버 기동 0, storageState 생성 0, E2E 실행 0**

## A. 4173 포트 상태
| 항목 | 결과 |
|---|---|
| 리스닝 | **없음** |
| HTTP 응답 | 000 |
| 점유 PID / vite 프로세스 | 없음 |
| 조치 | 조사만 수행, 기동하지 않음 |

### 기동 명령 조건 (승인 후 사용)
```bash
cd /root/seungjae20260713/stock-analyzer
node ./e2e/support/start-vite-e2e-server.mjs vite.config.ts
```
- cwd 는 반드시 `stock-analyzer` (내부에서 `node_modules/vite/bin/vite.js` 상대 경로 계산)
- config 인자는 allowlist(`vite.config.ts`, `vite.research-workspace.config.ts`)만 허용
- 포트는 `RESEARCH_E2E_PORT`(기본 4173), `--strictPort` → 점유 시 즉시 실패
- **로그**: `stdio: inherit` (파일 로그 없음) → 필요 시 운영자가 리다이렉트 지정
- **종료**: SIGINT/SIGTERM → 자식 vite 프로세스 kill 후 부모 종료

## B. 로그인 스크립트 검토

| 항목 | 결과 |
|---|---|
| `@playwright/test` 에서 chromium | **가능** (존재·launch 함수 확인) |
| 아이디 입력 | ⚠️ `input[type="text"]` **매칭 안 됨** — 실제 입력은 `type` 속성이 없는 `<input>`(속성 선택자는 속성 존재를 요구). `input[autocomplete="username"]` 또는 `form input` 첫 번째 사용 |
| 비밀번호 / 제출 | `input[type="password"]` / `button[type="submit"]` — 일치 |
| 성공 확인 | 계정 화면의 **"로그아웃"** 표시 대기 — 코드상 존재 확인 |
| 자격증명 입력 | `read -r` / `read -r -s` 규칙 유지 |
| 저장 시점 | 성공 확인 후에만 저장(성공 전 저장 금지) |
| 저장 경로·권한 | `/root/.config/qa-readonly-storage-state.json`, `umask 077` + `chmod 600` |
| 검사 | 쿠키/오리진 **개수만** 확인, 값 미출력 |
| refresh 차단 | POST 차단 시 **BLOCKED_SESSION_REFRESH** 로 분류, 우회 금지 |

## C. 결정적 차단 요인 — 4173 은 mock 인증 서버
`start-vite-e2e-server.mjs` 가 다음을 **강제 주입**합니다:
- `VITE_SUPABASE_URL=http://127.0.0.1:4173/__e2e-supabase`
- `VITE_SUPABASE_ANON_KEY=e2e-public-anon-key`

그런데 `vite.config.ts` 에 그 경로를 처리하는 핸들러가 없습니다. 즉 **4173 에서는 실제 계정 로그인이 성립하지 않습니다.**
→ 4173 기반 storageState 생성은 **불가**(설령 파일이 생겨도 mock/무효 세션). API 프록시(`/api → 127.0.0.1:8080`)만 실제 서버입니다.

## D. 선택지 (모두 승인 필요, 이번 라운드 미실행)
| 안 | 내용 | 위험/조건 |
|---|---|---|
| A1 | 운영/스테이징 URL 로 읽기 전용 로그인 (`PRODUCTION_BASE_URL`, `PRODUCTION_READONLY_E2E=true`, QA 계정) | 외부 실서비스 **조회 전용** 접속, 네트워크·자격증명 필요 |
| A2 | 로컬 Vite 를 **실 Supabase env** 로 기동(래퍼 미사용) 후 로그인 | 실 프로젝트 인증 엔드포인트 사용, env 노출 범위 승인 필요 |
| B | mock 세션 기반 **UI 계약** E2E 유지 | 실데이터 아님 → `UI_CONTRACT_PASS` 로만 표기(데이터 PASS 불가) |

## E. 보호·큐 (변경 0)
HEAD/브랜치, 크론 42줄 `d4fb7615…`, 타이머 9종, PM2 26/26, 헬스 200/200, BTC Grid 4022323, 검색기 `e2194b3f…b873`, 보호 스냅샷 40/40, run-research-loop.js 선행 미커밋 유지, 안전 플래그 전부 비활성. 큐 `82/11/63/8` sha `c1f5efd3a17c…` 미변경, 승인 대기 11·BLOCKED 8·401·orphan 141 미변경.

## F. 다음 승인 사항
1. 세션 생성 경로 선택(A1 / A2 / B)
2. A1·A2 선택 시: 접속 URL 또는 로컬 기동 env 범위, 계정 제공 방식(셸 입력)
3. 4173 서버 기동 승인(실행 전 보고 후)
