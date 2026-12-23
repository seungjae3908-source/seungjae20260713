# ROUND 82 — 격리 QA 환경 구축 계획 (승인 경계 및 사전 점검)

- 작성: 2026-12-05 14:0x KST
- 성격: **계획 수립 + 사전 점검(READ-ONLY)**. 외부 유료 리소스 생성 0, 운영 DB 변경 0, PM2 변경 0, 빌드·배포 0, 시크릿 출력 0.
- 최종 상태: `QA_ENVIRONMENT_PLAN_READY_AWAITING_APPROVAL`

---

## A. 작업 전후 보호 상태 대조

| 항목 | 기준(R81) | R82 종료 | 판정 |
|---|---|---|---|
| branch / HEAD | agent/research-ui-markets-20261202 / 1c9124231 | 동일 | OK |
| run-research-loop.js | a68fe0574353ac3d… | 동일(미커밋 diff 보존) | OK |
| api-server/test.mjs | 41502071bb5a34d5… | 동일 | OK |
| stock-analyzer/package.json | 6ab7b4d9d82ab9ee… | 동일 | OK |
| cron | 42줄 / d4fb761517bd | 동일 | OK |
| PM2 | 26/26, stock-app restart_time 60 | 26/26, 60 | OK |
| health | 200 / 200 | 200 / 200 | OK |
| BTC Grid | PID 4022323 | 동일 | OK |
| queue | c1f5efd3a17c | 동일 | OK |
| /opt 번들 | 2026-11-30 09:27 | **무변경** | OK |
| 실거래 잠금 | authority=NONE, LIVE_TRADING=false, AUTO_TRADING=false, arm 부재 | 무변동 | OK |
| dashboard | 6.2% | 변동 없음 | OK |

**사전 점검 실측(이번 라운드 신규 측정)**

| 항목 | 값 | 계획 영향 |
|---|---|---|
| 디스크 | `/dev/vda2` 75G, 사용 53G, **여유 19G (74%)** | staging `.qa-dist` + QA 빌드 산출물 충분 |
| 메모리 | total **3G**, used 1G, **available ~1G** | **동시 빌드+서버 실행 주의**, 오프피크·저메모리 옵션 필요 |
| CPU | **2 core** | staging은 `--max-old-space-size`, 단일 인스턴스 권장 |
| Node | v22.23.1 | 스테이징 동일 런타임 |
| 여유 포트 | **8082~8090, 4180~4185 전부 FREE** | **8082(API+FE 동일 오리진) 권장** |
| Supabase 마이그레이션 | `api-server/supabase/migrations` **58개**, 루트 `supabase/migrations` **9개**, RLS 적용 파일 26개 | QA DB 재현 가능(시드 별도 필요, seed 스크립트 **없음**) |
| 인증 구조 | Supabase Auth `auth.getUser(token)` + `profiles` 테이블 capability | QA 계정은 **QA 프로젝트에서 발급**해야 안전 |
| FE API 베이스 | `VITE_API_BASE_URL` 지원(`api.ts:618`) | 스테이징 FE 재빌드 시 QA API로 분리 가능 |

---

## B. Staging 서버 및 별도 QA Supabase 확보·분리 설계안

### B-1. Staging 서버 구성안 (권장안: **PM2 무접촉 + nohup**)

| 항목 | 값 | 이유 |
|---|---|---|
| 포트 | **8082** | 8081~8090 전부 FREE 확인. 운영 8080과 무충돌 |
| 실행 엔트리 | `/root/seungjae20260713/api-server/.qa-dist/index.mjs` (**신규 빌드 산출물**) | 운영 `/opt` 번들·워크스페이스 `dist` **무접촉** |
| cwd | `/root/qa-staging/api-server` (전용 디렉터리, 안에 QA `.env` 배치) | dotenv shim이 `<cwd>/.env`를 읽으므로 **운영 .env 로드 원천 차단** |
| 프로세스 관리 | `setsid nohup node .qa-dist/index.mjs > /root/qa-staging/logs/app.log 2>&1 &` | **PM2 26개 무접촉**(재시작·설정 변경 0). PM2 등록은 승인 시 대안 |
| 정적 FE | 스테이징 API가 동일 오리진으로 서빙(`app.ts:26` 경로) | FE `BASE='/api'` 상대 호출 → **CORS·프록시 불필요** |
| 메모리 | `NODE_OPTIONS=--max-old-space-size=512` | 가용 1G에서 운영 보호 |
| 동시성 | `--max-old-space-size` + 요청 레이트리밋(기존 `apiRateLimit`) 유지 | 2 core 보호 |

