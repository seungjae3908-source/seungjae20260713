# 라운드 95 보고 — phase12 자동매매 E2E 7실패 → 18/18 통과

- 시각: 2026-12-09 09:41~10:10 (KST)
- 범위: `stock-analyzer` E2E 테스트 자산만 수정. **제품 코드·운영 배포·PM2·DB·실거래 플래그 무변경**
- 최종 결과: `phase12-trade-automation.spec.ts` + `trade-approval-queue-unavailable.spec.ts` **18 passed / 0 failed (8.2m)**
- 수정 전: **7 failed / 11 passed (10.8m)**

## 1. 시작 상태 (수정 전, 09:41 실행)

| # | 테스트 | 실패 내용 |
|---|---|---|
| 1·3 | 360px / 430px mobile | `connection-upbit` hidden |
| 2 | 390px mobile | `자동매매` h1 not found (Suspense 폴백 정체) |
| 4 | 설정-시장 연동 | `trading-section-settings` 클릭 20s 타임아웃 |
| 5 | 주문별 승인 미노출 | `automatic-trading-master-toggle` element is not visible |
| 6 | paper 4시장 | 콘솔 401 Unauthorized 1건 |
| 7 | 작동/정지 | `auto-trading-run-state` 라벨 불일치 |

## 2. 원인 분석 (실측)

1. **2026-12-08 UI 개편**: 자본·한도·스위치(`TradeAutomationSettings`)와 거래소 연결 카드(`connection-*`)가
   `auto-trading-advanced-settings` **접이식(details, 기본 접힘)** 안으로 이동.
   → 요소는 DOM에 있으나 `hidden` → 스펙이 접힌 상태 그대로 클릭/가시성 검사.
2. **정직한 상태 라벨**: `src/lib/auto-trading-worker-state.ts:144` —
   정책이 RUNNING이어도 워커 하트비트가 없으면 `정책 ON · 워커 확인 불가` 로 표시(fail-closed).
   픽스처 페이지엔 워커가 없으므로 `작동 중 자동 실행` 기대가 잘못이었고, **UI가 맞다**(단위 테스트 `auto-trading-worker-state.test.ts:114`).
3. **401 2건**: `/api/trade-automation/safety-gate`, `/api/accounts/read-only/credentials/toss`.
   로그인 세션이 없는 픽스처 페이지에서 발생. 서버는 `LOGIN_REQUIRED`(401)로 fail-closed — **제품 결함 아님**.
4. **Suspense 폴백 정체**: Vite 개발 서버의 라우트 청크 첫 변환 시 `page-fallback`(화면을 불러오는 중)이 15초 초과.
   단독 실행 시 통과(48.1s) → 스위트 내 컴파일 지연이 원인.

### 중간에 내가 틀렸던 가정(숨기지 않고 기록)
- 1차 수정에서 "연결 카드가 계정 화면으로 이동해 자동매매 화면엔 없다"고 판단해 `toHaveCount(0)`으로 바꿨으나,
  실측 결과 `connection-upbit`은 `trade-automation-settings` 안에 **시장별로 1개** 존재(`data-testid={\`connection-${exchange}\`}`).
  접혀 있어 hidden이었을 뿐 → **가시성 검증으로 원복**.

## 3. 수정 내용

| 파일 | 변경 |
|---|---|
| `stock-analyzer/e2e/phase12-trade-automation.spec.ts` | ① 설정 진입 후 `auto-trading-advanced-settings` 펼침(기본 접힘 확인 포함) ② `connection-upbit`/`connection-bitget` 가시성 검증 유지 ③ `openHarness()` 헬퍼: `page-fallback`이 사라질 때까지 최대 90초 대기 ④ 픽스처 전용 읽기 API 2건(안전게이트·읽기전용 자격증명 상태) 200 모킹 ⑤ 작동 라벨을 `정책 ON · 워커 확인 불가` + `data-worker-state=UNKNOWN` + 불일치 경고 노출로 검증 |
| `stock-analyzer/e2e/support/warmup-e2e-app.ts` | 워밍업 대상에 `?liveMarket=crypto_futures`, `?holdings=true` 추가 |
| `stock-analyzer/playwright.config.ts` | (09:37 선행 작업) 비-staging `globalSetup` 워밍업 연결 — 유지 |

백업: `backups/20261209/phase12-trade-automation.spec.ts.bak.095050`, `playwright.config.ts.bak.095050`, `warmup-e2e-app.ts.bak.095050`, `auto-trading.tsx.bak.095050`

## 4. 검증

- 수정 1차(7개 지정): 4 passed / 3 failed → 원인 재분석
- 모바일 3개: **3 passed (1.3m)**
- 전체 스위트: **18 passed (8.2m), EXIT=0**
- 사이트 읽기 전용 확인: `https://lsj119.com/` **200**

## 5. 남은 것 (변경 없음)

- 큐 BLOCKED 6건(운영자 승인·자격증명 필요) 그대로. 이번 라운드는 큐 상태를 바꾸지 않았다.
- `trading-section-settings` 클릭 타임아웃은 접힌 고급 설정이 원인이었고, 수정 후 재현되지 않음.
- 운영 반영 필요 없음: 이번 변경은 테스트 자산뿐 → `release-verify.sh`(빌드+rsync 배포)는 **실행하지 않았다**.
- 안내받은 QA DB 비밀번호는 **어떤 파일에도 기록하지 않았고**, 이번 E2E에는 사용하지 않았다(픽스처 페이지).
