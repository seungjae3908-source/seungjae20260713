# 프론트↔API 배선 감사 (2026-12-09)

- 대상: `stock-analyzer/src` 가 호출하는 API 경로 **147개** (파라미터 경로 16개 제외 → 실제 프로브 131개)
- 방법: 테스트 계정 세션으로 GET 프로브 + 호출부 메서드 분류. POST/PUT/DELETE 경로는 **부작용 방지**를 위해 실행하지 않고 "미프로브"로 분류했다.
- 원본 데이터: `docs/app-audit-ui-api-wiring.json`

## 집계 (GET 프로브)

| 구분 | 건수 |
|---|---|
| 200 (인증 정상) | 57 |
| 404 (경로 없음) | 61 |
| 405 (메서드 불일치) | 1 |
| 410 Gone | 0 |
| 5xx | 0 |
| 인증 우회(인증/미인증 모두 200) | 0 (health 제외) |

## 호출부 메서드로 분류한 404

- **POST/PUT/DELETE 라서 미프로브: 47건** — 배선 결함 판정 대상 아님(실행 시 부작용 위험).
  예: `/api/backtests/run[POST]`, `/api/ai/chat[POST]`, `/api/device-trust/enroll/challenge[POST]`, `/api/paper-journal/sync[POST]`
- **GET 인데 404: 14건** → 이 중 파라미터 템플릿 3건 제외, **11건이 실제 확인 대상**

## 실제 결함 (재현 확인, 배포본 기준)

| 경로 | 호출 위치 | 확인 결과 | 원인 |
|---|---|---|---|
| `/api/trade-automation/journal-dashboard` | `components/pixel/trading-dashboard.tsx:132` | `404 API_ROUTE_NOT_FOUND` | 워크스페이스에는 `trade-journal-dashboard` 라우터가 있으나 **배포본에 미포함**(배포 드리프트) |
| `/api/device-trust/status` (+ enroll/verify/pairing) | `lib/device-trust.ts:241` 외 | `404 API_ROUTE_NOT_FOUND` | 프런트가 먼저 구현됨, 서버 라우트 미배포. DB 테이블은 2026-12-09 생성 완료 |
| `/api/stock/search?q=&market=` | `pages/portfolio.tsx:644` | `404 API_ROUTE_NOT_FOUND` | 검색 라우트 경로 불일치(서버에 `/search` 형태로 존재) — 프런트 경로 수정 또는 별칭 필요 |
| `/api/stocks` (루트) | 코드 내 직접 호출 없음(하위 경로만 사용) | `404` | 문제 아님 — 하위 `/api/stocks/:ticker/quote|chart` 는 200 |

## 정상 확인 (증거)
- `/api/stocks/005930/quote` → 200, `/api/stocks/005930/chart?timeframe=1d` → 200 (provider=yahoo)
- `/api/paper-journal/four-market/status` → 200 `ready:true`
- `/api/research/overview` → 200 `runtimeLiveness=LIVE`
- `/api/account-connections/{contract,status,snapshot}` → 200
- `market-information/summary` → 라우트 존재(도메인 오류 `MARKET_INFORMATION_ROOM_NOT_FOUND`, 경로 결함 아님)
- 미인증 요청은 보호 경로에서 **401**, 알 수 없는 경로는 **404**

## 판정
- 배선 결함의 **단일 원인은 배포 드리프트**다. 워크스페이스 소스에는 있으나 `/opt` 배포본에 없는 라우트가 프런트보다 뒤처져 있다.
- 수정은 코드 신규 작성이 아니라 **워크스페이스 빌드 배포**(= P0-DEPLOY-SHA-LINEAGE, 오퍼레이터 승인 필요)로 해결된다.
- 프런트 단독 수정이 필요한 1건: `/api/stock/search` → 서버 검색 라우트 경로와 일치시키기.
