# 코인 현물·선물 실거래 검증 결과 (2026-12-09)

검증 계정: lsj2189 / user b4331ad7 (admin). 실거래 게이트는 pm2 런타임 env로만 열고,
검증 종료 후 `scripts/disable-live-trading.sh` 로 닫았다(파일 불변 유지).

## 1. 코인 현물 (Upbit, KRW-BTC)

| 항목 | 값 |
|---|---|
| 계획 금액 | 6,000원 (quoteAmount = estimatedKrw = 6,000) |
| 실제 주문 | exchangeOrderId `b2cc3b6f…` (시장가 매수) |
| KRW 잔고 변화 | 171,003.49 → 165,001.12 (−6,002.37 = 6,000 + 수수료 2.37) |
| 취득 수량 | BTC 0.00009263 |
| 판정 | 승인 금액과 실제 발주 금액 일치. 과거 169,453원 전액 사고 재발 없음 |

기존 보유(XRP 79.00000079 / STRK 27027.02702702 / APENFT 0.00001978)는 변동 없음.

## 2. 코인 선물 (Bitget USDT-FUTURES, 3x isolated)

| 검증 | 심볼 | 결과 |
|---|---|---|
| 롱 진입 | XRPUSDT 7 | ACCEPTED `1514485495956664321`, 체결·포지션 생성 확인 |
| 숏 진입 | DOGEUSDT 108 | ACCEPTED `1514485782763171841`, 체결 확인 |
| 청산(숏) | DOGEUSDT | ACCEPTED `1514486747650224132`, 포지션 0 확인 |
| 레버리지 | 계정 설정 | isolatedLong/ShortLever = 3 (승인치 3배) |

기존 보유 FIGHTUSDT 숏 1507은 전 구간에서 변동 없음.

## 3. 이번 라운드에서 찾아 고친 실거래 차단 버그

1. **미체결 주문 0건이면 선물 진입 전면 불가**
   Bitget은 미체결이 없을 때 `entrustedList: null` 을 반환하는데 코드가 형식 오류로 처리했다.
   → `bitgetPendingRows` 가 null을 빈 목록으로 처리 (테스트 3/3).
2. **hedge_mode 계정에서 `tradeSide` 누락 → 40774**
   계정은 hedge_mode인데 주문 본문에 tradeSide가 없어 모든 선물 주문이 거부됐다.
   → 계정 설정에서 posMode를 읽어 `open`/`close`를 붙인다 (테스트 3/3).
   포지션 모드 전환(one_way)은 기존 포지션 때문에 provider가 거부하므로 계정 설정은 건드리지 않는다.
3. **query 선행 '?' 로 인한 `??` → 40009 서명 오류**
   일부 prepare* 헬퍼가 `?`로 시작하는 query를 반환해 URL이 `??`가 됐다.
   → `fetchExchangeJson` 에서 정규화.
4. **GET 사전점검 일시 실패가 주문을 막음**
   → 부작용 없는 GET만 1회 재시도. 주문 POST는 재시도하지 않는다.
5. **레버리지 미적용 위험**
   설정 요청이 성공해도 실제 적용 레버리지가 다를 수 있다(5배 체결 사례).
   → 주문 직전 single-position/계정 설정으로 재확인하고, 승인치를 넘으면 주문 차단.
6. **hedge 계정 청산 불가(22002)**
   reduceOnly 시장가가 "No position to close"로 거부됐다.
   → hedge 모드에서는 `close-positions`(holdSide) 경로로 청산.
7. **청산 가능 수량 오판**
   `available` 이 0으로 오는 hedge 포지션을 청산 불가로 오판 → 0일 때 total 사용.
8. **클레임 실패의 조용한 성공 처리**
   실행 클레임을 못 잡으면 SUBMITTED로 조용히 반환돼 고착됐다.
   → `TRADE_ORDER_EXECUTION_CLAIM_BUSY`(409, Retry-After 30) 로 명시.
9. **공급자 오류 원문 유실**
   HTTP 400에서 본문을 버려 원인 추적이 불가능했다.
   → `BITGET_HTTP_400:<code>:<msg>` 형태로 보존 + 거부된 주문 본문 로그.

