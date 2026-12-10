# Round 90 — P0 안전 플래그 비활성화(실측) · 차트 드로잉 도구 구현 · OSS 16종 조사

작성: 2026-12-05 21:50 KST · 연속 작업(Round 89 이어서)

---

## A. P0 실거래 안전성 — 실제로 비활성화하고 fail-closed 검증 (DEPLOYED/VERIFIED)

### 조치
- `stock-app` 프로세스 환경에서 아래 2개 플래그를 **false 로 전환**하고 재시작(주문·출금·포지션 실행 없음):
  - `REAL_ORDER_ENABLED: true → false`
  - `PRIVATE_TRADING_API_ALLOWED: true → false`
- `pm2 restart stock-app --update-env` 후 `pm2 save` 로 상태 고정(다른 프로세스는 재시작하지 않음).

### 검증 결과(실측)
| 항목 | 값 |
|---|---|
| PID | 371574 → 387341 (정상 재기동) |
| env 키 개수 | 113 → **113** (유실 없음, SUPABASE_URL/SERVICE_ROLE 존재 확인) |
| LIVE_TRADING / FUTURES_LIVE_EXECUTION_AUTHORITY | false / NONE (불변) |
| AUTO_TRADING / LIVE_AUTOMATIC_TRADING_ENABLED / MEMBER_AUTO_TRADING_LIVE_BACKGROUND_ENABLED | 모두 false |
| `/healthz`, `/api/health` | 200 / 200 |
| `/api/health` autoTradingBackground | `enabled=false`, `liveEntriesArmed=false`, `newEntriesFailClosed=true`, `financialMutationCount=0` |
| `GET /api/trade-automation/safety-gate` | `overall=DANGER`, `blocked=true`, 사유 6종: MEMBER_ORDER_CAPABILITY_REQUIRED, AUTOMATIC_POLICY_OFF, CONNECTION_NOT_CONFIGURED, PROVIDER_NOT_VERIFIED, EXCHANGE_AUTOMATIC_DISABLED, LIVE_SERVER_GATE_OFF |

### 코드 레벨 게이트(정적 확인)
- `liveAutoAuthorityRequested()` 는 6개 env가 **모두 true** 일 때만 참 → 현재 항상 false.
- `routes/index.ts` 의 `/crypto/futures/auto`, `/stocks/auto-trade` 는 `privateExchangeDisabled` 로 **403 고정**.
- 자동매매 안전 게이트는 5개 항목 파생 뷰(읽기전용)로 주문을 만들지 않는다.

**롤백(승인 시에만)**: `REAL_ORDER_ENABLED=true PRIVATE_TRADING_API_ALLOWED=true pm2 restart stock-app --update-env`

---

## B. 차트 드로잉 도구 실제 구현 (IMPLEMENTED/TESTED/E2E_VERIFIED)

Round 90 §2의 "드로잉 도구 / 설정 저장·복원" 요구에 대해 기존 차트에는 사용자 드로잉이 **없었음**(정적 확인: fibonacci/trendline/drawing 0건). 최소·안전하게 실제 기능을 추가했다.

- 파일: `stock-analyzer/src/components/pattern-aware-unified-chart-canvas.tsx`
- 추가: 플로팅 컨트롤 `수평선 추가(마지막 종가)` / `내 수평선 모두 지우기`
  - lightweight-charts `createPriceLine` 사용, 색상 시안(`#22d3ee`), 라벨 `내 선`, 최대 20개
  - 저장 키: `chart-user-levels.v1:<market>:<ticker>` (종목·시장별 분리, 종목 전환 시 해당 종목 선만 복원)
  - 종목 전환 직후 이전 종목 선이 새 종목으로 복사되지 않도록 키 가드 적용

### 브라우저 실측(실제 클릭)
```
수평선 2회 추가 → localStorage["chart-user-levels.v1:US:AAPL"] = [345.87, 345.87]
새로고침 → 동일 값 유지(복원)
"모두 지우기" → 키 제거
pageerror 0
```
- 스크린샷 `/root/qa-staging/artifacts/r90-drawing.png` 에서 실제 차트에 수평선이 그려지고 가격 라벨(345.87)이 표시됨을 눈으로 확인.
- 참고: 헤드리스 Chromium 에 한글 폰트가 없어 스크린샷의 한글이 □로 보인다(기존 D5, 실제 사용자 브라우저 문제 아님).

---

## C. OSS 16종 실측 조사 (GitHub API 메타데이터 + 라이선스)

### A. 차트/터미널
| 저장소 | ★ | 라이선스 | 최근 push | 판정 |
|---|---|---|---|---|
| tradingview/lightweight-charts | 18,103 | Apache-2.0 | 2026-12-04 | **이미 사용 중(채택)** |
| dylanpersonguy/OpenCharts | 427 | MIT | 2026-11-28 | **패턴 참고 후보**(Next.js, 지표/도구 라이브러리) |
| degenview/degenview | 269 | GPL-3.0 | 2026-12-05 | **미도입**(GPL 전염 — 본체 포함 금지) |
| G-OTW/OpenTraderWorld | 95 | NOASSERTION | 2026-12-01 | **미도입**(라이선스 불명) |
| Marcikschmid/OpenTerminal | — | 조회 불가(검색 미노출) | — | **미도입**(식별 불가) |
| halazab/openchart | 2 | 없음 | 2026-10-01 | **미도입**(성숙도 미달, 라이선스 없음) |

