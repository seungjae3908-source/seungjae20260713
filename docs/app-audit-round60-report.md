# 라운드 60 보고 — QA 테스트 계정 조사 (읽기 전용)

> 2026-12-05 03:36 KST · `agent/research-ui-markets-20261202` / `1c91242316`
> 로그인 0 · 서버 기동 0 · 세션 생성 0 · 코드/큐 변경 0

## 1. QA 계정 관련 설정 존재 여부
| 확인 대상 | 결과 |
|---|---|
| `PRODUCTION_QA_LOGIN` / `PRODUCTION_QA_PASSWORD` | **UNSET** |
| `PRODUCTION_BASE_URL` / `PRODUCTION_READONLY_E2E` | **UNSET** |
| `PRODUCTION_MEMBER_READONLY_QA` / `PRODUCTION_ACCOUNT_READONLY_LIVE_QA` | UNSET |
| `STAGING_BASE_URL` / `PHASE10_STAGING_E2E` | UNSET |
| `READONLY_GATE_STORAGE_STATE` | UNSET |

## 2. 발견된 저장 위치·변수명 (값 제외)
| 위치 | 총 키 | QA/인증 관련 키 |
|---|---|---|
| `api-server/.env` | 31 | `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` (서버측) |
| 루트 `.env` | 9 | 없음 |
| `/etc/investment-research/research-providers.env` | 6 | 없음 |
| `api-server/.env.bak.*` 4개 | 각 27 | Supabase 3종만 |
| `~/.config/goose/secrets.yaml` | 5 | 없음 |
| 아카이브 스펙 | — | `_archive_20261108/.../production-*-qa.spec.ts`, `support/production-readonly-login.ts` (과거 QA 흔적, 계정 설정은 없음) |

→ **승인된 QA 테스트 계정은 이 환경에 없습니다.** 실 Supabase 프로젝트 키(서버측)만 존재합니다.

## 3. 인증 경로 평가
| 경로 | 판정 | 근거 |
|---|---|---|
| **A1 운영/스테이징 URL** | **FAIL** | `PRODUCTION_BASE_URL` 없음(대상 오리진 부재), QA 계정 없음. 유일한 실서비스는 `/opt/stock-app` 운영 배포본이라 쓰기·실거래 위험 |
| **A2 로컬 실 Supabase** | **UNKNOWN** | 인프라 O(`SUPABASE_URL`/`ANON_KEY` 존재, 로컬 Vite·`/api→8080` 프록시 가능) / 차단: ①프론트 `VITE_SUPABASE_*` 주입 승인 필요 ②**QA 계정 없음** ③계정이 `approved` 멤버여야 데이터 접근 |
| **4173 mock** | **FAIL** | `VITE_SUPABASE_URL` 이 존재하지 않는 `/__e2e-supabase` 로 강제 — 실제 인증 아님 |

## 4. 추천
- **1순위 A2**: 실서비스를 건드리지 않고 실제 인증을 쓸 수 있는 유일한 경로. 필요: ①승인된 QA 계정(approved) ②`VITE_SUPABASE_URL/ANON_KEY` 주입 승인(값 비노출, 로컬 프로세스 env)
- 2순위 A1: 운영자가 URL·계정을 제공할 때만 재평가(조회 전용·쓰기 차단 전제)
- 비권장: mock 4173 결과를 데이터 PASS 로 표기, 운영 배포본의 쓰기 가능 경로 접근

## 5. 비밀값 노출 여부
- 값 **열람·출력·복사 0**. 존재 여부·키 이름만 확인.

## 6. 보호·큐 (변경 0)
HEAD/브랜치, 크론 42줄 `d4fb7615…`, 타이머 9종, PM2 26/26, 헬스 200/200, BTC Grid 4022323, 검색기 `e2194b3f…b873`, 보호 스냅샷 40/40, run-research-loop.js 선행 미커밋 유지, 안전 플래그 전부 비활성. 큐 `82/11/63/8` sha `c1f5efd3a17c…` 미변경.

## 7. 다음 승인 사항
1. A2 진행 승인 + QA 계정 준비(승인 상태 `approved`)
2. `VITE_SUPABASE_*` 를 로컬 Vite 기동 시에만 주입하는 방식 승인
3. 승인 후: 로그인 스크립트 실행 계획 보고 → 승인 → 세션 생성 → 게이트 실행
