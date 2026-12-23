# 자동매매 규칙 전용 전환 + 연구 자동화 작업 원장 (2026-12-23)
원칙: 멈추지 않고 끝까지, 오류는 즉시 해결, 기존 자산 최대 재사용.

- [x] P1. 자동매매 실행 경로에서 AI 개입 제거 (규칙 전용)
  - futures-web-grid-runtime: AI 13인 파이프라인 호출/유료 폴백·AI 조기청산(ai_close/ai_reversal)·AI 추가칸(AI_GRID_ADD)·AI 보유관리 루프 제거. 규칙 신호(webGridRuleSignal)만 60초 주기 판정, 규칙 포지션 상한 5종목, paper 숏은 규칙 신호+가격구조(손절 2% 이하·EMA20 아래·MACD<0)로 허용.
  - four-market-ai-pipeline-gate → 결정적 규칙 게이트(RULE_GATE, EMA20/EMA60/RSI)로 교체. AI 제공자 쿨다운·일일한도·13인 판정 제거.
  - trade-automation.service: 자동매매(executionMode=automatic)는 AI 시장 인텔리전스 게이트·AI 방향 반대 차단을 건너뛰고 규칙·위험 한도로만 판정(수동 주문 경로는 유지).
  - 테스트: futures-web-grid-runtime 52 pass, trade-automation-integration 43 pass(수정 후 전체 345 pass).
- [x] P2. 모의매매 청산을 백테스트와 일치 (분할 익절 50% + 본전 스톱 + 시간 청산)
  - member-auto-trading: 1차 목표 후 잔량 손절=진입가(기존 trailing 규칙) + 신규 TIME_EXIT(plan.maxHoldingHours, 신호 시간봉 지평 shadowHorizonHours). withPolicyExitLevels가 분할 목표(2개 이상) 계획을 단일 목표로 덮어쓰던 버그 수정(분할 익절 보존).
  - paper-trading 엔진: 1차 목표 분할 후 본전 스톱(breakevenAfterTarget1, 기본 target2 존재+분할<100%) + maxHoldingHours 시간 청산(time_exit) 추가.
  - 테스트: paper-trading-engine 108 pass, member-auto-trading 145 pass.
- [x] P3. 자동 백테스터/탐색기 4시장 (H1/H2·LODO·t·비용 후 기준, 후보 목록만)
  - api-server/scripts/auto-quant-backtest.mjs: 4시장 캔들 캐시(FUTURES/SPOT 4H, US/KR 1D)에서 규칙별 재계산, 게이트(표본≥300·비용후 기대값>0·t≥2·LODO>0·H1/H2>0·양수일≥50%·종목 양수비율≥0.4) 통과분만 /opt/stock-app/data/ml/auto-quant/candidates.json 후보 기록(자동 채택 없음). 크론 6시간(25 */6).
  - 2026-12-23 실행: 후보 3(FUTURES_4H_PULLBACK n=483 +1.12% t2.51, US_1D_OVERSOLD n=526 +1.53% t6.69, KR_1D_OVERSOLD n=455 +1.39% t4.70) / 탈락 5(FUTURES_BEAR_SHORT H1 -0.12%, US_BULL_VOLUME 양수일 48%, KR_BULL_VOLUME 음수, SPOT 2개 음수·표본부족). SPOT은 표본 부족·성과 음수로 미채택.
- [x] P4. 연구 평면 연결: 뉴스·공시 규칙 분류 확인, 유튜브 파이프라인 가설 전용 재가동
  - 뉴스·공시는 기존 결정적 규칙 분류(scanner-news-disclosure-intelligence·disclosure-entry-guard) 재사용 확인(자동매매 미개입).
  - 유튜브 AI 전략 연구 파이프라인(/opt/stock-app/ops/video-research/run-video-strategy-pipeline.mjs) 크론 2종 재가동(30분 cycle·00:05 report). 가설 추출→백테스트(REJECT/승격 기준)→paper 시뮬레이션만 수행, 실주문 권한 없음.
- [x] P5. ML 메타 필터: 표본 기준 게이트 (표본 부족 시 자동 비활성 표시)
  - 기존 ML 연구 파이프라인·meta-filter 도구·research-overview 노출 재사용. research/ml-promotion-policy.ts 신설: train≥300·OOS≥200·OOS 기대값>0·t≥2·양수일≥50%·보정표본≥200·ECE≤0.05·purged walk-forward·비용모델 필수, autoPromotion=false·executionAuthority=NONE. 테스트 1 pass.
- [x] P6. 테스트·빌드·배포·실동작 검증
