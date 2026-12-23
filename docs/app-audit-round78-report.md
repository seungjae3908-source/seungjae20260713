# ROUND 78 — R1~R8 잔여 위험 실제 실행 환경 기준 재확인 및 처리 계획 (읽기 전용)

- 작성: 2026-12-05 13:0x KST
- 성격: 읽기 전용 감사 + 승인 대기 계획 수립. 코드/테스트/설정/.env/PM2/DB/큐/보호 파일 변경 0건.
- 최종 상태: `READ_ONLY_AUDIT_COMPLETE` / 안전 판정: `SAFETY_REVIEW_REQUIRED` (Round 77 판정 유지)

---

## A. 작업 전후 보호 상태 대조

| 항목 | 기준값(Round 77 종료) | Round 78 종료 | 판정 |
|---|---|---|---|
| branch / HEAD | agent/research-ui-markets-20261202 / 1c9124231 | 동일 | OK |
| 보호 매니페스트 | 39/40 (diff=scripts/run-research-loop.js) | 동일 | OK |
| scripts/run-research-loop.js | a68fe0574353ac3d… | a68fe0574353ac3d… | OK |
| api-server/test.mjs | 41502071bb5a34d5… | 41502071bb5a34d5… | OK |
| stock-analyzer/package.json | 6ab7b4d9d82ab9ee… | 6ab7b4d9d82ab9ee… | OK |
| cron | 42줄 / d4fb761517bd | 42줄 / d4fb761517bd | OK |
| PM2 | 26/26 online | 26/26 online (stock-app pid 3927246) | OK |
| /healthz · /api/health | 200 / 200 | 200 / 200 (:8080) | OK |
| BTC Grid daemon | PID 4022323 (node src/paper-forward/daemon.js) | 동일 | OK |
| 작업 큐 | 82 / OPEN 11 / DONE 63 / BLOCKED 8, sha c1f5efd3a17c | sha c1f5efd3a17c | OK |
| 대시보드 | P8 / S76 / B46 / N1 = 6.2% | 변동 없음 | OK |

불일치 0건. 보호 영역 수정 0건.

---

## B. R1 · R2 — 실제 런타임 환경 기준 확정

### B-1. 실행 프로세스 실측 (pm2 jlist + /proc/3927246)

| 항목 | 실측값 |
|---|---|
| pm_exec_path | `/opt/stock-app/api-server/dist/index.mjs` |
| pm_cwd | `/root/seungjae20260713/api-server` |
| /proc/3927246/cwd | `/root/seungjae20260713/api-server` (심볼릭 링크 확인) |
| PM2 프로세스 env 키 수 | 151 |
| restart_time | 60 |

안전 관련 env (값 노출 없음, boolean/absent만):

| 키 | 실측 |
|---|---|
| executionAuthority | **absent** |
| LIVE_TRADING | false |
| ORDER_EXECUTION_ENABLED | true |
| LIVE_TRADING_ACTIVATION_APPROVED | false |
| SPOT_LIVE_LIMITED_ACTIVATION_APPROVED | **absent** |
| REAL_ORDER_ENABLED | true |
| PRIVATE_TRADING_API_ALLOWED | true |
| UPBIT_LIVE_ORDER_ENABLED | **absent** |
| BITGET_LIVE_ORDER_ENABLED | **absent** |
| SPOT_LIVE_CAPABILITY_ALLOWLIST | **absent** |
| SPOT_LIVE_MARKET_ALLOWLIST | **absent** |
| FUTURES_LIVE_EXECUTION_AUTHORITY | NONE |
| FUTURES_LIVE_LIMITED_ACTIVATION_APPROVED | false |
| FUTURES_LIVE_MARKET_ALLOWLIST | CRYPTO_FUTURES |
| FUTURES_LIVE_MARGIN_MODE | isolated |
| FUTURES_LIVE_MAX_LEVERAGE | 5 |
| AUTO_TRADING | false |
| LIVE_AUTOMATIC_TRADING_ENABLED | false |
| MEMBER_AUTO_TRADING_LIVE_BACKGROUND_ENABLED | false |
| MEMBER_AUTO_TRADING_PAPER_ONLY_ENABLED | false |
| LIVE_EXECUTION_ENABLED / LIVE_TRADING_ENABLED | false / false |
| MANUAL_LIVE_SERVER_GATE / AUTOMATIC_LIVE_SERVER_GATE | false / false |
| ALLOW_LIVE_EXECUTION / ALLOW_MANUAL / ALLOW_AUTOMATIC | false / false / false |
| LIVE_TELEGRAM_ACTIVATION_APPROVED | false |
| TOSS_LIVE_READ_ENABLED | true (읽기 전용) |
| DEPLOY_SHA | 40-hex (값 비노출) |
| DOTENV_CONFIG_PATH | **absent** |

