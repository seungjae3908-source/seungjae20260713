# 전체 앱 완성 프로젝트 — 4차 자율 실행 사이클 보고서

- 주제: `P2-UI-DATA-CONSISTENCY-OTHER-PAGES` (3차 큐에서 자동 선택)
- 작성 시각: 2026-12-02 19:50 (KST)
- 저장소: `/root/seungjae20260713` · HEAD `1c9124231` · 브랜치 `agent/research-ui-markets-20261202`
- 금지 조건 준수: 배포 0 / PM2 재시작 0 / main 병합·push 0 / 실계좌 주문 0 / `executionAuthority=NONE` 유지

---

## 1. 점검 대상과 방법

대상: ① 대시보드(`pages/home.tsx`) ② 매매일지(`components/unified-trade-journal-panel.tsx`) ③ 리서치센터(`pages/research-center.tsx` + `research-center-workspace.tsx`)

방법
1. 각 화면이 호출하는 API 경로를 소스에서 추출하고 **백엔드 라우트 표**(203건 분류 결과)와 대조
2. 화면 표시 항목 ↔ API 응답 필드 1:1 매핑표 작성
3. `?? 0`, `|| 0`, 하드코딩 "0건", `FIXTURE|SAMPLE|MOCK` 검색으로 **가짜 0 / 샘플 폴백** 식별
4. 로딩·빈·오류 상태 문구가 "실제 0" 과 "아직 모름" 을 구분하는지 확인
5. 발견 사항은 **코드 수정 + 회귀 테스트**로 고정

---

## 2. 화면별 UI ↔ API 매핑

### 2.1 대시보드 (`/`)

| 화면 표시 | API | 필드 | 상태 |
| --- | --- | --- | --- |
| 지수 카드 | `GET /api/market/summary` | `items[]`, `dataState` | 정상 |
| BTC 시세/등락 | `GET /api/crypto/spot/tickers` | `tickers[].price/tradePrice`, `changePercent/changePercent24h` | 정상 |
| 오늘 신호 | 로컬 선택 상태(`useAnalysisSelection`) — 서버 호출 없음 | `signalScore`, `selectedAt` | 정상(오늘 아님 → "오늘 신호 없음") |
| 관심종목 | 로컬 저장소 + `WATCHLIST_CHANGE_EVENT` | — | 정상 |
| 상태 문구 | 파생 | `확인 중 / 확인 필요 / 시세 확인됨 / 데이터 없음` | **정상**(4단 구분) |

`FIXTURE|SAMPLE|MOCK` 검출 0건. `?? 0` 로 0을 단정하는 곳 없음. **수정 불필요.**

### 2.2 매매일지 (통합 매매일지 패널)

| 화면 표시 | API | 필드 | 상태 |
| --- | --- | --- | --- |
| 거래 목록/필터 | `GET /api/paper-journal/unified-ledger` | `trades[]`, `filters` | 정상 |
| 성과 요약(순손익/승률/기대값) | 동일 응답 `analytics` | `netPnlByCurrency[]`, `winRate`(null 허용), `sampleSize` | 정상(null → `N/A`) |
| 월간 리포트 | 동일 `analytics.monthlyReport[]` | `month`, `sampleSize`, `winRate`, `netPnlByCurrency` | 정상 |
| Toss 실조회 줄 | 동일 `toss.liveReadIntegration` | 문자열 | **수정** |
| 비용·주문 안전 줄 | 동일 `safety` | `finalCostDelta`, `actualOrderRequests`, `cancelRequests`, `amendRequests`, `privateBrokerRequests` | **수정** |
| 서버 일지 삭제 | `DELETE /api/paper-journal/all` | 확인 문구 필수 | 정상(라우트 존재, DELETE 전용) |

### 2.3 리서치센터 (`/research-center`)

