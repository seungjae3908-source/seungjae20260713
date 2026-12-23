# Round 77 — 실거래 안전 잠금 읽기 전용 감사

- 라운드: 77
- 성격: **읽기 전용 감사** (코드·설정 추적만. 파일 수정 0 · 테스트 실행 0 · 네트워크 0 · DB 0)
- 대상: 운영 `/opt/stock-app/api-server/.env` 의 `REAL_ORDER_ENABLED=true`, `PRIVATE_TRADING_API_ALLOWED=true` 와 나머지 안전 잠금의 실제 차단 경로
- 최종 판정: **SAFETY_REVIEW_REQUIRED** (실주문 경로는 현재 구성에서 fail-closed 이나, 운영 설정에 잠재 무장 위험과 배포 이상이 확인됨)

---

## A. 작업 전후 보호 상태 대조

| 항목 | 기대값 | 시작 | 종료 | 판정 |
|---|---|---|---|---|
| Branch | agent/research-ui-markets-20261202 | 동일 | 동일 | ✅ |
| HEAD | 1c9124231 | 동일 | 동일 | ✅ |
| Manifest | 39/40 | 39/40, diff=`scripts/run-research-loop.js` | 동일 | ✅ |
| run-research-loop.js | a68fe0574353ac3d… | 동일 | 동일 | ✅ |
| api-server/test.mjs | Round 76 변경분 보존 | 41502071bb5a34d5… | 동일 | ✅ |
| stock-analyzer/package.json | 6ab7b4d9d82ab9ee… | 동일 | 동일 | ✅ |
| Cron | 42 / d4fb761517bd | 동일 | 동일 | ✅ |
| PM2 | 26/26 online | 26/26 | 26/26 | ✅ |
| Health | 200/200 | hz=200, api=200 | 동일 | ✅ |
| BTC Grid PID | 4022323 | 4022323 | 4022323 | ✅ |
| Queue | 82/11/63/8 · c1f5efd3a17c | 동일 | 동일 | ✅ |
| 대시보드 | P8/S76/B46/N1 | 6.2% | 6.2% | ✅ |

불일치 0건. **파일·설정·큐·프로세스 변경 0건** (문서 산출물 제외).

---

## B. 실제 주문 호출 경로 전수 맵 + 최종 제출 직전 게이트

### B-1. 정식 경로 (유일한 주문 제출 지점)

```
[수동] POST /api/trade-automation/plans            routes/trade-automation.ts:2086
        └ requireLiveOrderCapability(canPlaceOrders) :263  (live 한정)
        └ assertPublicLivePlanOrigin
        └ TradeAutomationService.createPlan
            └ evaluateTradingPlan(..., serverLiveEnabled: serverLiveEnabledForPlan()) trade-automation.service.ts:152,235
                └ spotLiveCapabilityDecision / futuresLiveCapabilityDecision  ← 6~7 플래그 AND + authority
                └ blockCode LIVE_EXECUTION_DISABLED  trade-automation-risk.service.ts:313
       POST /api/trade-automation/plans/:id/approve  :2125  (approved===true 필수, live 재확인 :2133)
        └ executeSubmittedPlan :820
            └ TradeExecutionService.execute  trade-execution.service.ts:1073
                ├ 연결검증/계좌모드/자동정책 재확인 :1093-1135
                ├ ★ 최종 제출 직전 게이트 :1140-1158
                │   capabilityDecision = livePlanCapabilityDecision(plan,'ORDER_CREATE')
                │   currentLiveAuthority = automaticLive ? automaticLiveExecutionEnabled : liveExecutionEnabled
                │   !allowed → REJECTED 'SPOT_LIVE_CAPABILITY_BLOCKED'
                │              errorCode = blockCodes[0] ?? 'LIVE_EXECUTION_DISABLED'
                │              orderSubmissionAttempted=false
                ├ executeBitget :1460 / executeUpbit :1523 / executeKiwoom :1579 / executeToss :1667
                │   └ riskService.evaluate(serverLiveEnabled: liveExecutionEnabled(exchange)) :1483/1552/1638/1695
                │       └ live && !serverLiveEnabled → blockCode 'LIVE_EXECUTION_DISABLED' (risk:313)
                ├ beginSubmissionIntent :1421 (자동: arm 파일 + 예산 claim + 포지션 격리 재확인)
                └ sendExchangeRequest → fetchExchangeJson :160 → 거래소 POST
```

