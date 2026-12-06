# 7차 자율 실행 사이클 — E2E-PAPER-LEDGER-CONSISTENCY

- 실행 시각: 2026-12-02 (KST)
- 선택: 6차 `next-task.mjs` 자동 선택 → `E2E-PAPER-LEDGER-CONSISTENCY`
- 범위: 초기자본 → 주문 → 부분/전체 체결·취소 → 수수료·펀딩비 → 포지션·잔고·손익 → 원장 저장 → API/UI 대조
- 원칙: 보호 조건 전부 유지(배포·PM2 재시작·main 병합·push·실주문 0건), 실제 결함만 최소 수정

## 1. 점검 결과 (실제 결함 1건 / 무결함 확인 5건)

| 항목 | 판정 | 근거 |
| --- | --- | --- |
| 부분체결(누적 체결수량) | **FIXED** | canonical evidence gate가 `sample.fill.status==='FILLED'`만 허용 → sampler가 이미 계산한 `PARTIALLY_FILLED`(요청 5, 체결 1)를 `CANONICAL_PAPER_OPEN_SAMPLE_REQUIRED`로 거부. 실제 체결수량 기준 회계가 원천 차단됨 |
| 부분청산 | 무변경 확인 | `actualQuantity=min(quantity, remaining)`, entryFee 비례배분, `cashChange=fillGross-exitCost-funding`. 부분→전체 청산 후에도 `cash == initial + realized` |
| 펀딩비 | 무변경 확인 | 8h/16h 두 부분청산 펀딩 합계 = `entryReferencePrice × 수량 × rate × 구간` 적분과 1e-6 이내 일치, 중복차감 없음 |
| 중복 이벤트 | 무변경 확인 | 동일 eventId(place/close/mark/candle) 재전송 시 state JSON 불변, fills 0, `duplicateEvent=true` |
| 재시작 복구 | 무변경 확인 | 부분청산 상태 JSON 왕복 후 mark+full close가 직접 실행과 account/positions/fills/journal/processedEventIds deepEqual |
| 현물/선물 분리 | 무변경 확인 | CRYPTO_SPOT: minimumOrderNotional·BUY/SELL·funding 0 / CRYPTO_FUTURES: fundingRate·leverage·marginMode·liquidationDistance 필수 |

### 수정 내용 (최소)
`api-server/src/services/manual-paper-canonical-contract.service.ts`
```diff
- requireEvidence(sample.status === 'OPEN' && sample.fill?.status === 'FILLED'
+ requireEvidence(sample.status === 'OPEN'
+   && ['FILLED', 'PARTIALLY_FILLED'].includes(sample.fill?.status)
```
- 하위 회계는 이미 `filledQuantity`/`filledNotional` 사용 → 추가 변경 없음.
- 테스트 전용 fixture(`manual-paper-canonical-contract.fixture.ts`)에 `partialEntry` 옵션 추가(DEPTH_PARTICIPATION, depth 1, 요청 5). 런타임 credit 없음.

### 부분체결 실측
- 요청 5 → 체결 1, 미체결 4
- commission = 100(체결 notional) × 0.001 = **0.1** (요청 500 기준 0.5 아님)
- cash 10,000 → **9,999.9**, requiredMargin = 100/leverage, 주문/포지션 수량 = 1
- 청산 시 `journal.initialQuantity=1`, settlement.quantity=1, `cash == 10,000 + netPnl`

## 2. 테스트/검증 (실행 증거)
- 신규 `api-server/src/services/paper-trading-ledger-consistency.test.ts` (9 tests)
  - 부분체결 수량·금액, 부분체결 청산 항등식, 부분청산 비례원가, 펀딩 적분, 중복 이벤트, 재시작 복구, 통계 crossfoot, 현물/선물 분리
- 백엔드 타입체크: **PASS**
- 백엔드 unit: **2795/2795 pass, 0 fail**
- 기존 paper-trading engine 회귀 포함 실행: **100/100 pass**
- 400-step 결정론적 fuzz(223 액션 적용): 불변식 위반 **0**
- 프론트 타입체크: **PASS**, 단위테스트 **373/373**, `vite build` **PASS**
- 증거 파일: `tools/app-audit/out/verification-round7.json`

## 3. 보호 대상 무결성 (전/후 동일)
- HEAD `1c9124231`, 크론 42줄 `d4fb761517bd`, BTC Grid 데몬 PID `4022323` 생존
- `crypto-futures-15m-funding-v2.json` `923103039780502db694…`
- `derivatives-suite-result.json` `c63bc2256862474e7eb6…`
- `protected-manifest.json` `de7a7335cbdc9f373cab…`, `FROZEN.sha256` `e9417a2f5a33c0764a7d…`
- Stage 2 SHA256SUMS 42/42 OK, PM2 26 online, `/api/healthz` 200(:8080)
- `executionAuthority=NONE`, `liveTrading=false`, 주문/배포/재시작/병합/push 0건, `run-research-loop.js` 미수정

## 4. BLOCKED 유지 (PASS 위장 금지)
- 인증 세션 읽기전용 200 스키마 검증(111건 미검증 API), 모바일·PC 실화면, `E2E-AUTHENTICATED-USER-FLOW`
- P0 `deploySha 6308c81d…` 계보 복구, 운영 배포·PM2 재시작·main 병합
- 자율 루프 스케줄러 배포, Stage 6 Holdout 1회 개봉, `run-research-loop.js` 해시 거버넌스
- Paper Forward 데몬 관측 지속(`PAPER_FORWARD_CONTINUE`, 채택 아님)

## 5. 큐 갱신 / 8차 자동 선택
- `E2E-PAPER-LEDGER-CONSISTENCY` → **DONE** (증거 링크 추가)
- 큐: total 22 / OPEN 6 / DONE 10 / BLOCKED 6
- 8차 자동 선택: **`E2E-AUTOMATION-WORKER-STATE`** (자동매매 화면 상태 ↔ 실제 워커 하트비트 일치)
