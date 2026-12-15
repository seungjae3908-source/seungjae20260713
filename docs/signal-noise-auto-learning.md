# 신호 노이즈 제거 + 자동학습(그림자 메타 필터)

작성: 2026-12-15 / 대상: 신호검색기·분석실 상세분석 / 주문 없음(shadow only)

## 왜

1분·3분봉 투표와 근거 없는 추천은 승률이 동전던지기 수준이고, 비용(수수료·세금·스프레드·슬리피지·펀딩·FX)을 빼면 기대값이 음수가 된다.
그래서 **규칙으로 먼저 노이즈를 거르고**, 남은 후보 전부를 그림자로 기록해 **비용 차감 순손익**으로 라벨을 만든 뒤,
시장별 소형 로지스틱 메타 필터를 **워크포워드 검증 게이트를 통과할 때만** 활성화한다.

## 1) 규칙 노이즈 필터 (`api-server/src/research/signal-quality.ts`)

- **방향 = 1H·4H·1D 추세 정렬**: 입력 캔들을 1시간·4시간·1일 봉으로 다시 묶어(리샘플) 추세 점수(-1~+1)를 만든다.
  분봉(1분·3분)은 방향 투표에서 제외한다. 상위 추세가 2개 미만이면 판정 보류(`HTF_UNVERIFIED`).
- **진입 = 완료봉**: 진행 중 봉은 버린다. 1분·3분봉은 `NOISE_TIMEFRAME`으로 진입 검토에서 제외(진입은 5분·15분 완료봉).
- **거래량**: 마지막 완료봉 거래량 / 직전 20봉 평균 ≥ 1.2배.
- **변동성(ATR%)**: 0.3% ≤ ATR ≤ 8% (너무 낮으면 비용 못 넘고, 너무 높으면 추격 위험).
- **유동성**: 거래대금 최소선(KR 30억원, US 2천만달러, SPOT 10억원, FUTURES 500만USDT).
- **스프레드**: 0.5% 초과 거절.
- **세션**: KR 정규장 09:00~15:30 KST, US 정규장 09:30~16:00 ET(평일). 코인은 02~05시 KST 신규 진입 보류.
- **최소 목표 폭 ≥ 왕복비용 × 3**: 목표가가 없거나 목표 폭이 3배 미만이면 `COST_FLOOR`로 거절.

### 비용 모델(왕복 bps, 승인 비용표 기준 + 명시적 추가 항목)

| 시장 | 표 기준 | 구성 | 총액 |
|---|---|---|---|
| KR | 33 | 위탁 3 + 매도세 20 + 스프레드 4 + 슬리피지 6 | 33 |
| US | 6 | 스프레드 4 + 슬리피지 2 + **FX 환전 1** | 7 |
| SPOT | 20 | 거래소 수수료 10 + 슬리피지 10 | 20 |
| FUTURES | 12 | 수수료 9 + 슬리피지 3 + 펀딩 1 (+8시간 초과 1bp/8h) | 12+ |

> 승인 비용표 `costs.json`은 수정하지 않았다. FX 1bp와 8시간 초과 펀딩은 이 필터의 보수적 추가 가정이며 결과에 명시된다.

### 적용

- 스캐너 서비스(`stock-signal-scanner`, `crypto-signal-scanner`)가 카드 생성 직후 `applyNoiseFilterToCard`를 호출한다.
- 실패한 카드는 **삭제하지 않는다.** `strongSignalEligible=false`, `signalGrade` S/A→B, `signalQuality` 객체와
  `signal-noise-filter` 근거·경고를 붙여 '관찰'로 내린다. 알림(lifecycle alerts)은 `strongSignalEligible` 카드에서만 생성되므로 자동으로 조용해진다.
- 분석실 종합분석(`chart-comprehensive-opinion.ts`)도 같은 원칙을 적용한다:
  - 신규 진입 검토는 1H·4H·1D 정렬 + 1분/3분 화면 제외 + 목표 여지 ≥ 왕복비용×3 을 모두 만족할 때만.
  - `noise` 근거 줄에 통과/관찰 사유를 표시한다.

## 2) 그림자 기록 (`scanner-noise-filter.service.ts`)

- 통과·탈락 **모든 후보**를 `/opt/stock-app/data/ml/signal-shadow/candidates.jsonl`에 append-only로 기록한다
  (10분 중복 방지, 기록 실패가 스캔을 막지 않음).
- 기록 항목: 시장·종목·시간봉·방향·신호봉시각·가격·통과여부·사유·품질점수·상위추세점수·목표폭·비용bps·피처 9개.

## 3) 자동 결산 (`signal-shadow-tick.ts --action resolve`)

- 진입은 **신호 다음 봉 시가**(미래 참조 금지).
- 손절/목표/시간 중 먼저 닿는 쪽. 같은 봉에서 둘 다 닿으면 보수적으로 손절 우선.
- 손절은 목표의 절반(2:1 평가 기준). 지평은 '수시간 이내'(5m→2h, 15m→4h, 1H→6h, 4H→8h).
- 비용은 총액(bps) 차감 → `netPct`. 라벨 = `netPct > 0`.
- 결과는 `labels.jsonl` append-only.

## 4) 시장별 자동 재학습 + 검증 게이트 (`--action train`)

