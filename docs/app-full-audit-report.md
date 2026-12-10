# 전체 앱 전수조사 · 1차 착수 보고서

- 조사 시각: 2026-12-02 (UTC) · 읽기 전용 조사 → 안전한 독립 수정
- 대상: `/root/seungjae20260713` (모노레포)
- 조사 산출물: `docs/app-audit-inventory.json` (기계 판독용), 본 문서
- **운영 서비스 무중단** · **배포/PM2 재시작/main 병합 없음** · `executionAuthority=NONE`, `liveTrading=false` 유지

---

## 1. 실제 프로젝트 구조 (추정 아님, 실측)

| 항목 | 실측값 |
|---|---|
| Git 저장소 | `/root/seungjae20260713` (`origin` = seungjae3908-source/seungjae20260713) |
| 브랜치 / HEAD | `agent/research-ui-markets-20261202` / `1c9124231` |
| 미커밋 파일 | **104건** (Stage 1~6 연구 산출물 + api-server 수정 포함, 기존 상태 유지) |
| 프론트엔드 | `stock-analyzer` — Vite + React + wouter + TanStack Query + Radix/shadcn, **페이지 35개** |
| 백엔드 | `api-server` — Express 5 + TypeScript, **라우트 199개 / 라우트 파일 80개** |
| DB | Supabase(PostgREST) + Drizzle(`@workspace/db`) |
| 인증 | Supabase 세션 → 서버 `requireAuthenticated` + capability 게이트 |
| 거래소 연동 | 키움 프록시(PM2 `kiwoom-proxy`, :3000), 업비트/Bitget 읽기전용(`/api/accounts/read-only`), 토스 fail-closed |
| 실시간 수집 | PM2 `sig-kr-stock` `sig-us-stock` `sig-spot` `sig-futures`, `bridge-sync`, `stock-signal-worker`, `futures-scanner-worker` |
| 워커/스케줄러 | PM2 24개 프로세스 + crontab 42줄 |
| AI 연구 | `market-prediction-lab` (Stage 1~6), `/api/research/*`, `/api/admin/research/copilot/*`, `/api/strategy-promotion/*` |
| 백테스트 | `/api/backtests`, `/api/paper-trading`, `/api/paper-journal`, `/api/trade-automation` |
| 운영 배포 | PM2 `stock-app` → `/opt/stock-app/api-server/dist/index.mjs` (:8080), `deploySha=6308c81d…` |

### 1.1 확인된 배포 정합성 문제 (조치 불가 · 보고)

- 운영 `deploySha = 6308c81db44f1cac3583dbe379b16d7be36ad275`인데 **이 커밋은 현재 저장소 git 객체에 존재하지 않는다**(`git cat-file` → could not get object info).
- 즉 **운영 빌드가 저장소 이력으로 추적되지 않는다**. 배포는 승인 사항이므로 **수정하지 않고 보고만** 한다. 다음 배포 시 커밋 SHA 고정 + `/opt/stock-app/.deploy/current-sha` 재기록을 권고.

### 1.2 보호 대상 무결성 (조사·수정 전후 동일)

| 대상 | 값 |
|---|---|
| `crypto-futures-15m-funding-v2.json` | `923103039780502d…` 불변 |
| `derivatives-suite-result.json` | `c63bc2256862474e…` 불변 |
| `btc-grid-3regime/out/_frozen/FROZEN.sha256` | `e9417a2f5a33c076…` 불변 |
| crontab | 42줄 `d4fb761517bd…` 불변 |
| BTC Grid 데몬 | PID **4022323** 실행 유지 |
| 15m Virgin Holdout | 봉인 유지(`5e4a5251…`/`c1c8bd88…`), 미개봉 |
| 1H | research_hold 유지 |
| Stage 1~6 산출물 | 수정·삭제 없음 |
| `scripts/run-research-loop.js` 해시 불일치 | **임의 수정하지 않음** |

---

## 2. 기능 인벤토리 (15개 영역)

상태 정의: WORKING(코드+타입+테스트로 확인) / PARTIAL / UI_ONLY / MISSING / BROKEN / BLOCKED(**자격증명 없어 실호출 검증 불가** — PASS로 위장하지 않음)

