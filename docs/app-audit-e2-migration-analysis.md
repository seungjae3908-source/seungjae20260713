# E2 사전 조사 — QA DB 마이그레이션 67개 읽기 전용 분석

- 시각: 2026-12-05 16:0x KST
- 방식: 파일 읽기 + 정적 파싱(주석 제거 후 문장 단위). **실행·쓰기·수정 0건**
- 금지 준수: QA DB 접속 0, 마이그레이션 실행 0, 파일 수정 0, 운영 .env·PM2·크론·BTC Grid·연구 루프 변경 0

---

## 0. 먼저 정정할 숫자

| 항목 | 이전 표기 | 실제 |
|---|---|---|
| 전체 SQL 파일 | 67 | **67** (맞음) |
| 그중 **up 마이그레이션** | 58+9로 혼용 | **43개** (root 9 + api 34) |
| 그중 **down(롤백) 스크립트** | 미구분 | **24개** (전부 `*.down.sql`, 적용 대상 아님) |
| `storage.` 참조 | 9~10개 파일 | **0개** ← 이전 카운트는 주석 속 "…storage." 산문 오탐 |

`storage.buckets` / `storage.objects` / `supabase.storage` 참조는 마이그레이션과 앱 코드 모두 **0건**. 즉 "storage 관련 9~10개 파일"은 존재하지 않으며, Supabase Storage 서비스 없이도 스키마는 완결된다.

---

## 1. 전체 규모

| 지표 | 값 |
|---|---|
| up 마이그레이션 | 43 (트랜잭션 명시: api 34/34 `begin;…commit;`, root 9/9 **미명시**) |
| 총 SQL 문장 | 1,373 |
| 생성 테이블 | **51** |
| 생성 함수 | **27** |
| 생성 정책(policy) | **88** |
| 생성 트리거 | 4 |
| 명시적 인덱스 | 다수 (테이블당 1~3) |
| 확장 | `pgcrypto`, `uuid-ossp` (5개 파일에서 `if not exists`) |
| `auth.*` 의존 | `auth.users` FK **58건**, `auth.uid()` **25개 파일** |
| 하드코딩 UUID/이메일/URL | **0건** |

---

## 2. 파일별 생성·변경 목록과 분류

표기: **필수** = 앱 코드/함수 의존 · **선택** = 기능 유지용이나 QA E2E엔 불필요 · **불필요** = 의존 0 · **위험** = 실행 시 실패 또는 노출 위험

### 2-A. 코어 스키마 / 멤버십 / 권한 (root 9 + api 6)

| # | 파일 | 생성 테이블 | 함수·정책 | 판정 |
|---|---|---|---|---|
| 1 | `20260714_add_portfolio_purchase_date` | – (portfolio_holdings 컬럼) | `alter table if exists` | **필수** |
| 2 | `20260715_add_member_approval_and_audit` | profiles, audit_logs | is_admin, is_approved_member, handle_new_user + 트리거 | **필수** |
| 3 | `20260716_add_member_latest_backup` | app_backups | 정책 1 | 선택(중복) |
| 4 | `20260716_add_unified_notifications` | notification_history, notification_preferences, price_alerts, push_subscriptions | 정책 5 | **필수**(중복 정의 주의) |
| 5 | `20260716_full_schema_idempotent` | 위 테이블 + market_cache, portfolio_holdings, watchlist_items (10) | is_admin 등 3 + 정책 11 + RLS 10 | **필수 (기반)** |
| 6 | `20260717_admin_audit_trigger` | – | log_profile_change | 선택(감사) |
| 7 | `20260717_fix_profiles_rls_recursion` | – | is_admin/is_approved_member 재정의 + 정책 7 | **필수** (42P17 회피) |
| 8 | `2026080202_release_candidate_permissions_phase8` | member_permission_audit | current_membership_level | **필수** |
| 9 | `2026080502_member_permission_audit_authenticated_privileges` | – | GRANT 1 | **필수** |
| 10 | `2026082901_member_management_schema_reconcile` | member_permission_audit | 4 함수 재정의 | **필수** |
| 11 | `2026092801_trade_membership_compatibility` | – | current_membership_level | **필수** |
| 12 | `2026100601_member_access_s_ai_hardening` | member_permission_audit | 4 함수 재정의 + 정책 3 | **필수** |
| 13 | `2026100801_member_security_definer_lockdown` | – | record_member_password_reset_authorization | **필수**(보안) |
| 14 | `20260823050000_add_member_device_trust` | member_device_challenges/_pairing_tokens/_sessions, member_trusted_devices | 트리거 1 | 선택(기기신뢰) |