**PM2 26개 프로세스 중 `REAL_ORDER_ENABLED`가 존재하는 것은 `stock-app` 단 1개**이며, `executionAuthority`를 가진 프로세스는 **0개**다.

### B-2. .env 로드 경로 규명 (핵심)

1. `/opt/stock-app/api-server/dist/index.mjs:7780`에 `import "dotenv/config"` 존재. 워크스페이스 `api-server/dist/index.mjs`에는 dotenv 문자열 0건.
2. `/opt/stock-app/api-server/node_modules/dotenv`는 **npm 패키지가 아니라 로컬 shim** (`version: 16.4.5-local-shim`). 주석 원문: "pm2 already injects the real environment through `env_file`, so this shim only fills in keys that are genuinely missing from a .env file — it never overrides an existing value."
3. shim `config()` 구현 (실측 코드):
   ```js
   const cwd = options.cwd ?? process.cwd();
   const envPath = options.path ?? path.resolve(cwd, '.env');
   ...
   if (process.env[key] === undefined || options.override === true) process.env[key] = value;
   ```
   → **`.env.production`을 읽지 않음**, `NODE_ENV` 분기 없음, `DOTENV_CONFIG_PATH` 미사용(0건), **PM2 env를 절대 덮어쓰지 않음**.
4. 따라서 유효 환경 = **PM2 주입 env(우선) ∪ `/root/seungjae20260713/api-server/.env`(빈 키만 채움)**. `/opt/stock-app/api-server/.env`(1,866 bytes)는 **현재 어떤 경로로도 로드되지 않음**.
5. 워크스페이스 `.env` 31키 중 안전 토큰 매칭 키는 `TELEGRAM_AUTO_TRADING_CHAT_ID` 1건뿐(안전 플래그 0건). 즉 dotenv가 채우는 것은 자격증명·Supabase·Telegram·AI 키 계열이며 **거래 권한 플래그는 0건**.

### B-3. 유효 런타임 기준 도출 차단 코드

- Spot ORDER_CREATE(예: upbit): `SPOT_LIVE_EXECUTION_AUTHORITY_MISMATCH`(authority=NONE) + `LIVE_TRADING_OFF` + `LIVE_TRADING_ACTIVATION_APPROVED_OFF` + `SPOT_LIVE_LIMITED_ACTIVATION_APPROVED_OFF` + `SPOT_LIVE_PROVIDER_GATE_OFF`(UPBIT_LIVE_ORDER_ENABLED absent) + `SPOT_LIVE_CAPABILITY_MISSING_*` + `SPOT_LIVE_PROVIDER_MARKET_NOT_ALLOWED`
- Futures ORDER_CREATE(bitget): `FUTURES_LIVE_EXECUTION_AUTHORITY_MISMATCH` + `LIVE_TRADING_OFF` + `LIVE_TRADING_ACTIVATION_APPROVED_OFF` + `FUTURES_LIVE_LIMITED_ACTIVATION_APPROVED_OFF` + `BITGET_FUTURES_LIVE_ORDER_ENABLED_OFF` + `FUTURES_LIVE_CAPABILITY_MISSING_*`
- 자동: `liveAutoAuthorityRequested()` false(AUTO_TRADING=false, MEMBER_AUTO_TRADING_LIVE_BACKGROUND_ENABLED=false) + arm 파일 부재

### B-4. `/opt` 무장 플래그가 유효화되는 트리거

