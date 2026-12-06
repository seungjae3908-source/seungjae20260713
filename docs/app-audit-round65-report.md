# 라운드 65 보고 — 공개 라우트 검증 + 실제 제품 코드 수정

## A. 보호 상태 (변경 전/후 동일)
브랜치 `agent/research-ui-markets-20261202` · HEAD `1c9124231` · 매니페스트 **39/40**(차이 1 = 선행 `scripts/run-research-loop.js`, 미접촉)
cron 42줄 `d4fb7615…` · PM2 26/26 online · /healthz 200 · /api/health 200 · BTC Grid PID **4022323** · 안전 플래그 전부 비활성(NONE/false×5) · 큐 `82/11/63/8` sha `c1f5efd3a17c…` 미변경
→ 기준 불일치 없음.

## B. 공개 화면 검증 (중복 없이 확장)
기존 `public-pages-observability.spec.ts` 에 **미검증 공개 라우트 3개를 추가**(신규 파일 생성 없음).

| 라우트 | 결과 | 관찰 |
|---|---|---|
| /alerts | PASS | 계정 화면 폴백(설정 부재). 정착 14.4초(콜드 컴파일) — 로딩 갇힘 아님 |
| /settings | PASS | 계정 화면 폴백, 5.0초 |
| /more | PASS | 계정 화면 폴백, 4.0초 |
| /install | PASS | 실제 콘텐츠 렌더 + 링크 복사 피드백(별도 상호작용 스펙 PASS) |
| /watchlist (신규) | PASS | 계정 화면 폴백, 5.2초 |
| /stock/005930 (신규) | PASS | 리다이렉트 후 계정 화면 폴백, 5.6초 |
| /crypto/search (신규) | PASS | 계정 화면 폴백, 4.3초 |

공통: pageerror 0 · 5xx 0 · 쓰기 요청 0 · 무한 로딩 0. 로딩 스켈레톤은 "내용이 나올 때까지 최대 25초 폴링" 후에만 판정하도록 게이트를 강화했다(스켈레톤 PASS 인정 금지).
`STORAGE_NOT_CONFIGURED` 는 **권한 PASS/FAIL 이 아니라 설정 부재**로 기록한다. mock 인증 결과는 인증 PASS 로 쓰지 않는다(라운드 64 에서 mock 모드 11건 skip 처리).

