# 전체 앱 완성 프로젝트 — 5차 자율 실행 사이클 보고서

- 주제: `P2-UI-DATA-CONSISTENCY-REMAINING` (4차 큐 자동 선택) + 인벤토리 재평가·E2E 큐 확장
- 작성 시각: 2026-12-02 20:05 (KST)
- 저장소: `/root/seungjae20260713` · HEAD `1c9124231` · 브랜치 `agent/research-ui-markets-20261202`
- 금지 조건 준수: 배포 0 / PM2 재시작 0 / main 병합·push 0 / 실계좌 주문 0 / `executionAuthority=NONE` 유지

---

## 1. 6개 화면 점검 결과

| 화면 | 분류 | 판단 근거 |
| --- | --- | --- |
| 종목 상세 (`/stocks`·`detail`) | **정상** | 상태를 `정상/부분/오류/확인 중` 으로 분리(`price == null` → 부분), 뉴스 없음 문구 분리 |
| 시장 현황 (`/market-overview`) | **정상** | `provider_error`·`partial`·조회 실패를 각각 다른 문구로 표시 |
| 스캐너 (`/scanner`) | **정상** | `dataState`(ok/delayed/stale/insufficient) 순위 정렬·표시, 갱신 시각 노출 |
| 포트폴리오 (`/portfolio`) | **일부 불일치 → 수정** | 원가 0/미확인 시 수익률 0%, 비용·실현손익 의미 미표기 |
| 알림 (`/alerts`) | **일부 불일치 → 수정** | 로딩/실패 시 "내 알림 0" 으로 단정 |
| 설정 (`/settings` → more) | **정상** | "데이터·AI 연결은 서버 설정을 따릅니다", "이 브라우저의 화면 설정만 초기화" 로 저장≠적용 구분 |
| 업비트/비트겟 작업공간(추가 점검) | **일부 불일치 → 수정** | 실패·지연 상태에서도 "실시간" 고정 표기 |

---

## 2. 수정 내역 (3건)

### 2.1 알림 — 0 vs 미확인

- 문제: `history.data?.notifications?.length ?? 0` → 로딩/실패 시 "내 알림 **0**", 시장 신호 탭도 피드 실패 시 모든 카운트 0.
- 수정: `lib/display-count.ts` `displayCount()` — `null/NaN → '—'`, 실제 0만 `0`.
  `marketCountsKnown = !feed.isLoading && !marketFeedFailed && Boolean(feedTruth.data)` 로 신뢰 가능할 때만 숫자 표시.
- 테스트 4건.

### 2.2 포트폴리오 — 수익률 0% 와 비용/실현손익 의미

- 문제: `cost > 0 ? … : 0` → 원가가 0/미확인이면 "수익률 0.00%" 로 표시(실제 0% 아님).
- 수정: `portfolioReturnRate()` → 원가 0/미확인 시 `null`, 표시는 `—`. `signedPercent` 도 `null` 허용.
- 문구 보강: "표시된 평가손익은 현재가 기준이며 수수료·세금은 반영하지 않습니다(실현손익 아님)."
- 테스트 4건(원가 0/null/음수, 기존 계산식 유지).

### 2.3 실시간 표기 신선도 연동

- 문제: 8초/10초 폴링이어도 조회 실패·장시간 미갱신이면 실시간이 아닌데, 라벨은 항상 "실시간 차트 생중계 / 비트겟 실제 계좌 실시간 반영".
- 수정: `lib/freshness-label.ts`
  - `ERROR → "연결 오류 · 마지막 값"`, 데이터 없음 `→ "확인 필요"`, 마지막 갱신이 3주기 초과 `→ "지연 · 마지막 값"`, 그 외에만 실시간 라벨.
  - 미래 시각/`NaN` 은 `UNKNOWN` 으로 후퇴(시계 오염 방어).
- 테스트 5건.

---

## 3. 실행 검증