## 4. 남은 작업

- **체결 동기화**: provider 주문을 찾지 못하는 주문(close-positions 계열, upbit 취소 주문)이
  `RECOVERY_REQUIRED` + manualReview로 남는다. 포지션은 실제로 정리됐지만 주문 원장이
  FILLED/CANCELED로 확정되지 않아 손익 집계가 비어 있다. recovery 워커의 재대조 규칙 보강 필요.
- **익절/손절 자동 동반주문**: 자동 진입(presetStopLoss/Surplus) 경로는 미검증. 수동 승인 진입은
  protectionStatus=NOT_REQUIRED.
- 자동매매 백그라운드 루프는 시장 인텔리전스 포워드 증거(0/300)로 여전히 신규 진입이 차단된다(정상).

## 라운드 추가 (2026-12-09 18:20~18:40 KST)

### 1. 업비트 사고 주문 3883a14a 판정 완료
- provider 실측: `ord_type=price`, `price=169453`, `executed_volume=0.00260704`, `paid_fee=84.72619296`, `state=cancel`
- 승인금액 6,000원 대비 초과 집행이므로 대조 규칙 위반은 사실 → 자동 재대조 불가
- 종결 상태에서만 1회 판정하는 `upbitContractViolationSnapshot()` 추가:
  - 원장에 provider 실제 체결을 그대로 기록(CANCELED, fills 1건, fee 84.73, avg 64,998,000)
  - `lastErrorCode=UPBIT_QUOTE_ORDER_CONTRACT_MISMATCH`, `manualReviewRequired=true` 유지 (위반 사실 은폐 없음)
  - `approvedQuoteAmount=6000`, `providerQuoteAmount=169453` 메타 기록
- 결과: RECOVERY_REQUIRED/SUBMITTED 미확정 주문 0건. 회귀 테스트 5/5, 기존 recovery 테스트 18/18.

### 2. 익절/손절 동반주문 실검증 — 계정 모드 버그 발견·수정
- 실계좌 검증(XRPUSDT 최소 7개, 3배 격리, 실제 체결 후 청산):
  - 진입 body 에 `presetStopLossPrice/presetStopSurplusPrice` 전달 → 응답 `code 00000` 이지만 **plan order 0건, 포지션 presetSL/TP null**
  - 원인: Bitget preset 은 one_way_mode 전용. 이 계정은 hedge_mode 라 조용히 무시됨(부분 실패를 성공으로 오인)
- 수정: `prepareBitgetPlacePositionTpsl()`(POST /api/v2/mix/order/place-tpsl-order) 추가,
  hedge_mode 자동 진입은 진입 직후 `pos_loss`/`pos_profit` 을 명시 주문으로 부착
  - 부착 실패 시 포지션을 즉시 `close-positions` 로 청산하고 `BITGET_NATIVE_PROTECTION_NOT_ATTACHED` 로 실패 처리 (무보호 포지션 잔존 금지)
  - 성공 시 `protectionStatus=PROTECTED`
- 실측 결과: SL 주문 `1514492134263087104`(trigger 0.7727), TP 주문 `1514492134653128705`(trigger 0.8444) 생성 확인,
  포지션 `stopLoss=0.7727 / takeProfit=0.8444` 반영 확인, 청산 후 보호주문 0건, 잔여 포지션 FIGHTUSDT 숏 1507 만 유지.

### 3. 최종 안전 상태
- 실거래 게이트: LIVE_TRADING=false / REAL_ORDER_ENABLED=false / FUTURES_LIVE_EXECUTION_AUTHORITY=NONE / AUTO_TRADING=false
- 전역 긴급정지: `trade_system_controls.global.emergency_stopped=true` (추가 잠금, 해제는 /api/trade-automation/admin/emergency-stop)
- 미확정 주문 0건, 기존 보유(XRP 79.00000079 / STRK 27027.02702702 / APENFT 0.0000000197, BTC 0.00009263 테스트분) 불변, FIGHTUSDT 숏 1507 불변.