**필수 환경 분리(스테이징 프로세스 env)**
```
NODE_ENV=staging
PORT=8082
# QA Supabase (QA_ 접두 키로만 주입, 운영 키 사용 금지)
SUPABASE_URL=<QA project>
SUPABASE_ANON_KEY=<QA anon>
SUPABASE_SERVICE_ROLE_KEY=<QA service>
# 실거래 안전 잠금: 전부 비활성 (운영과 동일하거나 더 엄격)
executionAuthority=NONE
LIVE_TRADING=false
ORDER_EXECUTION_ENABLED=false
LIVE_TRADING_ACTIVATION_APPROVED=false
SPOT_LIVE_LIMITED_ACTIVATION_APPROVED=false
FUTURES_LIVE_EXECUTION_AUTHORITY=NONE
REAL_ORDER_ENABLED=false
PRIVATE_TRADING_API_ALLOWED=false
AUTO_TRADING=false
LIVE_AUTOMATIC_TRADING_ENABLED=false
MEMBER_AUTO_TRADING_LIVE_BACKGROUND_ENABLED=false
# 거래소 자격증명: 미주입(빈 값)
```
> `REAL_ORDER_ENABLED=false`·`PRIVATE_TRADING_API_ALLOWED=false`로 **운영보다 더 엄격**하게 시작한다(운영은 true이지만 다른 잠금으로 차단 중).

### B-2. 별도 QA Supabase 확보 방안

| 단계 | 내용 | 승인 |
|---|---|---|
| 1 | **신규 Supabase 프로젝트 생성**(전용 org 또는 기존 org 내 별도 프로젝트) — 이름 예: `stock-app-qa` | **필요(외부 유료/쿼터)** |
| 2 | 마이그레이션 재생: `api-server/supabase/migrations/*.sql` **58개**를 생성 순서대로 적용 (루트 `supabase/migrations` 9개는 중복/구버전 여부 확인 후 선택 적용) | 필요 |
| 3 | RLS 확인: `enable row level security` 적용 파일 **26개** 기준으로 정책 존재 검증 | 불필요(읽기) |
| 4 | 시드: **seed 스크립트 없음** → QA용 최소 시드 작성 필요(auth user 1명 + `profiles` 1행 + 필요 시 페이퍼/저널 최소 행) | 필요(파일 신규) |
| 5 | 키 격리: 운영 `SERVICE_ROLE_KEY`와 **절대 혼용 금지**. 스테이징 env에만 QA 키 주입, 코드/문서/커밋에 값 기록 금지 | — |
| 6 | 검증: QA API 기동 후 `GET /api/health` 200 + 인증 전 데이터 401 + 로그인 후 조회 200 | — |

**혼용 차단 원칙**
- (a) 스테이징은 cwd 전용 `.env` + 명시 주입만 사용, 운영 `.env` 파일 **읽기 경로 차단**
- (b) QA service role 키는 파일 권한 **0600**, 이름에 `QA_` 표기, 보고서엔 **키 이름만** 기록
- (c) 스테이징 env에 `SUPABASE_URL`이 운영 host와 같으면 **기동 즉시 중단**(self-check 스크립트로 검증)
- (d) QA에서 생성한 데이터는 QA 프로젝트에만 존재 → 운영 백업·원장에 영향 0

---

## C. 전용 QA 계정 최소 권한 및 세션 관리 절차

### C-1. QA 계정 최소 권한 설계