### 2-B. 시장 데이터 / 알림 / 관심종목

| # | 파일 | 내용 | 판정 |
|---|---|---|---|
| 15 | `2026082704_member_watchlist_items` | member_watchlist_items + 정책 4 | **필수** |

### 2-C. 페이퍼 저널 / Paper 지갑

| # | 파일 | 생성 테이블 | 판정 |
|---|---|---|---|
| 16 | `2026080201_journal_sync_analytics_phase7` | paper_accounts, paper_orders, paper_fills, paper_positions, paper_journal_entries, paper_sync_state | **필수** |
| 17 | `2026080203_phase8_paper_capability_rls` | – (정책 4) | **필수** |
| 18 | `2026080501_paper_journal_authenticated_privileges` | – (GRANT) | **필수** |
| 19 | `2026100901_admin_four_paper_wallet_rls_guard` | – (동적 정책 6 + TRUNCATE 권한 회수) | **필수** |
| 20 | `2026101001_member_four_market_paper_wallet_guard` | – (동적 정책 6) | **필수** |

### 2-D. 자동매매 / 실행 스키마

| # | 파일 | 생성 테이블 | 판정 |
|---|---|---|---|
| 21 | `2026080301_trade_automation_integration` | trade_automation_profiles, trade_exchange_connections, trade_order_plans, trade_orders, trade_order_events, trade_system_controls | **필수** |
| 22 | `2026080502_trade_automation_safety_hardening` | trade_order_legs, trade_protection_orders | **필수** |
| 23 | `2026080503_trade_recovery_worker_leases` | – (claim_trade_recovery_orders) | **필수** |
| 24 | `2026080504_trade_pre_submission_fence` | – (claim_trade_order_execution) | **필수** |
| 25 | `2026080505_trade_split_child_orders` | – (split/activate/cancel RPC 3) | **필수** |
| 26 | `2026080506_trade_order_atomicity_admin_rls` | – (정책 4) | **필수** |
| 27 | `2026080801_trade_risk_envelope_kill_switch` | – (risk envelope) | **필수** |
| 28 | `2026082705_member_investment_canonical` | account_snapshots, automation_policies, broker_exchange_connections, credential_vault_entries, crypto_spot_holdings, execution_previews, futures_positions, member_investment_audit_events, order_intents (9) | **필수** |
| 29 | `2026092502_trade_live_execution_toss_provider` | – (vault/order 확장) | **필수** |
| 30 | `20261012010706_automatic_live_atomic_budget` | trade_live_budget_reservations + RPC 7 | **필수**(코드 RPC 4개 호출) |
| 31 | `2026101701_trade_automation_run_control` | trade_automation_run_audit/_run_controls | **필수** |

### 2-E. 계정 읽기전용

| # | 파일 | 내용 | 판정 |
|---|---|---|---|
| 32 | `2026081701_account_readonly_credentials` | account_readonly_credentials + 서버전용 revoke | **필수** |
| 33 | `2026081801_account_readonly_service_role` | 서비스롤만 허용 | **필수** |
| 34 | `2026081802_user_integration_storage_reconcile` | 5테이블 reconcile | **필수** |
| 35 | `2026092501_account_readonly_kiwoom_provider` | Kiwoom provider 추가 | **필수** |

### 2-F. 텔레그램