| 화면 표시 | API | 필드 | 상태 |
| --- | --- | --- | --- |
| 파이프라인 카드 | `GET /api/research/overview` (관리자 `GET /api/admin/research/overview`) | `cycle.{status,taskCount,successCount,failedCount,blockedDataCount,tasks[]}` | **수정(상태 칩)** |
| 전략 승격 기록 | `GET /api/admin/research/...`(promotion) | 관리자 전용 | 정상(비관리자 비활성) |
| Paper 연결 | `GET /api/paper-journal/unified-ledger?source=APP_PAPER&range=ALL` | `canonicalResearchBinding` | 정상 |
| 오류 표시 | — | `overviewQuery.isError` → "연구 상태를 불러오지 못했습니다. 오류를 정상이나 0으로 바꾸지 않습니다." | 정상 |

---

## 3. 발견 및 수정

### 3.1 [수정] 매매일지 — 로딩/실패 시 "0건·0회"를 사실처럼 표시

- 문제: `data?.safety.privateBrokerRequests ?? 0`, `finalCostDelta ?? '0_KRW'`, 그리고 문자열 하드코딩 `"주문/취소/정정 0건"`.
  데이터가 아직 없거나 조회에 실패해도 화면은 **"주문 0건 · 실계좌 조회 0회"** 라고 단정 → '실제 0' 과 '모름' 혼동.
- 수정: `stock-analyzer/src/lib/journal-safety-display.ts` 신규
  - `journalSafetyLine(safety)` → `certainty: 'CONFIRMED' | 'UNKNOWN'`
    - safety 없음/숫자 비정상 → `UNKNOWN`: "…아직 확인되지 않았습니다(0으로 단정하지 않음)"
    - 정상 → 서버 값만 사용: `주문 n건 · 취소 n건 · 정정 n건 · 실계좌 조회 n회`
  - `tossLiveReadLine(value)` → 값이 비면 `확인 중`
- UI: `data-certainty` 속성으로 화면 테스트/자동화가 확정/미확인을 구분 가능. UNKNOWN 은 중립(회색) 스타일.
- 회귀 테스트 4건.

### 3.2 [수정] 리서치센터 — 집계 불일치인데 상태 칩이 "정상"

- 문제: `cyclePlainStatus()` 는 `집계 미수집`(null)만 검사하고, **상위 집계 성공 수와 작업별 성공 수가 어긋난 경우**를 보지 않았다. 이미 `cycleNote()` 에는 "상위 집계 1/2 불일치 확인 필요"라고 쓰면서, 상태 칩은 `정상` 을 반환 → 한 화면에서 자기모순.
- 수정: `cycleHasSuccessMismatch(cycle)` 이면 `{ value: '집계 불일치', tone: 'warning' }` 반환.
- 회귀 테스트 4건(`ui-data-consistency.test.ts`): 집계 미수집 / 실행 증거 없음 / **실제 0 실패는 정상** / 불일치는 정상 아님.

### 3.3 [무변경] 대시보드

이미 `확인 중 / 확인 필요 / 시세 확인됨 / 데이터 없음` 을 구분하고, `provider_error`·`partial` 도 별도 문구로 처리한다. 불필요한 재작성 금지 원칙에 따라 손대지 않았다.

---

## 4. 화면 유형 분류 (인벤토리 반영)

| 화면 | 분류 | 근거 |
| --- | --- | --- |
| 대시보드(`/`) | **정상** | API 필드 1:1, 샘플/폴백 0, 4단 상태 구분 |
| 매매일지 | **일부 불일치 → 수정 완료** | 안전 줄 0 단정 결함 1건 (수정 + 테스트) |
| 리서치센터 | **일부 불일치 → 수정 완료** | 집계 불일치 시 '정상' 표시 1건 (수정 + 테스트) |
| 안전 게이트(자동매매) | 정상(3차) | 화면 수치 == API 집계 계약 |
| 종목상세·시장현황·스캐너·포트폴리오·알림·설정 | **미점검(OPEN)** | 5차 대상으로 큐 등록 |

샘플/임의 폴백에 의존하는 화면: **0건**(대상 3화면 기준).

---