- 피처 9개: `trendScore, volumeRatio, atrPct, spreadPct, liquidityLog10, costMultiple, qualityScore, hourSin, hourCos`.
- 시간순 분할 train 60% / valid 20% / test 20%. 임계값은 valid에서 선택(최소 표본 요구), 지표는 test에서만 계산.
- **게이트(모두 통과해야 활성화)**:
  - 라벨 표본 ≥ 200
  - OOS 선택 거래 ≥ 30
  - OOS AUC ≥ 0.55
  - OOS 평균 순손익 > 0
  - 손익비(Profit Factor) ≥ 1.15
  - OOS 최대낙폭 ≤ 15%
  - **Deflated Sharpe 확률 ≥ 0.95** (시도 횟수 보정)
  - **PBO ≤ 0.5** (임계값 변형 6종 CSCV, 표본 부족 시 승격 불가)
- 통과 시: `active-filter-{LANE}.json`(버전 증가, 30일 만료)을 쓰고 이전 버전을 `previous-filter-{LANE}.json`·`history/`에 보관.
- 실패 시: 활성 파일을 비활성화하고 이전 버전이 있으면 복원(롤백). 미통과 사유는 `model-report.json`에 그대로 남긴다.
- 표본 부족(INSUFFICIENT)이면 학습하지 않고 기존 활성 필터 유지(만료 시 비활성).
- 활성 필터는 스캐너에서 **후보를 거절 방향으로만** 낮춘다. 실거래 플래그·자동매매 설정은 건드리지 않는다.

## 5) 스케줄

- `signal-learning.timer`: 15분마다 결산(resolve).
- `signal-learning-train.timer`: 매일 08:40 KST에 resolve + train.
- 로그: `ops/signal-learning/logs/last-*.json`, `tick.jsonl`.

## 6) 정직한 한계

- 지금은 표본이 거의 없어 게이트는 대부분 `INSUFFICIENT`/`FAIL`로 나온다. 이는 정상이며, 필터는 데이터가 쌓일 때만 활성화된다.
- 백테스트·그림자 결과는 미래 수익을 보장하지 않는다. 실거래 전환은 별도 사람 승인 절차를 유지한다.
- 비용표 승인 해시가 바뀌면 비용 가정을 다시 확인해야 한다.

## B등급 알림 차단 (하드 가드)
- 라이프사이클(`scannerCardAlertEligible`), 전달(`scannerAlertNotificationEligible`), 팔로업(`buildTelegramSignalFollowups`/`lifecycleOrderEnabled`) 3중 가드.
- `signalGrade`가 B/C/D이거나 `signalQuality.pass === false`인 카드·알림은 텔레그램·인앱·보유자 팬아웃·팔로업 어느 경로로도 발송하지 않는다. S/A만 알림 대상.
- 단위테스트: `scanner-b-grade-alert-guard.test.ts`.

## 표본 수집(collect)과 결산 장벽
- `--action collect`: 4시장 스캐너 API를 30분마다 GET 호출해 사용자 트래픽 없이도 그림자 후보를 축적한다(주문 없음, 로그인 계정은 `/etc/ml-retrain.env`). KR/US는 cursor를 4슬롯 회전.
- 결산 장벽은 신호 시점 ATR 피처로 고정한다: 손절 `max(0.2%, ATR×1.25)`, 목표 `max(계획목표, 비용×3, ATR×2.5, 손절×2)`. 비용 하한만 쓰면 15분봉에서 손절이 먼저 맞아 라벨이 전멸하므로 변동성 스케일로 결산한다(미래 참조 없음: ATR은 기록된 피처).
- 장벽 종류는 라벨의 `barrier: 'ATR' | 'COST'`로 남긴다.
- systemd: `signal-learning.timer`(15분 결산), `signal-learning-collect.timer`(30분 수집), `signal-learning-train.timer`(매일 23:40 UTC 재학습·게이트·롤백).

## 13인 연구위원회 (agent committee)
- 구현: `api-server/src/research/agent-committee.ts` (순수·결정론적, LLM 호출 없음·비용 없음).
- 13개 에이전트: 시황·거시 / 국내주식 / 해외주식 / 코인현물 / 코인선물 / 차트분석 / 뉴스 / 공시 / 이벤트 감시 / 머신러닝 / 전략 / 리스크·자금관리 / 데이터 품질. AI 연구 에이전트는 의장 역할(집계·판정).
- 라운드1: 각 에이전트가 카드·노이즈 필터의 실제 값만으로 찬성/반대/중립 의견과 신뢰도 제출(값 없으면 중립, 지어내지 않음).
- 라운드2: 찬성 상위 2 vs 반대 상위 2가 서로 반박. 하드 게이트(데이터 품질·데이터 상태·위험 80+) 반박은 기각/우선, 수용된 반박은 상대 신뢰도 -0.2.
- 판정: CONSENSUS_SUPPORT(합의 ≥ +25% & 찬성 ≥ 3) / CONTESTED / DISSENT / BLOCK. 규칙·비용 필터 미통과나 하드 게이트가 있으면 BLOCK이며 위원회가 게이트를 뒤집지 못한다.
- 스캐너 카드: `agentCommittee` 필드(의견 13건·반박·합의점수) → 신호검색기 카드 배지·상세 패널 표시. 노이즈 필터를 통과했더라도 합의 지지가 아니면 관찰(B)로 강등.
- 분석실 연결: 신호검색기에서 종목을 선택하면 `AnalysisSelection.committee`로 전달되어 종합분석 줄에 '13인 연구위원회'가 표시된다.
- 그림자 기록: candidates.jsonl에 committeeDecision/Score/Support/Oppose/Neutral 저장.
- 재학습 주기: signal-learning-train.timer 3시간마다(00:40/03:40/… KST, 게이트 미통과 시 기존 동작 유지·롤백).