| capability | QA 값 | 근거 |
|---|---|---|
| `canAccessBasicInfo` | **true** | 대시보드/시장 개요 조회 |
| `canAccessSpot` | **true** | 스팟 차트 |
| `canAccessFutures` | **true** | 선물 차트 |
| `canAccessAiChart` | **true** | AI 차트 공개 읽기 |
| `canAccessBacktests` | **true** | 백테스트 조회 |
| `canAccessPaperTrading` | **true** | 페이퍼 조회 |
| `canAccessJournalSync` | **true** | 저널 조회 |
| `canAccessAutoTrading` | **false** | 자동매매 화면 차단(안전) |
| **`canPlaceOrders`** | **false** | **주문 계열 원천 차단** — `trade-automation.ts:264`의 `requireLiveOrderCapability`가 403 `CAPABILITY_REQUIRED` 반환 → **차단 동작 자체를 검증 대상으로 활용** |
| `canManageMembers` | **false** | 관리자 기능 차단 |

- 계정은 **QA Supabase 프로젝트에서만** 발급. 운영 계정 사용·임의 생성·브루트포스 **전면 금지**.
- 이메일은 QA 전용 표기(`qa+round83@…` 형태), 비밀번호는 운영자 전달(보고서 기록 금지).

### C-2. 세션 발급·보관·만료 검증

| 단계 | 절차 | 금지사항 |
|---|---|---|
| 발급 | QA 프로젝트 로그인 → Supabase access token 확보 | 운영 프로젝트 로그인 금지 |
| 보관 | `/root/qa-staging/session/state.json` **chmod 600**, 디렉터리 700 | **리포지토리 커밋 금지**, 보고서/로그 출력 금지 |
| 사용 | 검증 스크립트에서 `Authorization: Bearer <token>` (셸 히스토리·stdout 노출 금지, 환경변수 파일 600) | 토큰 echo·curl -v 금지 |
| 만료 검증 | `GET /api/auth/profile` 200 → 토큰 만료 후 **401 기대** → 재로그인 후 200 복귀 확인 (3단 검증) | 만료 무시·캐시 재사용 금지 |
| 권한 검증 | `canPlaceOrders=false` 상태에서 `POST /api/trade-automation/plans` → **403 CAPABILITY_REQUIRED 기대** | 실제 주문 시도 금지 |
| 폐기 | 검증 종료 후 세션 파일 삭제 + QA 계정 비밀번호 회전 | 잔여 토큰 방치 금지 |

---

## D. 운영 격리 규칙 및 비용·백업·롤백 계획

### D-1. 격리 경계 (위반 시 즉시 중단)

| 대상 | 규칙 |
|---|---|
| 운영 DB | QA 키 사용 금지, QA URL==운영 URL 발견 시 기동 중단 |
| 운영 자격증명 | QA env에 거래소 키 **미주입**(빈 값) |
| 실거래 잠금 | QA도 전부 false. 운영 잠금 파일·`.env` **무접촉** |
| D3 번들 | `/opt/stock-app/api-server/dist` **읽기만**, 쓰기·교체 금지. QA는 `.qa-dist` 신규 |
| 보호 루프 | `scripts/run-research-loop.js`, BTC Grid(PID 4022323), cron 42줄 **무접촉** |
| PM2 | 기존 26개 무접촉. 스테이징은 nohup 우선, PM2 등록은 승인 시 |
| 포트 | 8082만 사용(운영 8080 무접촉) |

### D-2. 예상 비용 확인 포인트 (실제 결제·생성은 승인 후)

| 항목 | 확인 사항 |
|---|---|
| Supabase | 무료 티어(프로젝트 2개·DB 500MB·7일 비활성 정지)로 충분한지 / Pro(약 $25/월) 필요 여부. **조직 내 프로젝트 쿼터** 잔여 확인 |
| 컴퓨트 | 동일 서버 내 staging → **추가 서버 비용 0**, 대신 CPU/RAM 경합(3G/2core) |
| 스토리지 | `.qa-dist` 약 수십 MB + QA DB 소량, 디스크 여유 19G로 충분 |
| 네트워크 | QA API의 공개 시세 호출은 기존과 동일 egress, 추가 과금 없음(가정) |
| 백업 | 무료 티어는 자동 백업 없음 → **수동 스냅샷 절차 필요** |

### D-3. 백업·롤백 절차