## 5. 실행한 검증

| 검증 | 명령 | 결과 |
| --- | --- | --- |
| 프론트 타입체크 | `cd stock-analyzer && npx tsc -p tsconfig.json --noEmit` | **PASS** |
| 프론트 단위 | `npx tsx --test src/lib/*.test.ts` | **364 / 364 PASS** (3차 356 + 신규 8) |
| 프론트 빌드 | `npx vite build --outDir /tmp/audit-ui-build4` | **PASS** |
| 백엔드 단위(회귀) | `cd api-server && node ./test.mjs unit` | **2762 / 2762 PASS** (4차 백엔드 무변경) |
| API 계약/정합성 | 위 4개 테스트 파일 | **13건 PASS** |

증거: `tools/app-audit/out/verification-round4.json`

---

## 6. 인벤토리·큐 갱신

- `docs/app-audit-inventory.json`: `auditRound: 4`, `audit4`(점검 화면·발견·테스트·완료 항목·다음 선택) 추가
- `docs/app-audit-next-queue.json`: 총 **15건** (DONE 7 / OPEN 3 / BLOCKED 5)
  - DONE 추가: `P2-UI-DATA-CONSISTENCY-OTHER-PAGES`
  - OPEN 추가: `P2-UI-DATA-CONSISTENCY-REMAINING`
- **5차 자동 선택**: `node tools/app-audit/next-task.mjs` → `P2-UI-DATA-CONSISTENCY-REMAINING`

---

## 7. 유지 중인 BLOCKED / 승인 대기

| 항목 | 사유 |
| --- | --- |
| 인증 세션 읽기전용 200 스키마(미검증 111건) | 테스트 계정 토큰 부재 |
| 모바일·PC 실화면 조작·캡처 | 로그인 세션 필요 |
| P0 deploySha `6308c81d…` 복구 | 배포·재시작 금지 |
| 자율 루프 스케줄러 앱 노출 | api-server 배포 리스크 |
| Stage 6 H1/H2/H3·Holdout 개봉 | 별도 승인 |
| `run-research-loop.js` 해시 거버넌스 | 임의 수정 금지 |
| 4시장 signal-eval 재집계 | OPEN(읽기 전용 미착수) |

---

## 8. 보호 대상 무결성 (4차 전후)

| 대상 | 실측 | 판정 |
| --- | --- | --- |
| `crypto-futures-15m-funding-v2.json` | `923103039780…` | 동일 |
| `derivatives-suite-result.json` | `c63bc2256862…` | 동일 |
| `protected-manifest.json` | `de7a7335cbdc…` | 동일 |
| `FROZEN.sha256` | `e9417a2f5a33…` | 동일 |
| crontab | 42줄 / `d4fb761517bd…` | 동일 |
| BTC Grid 데몬 | PID 4022323 생존 | 동일 |
| Stage 2~5 `SHA256SUMS` | 42/42 OK | 동일 |
| 15m Virgin Holdout | 열람·개봉 0건 | 유지 |
| 1H research_hold | 변경 0건 | 유지 |
| PM2 | 26 online | 동일 |
| `/api/healthz` | 200 | 동일 |

`scripts/run-research-loop.js` 미수정 유지.

---

## 9. 변경 파일 (4차)

신규
- `stock-analyzer/src/lib/journal-safety-display.ts` (+ `.test.ts`, 4건)
- `stock-analyzer/src/lib/ui-data-consistency.test.ts` (4건)
- `tools/app-audit/out/verification-round4.json`

수정
- `stock-analyzer/src/components/unified-trade-journal-panel.tsx` (안전 줄 UNKNOWN 처리, Toss 줄)
- `stock-analyzer/src/lib/research-center-view.ts` (집계 불일치 → '집계 불일치')
- `tools/app-audit/build-next-queue.mjs` (verification4 · audit4 반영)
- `docs/app-audit-inventory.json`, `docs/app-audit-next-queue.json`
- `docs/app-audit-round4-report.md` (본 문서)