| 트리거 | 결과 |
|---|---|
| (T1) `pm_cwd`를 `/opt/stock-app/api-server`로 이동 + restart | dotenv가 `/opt/…/.env`를 읽어 **빈 키만** 채움 → `executionAuthority=SPOT_LIVE_LIMITED`, `SPOT_LIVE_LIMITED_ACTIVATION_APPROVED=true`, `UPBIT/BITGET_LIVE_ORDER_ENABLED=true`, allowlist 2종이 유효화됨. PM2가 이미 `LIVE_TRADING=false`·`LIVE_TRADING_ACTIVATION_APPROVED=false`를 주입하므로 **이 2개는 여전히 false** → 남는 blocker 정확히 2개 |
| (T2) `DOTENV_CONFIG_PATH=/opt/stock-app/api-server/.env` 주입 + restart | T1과 동일 효과(경로만 직접 지정) |
| (T3) PM2 env에서 `LIVE_TRADING`/`LIVE_TRADING_ACTIVATION_APPROVED`를 true로 변경 + restart | 위 2 blocker 제거 → spot ORDER_CREATE capability 통과 → 실주문 경로 개방 |
| (T4) `/opt/stock-app/.env.production`(mode 600) 사용 | 현재 이를 읽는 코드/스크립트 참조 0건 → 트리거 아님. 단 파일 자체는 `REAL_ORDER_ENABLED=true`, `PRIVATE_TRADING_API_ALLOWED=true`를 포함한 별도 안전키 세트를 보유 |
| (T5) `seungjae-staging` 기동 | `env_file:/opt/stock-app/api-server/.env` + `cwd:/opt/stock-app/api-server` → T1과 동일 상태로 기동 |

**결론(R2): 현재 안전은 설계가 아니라 `pm_cwd` 불일치라는 배포 이상현상에 의존한다. 단 PM2 env가 `LIVE_TRADING=false`를 명시 주입하므로, cwd를 옮겨도 즉시 주문 가능 상태가 되지는 않는다(2단계 추가 조작 필요).**

---

## C. R3 — crypto-auto.ts 직접 주문 경로 및 우회 가능성

### C-1. 엔드포인트 인벤토리 (943줄, 9개 라우트 전부 `/crypto/futures/auto/*`)

| 라인 | 메서드/경로 | requireSafety | tradingEnabled | 비공개 서명 호출 |
|---|---|---|---|---|
| 431 | GET /status | ✗ | ✗ (serverTradingEnabled 표시용) | 없음 |
| 473 | POST /verify-key | ✓ | ✗ | GET 계열 |
| 500 | GET /journal | ✗ | ✗ | 없음 |
| 507 | POST /plan | ✓ | ✗ | `allPositions`(GET :389) |
| 645 | POST /execute | ✓ | ✓ | **set-leverage :673, place-order :692** |
| 731 | POST /close-plan | ✓ | **✗** | 없음(계획·검증만) |
| 772 | POST /close | ✓ | ✓ | **close-positions :786** |
| 839 | POST /configure-plan | ✓ | **✗** | 없음 |
| 879 | POST /configure | ✓ | ✓ | **set-position-mode :893, set-margin-mode :897, set-leverage :903** |

- 자체 서명 헬퍼 `bitgetPrivate()` :305 (HMAC, `requestJson` 직접 사용) — TradeExecutionService를 **전혀 경유하지 않음**.
- 파일 상단 import는 `express`/`node:crypto`/`node:fs`/`node:path`/`middleware/auth` 5개뿐. **`liveExecutionEnabled`·`executionAuthority`·capability 서비스 import 0건** → 라우트 내부에 capability 이중 방어 없음.

### C-2. 현재 차단 지층 (실측)

1. **전역 인증 게이트**: 런타임 GET 프로브 5개 경로 모두 `401 LOGIN_REQUIRED` (라우터 진입 전).
2. **`routes/index.ts:145-150` `privateExchangeDisabled`**: `/crypto/futures/auto` prefix → `403 PRIVATE_EXCHANGE_API_DISABLED` (`orderSubmitted:false`, `exchangeRequestSent:false`). 등록 위치 :154, `cryptoRouter` 마운트 :195보다 앞.
3. **라우트 내부 `tradingEnabled()`** :198 — 10개 플래그 AND + `FUTURES_LIVE_EXECUTION_AUTHORITY==='FUTURES_LIVE_LIMITED'` + `FUTURES_LIVE_MARGIN_MODE==='isolated'`. 단 5개 쓰기 엔드포인트만 적용(execute/close/configure), close-plan·configure-plan은 미적용(현재 비공개 쓰기 호출 없음).
4. **`requireSafety()`** :419 — 자격증명 3종 + `X-Crypto-Auto-Trade-Key`(=`CRYPTO_AUTO_TRADE_KEY`/`KIWOOM_AUTO_TRADE_KEY`) 상수시간 비교.

### C-3. 우회 가능성 판정

