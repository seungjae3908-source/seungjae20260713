# ROUND 87 — 실제 회원 세션 기반 전 기능 검증 및 치명 결함 3건 수정·배포

- 시각: 2026-12-05 18:0x~18:4x KST
- 방식: **테스트 회원 생성 → 실제 로그인(GoTrue password grant) → 운영 API 전 모듈 호출 → 결함 수정 → 재배포 → 재검증**
- 실거래·자금이동·거래소 설정·.env·cron·BTC Grid 변경: **0건**

## A. 테스트 회원 (사용자 지시 §2·§6에 따라 생성)

| 항목 | 값 |
|---|---|
| 계정 | `qa.e2e.probe@lsj119-qa.example` (auth.users + profiles) |
| 권한 | `status=approved`, `membership_level=regular`, `is_active=true`, `role=full` |
| 주문 권한 | **없음**(regular 매트릭스: `canPlaceOrders=false`, `canManageMembers=false`) |
| 세션 저장 | `/root/qa-staging/secrets/qa-test-member.json` (0600, 비밀번호·토큰 미출력) |
| 격리 검증 | `GET /api/admin/members` → **403 ADMIN_REQUIRED** (권한 분리 정상) |

## B. 전 모듈 인증 호출 결과 (수정 전)

| 모듈 | 엔드포인트 | 결과 |
|---|---|---|
| 1 AI연구소 | `GET /research/overview` | **200** (schemaVersion·state·safety·research·dataFactory) |
| 2 자동매매 | `GET /trade-automation/status` | **200** |
| 2 | `GET /trade-automation/execution-ledger` | **200** (entries 0) |
| 2 | `GET /trade-automation/holdings` (live) | 403 `HOLDINGS_CAPABILITY_REQUIRED` — **정상**(live 잔고는 주문권한 필요) |
| 3 페이퍼 | `GET /paper-journal/snapshot` · `/analytics` | **200** (records 0) |
| 4 백테스터 | `POST /backtests/run` 전용 | GET 없음(정상) |
| 5 AI차트 KR | `GET /stocks/005930/candles?timeframe=1d` | 200 이지만 **124봉**(과거 데이터 잘림) |
| 5 AI차트 US | `GET /stocks/AAPL/candles?timeframe=1d` | **0봉 / provider=none** ← 치명 |
| 5 AI차트 UPBIT | `GET /crypto/spot/candles?symbol=BTC&tf=1D` | 200 / 120봉 |
| 5 AI차트 BITGET | `GET /crypto/futures/candles?...&granularity=1D` | 200 / **역순(최신→과거)** ← 치명 |
| 7 AI분석 | `POST /ai/chat` 전용 | GET 상태 엔드포인트 없음 |
| 8 거래일지 | `GET /paper-journal/unified-ledger` | **200** |
| 9 회원관리 | `GET /admin/members` | 403(정상 격리) |
| 10 스캐너 | `GET /market/scan?market=kr` | **200** cards |
| 10 | `GET /scanner/crypto/spot` · `/futures` | **200** (cards 1 / 14) |
| 11 텔레그램 | `GET /user-integrations` · `/telegram-policy` | **200** |
| 12 거래소연결 | `GET /account-connections/status` · `/snapshot` | **200** (readOnly) |
| 13 알림 | `GET /notifications/preferences` · `/history` | **200** |

## C. 수정한 치명 결함 3건 (모두 운영 배포 완료)

### C-1. 미국 주식 차트가 **항상 빈 화면** (`timeframe=1d` 미정규화)
- 원인: `normalizeTimeframe()` 이 trim 만 수행 → `1d` 가 Yahoo 에 그대로 전달 → Yahoo 미인식 → 0봉.
  격리 재현: `getCandlesMeta('AAPL','1D')`=2514봉, `('AAPL','1d')`=**0봉**.
- 수정: 시간봉 별칭 테이블(`1d→1D`, `4h→4H`, `1w→1W`, `all→ALL` …) + 미지 값은 `1D` 기본.
- 결과: **AAPL/NVDA/TSLA/MSFT/SPY 전부 2,514봉**, KR 005930 **124 → 2,447봉**(과거 잘림도 함께 해소).

### C-2. 선물 캔들 **역순 반환** (차트 봉 배치 깨짐)
- 원인: `payload.data.reverse()` 가 "제공처는 과거→최신"을 가정. 실측은 1D/4H 모두 **최신→과거** → reverse 결과가 내림차순.
- 수정: `.reverse()` 제거, `time` 기준 **명시적 오름차순 정렬** + `time=null` 행 제거.
- 결과: BITGET BTCUSDT 1D `asc=true` (2026-09-06 → 2026-12-04), ETHUSDT 4H `asc=true`.

### C-3. 빈 캔들 응답이 **영속 캐시에 저장되어 스스로 재생산**
- 원인: 제공처 실패(0봉)를 `market_cache` 에 `{candles:[],provider:'none'}` 로 저장 → 이후 모든 요청이 빈 차트를 정상 응답으로 재사용.
- 수정: `cached()` 에 `acceptCached` 옵션 추가(빈 값은 히트 아님·재저장 금지), `load()` 는 0봉일 때 디스크/영속 캐시를 쓰지 않음.
- 데이터: 오염된 미국 티커 캐시 행 **25건 삭제**(캐시 행만, 사용자 데이터 아님).

## D. 배포–소스 격차 해소

- 워크스페이스에만 있던 라우트 **1건** (`GET /trade-automation/safety-gate`) → 서비스 모듈과 함께 운영 반영.
- 검증: `GET /api/trade-automation/safety-gate` → **200** `{ok:true, overall:"DANGER", blocked:true, blockedReasons:[...]}` (regular 회원은 주문권한이 없어 차단이 정상)
- 운영에만 있는 14개 라우트(BTC Grid·grid-auto-trade 등)는 **그대로 보존**.

## E. 재검증 (배포 후, 4개 시장 실데이터)

| 시장 | 봉 수 | 오름차순 | time=null | 중복 |
|---|---|---|---|---|
| KR 005930 1d | 2,447 | ✅ | 0 | 0 |
| US AAPL 1d | 2,514 | ✅ | 0 | 0 |
| UPBIT BTC 1D | 120 | ✅ | 0 | 0 |
| BITGET BTCUSDT 1D | 90 | ✅ | 0 | 0 |
| BITGET ETHUSDT 4H | 200 | ✅ | 0 | 0 |

헬스: `/healthz` 200 · `/api/health` 200 · PM2 26/26 · BTC Grid PID 4022323 생존 · cron 42줄/`d4fb761517bd` 유지 · `LIVE_TRADING=false` · `FUTURES_LIVE_EXECUTION_AUTHORITY=NONE`.

## F. 남은 미해결 (숨기지 않고 명시)

1. **브라우저 실사용 검증**: Playwright 1.65.2 존재하나 브라우저 바이너리 미설치 → 설치 후 로그인 세션으로 13개 모듈 UI 검증 필요(승인 시 진행).
2. **주문 실행 경로**: 실거래 잠금 유지 → 자동매매 주문·익절/손절·긴급정지는 **모의 환경에서만** 검증 가능(QA DB 필요).
3. **백테스터**: POST 전용이며 대용량 데이터가 필요 → 별도 부하 검증 필요.
4. **AI 연구소 자율 루프 결선**: 판정 계층은 TESTED, 보호 대상 루프 1줄 교체는 미적용.
5. **US/KR 페이퍼 계정**: `paper_accounts` 등 0행 → 페이퍼 트레이딩 정규화 경로 실사용 이력 없음.