| # | 파일 | 내용 | 판정 |
|---|---|---|---|
| 36 | `2026081201_user_broker_telegram_execution` | telegram_connections, telegram_link_tokens, user_execution_events, notification_deliveries + **notification_preferences 재정의** | **위험** ← §7 참조 |
| 37 | `2026081501_personal_telegram_storage` | 동일 4테이블 (중복 정의, 컬럼 동일) | **필수** |
| 38 | `2026081502_personal_telegram_policy_cleanup` | 정책 정리 | **필수** |
| 39 | `2026082701_personal_telegram_generic_outbox` | outbox 확장 | 선택 |
| 40 | `2026082702_telegram_signal_followup_ledger` | telegram_signal_followup_ledger | 선택 |
| 41 | `2026082703_personal_telegram_digest_outbox` | append_personal_telegram_digest_item | 선택 |
| 42 | `2026092503_telegram_signal_message_edit_state` | 컬럼 추가 | 선택 |

### 2-G. 시그널 성능 학습

| # | 파일 | 내용 | 판정 |
|---|---|---|---|
| 43 | `20260813000000_add_signal_performance_learning` | signal_events, signal_outcomes, strategy_performance_snapshots | **불필요 + 위험** |

---

## 3. 선행 의존성과 적용 순서

- **하드 전제**: `auth.users`, `auth.uid()` (Supabase GoTrue 스키마). 별도 생성 불필요.
- **소프트 전제**: `20260714`는 `alter table if exists`라 테이블 없어도 통과(단, 그러면 컬럼 미적용).
- **실질 전제**: `20260716_full_schema_idempotent`(5번)가 `profiles`/`portfolio_holdings`/`market_cache`/`watchlist_items`/알림 4종의 **기반**을 만든다. api 마이그레이션 다수가 이 테이블을 `alter`/정책 대상으로 삼는다.
- **함수 재정의 순서**가 의미를 갖는다(같은 이름 4~5회 재정의):

| 함수 | 재정의 파일 순서(최종본) |
|---|---|
| `is_admin` / `is_approved_member` | 0715 → full_schema → 0717_fix → 0829 → **1006**(최종) |
| `current_membership_level` | 0802 → 0829 → 0928 → **1006**(최종) |
| `claim_trade_order_execution` | 0502 → 0504 → **1012**(최종) |
| `apply_member_permission_change` | 0829 → **1006**(최종) |

→ **정렬된 순서를 반드시 지켜야** 최종 함수 본문이 1006/1012 버전이 된다.

### 권장 적용 순서(파일명 lexical 정렬과 동일하게 성립)

1. **Phase 1 (root 8, `20260813000000` 제외)**: 0714 → 0715 → 0716(3) → 0717(2) → 0823
2. **Phase 2 (api 34)**: 080201 → … → 101701 (파일명 오름차순)
3. 두 디렉터리를 한 목록으로 합쳐 정렬해도 순서가 깨지지 않음(14자리 타임스탬프 `20260813000000`·`20260823050000`이 10자리와 lexical 비교에서 정상 정렬됨)

---

## 4. RLS · 권한 정책

| 항목 | 값 |
|---|---|
| 테이블 생성 | 51 |
| RLS `enable` 있음 | 49 |
| 정책 보유 테이블 | 20 |
| RLS는 켰지만 **정책 0** (= 서비스롤 전용) | 29 |
| RLS 자체가 **없는** 테이블 | **3** — `signal_events`, `signal_outcomes`, `strategy_performance_snapshots` |
| `force row level security` | 2개 파일 |
| `revoke all … from public, anon, authenticated` | 54회 |
| `GRANT … to authenticated` | 9회 (테이블 ACL 최소 부여) |
| `GRANT … to service_role` | 17회 |
| `GRANT … to anon` (테이블) | **0회** (함수 EXECUTE만) |
| `auth.uid()` 사용 | 25개 파일 |
| `is_admin()` / `is_approved_member()` | 각 6개 파일 |