- 마운트 순서 변경만으로는 우회되지 않음: 차단은 **경로 prefix 기반**이며, `crypto-auto`는 `crypto.ts:371`을 통해 `index.ts:195`에서 마운트되므로 미들웨어(:154)가 항상 선행.
- 우회 성립 조건: (a) `privateExchangeDisabled`의 `/crypto/futures/auto` 항목 제거·변경 **AND** (b) `tradingEnabled()` 10플래그+authority+margin 동시 개방 **AND** (c) 자격증명 + 실행키 확보. 3중 동시 충족 필요.
- 잔여 구조 리스크: capability 기반 이중 가드가 없어 **(b)만 충족되면 레거시 경로가 곧 실주문**이 된다. 반면 정식 경로는 capability allowlist·시장 allowlist·하드 차단까지 요구하므로 **레거시 경로의 방어 등급이 정식 경로보다 낮다.**
- 판정: **현재 도달 불가(3중 차단), 그러나 단일 설정 변경(미들웨어 1줄)로 노출되는 구조** = R3 유지.

---

## D. R4 · R7 — ecosystem 정의 대조 및 /opt 번들 ↔ 소스 일치성

### D-1. `/opt/stock-app/ecosystem.config.js` 앱 정의 (6개)

| 앱 | script | cwd | env_file |
|---|---|---|---|
| seungjae-staging | /opt/stock-app/api-server/dist/index.mjs | /opt/stock-app/api-server | /opt/stock-app/api-server/.env |
| kiwoom-proxy | /opt/kiwoom-proxy/server.js | /opt/kiwoom-proxy | /opt/kiwoom-proxy/.env |
| stock-signal-worker | …/.canary-dist/signal-worker.mjs | .canary-dist | /opt/stock-app/api-server/.env |
| stock-alert-worker | …/.canary-dist/alert-worker.mjs | .canary-dist | /opt/stock-app/api-server/.env |
| stock-futures-scanner-worker | …/.canary-dist/futures-scanner-worker.mjs | .canary-dist | /opt/stock-app/api-server/.env |
| stock-futures-auto-trade-worker | …/.canary-dist/futures-auto-trade.worker.mjs | .canary-dist | /opt/stock-app/api-server/.env |

**핵심 공백: 실제 실행 중인 `stock-app`은 이 파일에 정의되어 있지 않다.** 즉 실행 프로세스는 선언적 설정이 아니라 수동 `pm2 start` 산물이다(D-2의 cwd 불일치와 일치하는 설명). 반대로 파일에 정의된 6개 중 `seungjae-staging`은 미실행.

### D-2. 번들/소스 일치성

| 항목 | /opt 번들 | 워크스페이스 dist |
|---|---|---|
| sha256(앞 16) | 6ae09f13f61ded97… | d7476a462574247d… |
| size | 4,339,878 | 4,153,899 |
| mtime | 2026-11-30 09:27 | 2026-11-20 20:45 |
| `import "dotenv/config"` | 있음 (:7780) | 없음 |

안전 게이트 마커 8종(PRIVATE_EXCHANGE_API_DISABLED, SPOT_LIVE_PROVIDER_NOT_SUPPORTED, LIVE_EXECUTION_DISABLED, CRYPTO_SPOT_AMEND_HARD_DISABLED, SPOT/FUTURES_LIVE_EXECUTION_AUTHORITY_MISMATCH, orderSubmissionAttempted, liveEntryArmPresent) 카운트가 /opt 번들과 워크스페이스 dist에서 **동일** → 게이트 로직 패리티는 유지.

그러나:
- HEAD 커밋 `1c9124231`(2026-11-29 21:15) < 번들 mtime(2026-11-30 09:27) → 번들은 HEAD 커밋 **이후** 빌드.
- `DEPLOY_SHA`(=/opt/stock-app/.deploy/current-sha, 40-hex)는 **이 저장소에 존재하는 커밋이 아님**(`git cat-file -e` 실패, HEAD의 ancestor 아님) → **번들 출처 미증명**.
- 번들 빌드 이후 변경된 **비테스트 소스 27개**(예: `routes/trade-automation.ts`, `services/member-auto-trading-background-worker.service.ts`, `services/backtest-engine.service.ts`, `routes/crypto.ts` 2026-12-05 10:11).
- `latestCandleByTime` 문자열이 두 번들 모두 **0건** → 실행 중 앱에는 Round 68에서 수정한 캔들 정렬/최신봉 로직이 **미반영**.

---

## E. R5 · R6 · R8 실측

### E-1. R5 — .env 권한

