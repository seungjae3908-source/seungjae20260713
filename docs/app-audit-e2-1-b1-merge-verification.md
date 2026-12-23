# E2-1 (B1) — notification_preferences 병합안 상세 검증

- 시각: 2026-12-05 16:2x KST
- 범위: **정적 분석 + 격리 계약 테스트만**. QA DB 접속 0, 패치 적용 0, 기존 마이그레이션·운영 DB 수정 0
- 산출물: QA 전용 패치 초안 + 검증기 + 계약 테스트(모두 저장소 밖 `/root/qa-staging/migrations`)

---

## 1. 결정적 발견 — "Telegram은 user_id를 쓴다"는 전제가 성립하지 않음

현재 코드의 `notification_preferences` 참조 **7곳 전부**가 `member_id` 기준입니다.

| 파일:행 | 읽기/쓰기 컬럼 |
|---|---|
| `routes/push.ts:53` | `upsert(changes, { onConflict: 'member_id' })` |
| `routes/push.ts:84` | `upsert({member_id, push_enabled, updated_at}, { onConflict: 'member_id' })` |
| `services/notification.service.ts:87` | `select('*').eq('member_id', …)` |
| `services/notification.service.ts:95` | `insert({ member_id, enabled_types })` |
| `features/user-broker-telegram/user-broker-telegram.repository.ts:268` | `select('enabled_types, updated_at').eq('member_id', …)` |
| `…user-broker-telegram.repository.ts:416` | `select('enabled_types').eq('member_id', …)` |
| `…telegram-alert-policy.repository.ts:129` | `select('enabled_types').eq('member_id', …)` |

- 코드 전체에서 `ON CONFLICT (user_id)` 사용 **0건**, `payload` 사용 **0건**
- `2026081802_user_integration_storage_reconcile.sql:10-25`가 **`member_id`·`enabled_types`가 없으면 예외**를 던짐 → `member_id` 형태가 **공식 canonical**
- 따라서 `2026081201`의 `user_id/payload` 정의는 **stale DDL**(코드가 이미 이관됨). 파일 주석도 "Review/CI only"입니다.

### 그래도 병합 패치가 필요한 이유
`2026081201`을 그대로 적용하면 `create policy … using (auth.uid() = user_id)`에서 **42703(column does not exist)** → `begin;…commit;` 블록 전체 롤백. 병합 패치는 이 DDL을 통과시키기 위한 **호환 전용**입니다(기능 코드는 새 컬럼을 쓰지 않음).

---

## 2. `ON CONFLICT (user_id)` ↔ UNIQUE 제약 호환성 — **부분 UNIQUE는 불충분**

| 질문 | 판정 |
|---|---|
| 부분 UNIQUE(`where user_id is not null`)로 충분? | **아니오** |
| 이유 | PostgreSQL은 `ON CONFLICT (컬럼)` 추론 시 **인덱스 술어(index_predicate)가 문장에 의해 함의**되어야 부분 인덱스를 사용합니다. PostgREST는 `?on_conflict=user_id` → `ON CONFLICT (user_id)`만 생성하고 `WHERE`를 붙이지 않으므로 **42P10** (`no unique or exclusion constraint matching the ON CONFLICT specification`) |
| 올바른 형태 | **비부분(non-partial) UNIQUE 인덱스/제약**. 표준 UNIQUE는 **NULL 다중 허용**이므로 `user_id IS NULL`인 기존 push 행이 몇 개든 무제한 허용 |
| 실측 필요성 | 현재 코드에 `user_id` upsert가 없어 **즉시 영향은 없음**. 그러나 패치를 넣는 이상 잘못된(부분) 형태를 배제해야 하므로 패치가 **부분 인덱스 존재 시 예외로 중단**하도록 fail-closed 처리 |
| 런타임 실증 | 이 환경에는 Postgres **서버 바이너리가 없음**(client 14만, `initdb`/`postgres` 부재, postgres 계정 없음). 컨테이너 이미지 pull은 미승인 로컬 스택 항목(L1~L8)이라 **수행하지 않음** → E2 첫 단계에서 `\d` + upsert 스모크로 실증 예정 |

---

## 3. 두 기능의 읽기·쓰기·RLS 경로 대조

