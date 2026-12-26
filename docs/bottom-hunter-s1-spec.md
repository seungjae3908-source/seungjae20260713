# Bottom Hunter S1.0 — 상승 초기 후보 조건검색기 (구현 명세·기준선)

- 스펙 버전: `S1.0`
- 파라미터 버전(P0-REG): `P0-REG-2026-12-27` (사전 등록값, 평가 결과를 보고 사후에 바꾸지 않는다. 바꾸면 새 버전으로 등록)
- 실행 권한: `executionAuthority = NONE`, `LIVE_TRADING=false`, `AUTO_TRADING=false`, `REAL_ORDER_ENABLED=false`
- 이 기능은 **조건검색(관찰)** 전용이다. 주문·취소·정정·출금 경로가 없으며, 탐지 권한과 매매 실행 권한은 완전히 분리되어 있다.

## 1. 범위

4개 시장의 유니버스 전 종목을 평가해 상승 초기 구조 후보를 `WATCH / EARLY / CONFIRM` 으로 분류하고,
무효화(`INVALIDATED`)·만료(`EXPIRED`) 이력을 남긴다. 후보가 되지 못한 종목도 모집단(`population`)에
평가 상태·탈락 사유·미확인 데이터와 함께 전부 기록한다.

| 레인 | 주요 timeframe | 보조 timeframe | 핵심 탐지 방향 |
|---|---|---|---|
| KR | 1D | 60m | 기관·외국인 수급, 거래대금 변화, 구조 전환 |
| US | 1D | 60m | 상대강도, 거래대금, 거래량(RVOL), 가격 구조 |
| SPOT | 4H | 60m | VWAP 회복, 거래량(현물 CVD·Taker Flow 미보유 → UNKNOWN) |
| FUTURES | 4H | 60m | 추세 전환, 거래량, (OI·펀딩·CVD·Taker Flow 미연결 → UNKNOWN) |

미확보 데이터는 구현된 것처럼 처리하지 않는다. 보유하지 않은 그룹은 `status='U'` + 사유 코드로 남기고
점수 분모에서 제외한다(충족으로 계산하지 않는다).

## 2. 데이터 계층 (읽기 전용)

- 캔들: `/opt/stock-app/data/ml/indicator-research/candles-all/{LANE}/{SYMBOL}_{TF}.json`
- KR 수급: `/opt/stock-app/data/ml/flows/{SYMBOL}.jsonl`
- 유니버스: `/opt/stock-app/data/ml/bottom-hunter/universe.json` (환경변수 `BOTTOM_HUNTER_UNIVERSE_PATH` 로 대체 가능)

PIT(시점 고정) 규칙:

1. 마지막 **확정 봉**만 평가한다: `bar.time + tfMs <= asof`. 진행 중 봉·미래 봉은 배제한다.
2. KR 수급은 평가 봉 날짜(KST) **이전 영업일**까지만 사용한다(`dt < asofDate`).
3. 파일이 없거나 깨진 JSON·유효하지 않은 행은 0/false 로 대체하지 않고 `DATA_MISSING`/`DATA_ERROR` 와 오류 코드로 기록한다.
4. 마지막 확정 봉 마감 이후 경과 초가 레인 `maxBarAgeSec` 를 넘으면 `stale=true` 로 표시하고 감점한다.
5. VWAP·POC 는 60m 보조봉 최근 480봉 거래량가중 대리값(`poc_proxy`)이다. 보조봉이 20봉 미만이면 E5 는 `U`.

## 3. 그룹 E1~E6 (3값 Kleene 논리 T/F/U)