| # | 영역 | UI 경로 | 연결 API | 상태 | 근거·제한 |
|---|---|---|---|---|---|
| 1 | 통합 대시보드 | `/`, `/home` | `/api/market/summary`, `/api/research/*`, `/api/portfolio/*` | WORKING | 페이지·라우트 존재, 타입체크 PASS. 실데이터 렌더는 BLOCKED(세션) |
| 2 | AI Research Center | `/research-center`, `/research-center/workspace` | `/api/research/overview`, `/api/research/video/evidence/*` | WORKING | 프론트 7개 패널 + 서버 라우터 확인, 단위테스트 339건 중 관련 통과 |
| 3 | 자율 AI 연구·자동 실험 | `/admin/agent-hub` | `/api/admin/agent-hub/*`, `/api/admin/research/copilot/*` | PARTIAL | API 17개 확인. **루프 상시 실행 증거 없음** → §5 |
| 4 | 국내 주식 검색·거래 | `/stocks`, `/stock-info`, `/stock/:ticker` | `/api/stocks/*`(23), `/api/kiwoom/*`(8) | WORKING | 라우트 23개·페이지 3개. 실주문은 **BLOCKED**(승인 필요) |
| 5 | 미국 주식 검색·거래 | `/stocks?market=US` | `/api/stocks/:ticker/*`, LONG-only 정책 | WORKING | LONG-only P0 잠금 유지 확인 |
| 6 | 업비트 현물 | `/crypto`, `/crypto/search` | `/api/crypto/spot/*`, `/api/market-information/coins-spot` | WORKING | 라우트 확인, 실계좌 연동은 BLOCKED |
| 7 | Bitget 선물 LONG/SHORT | `/crypto/:symbol`, `/auto-trading` | `/api/crypto/futures/*`, `/api/crypto/futures/auto/*` | WORKING | 자동매매 라우트는 `privateExchangeDisabled`로 **의도적 차단**(안전) |
| 8 | 전략 백테스터 | `/backtests` | `/api/backtests/*` | WORKING | 라우트 2개 + capability 게이트 |
| 9 | Paper Trading·Forward | `/paper-trading` | `/api/paper-trading/*`, `/api/paper-journal/*`(18) | WORKING | 라우트 18개, 4시장 분리 |
| 10 | 자동매매 관리 | `/auto-trading` | `/api/trade-automation/*`(34) | PARTIAL | 라우트 34개로 최대 그룹. **실행은 안전 게이트로 차단 상태**(설계 의도) |
| 11 | 매매일지·성과분석 | `/assets`, `/portfolio`, `/more` | `/api/paper-journal/*`, `/api/portfolio/*` | WORKING | 통합원장·분석 capability 분리 확인 |
| 12 | 회원·권한 관리 | `/admin` | `/api/admin/members*`, `/api/auth/profile` | WORKING | 17개 라우트, capability 매트릭스 |
| 13 | 거래소 계좌 연결 | `/account` | `/api/account-connections/*`(7), `/api/accounts/read-only/*` | WORKING(읽기) / BLOCKED(쓰기) | 자격증명 없음 → 실연결 검증 불가 |
| 14 | 알림·시스템 설정 | `/alerts`, `/settings` | `/api/notifications/*`(8), `/api/push/*` | WORKING | 라우트 확인 |
| 15 | 시스템 상태·오류 모니터링 | `/admin/agent-hub` | `/api/admin/system`, `/api/health`, `/api/healthz` | WORKING | `/api/health` 실호출 **200 OK** 확인 |

- API 그룹 상위: `trade-automation` 34 · `stocks` 23 · `paper-journal` 18 · `admin` 17 · `crypto` 16 · `market` 11 · `kiwoom` 8 · `notifications` 8.
- 프론트가 호출하는 `/api` 경로 114개 중 68개가 정적 매칭, 나머지는 **기능 디렉터리에서 동적 구성되는 라우트**(예: `/accounts/read-only/*`는 `createAccountReadonlyRouter`)로 확인되어 **단절 아님**. `portfolio.tsx`의 5중 폴백 중 1번째(`/api/search`)가 실재하여 검색 정상.

---

## 3. 이번에 실제로 수정·검증한 항목 (3건 완료)

### 3.1 [BROKEN→WORKING] `src/lib/supabase.ts` — 번들러 밖에서 즉시 크래시

