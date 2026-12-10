# 34차 자율 실행 보고 — 전체 앱 재조사(재발견) + 신규 작업 실행

- 브랜치 `agent/research-ui-markets-20261202` / HEAD `1c9124231` (커밋·병합·push 없음)
- 큐: **48 / OPEN 0 / DONE 39 / BLOCKED 8**
- 산출물: `tools/app-audit/out/rediscovery-round34.json`, `verification-round34.json`

## 0. 실행 전 보호 상태 (읽기 전용 확인)

| 대상 | 값 | 판정 |
|---|---|---|
| HEAD / branch | `1c9124231` / `agent/research-ui-markets-20261202` | 일치 |
| crontab | 42줄 · sha1 `d4fb761517bd…` | 일치 |
| BTC Grid | PID 4022323 `paper-forward/daemon.js` | 생존 |
| 스캐너 | `e2194b3f82394c10…` | 일치 |
| Stage2 SHA256SUMS | 42/42 OK | 일치 |
| healthz / PM2 | 200 / 26 online | 일치 |
| executionAuthority / liveTrading | NONE / false | 유지 |

예상과 다른 변경 없음 → 조사 범위 확대 없이 재조사 진행.

## 1. 조사 범위 (기존 인벤토리 밖 포함)

37 페이지 · 47 등록 라우트 · 전체 컴포넌트 트리, 데스크톱 5그룹/모바일 5탭 내비게이션, 내부 링크(`navigate`/`href`/`to`) 전수, 프론트 API 호출 88경로 ↔ 백엔드 등록 코드, api-server 라우트/서비스 스텁(TODO·501), 전 페이지 로딩·오류·빈 상태 정적 스캔, market-prediction-lab 테스트 303파일, 공개 라우트 무세션 chromium 렌더.

## 2. 새로 발견한 미등록 항목 (중복 제외)

| ID | 영역 | 문제 | 증거 | 분류 |
|---|---|---|---|---|
| F1 | MPL `scanner-closed-candle.test.js` | 픽스처가 ts 를 **분** 단위로 넣어 펌프 4봉이 진행 중 봉 안에 놓임 → 마감 봉 필터가 제거해 후보 0. 테스트 2건 red (스캐너 동작은 정상, 테스트 드리프트) | `expected SHORT_CANDIDATE actual NO_TRADE`, `expected 1 actual 0` | OPEN → **실행 완료** |
| F2 | MPL `paper-forward-no-deploy-cron-diagnostics-v1.test.js` | `chmod 0` preflight 가 root 실행에서 성립하지 않음(root 는 권한 비트 우회) → 1건 red | `expected status 15 actual 2` | OPEN → **실행 완료** |
| F3 | `pages/agent-hub-control.tsx` | 상태 **조회 실패**를 `FAILED_CLOSED`(실제 상태)로 단정, 조회 전에는 `NOT_CONFIGURED` 로 표시, 로딩 표시 없음, 전송 실패 시 원시 코드 노출 | `catch(() => setStatus({executionState:'FAILED_CLOSED'}))` | OPEN → **실행 완료** |
| F4 | `routes/stocks.ts` vs `routes/index.ts` | 코인 특이정보 피드 계약 중복: index=200 `ok:false`, stocks=501. 등록 순서상 501 분기 도달 불가 | index.ts:255 핸들러 → :320 `router.use('/stocks', stocksRouter)` | OPEN → **실행 완료** |
| F5 | 내부 링크 | 미등록 경로 0 | 리터럴 전수 대조 | DONE(검증) |
| F6 | 라우트 등록 | 37 페이지 전부 라우팅됨(미등록 0) | App.tsx 대조 | DONE(검증) |
| F7 | 공개 라우트 런타임 | 무세션 접근은 로그인 안내로 이동(빈 화면/무한 로딩 아님) | chromium headless `/login`·`/auto-trading`·`/research-center`·`/portfolio`·`/backtests` | 부분 검증, 인증 후 BLOCKED |