- `member_investment_canonical`의 9개 테이블, `account_readonly_credentials`, `trade_*` 대부분은 **정책 0 + RLS ON + revoke** = 브라우저 접근 불가(서버 전용). 의도된 설계.
- `authenticated` 쓰기 정책이 있는 테이블: `profiles`, `portfolio_holdings`, `watchlist_items`, `price_alerts`, `push_subscriptions`, `notification_*`, `member_investment_audit_events`.
- **문제**: signal 3테이블은 RLS 미적용 + Supabase 기본 ACL이 적용되면 `anon`/`authenticated`에 노출될 수 있음 → §7 위험.

---

## 5. 운영 전용 설정 / 위험한 SQL

| 유형 | 결과 |
|---|---|
| `ALTER DATABASE` / `ALTER ROLE` / `CREATE ROLE` | **0건** |
| `pg_cron` / `vault` / `realtime` / `supabase_functions` | **0건** |
| `DROP TABLE` | **0건** |
| `DROP COLUMN` | **0건** |
| `TRUNCATE` 실행 | **0건** (2개 파일은 오히려 TRUNCATE 권한을 **회수**) |
| `ALTER PUBLICATION` / `CREATE INDEX CONCURRENTLY` | 0건 (트랜잭션 내 안전) |
| `SECURITY DEFINER` | 24개 함수 정의, **전부 `set search_path = public`** |
| `SECURITY INVOKER` 명시 | 22건 |
| 마이그레이션 시점 DML | 7곳 (아래) |
| 하드코딩 운영 식별자 | 0건 |

### 마이그레이션 실행 시 데이터가 쓰이는 지점 (QA에선 대부분 0행)

1. `20260714`: `update portfolio_holdings set purchase_date = created_at` (빈 테이블이면 0행)
2. `20260716_full_schema_idempotent`: `auth.users` → `profiles` 백필 (`not exists` 가드, QA 0행)
3. `2026080301`: `trade_system_controls` **필수 시드 1행** (`on conflict do nothing`)
4. `2026081701`: `trade_exchange_connections` → `account_readonly_credentials` 복사 (QA 0행)
5. `2026082705`: `update portfolio_holdings set symbol = ticker where symbol is null` (QA 0행) + `alter column symbol set not null`
6. `2026082703`, `2026100801`, `20261012010706`: INSERT는 **함수 본문 내부**(실행 시점 아님)

→ QA 신규 DB에서는 3번 1행 외 실질 데이터 변경 없음.

---

## 6. 기능별 분류 (앱 기능 ↔ 마이그레이션)

| 기능 | 필요 마이그레이션 | 비고 |
|---|---|---|
| 로그인/프로필/권한 | 0715, full_schema, 0717fix, 080202, 082901, 092801, 100601, 100801, 080502(권한) | **9개** |
| 시장 캐시/관심종목 | full_schema(market_cache, watchlist_items), 082704 | 2개 |
| 알림/푸시 | full_schema, 0716_add_unified_notifications | 2개 (중복 정의) |
| 페이퍼 저널/백테스트 | 080201, 080203, 080501, 100901, 101001 | 5개 |
| Paper 지갑(4시장) | 100901, 101001 (+080201 기반) | – |
| 자동매매/주문 원자성 | 080301, 080502, 080503, 080504, 080505, 080506, 080801, 101201, 101701, 092502 | **10개** |
| 멤버 투자(자산/주문의도) | 082705 | 1개 (9테이블) |
| 계정 읽기전용 | 081701, 081801, 081802, 092501 | 4개 |
| 텔레그램 | 081201, 081501, 081502, 082701, 082702, 082703, 092503 | 7개 |
| 기기 신뢰 | 082305 | 1개 |
| 시그널 성능 학습 | 081300 | **불필요(draft)** |

### QA E2E(로그인→읽기→쓰기→읽기) 최소 집합 — 15개
`0714, 0715, full_schema, 0717fix, 080201, 080203, 080501, 080202, 080502(권한), 082704, 082901, 092801, 100601, 100901, 101001`

---

## 7. 차단 요인 2건

### B1 (필수 결정) `notification_preferences` **정의 충돌** — 실행하면 반드시 실패

