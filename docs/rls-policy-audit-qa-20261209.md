# RLS 정책 정의 검증 — QA 격리 프로젝트 (2026-12-09)

- 대상: Supabase 프로젝트 `ehbwizzrhrbpmttfxbfg` (**seungjae-qa-isolated**, ap-southeast-1)
- 방법: Management API(`/v1/projects/{ref}/database/query`)로 `pg_tables`·`pg_policies` **읽기 전용 조회**
- 중요: 이 프로젝트는 **QA 격리용**이며, 앱 운영 설정(`stock-analyzer/.env`)이 가리키는
  `bawcbkoyovbeajkrnduq` 와 **다른 프로젝트**다. 운영 RLS는 이 계정 권한 밖이라 **미검증**으로 남긴다.

## 1. 결과

| 항목 | 값 |
|---|---|
| public 테이블 수 | 51 |
| RLS 켜진 테이블 | **51 / 51 (100%)** |
| 정책 수 | 136 |
| `qual/with_check = true` (무조건 허용) 정책 | **0건** |
| SELECT 정책 중 `auth.uid()` 미사용 | 4건 — 전부 **admin 전용**(`is_admin()` 또는 `current_membership_level()='admin'`) |
| RLS ON + 정책 0개(차단형) | 14개 테이블 — 서버키 전용 설계 |

### 정책 패턴(핵심 테이블)
| 테이블 | 정책 | 조건 |
|---|---|---|
| `profiles` | members read own profile | `id = auth.uid()` |
| `profiles` | admins read profiles / phase8 admins select | `is_admin()` / `membership_level='admin'` |
| `paper_journal_entries` | select/insert/update/delete own | `auth.uid() = user_id` + 멤버십 등급 |
| `futures_positions` | member_investment_own | `auth.uid() = user_id` + 등급 |
| `crypto_spot_holdings` | member_investment_own | `auth.uid() = user_id` + 등급 |

### 차단형(정책 0개, 서버키 전용) 테이블
`account_readonly_credentials`, `credential_vault_entries`, `market_cache`,
`member_device_*`, `signal_events`, `signal_outcomes`, `strategy_performance_snapshots`,
`telegram_signal_followup_ledger`, `trade_live_budget_reservations`, `trade_system_controls`,
`watchlist_items`

## 2. 기능 실측(운영 프로젝트, 2026-12-09)
- 일반(associate) 계정 토큰: `profiles` **본인 1행**, 타인 id 직접 조회 **0행**
- 관리자 토큰: 10행(정책상 정상)
- 근거: `docs/rls-isolation-live-check-20261209.md`, 커밋 `eb7b036b4`

## 3. 결론
- QA 프로젝트 스키마 기준 **개인별 격리는 정책 정의·동작 모두 정상**.
- 운영 프로젝트(`bawcbkoyov…`)의 정책 정의는 **미확인**(다른 Supabase 계정 소유).
  동작 검증(1행/0행)은 운영 REST로 이미 확인했다.

## 4. 보안 처리
- PAT·DB 비밀번호는 파일/깃에 기록하지 않았다. 조회는 SELECT(pg_catalog)만 수행했고 데이터 변경 0건.
