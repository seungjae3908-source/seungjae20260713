# Bottom Hunter ULTIMATE 2.0 — 4시장 신호검색 · 시장별 Telegram 발송 · 일일 성과 추적 명세

관찰·알림·집계 전용. 주문·취소·정정·이체·출금 경로 없음(`executionAuthority=NONE`).
LIVE_TRADING=false, AUTO_TRADING=false, REAL_ORDER_ENABLED=false, PRIVATE_TRADING_API_ALLOWED=false 불변.

구현 기준: `feat/bottom-hunter-s1` (PR #2083) 위에 추가. S1.0(스캔·후보카드·`/hunter` 화면)은 그대로 보존한다.

---

## 1. P0 조사 결과 (기존 구현 조사에서 확인한 사항)

| # | 항목 | 조사 결과 | 처리 |
|---|---|---|---|
| 1 | Telegram 시장 방 매핑 | `telegram-market-room.service.ts` 에 4개 전용 방(KR/US/SPOT/FUTURES) + 6방 격리 검증이 이미 존재. 격리 실패(중복 chat_id) 시 `null` 반환 | 재사용. 새 Bot/방 생성 없음. `allowLegacyFallback` 미사용(공용 방 fallback 금지) |
| 2 | Telegram 중복 억제 | `telegram-notification.service.ts` 의 중복/쿨다운은 프로세스 메모리 한정 → 재시작 시 소실 | 영구 dedupe 를 원장(`deliveries.jsonl` 의 `dedupe_key` + `DELIVERED`/`OUTCOME_UNCONFIRMED`)으로 구현. 기존 서비스는 전송 계층으로만 사용 |
| 3 | 프로덕션 방 설정 | pm2 프로세스 environ 에 6개 방 ID·Bot 토큰이 서로 다르게 설정됨. `/opt/stock-app/api-server/.env`(chattr +i)에는 일부만 존재 → 별도 실행 스크립트에서 프로세스 ENV 를 상속하지 않으면 `NOT_CONFIGURED` 가 될 수 있음 | `laneRoomStatus()` 로 방별 configured/isolationOk 를 노출. 임의 chat_id 대체 없음. 배포·기동 시 프로세스 ENV 확인 필요 |
| 4 | 상태 전이 기록 | `scan-service.ts` 는 이미 `transitions.jsonl` 을 남기지만 이번 스캔의 전이 목록을 반환하지 않았음 | `LaneScanOutput.transitions` 추가(ABSENT→NONE 잡음 제외) |
| 5 | 신호 원장 부재 | 발송 신호의 영구 기록·이후 가격 추적·일일 보고서·스케줄러·실행 잠금이 없었음 | 신규 모듈 5종(원장·발송·평가·보고서·사이클/스케줄러) 구현 |
| 6 | 목표 수익률 설정 | 승인된 목표 수익률 설정이 없음 | `TARGET_CONFIG_STATUS='NOT_REGISTERED_AWAITING_APPROVAL'`, `target_hit=null`, 보고서에 `NOT_AVAILABLE` 명시(임의 기준 발표 금지) |
| 7 | FUTURES 방향 근거 | OI/CVD/펀딩/Taker Flow 미연결 → 방향 판정 근거 없음 | `direction='UNSPECIFIED'`, 메시지에 "방향 미확정 (LONG/SHORT 판정 근거 없음)" 고정. 적중률 분모에서 제외하지 않고 `not_judgable` 로 별도 표시 |
| 8 | KR/US 휴장일 | `market-trading-calendar.ts` 에 KRX(큐레이션 2025–2026)·NYSE(규칙 2024–2030) 달력 존재 | 스케줄러 스캔 주기 판정에 재사용(KR=Asia/Seoul, US=America/New_York, SPOT/FUTURES=24시간·UTC 보고서) |
| 9 | 동시 실행·손상 | 파일 잠금 없음. jsonl 부분 손상 시 파싱 실패 처리 없음 | `cycle.lock` O_EXCL 잠금(+stale 회수), `readJsonl` 손상 라인 건너뛰기 + `corruptLines` 계수 |
| 10 | CI 실패(PR #2083) | 아래 7절 참조 — 모두 기존 베이스라인 원인 | 이번 변경과 무관함을 증거로 분리 기록. 우회·비활성화 하지 않음 |

---

## 2. 모듈 구성 (api-server/src/services/bottom-hunter/)

| 파일 | 역할 |
|---|---|
| `signal-ledger.ts` | 신호 원장(append-only JSONL). `signals.jsonl`, `deliveries.jsonl`, `signal-events.jsonl`, `evaluations.jsonl`, `reports.jsonl`, `scheduler-runs.jsonl`. `signal_id = market:symbol:barTime:signalType` (중복 무시), `directionForLane`(FUTURES=UNSPECIFIED), `buildInvalidationRule`(3후보 최댓값), `buildSignalRecord`(확정/UNKNOWN/결측 근거 + 그룹별 T/F/U 전체 보존) |
| `telegram-market.ts` | 시장별 전용 방 발송. `deliverSignal`/`deliverExitAnnouncement`, 영구 dedupe(`bottom-hunter:signal:{signal_id}`), dry-run 은 `DRY_RUN`(성공 위장 금지), `SKIPPED_DISABLED`/`NOT_CONFIGURED`/`FAILED`/`OUTCOME_UNCONFIRMED` 구분, 시장별 메시지 형식, 면책 문구 |
| `performance.ts` | 확정봉 기반 1D/3D/7D/14D/30D 평가(`evaluateHorizon`), 상태 분리(EVALUATED/NOT_DUE/IN_PROGRESS/DATA_MISSING/DELISTED), `runOutcomeEvaluation`, `summarizePerformance`(적중률=성공/(성공+실패)), `summarizeConversions`(EARLY→CONFIRM, CONFIRM 이후 무효화) |
| `daily-report.ts` | 시장 시간대(KR Asia/Seoul, US America/New_York, SPOT/FUTURES UTC) 날짜 범위, `dueReportDate`(KR 16:10 KST, US 17:00 ET, crypto 00:10 UTC → 전일), A/B/C/D 보고서, `sendDailyReport`(reports.jsonl idempotency) |
| `cycle-service.ts` | `runBottomHunterCycle`(scan/evaluate/report/full), `cycle.lock` 잠금·stale 회수, `retryFailedDeliveries`(FAILED 만, 최대 3회), `readSignalViews`(원장+발송+평가 결합) |
| `scheduler.ts` | 시장 세션·주기 판정(`laneSessionInfo`, `scanIntervalMsFor`), `schedulerTick`, `runSchedulerLoop`, `scheduler-state.json` |
| `router.ts` (확장) | `/signals /deliveries /performance /reports /reports/preview /reports/send /cycle /scheduler /telegram /overview` 추가 |
| `src/tools/bottom-hunter-scheduler.ts` + `scripts/bottom-hunter-scheduler.mjs` | CLI(`--once`, 상주 루프, 기본 dry-run, `--live` + ENV 플래그 모두 true 일 때만 실발송) |

### 저장 파일 (기본 `/opt/stock-app/data/ml/bottom-hunter/`)

기존 S1.0 파일(`state.json`, `latest-{LANE}.json`, `status.json`, `transitions.jsonl`, `universe.json`)은 그대로 두고 다음을 추가한다.

- `signals.jsonl` — 신호 원장(최소 17필드 + `evidence_status`, `confirmed/unknown/missing_evidence`, `invalidation_rule`)
- `deliveries.jsonl` — 모든 발송 시도(dry-run·실패·중복차단 포함)
- `signal-events.jsonl` — INVALIDATED/EXPIRED 이벤트
- `evaluations.jsonl` — horizon 별 평가행 + `price_snapshots`
- `reports.jsonl` — 일일 보고서 발송 기록(idempotency)
- `scheduler-runs.jsonl` — 사이클 실행 이력
- `scheduler-state.json`, `cycle.lock` — 스케줄러 상태·동시 실행 잠금

발송 실패 신호도 `signals.jsonl` 에서 삭제하지 않는다. 발송 상태는 `deliveries.jsonl` 에서 signal_id 로 결합해 조회한다(append-only 원칙).

---

## 3. 신호 발송 규칙

- 발송 대상: 새 상태 전이의 EARLY·CONFIRM, WATCH(설정 `BOTTOM_HUNTER_TELEGRAM_WATCH_ENABLED='true'` 일 때만), 그리고 INVALIDATED/EXPIRED 이벤트.
- 동일 `signal_id` 는 최초 1건만 원장에 기록. 이미 `DELIVERED`/`OUTCOME_UNCONFIRMED` 인 dedupe_key 는 재발송하지 않는다(`SKIPPED_DUPLICATE`).
- 실제 발송 조건: `dryRun=false` **그리고** `BOTTOM_HUNTER_TELEGRAM_ENABLED='true'`. 기본값은 dry-run + ENV 비활성 → 승인 전 실제 메시지가 나가지 않는다.
- 시장별 방: KR→`TELEGRAM_KR_STOCK_CHAT_ID`(KR_STOCK_ROOM), US→`TELEGRAM_US_STOCK_CHAT_ID`, SPOT→`TELEGRAM_CRYPTO_SPOT_CHAT_ID`, FUTURES→`TELEGRAM_CRYPTO_FUTURES_CHAT_ID`. 6방 격리 실패·미설정이면 `NOT_CONFIGURED`.
- UNKNOWN 은 `[판정 불가(UNKNOWN) 근거]` 줄에만 표시하고 `[확인된 근거]` 에 섞지 않는다.
- FUTURES 는 방향 미확정·OI/CVD/펀딩 UNKNOWN(미연결)·레버리지 권유 없음·청산 위험을 고정 표시.
- 모든 메시지 마지막에 "조건검색 분석 알림이며 매매 지시·수익 보장이 아닙니다. 주문 권한 없음(executionAuthority=NONE)" 포함.

---

## 4. 성과 추적·집계 원칙

- 적중률 = 성공 / (성공 + 실패). 진행중·기간미도래·데이터결측·상장폐지·방향미확정은 분모에서 제외하지 않고 별도 카운트.
- 방향 적중률(`direction_correct`)과 목표 도달률(`target_hit`)을 분리한다. `target_hit` 은 승인 설정 부재로 `null` + `NOT_REGISTERED_AWAITING_APPROVAL`.
- 판정 불가(FUTURES 방향 미확정 등)는 성공/실패로 강제 분류하지 않는다.
- 평가는 기준봉 시각 이후(`bar_time > reference_bar_time`)의 **확정봉만** 사용(`cutClosedBars`), 미래 봉·진행 중 봉 배제.
- 캔들 파일 없음은 `DATA_MISSING`, 유니버스에서 사라졌고 데이터도 오래됨은 `DELISTED`(유니버스 읽기 실패 시 상장폐지로 오분류하지 않음).
- 수익성·순수익 표현 금지. 보고서에 "적중률은 방향 일치 비율이며 수익성이 아닙니다(수수료·세금·스프레드·슬리피지·펀딩 미반영)" 명시.
- 표본 < 30 이면 "표본 적음·통계 검증 아님" 을 적중률 옆에 표시.

---

## 5. 스케줄러

- `schedulerTick`: ① 세션·주기로 스캔 필요 레인 판정(KR/US 세션 중 15분·장외 120분, SPOT/FUTURES 60분) ② `cycle(full)` ③ 보고서 due 레인(`dueReportDate`) 중 미발송·재시도 여유 레인 → `cycle(report)`.
- 재시작 복구: `scheduler-state.json` + `status.json` 의 `scanned_at` 으로 직전 스캔 시각 복원 → 밀린 스캔·보고서만 즉시 처리.
- 같은 날짜·같은 레인 보고서는 `reports.jsonl` 의 `DELIVERED`/`OUTCOME_UNCONFIRMED` 로 중복 차단. 실패 보고서는 최대 3회 재시도 후 중단.
- 실패한 신호 발송은 최대 3회까지 다음 사이클에서 재시도.
- 잠금: `cycle.lock`(O_EXCL). 살아있는 잠금이면 `SKIPPED_LOCKED` 로 실행 이력만 남김. 오래됐거나(기본 30분) 죽은 프로세스·손상 잠금은 회수.
- 모든 실행은 `scheduler-runs.jsonl` 에 남는다.

---

## 6. API·화면

- API(모두 `canAccessBasicInfo` 경계 뒤, `executionAuthority='NONE'`, `Cache-Control: no-store`):
  - `GET /api/bottom-hunter/signals?lane=&limit=&sinceDays=` — 원장+발송+평가 결합 신호
  - `GET /api/bottom-hunter/deliveries?lane=&kind=&limit=` — 발송 시도 이력/상태 카운트
  - `GET /api/bottom-hunter/performance?lane=` — 1/3/7/14/30일/전체 × 레인별 성과·EARLY/CONFIRM·시간봉별·전환율
  - `GET /api/bottom-hunter/reports?lane=`, `GET /reports/preview?lane=&date=` — 보고서 기록/미리보기
  - `POST /api/bottom-hunter/reports/send` — 기본 dry-run, 실발송은 `dryRun:false` + `confirm:true` + ENV 플래그
  - `POST /api/bottom-hunter/cycle` — `mode=scan|evaluate|report|full`, 기본 dry-run, 실발송은 `confirm:true`
  - `GET /api/bottom-hunter/scheduler` — 상태·잠금·최근 실행·세션
  - `GET /api/bottom-hunter/telegram` — 방별 연결/격리 상태(chat_id 원문 미노출)·오늘 발송 카운트·최근 이력
  - `GET /api/bottom-hunter/overview` — 화면용 통합 현황(원본 원장에서 재현)
- 화면 `/hunter`: Telegram 연결 상태·자동발송 활성 여부·스케줄러 상태, 현재 시장 운영 현황(당일 신호, 오늘 발송 성공/실패/드라이런, 평가 완료/대기/결측, UNKNOWN, 7일/30일/누적 적중률, EARLY/CONFIRM 성과, 전환율, 마지막 보고서), 최근 발송 이력 표, 스케줄러 실행 이력 표, 일일 보고서 미리보기(발송 안 함).

---

## 7. CI 실패 조사 (PR #2083, 2026-12-26 실행 기준)

| 체크 | 실패 메시지(요약) | 원인 | 이번 변경 영향 |
|---|---|---|---|
| `validate` (paper-forward-schedule-validation) | `git rev-parse cbb3f645…:api-server/test.mjs` 실패 | 고정 SHA `cbb3f645…` 가 저장소 이력에 없음(`git cat-file -e` → MISSING). PR 이 `api-server/test.mjs` 를 건드리면 무조건 실행되어 실패 | 없음(워크플로 스크립트의 핀 고정 문제). 로컬에서 `api-server/test.mjs unit` 의 bottom-hunter 관련 테스트는 통과 |
| `contract-and-preservation` | `git diff --name-only 9057c4a3… adfcb23b…` 실패 | 위와 동일하게 존재하지 않는 고정 SHA | 없음 |
| `Telegram-only mocked routing…` | `missing technical menu: 검색기`, `missing release navigation boundary` | 기존 E2E 계약 테스트가 기대하는 메뉴 라벨/네비게이션 경계와 현재 코드 불일치 | 없음(bottom-hunter 파일과 무관) |
| `stock-analyzer test:unit` | `ERR_MODULE_NOT_FOUND adaptive-layout / ai-chart-v2-intelligence / …` | 기존 프론트 단위 테스트의 모듈 해석 실패. 이미 머지된 PR #2082 에서도 동일 FAILURE | 없음 |
| `Research Center Predeploy` | 기존 계약 테스트 AssertionError | PR #2082 에서도 동일 FAILURE | 없음 |
| browser shards 1~4 | 기존 실패 | PR #2082 에서도 FAILURE | 없음 |
| `Changed-scope typecheck, tests, and build` | — | — | **SUCCESS** |

이번 변경은 `feat/bottom-hunter-s1` 브랜치에 추가 커밋하며, 위 기존 실패를 비활성화·완화하지 않았다.

---

## 8. 테스트

- 기존 S1.0: `bottom-hunter.test.ts` 23건 유지(통과).
- 신규: `bottom-hunter-ultimate.test.ts` 21건 — 원장 dedupe·FUTURES 방향 미확정·손상 라인, 방 매핑/6방 격리/미설정/레거시 fallback 금지, KR/US·SPOT·FUTURES 메시지 형식·UNKNOWN 비승격, dry-run/비활성/미설정/예외/타임아웃/성공/중복 차단·시장별 방 분리, WATCH 설정 게이트, 재시도 상한 3회, INVALIDATED/EXPIRED 알림, Look-ahead 차단·확정봉만·horizon 봉 수·MFE/MAE·무효화·방향미확정, NOT_DUE/IN_PROGRESS/DATA_MISSING/DELISTED, 집계 분모·전환율, runOutcomeEvaluation(발송 실패 신호 포함·진행봉 배제·persist), 시간대 경계·dueReportDate, 보고서 NOT_AVAILABLE·표본 적음, 보고서 idempotency·레인별 방, 세션/휴장일/주기, 사이클 중복 없음·잠금·stale 회수·동시 실행, INVALIDATED 이벤트/알림, 스케줄러 재시작 복구·보고서 1일 1회, 손상 파일 복구, API 가드.
- 라우트 가드: `route-inventory` / `api-auth-boundary` / `api-route-scope` 포함 5개 번들 58건 통과.
- `npx tsc --noEmit`(api-server) 통과, `vite build`(stock-analyzer) 성공, `bottom-hunter.tsx` 신규 TS 오류 없음(기존 `App.tsx`/`@phosphor-icons` JSX 타입 오류는 베이스라인).

### 실데이터 드라이런 확인(임시 상태 디렉터리, 프로덕션 상태 미변경)

```
node scripts/bottom-hunter-scheduler.mjs --once --lane=SPOT --state-dir=/tmp/bh-ultimate-verify --force-scan
→ cycle OK · SPOT 신호 31건 · 발송 시도 31건 모두 SKIPPED_DISABLED(ENV 비활성·실제 전송 없음)
  · 평가 155행 모두 NOT_DUE(기간 미도래) · SPOT:2026-12-25 보고서 DRY_RUN · 오류 0
```

---

## 9. 아직 남은 것 (승인 후)

1. PR #2083 머지 및 `production-deploy.yml` 실행(승인 필요).
2. 프로덕션 pm2 스케줄러 등록(`bottom-hunter-scheduler`, `--live` + `BOTTOM_HUNTER_TELEGRAM_ENABLED=true` 프로세스 ENV 주입) — 승인 전 실제 발송 금지.
3. 실제 텔레그램 방으로 KR/US/SPOT/FUTURES 신호 발송 확인 및 일일 보고서 자동 발송 확인.
4. 목표 수익률 설정(승인용 설정 파일) 확정 → `target_hit` 활성화.
5. 성과 표본 축적(1D/3D/7D/14D/30D) 후 통계 검증. 수익성 검증은 별도 단계(비용 반영 필요).
6. FUTURES OI/CVD/펀딩 데이터 연결 시 방향 판정 로직 추가(현재는 방향 미확정 고정).
7. 기존 CI 베이스라인 실패(고정 SHA·프론트 단위 테스트·메뉴 계약)는 별도 복구 작업 필요.
