# E1 후속 보고서 — QA Supabase 환경 구성 및 격리 검증

- 작성 시각: 2026-12-05 15:0x KST
- 범위: A 환경 재조사 / B QA 비밀 파일 준비 / C 분리 검증 / D QA 실행 준비 설계
- 금지 준수: 운영 .env 변경 0, 운영 DB 접속·쓰기 0, 운영 DB 마이그레이션 0, PM2 등록·재시작 0, 배포·push 0, 실거래 잠금 변경 0, 크론·BTC Grid·연구 루프 변경 0, E2~E10 착수 0, QA DB 마이그레이션·데이터 쓰기 0
- 비밀값: 원문·해시 원문 출력 0건 (길이·접두부 클래스·비교 결과만 기록)

---

## A. 기존 환경 재조사 (읽기 전용)

### A-1. 실제 설정 로딩 경로 (재확인, 변경 없음)

| 항목 | 값 |
|---|---|
| 실행 엔트리 | `/opt/stock-app/api-server/dist/index.mjs` |
| PM2 `pm_cwd` | `/root/seungjae20260713/api-server` |
| PID | 3927246 |
| dotenv 해석 | `path.resolve(process.cwd(), '.env')`, **fill-only**(PM2 주입값 미덮어쓰기) |
| 실제 로드되는 .env | `/root/seungjae20260713/api-server/.env` (30키) |
| 로드되지 않는 .env | `/opt/stock-app/api-server/.env` (30키, 644) |
| 바인딩 | `PORT ?? API_PORT ?? 8080`, `resolveApiBindHost()` 기본 `0.0.0.0` |
| 백그라운드 워커 | `BACKGROUND_WORKERS_ENABLED !== 'false'` 이면 ON |

`src/index.ts:47-54`, `src/lib/api-bind-host.ts:28-46` 확인. QA는 `PORT=8082`, `API_BIND_HOST=127.0.0.1`, `BACKGROUND_WORKERS_ENABLED=false`로 고정한다.

### A-2. 운영 Supabase ref 재확인 (4개 소스 전부 일치)

| 소스 | ref | 지문(sha256/12) |
|---|---|---|
| PM2 env (stock-app) | bawcbkoyovbeajkrnduq | f83d89f0336d |
| /proc/3927246/environ | bawcbkoyovbeajkrnduq | f83d89f0336d |
| `/root/seungjae20260713/api-server/.env` | bawcbkoyovbeajkrnduq | f83d89f0336d |
| `/opt/stock-app/api-server/.env` | bawcbkoyovbeajkrnduq | f83d89f0336d |
| `/opt/stock-app/.env.production` | bawcbkoyovbeajkrnduq | f83d89f0336d |
| `/opt/stock-app/.env` | SUPABASE_URL 없음 | — |

- `SUPABASE_URL` 을 노출하는 PM2 프로세스: **stock-app, stock-alert-worker 2개뿐**(둘 다 운영 ref).
- `executionAuthority` 를 가진 PM2 프로세스: **0개**.
- 키 형상(값 미출력): 운영 서비스키 `len=41`, `sb_secret_` 접두, JWT 아님 / 운영 anon(ws·opt) `len=46`, `sb_publishable_` 접두 / `.env.production` anon `len=208`, JWT 형.

### A-3. `/root/qa-staging/secrets` 권한

| 경로 | mode | owner | 내용 |
|---|---|---|---|
| `/root/qa-staging` | 700 | root:root | — |
| `/root/qa-staging/secrets` | 700 | root:root | 파일 1건(비밀 아님: QA URL) |

### A-4. 운영·QA 연결 경로 혼합 여부 정적 조사

- 운영 저장소 소스(`api-server/src`, `stock-analyzer/src`, `market-prediction-lab/src`) 내 QA ref 등장 **0건**.
- PM2 dump(`/root/.pm2/dump.pm2`)·`/opt/stock-app/ecosystem.config.js` 내 `qa-staging`/QA ref 등장 **0건** → QA가 PM2 정의에 침투한 경로 없음.
- QA 런타임 설정 경로(`secrets/`, `api-server/.env.template`) 내 운영 ref/지문 등장 **0건**(최초 1건은 템플릿 주석에 운영 ref를 병기한 것으로 발견 즉시 제거).
- 양측 `cwd`가 서로 다른 디렉터리이므로 cwd 기반 dotenv 해석이 교차할 수 없음: 운영 `/root/seungjae20260713/api-server` vs QA `/root/qa-staging/api-server`.
- QA 프로세스는 PM2에 등록하지 않고 `setsid nohup`으로 기동 → 양방향 env 상속 경로 없음.

---

## B. QA 전용 비밀 파일 준비

### B-1. 생성물 (모두 저장소 밖)

| 파일 | mode | 내용 |
|---|---|---|
| `/root/qa-staging/secrets/qa-supabase-url` | 600 | `https://ehbwizzrhrbpmttfxbfg.supabase.co` (지정 URL, 비밀 아님) |
| `/root/qa-staging/api-server/.env.template` | 600 | 비밀값 없는 QA 런타임 템플릿(플래그 고정) |
| `/root/qa-staging/bin/store-qa-secret.sh` | 700 | 숨김 입력 저장기(운영 키와 동일 해시면 거부) |
| `/root/qa-staging/bin/qa-preflight.sh` | 700 | fail-closed 격리 게이트 |
| `/root/qa-staging/bin/run-qa-staging.sh` | 700 | QA 전용 기동 스크립트(PM2 미사용) |

### B-2. 아직 없는 파일 (사용자 직접 확보 필요)

