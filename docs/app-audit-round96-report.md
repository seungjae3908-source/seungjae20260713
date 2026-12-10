# 라운드 96 보고 — 남은 작업 처리(검색 경로 정리 + 구버전 프로세스 누수 정리)

- 시각: 2026-12-09 10:26~10:33 (KST)
- 범위: ① 프런트 검색 fallback 정리 ② 구버전 `stage1_scanner` 누수 정리
- **무변경**: 운영 배포·PM2·DB·실거래 플래그·보호 파일

## 1. `/api/stock/search` 배선 결함 — 해결

감사(라운드 94)에서 404로 잡힌 3개 경로가 `portfolio.tsx`의 fallback 배열에 남아 있었다.

| 경로 | 감사 실측(인증) | 판정 |
|---|---|---|
| `/api/search/suggest?q=&market=` | 400(파라미터 없이 프로브) / q 있으면 정상 | 실제 라우트 |
| `/api/search?q=` | 200 | 실제 라우트 |
| `/api/search?query=` | — | `q`만 읽으므로 별칭 없음 → 제거 |
| `/api/stocks/search` | 404 | 제거 |
| `/api/stock/search` | 404(인증/미인증 모두) | 제거 |
| `/api/stocks?q=` | 404(루트) | 제거 |

- 변경: `stock-analyzer/src/pages/portfolio.tsx` `resolveStockByName()` — 6개 URL → **2개**(`/api/search/suggest`, `/api/search`)
- 백업: `backups/20261209/portfolio.tsx.bak.102823`
- 검증: `npx tsc --noEmit` **EXIT=0**, `node --test src/lib/legacy-stock-search-response.test.ts` **6/6 pass**
- 배포: **완료**(10:33, 사용자 승인). `scripts/release-verify.sh` → RESULT=PASS
  - 백업 `public.bak.deploy-20261209T103329`, index md5 일치, 브라우저 확인 ERRORS none
  - 배포본 `assets` 에서 구 경로 `api/stock/search`·`api/stocks/search` **0건**, `api/search/suggest` 포함 확인
  - PM2·DB·실거래 플래그 무변경(스크립트가 정적 dist만 교체)

## 2. 구버전 `stage1_scanner` 누수 — 정리

- 발견: `node stage1_scanner.mjs` 구버전 프로세스 **24개**(ppid 1, 2026-11-19~20 매시간 기동 후 미종료)가
  하드코딩 수치를 `/tmp/stage1.log`에 계속 기록. 로그 143MB / "Stage1 시작" 704,686줄.
- 정리: 24개 SIGTERM → 잔존 0 확인, 로그 증가 정지 확인.
- 로그 보존: `backups/20261209/stage1.log.legacy-20261209.gz` (3.6MB), 원본 truncate(0B).
- 정본(수정본) 리포터 pid 3886665는 그대로 유지(무중단). 하드코딩 수치 기록 중단.

## 3. 남은 BLOCKED — 자격증명/승인 없이는 실행 불가(실측 확인)

| 항목 | 확인한 차단 사유 |
|---|---|
| P0-DEPLOY-SHA-LINEAGE | 배포·PM2 재시작 승인 필요 |
| P1-QA-DB-ISOLATION | QA DB 접속 문자열 미보유(`~/.pgpass` 없음, 환경변수 없음, 문서에 비밀번호 미기록) |
| P2-2-MOBILE-PC-UI-VERIFY / E2E-AUTHENTICATED-USER-FLOW | `READONLY_GATE_STORAGE_STATE` 파일 없음, 테스트 계정 자격증명 미제공 |
| P3-STAGE6-H1 | 새 학습 별도 승인 + Holdout 봉인 |
| P3-SCANNER-FEED-EVAL-EVIDENCE | 보호 프로세스(`sig-*`) 수정·재시작 필요 |

## 4. 검증 요약

- 프런트 타입: EXIT=0
- 관련 단위 테스트: 6/6 pass
- stage1 구버전 프로세스: 24 → 0
- 사이트: https://lsj119.com/ 200 (변경 전과 동일)

## 5. 인증 세션 확보 후 읽기 전용 게이트 실측 (10:44~11:15)

