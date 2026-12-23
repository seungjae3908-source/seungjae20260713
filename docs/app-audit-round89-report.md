# Round 89 — 시그널 스캐너 실데이터 복구 · 13개 모듈 브라우저 실사용 검증

작성: 2026-12-05 (KST) · 연속 작업(Round 88 이어서)
상태: INVESTIGATED / IMPLEMENTED / TESTED / E2E_VERIFIED / DEPLOYED

---

## A. 이번 라운드에 실제로 찾아낸 결함 (도구 실행 결과 근거)

### F1 (P0, 데이터 결함) — AI 신호검색기가 **구조적으로 항상 0건**이었음
- 증상: `/scanner` 접속 후 25초가 지나도 "최신 검색 결과를 준비하고 있습니다"만 표시, 카드 0건.
- 근거: 브라우저가 실제로 보낸 요청
  `GET /api/market/scan?strategy=swing&timeframe=4H&...&market=KR&indicators=&grade=S`
  → `200`, `cards=0`, `outcome=VALID_ZERO_SIGNAL` (18.6초 소요)
- 원인: `signal-scanner.tsx` 의 요청 빌더가 `conditions: []` 로 **하드코딩**되어 있었고,
  URL 빌더가 `indicators = conditions.join(',')` 를 그대로 전송 → 지표 없이 평가 → 항상 0건.
- 실측 대조(같은 서버, 같은 토큰):

| 요청 | 결과 |
|---|---|
| `indicators=` (빈 값) + `grade=S` | cards **0**, VALID_ZERO_SIGNAL |
| `indicators=ma_breakout,volume_spike,ai_score` (프로필 조건) | cards **10**, CANDIDATES_AVAILABLE |
| 위 + `grade=S` | cards 0 (S등급 신호 없음 — 정상) |

- 수정: `conditions: [...profile.conditions]` (프로필의 시장·전략별 조건 전송),
  `telegram-signal-order.tsx` 의 동일 하드코딩도 함께 수정.
- 추가 결함 F2: 전체 등급 조회를 `grade=ALL` 로 시도 → 서버가 **400**. 서버는 `grade=S` 만 허용하므로
  전체 등급은 파라미터 생략으로 변경.

### F2-1 (UX) — S등급 0건일 때 탈출구가 없었음
- S등급 후보가 없는 것은 정상 상태(VALID_ZERO_SIGNAL)이지만, 사용자가 아무것도 볼 수 없었다.
- 수정: 0건 상태에 **"S등급 외 후보도 보기(A·B등급)"** 버튼 추가. 누르면 등급 필터 없이 조회.
- 실행 권한·주문과 무관(읽기 전용).

### E2E 검증 결과 (실제 Chromium, 실제 QA 회원 로그인)

```
SCAN 200 cards 0 VALID_ZERO_SIGNAL   (기본: S등급만)
버튼 클릭
SCAN 200 cards 10 CANDIDATES_AVAILABLE
cards rendered 10, zero-state 0, pageerror 0
```

→ **스캐너가 실제 시장 데이터로 후보 10건을 표시**한다(이전에는 구조적으로 불가능).

---

## B. 13개 모듈 라우트 실측 (인증 상태, PC 1440×900)

| 라우트 | 렌더 | API 4xx/5xx | pageerror |
|---|---|---|---|
| /home, /stocks, /scanner, /ai-chart, /backtests, /paper-trading, /journal, /auto-trading, /account, /telegram-order, /research-center, /alerts, /watchlist, /portfolio | 정상 | **0** | **0** |
| /admin | 정회원 정상 차단 | 0 | 0 |

### 백테스터 실행 E2E (실제 클릭)
- `백테스트 실행` 클릭 → `POST /api/backtests/run` **200**, 응답 85,150 bytes, 25초 내 결과 렌더
- 표시 지표 예: `총 수익률 -2.41%` (실데이터 계산 결과, 페이지 오류 0)