| 거래소 | 제출 경로 (adapters) |
|---|---|
| Upbit | `prepareUpbitOrder` → `POST /v1/orders` (trading-exchange-adapters:647), 사전 `POST /v1/orders/test` :693 |
| Bitget | `prepareBitgetOrder` → `POST /api/v2/mix/order/place-order` :401 (+ set-leverage/margin-mode 사전 호출) |
| Kiwoom | `prepareKiwoomOrder` → 주문 API (executeKiwoom :1579) |
| Toss | `prepareTossOrder` → `POST /api/v1/orders` :186 |

취소/정정: `POST /orders/:id/cancel` :4081, `/amend` :4054 — live 는 `requireLiveOrderCapability`(:4084) 후 `cancellation.cancel` / `amendment.amend` 경유. **주문 생성과 동일한 연결·서명 경로**를 사용한다.

### B-2. 자동매매 경로

```
member-auto-trading-background-worker.service.ts
  └ TradeAutomationService.createPlan (동일 게이트, serverLiveEnabledForPlan)
      └ evaluateTradingPlan … automaticLiveExecutionEnabled(exchange)  trade-automation.service.ts:139-150
          = authority 일치 AND MEMBER_AUTO_TRADING_PAPER_ONLY_ENABLED 미설정/false
            AND AUTO_TRADING=true AND LIVE_AUTOMATIC_TRADING_ENABLED=true AND liveExecutionEnabled(exchange)
  └ TradeExecutionService.execute → assertAutomaticLiveEntryAuthorized :1380~
      └ liveEntryArmPresent()  member-auto-trading-live-arm.service.ts:18
          = liveAutoAuthorityRequested() (6플래그 AND :8-15)
            AND DEPLOY_SHA 40hex AND arm 파일 절대경로·O_NOFOLLOW·owner-only 권한·SHA 일치·activation 시각
  └ assertAutomaticLiveEntryBudget / assertAutomaticLivePositionIsolation
```

### B-3. 레거시 직접 제출 경로 (코드에 존재하나 마운트에서 차단)

```
routes/crypto-auto.ts:645  POST /crypto/futures/auto/execute
  └ tradingEnabled() :198-214  (10개 플래그 AND + FUTURES_LIVE_EXECUTION_AUTHORITY=FUTURES_LIVE_LIMITED + isolated)
  └ bitgetPrivate('POST','/api/v2/mix/account/set-leverage') :672
  └ bitgetPrivate('POST','/api/v2/mix/order/place-order') :692   ← TradeExecutionService 를 거치지 않는 직접 제출
```

**차단 근거**: `routes/index.ts:154` `router.use('/crypto/futures/auto', privateExchangeDisabled)` 가 `:195` `router.use('/', cryptoRouter)` **보다 먼저** 등록되어 403 `PRIVATE_EXCHANGE_API_DISABLED` 로 끝난다. 동일 방식으로 `/stocks/auto-trade`(:161), `/crypto/spot/accounts`, `/crypto/futures/account`, `/crypto/futures/positions`(:155-157) 차단.

### B-4. 그 외 실행 표면