- 로그인: 아이디 `test` → 내부 이메일 해시(SHA-256) 방식 확인 → Supabase password grant **HTTP 200** (토큰 발급 성공, `weak_password=true`)
- 세션 주입: `~/.config/goose/readonly-gate-session.json` **0600**, `READONLY_GATE_STORAGE_STATE` 로 전달
- 게이트 결과: **41 passed / 11 failed / 22 skipped (16.0m)**
- 실패 11건 원인 분류(실측 메시지 기준):
  1. **스펙 드리프트 2건** — `/login` 인증 상태에서 body 길이 0(25s 타임아웃), `/` 홈이 픽셀 사무실 화면이라 `자산|손익|시장|포트폴리오` 텍스트 없음
  2. **실제 API 결함 2건** — 인증 상태에서 `404 /api/accounts/read-only/credentials/toss`(배포 번들에 문자열 0건 = 미배포), `404 /api/member-watchlist`(워크스페이스 소스·dist 에는 존재하나 런타임 404)
  3. 나머지는 위 404가 모든 화면에서 반복 관측되어 연쇄 실패
- 결론: 인증 세션 자체는 정상. 남은 실패는 **배포 드리프트(P0-DEPLOY-SHA-LINEAGE)** 와 게이트 스펙 최신화로 해결되는 항목이다.

## 6. QA DB 접속 시도 (실패)

- 직접 호스트 `db.ehbwizzrhrbpmttfxbfg.supabase.co:5432` → IPv6 전용(`Network is unreachable`)
- 풀러 `aws-1-ap-southeast-1.pooler.supabase.com:6543/5432` → **password authentication failed**(테넌트는 존재). 비밀번호 재확인 필요.
- 비밀번호는 어떤 파일에도 기록하지 않았다(환경변수로만 사용).

## 7. 재배포 (11:20~11:26) — 사용자 승인

- 커밋: `0d3716061` (검색 fallback 정리 + `member-watchlist` KNOWN 세그먼트 + 라운드96 산출물)
- 원인 확정: `/api/member-watchlist` 404 는 라우터 부재가 아니라 **`KNOWN_API_SEGMENTS_V1` 누락**(api-route-scope 가 404로 선차단). `watchlistRouter` 가 `router.use('/')` 로 마운트되어 드리프트 테스트에 잡히지 않았다 → 세그먼트 추가 + 회귀 테스트 2개 추가(5/5 pass).
- 빌드·배포: `node build.mjs` → `/opt/stock-app/api-server/dist/index.mjs` 교체(백업 `index.mjs.bak.<TS>`) → `pm2 restart stock-app` → `current-sha=0d3716061`
- 검증: healthz 200 · `/api/member-watchlist` 인증 **200**(미인증 401) · `/api/search?q=005930` **200**(삼성전자) · 미지 경로 404 · https://lsj119.com/ **200** · `git cat-file -e 0d3716061` OK(배포 SHA 저장소 존재) → **P0-DEPLOY-SHA-LINEAGE 해소**
- 큐 갱신: done 92 / blocked 5 / open 0
- 정정: `/api/accounts/read-only/credentials/toss` 404 는 미배포가 아니라 **해당 제공자 자격증명 미등록 시의 의도된 404**였다(같은 경로 `status` 는 200, supportedProviders 에 toss 포함).

## 8. QA DB 격리 검증 (11:27~11:35) — 부분 완료

- 접속: 풀러 `aws-1-ap-southeast-1.pooler.supabase.com:5432` 성공(직접 호스트는 IPv6 전용으로 불가)
- 마이그레이션: 기본 스키마 실행 후 34개 up-migration 적용 → **public 51 테이블**, 5건 실패는 전부 원인 규명·해소
  - `20260716_full_schema_idempotent.sql` 의 `as $ ... $;` 달러쿼팅 오타 2곳 수정(백업 보관)
  - 단일 트랜잭션에서 `ALTER TYPE ... ADD VALUE` 후 같은 값 사용 불가 → enum 선추가(`member_role`: master/associate/regular/full, `member_status`: revoked/disabled/inactive)
  - `20260715_add_member_approval_and_audit.sql` 은 타입·테이블이 기본 스키마에 이미 존재하여 skip
- QA 계정 2개 생성(auth.users + profiles)
- **RLS 격리 확인**: A계정 세션 → profiles 1행(본인), B계정 세션 → 1행(본인), 상호 조회 0
- 모의지갑: `four_market_paper_wallet_rls_guard_ready()` = **true**, paper_accounts 2행 저장 성공
- 남은 것: `paper_accounts` authenticated SELECT 가 0행(서버 service-role 경유 설계인지 정책 확인 필요), 체결→잔고→손익 체인 미검증

