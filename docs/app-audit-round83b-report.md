# ROUND 83B — 무료 QA DB 대안(로컬 Supabase / 격리 PostgreSQL) 조사 및 격리 검증 설계

- 작성: 2026-12-05 14:2x KST
- 성격: **읽기 전용 조사 + 계획**. 컨테이너 기동 0, 이미지 pull 0, DB 접속 0, 파일 생성 0(보고 산출물 제외), 과금 0.
- 상태 유지: **E1 = `BLOCKED_QUOTA_AND_BILLING`**, **E2~E10 = NOT_STARTED**
- 최종 상태: `LOCAL_QA_DB_FEASIBILITY_ASSESSED`

---

## A. 작업 전후 보호 상태 대조

| 항목 | 기준(R83A) | R83B 종료 | 판정 |
|---|---|---|---|
| branch / HEAD | agent/research-ui-markets-20261202 / 1c9124231 | 동일 | OK |
| run-research-loop.js | a68fe0574353ac3d… | 동일(미커밋 diff 보존) | OK |
| api-server/test.mjs | 41502071bb5a34d5… | 동일 | OK |
| stock-analyzer/package.json | 6ab7b4d9d82ab9ee… | 동일 | OK |
| cron | 42줄 / d4fb761517bd | 동일 | OK |
| PM2 | 26/26, restart_time 60 | 26/26, 60 | OK |
| health | 200 / 200 | 200 / 200 | OK |
| BTC Grid | PID 4022323 | 동일 | OK |
| queue | c1f5efd3a17c | 동일 | OK |
| /opt 번들 | 2026-11-30 09:27:22 | 무변경 | OK |
| 8082/4180 리스너 | 0 | 0 | OK |
| 실거래 잠금 | REAL_ORDER_ENABLED=false·PRIVATE_TRADING_API_ALLOWED=false 원칙 | 무변동 | OK |
| 대시보드 | 6.2% | 변동 없음 | OK |

**컨테이너 상태**: 기동·중지·pull **0건**. 기존 이미지 5개(node, alpine, freqtrade, deepseek, mcp)만 존재. `docker system df`: 이미지 2.018GB, 회수 가능 159.5MB.

---

## B. 로컬 런타임/리소스 실측 및 가용성 판정

### B-1. 도구 가용성

| 도구 | 상태 | 의미 |
|---|---|---|
| `docker` | **/usr/bin/docker**, daemon **active**, `/var/run/docker.sock` 존재 | 컨테이너 기반 대안 **기술적 가능** |
| `containerd` | 존재 | — |
| `podman`/`nerdctl` | **없음** | 대체 런타임 불가 |
| `psql` / `pg_dump` | **있음**(클라이언트) | 접속·덤프는 가능 |
| `postgres` / `initdb` / `pg_ctl` | **없음** | **호스트 네이티브 PostgreSQL 서버 불가** |
| `supabase` CLI | **없음**(R83A 확인) | `supabase start` 불가(설치 필요) |
| 로컬 supabase/compose 설정 | **없음** | `config.toml`·`docker-compose*.yml` **0건** |
| 기존 이미지 | postgres/gotrue/postgrest/kong **없음** | pull 필요(네트워크) |

### B-2. 리소스 여유

| 자원 | 실측 | 판정 |
|---|---|---|
| 메모리 | total **3,905MB**, used 1,849MB, **available 1,761MB** | 최소 구성은 가능, **전체 스택은 불가** |
| CPU | **2 core** | 동시 빌드·서비스 기동 주의 |
| 디스크 | 75G 중 **여유 19G** | 이미지(약 400~700MB) 충분 |
| 메모리 상위 소비 | goose 603MB, node 219/134/76/58MB + **stage1_scanner 25개** | 여유 변동 큼 → 오프피크 필수 |

### B-3. 가용성 판정