## 대표님 "작동" 버튼 — 코인 전용 실거래 무장 (2026-12-09 18:42~19:00 KST)

### 구성
| 요소 | 내용 |
|---|---|
| 버튼 | 기존 대시보드 `auto-trading-run-control` (작동/정지). 변경 파일: `stock-analyzer/src/components/auto-trading-run-control.tsx` |
| 무장 API | `GET/POST /api/trade-automation/crypto-live/arm` (POST는 admin 전용) |
| 무장 판정 | `api-server/src/services/crypto-live-arm.service.ts` — 코인 2레인 한정, 1회 주문 상한(하드캡 20,000원), TTL 최대 24시간 |
| 게이트 감독 | `scripts/crypto-live-arm-supervisor.mjs` + systemd `crypto-live-arm-supervisor.service` (20초 주기) |
| 감독 동작 | 무장 유효 → `enable-live-trading.sh`(pm2 env 22키), 무장 없음/만료 → `disable-live-trading.sh` |
| 증거 게이트 | 무장 시 `MARKET_INTELLIGENCE_FORWARD_EVIDENCE_REQUIRED` 만 통과. 긴급정지·주문상한·스프레드·드리프트·레버리지·보호주문은 그대로 |

### 실검증 결과 (실제 계정)
1. `POST /crypto-live/arm {armed:true}` → `ok:true`, 정책 `mode=automatic, automaticEnabled=true, crypto_spot/crypto_futures=true`, 전역 긴급정지 해제
2. 감독 프로세스 20초 내 게이트 OPEN 실측: `LIVE_TRADING=true, REAL_ORDER_ENABLED=true, FUTURES_LIVE_EXECUTION_AUTHORITY=FUTURES_LIVE_LIMITED, AUTO_TRADING=true`
3. `POST /run {running:true}` → `ok:true, running:true, liveMarkets=[crypto_spot, crypto_futures]`, 주식 레인은 false(페이퍼 유지)
4. `POST /run {running:false}` → `running:false`
5. `POST /crypto-live/arm {armed:false}` → 20초 내 게이트 CLOSE(`LIVE_TRADING=false`, `FUTURES=NONE`, `AUTO_TRADING=false`) + 전역 긴급정지 ON + `arm=null`

### 남은 차단 요인 (버튼을 눌러도 실제 진입 0건인 이유)
- 자동 진입은 `member-auto-trading` 워커의 **핸드오프 파일** 소비로만 발생:
  `/opt/stock-app-data/paper-forward-v1/runtime-state/handoff/member-auto-trading-latest.json`
- 실측: `entryCount=0`, `evaluatedAtMs` 기준 **약 24.7일 경과(stale=true)**, `status=READY`(형식은 정상이지만 신호 없음)
- 즉 신호 생산 파이프라인(4시장 스캐너 → 핸드오프 주기 생성)이 멈춰 있음. 이 상태는 `GET /crypto-live/arm` 의 `signalPipeline` 으로 그대로 노출된다.
- 다음 작업: 핸드오프 생성 러너(스캐너 신호 → handoff JSON) 복구. 승인 없이 신호를 만들어 넣지 않는다(가짜 신호 금지).

## 코인 완전자동 파일럿 (2026-12-09 19:20~19:40 KST)

### 왜 이 경로인가
`formula-paper-strategy-registry` → 핸드오프 경로는 **검증 통과 전략이 0개**(`entryCount=0`, queue `BLOCKED_DATA_NO_TRAIN_INPUT`, `MISSING_PRODUCER_OUTBOX`)라 설정만으로 열 수 없다.
그래서 이미 실검증된 실행 사슬(계획→인텔리전스→리스크→제출전 재검증→capability→어댑터→체결)에 **코인 실신호 생성기**만 붙였다. 주문 권한·상한·보호주문 규칙은 기존 안전 장치가 그대로 집행한다.

