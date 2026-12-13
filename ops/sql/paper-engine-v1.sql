-- 모의매매 상시 엔진(paper-engine v1) 상태 저장소
-- 대표 결정(2026-12-13): 모의매매는 배포·재기동과 무관하게 24시간 돌고, 상태는 DB에서 복원한다.
-- 회차(작동~종료) 경계는 대표의 작동/종료 버튼으로만 생긴다. 단, 전략·체결 로직이 바뀐 배포는 새 회차로 끊는다.
--
-- 원칙
-- - 실주문과 완전히 분리한다. 이 스키마에는 주문 전송 권한이 없다.
-- - 값이 없으면 NULL 로 둔다(0으로 지어내지 않는다).
-- - 모든 시각은 timestamptz(UTC). 화면에서 KST 로 변환한다.

create table if not exists public.paper_runtime_state (
  member_id            uuid        not null,
  market               text        not null check (market in ('KR', 'US', 'CRYPTO_SPOT', 'CRYPTO_FUTURES')),
  session_id           uuid        null references public.paper_sessions (id) on delete set null,
  balance_krw          numeric(20, 2) null,
  open_positions       jsonb       not null default '[]'::jsonb,
  last_candle_at       timestamptz null,
  last_tick_at         timestamptz null,
  last_error_code      text        null,
  lease_owner          text        null,
  lease_expires_at     timestamptz null,
  updated_at           timestamptz not null default now(),
  primary key (member_id, market)
);

comment on column public.paper_runtime_state.session_id is
  '현재 회차. null 이면 회차 없음(정지 상태). 배포·재기동은 이 값을 바꾸지 않는다.';
comment on column public.paper_runtime_state.lease_owner is
  'tick 을 수행 중인 엔진 인스턴스 id. lease 만료 전에는 다른 인스턴스가 tick 을 잡지 않는다(중복 주문 방지).';

create table if not exists public.paper_sessions (
  id                uuid        primary key default gen_random_uuid(),
  member_id         uuid        not null,
  market            text        not null check (market in ('KR', 'US', 'CRYPTO_SPOT', 'CRYPTO_FUTURES')),
  strategy_id       text        null,
  started_at        timestamptz not null default now(),
  ended_at          timestamptz null,
  end_reason        text        null check (end_reason in ('USER_STOP', 'STRATEGY_CHANGED', 'EMERGENCY_STOP')),
  start_deploy_sha  text        null,
  end_deploy_sha    text        null,
  initial_capital_krw numeric(20, 2) null,
  created_at        timestamptz not null default now()
);

create index if not exists paper_sessions_member_market_idx
  on public.paper_sessions (member_id, market, started_at desc);

-- 체결·판단 기록은 append-only. 수정·삭제 대신 새 행을 쌓는다(승격 심사의 근거).
create table if not exists public.paper_fills (
  id             bigserial   primary key,
  session_id     uuid        not null references public.paper_sessions (id) on delete cascade,
  member_id      uuid        not null,
  market         text        not null,
  ticker         text        not null,
  side           text        not null check (side in ('BUY', 'SELL')),
  quantity       numeric(28, 10) not null,
  price          numeric(20, 2)  not null,
  fee_krw        numeric(20, 2)  null,
  tax_krw        numeric(20, 2)  null,
  slippage_krw   numeric(20, 2)  null,
  candle_at      timestamptz null,
  idempotency_key text       not null,
  reason         jsonb       not null default '{}'::jsonb,
  created_at     timestamptz not null default now(),
  unique (idempotency_key)
);

comment on column public.paper_fills.idempotency_key is
  'member:market:ticker:candleAt:side — 같은 봉에서 두 번 진입/청산하지 못하게 하는 키.';

create index if not exists paper_fills_session_idx
  on public.paper_fills (session_id, created_at);

-- 엔진 heartbeat. 마지막 tick 이 주기의 2배를 넘으면 화면·경보에서 '엔진 정지'로 표시한다.
create table if not exists public.paper_engine_health (
  engine_id      text        primary key,
  host           text        null,
  last_beat_at   timestamptz not null default now(),
  last_tick_at   timestamptz null,
  tick_count     bigint      not null default 0,
  skipped_markets jsonb      not null default '{}'::jsonb,
  updated_at     timestamptz not null default now()
);