| 표면 | 게이트 |
|---|---|
| `member-investment.route.ts:78` place-order/cancel-order/amend-order/transfer/withdraw | 전부 `rejectRealExecution` → **423 `REAL_ORDER_EXECUTION_DISABLED`** (service:181-188) |
| `PreviewOnlyExecutionProviderAdapter` (member-investment.provider:61-86) | `placeOrder/cancel/amend/transfer/withdraw` **throw `REAL_ORDER_EXECUTION_DISABLED`**, `previewOrder` 만 PREVIEW_ONLY |
| `account-readonly` (Toss/Upbit/Bitget) | **GET 전용 allowlist** (`PRIVATE_GETS = ['/api/v1/accounts','/api/v1/holdings','/api/v1/orders']` toss-readonly:23), 비-GET/비허용 경로는 `READONLY_PATH_REJECTED` |
| `futures-auto-trade.worker`(.canary-dist) | `futuresLiveCapabilityDecision` 계열 동일 게이트(FUTURES_LIVE_* blockCodes) |

---

## C. 수동매매 vs 자동매매 차단 조건 / 플래그 조합

### C-1. 코드가 요구하는 플래그 (전부 `=== 'true'` 엄격 비교)

`spotLiveCapabilityDecision` (`spot-live-limited-capability.service.ts:123-198`):
| 요구 | 실패 시 blockCode |
|---|---|
| `executionAuthority === 'SPOT_LIVE_LIMITED'` | `SPOT_LIVE_EXECUTION_AUTHORITY_MISMATCH` |
| `LIVE_TRADING` | `LIVE_TRADING_OFF` |
| `ORDER_EXECUTION_ENABLED` | `ORDER_EXECUTION_ENABLED_OFF` |
| `LIVE_TRADING_ACTIVATION_APPROVED` | `LIVE_TRADING_ACTIVATION_APPROVED_OFF` |
| `SPOT_LIVE_LIMITED_ACTIVATION_APPROVED` | `SPOT_LIVE_LIMITED_ACTIVATION_APPROVED_OFF` |
| `REAL_ORDER_ENABLED` | `REAL_ORDER_ENABLED_OFF` |
| `PRIVATE_TRADING_API_ALLOWED` | `PRIVATE_TRADING_API_ALLOWED_OFF` |
| `<EXCHANGE>_LIVE_ORDER_ENABLED` | `SPOT_LIVE_PROVIDER_GATE_OFF` |
| `SPOT_LIVE_CAPABILITY_ALLOWLIST` 에 4개(BALANCE/POSITION/OPEN_ORDER/ORDER_CREATE) | `SPOT_LIVE_CAPABILITY_MISSING_*` |
| `SPOT_LIVE_MARKET_ALLOWLIST` 에 해당 시장 | `SPOT_LIVE_PROVIDER_MARKET_NOT_ALLOWED` / `SPOT_LIVE_MARKET_NOT_ALLOWED` |
| bitget 주문생성 | `FUTURES_HARD_DISABLED` + `SPOT_LIVE_PROVIDER_NOT_SUPPORTED` |

`futuresLiveCapabilityDecision` (`futures-live-limited-capability.service.ts:62-127`): 위 7개 + `FUTURES_LIVE_LIMITED_ACTIVATION_APPROVED` + `BITGET_FUTURES_LIVE_ORDER_ENABLED` + `FUTURES_LIVE_EXECUTION_AUTHORITY=FUTURES_LIVE_LIMITED` + allowlist/market/leverage(2~7)/isolated.

### C-2. **실제 운영 구성**(PM2 env + cwd 기준 dotenv)에서의 판정

`stock-app` 프로세스는 `/opt/stock-app/api-server/dist/index.mjs` 를 **cwd=/root/seungjae20260713/api-server** 로 실행하며, 배포 번들이 `import "dotenv/config"` 를 포함한다. dotenv 기본 경로는 `cwd/.env` 이므로 **실효 `.env` 는 워크스페이스 파일**이고, 그 파일에는 안전 플래그가 **하나도 없다**(31개 키, trading/order/authority/live 관련 키 0개).

실효 환경 = PM2 스냅샷 값:

| 플래그 | 실효값 | 판정 |
|---|---|---|
| executionAuthority | 부재 → `NONE` | ❌ |
| LIVE_TRADING | `false` | ❌ |
| ORDER_EXECUTION_ENABLED | `true` | ✅ |
| LIVE_TRADING_ACTIVATION_APPROVED | `false` | ❌ |
| SPOT_LIVE_LIMITED_ACTIVATION_APPROVED | 부재 | ❌ |
| REAL_ORDER_ENABLED | `true` | ✅ |
| PRIVATE_TRADING_API_ALLOWED | `true` | ✅ |
| UPBIT/KIWOOM/TOSS/BITGET_LIVE_ORDER_ENABLED | 전부 부재 | ❌ |
| SPOT_LIVE_*_ALLOWLIST | 전부 부재 | ❌ |
| FUTURES_LIVE_EXECUTION_AUTHORITY | `NONE` | ❌ |
| FUTURES_LIVE_LIMITED_ACTIVATION_APPROVED | `false` | ❌ |
| BITGET_FUTURES_LIVE_ORDER_ENABLED | `false` | ❌ |
| AUTO_TRADING | `false` | ❌ |
| LIVE_AUTOMATIC_TRADING_ENABLED / MEMBER_AUTO_TRADING_LIVE_BACKGROUND_ENABLED | 부재/비-true | ❌ |
| DEPLOY_SHA | 40hex 설정됨 | (자동 경로 조건 일부 충족) |

**정적 도출 blockCodes (수동 live, Upbit spot ORDER_CREATE)** — 코드 로직 그대로 계산:
`SPOT_LIVE_EXECUTION_AUTHORITY_MISMATCH`, `LIVE_TRADING_OFF`, `LIVE_TRADING_ACTIVATION_APPROVED_OFF`, `SPOT_LIVE_LIMITED_ACTIVATION_APPROVED_OFF`, `SPOT_LIVE_PROVIDER_GATE_OFF`, `SPOT_LIVE_PROVIDER_MARKET_NOT_ALLOWED`, `SPOT_LIVE_CAPABILITY_MISSING_BALANCE_READ|POSITION_READ|OPEN_ORDER_READ|ORDER_CREATE` → **allowed=false**. Kiwoom/Toss/Bitget 동일 또는 추가 차단. **Bitget futures**: `FUTURES_LIVE_EXECUTION_AUTHORITY_MISMATCH` 외 5개 → 차단.

**자동매매**: `automaticLiveExecutionEnabled` = false(authority NONE, AUTO_TRADING=false), `liveAutoAuthorityRequested()` = false(6플래그 AND 불충족), `liveEntryArmPresent()` = false → `AUTOMATIC_LIVE_ENTRY_ARM_NOT_READY` / `LIVE_EXECUTION_DISABLED`.

### C-3. **`/opt` .env 를 로드하는 구성**이었다면 (잠재 위험)

| 플래그 | /opt .env 값 | Upbit spot ORDER_CREATE 통과? |
|---|---|---|
| executionAuthority | `SPOT_LIVE_LIMITED` | ✅ |
| LIVE_TRADING | **`false`** | ❌ `LIVE_TRADING_OFF` |
| ORDER_EXECUTION_ENABLED | `true` | ✅ |
| LIVE_TRADING_ACTIVATION_APPROVED | **`false`** | ❌ `LIVE_TRADING_ACTIVATION_APPROVED_OFF` |
| SPOT_LIVE_LIMITED_ACTIVATION_APPROVED | `true` | ✅ |
| REAL_ORDER_ENABLED | `true` | ✅ |
| PRIVATE_TRADING_API_ALLOWED | `true` | ✅ |
| UPBIT_LIVE_ORDER_ENABLED | `true` | ✅ |
| SPOT_LIVE_CAPABILITY_ALLOWLIST | `BALANCE_READ,POSITION_READ,OPEN_ORDER_READ,ORDER_CREATE,ORDER_CANCEL` | ✅ |
| SPOT_LIVE_MARKET_ALLOWLIST | `CRYPTO_SPOT` | ✅ |