### 구현
| 파일 | 역할 |
|---|---|
| `api-server/src/services/crypto-auto-pilot.service.ts` | 신호 생성 + 계획 요청 + 실행기 (5분 주기) |
| `api-server/src/services/crypto-auto-pilot.service.test.ts` | 10/10 통과 |
| `api-server/src/index.ts` | `CRYPTO_AUTO_PILOT_ENABLED=true` 일 때 기동 |
| `scripts/enable-live-trading.sh` | 무장 시 `CRYPTO_AUTO_PILOT_ENABLED` + 사용자 ID 주입 |
| `trade-automation-risk.service.ts` | `normalizeTradingPolicy` 가 `cryptoLiveArm` 을 **버리던 버그** 수정 |

### 신호·리스크 규칙 (닫힌 5분봉만, 재도색 없음)
- 진입: EMA20/EMA50 추세 + 직전 20봉 고가/저가 돌파 + 거래량 ≥ 20봉 평균 × 1.2
- 현물(Upbit) = BUY, 선물(Bitget) = LONG/SHORT, 3배 격리
- 손절 = 2×ATR14, 목표 = 4×ATR14 (R:R 1:2)
- 1회 주문 10,000원(무장 상한 20,000원 이내), 하루 2계획, 종목별 4시간 쿨다운
- 무장 만료·긴급정지·잔고 읽기 실패 시 **주문하지 않음**(fail-closed)

### 실검증 (실계좌, 실신호 계산)
1. 무장 없음 → `NO_ARM` (주문 0건)
2. 전역 긴급정지 → `STOPPED`
3. 4개 레인 실캔들 200봉 계산 → `NO_SIGNAL`(BTC/ETH/ETHUSDT), `SKIPPED_COOLDOWN`(당일 수동 BTC 계획)
4. 계획→자동승인→주문→실행 순서는 단위 테스트로 고정(`createPlan → beginAutomaticPlan → createOrder → execute`, `EXECUTED_ACCEPTED`)
5. 리스크 차단 시 `PLAN_BLOCKED` + 차단코드 기록, 주문 0건
6. 인프로세스 루프 동작 확인(pm2 로그 `[crypto-auto-pilot] NO_SIGNAL ...`)

### 남은 한계 (정직하게)
- **현물(Upbit)에는 거래소 손절주문을 붙일 수 없다** → 선물은 진입과 동시에 TPSL 부착(검증 완료), 현물은 자동 청산 워커 담당(별도 검증 필요)
- 신호가 드물어(돌파+거래량) 하루 0~2건 수준. 억지로 임계값을 낮추지 않았다

## 2026-12-10 — 항목 3: paper_journal 0건 파이프라인 복구 (실측)

### 원인 사슬(데이터로 확인)
1. `automaticPaperLegacyEpochIsolationReadiness` 가 Paper epoch 격리 판정에서
   - 실거래 계획·주문을 Paper 레거시로 오판(`AUTOMATIC_PAPER_EPOCH_NON_LEGACY_PLAN`)
   - QA 카나리(TRADING_CORE_QA_CANARY) 17쌍을 정산 이력으로 계산
   - 주문이 없는 계획 10건을 카디널리티 위반으로 처리
   - 거부/취소 종결 주문 3건을 미확정으로 처리
   → 4시장 자동모의지갑 생성이 영구 차단(`ADMIN_PAPER_MARKET_WALLET_MISSING`).
2. 통합저널 `GET /paper-journal/unified-ledger` 가 500.
   원인: 업비트 사고 주문(uuid 38e60c1d… )이 저장 행에서는 `KRW-BTC`, 계좌이력에서는 `BTC` 로
   내려와 `JOURNAL_EXTERNAL_SCOPE_IDENTITY_CONFLICT` 로 전체 읽기가 차단.
   (수정 전에는 `handleError` 가 원인을 로그에 남기지 않아 추적 불가였다.)

### 수정
- `member-auto-trading-background-worker.service.ts`
  - Paper 이력만 판정(`automaticPaperHistoryReader` 가 `accountMode==='paper'` 로 스코프)
  - QA 카나리 계획·주문은 정산에서 제외하고 `qaCanaryPlanCount`/`qaCanaryOrderCount` 로 노출
  - 주문 없는 계획은 `unpairedPlanCount` 로 보존하되 비정산 처리
  - 종결 무체결 주문(REJECTED/CANCELED/EXPIRED/FAILED) 허용, 미종결·중복체결은 계속 차단