중복으로 **등록하지 않은** 항목: `P2-UI-ERROR-STATE-NORMALIZATION`(33차 DONE — 원시 렌더 재도입 0 재확인만), `P2-UI-STATE-HONESTY-SWEEP`, `P2-UI-API-WIRING-AUDIT`(인증 세션 없이는 동일 결론, 재시도 금지).

## 3. 실행한 작업

### P2-MPL-TEST-SUITE-GREEN — MPL 3 fail → **0**
- 픽스처를 15분 마감봉 격자로 교정(펌프 4봉을 4·3·2·1 봉 전으로, 거래량 6/6/6). **보호 스캐너 `/root/futures_signal_scanner.mjs` 는 한 바이트도 수정하지 않았다.**
  - 실측: `shortScore 100` → `SHORT_CANDIDATE`, `allowShort:false` → `SHORT_POLICY_BLOCKED`·`suppressedShort 1`·`shortPolicy blocked`, `maxCandidates:1` → `candidateCount 1`·`truncatedCount 1`.
- root 환경에서 `chmod 0` preflight 는 성립하지 않으므로 건너뛰되, cross-platform 권한거부 리더 검증은 그대로 유지(사유 주석).
- 결과: `node --test tests/*.test.js` → **2425/2425 PASS, fail 0**.

### P2-UI-AGENT-HUB-STATE-HONESTY — 조회 실패를 상태로 위장하지 않음
- `status` 초기값을 `null` 로, `statusRead: 'loading'|'ready'|'failed'` 분리.
- 화면: `확인 중` / `미확인(조회 실패)` / 실제 `executionState` 를 구분, 실패 시 "Hub 상태를 불러오지 못했습니다 — 새로고침 후 다시 확인" 안내.
- 상태 확인 전에는 명령 전송 차단, 전송 실패 메시지는 `describeErrorForDisplay` 로 정규화.
- 가드 `agent-hub-state-honesty.test.ts` 5/5 PASS.

### P3-API-SPECIAL-FEED-CONTRACT-DRIFT — 501 → 200 `ok:false` 단일화
- 공통 계약("미연결은 실패가 아니라 비어 있는 정상 상태")으로 정렬, 마운트 순서가 바뀌어도 501/200 이 갈라지지 않게 고정.
- 계약 테스트 `special-feed-contract.test.ts` 2/2 (spot·futures 실 HTTP + index.ts 정적).

## 4. 테스트 · 빌드

| 대상 | 결과 |
|---|---|
| market-prediction-lab | **2425/2425 PASS (fail 0)** |
| 프론트 unit | **427/427 PASS** |
| 프론트 tsc / build | 0 errors / vite build PASS |
| api-server tsc | 0 errors |
| api-server unit | **3006/3006 PASS (fail 0)** |

## 5. 정직 고지

- 인증 세션 없이는 로그인 후 화면(자동매매·연구센터·포트폴리오·백테스트)을 확인하지 못했다 → **BLOCKED 유지**. 공개 라우트 렌더만 확인.
- 37 페이지 육안 전수 확인이 아니다. 정적 스캔 + 공개 라우트 렌더 + 빌드/테스트가 증거의 한계다.
- 재조사 결과가 이전 조사와 같은 항목(API prefix 대조)은 재시도하지 않고 BLOCKED 사유를 유지했다.

## 6. 남은 필수 항목

- **BLOCKED 8**: P0-DEPLOY-SHA-LINEAGE, P1-AUTHENTICATED-READONLY-PROBE, P2-2-MOBILE-PC-UI-VERIFY, E2E-AUTHENTICATED-USER-FLOW, P3-RESEARCH-LOOP-HASH, P3-STAGE6-H1, P3-SCANNER-FEED-EVAL-EVIDENCE, P2-UI-API-WIRING-AUDIT.
- **승인 대기**: P1-1-LOOP-SCHEDULER, costs.json 12 vs 13 / 33 vs 37 기준 채택.
- `next-task.mjs` → exit 2 (실행 가능 OPEN 0). 큐 소진 ≠ 프로젝트 완료: 인증 세션/승인 없이는 남은 필수 항목을 진행할 수 없다.