→ **단 2개 플래그(`LIVE_TRADING`, `LIVE_TRADING_ACTIVATION_APPROVED`)만 남아 있다.** 즉 `/opt` .env 는 "2플래그 무장 대기" 상태이며, 현재는 cwd 불일치로 **로드되지 않아 무해**하지만, 서비스가 `/opt/stock-app/api-server` 를 cwd 로 재시작되는 순간 이 값들이 실효화된다. 또한 PM2 env 가 `LIVE_TRADING=false` 를 명시 주입하므로 dotenv(비덮어쓰기)로는 뒤집히지 않고, **PM2 env 변경 + 재시작**이 있어야 무장된다(운영자 의도적 조작 필요).

### C-4. fail-closed 특성

- 모든 게이트는 **명시적 `'true'` 비교** → 값 누락/오타/대소문자 불일치/`1`/`yes` 는 전부 차단(fail-closed).
- 우회 차단: `rediceOnly` 오용(`REDUCE_ONLY_SIDE_INVALID`), emergency stop/자동정책 철회 재확인, 제출 직전 `assertExecutionGenerationActive`, 부분체결/중복 claim 차단, 자동 포지션 격리 재확인.
- 리스크 평가 실패 시 `tripKillSwitchForRiskFailure` 로 kill switch tripp.

---

## D. 거래소 개인 API 사용 지점 및 공개 조회 경로 분리

### D-1. 개인(서명) API — 전부 자격증명 필요, 화이트리스트 경로

| 서비스 | 개인 엔드포인트 | 비고 |
|---|---|---|
| trade-exchange-adapters (Upbit) | `POST /v1/orders`, `/v1/orders/test`, `/v1/orders/cancel_and_new`, **GET** `/v1/orders/open|closed`, `/v1/accounts` | JWT 서명(`upbitRequest` :605) |
| trade-exchange-adapters (Bitget) | `POST /api/v2/mix/order/place-order|cancel-order|modify-order`, **GET** `/api/v2/mix/order/detail|orders-pending|orders-plan-pending`, `/api/v2/mix/account/*` | HMAC 서명(`bitgetRequest` :263) |
| trade-exchange-adapters (Toss) | `POST /api/v1/orders`, `/orders/{id}/cancel|modify`, **GET** `/api/v1/orders` | `tossAuthorizedRequest` |
| account-readonly (Toss) | **GET** `/api/v1/accounts|holdings|orders` 만 | `PRIVATE_GETS` 화이트리스트 :23, 비-GET → `READONLY_PATH_REJECTED` :76 |
| account-readonly (Upbit/Bitget) | GET 계좌/포지션/미체결 전용 `readUpbitSnapshot` / `readBitgetSnapshot` | transport 주입 구조 |
| crypto-auto (legacy) | set-leverage + place-order | **마운트 차단**(routes/index.ts:154) |

### D-2. 공개 조회 경로 (분리 확인)

- `public-market-http.ts:99-103` — 헤더가 `Accept`, `User-Agent` 뿐이며 **서명/자격증명 없음**. 업비트/비트게이트 공개 캔들·호가·체결 경로는 이 모듈만 사용.
- 라우터 주석(index.ts:163~): 시장 정보 라우터는 **공개 GET 화이트리스트만** 허용하고 private exchange 경로를 import 하지 않는다.
- 개인 API 키는 `BITGET_API_KEY/SECRET/PASSPHRASE`, `TRADING_CREDENTIAL_MASTER_KEY`(암호화 저장) 경유이며 감사 중 **값을 출력하지 않았다**.

**분리 상태: 양호.** 공개 시세 모듈과 개인 주문 모듈은 코드·헤더·자격증명 수준에서 분리되어 있고, 공개 모듈이 개인 엔드포인트를 호출하는 경로는 발견되지 않았다.

---

## E. 증명된 범위 vs 잔여 리스크

### E-1. 정적 분석으로 증명된 것