| 그룹 | 라벨 | 초기 정의(요약) |
|---|---|---|
| E1 | 구조 | `close>EMA20` ∧ `low_N+0.5ATR ≤ close ≤ low_N+3ATR` ∧ `ret20 ≤ volCap20` ∧ `rs_rank ≥ 0.70` |
| E2 | 압축·변동성 | `ATR14/ATR50 ≤ 0.80` ∨ `10봉 레인지 백분위 ≤ 0.35` |
| E3 | 거래량·거래대금 | `volRatio20 ≥ 1.5` ∨ 최근 5봉 중 상위 40% 거래량 2봉 이상 |
| E4 | 수급·포지셔닝 | KR: 기관/외국인 z20 ≥ 1 ∨ 동반 순매수. US·SPOT: 미보유(U). FUTURES: 펀딩·OI 미연결(U) |
| E5 | VWAP·가격대 | `close > VWAP` ∧ `close ≥ POC(proxy)` (60m 파생) |
| E6 | 추세전환 | `EMA20 기울기↑` ∨ MACD 히스토그램 반전 ∨ RSI 반등 |

`U`(판정 불가)는 `tAnd/tOr/tNot` Kleene 규칙으로 전파되며 **결코 TRUE 로 승격하지 않는다.**

## 4. 게이트 · SETUP · 상태

- 게이트 `G_DATA`(봉 수 ≥ `minHistory`, 가격>0, volume 유한) / `G_LIQ`(유니버스 `medianDailyValue ≥ liqMin`) /
  `G_PRICE` / `G_VOLCAP`(`ret20 ≤ volCap20`, KR·US 25% / SPOT·FUTURES 30%).
  거래량은 게이트가 아니다(거래량 미급증 후보를 배제하지 않기 위함).
- `SETUP = 저점근접 ∧ 과확장아님 ∧ (E2=T ∨ rangePctile10≤0.5) ∧ (close≥0.9×high_N ∨ 구조전환)`
- 상태:
  - `WATCH`: SETUP T & 그룹 T ≥ 1, 또는 SETUP U & 그룹 T ≥ 1
  - `EARLY`: 게이트 전부 T ∧ SETUP T ∧ 활성 그룹 T ≥ 2 ∧ 핵심그룹(E1/E2/E6) 중 T ≥ 1
  - `CONFIRM`: EARLY 조건 ∧ 확인요소 ≥ 2 ∧ 가격확인(C1 돌파 또는 C4 VWAP/POC) 성립
    - C1: `close > max(직전 M봉 high)`, C2: E3, C3: E4 또는 `rs_rank ≥ 0.80`, C4: E5
  - `INVALIDATED`: **관찰 중이던 후보**에 대해 `close < swing_low − 0.5×ATR` 또는 기준가×(1−failPct)/기준가−failAtrMult×ATR 이탈
  - `EXPIRED`: 관찰 중이던 후보가 감지 후 `ttlBars` 봉을 초과
  - `NONE`: 그 외
- 게이트 `U`: 관찰 중 후보는 상태 동결(`STATE_FROZEN`), 비후보는 `NONE`.
- 무효화·만료 후에는 `cooldownBars` 봉 동안 재진입하지 않는다(`COOLDOWN`).

## 5. 점수

`S_raw = Σ w_g·s_g / Σ w_g` (활성·판정 가능 그룹만), `S = 100·S_raw − P_risk`, `P_risk ≤ 25p`.
`confidence = (평가된 활성 그룹 수) / (활성 그룹 수)`.
정렬: `rank_score = S × (0.5 + 0.5·confidence)`. Top-N: 3/5/10.
`U` 그룹은 분모에서 제외하고 `excluded` 사유를 남긴다. 점수는 순위 참고용이며 수익성 검증이 아니다.

레인 가중치(P0-REG): KR `.25/.08/.25/.17/.10/.15`, US `.28/.10/.28/0/.12/.22`,
SPOT `.25/.07/.28/0/.15/.18`, FUTURES `.25/.07/.28/.15/.10/.15`.
(SPOT 합계는 0.93 — E4 미보유 0을 포함한 등록값이며 엔진은 활성 가중치 합으로 정규화한다. 값을 바꾸려면 새 버전 등록.)

