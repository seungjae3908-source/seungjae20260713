# 31차 자율 실행 보고 — P2-UI-STATE-HONESTY-SWEEP

## 1. 범위와 방법
- `stock-analyzer/src` 233개 page/component 파일에서 `?? 0` 43건, 표시용 `|| 0` 0건을 전수 분류.
- **표시 계층**(사용자가 0/정상으로 오해하는 지점)만 수정하고, **계산 계층**(필터 점수·MACD·ATR·분산)은 변경하지 않고 사유를 기록.

## 2. 수정 내역 (9파일 17곳)

| 파일 | 결함 | 수정 |
|---|---|---|
| `pages/auto-trading.tsx` | 주문 수 6곳 `?? 0` → 로딩/실패 시 "0건"; 비상정지 미수신 시 **"정상"** | `displayCountUnit` → `미확인`; `runtimeReadError`/`runtimeStatus==null` → `미확인(조회 실패)`·`미확인`, tone warn |
| `pages/research-center.tsx` | `missedCycles ?? 0`, `failedCount ?? 0` | `displayCount` → `—` |
| `pages/signal-scanner.tsx` | 품질제외/필터제외 `?? 0` | `displayCount` → `—` |
| `pages/scanner.tsx` | 제외 수 `?? 0`, 돌파확률 `?? 0%`, 등락률 null을 상승으로 단정 | `displayCount`, `데이터 없음`, null-aware 색/아이콘 |
| `components/research-center-general.tsx` | `failedCount ?? 0` | `displayCount` |
| `components/admin-four-market-paper-panel.tsx` | 예비금 `?? 0`원, 당일 손실 `?? 0`회 | `미확인` / `displayCount` |
| `components/crypto-trading-workspace.tsx` | 펀딩비 `?? 0` → `0.0000%`, 등락률 미수신을 상승 색으로 | `데이터 없음`, null-aware 색 |
| `components/chart-broadcast.tsx` | `formatPercent(undefined)` 크래시 위험 | `—` 분기 |
| `components/paper-trading-panel.tsx` | 현재가 미확인 시 **0을 원가로** 위험계산 | `현재가 미확인 — 주문을 만들 수 없습니다` 예외 |

변경하지 않은 계산 계층(이유): `scanner.tsx:431-434` 지표 매칭 점수(표시 아님), `marketCap` 임계 필터, MACD/ATR/분산 내부 `?? 0`.

## 3. 화면 상태 점검표

| 화면 | 미수신 vs 0 | 로딩 | 오류 | 권한 부족 | 결과 |
|---|---|---|---|---|---|
| /auto-trading | 구분(미확인) | 유지 | `미확인(조회 실패)` | 기존 라벨 유지 | FIXED |
| /research-center | 구분(`—`) | 유지 | 유지 | 관리자 탭 제한 유지 | FIXED |
| /signal-scanner | 구분(`—`) | 유지 | 유지 | 해당 없음 | FIXED |
| /scanner | 구분 | 유지 | 유지 | 해당 없음 | FIXED |
| /crypto workspace | 구분 | 유지 | 유지 | 해당 없음 | FIXED |
| /paper-trading | 주문 차단 | 유지 | 신규 차단 메시지 | 유지 | FIXED |
| /admin 4시장 패널 | 구분(`미확인`) | 유지 | 유지 | 관리자 전용 | FIXED |
| /login | - | - | - | - | 데스크톱·모바일 렌더 확인 |

## 4. UI 검증
- chromium headless, 읽기 전용 GET.
- 데스크톱 1440×900: 로그인 카드·탭·입력·주요 버튼 렌더 정상 (`/root/ui31-desktop.png`).
- 모바일 390×844: 카드 폭·여백 정상, 가로 오버플로 없음 (`/root/ui31-mobile.png`).
- 한계: 한글 글리프 미설치로 텍스트가 □로 표시(폰트 환경 문제, 레이아웃 검증은 유효).
- **인증 후 화면은 세션이 없어 검증하지 못했다 → BLOCKED 유지(P2-2-MOBILE-PC-UI-VERIFY).**

## 5. 회귀
| 항목 | 결과 |
|---|---|
| market-prediction-lab | 2425 / 2422 pass / 3 fail(10차 기록과 동일 파일·라인, 신규 0) |
| api-server unit / tsc | 3000/3000 PASS / 0 errors |
| 프론트 unit / tsc / build | **413/413 PASS** / 0 errors / PASS |

## 6. 인벤토리·큐
- 프론트 unit 기록 **339/340 → 413/413** 동기화, pageCount 37 / routeCount 199 / frontendApiPaths 114.
- `auditRound=round31`, `audit31`, `verification-round31.json`.
- 큐: `P2-UI-STATE-HONESTY-SWEEP` DONE(31), 신규 OPEN **`P2-UI-API-WIRING-AUDIT`**(approvalRequired=false).
- counts **44 / OPEN 2 / DONE 35 / BLOCKED 7**.

## 7. 정직 고지
- 37개 화면을 사람이 눈으로 모두 확인한 것은 아니다. 정적 패턴 스윕 + 가드 테스트 + 로그인 렌더가 이번 증거의 전부다.
- 인증·권한 화면, 모바일 실기기 렌더는 BLOCKED. 전체 앱 UI 완성 아님.
- BLOCKED 7건·`P1-1-LOOP-SCHEDULER` 승인 대기·`costs.json` 12 vs 13 / 33 vs 37 기준 채택 대기 유지.
