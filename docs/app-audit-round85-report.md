# ROUND 85 — D6 수정 · 운영 배포 · 운영 DB 실측 (A등급 자율 개발)

- 시각: 2026-12-05 16:37~17:0x KST
- 성격: **코드 수정 + 운영 빌드 + 운영 배포 + 운영 DB 읽기 실측**
- 실거래/잠금 관련 변경: **0건** (executionAuthority=NONE, liveTrading=false 유지)

---

## A. 이번 라운드에 실제로 바뀐 것

| 구분 | 내용 |
|---|---|
| 신규 파일 | `api-server/src/services/notification-types-merge.ts` (58줄, 순수 병합 모듈) |
| 수정 파일 | `api-server/src/routes/push.ts` (PUT /notifications/preferences: 기존 행 선조회 후 병합) |
| 신규 테스트 | `api-server/src/services/notification-types-merge.test.ts` (8 케이스, 8/8 PASS) |
| 테스트 등록 | `api-server/test.mjs` ungroupedSafe 에 1건 등록(테스트 인프라 변경) |
| 운영 반영 | `/opt/stock-app/api-server/src/{routes/push.ts,services/notification-types-merge.ts}` 동일 파일 복사 후 `node build.mjs` |
| 운영 배포 | `pm2 restart stock-app` (stock-app 단일 앱만) · 이전 번들 백업 후 재시작 |
| 백업 | `dist/index.mjs.bak.round85-20261205-164545`, `src/routes/push.ts.bak.round85-20261205-164545` |

운영 트리(`/opt/stock-app`)는 워크스페이스와 소스가 232개 파일만큼 다르다(BTC Grid 등 운영 전용 기능 포함).
따라서 **워크스페이스 전체를 배포하지 않고, 변경 2파일만 외과적으로 반영**했다. 워크스페이스의 기존 미커밋 변경은 건드리지 않았다.

## B. 결함 D6 — 원인과 수정

`notification_preferences.enabled_types` 배열 하나에 푸시 알림 타입 12개와 텔레그램 설정(마커 `telegram_preferences_v1` + 이벤트 키 12개)이 함께 저장된다.
기존 `PUT /api/notifications/preferences` 는 배열을 `DEFAULT_NOTIFICATION_TYPES` 만으로 **통째 교체** → 마커 소실 → 읽기 측 `notificationPreferencesFromEnabledTypes()` 가 마커 부재 시 **전부 true 기본값** 반환 → 사용자가 끈 알림이 되살아난다.

수정 후 흐름:
1. 기존 행을 먼저 읽는다(실패 시 500 `NOTIFICATION_PREFERENCES_READ_FAILED` — 조용한 파괴 금지, fail-closed).
2. 클라이언트가 보낸 푸시 타입은 그대로 권위를 갖는다(체크 해제 = 삭제).
3. 기존 배열에서 **푸시 allowlist 밖 항목**(텔레그램 마커·이벤트 키·향후 추가 키)은 순서 유지 + 중복 제거로 승계한다.

## C. 검증 결과

| 검증 | 결과 |
|---|---|
| 신규 단위·계약 테스트 | **8/8 PASS** (마커 보존, 사용자 지정 유지, 푸시 타입 권위, 멱등성, 손상 입력, 미지 키 보존, 라우트 계약) |
| TypeScript | `tsc --noEmit` **exit 0** |
| 텔레그램 회귀 그룹 | `node test.mjs telegram` → **198/198 PASS** |
| **운영 실데이터 병합 검증** | 운영 DB의 실제 26항목 행으로 병합 → 26항목 유지, 마커 유지, 텔레그램 키 12/12 유지, 푸시 타입 12/12 유지, **설정 객체 완전 동일(true)** |
| 운영 빌드 | `dist/index.mjs` 4,339,878 → 4,341,139 B, `NOTIFICATION_PREFERENCES_READ_FAILED`·마커 문자열 포함 확인 |
| 운영 헬스 | `/healthz` 200 · `/api/health` 200 |
| 인증 경계 | 무인증 `/api/notifications/preferences` **401** 유지 |
| PM2 | **26/26 online**, stock-app pid 363576 restart 61(이번 재시작 반영), BTC Grid pid **4022323** 생존 |
| 워커 게이트 | 로그에서 member-auto-trading/user-telegram/telegram-intelligence 워커 **disabled** 확인(활성화 게이트 유지) |

## D. 운영 DB 실측 (읽기 전용, PostgREST service key)