| 항목 | push (알림 설정) | Telegram (개인 알림) |
|---|---|---|
| 클라이언트 | `db(req)` = `hasSupabaseServerKey() ? getSupabase() : getUserSupabase(token)` (`push.ts:16`) | `secureClient()` = 서버키 필수, 없으면 예외 (`*-repository.ts:121`) |
| 실제 role | **service_role**(QA는 서비스키 설정 예정) | **service_role** 고정 |
| 읽기 | `select('*').eq('member_id')` (없으면 insert) | `select('enabled_types').eq('member_id')` |
| 쓰기 | `upsert(..., onConflict:'member_id')` — **전체 배열 교체** | read-modify-write + `updated_at` 낙관락, **기존 항목 보존 후 병합** |
| 저장 위치 | `enabled_types` (12개 push 타입) | 같은 `enabled_types` + `telegram_preferences_v1` 마커 + 11개 이벤트 키 |
| RLS | `notification_preferences_own … for all using (auth.uid() = member_id)` | (081201 적용 시) `… select own using (auth.uid() = user_id)` — **전 행 NULL이라 항상 false** |
| RLS 실효 | service_role은 RLS **우회** → 실제 격리는 `.eq('member_id')` 필터가 담당 | 동일 |

> 주의: QA 환경에서 `SUPABASE_SERVICE_ROLE_KEY`를 비우면 push가 **user JWT 경로**로 떨어지고, 081201의 `revoke all … from authenticated` 때문에 알림 설정 API가 **권한 오류**가 됩니다. QA env에 서비스키를 반드시 주입해야 합니다(설계에 이미 포함).

---

## 4. 데이터 덮어쓰기 검증 — **단방향 결함 발견 (D6)**

실제 코드로 격리 테스트(repo의 실제 병합 함수 + `push.ts` 필터식 + 실제 상수) 수행:

| 테스트 | 결과 | 의미 |
|---|---|---|
| T1 Telegram write preserves push types | **PASS** | Telegram 저장은 push 타입을 보존 |
| T1 마커 중복 없음 / ORDER_FILLED 중복 없음 | **PASS** | 병합 함수 멱등 |
| T1b 사용자가 끈 `ORDER_CANCELLED=false`로 저장 | **PASS** | 사용자가 끈 상태가 정상 저장됨 |
| T2 push write drops telegram marker | **PASS** | push 저장 시 `telegram_preferences_v1` **삭제됨** |
| T2 push write drops telegram event keys | **PASS** | 남는 값은 `["news_positive","ai_strong_buy"]` 뿐 |
| T3 Telegram prefs reset to defaults | **PASS** (결함 확인) | 마커 소실 → `notificationPreferencesFromEnabledTypes`가 **all-true 기본값** 반환. 사용자가 껐던 `ORDER_CANCELLED`가 **true로 되살아남** |
| T4 writers use member_id only | **PASS** | user_id 기록 주체 없음 → 행 신원 충돌 없음 |

**결론**
- **Telegram → push**: 안전(보존적 병합)
- **push → Telegram**: **덮어쓰기 발생**. `push.ts:35-46`이 `DEFAULT_NOTIFICATION_TYPES`(12개 소문자 타입)만 남기고 배열을 통째로 교체하기 때문. 결과는 "알림 끔" 설정이 **전부 켜짐으로 리셋**
- 이는 **이번 패치와 무관한 기존 결함**(운영에도 동일). QA E2E에서 push 설정 저장 후 Telegram 설정을 검증하면 재현됩니다.
- **수정은 하지 않았습니다**(코드 변경은 별도 승인). 권장 수정: push PUT도 기존 행의 telegram 마커/키를 보존하는 병합 경로 사용.

행 신원 관점: push 행은 `member_id`만, Telegram 행도 `member_id`만 사용 → **행이 서로를 덮어쓰지 않음**. 충돌은 "같은 행의 같은 컬럼(enabled_types) 내용"에서만 발생합니다.

---

## 5. 패치 SQL 전문 (초안, **미적용**)

경로: `/root/qa-staging/migrations/qa_pre_01_notification_preferences_compat.sql` (저장소 밖)