| 대안 | 판정 | 이유 |
|---|---|---|
| **로컬 Supabase 전체 스택**(`supabase start`: kong+gotrue+postgrest+postgres+storage+realtime+studio+imgproxy 등 8~10 컨테이너) | **INFEASIBLE** | 통상 2~3GB 필요 → 가용 1.7GB(2core)에서 운영 26 프로세스와 **동시 운영 불가** |
| **로컬 최소 호환 스택**(postgres + gotrue + postgrest + kong 4개, compose 직접 작성) | **FEASIBLE_WITH_RISK** | 추정 400~700MB, 디스크 충분. 단 compose·설정 신규 작성 + 이미지 pull + 포트 54321/54322 개방 필요 |
| **격리 PostgreSQL 단독** | **INSUFFICIENT_FOR_AUTH** | 앱 인증이 `getSupabase().auth.getUser(token)` = **GoTrue HTTP**에 의존 → DB 단독으로는 로그인 검증 불가. mock auth는 "실제 인증"이 아니므로 **검증 근거로 불인정** |
| **무료 슬롯 확보(운영자 조치)** | **RECOMMENDED** | 기존 조직에서 미사용 프로젝트 삭제 또는 **새 무료 조직 생성**(조직당 2개 슬롯) → **과금 0**, 실제 Supabase Auth 그대로 사용 |

---

## C. 스키마·인증·시드 적용 가능성 및 한계

### C-1. 마이그레이션 의존성 실측 (총 **67 SQL** = api-server 58 + 루트 9)

| 의존 요소 | 파일 수 | 로컬/격리 환경 영향 |
|---|---|---|
| `auth.uid()` | **29 / 67** | `auth` 스키마 + JWT claims 기반 함수 필요 → **GoTrue/PostgREST 조합 사실상 필수** |
| `auth.users` | **16 / 67** | Auth 사용자 테이블 필요(GoTrue가 생성) |
| RLS `ENABLE` | **26 / 67** | PostgREST의 `role` claim·GUC 설정 필요 |
| `CREATE POLICY` | **27 / 67** | 위와 동일 |
| `storage.` 참조 | **9~10 / 67** | Storage 서비스 없으면 **해당 구문 실패** → 조건부 제외 또는 stub 스키마 필요 |
| 확장 | **`pgcrypto`, `uuid`만** | 표준 postgres 이미지에 포함 → 문제 없음 |
| `pg_cron` / `realtime` / `supabase_functions` | **0** | 의존 없음(양호) |

### C-2. 앱 인증 경로 확인
- `api-server/src/lib/supabase.ts`: `serverKey()` = `SUPABASE_SECRET_KEY ?? SUPABASE_SERVICE_ROLE_KEY`, 클라이언트는 **단일 `SUPABASE_URL`** 기반.
- `createClient(url, key)`는 `${url}/auth/v1/*`(GoTrue)와 `${url}/rest/v1/*`(PostgREST)를 **같은 base URL**로 호출 → **게이트웨이(Kong) 또는 소형 리버스 프록시 필요**.
- 결론: **인증된 E2E를 "실제 인증"으로 인정하려면 GoTrue가 반드시 필요**하다. PostgreSQL 단독 대안은 인증 검증에 사용할 수 없다.

### C-3. 시드
- 기존 **seed 스크립트 0건**. QA 최소 시드는 신규 작성 필요: ① `auth.users` 1행(GoTrue admin API 경유 권장) ② `profiles` 1행(capability: 조회 7종 true, `canPlaceOrders=false`, `canManageMembers=false`, `canAccessAutoTrading=false`) ③ 페이퍼/저널 최소 행(쓰기 검증용).

### C-4. 한계 요약
1. `storage.` 참조 9~10개 → 스토리지 서비스 없이는 **일부 마이그레이션 실패**, QA에 스토리지 기능이 불필요하면 **선별 적용** 필요(선별 규칙 작성 필요).
2. 58+9 파일 중 루트 9개는 중복/구버전 가능 → **적용 순서 확정 작업 필요**.
3. 로컬 스택은 **TLS·도메인·백업이 기본 제공되지 않음**(운영과 다른 특성).

---

## D. 운영 DB 연결 완전 차단(fail-closed) 설계안

### D-1. 3중 차단

| 계층 | 규칙 | 실패 시 |
|---|---|---|
| **L1 기동 전 프리플라이트** | `SUPABASE_URL` 호스트의 **ref 지문이 `f83d89f0336d`와 같으면 즉시 종료(exit 2)**. 또한 `*.supabase.co` 도메인이면 QA에서는 **무조건 종료**(로컬 전용 모드) | 프로세스 미기동 |
| **L2 키 지문 대조** | `SERVICE_ROLE_KEY`의 **sha256 앞 12자**를 저장된 운영 키 지문과 비교 → 동일하면 종료. QA 키는 `QA_` 접두 파일에서만 로드 | 프로세스 미기동 |
| **L3 네트워크 상한** | QA 프로세스에서 `*.supabase.co` egress 차단(iptables/nftables 또는 컨테이너 network policy) — **호스트 변경이므로 승인 항목** | 요청 실패 → 앱은 5xx로 fail-closed |