| 단계 | 백업 | 롤백 |
|---|---|---|
| S0 사전 | `sha256sum`로 보호 파일·`/opt` 번들 해시 기록 | 변경 없음(무접촉) |
| S1 QA 프로젝트 생성 | 마이그레이션 58개 = **git에 존재** → 재현 가능 | 프로젝트 삭제(비용·격리 즉시 해소) |
| S2 스키마 적용 | 적용 후 `pg_dump`(가능 시) 또는 스키마 SQL 재적용으로 복원 | QA 프로젝트 삭제 후 재생성 |
| S3 시드 | 시드 SQL을 파일로 보관(커밋은 승인 후) | 시드 재적용/테이블 truncate |
| S4 스테이징 기동 | `.qa-dist` 이전 버전 보관 | 프로세스 종료 + 이전 디렉터리 복원 |
| S5 인증 E2E | 각 단계 전 QA DB 스냅샷(쓰기 테스트 직전) | 스냅샷 복원 또는 QA 프로젝트 재생성 |
| 공통 | 운영 롤백 **불필요**(운영 무변경 원칙) | — |

종료 절차: `kill <pid>`(스테이징) → 세션 파일 삭제 → QA 프로젝트 유지/삭제 결정 → 포트·디스크 정리 확인.

---

## E. 명시적 승인이 필요한 항목 (실행 금지 목록)

| # | 항목 | 성격 | 위험도 |
|---|---|---|---|
| E1 | **Supabase QA 프로젝트 생성**(외부 리소스·쿼터·비용) | 외부 유료/쿼터 | 중 |
| E2 | QA 마이그레이션 58개 적용 | QA DB 한정 | 중 |
| E3 | QA 시드 SQL **신규 파일 작성** | 리포지토리 파일 추가 | 낮음 |
| E4 | QA 계정 발급 + `profiles` 행 생성 | QA DB 쓰기 | 낮음 |
| E5 | QA env 파일 작성(`/root/qa-staging/...`) | 신규 파일·시크릿 | 중 |
| E6 | 스테이징 **빌드**(`.qa-dist`) — 메모리 1G 사용 | 빌드 | 중 |
| E7 | 스테이징 프로세스 기동 + 포트 8082 개방 | 실행/네트워크 | 중 |
| E8 | (선택) PM2에 `seungjae-qa-staging` 등록 | PM2 변경 | 중 |
| E9 | (선택) FE QA 재빌드(`VITE_API_BASE_URL=http://127.0.0.1:8082/api`) | 빌드 | 중 |
| E10 | 쓰기 검증 실행(백테스트/페이퍼/저널 생성) | QA DB 쓰기 | 중 |

**승인 없이 절대 금지**: 운영 DB·운영 키 사용, 주문/취소/포지션, 거래소 개인 API, `/opt` 수정·재빌드·배포, PM2 재시작, cron 변경, 보호 파일 변경, main merge/push.

---

## F. 대시보드 유지 근거 및 Round 83 진입 조건

### F-1. 점수 유지
**P8 / S76 / B46 / N1 = 6.2% — 변동 없음.** 계획 수립 라운드로 13개 기능 × 10기준 중 새로 검증된 항목 **0건**. 환경 준비를 기능 PASS로 승격하지 않았다.

### F-2. Round 83 진입 조건 (모두 충족 시에만 인증 E2E 착수)

1. **E1~E5 승인 완료**: QA Supabase 프로젝트 + 마이그레이션/시드 + QA 계정 + QA env 파일
2. **격리 self-check 통과**: 스테이징 env의 `SUPABASE_URL`이 운영과 **다름**, 거래소 키 **부재**, 안전 플래그 **전부 false**
3. **스테이징 기동 확인**: `:8082` `/api/health` 200, 인증 전 데이터 401, PM2 26/26 무변동
4. **세션 파일 보관 규칙 준수**: 0600, 커밋 금지, 로그 마스킹
5. **D3 기준선 확정**: API 번들(11-30) vs 소스 계약 차이표를 검증 기준으로 고정(#1·#2는 "알려진 미적용"으로 표기)
6. **쓰기 검증 범위 확정**: QA DB 한정, 주문·포지션·거래소 개인 API 영구 제외
7. 보호 상태 재확인(26/26, restart_time 60, health 200/200, BTC Grid 4022323, queue c1f5efd3)

미충족 시 Round 83도 **BLOCKED** 유지하고, 계획 보완만 수행한다.