```sql
-- =====================================================================
-- QA-ONLY compatibility patch — E2-1 / blocker B1
-- Target : disposable QA database ONLY (seungjae-qa-isolated)
-- NEVER apply to the operator/production database.
--
-- Context
--   canonical shape  : public.notification_preferences (member_id PK,
--                      enabled_types, app_enabled, push_enabled, updated_at)
--                      used by routes/push.ts, notification.service.ts,
--                      user-broker-telegram.repository.ts,
--                      telegram-alert-policy.repository.ts
--   legacy shape     : public.notification_preferences (user_id PK, payload,
--                      created_at, updated_at) referenced only by the DDL in
--                      api-server/.../2026081201_user_broker_telegram_execution.sql
--
-- This patch keeps the canonical PK untouched and adds the legacy columns so
-- that 2026081201's `create policy ... using (auth.uid() = user_id)` compiles.
--
-- It does NOT
--   * drop, rename or retype any existing column
--   * change or drop the member_id primary key
--   * backfill user_id (all existing push rows stay user_id IS NULL)
--   * insert, update or delete any row
--   * touch any table other than public.notification_preferences
--     (plus a REFERENCES constraint pointing at auth.users)
--
-- Idempotent: safe to re-run.
-- =====================================================================

begin;

-- 0) preconditions ----------------------------------------------------
do $qa_pre_01_guard$
declare
  v_missing text;
begin
  if to_regclass('public.notification_preferences') is null then
    raise exception 'QA_PRE_01_TARGET_MISSING: public.notification_preferences (apply the root base schema first)';
  end if;

  select string_agg(c, ', ') into v_missing
  from unnest(array['member_id', 'enabled_types', 'updated_at']) as required(c)
  where not exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'notification_preferences'
      and column_name = required.c
  );
  if v_missing is not null then
    raise exception 'QA_PRE_01_CANONICAL_COLUMNS_MISSING: %', v_missing;
  end if;

  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.notification_preferences'::regclass
      and contype = 'p'
      and conkey = array[(
        select attnum from pg_attribute
        where attrelid = 'public.notification_preferences'::regclass
          and attname = 'member_id'
      )]::smallint[]
  ) then
    raise exception 'QA_PRE_01_MEMBER_ID_NOT_PK: canonical primary key missing';
  end if;

  -- Fail closed if a PARTIAL unique index on user_id already exists.
  -- PostgreSQL cannot infer a partial index for ON CONFLICT (user_id) unless
  -- the statement supplies the index predicate, which PostgREST never does.
  if exists (
    select 1
    from pg_index i
    join pg_attribute a
      on a.attrelid = i.indrelid and a.attnum = any (i.indkey)
    where i.indrelid = 'public.notification_preferences'::regclass
      and i.indisunique
      and i.indpred is not null
      and a.attname = 'user_id'
  ) then
    raise exception 'QA_PRE_01_PARTIAL_UNIQUE_INDEX_ON_USER_ID: drop the partial index; ON CONFLICT (user_id) cannot infer it';
  end if;
end
$qa_pre_01_guard$;

-- 1) legacy Telegram columns (nullable additions only) ----------------
alter table public.notification_preferences
  add column if not exists user_id    uuid,
  add column if not exists payload    jsonb not null default '{}'::jsonb,
  add column if not exists created_at timestamptz not null default now();

-- 2) FULL (non-partial) unique index on user_id -----------------------
-- Why not partial: supabase-js `.upsert(..., { onConflict: 'user_id' })`
-- becomes PostgREST `?on_conflict=user_id` -> `ON CONFLICT (user_id)` with
-- no index predicate. Only a non-partial unique index/constraint is
-- inferable; a partial one raises 42P10.
-- Multiple NULLs are allowed by a standard unique index, so every existing
-- push row (user_id IS NULL) remains valid and unlimited in count.
create unique index if not exists notification_preferences_user_id_key
  on public.notification_preferences (user_id);

-- 3) auth.users FK parity with the legacy definition (best effort) ----
do $qa_pre_01_fk$
begin
  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.notification_preferences'::regclass
      and conname = 'notification_preferences_user_id_fkey'
  ) then
    begin
      alter table public.notification_preferences
        add constraint notification_preferences_user_id_fkey
        foreign key (user_id) references auth.users (id) on delete cascade;
    exception
      when insufficient_privilege then
        raise warning 'QA_PRE_01_FK_SKIPPED: insufficient privilege on auth.users (constraint not added)';
      when undefined_table then
        raise warning 'QA_PRE_01_FK_SKIPPED: auth.users missing (constraint not added)';
    end;
  end if;
end
$qa_pre_01_fk$;

-- 4) self-verification ------------------------------------------------
do $qa_pre_01_verify$
declare
  v_partial int;
  v_full int;
  v_pk_member int;
begin
  select count(*) into v_partial
  from pg_index i
  join pg_attribute a
    on a.attrelid = i.indrelid and a.attnum = any (i.indkey)
  where i.indrelid = 'public.notification_preferences'::regclass
    and i.indisunique and i.indpred is not null and a.attname = 'user_id';

  select count(*) into v_full
  from pg_index i
  join pg_attribute a
    on a.attrelid = i.indrelid and a.attnum = any (i.indkey)
  where i.indrelid = 'public.notification_preferences'::regclass
    and i.indisunique and i.indpred is null and a.attname = 'user_id';

  select count(*) into v_pk_member
  from pg_constraint c
  join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
  where c.conrelid = 'public.notification_preferences'::regclass
    and c.contype = 'p' and a.attname = 'member_id';

  if v_partial <> 0 then
    raise exception 'QA_PRE_01_VERIFY_FAILED: partial unique index on user_id still present';
  end if;
  if v_full = 0 then
    raise exception 'QA_PRE_01_VERIFY_FAILED: full unique index on user_id missing';
  end if;
  if v_pk_member = 0 then
    raise exception 'QA_PRE_01_VERIFY_FAILED: member_id primary key lost';
  end if;
end
$qa_pre_01_verify$;

commit;
```