### D-2. 환경·경로 격리
- QA env는 `/root/qa-staging/api-server/.env`(0600) **한 곳에만** 존재, cwd를 그 디렉터리로 고정 → 운영 `/root/seungjae20260713/api-server/.env` **로드 경로 차단**.
- `DOTENV_CONFIG_PATH` 미사용(shim은 `options.path`만 인정) → **cwd 기반 강제**.
- 거래소 자격증명 **미주입**(빈 값), `REAL_ORDER_ENABLED=false`, `PRIVATE_TRADING_API_ALLOWED=false` 고정.
- 포트: QA API **8082**, Supabase 최소 스택 **54321(Kong)/54322(Postgres)** — 운영 8080·3000 무접촉.

### D-3. 검증 순서(구축 시)
① 프리플라이트 스크립트로 L1·L2 통과 확인 → ② 로컬 DB `SELECT 1` → ③ QA API `/api/health` 200 → ④ 비인증 데이터 401 → ⑤ 로그인 후 `/api/auth/profile` 200 → ⑥ 그 후에만 쓰기 검증.

---

## E. 대안별 비교 및 승인 요청 항목

### E-1. 비교표

| 기준 | A. 무료 슬롯 확보(권장) | B. 로컬 최소 스택(4 컨테이너) | C. 격리 PostgreSQL 단독 |
|---|---|---|---|
| 과금 | **0원** | 0원(이미지 pull만) | 0원 |
| 실제 Auth 검증 | **가능(정품 GoTrue)** | 가능(GoTrue 컨테이너) | **불가**(mock 불인정) |
| 리소스 | 0(외부) | 400~700MB / 2core 경합 | 150MB |
| 준비 기간 | 즉시(운영자 1회 조작) | compose 작성·pull·디버깅 | 빠름 |
| 마이그레이션 호환 | **그대로**(storage 포함) | storage 9~10개 선별 필요 | auth 29·storage 9 선별 필요 |
| 운영 리스크 | 낮음(별 조직/프로젝트) | 중(호스트 자원·포트) | 중(인증 미검증) |
| 되돌리기 | 프로젝트 삭제 | 컨테이너·이미지 삭제 | 컨테이너 삭제 |
| 판정 | **권장** | 조건부 승인 | 인증 E2E 불가 |

### E-2. 승인 요청 항목 (실행 금지 상태)

| # | 항목 | 대안 | 위험도 |
|---|---|---|---|
| L1 | `docker-compose.qa.yml` + `kong.yml` + `gotrue` 설정 **신규 작성** | B | 낮음 |
| L2 | 이미지 pull(postgres/gotrue/postgrest/kong, 약 400~700MB) | B | 낮음 |
| L3 | 컨테이너 기동 및 **포트 54321/54322** 개방 | B | 중 |
| L4 | QA env 파일 작성(`/root/qa-staging`, 0600) | B | 중 |
| L5 | 마이그레이션 **선별 적용 규칙** 확정(storage 9~10개 제외 여부) | B | 중 |
| L6 | QA 시드 작성(계정 1 + profiles 1 + 최소 paper/journal) | B | 낮음 |
| L7 | QA API 기동(:8082) | B | 중 |
| L8 | (선택) `*.supabase.co` egress 차단 규칙 | B | 중 |
| **F1** | **기존 조직 미사용 프로젝트 삭제로 슬롯 확보** | A | 낮음 |
| **F2** | **새 무료 조직 생성**(조직당 2 프로젝트) | A | 낮음 |

**E1(유료 전환)**: 승인하지 않는 것을 권고 — 무료 대안(A)으로 동일 목적 달성 가능.

---

## F. 대시보드 점수 유지 근거

**P8 / S76 / B46 / N1 = 6.2% — 변동 없음.**
- 조사·계획 라운드로 13개 기능 × 10기준 중 새로 검증된 항목 **0건**.
- E1은 `BLOCKED_QUOTA_AND_BILLING`, E2~E10은 `NOT_STARTED` 유지 — 대안 조사는 **환경 준비**이며 기능 PASS가 아니다.
- 컨테이너 기동·이미지 pull·DB 접속 **전부 0건**이므로 "환경 있음"으로 승격하지 않았다.