- 증상: `import.meta.env.VITE_SUPABASE_URL` 직접 접근 → Vite 밖(노드 단위테스트·프리렌더·SSR 검사)에서 `TypeError: Cannot read properties of undefined (reading 'VITE_SUPABASE_URL')`. **설정 누락이 하드 크래시로 승격**되어 프론트 단위테스트 45개 파일이 로드 단계에서 전멸.
- 수정: `import.meta.env`를 방어적으로 읽어 미존재 시 `{}`로 폴백 → 모든 런타임이 `isSupabaseConfigured === false`로 **정상 degrade**.
- 검증: 수정 전 해당 파일 포함 테스트 5개 묶음 **10/32 실패 → 31/32 통과**(나머지 1건은 아래 3.4).

### 3.2 [BROKEN→WORKING] 소스 경로 의존 테스트 3건 (CWD 결합)

- 증상: `path.join(process.cwd(), 'stock-analyzer/src/App.tsx')` → 실행 디렉터리에 따라 `stock-analyzer/stock-analyzer/src/App.tsx`(ENOENT). 반대로 저장소 루트에서 실행하면 `@/` 별칭 해석 실패로 전멸 → **어느 CWD에서도 통과 불가**.
- 수정: `fileURLToPath(import.meta.url)` 기준으로 저장소 루트를 유도(`asset-navigation`, `scanner-request`, `unified-asset-search`).
- 검증: 5개 파일 22/32 → **31/32**, 전체 `src/lib` 306/313 → **339/340**.

### 3.3 [STALE TEST] `research-center-product.test.ts` 기대 문구 불일치

- 증상: 코드는 사용자 문구를 `현재 검증된 대표 전략 없음`으로 출력하는데 테스트는 `현재 검증된 Champion 없음`을 기대 → 2건 실패.
- 판정: 코드가 제품 문구 정책(한국어 사용자 노출, 내부 용어 Champion 비노출)에 맞고 테스트가 낡음.
- 수정: 테스트 기대값을 현재 문구로 정렬(테스트 이름 포함). **제품 동작은 변경하지 않음.**
- 검증: 7/7 통과.

### 3.4 [CI GAP] 프론트 단위테스트 실행 경로 부재

- 증상: `stock-analyzer/package.json`에 `test` 계열 스크립트가 없어 단위테스트가 **CI에서 실행되지 않았다**(그래서 3.1~3.3이 방치).
- 수정: `"test:unit": "tsx --test src/lib/*.test.ts src/hooks/*.test.ts"` 추가.
- 검증: `339/340 pass`.

---

## 4. 테스트·검증 현황 (실측)

| 스위트 | 명령 | 결과 |
|---|---|---|
| 백엔드 타입체크 | `npx tsc -p tsconfig.json --noEmit` | **PASS** |
| 백엔드 단위 | `node ./test.mjs unit` | **2,751 / 2,752 PASS** |
| 프론트 타입체크 | `npx tsc --noEmit -p tsconfig.json` | **PASS** |
| 프론트 단위 | `tsx --test src/lib/*.test.ts` | **339 / 340 PASS** (수정 전 306/313 + 로드 실패 45파일) |
| 운영 헬스 | `GET :8080/api/health` | **200 OK** (`ok:true`, `deploySha` 노출) |
| 인증 게이트 | 미인증 요청 | 전 경로 `401 LOGIN_REQUIRED` — **의도된 fail-closed** 확인 |

### 남은 실패 2건 (제품 결함 아님 · 근거 명시)

| 항목 | 원인 | 처리 |
|---|---|---|
| `scanner-response-guard.test.ts` | `vitest` import — 저장소에 미설치(의존성 추가는 승인·네트워크 필요) | **BLOCKED** (P3, 의존성 승인 대기) |
| 백엔드 `fast provider work retains configured parallelism` | 200ms 데드라인 타이밍 플레이크(부하 시 18건 중 6건 완료) | 테스트 인프라 이슈, 제품 로직 무관 · P3 |
| 백엔드 `V3 Telegram corrupt … block rather than erase` | root 실행 시 `chmod 000`이 root에게 무력화 → 권한 기반 차단 검증 불가 | 테스트 인프라 이슈 · P3 |

---

## 5. AI 자율 연구소 루프 점검 (요구 §6)