- `automatic-paper-journal-mirror.service.ts`
  - 비교 시 통화 접두어 제거(`KRW-BTC` ≡ `BTC`), 저장 행은 재작성하지 않음
- `routes/paper-journal.ts`
  - `handleError` 500 원인을 서버 로그에 기록(응답 본문에는 미노출)

### 검증 결과
| 항목 | 결과 |
|---|---|
| 4시장 자동모의지갑 | domestic_stock/us_stock/crypto_spot/crypto_futures 각 1,000,000원 ready=true, blockers=[] |
| 통합저널 | 200, trades=193→375, integrityIssues 4(모두 `TRADE_QUANTITY_MISMATCH`, paper-sj-bitget 수동 보호주문 흔적) |
| 저널 쓰기 | `POST /paper-journal/import-account-history` imported=209, conflicts=0, failed=0 |
| 저널 읽기 | `GET /paper-journal/snapshot` records 50건(커서 페이지) |
| 멱등성 | 7D 재실행 imported=0 / unchanged=88 |
| provider | upbit READY, bitget READY / kiwoom PARTIAL(`HISTORY_NORMALIZATION_PARTIAL`), toss UNAVAILABLE(`TOSS_ACCOUNT_NOT_FOUND`) |
| 회귀 테스트 | journal-mirror 19/19, worker 125/126(1건은 번들 경로 기존 오류) |

### 사고 기록(숨김 없음)
- 정책 조회 404 응답을 PUT 에 그대로 사용해 owner 정책이 초기화됨.
  `confirmation.acknowledged=true` 포함해 재저장: mode=automatic, automaticEnabled=true,
  4시장 true, upbit/bitget/kiwoom true, 전략 4종, totalCapital 1,000,000, maxOrder 20,000,
  maxDaily 5, lever 3, cryptoLiveArm=null. DB 재조회로 반영 확인(원본과 다를 수 있어 필요 시 조정).

### 남은 일
- kiwoom `HISTORY_NORMALIZATION_PARTIAL` 정규화 보완, toss 계좌 미연결.
- `TRADE_QUANTITY_MISMATCH` 4건은 주문·체결·잔여 수량 대조 로직 보완 대상(읽기 차단 아님).
- 자동 Paper 워커(PAPER_ONLY) 가동 여부 결정 → paper 체결 → 저널 자동 기록까지 실검증.

## 2026-12-10 — 항목 1·2: 페이퍼 체결→저널 실검증 + 주식 이력 정규화

### 1) 페이퍼 체결 → 저널 저장 파이프라인 (실주문 0)
- 실업비트 시세로 페이퍼 롱 진입(67,455,404원) → +2% 청산 → 저널 1건(순손익 +3,692.14원)
- `POST /paper-journal/sync` → uploaded 6 / conflicts 0 / failed 0 → `paper_journal_entries` 210행(검증건 `paper_journal_1y34g50`)
- 자동 Paper 워커 기동: `MEMBER_AUTO_TRADING_PAPER_ONLY_ENABLED=true`(기존 pm2 env 전부 보존 재시작) → `started with explicit Paper-only activation; Live override blocked`
- 자동 진입은 상류에서 막힘: `BACKGROUND_PAPER_HANDOFF_STALE`, `FORMULA_PAPER_REGISTRY_NOT_CONFIGURED`, `PAPER_STATE_SNAPSHOT_MISSING`, `ALPHA_HANDOFF_MISSING` → `newEntriesFailClosed: true` (가짜 신호 미생성)
- 발견 버그: 페이퍼 엔진이 `KRW-BTC` 를 `INVALID_SYMBOL` 로 거부(허용 `[A-Z0-9]{2,20}`) → 현물 페이퍼 화면 붙일 때 접두어 제거 필요

