# 개인별 데이터 격리(RLS) 실측 — 2026-12-09

- 목적: "개개인별로 작동" 요구 검증. 관리자 계정만으로는 증명 불가하여 **일반(non-admin) 계정 1개를 생성**해 실측.
- 방법: Supabase Auth 회원가입(앱 내부 이메일 규칙) → PostgREST `SELECT` 만 사용. 실주문·실쓰기 0건.

## 1. 실측 조건

| 항목 | 값 |
|---|---|
| 관리자 계정 | ScannerTest (`profiles.role = admin`) |
| 신규 일반 계정 | login_name `qa-isolation-bot` → `profiles.role = associate`, `status = pending` (자동 생성) |
| 비교 대상 | ScannerTest id `d9e3e12e…` |
| 쿼리 | `GET /rest/v1/profiles?...` (RLS 적용 경로) |

## 2. 결과

| 확인 | 결과 | 판정 |
|---|---|---|
| 관리자 토큰으로 `profiles` 조회 | **10행** (본인 1 + 타 계정 9: admin/associate/full) | 정상 — admin은 `is_admin()` 정책으로 전체 조회 허용 |
| 일반 계정 토큰으로 `profiles` 무필터 조회 | **1행 (본인만)** | **격리 정상** |
| 일반 계정으로 타인 id(`d9e3e12e…`) 직접 조회 | **0행** | **격리 정상 (IDOR 불가)** |
| 일반 계정으로 본인 id 조회 | **1행** | 정상 |
| `member_watchlist_items` (일반 계정) | 0행 | 정상 — 사용자 정책 없음(서버키 전용 설계) |
| `trade_orders` / `paper_positions` / `paper_orders` / `paper_journal_entries` | 0행 | 데이터 없음(위반 증거 없음) |

## 3. 결론

- **행 단위 격리는 동작한다**: 일반 계정은 본인 행 1개만 보이고, 타인 id를 직접 지정해도 0행.
- 관리자 전체 조회는 정책(`is_admin()`)에 따른 의도된 동작이며 누수가 아니다.
- 남은 공백(정직 기록): `pg_policies`(정책 정의 자체)는 SQL 접속이 필요하나 DB 직결 호스트가 **IPv6 전용**이고 이 서버에 IPv6가 없어 조회하지 못했다. 정책 "정의"는 미확인, "동작"은 실측 확인.

## 4. 생성한 테스트 계정

- `qa-isolation-bot` (role=associate, status=pending) — 앱 승인 전이므로 실사용 불가 상태.
- 정리(비활성화)는 대표 승인 후 진행한다. (삭제는 service_role 키 필요 — 미보유)
- 비밀번호·토큰은 파일/로그/깃에 기록하지 않았고, 실측 후 임시 토큰 파일을 삭제했다.

## 5. 실거래(2번) 상태

- `pm2 env 7`: 거래소 키 0건, `TRADING_CREDENTIAL_MASTER_KEY` 0건 → 최소수량 주문도 생성 불가(`CREDENTIAL_VAULT` 미충족).
- 실거래 플래그 6종 false 유지. 실주문 0건.
