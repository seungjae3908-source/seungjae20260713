# 2계정 격리·모의지갑 bootstrap 실검증 — QA 프로젝트 (2026-12-09)

- 대상: Supabase `ehbwizzrhrbpmttfxbfg` (**seungjae-qa-isolated**, ap-southeast-1)
- 계정: `qa-iso-a`, `qa-iso-b` (QA 전용, `status=approved`, `membership_level=regular`)
- 방법: 서비스 키로 시드 → 각 계정 JWT로 PostgREST 조회/수정/삽입 시도(RLS 경로). **운영 DB 무접촉.**

## 1. 결과

| # | 시나리오 | 결과 | 판정 |
|---|---|---|---|
| 1 | A가 자기 지갑 조회 | 1행 | 정상 |
| 2 | B가 무필터로 전체 지갑 조회 | **0행** | 격리 정상 |
| 3 | B가 A의 `user_id` 지정 조회 | **0행** | 격리 정상(IDOR 불가) |
| 4 | B가 A 지갑 **수정** 시도 | 200 / **0행 영향** | 쓰기 격리 정상 |
| 5 | B가 A 명의로 **삽입** 시도 | **403 `new row violates RLS policy` (42501)** | 쓰기 격리 정상 |
| 6 | B가 자기 지갑 조회 | 0행(데이터 없음) | 정상 |
| 7 | B가 `profiles` 무필터 조회 | 1행(본인) | 격리 정상 |

## 2. 부수 확인 — 등급 게이트

- `membership_level='associate'` 상태에서는 `paper_accounts/positions/orders` 조회가 **0행**(정책이 `regular`/`admin`만 허용).
- `regular`로 승격 후 정상 조회 → **등급 게이트가 실제로 동작**함을 확인.
- `current_membership_level()`은 `status='approved'` + `is_active=true`가 아니면 `pending`을 반환(정지/미승인 계정 자동 차단).

## 3. INSERT 정책 검사 (WITH CHECK)

`paper_accounts`, `paper_positions`, `paper_orders`, `paper_journal_entries` 의 INSERT 정책 모두
`with_check = (auth.uid() = user_id AND current_membership_level() IN ('regular','admin'))` — 정상.

## 4. 정리 상태
- QA 계정 2개와 A 지갑 1행은 QA 프로젝트에 남겨 재현 가능하게 유지(운영 아님).
- 실측에 쓴 JWT/키는 임시 파일에서 삭제. 운영 DB·보유종목 무접촉, 실주문 0건.

## 5. 결론
- **개인별(계정 간) 데이터 격리는 조회·수정·삽입 모두 차단됨**을 실측으로 확인.
- 남은 공백: **운영 프로젝트(`bawcbkoyov…`) 정책 정의**는 계정 권한 밖이라 미검증(동작은 이전 라운드에서 1행/0행으로 확인).