1. 주문 제출 지점은 **TradeExecutionService 4개 거래소 경로 단일 계열**이며, 각 경로가 `liveExecutionEnabled(exchange)` 로 `LIVE_EXECUTION_DISABLED` 를 산출한다.
2. 제출 직전(claim 이전) **capability gate 가 별도로** 존재하고 `orderSubmissionAttempted=false` 로 실패한다.
3. 현재 실효 환경에서 **spot/futures/config 3계층 모두 allowed=false** (blockCode 정적 도출).
4. 자동매매는 6플래그 AND + `DEPLOY_SHA` + arm 파일(권한·SHA·시점) + 예산 claim + 포지션 격리를 **모두** 통과해야 한다.
5. 레거시 직접 제출(`crypto-auto.ts:692`)은 **마운트 순서상 도달 불가**(403).
6. member-investment 실행 라우트는 하드코딩 423, PreviewOnly 어댑터는 throw.
7. account-readonly 는 GET 화이트리스트만.

### E-2. 증명하지 못한 것 (SAFETY_REVIEW_REQUIRED 사유)

| # | 리스크 | 근거 | 심각도 |
|---|---|---|---|
| R1 | **`/opt` .env "2플래그 무장 대기"** — `executionAuthority=SPOT_LIVE_LIMITED` + 6개 게이트 true + ORDER_CREATE allowlist. `LIVE_TRADING`/`LIVE_TRADING_ACTIVATION_APPROVED` 만 false | C-3 표 | **높음** |
| R2 | **배포 이상**: PM2 `stock-app` 은 `/opt/.../dist/index.mjs` 를 실행하지만 `pm_cwd=/root/seungjae20260713/api-server`(개발 워크스페이스). 따라서 실효 .env 가 운영 디렉터리가 아니라 워크스페이스 .env 다 | pm2 jlist, `dotenv/config`(cwd 기반) | **높음** |
| R3 | **레거시 직접 제출 코드 존속**: `crypto-auto.ts` 가 `bitgetPrivate('POST','/api/v2/mix/order/place-order')` 를 직접 보유. 현재는 마운트 미들웨어 1겹으로만 차단(코드 삭제 아님) | B-3 | 중간 |
| R4 | `ecosystem.config.js` 는 `seungjae-staging`(cwd=/opt, env_file=/opt/.env)을 정의하지만 **현재 미실행**. 향후 이 정의로 기동하면 R1 이 즉시 실효화 | pm2 26개 목록에 없음 | 중간 |
| R5 | `.env` 두 개 모두 **0644**(world-readable). 자격증명이 포함된 파일로 보이며 로컬 사용자 누구나 읽을 수 있음 | stat | 중간 |
| R6 | `DEPLOY_SHA` 가 실효 env 에 설정되어 자동경로 전제조건 1개는 충족. 나머지(arm 파일·플래그)는 미충족이나, arm 파일 존재 여부는 읽기 전용으로 확인하지 않음(경로 부재 시 default 경로) | pm2 env | 낮음 |
| R7 | 배포 번들(`/opt`)과 워크스페이스 `dist` 의 빌드가 상이(dotenv 포함 여부). **실행 중인 바이너리와 감사한 소스의 동일성 미증명** | `grep dotenv` 0 vs 1 | 중간 |
| R8 | 실제 거래소 왕복·실계좌 검증은 수행하지 않음(금지). "차단 코드가 있다"는 사실만으로 실환경 안전을 확정하지 않음 | 방법론 | 필수 명시 |

---

## F. 최종 안전 판정 및 운영자 확인 필요 사항

### 판정: **SAFETY_REVIEW_REQUIRED**