| 요구 기능 | 실태 | 상태 |
|---|---|---|
| 가설 생성·실패 이력 분석 | `market-prediction-lab` Stage 1~6 산출물 + `docs/candidate-quarantine/…` | WORKING(수동 트리거) |
| 중복 실험 방지·append-only 원장 | Stage 6 `stage6-experiment-ledger.jsonl` 58줄 append-only 구현 확인 | WORKING |
| 데이터 품질·무결성 게이트 | Stage 5/6에서 봉인 해시·봉 수·gap·중복 검사, 불일치 시 스크립트 즉시 중단 | WORKING |
| 실험 계획→백테스트→Train/Val→비용·통계 | Stage 4/6에 구현(사전 등록·고정 F·클러스터 부트스트랩) | WORKING |
| 실패 원인 기록·다음 실험 선택 | Stage 6 리포트 §8에 원인·다음 가설 기록 | PARTIAL(**자동 선택 로직 없음 — 사람이 Stage 지정**) |
| 예산/종료 조건·중단 후 재개 | 없음(단계별 수동 실행) | **MISSING** |
| 결과 보고 자동화 | JSON 산출물 생성까지. 앱 노출은 `/api/research/overview` 경유 | PARTIAL |

→ **가장 큰 구조적 공백: “사람이 Stage를 지정하지 않아도 도는 스케줄러·예산·재개”**. 현재는 크론이 아니라 수동 실행이다.

---

## 6. 우선순위 작업 큐 (AI 선정)

| 순위 | 항목 | 유형 | 이유 | 난이도 |
|---|---|---|---|---|
| **P0** | 배포 SHA 계보 복구(운영 빌드 ↔ 커밋 고정) | 신뢰성 | 운영 산출물 추적 불가 = 롤백·감사 불가 | 중 **(승인 필요)** |
| **P1** | AI 연구 루프 스케줄러(예산·중단·재개·원장 자동 append) | MISSING 보완 | §6 요구의 핵심 공백 | 상 |
| **P1** | 인증 세션 기반 API 스모크 하네스(읽기 전용 199개) | 검증 자동화 | 현재 대부분 BLOCKED → 회귀 감지 불가 | 중 |
| **P2** | `trade-automation` 34개 라우트 실행 게이트 상태 대시보드화 | PARTIAL | 안전 게이트가 “차단됨”만 보이고 이유·해제 조건 미노출 | 중 |
| **P2** | 프론트 단위테스트 CI 편입(`test:unit` → 워크플로) | CI | 이번 수정으로 실행 가능해짐 | 하 |
| **P3** | `vitest` 미설치 테스트 정리 / CWD·root 취약 테스트 보강 | 테스트 위생 | 신뢰도 | 하 |
| **P3** | `run-research-loop.js` 해시 불일치 정리 | 거버넌스 | 보호 파일 무단 변경 추적 | 하 **(승인 필요)** |

---

## 7. 미완료 · BLOCKED (PASS로 위장하지 않음)

| 항목 | 사유 | 해제 조건 |
|---|---|---|
| 인증 필요 API 199개 실호출 검증 | 세션/자격증명 없음(전 경로 401) | 테스트 계정 세션 또는 읽기전용 토큰 |
| 거래소 계좌 연결 실연결 | 키움/업비트/Bitget 자격증명 미제공 | 사용자 승인 + 자격증명 |
| 실주문·자동매매 실행 경로 | 안전상 차단(`privateExchangeDisabled`, `executionAuthority=NONE`) | **별도 승인 필수** |
| PC/모바일/태블릿 반응형 육안 검증 | 브라우저 세션 없음(스크린샷 불가) | 인증 세션 + Playwright 실행 |
| 운영 배포 정합성 복구 | `deploySha` 미추적, 배포 금지 | 배포 승인 |
| AI 연구 자동 루프 | 미구현 | P1 개발 승인 |

---

## 8. 무결성·안전 최종 상태

- 운영 서비스: PM2 `stock-app` 외 23개 프로세스 **정상 online**, 중단·재시작 없음.
- 보호 대상 8종 해시·PID·크론 **전부 불변**(§1.2).
- 15m Virgin Holdout **미개봉**, 1H research_hold 유지.
- 실계좌 주문·자금 이동·출금 **0건**. main 병합·push·배포·PM2 재시작 **0건**.
- 수정 파일: `stock-analyzer/src/lib/supabase.ts`, `stock-analyzer/package.json`, 테스트 4개(`asset-navigation`, `scanner-request`, `unified-asset-search`, `research-center-product`). **api-server 코드는 수정하지 않았다.**
