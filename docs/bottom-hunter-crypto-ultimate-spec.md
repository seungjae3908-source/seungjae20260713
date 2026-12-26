# Bottom Hunter CRYPTO ULTIMATE — Upbit 현물 · Bitget 선물 유동성 기반 바닥 반전/눌림목 돌파 + 자동 모의매매 명세

모의매매 전용. 실제 주문·취소·정정·이체·출금 경로 없음(`executionAuthority=NONE`, 공개 GET 조회만).
불변 안전 설정: `LIVE_TRADING=false`, `AUTO_TRADING=false`, `REAL_ORDER_ENABLED=false`, `PRIVATE_TRADING_API_ALLOWED=false`.
구현 기준: `feat/bottom-hunter-s1` (PR #2083 재사용, main `3710a5323539cae4f79e9ee02f6aff32725b93dc` 위에 추가).

---

## 1. P0 조사 결과 (실측)

| # | 항목 | 실측 결과 | 처리 |
|---|---|---|---|
| 1 | main / Production SHA | origin/main = `3710a532…3dc` = `/opt/stock-app/.deploy/current-sha` (일치) | 브랜치 `feat/bottom-hunter-s1`, PR #2083 OPEN/MERGEABLE 재사용 |
| 2 | Upbit 유니버스 | `/v1/market/all?isDetails=true` 전체 941, KRW 308, warning 5, caution 플래그 존재 | `parseUpbitMarkets` (KRW만, `warningFlag` + `cautionFlags`) |
| 3 | Bitget 유니버스 | `/api/v2/mix/market/contracts?productType=USDT-FUTURES` 927, `minTradeNum`/`minTradeUSDT`/`takerFeeRate 0.0006`/`maker 0.0002`/`fundInterval 8`/`maxLever 200`, `symbolStatus` 전부 normal | 계약 상태·최소 주문·수수료·펀딩주기 파싱해 유동성/완전성 평가에 반영 |
| 4 | Upbit 체결 방향 | `/v1/trades/ticks` 는 `to` 파라미터 미지원(YYYYMMDDHHMMSS, ISO, epoch 모두 HTTP 400) | 과거 페이지네이션 불가 확인. **연속 폴링 누적**으로 5분 버킷을 FULL 처리(첫 관측 PARTIAL, 연속 관측 버킷 마감 시 FULL). 우회·추정 값 없음 |
| 5 | Upbit 캔들 페이지네이션 | `/candles/minutes/{5,15,60,240}`·`/days` 의 `to='YYYY-MM-DD HH:MM:SS'`(UTC) HTTP 200 동작 | 캔들 과거 페이지 수집 정상 |
| 6 | Bitget 체결 | `/mix/market/fills?limit=100` (100건 ≈ 23초 커버), `history-fills` 40404 | 동일하게 연속 폴링 누적 |
| 7 | Bitget OI·펀딩비 | `/open-interest` `{data:{openInterestList:[{symbol,size}]}}`, `/current-fund-rate` `{data:[{fundingRate,nextUpdate}]}` | 파싱·신선도·위험 게이트 반영 |
| 8 | 청산 데이터 | Bitget 공개 REST 미제공 | `liquidation:null` + `liquidationNote:'UNKNOWN'`. 0 대체 금지. 보고서·API·UI 모두 UNKNOWN 표기 |
| 9 | Upbit 선물 전용 데이터 | 존재하지 않음(정상) | SPOT 은 `derivatives.required=false`, `NOT_APPLICABLE`. 없는 값을 0으로 만들지 않음 |
| 10 | 기존 저장 구조 | 파일 기반 JSONL/JSON. 기존 coin/paper 인프라는 KRW·USDT 혼합 단위·별도 상태 | **신규 DB 없음**. `dataRoot=/opt/stock-app/data/ml/bottom-hunter/crypto`, `stateDir` 별도. ENV `BOTTOM_HUNTER_CRYPTO_DATA_ROOT`/`BOTTOM_HUNTER_CRYPTO_STATE_DIR` 로 오버라이드(기본 데이터 미삭제) |
| 11 | Telegram | 기존 Bot 토큰 + `TELEGRAM_CRYPTO_SPOT_CHAT_ID` / `TELEGRAM_CRYPTO_FUTURES_CHAT_ID` (기존 `resolveLaneChatId` 재사용, fallback 금지) | 신규 Bot/방 없음. `BOTTOM_HUNTER_CRYPTO_TELEGRAM_ENABLED==='true'` + `dryRun=false` 일 때만 실발송 |
| 12 | 레이트리밋 | Upbit 429 실측 발생 | 호스트별 최소 간격(upbit 200ms / bitget 150ms) + 429/5xx 지수 백오프(최대 5회, `Retry-After` 존중). 우회 없음 |

## 2. 모듈 구성 (`api-server/src/services/bottom-hunter/crypto/`)

| 파일 | 역할 |
|---|---|
| `crypto-types.ts` | 공용 타입(Tri, 신호/포지션/거래 등) |
| `crypto-config.ts` | 버전(`CRYPTO-ULTIMATE-1.0`, `CU-P0-2026-12-27`, `CU-RISK-…`, `CU-PAPER-…`), 시장별 유동성·수수료·flow 설정, 전략/청산 파라미터 버전 |
| `crypto-data.ts` | 파일 경로·원자적 쓰기·확정봉 필터(`row.time + tfMs <= asof`)·신선도 상한(5m 20분/15m 45분/60m 3h/4H 10h/1D 3일)·flow 5m→15m 집계 |
| `crypto-indicators.ts` | EMA, ATR, rolling VWAP(Σquote/Σvolume), CVD(끊긴 구간 절단·상승 전환), 스윙/구조 판정, 호가 깊이·슬리피지·체결비율 추정, 거래대금 안정성 |
| `crypto-liquidity.ts` | 유동성 필터(24h/7일 평균/변동계수/스프레드/깊이/예상 슬리피지/체결비율/상장 경과/지원 상태/경고·주의/신선도/이상 가격). `EXCLUDED > QUARANTINED > PASS` |
| `crypto-collector.ts` | 공개 데이터 수집(유니버스 스냅샷, 캔들, flow, 파생). 1D 캔들 12h 캐시 부트스트랩. 호스트 스로틀·백오프 |
| `crypto-strategy-a.ts` | TYPE A 바닥 반전형 독립 엔진(필수 13 + 확인 4) |
| `crypto-strategy-b.ts` | TYPE B 눌림목 돌파형 독립 엔진(필수 11 + 확인 4) |
| `crypto-scan.ts` | 게이트 순서(유동성→데이터 완전성→필수조건→추가 확인→위험→신호), 신호 저장(12+ 필드), 신호 ID `CU:{market}:{symbol}:{strategy}:{barTime}`, 원장 append |
| `crypto-paper.ts` | 자동 모의매매(현물/선물 분리 계좌, 초기 자본 명시 설정, 다음 확정 5m 봉 시가±슬리피지, 부분체결/미체결, 손절/목표/시간/추세/위험 청산, 레버리지 3x·격리 마진·펀딩 8h·강제청산 시뮬, 중복/쿨다운/최대 포지션/위험 한도, 거래 저널) |
| `crypto-performance.ts` | 성과(총 거래·승률·손익비·PF·누적 순손익·MDD·MFE/MAE·평균 보유·연속 손실·전략/종목/시장별), TYPE A/B 비합산, TRAIN/VALIDATION/OOS 미등록(`NOT_REGISTERED`), 표본 20/100 |
| `crypto-telegram.ts` | 신호/청산 메시지(11항목), 방 분리, 영구 dedupe(`bottom-hunter-crypto:signal:{signal_id}`), 일일 보고서(`{market}:{reportDate}` idempotency, 00:10 UTC 이후 전일 보고) |
| `crypto-cycle.ts` | 틱 오케스트레이터(수집→스캔→모의→텔레그램→보고서→runs.jsonl), `cycle.lock` O_EXCL 생성 + stale 30분 회수, 개요/보고서 미리보기 |
| `crypto-scheduler.ts` | 코인 전용 스케줄러(기본 5분 틱, 시장별 순차, 상태 파일 `crypto-scheduler-state.json`, `scheduler-runs.jsonl`, 재시작 감지(`restart_count`), 같은 시각 중복 틱 차단) |
| `crypto-router.ts` | `/api/bottom-hunter/crypto/*` (overview/signals/paper/trades/performance/completeness/telegram/universe/config/report/preview/cycle 등). 실발송·실사이클은 `confirm:true` 필수, chat_id 미노출 |
| `crypto-ultimate.test.ts` | 필수 31항목 테스트(31건) |
| `src/tools/bottom-hunter-crypto.ts` + `scripts/bottom-hunter-crypto.mjs` | 수동 CLI(기본 드라이런) |
| `src/tools/bottom-hunter-crypto-scheduler.ts` + `scripts/bottom-hunter-crypto-scheduler.mjs` | 스케줄러 CLI(`--once`/상주, 기본 드라이런) |
| `stock-analyzer/src/components/BottomHunterCryptoPanel.tsx` | `/hunter` 코인 전용 9탭(GET 8개만 호출, POST 없음) |
| `stock-analyzer/e2e/bottom-hunter-crypto-operations.spec.ts` | 브라우저 E2E(9탭·모의 분리·비합산·UNKNOWN·비밀값 미노출·쓰기 요청 0건) |

### 저장 파일 (기본 `dataRoot=/opt/stock-app/data/ml/bottom-hunter/crypto`, stateDir 별도)

`candles/{market}/{symbol}_{tf}.json`, `flows/{market}/{symbol}.jsonl`, `flows/{market}/_cursor.json`,
`derivatives/FUTURES/{symbol}.jsonl`, `orderbooks/latest.json`, `universe/latest.json`, `universe/daily-*.json`,
`state/signals.jsonl`, `state/paper-config.json`, `state/paper-state.json`, `state/paper-journal.jsonl`,
`state/closed-trades.jsonl`, `state/deliveries.jsonl`, `state/reports.jsonl`, `state/runs.jsonl`,
`state/incomplete.jsonl`, `state/cycle.lock`, `state/crypto-scheduler-state.json`, `state/scheduler-runs.jsonl`.

## 3. 유동성·전략·게이트

- 유동성 기준은 버전 `CU-P0-2026-12-27` 으로 등록. 과거 검증 없이 임계치를 바꾸지 않는다(변경 시 버전 상승).
  SPOT: 24h 거래대금·7일 평균·변동계수 0.75·0거래일·스프레드·깊이·주문 크기 대비 예상 슬리피지·체결비율·상장 7일·경고/주의·이상 가격.
  FUTURES: 독립 설정(변동계수 0.85 등) + 계약 상태/최소 주문 단위.
- 게이트 순서: ①유동성 ②데이터 완전성(`DATA_INCOMPLETE` 차단) ③전략 필수조건(전부 T) ④추가 확인(min 2) ⑤위험 게이트(스프레드·VWAP 이격·ATR·펀딩비 등) ⑥신호 생성. UNKNOWN 은 통과 아님. 점수만으로 필수조건 통과 불가.
- 신호 저장: 시장/거래쌍/전략 유형/방향/발생 시각/기준가/사용 시간봉/필수 통과 내역/확인 통과 내역/데이터 완전성/무효화/위험 판정/전략 버전.
- TYPE A·TYPE B 는 조건식·점수·신호 ID·성과를 독립 관리하고 합산하지 않는다.

## 4. 모의매매·비용·성과

- 초기 자본은 `--set-paper-capital=SPOT:… --confirm=SET_CRYPTO_PAPER_CAPITAL` 또는 API `POST /paper/capital`+`confirm` 으로만 설정. 미설정 시 진입 차단(임의 잔고 생성 없음).
- 진입은 신호 확정 후 첫 확정 5m 봉 시가 ± 슬리피지(bps). 호가 깊이 기반 `liquidity_fill_ratio` 로 부분체결/미체결 처리.
- 청산 우선순위: LIQUIDATION → STOP_LOSS(무효화) → TAKE_PROFIT → TREND_FAILURE(15m EMA20 연속 6봉) → TIME_EXIT(24h/36h) → RISK_EXIT.
- 선물: LONG/SHORT 독립, 3x, 격리 마진, 유지증거금률 0.005, 펀딩 8h 경계 정산, 강제청산 시뮬. 실제 Bitget 계정 설정 변경 없음.
- 중복 방지: 동일 종목·전략 1포지션, 신호 ID 1회, 쿨다운 1h, 전략별 3·시장별 5 포지션, 리스크 1%/거래.
- 성과: 수수료·스프레드·슬리피지·펀딩·부분체결·유동성 영향 반영, 지표 13종. 승률=승/(승+패), PF 손실 0건 `null`+`NO_LOSSES`, MDD는 전략별 누적 net_pnl 곡선. 표본 20/100 미만은 잠정치, 구간 분리는 `NOT_REGISTERED`.

## 5. 텔레그램·화면

- SPOT/FUTURES 전용 방 재사용. 메시지 11항목(거래쌍·전략 유형·신호가·현재가·점수·필수 통과 내역·모의 진입 여부·포지션 상태·손절/목표·현재 손익·신호 ID). 면책 문구 고정.
- 일일 보고서: 시장별 1일 1회(`{market}:{reportDate}`), 실적 없으면 숫자 생성 금지(`NOT_AVAILABLE`/`UNKNOWN`).
- `/hunter` 코인 전용 9탭: 바닥 반전·눌림목 돌파·현물 모의계좌·선물 모의계좌·보유 모의 포지션·청산 내역·전략별 성과·데이터 완전성·텔레그램 발송 이력. 최신 갱신 시각, 모의계좌 배지, 실계좌 아님 문구, GET 8개만 호출.

## 6. 테스트·검증 증거

| 테스트 | 결과 |
|---|---|
| `crypto-ultimate.test.ts` (필수 31항목 + flow 승격 회귀 1) | **32 / 32 PASS** |
| `bottom-hunter.test.ts` (S1.0 회귀) | **23 / 23 PASS** |
| `bottom-hunter-ultimate.test.ts` (ULTIMATE 2.0 회귀) | **21 / 21 PASS** |
| `route-inventory.test.ts` | **4 / 4 PASS** |
| `api-auth-boundary.test.ts` | **5 / 5 PASS** |
| `npx tsc --noEmit` (api-server) | **0 오류** |
| 브라우저 E2E `bottom-hunter-crypto-operations.spec.ts` | **PASS** (9탭·모의 분리·TYPE A/B 비합산·UNKNOWN·chat_id 미노출·쓰기 요청 0건) |
| 브라우저 E2E `bottom-hunter-operations.spec.ts` (기존 /hunter 회귀) | **PASS** |
| stock-analyzer `tsc` | 신규 파일 오류 0 (기존 베이스라인 487건은 변경 무관) |
| 실데이터 드라이런 `/tmp/cu-dry-spot2` | EXIT=0, `mode=DRY_RUN`, executionAuthority NONE. 유니버스 KRW 308 평가 → 유동성 통과 10(1D 부트스트랩 후 2→10), 제외 298. 사유: LOW_24H_TURNOVER 260, LOW_7D_AVG_TURNOVER 223, SPREAD_TOO_WIDE 239, TURNOVER_UNSTABLE 129, MARKET_CAUTION_FLAG 21, SLIPPAGE_TOO_HIGH 8, SUPPORT_NOT_NORMAL 5, MARKET_WARNING_FLAG 5, ORDERBOOK_STALE 3, LISTED_TOO_RECENT 1, HISTORY_7D_INSUFFICIENT 1. 캔들 5종목×5TF=25 ok, flow 2종목 ok(첫 관측 PARTIAL 5봉), 신호·진입 0, 텔레그램 발송 0 |

### 이번 세션에서 근본 수정한 오류

1. Upbit 429 → 호스트별 스로틀 + 429/5xx 지수 백오프(재시도 최대 5회, `Retry-After`). 우회 없음.
2. 1D 캔들 부재로 유동성 전 종목 대량 탈락 → `ensureDailyCandles` 12h 캐시 부트스트랩(임계치 완화 아님).
3. `UpbitMarketRow.warning` → `warningFlag` 계약 통일.
4. flow 신선도 검사 누락(`TAKER_FLOW_*_LAGGING`) → `crypto-scan.ts` 에 신선도 검사 추가.
5. 모의 주문 이력 삭제 → pending 보존(상태 조회 가능). 계좌 없는 시장의 `last_processed_bar` 선행 → 가드.
6. 화면 마운트 후 E2E: 브라우저 init script `Buffer` 미존재 → `btoa` 로 수정. 테이블 셀 strict-mode 중복 매치 → 셀 단정 정밀화.
7. 실데이터 반복 수집에서 발견: 첫 폴링에 PARTIAL 로 기록된 5분 버킷이 다음 폴링에서 FULL 로 승격되지 않음(PARTIAL 누적값이 cursor 에 보존되지 않음) → `FlowCursor.open` 에 미완료 버킷 누적을 보존하고, 버킷 종료 경과 + 연속성 보장 시 이전 누적 + 신규 체결을 합산해 FULL 확정(누락 구간 버킷은 FULL 불가로 누적 폐기, 값 추정 없음). 회귀 테스트 추가 → 32/32 PASS

### blockdata 미검증/미확인 목록과 처리 계획 (우회·추정 금지)

| 항목 | 현재 상태 | 처리 |
|---|---|---|
| Upbit `trades/ticks` 과거 구간 | `to` 미지원(실측 400) → 과거 체결 이력 REST 수집 불가 | 추정으로 채우지 않음. 연속 폴링 누적으로만 FULL 봉 생성(상주 스케줄러 필요). 백그라운드 반복 수집으로 FULL 누적 확인 중 |
| 15m FULL flow 12봉 | PARTIAL→FULL 승격 결함 수정 후 5분 연속 폴링으로 FULL 봉 누적 검증 중(실측 /tmp/cu-op2). 12봉(약 3시간)은 상주 운영 후 확보 | 운영 스케줄러 상주 시 누적. 미충족 종목은 `DATA_INCOMPLETE`(TAKER_FLOW_*_INSUFFICIENT)로 정직하게 차단 |
| Bitget 청산 데이터 | 공개 REST 미제공 | `UNKNOWN` 고정(0 대체 금지). 유료/인증 API 없이는 해결 불가 |
| 펀딩 히스토리 정산 | 현재 펀딩비만 조회(`current-fund-rate`), 과거 정산 이력 미수집 | 강제청산·펀딩 시뮬은 8h 경계 × 현재 펀딩비 기준으로만 계산. 과거 이력은 미검증(실거래 수익성 주장 금지) |
| FUTURES 실데이터 파생 수집 | 코드·단위 테스트만 확인, 실드라이런 미실행 | 운영 전 FUTURES 드라이런으로 OI·펀딩 파싱 실측 필요 |
| 실데이터 모의 진입/청산 | TYPE A 픽스처로만 검증(단위 테스트) | 실데이터는 flow 12봉 누적 후에만 신호 생성 가능 → 상주 운영 후 확인(P11) |
| TRAIN/VALIDATION/OOS 구간 | 미등록 | `NOT_REGISTERED` 유지. 과거 데이터 검증 전 임의 분할 금지 |
| 수익성 | **검증되지 않음** | 구현 완료와 수익성 검증 완료를 혼동하지 않는다. 실거래 수익성 보장 아님 |

## 7. P0~P11 진행 상태

| 단계 | 상태 | 증거 | 남은 작업 |
|---|---|---|---|
| P0 조사 | 완료 | 1절 표, main SHA 일치 | — |
| P1 유니버스·유동성 | 완료(실측) | 드라이런 308 평가·10 통과·사유 집계, 테스트 4건 | 1D 부트스트랩 주기 운영 확인 |
| P2 TYPE A | 완료 | 테스트 3건 + 실드라이런 게이트 도달 | 실데이터 신호는 flow 12봉 확보 후 |
| P3 TYPE B | 완료 | 테스트 4건(구조/오분류/veto) | 동일 |
| P4 완전성·품질 게이트 | 완료 | 테스트 6건, 위험 게이트·UNKNOWN 차단 | 동일 |
| P5 모의매매 | 완료 | 테스트 6건(진입·부분·청산·선물·중복·정합성) | 실데이터 진입/청산 반복 운영(P11) |
| P6 비용·성과 | 완료 | 테스트 1건(지표·비합산·구간 미등록) | OOS 구간 등록은 검증 후 |
| P7 텔레그램·일일보고·스케줄러 | 완료 | 테스트 4건 + 스케줄러 2건 | 프로덕션 ENV 활성·방 확인 후 실발송 |
| P8 운영 화면 | 완료 | E2E PASS, 9탭 마운트 | 배포 후 실화면 확인 |
| P9 통합 테스트·오류 수정 | 완료(범위 내) | 84 테스트 PASS, tsc 0, E2E 2종 PASS | 전체 레포 오류 감사는 기존 베이스라인 별도 과제 |
| P10 승인 배포 | **차단(우회 안 함)** | PR #2083 머지 완료(main `b122c9166`), production-deploy 실행 `51990860145` 실패 | post-merge provenance 가 pre-merge required CI 성공을 요구하나, 기존 베이스라인 실패(contract-and-preservation `git diff` 실패, stock-analyzer test:unit ERR_MODULE_NOT_FOUND, browser shards, Telegram-only, Research Center Predeploy)로 `[PREMERGE_REQUIRED_CI_INVALID] required_status_missing`. 베이스라인 원인 수정 전에는 배포·pm2 등록 불가(우회·거짓 증적 금지) |
| P11 반복 모의매매 운영 | 미완료 | /tmp/cu-op2 에서 5분 틱 실데이터 반복 수집(유동성 평가·flow PARTIAL→FULL 승격 검증) | 배포 차단 해소·상주 스케줄러 가동 후 flow 12봉 누적·신호·모의진입/청산 확인 |

## 8. 최종 표 (13영역)

| 영역 | 상태 | 증거 | 남은 문제 |
|---|---|---|---|
| Upbit 유동성 검색 | 구현 완료 | 실측 308 평가·10 통과, 사유 11종 집계, 단위 테스트 | 1D 캐시 주기 운영 확인 |
| Bitget 유동성 검색 | 구현 완료(파서 단위) | 계약 927 파싱 테스트, 유동성 독립 설정 | FUTURES 실데이터 드라이런 미실행 |
| 바닥 반전형 | 구현 완료 | 필수 13+확인 4, 픽스처 신호·낙폭과대 차단 테스트 | 실데이터 신호는 flow 누적 후 |
| 눌림목 돌파형 | 구현 완료 | 필수 11+확인 4, 오분류 차단·VETO 테스트 | 동일 |
| 데이터 완전성 | 구현 완료 | 확정봉·신선도·UNKNOWN 전파·DATA_INCOMPLETE 차단 테스트 | flow 연속 폴링 의존, 청산 UNKNOWN 고정 |
| 모의진입 | 구현 완료 | 다음 확정 5m 시가+슬리피지·부분/미체결·초기자본 미설정 차단 테스트 | 실데이터 진입 미확인 |
| 모의청산 | 구현 완료 | 손절·목표·시간·추세·위험, 선물 강제청산·펀딩 테스트 | 실데이터 청산 미확인 |
| 비용 반영 | 구현 완료 | 수수료·슬리피지·펀딩·부분체결 반영 테스트 | 과거 펀딩 이력 미수집 |
| 성과 분석 | 구현 완료 | 지표 13종·MDD·비합산·표본 부족·구간 미등록 테스트 | TRAIN/VAL/OOS 미등록, 수익성 미검증 |
| 텔레그램 | 구현 완료(드라이런 검증) | 메시지 11항목·dedupe·방 분리·일일 보고서 테스트 | 실발송은 배포·ENV 활성 후 |
| 운영 UI | 구현 완료 | /hunter 마운트, E2E PASS(9탭·모의 배지·쓰기 요청 0) | 배포 후 실브라우저 확인 |
| CI 및 테스트 | 통과(범위 내) | 32+23+21+4+5 PASS, api tsc 0, E2E 2종 PASS | 전체 레포 기존 실패 베이스라인(고정 blob git diff·stock-analyzer test:unit ERR_MODULE_NOT_FOUND·Telegram-only 메뉴·browser shards)이 PR/배포 게이트를 차단 → 별도 조사·수정 필요 |
| 안전성 | 유지 | executionAuthority=NONE 전 모듈, 공개 GET만, 실발송/실사이클 confirm·ENV 이중 게이트, 주문 경로 없음 | 실거래 플래그는 건드리지 않음 |