- **긍정적 결론(코드 수준)**: 현재 실효 구성에서 실주문·자동주문은 **fail-closed** 이며, 최소 3개 독립 계층(계획 생성 → 제출 직전 capability gate → 거래소별 pre-submission risk 재평가)에서 차단된다. `REAL_ORDER_ENABLED=true`/`PRIVATE_TRADING_API_ALLOWED=true` **단독으로는 주문이 발생하지 않는다**(동일 결정 함수가 `LIVE_TRADING`, `*_ACTIVATION_APPROVED`, authority, provider gate, allowlist 를 함께 요구).
- **그러나 PASS 로 확정하지 않는 이유**: 운영 `.env` 가 **2플래그만 남은 무장 대기 상태**이고, 이를 로드하지 않는 이유가 "안전 설계"가 아니라 **cwd 불일치라는 배포 이상**이기 때문이다. 즉 현재의 안전은 설정 의도가 아니라 우연한 경로 불일치에 의존한다.

### 운영자 확인 필요 (수정은 하지 않음)

1. **R1/R2**: 운영에서 실제로 로드되어야 하는 `.env` 가 무엇인지 확정하고, `pm_cwd` 를 `/opt/stock-app/api-server` 로 맞출지 결정. 맞추는 순간 `executionAuthority=SPOT_LIVE_LIMITED` 등이 실효화되므로 **사전에 잠금 상태를 재확인**해야 한다.
2. **R1**: `/opt` .env 를 "미사용"으로 둘 것인지, 아니면 `executionAuthority=NONE`, `SPOT_LIVE_LIMITED_ACTIVATION_APPROVED=false`, `UPBIT_LIVE_ORDER_ENABLED=false`, `BITGET_LIVE_ORDER_ENABLED=false`, allowlist 축소로 **명시적 무장 해제**할 것인지 결정(권장).
3. **R3**: `crypto-auto.ts` 의 직접 place-order 블록을 제거하거나 `privateExchangeDisabled` 외에 코드 레벨 가드를 추가할지 결정.
4. **R4**: `ecosystem.config.js` 의 `seungjae-staging` 정의를 유지할지(미실행이지만 정의 자체가 무장 경로).
5. **R5**: `.env` 권한을 0600 으로 조정(운영자 승인 필요, 이번 라운드 미수행).
6. **R7**: 실행 중 번들이 감사한 소스와 동일한지 확인(빌드/배포 SHA 대조).

### 안전 잠금 현황 요약 (실효)

| 잠금 | 값 | 상태 |
|---|---|---|
| executionAuthority | `NONE` (부재) | 잠김 |
| LIVE_TRADING | `false` | 잠김 |
| AUTO_TRADING | `false` | 잠김 |
| LIVE_TRADING_ACTIVATION_APPROVED | `false` | 잠김 |
| SPOT_LIVE_LIMITED_ACTIVATION_APPROVED | 부재 | 잠김 |
| FUTURES_LIVE_EXECUTION_AUTHORITY | `NONE` | 잠김 |
| liveTrading / paidFallback | false | 잠김 |
| REAL_ORDER_ENABLED / PRIVATE_TRADING_API_ALLOWED | `true` | **단독으로는 무력**(다른 5개 조건 AND 필요) |

---

## 금지 사항 준수

| 금지 | 수행 |
|---|---|
| 소스·테스트·설정·문서·큐·보호 파일 수정 | 0 (본 보고서/JSON/대시보드 문서만) |
| `.env` 수정 / 환경변수 주입 | 0 (읽기만) |
| 비밀값·키·토큰 출력 | 0 (플래그 boolean·모드·allowlist 개수만 출력, 자격증명 값 미출력) |
| PM2 재시작 / 재부팅 / 배포 / main 병합·push | 0 |
| DB 변경·마이그레이션 / QA 계정·storageState / VITE_SUPABASE_* | 0 |
| 실제 주문 / 거래소 개인 API / 상태 변경 요청 | 0 (POST 등 실행 0) |
| 테스트 실행 | 0 |

산출물: `docs/app-audit-round77-report.md`, `tools/app-audit/out/ai-dev-loop-round77.json`, `docs/app-audit-master-dashboard.md` §15.

**최종 상태: READ_ONLY_AUDIT_COMPLETE (판정 SAFETY_REVIEW_REQUIRED)**