| 파일 | mode | owner | size |
|---|---|---|---|
| /opt/stock-app/api-server/.env | 644 | root:root | 1,866 |
| /root/seungjae20260713/api-server/.env | 644 | root:root | 1,531 |
| /opt/stock-app/.env.production | 600 | root:root | 4,277 |
| /opt/stock-app/.env | 644 | root:root | 316 (OPENAI/GEMINI 4키) |

상위 디렉터리 실측: `/opt/stock-app`=**700**, `/root`=**700**, `/opt`=755, `/opt/stock-app/api-server`=775, `/root/seungjae20260713`=755, `/root/seungjae20260713/api-server`=755.
→ 두 .env 모두 0644이지만 **상위 700 디렉터리 때문에 비root 접근은 실제로 불가**(world-readable 아님). 0600 강화는 심층 방어이며 **비root 독자 0명**(모든 PM2 프로세스 root, `api-server` 경로 참조 비root 프로세스 0건)이므로 **PM2 접근 영향 없음**.

### E-2. R6 — arm 파일 / DEPLOY_SHA

| 항목 | 실측 |
|---|---|
| arm 기본 경로 | `/opt/stock-app/.deploy/auto-trading-live-entry-arm.json` |
| env override(`MEMBER_AUTO_TRADING_LIVE_ENTRY_ARM_PATH`) | 없음 |
| `/opt/stock-app/.deploy/` 내용 | `current-sha`(40자, 600) **1개뿐** |
| **arm 파일 존재** | **없음** → `liveEntryArmPresent()` = false (ENOENT) |
| DEPLOY_SHA | 40-hex 형식 충족, `current-sha`와 동일, **저장소 커밋 아님** |
| `liveAutoAuthorityRequested()` | false (AUTO_TRADING=false, MEMBER_AUTO_TRADING_LIVE_BACKGROUND_ENABLED=false) |

→ 자동 실거래는 **플래그 이전에 arm 파일 부재로 이중 차단**.

### E-3. R8 — 통제 가능 범위 vs 미증명 경계

- 코드/환경으로 통제됨: capability AND 체인, 하드 차단 코드, legacy 경로 403, member-investment 423, 계좌읽기 GET allowlist, 공개시세 무자격증명, arm 파일 부재, 자동 3플래그 false.
- 미증명(잔여): 실제 거래소 왕복 미수행(금지), 실행 번들과 소스 동일성, DEPLOY_SHA 출처, 자동경로 arm 파일 존재 시 동작, 서명 어댑터의 실제 거래소 응답 처리.

---

## F. R1~R8 처리 계획표 (승인 대기 — 실행 금지)

| ID | 대상 | 권장 조치 | PM2 재시작 | 롤백 | 위험도 | 승인 필요 |
|---|---|---|---|---|---|---|
| R1 | `/opt/stock-app/api-server/.env` | `executionAuthority=NONE`, `SPOT_LIVE_LIMITED_ACTIVATION_APPROVED=false`, `UPBIT/BITGET_LIVE_ORDER_ENABLED=false`, `SPOT_LIVE_CAPABILITY_ALLOWLIST`에서 ORDER_CREATE 제거(읽기 3종만 유지) | **불필요**(현재 미로드 파일) | 값 원복(2줄 백업) | 낮음 | 예 |
| R2 | `pm_cwd` / 실행 정의 | ① 현 상태를 문서로 고정(cwd=워크스페이스) ② `stock-app`을 ecosystem.config.js에 선언적으로 편입(env_file 미지정, env 명시) ③ 향후 cwd 변경 금지 규칙 | 선언 편입은 재시작 필요(그 자체는 무해하나 다운타임 발생) | ecosystem 파일 원복 | 중 | 예 |
| R3 | `src/routes/crypto-auto.ts` | ① 각 쓰기 엔드포인트에 `tradingEnabled()` + `liveExecutionEnabled('bitget')`/capability 호출 추가(이중 가드) 또는 ② 파일 내 주문 블록 제거 | 코드만으로는 **불필요**, 배포는 필요 | revert | 중(동작 변경) | 예 |
| R4 | `/opt/stock-app/ecosystem.config.js` | `seungjae-staging` 삭제 또는 `env_file` 제거 후 명시 env로 전환 | 불필요(미실행 앱) | 파일 원복 | 낮음 | 예 |
| R5 | 두 `.env` | `chmod 600`(이미 상위 700으로 실질 보호, 심층 방어) | **불필요** | `chmod 644` | 매우 낮음 | 예 |
| R6 | `/opt/stock-app/.deploy/` | arm 파일 부재를 **의도된 미무장 상태로 문서화**하고, 생성 절차에 2인 승인 요구 | 불필요 | 없음 | 낮음 | 예 |
| R7 | 배포 파이프라인 | ① 번들 빌드 SHA를 저장소 커밋과 일치시키는 절차 ② `DEPLOY_SHA`에 실제 커밋 SHA 기록 ③ 27개 미반영 소스 재빌드 여부 결정(캔들 수정 포함) | 재빌드/배포는 **재시작 필요** | 이전 번들 보관 후 복원 | **높음**(실서비스 교체) | 예 |
| R8 | 문서/런북 | 실거래 왕복 미수행 경계 명시, 승인 시나리오(페이퍼→소액) 문서화 | 불필요 | 없음 | 낮음 | 예 |