핵심 파라미터(P0-REG): `minHistory` KR/US 120, SPOT/FUTURES 180 · `liqMin` KR 3억, US $1M, SPOT 1억, FUTURES $1M ·
`ttlBars` 12/12/18/18 · `cooldownBars` 5/5/12/12 · `failPct` 8%/8%/10%/10% · `failAtrMult` 1.5.

## 6. 저장·API

- 상태 디렉터리: `/opt/stock-app/data/ml/bottom-hunter` (`BOTTOM_HUNTER_STATE_DIR` 로 대체 가능). 신규 DB 테이블 없음.
  - `state.json`(활성 후보·무효화/만료 쿨다운), `transitions.jsonl`(상태 전이 이력 append-only),
    `latest-{LANE}.json`(후보 카드·모집단), `status.json`(레인별 요약).
- API(인증 후 `canAccessBasicInfo` 경계):
  - `GET /api/bottom-hunter/status` — 레인별 요약, 미완료 레인 분리 표시
  - `GET /api/bottom-hunter/candidates?lane=KR|US|SPOT|FUTURES|ALL&state=&limit=` — 후보 카드
  - `GET /api/bottom-hunter/population?lane=&state=&reason=&q=&limit=&offset=` — 전 종목 모집단
  - `GET /api/bottom-hunter/history?lane=&state=INVALIDATED|EXPIRED` — 전이 이력
  - `POST /api/bottom-hunter/scan` `{lane}` — 스캔 실행(관찰 전용, 주문 없음)
  - `GET /api/bottom-hunter/config`, `GET /api/bottom-hunter/paths`
- CLI: `node api-server/scripts/bottom-hunter-scan.mjs [--lane=ALL] [--now=ISO] [--symbol-limit=N]`

## 7. 화면

`stock-analyzer/src/pages/bottom-hunter.tsx` — 상단 탭 "바닥헌터"(`/hunter`).
4개 시장 탭, Top-N(3/5/10), EARLY/CONFIRM/WATCH 카드(점수·신뢰도·근거 그룹 T/F/U·부족 확인조건·무효화 조건·위험 요인·
신선도·판정불가/누락 데이터), 점수 구성 표(가중치·상태·점수·기여·근거), 모집단/탈락 사유 표, 무효화·만료 이력.

## 8. 이번 라운드에서 수정한 논리 오류

1. 후보 이력이 없는 종목이 구조저점 아래라는 이유만으로 `INVALIDATED` 가 되던 오류 → 활성 후보에만 무효화 적용.
2. 무효화/만료 후 `cooldownBars` 가 적용되지 않던 오류(활성 상태일 때만 쿨다운 검사) → 비활성 상태에서도 쿨다운 적용.
3. KR 수급 동반 순매수 판정에서 결측을 0(순매수 아님)으로 치환하던 오류 → 결측이면 `UNKNOWN(null)`.
4. 점수 구성에서 미보유 그룹(E4) 사유가 `WEIGHT_ZERO` 로 덮이던 오류 → `unavailableGroups` 사유 코드 우선.
5. 스캔마다 `ABSENT→NONE` 잡음 전이가 이력에 쌓이던 오류 → 후보 상태 전이만 기록.

## 9. 아직 없는 것 (완료 아님)

- 6단계 과거 데이터 오프라인 평가 하네스(정밀도@N·리콜·lift·리드타임·전환율·UNKNOWN 비율·대조군·TRAIN/VAL/OOS/WF).
- 반복 스캔 자동 스케줄러(cron/pm2 worker). 현재는 앱 버튼(POST `/scan`) 또는 CLI 수동 실행.
- SPOT CVD·Taker Flow, FUTURES OI·펀딩·CVD·Taker Flow, US/SPOT 수급, 지수·섹터 데이터(P6).
- 생존편향(상장폐지 종목 미포함) 미해소.
- Production 배포는 승인 절차 후 진행한다(이 PR 은 코드·테스트·문서만).
- 수익성·적중률 검증은 Stage 2 별도 작업이다.