## C. 13개 기능 구현 상태 (요약)
| # | 기능 | 화면 | API(대표) | 데이터/저장 | 권한 | 오류/로딩 | 테스트 |
|---|---|---|---|---|---|---|---|
| 1 | AI 연구센터 | research-center.tsx (53KB) | lib/research-center*.ts | 연구 사이클 산출물·저널 바인딩 | canAccessBasicInfo | 결과/실패/다음연구 표시 | 계약테스트 있음, E2E BLOCKED |
| 2 | 자동매매 | auto-trading.tsx (57KB) | /api/trade-automation/status, paper-runtime-readiness | 서버 상태 원장 | canAccessAutoTrading | 응답 스키마 엄격 검증(위조 응답 거부) | 계약테스트 다수 |
| 3 | 자동 모의매매 | paper-trading.tsx → auto-trading(mode=paper) | 동일 + /api/paper-journal/* | 가상계좌/원장 | canAccessPaperTrading | 준비도 사전검증·차단 사유 표시 | 계약테스트 |
| 4 | 자동 백테스터 | backtests.tsx + backtest-research-panel | lib/backtest.ts | 백테스트 이력/엑셀 | canAccessBacktests | 결과/오류 분리, 엑셀 내보내기 | 계약테스트 |
| 5 | AI 차트 | ai-chart.tsx (38KB) | lib/unified-chart-data 등 | 차트 데이터/선택 컨텍스트 | canAccessAiChart | 종목 미선택 빈 상태 정직 표시 | E2E(공개) PASS |
| 6 | AI 차트 실시간 | lib/ai-chart-public-stream-client | 스트림 | 메모리 스트림 | 동일 | 재연결/백오프 미검증 | 없음(BLOCKED) |
| 7 | AI 분석 | ai-chat.tsx | POST /api/ai/chat | 대화 상태 | canAccessBasicInfo | 응답 선택 불일치 차단·오류 표시 | 계약테스트 |
| 8 | 매매일지 | unified-trade-journal-panel | GET /paper-journal/unified-ledger 등 | 원장 조회 전용 | 로그인 | 빈/오류 구분(role=alert) | 6종 계약 PASS |
| 9 | 회원관리 | admin.tsx | 회원 조회/변경/승인/비번재설정 | 감사 로그 | canManageMembers | 사유 필수·최신상태 잠금·재시도 | 계약테스트 |
| 10 | 신호검색기 | scanner/signal-scanner (72KB) | lib/signal-scanner | 스캔 결과·프로필 | canAccessBasicInfo | 재시도/레이트리밋 표시 | 계약테스트 |
| 11 | 텔레그램 | telegram-signal-order.tsx | lib/signal-scanner 계열 | 주문 의도 | canAccessBasicInfo | 의도 파싱/오류 | 계약테스트 |
| 12 | 거래소 연결 | account.tsx + brokerage-account-connections | lib/exchange-connection | 연결 상태(키 저장만으론 주문 불가) | 공개(로그인) | **설정 누락 안내 개선(라운드63)** | E2E PASS(3 뷰포트) |
| 13 | AI 기능 통합 | ai-chart ↔ ai-chat ↔ 매매일지 | 교차 라우팅 | 선택 컨텍스트 공유 | 각 화면 | 스트림 미검증 | 부분 |

## D. 제품 코드 수정 (이번 라운드 핵심)
### D-1. 알림 읽음 처리 실패를 삼키던 결함 수정 (우선순위 5: 오류 복구)
`authorizedFetch` 는 **HTTP 오류에서 throw 하지 않고 응답을 반환**한다(`if (!response.ok) return response`). 그런데 `alerts.tsx` 의 `markRead` 는 반환값을 확인하지 않아 **401/500 이 나도 사용자는 아무 안내 없이 그대로였고**, 중복 클릭 가드도 없었다.

| 파일 | 변경 |
|---|---|
| `src/lib/notification-read.ts` (신규 48줄) | 실패를 값으로 돌려주는 순수 로직(`markNotificationRead`) — 401/403 은 로그인·권한 안내로 변환, 예외도 값으로 흡수 |
| `src/lib/notification-read.test.ts` (신규) | 가짜 fetch 로 7+3 케이스 검증 |
| `src/pages/alerts.tsx` | 훅을 조기 return 앞으로 이동, 실패 시 `role="alert"` 오류 배너 + "다시 불러오기", 처리 중 버튼 비활성화(`disabled`/`aria-busy`)·"처리 중…" 표시, 실패 시 화면 이동 금지 |

### D-2. 접근성 문구 오류 수정
`src/pages/install.tsx` 아이콘 대체텍스트 `"지식정보 119 아이콘"` → `"{APP_NAME} 앱 아이콘"` (앱 이름과 불일치).

변경 규모: 제품 코드 3개 파일(+2 신규) / 테스트 1개 신규 — 작은 단위 유지.

## E. 인증 영역
- 로그인·인증 E2E 실행 없음, storageState 생성 없음, `VITE_SUPABASE_*` 주입 없음.
- 인증 필요 기능은 전부 BLOCKED 유지.

## F. 테스트 실행 결과
| 검증 | 결과 |
|---|---|
| 신규 `notification-read.test.ts` | **10/10 통과** |
| FE 전체 `node --test src/lib/*.test.ts` | **432 실행 / 430 통과 / 2 실패**(기존 `BLOCKED_TEST_INFRA` 2건 동일) |
| `tsc --noEmit` stock-analyzer | **0 오류** |
| `tsc --noEmit` api-server | **0 오류** |
| E2E 공개 라우트 7종 | **7/7 통과** |
| E2E /install 상호작용 | **통과**(쓰기 0, pageerror 0) |

## G. PASS / FAIL / BLOCKED / NOT_TESTED (13개 기능 × 10항목 = 130)
| 판정 | 개수 |
|---|---|
| PASS(실행 검증) | **6** (4.6%) |
| 정적 근거만 | 74 |
| BLOCKED | 49 |
| 해당 없음 | 1 |
→ 라운드 64 정정값 유지. 이번 라운드는 "실행 검증 항목"을 늘리지 않았고(인증 없이 불가), **제품 결함 2건을 실제로 고쳤다.**

## H. 남은 결함/다음 개발 작업
1. `authorizedFetch` 반환값 미검사 패턴 전수 점검(93곳 중 화면 계층 18곳 확인 필요) — 이번엔 alerts 1곳 수정.
2. AI 차트 실시간: 재연결/백오프/오류 표시 미검증(BLOCKED).
3. api-server 테스트 러너 공백(2건 BLOCKED_TEST_INFRA) — 대량 변경, 승인 필요.
4. 인증 승인 시: `authenticated-gate.spec.ts` 로 10개 영역 데이터 검증 즉시 실행.