| 정의 위치 | 컬럼 | 정책 |
|---|---|---|
| root `20260716_**` | `member_id`(PK, →profiles), `enabled_types[]`, `app_enabled`, `push_enabled`, `updated_at` | `notification_preferences_own … using (auth.uid() = member_id)` |
| api `2026081201` | `user_id`(PK, →auth.users), `payload jsonb`, `created_at`, `updated_at` | `… using (auth.uid() = user_id)` + `revoke all from anon, authenticated` |

- 둘 다 `create table if not exists` → **먼저 실행된 쪽이 이기고 나머지는 조용히 no-op**
- 이어서 나머지 쪽의 정책이 **없는 컬럼을 참조 → `42703 column does not exist`로 해당 파일 전체 롤백**(api 파일은 `begin;…commit;`이므로 전부 취소)
- 앱 코드는 **두 형태를 모두 사용**(`routes/push.ts`=member_id, `user-broker-telegram.repository.ts`=user_id) → 운영 DB에는 두 컬럼이 합쳐진 테이블이 존재할 가능성이 높으나 **DB 접속 금지로 확인 불가(UNVERIFIED)**

**해결안(승인 필요, 아직 미적용)**
- **권장**: root 적용 직후, api 34개 이전에 **QA 전용 사전 패치 1개**를 추가
  ```sql
  alter table public.notification_preferences
    add column if not exists user_id uuid references auth.users(id) on delete cascade,
    add column if not exists payload jsonb not null default '{}'::jsonb,
    add column if not exists created_at timestamptz not null default now();
  create unique index if not exists notification_preferences_user_id_key
    on public.notification_preferences(user_id) where user_id is not null;
  ```
  → 2026081201의 테이블 생성은 no-op, 정책(`user_id`)은 성립, root 정책(`member_id`)과 permissive OR로 공존
- 대안: 텔레그램 설정을 별도 테이블로 분리(코드 변경 필요 — 범위 밖)

### B2 (불필요/위험) `20260813000000_add_signal_performance_learning`
- 파일 헤더: *"Draft migration only. Do not execute against Production"*
- 앱 코드 참조 **0건**, RPC 0건, FK 의존 0건
- RLS 미적용 3테이블 → 기본 ACL 노출 위험
- **QA 적용 제외 권장** (필요 시 이후 별도 승인)

---

## 8. 적용 계획 (실행하지 않음)

| 단계 | 내용 | 파일 수 | 산출물 |
|---|---|---|---|
| **E2-1** | QA 전용 사전 패치 작성(§7 B1) — 기존 파일 수정 없이 신규 1개 | +1 | `qa_pre_01_notification_preferences_merge.sql` |
| **E2-2** | Phase 1: root 8개 적용 (`20260813000000` 제외) | 8 | 테이블 14, 함수 5, 정책 28, RLS 14 |
| **E2-3** | 검증: `profiles`/`notification_preferences` 컬럼, RLS enabled 수, 정책 수 | – | SELECT only |
| **E2-4** | Phase 2: api 34개 파일명 순 적용 (B1 패치 후이므로 081201 통과 예상) | 34 | 테이블 35(중복 1 포함), 함수 24, 정책 60, RLS 38 |
| **E2-5** | 검증: 51테이블 존재, RLS 49, 정책 88, gen_random_uuid 동작, `auth.users` FK 58 | – | SELECT only |
| **E2-6** | 롤백 리허설은 down 24개 중 대응되는 것만(선택) | – | – |

- 각 단계는 **QA DB에서만** 수행. 운영 DB 접속·운영 마이그레이션 없음.
- 실행은 별도 승인 후. 이번 라운드는 계획 수립까지.
- 예상 소요: E2-2 ≤ 1분, E2-4 ≤ 2분, 검증 쿼리 ≤ 1분 (QA 신규 DB, 데이터 0행 기준)

---

## 9. 보호 상태

분석은 읽기 전용. HEAD `1c9124231`, api-server/test.mjs `41502071bb5a34d5`, cron `42/d4fb761517bd`, PM2 **26/26**(restart 60), BTC Grid **4022323**, /opt 번들 `2026-11-30 09:27:22`, health 200, 운영 `.env` 무변경, QA DB 연결 0.
