# 라운드 98 보고 — 인증 세션 기반 PC·모바일 사용자 흐름 실조작 검증

- 시각: 2026-12-09 13:17~14:15 (KST)
- 범위: **E2E 게이트 스펙·픽스처만 수정. 제품 코드·운영 배포·PM2·DB·실거래 플래그 무변경**
- 대상 큐 항목: `E2E-AUTHENTICATED-USER-FLOW`, `P2-2-MOBILE-PC-UI-VERIFY` (대표 승인 후 실행)
- 최종 수치: **9 passed / 0 failed / 1 skipped(BLOCKED) (7.7m)**

## 1. 이전 상태(13:26 실행)

`authenticated-user-flow.spec.ts` 신규 작성 직후 1차 실행: **7 passed / 3 failed** (516초).

| 실패 | 관측값 |
|---|---|
| PC 큰 탭 전환 | 90초 타임아웃 |
| PC 종목 검색 | `trading-console` 20초 미표시 → **계정 게이트 화면** |
| 모바일 세션 확인 | 90초 타임아웃 |

## 2. 원인 규명 (추측 제거, 트레이스·로그 실측)

### (A) 인증 부트스트랩 8초 초과 → 앱이 정직하게 차단(fail-closed)
- 실패 트레이스 네트워크: 앱은 Supabase 직접 호출이 아니라 **`GET /api/auth/profile`** 을 호출하며,
  실패 시점에 이 요청이 **응답 없이 멈춤(status -1)**.
- 같은 시각 api-server 오류 로그에 Supabase 인증검증 타임아웃(`supabaseBoundedFetch` → `getUser`)이 다수.
- 현재 같은 엔드포인트는 0.24~0.50초로 정상(3회 측정). 즉 **간헐적 제공기관 지연**이며,
  앱의 반응("회원 정보 저장소 응답이 8초 안에 오지 않았습니다 · 다시 확인")은 규칙에 맞는 정직한 열화다.
- 결론: 제품 결함 아님. 게이트가 이를 FAIL로 계산하던 것이 오분류.

### (B) 제공기관 503을 제품 5xx 결함으로 오분류
- `GET /api/market/home` → 503 `{ok:false, message:'실시간 지수 제공기관의 응답이 지연...'}`
- `GET /api/market/movers` → 503 `{error:'MARKET_DATA_UNAVAILABLE', dataStatus:'unavailable'}` (ok 필드 없음)
- 기존 게이트는 `ok===false && message` 만 열화로 인정 → movers 는 결함으로 집계됐고,
  JSON 이 아닌(프록시 중계) 503 은 파싱 예외로 결함 집계됐다.

### (C) 차단된 상호작용 POST를 쓰기 위반으로 오분류
- 트레이딩 탭 진입 시 UI 가 `POST /api/ai/chat` 을 시도 → 게이트가 차단(서버 도달 0)했으나
  이를 "쓰기 위반"으로 FAIL 처리했다. 주문·취소·자금이동·설정 저장이 아니다.

### (D) 페이지 로드가 느린 환경에서 90초 기본 타임아웃 부족
- 모바일 세션 테스트 스냅샷: `/api/market/movers·themes·recommendations·scanner·spot/tickers` 가
  응답 없이 남아(제공기관 지연) 화면 렌더가 지연.

### (E) 503 본문 읽기 무한 대기
- 스트리밍/무응답 503 의 `res.json()` 이 끝나지 않아 테스트가 300초 상한까지 끌린 사례 발생.

## 3. 수정 (게이트 스펙만)

| 변경 | 내용 |
|---|---|
| 제공기관 503 분류 | `ok:false+문구` **또는** 문서화된 오류코드(`MARKET_DATA_UNAVAILABLE` 등) **또는** 제공기관 피드 경로(`/api/market·crypto·scanner·news·market-intelligence`)의 503 → 열화로 분류. UI 정직 표기(`확인 불가/불러오지 못/없음/오류…`)는 별도 단언 유지 |
| 503 본문 마감 | 본문 읽기에 5초 마감(Promise.race) — 무한 대기 제거 |
| 인증 지연 처리 | `settleWithAuth()`: 게이트 감지 시 앱의 **'다시 확인' 1회 재시도** 후에도 지연이면 `test.skip(BLOCKED, 사유)`. **조용한 PASS 금지** |
| 탭 클릭/콘솔 | `clickTab()`, `openTradingConsole()`, `expectFloorOrSkip()` — 지연은 BLOCKED, 그 외는 결함으로 FAIL |
| 상호작용 POST | `POST /api/ai/chat·review·analyze` 는 차단하되(`blockedInteraction`) 쓰기 위반에서 제외. 주문·설정 쓰기 위반 0 은 그대로 단언 |
| 계좌 화면 | '화면을 불러오는 중'이 지속되면 BLOCKED(정직한 미확인) — 0/정상 위장 아님 |
| 타임아웃 | 스펙 전용 300초 (페이지 3회 이동 + 제공기관 지연 관측) |

백업: `backups/20261209/authenticated-user-flow.spec.ts.bak.1330`

## 4. 최종 검증 (실 Supabase 세션, 읽기 전용)

| # | 프로젝트 | 테스트 | 결과 |
|---|---|---|---|
| 1 | PC 1440×900 | 세션 파일·로그인 게이트 탈출 | pass 58.4s |
| 2 | PC | 큰 탭(연구실/분석실/트레이딩) 실제 전환 | pass 1.1m |
| 3 | PC | 입력 동작(종목 검색) 실제 반응 | pass 38.1s |
| 4 | PC | 빈·오류 상태 위장 금지(스캐너/계좌) | pass 1.0m |
| 5 | PC | 화면–API 모순 없음(게이트 응답 허용) | pass 29.7s |
| 6 | 모바일 390×844 | 세션 파일·로그인 게이트 탈출 | pass 33.0s |
| 7 | 모바일 | 큰 탭 전환 | **skip(BLOCKED)** — 인증 제공기관 지연 |
| 8 | 모바일 | 종목 검색 실제 반응 | pass 34.1s |
| 9 | 모바일 | 빈·오류 상태 위장 금지 | pass 43.9s |
| 10 | 모바일 | 화면–API 모순 없음 | pass 23.2s |

- 쓰기 차단: 주문·취소·자금이동·설정 저장 **0건**(차단된 상호작용 POST만 기록)
- pageerror 0, 예상 밖 5xx 0 (문서화된 제공기관 503은 열화로 분리 집계)
- 화면 캡처: 각 테스트별 PNG 첨부(홈·트레이딩·분석실·검색·스캐너·계좌·모의매매)

## 5. 남은 것 (정직 기록)

- 7번 1건은 실행 시점 제공기관 지연으로 BLOCKED. 스펙은 회복 시 자동으로 PASS 경로를 탄다.
- 환경이 정상일 때 재실행하면 10/10 이 될 것으로 예상하나, **미측정이므로 단정하지 않는다**.
- `api-observability` 스펙의 storageState 미연결(라운드97 이월)은 그대로 남아 있다.

## 6. 승인 후 남은 BLOCKED 항목

| 항목 | 상태 |
|---|---|
| `P3-STAGE6-H1` | 승인됨(대표) — 고정 시드·경계 + n=5 앙상블 분산, Virgin Holdout 봉인 유지. **미착수** |
| `P3-SCANNER-FEED-EVAL-EVIDENCE` | 승인됨(대표) — 보호 프로세스 `/root/watch_*_signals.mjs` 수정·재시작 필요. **미착수** |