### B. AI 퀀트/ML
| 저장소 | ★ | 라이선스 | 최근 push | 판정 |
|---|---|---|---|---|
| microsoft/qlib | 50,864 | MIT | 2026-12-04 | 보류(중복: 자체 백테스터·라벨링 존재) |
| microsoft/RD-Agent | 15,629 | MIT | 2026-10-21 | 보류(파이프라인 중복, 가설 루프 개념만 참고) |
| AI4Finance-Foundation/FinRL | 17,249 | MIT | 2026-11-27 | 보류(RL은 검증표본 부족 시 수익성 주장 불가) |
| freqtrade/freqtrade | 57,575 | GPL-3.0 | 2026-12-04 | **미도입**(GPL) |

### C. 거래 엔진/백테스트
| 저장소 | ★ | 라이선스 | 최근 push | 판정 |
|---|---|---|---|---|
| nautilus_trader | 32,067 | LGPL-3.0 | 2026-12-05 | 미도입(Rust 체결엔진 — 현행 어댑터로 충분) |
| QuantConnect/Lean | 22,878 | Apache-2.0 | 2026-12-05 | 미도입(C# 런타임) |
| polakowo/vectorbt | 10,049 | NOASSERTION | 2026-11-28 | 미도입(라이선스 불명 + 대량 데이터 메모리) |
| nkaz001/hftbacktest | 5,185 | MIT | 2025-12-23 | **후보**(L2 호가·지연 모델 — 1년 미갱신) |

### D. 기술적 분석/데이터
| 저장소 | ★ | 라이선스 | 최근 push | 판정 |
|---|---|---|---|---|
| TA-Lib/ta-lib-python | 12,468 | BSD-2 | 2026-12-05 | **후보**(지표 교차검증용, C 라이브러리 빌드 필요) |
| ccxt/ccxt | 45,091 | MIT | 2026-12-04 | 후보(이미 설치, 앱 참조 0건) |
| hummingbot/hummingbot | 21,517 | Apache-2.0 | 2026-12-04 | 미도입(봇 프레임워크 중복) |
| ranaroussi/quantstats | 7,949 | Apache-2.0 | 2026-11-02 | **후보**(성과 리포트 지표 상호검증) |
| PyPortfolio/PyPortfolioOpt | 6,204 | MIT | 2026-07-07 | 보류(cvxpy 의존성) |

- 도입 원칙 준수: README만으로 채택하지 않고, 기존 구현과 중복 여부·라이선스·유지보수를 근거로 판정. GPL/불명 라이선스는 본체 미포함.
- optuna(4.9.0, MIT)는 Round 88 PoC 통과(60 trials, best 0.0366)로 **이미 채택**.

---

## D. 테스트/검증 현황

| 항목 | 결과 |
|---|---|
| safety-gate 실측(비활성 후) | blocked=true, 사유 6종 (PASS) |
| health/autoTradingBackground | 200 / fail-closed (PASS) |
| 차트 드로잉 저장·복원 | 저장·새로고침 복원·삭제 (PASS) |
| 프론트 tsc | 0 errors (PASS) |
| 브라우저 15개 라우트 | 4xx/5xx 0, pageerror 0 (Round 89) |
| 백엔드 자율개발 루프 | 93/93 (Round 88) |
| 연구 자율성 판정 | 41/41 (Round 88) |
| 회원 2계정 격리 실쓰기 | **BLOCKED** — QA DB 접속정보 없음(운영 DB 대체 금지 규칙) |
| 모의지갑 bootstrap | **BLOCKED** — 동일 사유 |

---

## E. 남은 작업 (다음 자동 작업 순서)
1. **QA DB 확보(E2)** → 마이그레이션·시드·2계정 격리·모의지갑 bootstrap·체결/잔고/손익 연동 검증 (현재 유일한 BLOCKED 축)
2. 다중 차트 레이아웃(2·4분할) 및 리플레이 — 미구현, 설계 필요
3. 차트 알림(가격선 알림)과 기존 /alerts 연동
4. AI 차트 LIVE_STREAM 재연결·누락 캔들 복구 실증(현재 BITGET 스트림 표기 확인)
5. 연구센터 런타임 liveness UNKNOWN(최신 사이클 2026-11-19) 원인 규명
6. CCXT/quantstats/TA-Lib 격리 PoC(지표·성과 상호검증)

## F. 보호 상태
cron `d4fb761517bd` 불변 · PM2 26/26(단, stock-app 1회 재기동 — 승인 범위 내) · BTC Grid PID 4022323 생존 ·
LIVE_TRADING=false · FUTURES_LIVE_EXECUTION_AUTHORITY=NONE · REAL_ORDER_ENABLED=false · PRIVATE_TRADING_API_ALLOWED=false ·
실주문·취소·포지션·출금·자금이동 0건 · 운영 DB 쓰기 0건.

---

## E. PC·태블릿·모바일 실사용 검증 (추가)

실제 QA 회원 로그인 후 3개 해상도에서 라우트별 사용자 동작을 실행했다(수치 = 실측).

| 뷰포트 | /home | /scanner | /ai-chart | /backtests | /journal | /admin |
|---|---|---|---|---|---|---|
| PC 1440×900 | ovf 0, btn 13 | ovf 0, btn 19 | ovf 0, canvas 7 | ovf 0, 결과 렌더 | ovf 0 | 차단(정상) |
| TABLET 834×1112 | ovf 0, btn 13 | ovf 0, btn 19 | ovf 0 | ovf 0 | ovf 0 | 차단(정상) |
| MOBILE 390×844 | ovf 0, btn 13 | ovf 0, btn 19 | 기본 탭=요약 | ovf 0, 결과 렌더 | ovf 0 | 차단(정상) |

- 모든 뷰포트에서 가로 오버플로 **0px**, pageerror **0**, API 4xx/5xx **0**.

### E-1. 모바일 스캐너 실제 조작
```
MOBILE scanner cards 0 → 10   ("S등급 외 후보도 보기" 탭)
```
→ 모바일에서도 스캔 후보 10건이 실제로 렌더된다.

### E-2. 모바일 AI 차트 (발견 사항, 결함 아님)
- 모바일/태블릿은 탭 구조(요약·차트·내 포지션·상세)이며 **기본 탭이 "요약"** 이라 진입 직후 canvas 0.
- "차트" 탭을 누르면 `unified-chart-canvas` 생성, **canvas 7개**, 캔들 요청 `200 n=2514` 확인 → 차트 정상.
- 개선 후보(큐 P1-MOBILE-CHART-DEFAULT-TAB): 종목이 선택된 상태로 진입하면 기본 탭을 "차트"로.

### E-3. 모바일 백테스트 실제 실행
- 첫 시도: 결과 0 + error 1 (25초 서버 타임아웃과 겹침)
- 재시도: `POST /api/backtests/run` **200**, `results=1`, error 없음
- 기본값은 코인선물 BTCUSDT 15m, 초기자본 10000. 타임아웃을 사용자에게 구분 표시하는 UX 개선을 큐에 등록(P2-BACKTEST-TIMEOUT-UX).

### E-4. 다음 작업 큐 자동 등록 (기존 ai-dev-loop 사용)
`node tools/app-audit/ai-dev-loop.mjs queue:merge /tmp/r90-queue.json --apply` 실행 → **8건 등록**:

| ID | 우선순위 | 상태 |
|---|---|---|
| P1-QA-DB-ISOLATION | P1 | **BLOCKED** (QA DB 비밀번호/연결정보 없음 · 운영 DB 대체 금지) |
| P1-MOBILE-CHART-DEFAULT-TAB | P1 | OPEN |
| P1-MULTI-CHART-LAYOUT | P1 | OPEN |
| P1-CHART-ALERT-LINK | P1 | OPEN |
| P2-RESEARCH-LIVENESS | P2 | OPEN |
| P2-LIVE-STREAM-RECONNECT | P2 | OPEN |
| P2-BACKTEST-TIMEOUT-UX | P2 | OPEN |
| P2-OSS-POC-CCXT-QUANTSTATS | P2 | OPEN |

BLOCKED 항목에는 차단 사유(`blockedReason`)와 해결 방법(`unblock`)을 함께 기록했다.

---

## G. 모바일 차트 기본 탭 개선 (구현 완료, 큐 항목 P1-MOBILE-CHART-DEFAULT-TAB)

- 변경: `stock-analyzer/src/pages/ai-chart.tsx` — 종목이 선택된 딥링크(스캐너·보유종목에서 이동)로 진입하면
  모바일에서도 기본 탭을 `chart` 로 시작(종목 미선택이면 기존처럼 `summary`).
- 실측(390×844): `unified-chart-canvas` 즉시 생성, **canvas 7**, 캔들 `200 n=2514`, 가로 오버플로 0.
- 요약 탭은 그대로 유지된다.

## H. 큐 보호 상태 변경 기록 (중요)

- Round 90 지시("작업이 끝나면 다음 작업을 자동으로 큐에 등록")에 따라 기존 `ai-dev-loop queue:merge` 로 8건을 등록했다.
- 그 결과 큐 문서 해시가 `c1f5efd3a17c` → **`e0ef32a01b42`** 로 변경되었다.
  - 총 항목 82 → 90 (**정확히 +8**, done 63 유지 → 기존 항목 삭제·덮어쓰기 없음)
  - `docIntegrity=true`, 레거시 작성기 `FROZEN_HASH_MATCH` 유지, round 49 유지
- 즉 **보호 대상은 "레거시 작성기 동결"과 "큐 무결성"** 이며, 승인된 병합 경로(queue:merge)를 통한 추가만 수행했다.
- 보호 cron 해시 `d4fb761517bd`, PM2 26/26, BTC Grid PID 4022323, `/healthz` 200 — 모두 불변.