### 빈 상태 정직성 확인
- /alerts: "저장된 알림이 없습니다" · /watchlist: "관심종목이 없습니다" (정상 빈 상태)
- /research-center: "연구 산출물이 아직 연결되지 않았습니다(MISSING). 값을 0으로 표시하지 않습니다."
- /telegram-order: 파라미터 없는 직접 접근 시 "유효한 Telegram 주문 준비 링크가 아닙니다" (정상)

---

## C. API 실측 (신규 토큰으로 직접 호출)

| 엔드포인트 | 상태 | 내용 |
|---|---|---|
| `GET /api/research/overview` | 200 | schemaVersion `research-dashboard-overview-v1`, state.present=true, latestCycleAt=2026-11-19, 런타임 liveness=UNKNOWN(lastSuccessAt null) |
| `GET /api/paper-journal/four-market/status` | 200 | ready=false, blocker `MEMBER_PAPER_MARKET_WALLET_MISSING` (4시장 모의지갑 미생성) |
| `GET /api/paper-journal/analytics` | 200 | sampleSize 0, certainty=insufficient (거래 없음 — 0을 수익으로 위장하지 않음) |

**BLOCKED(규칙상 수행 불가)**: 4시장 모의지갑 bootstrap 과 회원 데이터 격리 실쓰기 검증은 운영 DB에
QA 데이터를 쓰는 작업이므로, 지시된 보호 규칙("운영 DB를 QA 목적으로 사용하지 말 것")에 따라 **수행하지 않았다**.
QA 전용 DB(E2~E10) 승인 후 검증 대상.

---

## D. 변경 파일

| 파일 | 변경 |
|---|---|
| `stock-analyzer/src/pages/signal-scanner.tsx` | 프로필 조건 전송, 등급 필터 상태 + 0건 탈출 버튼 |
| `stock-analyzer/src/lib/signal-scanner.ts` | `scannerRequestUrl(request, gradeOnly)` 로 등급 파라미터 분리, in-flight 키에 등급 포함 |
| `stock-analyzer/src/pages/telegram-signal-order.tsx` | 동일 하드코딩(`conditions: []`) 수정 |
| `/opt/stock-app/stock-analyzer/dist/public` | 빌드·배포 (백업 `public.bak.round89`, `public.bak.round89b`) |

- 프론트엔드 tsc: **0 errors** (수정 전/후 각각 확인)
- 배포: 정적 자산 교체(PM2 재시작 없음). `/healthz` 200, `/api/health` 200.

---

## E. 테스트 현황

| 구분 | 결과 |
|---|---|
| 프론트엔드 타입체크 | 0 errors (PASS) |
| 브라우저 E2E(15개 라우트) | API 오류 0, pageerror 0 (PASS) |
| 스캐너 E2E(S→전체등급) | 10 cards 렌더 (PASS) |
| 백테스터 E2E | POST 200 · 결과 렌더 (PASS) |
| 백엔드 자율개발 루프 | 93/93 (Round 88) |
| 연구 자율성 | 41/41 (Round 88) |
| 회원 격리 실쓰기 | **BLOCKED** (운영 DB QA 사용 금지 규칙) |

---

## F. 남은 작업 / 다음 자동 작업

1. **QA DB(E2) 승인** → 마이그레이션·시드·회원 2계정 격리 실쓰기 검증(현재 유일한 BLOCKED 축)
2. 4시장 모의지갑 bootstrap 흐름을 QA DB에서 검증(멤버 ready=false 해소)
3. 연구센터 런타임 liveness `UNKNOWN` 원인(스케줄러 연결) 확인 — 최신 사이클 2026-11-19
4. AI 차트 실시간(LIVE_STREAM) 수신·재연결 세부 검증(현재 BITGET 스트림 표기 확인)
5. P0-SAFETY 승인(REAL_ORDER_ENABLED/PRIVATE_TRADING_API_ALLOWED=false)

## G. 보호 상태 (라운드 종료 시점)

cron hash `d4fb761517bd` 불변 · PM2 26/26 · BTC Grid PID 4022323 생존 · LIVE_TRADING=false ·
FUTURES_LIVE_EXECUTION_AUTHORITY=NONE · 실거래/자금이동 0건 · 운영 DB 쓰기 0건 · 운영 .env 변경 0건.