### 설계상 의도적 한계
`member_id`는 **PK = NOT NULL** 유지 → `user_id`만 채우는 INSERT는 **불가능**(의도). 이는 "push 기능이 보지 못하는 유령 행" 생성을 원천 차단합니다. 향후 레거시 클라이언트가 `user_id`만 넣어야 한다면 PK를 UNIQUE로 내려야 하는데, 그건 **canonical 계약 위반**이므로 별도 승인 사항입니다.

---

## 6. 예상 스키마 (패치 + 081201 적용 후)

`public.notification_preferences`

| 컬럼 | 타입 | NULL | 기본값 | 출처 |
|---|---|---|---|---|
| `member_id` | uuid | **NO** | – | root PK, `references profiles(id) on delete cascade` |
| `enabled_types` | text[] | NO | 12개 push 타입 배열 | root |
| `app_enabled` | boolean | NO | true | root |
| `push_enabled` | boolean | NO | false | root |
| `updated_at` | timestamptz | NO | – | root |
| `user_id` | uuid | YES | – | **patch** |
| `payload` | jsonb | NO | `'{}'` | **patch** |
| `created_at` | timestamptz | NO | `now()` | **patch** |

| 객체 | 정의 | 출처 |
|---|---|---|
| PK | `notification_preferences_pkey (member_id)` | root |
| UNIQUE | `notification_preferences_user_id_key (user_id)` **비부분** | **patch** |
| FK | `notification_preferences_user_id_fkey → auth.users(id) on delete cascade` | patch(가능 시) |
| RLS | ENABLED | root |
| 정책 1 | `notification_preferences_own` FOR ALL USING `auth.uid() = member_id` | root |
| 정책 2 | `notification_preferences select own` FOR SELECT USING `auth.uid() = user_id` | 081201 |
| ACL | 081201이 `revoke all from anon, authenticated` → **service_role 전용** | 081201 |

예상 행: **0행**(QA 신규). 패치는 DML 0.

---

## 7. 전체 적용 순서 (빈 QA DB) 및 트랜잭션 위험

```
[E2-0] QA DB 준비(빈 스키마, auth 스키마 존재)
[E2-1] root 8개   ← 구간 전체를 하나의 트랜잭션으로 감싸 적용 권장
           0714, 0715, 0716_backup, 0716_notifications, 0716_full_schema,
           0717_audit_trigger, 0717_fix, 0823_device_trust
        (20260813000000_signal = 제외)
[E2-2] qa_pre_01 패치 (본 문서 §5)
[E2-3] api 34개, 파일명 오름차순
           080201 → 080202 → 080203 → 080301 → 080501 → 080502(권한) →
           080502(safety) → 080503 → 080504 → 080505 → 080506 → 080801 →
           081201 → 081501 → 081502 → 081701 → 081801 → 081802 →
           082701 → 082702 → 082703 → 082704 → 082705 → 082901 →
           092501 → 092502 → 092503 → 092801 → 100601 → 100801 →
           100901 → 101001 → 101201 → 101701
[E2-4] 검증 쿼리(테이블 51, RLS 49, 정책 88, PK/UK/FK 확인)
```

### 트랜잭션 위험 (파일별)

