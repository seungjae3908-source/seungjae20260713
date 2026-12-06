# 라운드 63 보고 — 첫 개발 착수: "설정 누락" 화면을 실행 가능한 안내로 개선

## 1. 무엇을 개발했나 (비보호 영역)
`/account`(거래소 계정 연결·로그인 화면)의 "계정 저장소 설정이 필요합니다" 카드는 **무엇이 없는지 알려주지 않고**, 사용자가 취할 행동도 없었다.
이를 **실행 가능한 진단 안내**로 바꿨다.

변경 파일 (3개, 총 +41 / -6)
| 파일 | 변경 | 이유 |
|---|---|---|
| `stock-analyzer/src/lib/supabase-env-requirements.ts` (신규, 17줄) | 필수 env **키 이름**만 다루는 순수 모듈 + `missingSupabaseEnvKeys(env)` | 화면·테스트에서 값 노출 없이 누락 여부만 계산하기 위해 |
| `stock-analyzer/src/lib/supabase.ts` | `missingSupabaseEnv`(키 이름 배열) export | 기존 `isSupabaseConfigured` 옆에 진단 정보 추가(값 접근 없음) |
| `stock-analyzer/src/pages/account.tsx` | 설정 누락 카드를 `data-testid="account-storage-not-configured"` 섹션으로 교체, 누락 키 목록 + "설정 반영 후 새로 고침" 버튼 | 관리자/운영자가 무엇을 설정해야 하는지 화면에서 바로 알 수 있게 함 |

보안 원칙: **키 이름만 표시, 값은 절대 표시하지 않음**(JWT 형태 노출 금지 assertion 포함).

## 2. 검증 (실행 결과)
| 검증 | 결과 |
|---|---|
| 신규 단위 테스트 `src/lib/account-storage-config-notice.test.ts` | **5/5 통과** (빈 값/공백/누락 판정, 값 비노출, 화면 계약) |
| FE 전체 스위트 `node --test src/lib/*.test.ts` | **422 실행 / 420 통과 / 2 실패**(기존 `BLOCKED_TEST_INFRA` 2건 그대로) |
| `tsc --noEmit` (stock-analyzer) | **0 오류** |
| E2E 프로덕션 유사 모드 — "설정 누락을 정직하게 표시" | **통과** (누락 키 이름 `VITE_SUPABASE_URL` 표시, 새로 고침 버튼 존재, JWT 패턴 미노출) |
| E2E mock 모드 `feature-route-gate` 전체 | **24 통과 / 1 skip(BLOCKED)** |
| E2E `api-observability` (11개 라우트 × 2개 모드) | `/api` 호출 0 · 쓰기 0 · 5xx 0 · pageerror 0 |
| E2E `market-observability` (4개 시장 진입점) | 4/4 통과 — 무인증에서 전부 계정 화면으로 폴백, 실데이터성 수치 0 |

### 플레이크 1건 수정
첫 라우트가 Vite 콜드 컴파일로 스켈레톤에 머무는 동안 게이트 문자열을 한 번만 읽어 실패하던 문제 → **게이트/빈 상태가 나타날 때까지 폴링(40초)** 으로 바꿔 재실행 24/24 통과.

## 3. 4개 시장 진입점 실측 결과
| 시장 | 라우트 | 무인증 표시 | 판정 |
|---|---|---|---|
| KR_STOCK | /stock-info | 계정 화면 폴백("계정 저장소 설정이 필요합니다") | 화면 데이터 검증 BLOCKED |
| US_STOCK | /market-overview | 동일 | BLOCKED |
| CRYPTO_SPOT | /crypto | 동일 | BLOCKED |
| CRYPTO_FUTURES | /crypto?market=futures | 동일 | BLOCKED |
→ 시장별 거래시간·수수료·틱·펀딩·롱숏 표시 검증은 **인증 세션 필요**.

## 4. 보호 무결성 / 큐 (변경 없음)
- 브랜치 `agent/research-ui-markets-20261202`, HEAD `1c9124231`
- 보호 매니페스트 40개 중 39 일치(차이 1 = `run-research-loop.js`, 선행)
- 보호 경로 미커밋 6건 모두 mtime 2026-11-30~12-01 (이번 세션 미접촉)
- cron 42줄 `d4fb7615…`, PM2 26/26, health 200/200, BTC Grid 4022323, 안전 플래그 전부 비활성
- 큐 `82 / OPEN 11 / DONE 63 / BLOCKED 8`, sha `c1f5efd3a17c…` **미변경**

## 5. 정직한 한계
- 이번 개발은 **설정/안내 화면 1건**이며, 13개 기능의 데이터 화면 검증(PASS)과는 무관하다.
- 130개 필수 항목 중 검증 통과는 여전히 **18개(13.8%)**. 인증 계정·실제 Supabase 주입 승인 없이는 늘릴 수 없다.
- `BLOCKED_TEST_INFRA` 2건(api-server 교차 import)은 변동 없음.

## 6. 다음 자동 선택
1. 무인증으로 검증 가능한 잔여 화면(설정/알림/설치 등 공개 라우트)의 정직성 점검 및 개선.
2. 인증 승인 시 즉시 실행할 절차 유지(`authenticated-gate.spec.ts`, READONLY_GATE_STORAGE_STATE 0600).
3. api-server 테스트 러너 공백은 승인 요청 문서로만 남김(대량 변경 금지).