### 8-1. RLS 0행 원인 규명 및 격리 확정

- 1차 0행 원인: `auth.users` insert 트리거가 profiles 를 `pending/is_active=false` 로 만들어, `ON CONFLICT DO NOTHING` 때문에 우리 값이 반영되지 않았다(RLS 정책 자체는 정상).
- 승인·`regular`·`is_active=true` 로 정합 후 재측정:
  - A계정: `current_membership_level()=regular`, profiles 1행(본인), paper_accounts `acc-a` 1행
  - B계정: `regular`, profiles 1행(본인), paper_accounts `acc-b` 1행
  - **교차 조회 0건 → 2계정 데이터 격리 확인**
- 남은 1건: 체결→잔고→손익 체인은 API 서버를 QA DB로 기동해야 검증되며, QA 프로젝트 `service_role` 키가 없어 실행 불가.

### 8-2. QA 서비스 기동·bootstrap 실검증 (11:38~11:50)

- 격리 기동: `API_PORT=8091 API_BIND_HOST=127.0.0.1 BACKGROUND_WORKERS_ENABLED=false` + QA Supabase(publishable/secret 키), 운영 PM2·실거래 플래그 무변경. 검증 후 프로세스 종료.
- 초기 실패 `PAPER_FOUR_MARKET_ATOMIC_INSERT_UNVERIFIED` 원인: QA 테이블에 **service_role GRANT 누락**(42501). public 스키마 기본 권한(테이블/시퀀스/함수) 부여 후 해소.
- `POST /api/paper-journal/four-market/bootstrap` → **200 ok=true, orderSubmitted=false**
- `GET .../four-market/status` → **ready=true, blockers=[]**, 4시장(domestic_stock/us_stock/crypto_spot/crypto_futures) 각 equity=cash=**1,000,000 KRW**
- GoTrue 로그인: SQL로 만든 계정은 `auth.identities` 및 토큰 컬럼(`confirmation_token` 등) 보정 후 **password grant 200**
- 마지막 수용기준(체결→잔고→손익)은 **검증 경로 부재**: `src/services/paper-trading-engine.service.js` 가 없고 `paper-trading-ledger-consistency.test.ts` 가 그 모듈을 import 해 실패(선행 결함). 체결 기록은 api-server 밖(워커/엔진) 담당.

## 9. 체결 엔진 복원 + 안전 회귀 수정 (11:50~12:05)

### 9-1. 체결→잔고→손익 검증 경로 복원
- 삭제 원인: `paper-trading-engine.service.ts`(137줄 파사드)가 2026-09-26 `0d8a51a67` 에서 삭제, 정작 `paper-trading-ledger-consistency.test.ts` 는 `.js` 로 import 해 계속 실패.
- 조치: git 이력에서 파사드·엔진 테스트(854줄)를 그대로 복원하고 `.ts` 확장자로만 정합. `test.mjs unit` 그룹에 등록.
- 결과: 엔진 테스트 **90/90 pass**, 원장 일관성 **8/8 pass** (place_order→process_candle→fills→equity/PnL).

### 9-2. 실제 안전 회귀 발견·수정 (중요)
- `enforceMemberTradingPolicy()` 가 `maxAssetClassKrw` 를 **후보값·자본상한만** 보고 계산해, 기존(현재) 한도를 무시했다.
  → 저장 시 45만/30만/25만 → **100만원으로 완화**되는 회귀(테스트 `member policy save never relaxes stricter hidden safety limits` 가 검출).
- 수정: 시장별 한도를 `min(후보값, 현재값, 자본상한)` 으로 계산. 정책 가드 테스트 2/2 pass.
- 부수 수정: `api-auth-boundary.test.ts` 의 `/api/backtest/history`(존재하지 않는 경로, 호출부 0) → `/api/backtests/history`(미인증 401 확인).

### 9-3. 전체 게이트·배포
- `node test.mjs unit` → **4200/4200 pass, exit 0**
- 재빌드·배포: 커밋 `f6333578d`, `/opt` dist 교체(백업 보관), `pm2 restart stock-app`, `current-sha=f6333578d`
- 검증: healthz 200, 사이트 200, `/api/member-watchlist` 인증 200(신규 토큰), `/api/search` 200