| 구분 | 파일 수 | 상태 | 위험/대응 |
|---|---|---|---|
| root 파일 | 8 (+1 제외) | `begin/commit` **없음** | 문장별 autocommit → **부분 적용 위험**. `psql --single-transaction -f` 또는 구간 전체를 `BEGIN…COMMIT`으로 감싸 적용 |
| api 파일 | 34 | 전부 `begin/commit` | 파일 단위 원자적. 실패 시 해당 파일만 롤백 → 재실행 전 원인 확인 |
| 특이 1 | `2026081701` | `insert … select` 복사 | QA 빈 테이블 → 0행. 원본 테이블(`trade_exchange_connections`)이 먼저 존재해야 함(080301 이후) ✔ |
| 특이 2 | `2026082705` | `update … set symbol`, `alter column set not null` | QA 0행이라 안전. 운영형 데이터가 있으면 실패 가능 |
| 특이 3 | `2026081502` | 테이블 없으면 `raise exception` | 081201/081501 이후 실행이므로 ✔ |
| 특이 4 | `2026081802` | `member_id`·`enabled_types` 사전 검사 | root 이후 ✔, 패치 이후에도 ✔ |
| 특이 5 | `2026100901/101001` | 동적 SQL(`format/execute`) | `to_regclass` 가드 있음 ✔ |
| 특이 6 | `2026101201` | 105문장/29KB, 최대 파일 | 트랜잭션 내 실행, 실패 시 전체 롤백 |
| 특이 7 | `2026081201` | B1 | **패치 선행 필수** |

---

## 8. 테스트 결과

### 8-1. 정적 검사 (`/root/qa-staging/migrations/validate_patch.py`) — 23/23 PASS
핵심 항목: 괄호/달러쿼트 균형, 단일 트랜잭션·`commit` 최종, 파괴적 구문 0(`drop/truncate/delete/update/insert`), 멱등 가드 3종, **부분 인덱스 미생성 + 존재 시 예외**, 검증 블록이 비부분 인덱스 요구, 대상 테이블 한정, 운영 식별자 0, `member_id` PK 보존, 추가 컬럼이 정확히 `user_id/payload/created_at`, canonical 컬럼 미삭제.

### 8-2. 격리 계약 테스트 (`/tmp/r84-contract-test.mjs`, 실제 소스 번들) — 8/8 PASS
T1/T1b/T2/T3/T4 (표 §4). Telegram 병합 함수는 **실제 모듈을 esbuild로 번들해 호출**, push 필터식과 상수는 **실제 소스 파일에서 파싱**했습니다.

### 8-3. 미실시(환경 제약)
- Postgres 서버 부재로 **DDL 실제 실행 검증 불가** → E2 첫 단계에서 `BEGIN; <patch>; ROLLBACK;` 스모크 + `\d notification_preferences`로 확인 예정.

---

## 9. 대안 비교 (승인 판단용)

| 안 | 내용 | 장점 | 단점 |
|---|---|---|---|
| **A. 병합 패치 + 081201 포함** (사용자 결정) | 본 문서 §5 + 43파일 | 마이그레이션 집합을 "그대로" 전부 적용 | 사용되지 않는 컬럼/정책 1개 추가, `notification_preferences` ACL이 service_role 전용으로 좁혀짐 |
| **B. 081201 제외** (실측 근거) | 42파일, 패치 불필요 | 추가 스키마 0, ACL 변화 0 | 081201이 만드는 객체는 **081501이 동일하게 생성**(테이블 4종+인덱스 3종), 정책은 **081502가 전부 교체**하므로 손실 없음 |
| C. A + 081201 제외 | 패치만 적용 | – | 패치가 무의미(중복) |

> 검증 결과상 **B가 가장 단순·무해**입니다. 다만 "원본 마이그레이션 집합을 그대로 적용"이라는 요구에는 A가 부합합니다. 두 안 모두 **기존 파일 수정 0**.

---

## 10. 보호 상태

HEAD `1c9124231` · test.mjs `41502071bb5a34d5` · cron `42/d4fb761517bd` · PM2 **26/26**(restart 60) · BTC Grid **4022323** · /opt 번들 `2026-11-30 09:27:22` · health 200 · 운영 `.env` 무변경 · **QA DB 접속 0** · 마이그레이션 실행 0 · 기존 마이그레이션 파일 수정 0 · 패치 적용 0.
신규 파일(모두 저장소 밖 또는 문서): `qa_pre_01_notification_preferences_compat.sql`, `validate_patch.py`, 본 문서.