- `/root/qa-staging/secrets/qa-anon-key` (0600)
- `/root/qa-staging/secrets/qa-service-role-key` (0600)

사용자가 대시보드에서 확보한 값을 **채팅에 붙여넣지 않고** 아래 명령으로 숨김 입력한다:

```
/root/qa-staging/bin/store-qa-secret.sh qa-anon-key
/root/qa-staging/bin/store-qa-secret.sh qa-service-role-key
```

`store-qa-secret.sh`는 입력을 echo하지 않고, `umask 077`로 0600 저장하며, **운영 service_role/anon 키와 SHA-256이 같으면 저장을 거부**한다. 운영 키 복사 경로가 코드 수준에서 차단된다.

---

## C. 프로젝트 분리 검증

| 항목 | 결과 | 근거 |
|---|---|---|
| QA ref == `ehbwizzrhrbpmttfxbfg` | **PASS** | 지정 값 + 20자 소문자 영숫자 형식 검증 + `secrets/qa-supabase-url` 파싱 일치 |
| 운영 ref == `bawcbkoyovbeajkrnduq` | **PASS** | PM2 env / /proc env / 3개 환경파일 전부 일치 |
| QA 지문 != `f83d89f0336d` | **PASS** | QA `1121d96f33b6`, 운영 `f83d89f0336d` (동일 알고리즘 sha256/12) |
| service_role SHA-256 비교 | **UNVERIFIED** | QA 키 파일 미도착 → 비교 불가 |
| QA 설정의 운영 URL/키 참조 | **PASS(0건)** | QA 런타임 설정 경로 grep 0 |

- QA ref 지문 `1121d96f33b6` ≠ 운영 `f83d89f0336d`, ≠ 일시정지 `fe1d340c5c95`.
- 일시정지 프로젝트(`petlfbztqguuzkasfpug`): **resume/삭제/설정변경 0건**, 이번 라운드에서 Supabase Management API 호출 자체를 하지 않음(네트워크 요청 0).
- C-4는 키 파일이 생기는 즉시 `qa-preflight.sh`가 자동 판정한다(원문·해시 미출력, `SAME`이면 종료코드 2).

---

## D. QA 실행 준비 설계 (실행하지 않음)

- **환경 파일**: `/root/qa-staging/api-server/.env.template` → 실사용 시 실행 스크립트가 env로 주입. `SUPABASE_*`는 `secrets/`에서만 주입.
- **별도 프로세스**: PM2 미등록, `setsid nohup node /root/qa-staging/api-server/.qa-dist/index.mjs`, `cwd=/root/qa-staging/api-server`. PM2 26개 프로세스 무접촉.
- **포트**: 현재 리스닝 `22 53 80 443 631 2019 2222 3000 8080 18090 20241 36635`. **8082 비어 있음** → QA 전용 8082, 바인딩 `127.0.0.1`.
- **안전 플래그(운영보다 엄격)**: `REAL_ORDER_ENABLED=false`, `PRIVATE_TRADING_API_ALLOWED=false`, `LIVE_TRADING=false`, `executionAuthority=NONE`, `ORDER_EXECUTION_ENABLED=false`, `AUTO_TRADING=false`, `LIVE_AUTOMATIC_TRADING_ENABLED=false`, `FUTURES_LIVE_EXECUTION_AUTHORITY=NONE`, `*_LIVE_ORDER_ENABLED=false`, `MEMBER_AUTO_TRADING_PAPER_ONLY_ENABLED=true`.
- **실거래소 개인 키**: `BITGET_*`, `UPBIT_*`, `TOSS_*`, `KIWOOM_APP_*`, `TRADING_CREDENTIAL_MASTER_KEY` 전부 빈 값 + 스크립트에서 `unset`.
- **QA 계정 권한 설계**: `canPlaceOrders=false`, `canAccessAutoTrading=false`, `canManageMembers=false` → 주문 경로는 `403 CAPABILITY_REQUIRED`라는 **검증 가능한 음성 경로**가 된다.
- **쓰기 격리**: `KIWOOM_CHART_CACHE_DIR=/root/qa-staging/data/chart-cache`, `DEPLOY_MARKER_PATH=/root/qa-staging/.deploy/current-sha`, `DEPLOY_SHA=`(빈 값 → arm 판정 false).
- **기동 차단 장치**: `.qa-dist` 미존재 시 스크립트가 즉시 종료(E6 미승인 상태에서 실수 기동 불가). 현재 실제로 preflight가 `MISSING qa-anon-key`로 exit 3, run 스크립트가 exit 2로 중단됨을 확인.

---

## 보호 대상 무변경 확인 (시작 = 종료)

| 항목 | 시작 | 종료 |
|---|---|---|
| branch / HEAD | agent/research-ui-markets-20261202 / 1c9124231 | 동일 |
| api-server/test.mjs | 41502071bb5a34d5… | 동일 |
| stock-analyzer/package.json | 6ab7b4d9d82ab9ee… | 동일 |
| run-research-loop.js | a68fe0574353ac3d… (M 유지) | 동일 |
| cron | 42행 / d4fb761517bd | 동일 |
| PM2 | 26/26 online, stock-app restart 60 | 동일 |
| /healthz · /api/health | 200 · 200 | 동일 |
| BTC Grid | PID 4022323 | 동일 |
| queue | c1f5efd3a17c7907 | 동일 |
| /opt 번들 | 2026-11-30 09:27:22 / 4,339,878B | 동일 |
| 대시보드 | P8 / S76 / B46 / N1 = 6.2% | 동일 |