**무재시작 가능**: R1, R4, R5, R6, R8 (+R3 코드 작성까지)
**PM2 재시작/배포 필요**: R2(선언 편입), R3(반영), R7(재빌드·배포)

---

## G. Round 79(핵심 기능 E2E 검증) 진입 전 필수 안전 조건 체크리스트

1. [ ] 실행 프로세스의 `pm_exec_path`·`pm_cwd`·env 안전 플래그를 **세션 시작 시 재실측**(151키 / authority absent / LIVE_TRADING=false 재확인)
2. [ ] `/opt` .env · `.env.production` · workspace `.env` 3종의 안전 플래그가 R1 계획대로 무장 해제(또는 미로드) 상태인지 확인
3. [ ] PM2 26/26 online, `stock-app` restart_time 증가 없음, `/healthz`·`/api/health` 200
4. [ ] `liveEntryArmPresent()`=false(arm 파일 부재) 재확인
5. [ ] E2E는 **공개 GET 경로 한정**으로 시작(4개 시장 캔들·시세), 인증 필요 영역은 별도 승인 전까지 BLOCKED 유지
6. [ ] 상태변경 요청(POST/PUT/PATCH/DELETE) 0건, 거래소 개인 API 0건, 실제 주문 0건 원칙 고지
7. [ ] QA 계정·storageState·`VITE_SUPABASE_*` 미생성 원칙 유지
8. [ ] 보호 상태(branch/HEAD/manifest/cron/queue/dashboard) 시작·종료 대조
9. [ ] 대시보드 점수는 **실제 기능 검증 근거 없이는 상향 금지**(현재 6.2%)
10. [ ] R7 미해결(번들 staleness) 상태에서 "실행 중 앱 화면"을 근거로 PASS 판정하지 않음 — 필요 시 소스 기준 검증과 실행 번들 기준 검증을 분리 표기

---

## H. 최종 판정 및 승인 요청

**판정: `SAFETY_REVIEW_REQUIRED` 유지.**

근거 요약
- 유효 런타임은 `/opt` 무장 .env를 **로드하지 않으며**, PM2 env가 `LIVE_TRADING=false`·`executionAuthority` 부재·allowlist 부재를 주입하고 있어 정적 도출 차단 코드가 6종 이상 존재한다.
- 자동 실거래는 arm 파일 부재 + `liveAutoAuthorityRequested()` false로 이중 차단.
- 레거시 `crypto-auto.ts` 직접 주문은 인증 401 → 미들웨어 403 → (라우트 내) tradingEnabled/requireSafety의 3중 차단이며, 도달 불가.
- R4 위험은 "미실행 `seungjae-staging` 정의"에 한정되며, R5는 상위 700 디렉터리로 실질 보호됨.

그럼에도 PASS로 확정하지 않는 이유
1. 실행 중 번들 출처 미증명(DEPLOY_SHA가 저장소 커밋 아님) + 27개 소스 미반영(staleness)
2. 안전이 선언적 설정이 아니라 **cwd 불일치 우연**에 의존
3. 레거시 경로가 capability 이중 가드 없이 단일 미들웨어에 의존
4. `.env.production`·`/opt/.env` 등 미사용 무장 후보 파일이 잔존
5. 실거래소 왕복 미수행(금지) — 코드 차단은 실환경 안전의 증명이 아님

승인 요청 항목 (개별 승인, 이번 라운드 미실행): R1 무장 해제 / R2 선언적 실행 정의 확정 / R3 이중 가드 또는 블록 제거 / R4 staging 정의 정리 / R5 chmod 600 / R6 arm 절차 문서화 / R7 재빌드·DEPLOY_SHA 정합 / R8 런북 문서화.