- 운영 테이블 **43개**, 그중 **33개에 실제 데이터** 존재(빈 테이블 10개).
- `notification_preferences` 실제 컬럼: `member_id, enabled_types, app_enabled, push_enabled, updated_at`
  → **user_id/payload 컬럼은 운영에 존재하지 않는다**. B1에서 정리한 "canonical = member_id" 판정이 운영 실측으로 확정됨.
- 텔레그램 마커를 가진 행 **1건**(26항목 = 푸시 12 + 마커 + 텔레gram 12). 이 행이 D6의 실제 피해 대상이었다.
- 데이터 규모 상위: `market_cache` 2,225 · `notification_history` 928 · `futures_signals` 838 · `paper_journal_entries` 219 · `GridOrder` 141 · `trade_order_events` 65 · `user_execution_events` 51 · `trade_order_plans` 23 · `trade_orders` 22.
- **미사용(0행)**: `paper_accounts`·`paper_orders`·`paper_positions`·`paper_fills`·`trade_order_legs`·`trade_protection_orders`·`push_subscriptions`·`futures_capital_events`·`trade_live_budget_reservations`·`member_watchlist_items`
  → 페이퍼 트레이딩은 `paper_journal_entries`(219) 경로만 실제 사용 중이고 정규화 테이블 미러는 한 번도 쓰이지 않았다. → **P1 조사 항목 신규 등록(P1-7)**.

## E. 정정 사항

| 기존 기록 | 정정 |
|---|---|
| "D3 `/opt` 번들이 소스보다 오래됨" | `/opt` 소스 중 `dist` 보다 새로운 파일 **0개**. 번들은 소스와 동기 상태였다. D3은 FE 빌드(`latestCandleByTime`) 측 이슈로 한정. |
| "D1 고아 산출물" | 영향 없음 유지. |
| 13기능 표의 paper_* 테이블 가정 | 실제 운영 테이블명은 `paper_accounts/paper_orders/paper_positions/paper_fills/paper_journal_entries`. |

## F. 남은 차단 (변경 없음)

- **인증 E2E**: 운영 Supabase 프로젝트에 QA 세션을 만들려면 (a) QA DB(비밀번호 미보유) 또는 (b) 운영 프로젝트에 테스트 계정 생성이 필요. (b)는 사용자 데이터 영역이라 **별도 승인 대상으로 남긴다**(이번 라운드 미실행).
- QA DB 마이그레이션: QA 프로젝트 DB 비밀번호 미보유 → Supabase 대시보드에서 connection string 확보 필요.

## G. 보호 상태 (작업 전 = 작업 후)

| 항목 | 전 | 후 |
|---|---|---|
| HEAD | `1c9124231` | `1c9124231` (커밋은 별도, 미push) |
| cron | 42줄 / `d4fb761517bd` | 동일 |
| PM2 | 26/26 | 26/26 (stock-app만 재시작) |
| BTC Grid | 4022323 | **4022323** |
| health | 200/200 | 200/200 |
| /opt 번들 | 4,339,878B (11-30) | 4,341,139B (**의도된 배포**) |
| run-research-loop.js | `a68fe0574353ac3d` 미커밋 유지 | 동일 |
| 실거래 잠금 | executionAuthority=NONE | **동일** |

## H. 신규 안전 발견 — 운영 PM2 환경의 실주문 플래그

재시작 후 실행 프로세스 환경을 확인한 결과(값은 비밀 아님):

| 키 | 실행 프로세스 | `/root/.pm2/dump.pm2` (12-01 저장) | 판정 |
|---|---|---|---|
| `REAL_ORDER_ENABLED` | **true** | **true** | **라운드 이전부터 true** (내가 바꾼 값 아님, 재시작은 env 보존) |
| `PRIVATE_TRADING_API_ALLOWED` | **true** | **true** | 위와 동일 |
| `LIVE_TRADING` | false | false | 유지 |
| `FUTURES_LIVE_EXECUTION_AUTHORITY` | NONE | NONE | 유지 |
| `executionAuthority` | 미설정 | 미설정 | 유지 |

- 이번 라운드의 `pm2 restart stock-app` 은 `--update-env` 없이 수행 → 덤프와 실행 환경이 **완전히 일치**함을 확인.
- 즉 `REAL_ORDER_ENABLED=true` 는 **기존 운영 설정**이며, 이번 임무 §3이 요구하는 `REAL_ORDER_ENABLED=false` 와 **불일치**한다.
- 실거래를 활성화하지 않았고 잠금을 해제하지도 않았다. 다만 이 플래그를 끄는 것은 운영 자동매매 동작을 바꾸는 결정이므로 **단독으로 뒤집지 않고 P0-SAFETY 항목으로 등록**한다(사용자 확인 후 1줄 변경 + 재시작으로 처리 가능).