### 2) 주식 페이퍼 이력 정규화
- 원인: 키움이 거래 없는 날에도 **모든 필드가 빈 문자열인 자리표시 행**을 반환 → 정규화 실패로 계산되어 `HISTORY_NORMALIZATION_PARTIAL` + `truncated` → 국내 이력 전체가 0건 처리
- 수정: 빈 자리표시 행은 '거래 없음'으로 건너뜀(`readKiwoom`), 실패 샘플/원인 로깅 추가(`readKiwoom`, `readUpbit`)
- 검증: kiwoom **READY**(err null), upbit **READY**(30D 29건 / 7D 11건), bitget **READY**(77~180건)
- toss: **UNAVAILABLE `TOSS_ACCOUNT_NOT_FOUND`** — 토스 API 계좌 목록이 0건. 코드 문제가 아니라 토스증권 API 사용신청/계좌 활성화(무료 상태 미검증) 필요
- 회귀 테스트: journal-history 7/7 (빈 자리표시 행 케이스 신규 포함)

## 2026-12-10 — 항목 3: 통합저널 수량 불일치(`TRADE_QUANTITY_MISMATCH`) 정리

### 원인
- `tradeAutomationJournalPayloadsFromSnapshot` 이 주문의 저장된 `remainingQuantity` 를 그대로 사용.
- 과거 Paper 체결 주문 일부는 전량 체결 후 잔여수량을 갱신하지 않았다(예: 요청 0.002222 / 체결 0.002222 / 잔여 0.002222).
- 통합저널 정합성 검사는 `요청 = 체결 + 잔여` 를 요구하므로 4건이 `TRADE_QUANTITY_MISMATCH` 로 잡혔다.

### 수정
- 저장 주문은 고치지 않고, 저널이 파생하는 필드만 정의값(`요청 - 체결`)을 사용.
- 저장 값이 정의값과 다르면 `[unified-journal] stored remainingQuantity inconsistent` 로그로 사실을 남긴다(은폐 금지).
- 부분체결(요청 1 / 체결 0.4 / 잔여 0.6)처럼 정합적인 값은 그대로 보존.

### 검증
| 항목 | 이전 | 이후 |
|---|---|---|
| 통합저널 integrityIssues | 4 (`TRADE_QUANTITY_MISMATCH`) | **0** |
| 통합저널 trades | 375 | **376** |
| 회귀 테스트 | — | adapter 2/2, journal-history 7/7, journal-mirror 19/19, worker 125/126(기존 1건) |

## 2026-12-10 — 작동 버튼 무장 → 긴급정지 실검증 (실주문 0)

| 단계 | 요청/관측 | 결과 |
|---|---|---|
| 무장 | `POST /crypto-live/arm` (20,000원 상한, TTL 60분) | 200, `armed:true`, markets `CRYPTO_SPOT/CRYPTO_FUTURES` |
| 게이트 수렴 | 감독 프로세스 20초 주기 | `armed → 실거래 게이트 OPEN` (24 env keys), `LIVE/REAL/AUTO=true`, `SPOT_LIVE_LIMITED`, `FUTURES_LIVE_LIMITED` |
| 파일럿 tick | 5분 실행기 | `NO_SIGNAL` (upbit KRW-BTC/KRW-ETH, bitget BTCUSDT/ETHUSDT) — 돌파 신호 없음, 주문 0 |
| 긴급정지 | `POST /trade-automation/emergency-stop` | 200, `emergencyStopped:true`, `newOrdersBlocked:true`, `autoRunState:KILL_SWITCH`, `auditRecorded:true` |
| 게이트 폐쇄 | 35초 내 | `LIVE/REAL/AUTO=false`, `FUTURES=NONE`, 무장 자동 해제(arm=null) |
| 복구 | `POST /trade-automation/resume` | 200, `em:false`, mode=approval, auto=false, arm=null (대기 상태) |

### 비용모델(항목 4) 현재 판정
- `costs.json` sha256 `5705ce51…f801444` 승인 해시 일치, `cost-table-parity.test.js` **8/8 통과**
- 5개 고정 시드 관측은 **실행기 미구현 + 연구 입력(producer outbox) 부재**로 n<30 → **INSUFFICIENT**. 수치를 만들어 기록하지 않음.