| 검증 | 명령 | 결과 |
| --- | --- | --- |
| 프론트 타입체크 | `npx tsc -p tsconfig.json --noEmit` | **PASS** |
| 프론트 단위 | `npx tsx --test src/lib/*.test.ts` | **373 / 373 PASS** (4차 364 + 신규 9) |
| 프론트 빌드 | `npx vite build --outDir /tmp/audit-ui-build5` | **PASS** |
| 백엔드 회귀 | `cd api-server && node ./test.mjs unit` | **2762 / 2762 PASS** (5차 백엔드 무변경) |

증거: `tools/app-audit/out/verification-round5.json`

---

## 4. 인벤토리 재평가 → E2E 공백 7건 큐 등록

UI 정합성을 넘어선 엔드투엔드 공백을 다음 큐로 연결했다(모두 증거 기반 서술, 임의 PASS 없음).

| ID | 내용 | 우선순위 | 상태 |
| --- | --- | --- | --- |
| `E2E-SIGNAL-TO-ALERT` | 신호 → 알림 전달 경로(생성·중복·도달) | P2 | OPEN |
| `E2E-PAPER-LEDGER-CONSISTENCY` | 주문 합계 == 체결 합계 == 잔고 변화 | P2 | OPEN |
| `E2E-AUTOMATION-WORKER-STATE` | 자동매매 상태 화면 ↔ 워커 하트비트 | P2 | OPEN |
| `E2E-BACKTEST-COST-PARITY` | 백테스트 ↔ 실비용 일치 | P3 | OPEN |
| `E2E-RESEARCH-RESULT-LEDGER` | 연구 결과 ↔ append-only 원장 | P3 | OPEN |
| `E2E-EXCHANGE-CONNECTION-ERRORS` | 연결/인증/한도/지연 오류 구분 | P3 | OPEN |
| `E2E-AUTHENTICATED-USER-FLOW` | 인증 세션 모바일·PC 흐름 | P2 | **BLOCKED**(세션 부재) |

큐 현황: **총 22건** (DONE 8 / OPEN 8 / BLOCKED 6).
인벤토리: `auditRound: 5`, `audit5`(점검 화면·발견 7건·테스트·완료·E2E 등록·다음 선택) 반영.

**6차 자동 선택**: `node tools/app-audit/next-task.mjs` → **`E2E-SIGNAL-TO-ALERT`**

---

## 5. BLOCKED / 승인 대기 유지

| 항목 | 사유 |
| --- | --- |
| 인증 세션 읽기전용 200 스키마(111건) | 테스트 계정 토큰 부재 |
| 모바일·PC 실화면 / `E2E-AUTHENTICATED-USER-FLOW` | 로그인 세션 필요 |
| P0 deploySha `6308c81d…` 복구 | 배포·재시작 금지 |
| 자율 루프 스케줄러 앱 노출 | api-server 배포 리스크 |
| Stage 6 H1/H2/H3·Holdout 개봉 | 별도 승인 |
| `run-research-loop.js` 해시 거버넌스 | 임의 수정 금지 |
| 4시장 signal-eval 재집계 | OPEN(읽기 전용 미착수) |

---

## 6. 보호 대상 무결성 (5차 전후)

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

---

## 7. 변경 파일 (5차)

신규
- `stock-analyzer/src/lib/display-count.ts` (+ `.test.ts`, 4건)
- `stock-analyzer/src/lib/freshness-label.ts` (+ `.test.ts`, 5건)
- `tools/app-audit/out/verification-round5.json`

수정
- `stock-analyzer/src/pages/alerts.tsx` (카운트 미확인 표시)
- `stock-analyzer/src/pages/portfolio.tsx` (수익률 null → `—`, 비용/실현손익 문구)
- `stock-analyzer/src/components/crypto-trading-workspace.tsx` (실시간 라벨 신선도 연동)
- `tools/app-audit/build-next-queue.mjs` (verification5 · audit5 · E2E 큐)
- `docs/app-audit-inventory.json`, `docs/app-audit-next-queue.json`
- `docs/app-audit-round5-report.md` (본 문서)
