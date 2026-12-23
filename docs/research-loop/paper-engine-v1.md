# 모의매매 상시 엔진 (paper-engine v1)

대표 결정 2026-12-13. 승인 내용: **모의매매는 배포·재기동과 무관하게 24시간 돌고, 상태는 DB에서 복원한다.**
회차(작동~종료) 경계는 대표의 작동/종료 버튼으로만 생긴다. 단, **전략·체결 로직이 바뀐 배포는 새 회차로 끊는다.**

## 1. 지금 문제(실측)

- 배포마다 `ops/finalize-paper-forward-post-deploy.sh` 를 돌려 고정 릴리스 재물질화·identity 컷오버·
  publisher 재바인딩·스냅샷 재발행·스케줄 1회 실행을 **수동으로** 다시 맞춰야 한다.
- 이 절차를 빠뜨리면 `PAPER_STATE_SNAPSHOT_MISSING` 로 모의 상태가 끊긴다.
- 즉 모의 상태가 "배포 절차의 부산물"이다. 회차가 배포마다 끊기면 승격 게이트(모의 100건·14일)는
  영원히 채워지지 않는다.

## 2. 목표 구조(3종 세트)

| 구성 | 역할 | 실패 시 |
|---|---|---|
| 상태 SSOT (DB, `ops/sql/paper-engine-v1.sql`) | 잔고·포지션·회차·lease·heartbeat | 프로세스가 죽어도 남는다 |
| `paper-engine` (별도 pm2 프로세스) | cron 아님. 무한 루프. 시장 캘린더 게이트 | lease 만료 후 재획득 |
| API | `GET /api/paper/runtime`(조회) · `POST /api/paper/session/start|stop` · `POST /api/paper/tick`(점검) | 조회는 실패해도 값을 지어내지 않는다 |

배포는 **코드만 교체**한다. `finalize` 스크립트 의존은 제거하고, 배포 후 health 에서
`마지막 tick < 2 × 주기` 만 확인한다.

## 3. 시장별 tick 주기(시장에 맞게)

| 시장 | tick | 주문·기록 |
|---|---|---|
| CRYPTO_SPOT / CRYPTO_FUTURES | 60초 | 24시간 |
| KR | 60초(장중), 5분(장외) | 09:00–15:30 KST만 |
| US | 60초(장중), 5분(장외) | 22:30–05:00 KST(서머타임 반영)만 |

휴장일·반휴일은 캘린더로 차단한다. "항상 돌지만, 주문·기록은 그 시장 시간에만".

## 4. 중복·유실 방지

- **lease**: tick 시작 시 `lease_owner`/`lease_expires_at`(3분) 획득. 만료 전 다른 인스턴스는 대기.
- **멱등 키**: `member:market:ticker:candleAt:side` (`paper_fills.idempotency_key` unique).
- **heartbeat**: 5초마다 `paper_engine_health` 갱신. `마지막 tick > 2 × 주기`면 '엔진 정지'.
- **비용**: 모든 체결에 수수료·세금·슬리피지(승인된 비용표) 기록. 없으면 승격 근거가 무효.

## 5. 회차 유지 정책(대표 확정)

- 배포·재기동: **회차 유지**. `paper_runtime_state.session_id` 를 건드리지 않는다.
- 전략 로직·체결 경로 파일이 바뀐 배포: **새 회차**.
  판정은 배포 시 바뀐 경로로 자동 처리한다(예: `paper-*/`, `strategy-*`, 체결 실행 경로).
- 종료 사유는 `USER_STOP` / `STRATEGY_CHANGED` / `EMERGENCY_STOP` 3개만 허용.

## 6. 구현 순서

1. 스키마 적용(백업 후) — `ops/sql/paper-engine-v1.sql`
2. `paper-engine` 워커: DB 복원 → 캘린더 게이트 → tick → lease/heartbeat/멱등
3. API 3종 추가(읽기/시작·종료/수동 tick) — 모두 실주문 경로 없음
4. 배포 파이프라인에서 finalize 의존 제거 + health 에 tick 신선도 검사 추가
5. 24시간 관측: tick 누락 0 · 재기동 후 회차 유지 · 중복 주문 0 확인

## 7. 되돌리기(롤백)

- 워커 중지(`pm2 stop paper-engine`) → 기존 `finalize` 절차로 복귀.
- 스키마는 `drop table` 없이 두고 읽기만 중단한다(기록 보존).
- 어떤 단계에서도 실거래 스위치·arm 파일과 무관하다(모의 전용).
