# 라운드 52 보고 — 10대 영역 FE/BE 연결 감사 + 전체 TypeScript 타입체크

> 기준 시각 2026-12-04 23:07 KST · 브랜치 `agent/research-ui-markets-20261202` · HEAD `1c91242316` · **이번 라운드 코드 변경 0**

## 1. 보호 무결성 (전/후 동일)

| 항목 | 전 | 후 |
|---|---|---|
| 브랜치 / HEAD | agent/research-ui-markets-20261202 / 1c91242316 | 동일 |
| 크론 | 42줄 `d4fb761517bd11c263a996fedaa4f64ab1d32f18` | 동일 |
| disabled research 타이머 | 9종 | 9종 |
| PM2 | 26/26 online | 26/26(재시작 0) |
| /healthz · /api/health (8080) | 200 / 200 | 200 / 200 |
| BTC Grid PID | 4022323 | 4022323 |
| 검색기 sha256 | `e2194b3f…b873` | 동일 |
| 보호 스냅샷 | manifest 40/40(HEAD) | 동일 |
| run-research-loop.js | 2026-12-01 선행 미커밋 | 그대로(미접촉) |
| 안전 잠금 | NONE / false / false | 동일 |

## 2. 전체 TypeScript(tsc --noEmit)

| 프로젝트 | 명령 | 종료코드 | 오류 | 컴파일 파일 | TS |
|---|---|---|---|---|---|
| api-server | `api-server/node_modules/.bin/tsc --noEmit -p api-server/tsconfig.json` | 0 | **0** | 762 | 5.9.3 |
| stock-analyzer | `stock-analyzer/node_modules/.bin/tsc --noEmit -p stock-analyzer/tsconfig.json` | 0 | **0** | 261 | 5.9.3 |

한계: `stock-analyzer/tsconfig.json` 은 `exclude: ["**/*.test.ts"]` 이므로 테스트 파일 타입 오류는 이 결과에 포함되지 않는다. api-server 는 `include: ["src"]` 로 테스트 파일까지 포함한다.

## 3. 10대 영역 FE/BE 연결 감사 (정적 대조)

방법: FE 는 `apiGet/apiPost/authorizedFetch/requestJson` 호출 경로 리터럴 113개, BE 는 `src/routes/index.ts`·`app.ts` 마운트 프리픽스 + 라우터 핸들러 249개를 수집해 정규화 후 대조(파싱 실패 항목은 수동 확인).

| 영역 | FE 경로 | 매칭 | 백엔드 파일 | 판정 |
|---|---|---|---|---|
| 1 대시보드 | 4 | 4 | market.ts, portfolio-intelligence.ts, stocks.ts | 연결 확인됨 |
| 2 4개 시장 | 34 | 33(+1 파싱 잔재) | crypto.ts, futures-market-data.ts, market.ts, stock-orderbook.ts, stocks.ts, bounded-market-scan.ts | 연결 확인됨 |
| 3 AI 연구센터 | 9 | 8(+1 마운트 중복계산) | video-research-source-evidence.ts, research-workspace.ts, research-copilot.ts | 연결 확인됨 |
| 4 AI 신호검색기 | 5 | 5 | bounded-market-scan.ts, market.ts, unified-search.ts | 연결 확인됨 |
| 5 백테스터 | 2 | 2 | backtests.ts | 연결 확인됨 |
| 6 모의매매 | 1 | 1 | paper-trading.ts | 연결 확인됨(단일 evaluate) |
| 7 자동매매 | 32 | 32 | trade-automation.ts, scanner-paper-plans.ts, strategy-promotion.ts, trading-risk.ts | 연결 확인됨 |
| 8 매매일지 | 12 | 10(+2 파싱 잔재) | paper-journal.ts, user-broker-telegram.ts | 연결 확인됨 |
| 9 거래소 연결 | 3 | 3 | account-readonly.route.ts, user-broker-telegram.ts | 연결 확인됨(조회 전용) |
| 10 회원 기능 | 13 | 13 | device-trust.route.ts, push.ts, ai-chat.ts, research-copilot.ts | 연결 확인됨 |

- **실제 누락 엔드포인트 0건.** unmatched 로 남은 4개는 템플릿 리터럴·프리픽스 중복 계산 잔재이며 수동 확인 결과 모두 백엔드에 존재한다(`/market/movers` market.ts:227, `/market-intelligence/news-disclosure` news.route.ts:34 마운트, `/paper-journal/analytics`·`/unified-ledger` paper-journal.ts:1055·1125).
- **FE 호출 없는 백엔드 엔드포인트 141개**(관리자·진단·서버 내부·다른 클라이언트용). 결함이 아니라 미사용 표면이며 삭제·변경하지 않았다.
- 분류: 연결 확인됨 10 / 연결 미완성 0 / 실제 응답 미확인 10 / 미구현 0.

## 4. 비보호 결함 처리 및 큐 상태

- **신규 비보호 결함 0건** → 억지 항목 생성 금지 원칙에 따라 큐 등록 없음. 사유: FE→BE 실제 누락 0, tsc 양 프로젝트 0 오류.
- 큐: total 82 / OPEN 11 / DONE 63 / BLOCKED 8, sha256 `c1f5efd3a17c…` (라운드51과 동일, 변경 0)
- 비보호 OPEN 0건, 승인 대기 11건·BLOCKED 8건·`RESEARCH_OPS_TELEGRAM_*` 401 **미변경**
- `build-next-queue.mjs` 미실행, 실주문 0 / PM2 재시작 0 / 배포 0 / main push 0

## 5. 정직 기록
- 연결 확인은 **정적 대조**다. 인증 세션이 없어 10대 영역의 실제 HTTP 응답은 검증하지 못했고 전부 UNVERIFIED 로 남겼다.
- stock-analyzer tsc 는 테스트 파일을 제외한다.
- orphan 엔드포인트 141개는 "FE 호출 없음"만 확인했으며 의도된 관리자 전용인지 개별 판정하지 않았다.
- 자동 매칭률 100%가 아니다(113개 중 4개는 파싱 잔재 → 수동 확인).

## 6. 판정
**점검 완료** — TypeScript 0 오류, FE→BE 실제 누락 0건, 비보호 결함 0건. 다음 단계는 인증 세션 확보 후 ①실응답 읽기 전용 검증 ②E2E 게이트 정리 ③orphan 엔드포인트 의도 판정이다.
