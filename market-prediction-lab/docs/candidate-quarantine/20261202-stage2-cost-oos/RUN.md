# 재현 명령 (RUN)

모든 명령은 `market-prediction-lab/` 에서 실행한다. 원본 아티팩트는 수정되지 않으며, 산출물은
`docs/candidate-quarantine/20261202-stage2-cost-oos/` 에만 생성된다.

## 0. 사전 조건

- Node 20+ (ESM, top-level await 사용)
- Bitget **공개** 캔들/펀딩 엔드포인트 접근 (계정 키 불필요, 주문 API 미사용)
- 원본 아티팩트 존재: `docs/derivatives-suite-result.json`, `docs/candidate-models/`, `docs/candidate-models-v2/`

## 1. 데이터 재구성 + 모델 재계산 + 손익 원장 생성

```bash
cd /root/seungjae20260713/market-prediction-lab
node docs/candidate-quarantine/20261202-stage2-cost-oos/repro/rebuild-and-evaluate.mjs
```

- 고정 입력: `suiteEndTime = 1796116131930` (원본 `docs/derivatives-suite-result.json` 에서 읽음, 하드코딩 아님)
- 검증 성공 시 종료코드 `0`, 불일치 시 `2`
- 출력: `rebuild-verification.json`, `metrics-recompute.json`, `test-predictions.jsonl`,
  `trades-ledger.jsonl`, `cost-ledger-summary.json`, `fold-results.json`, `data-quality.json`, `signal-agreement.json`

정상 출력(요약):

```
btcusdt-futures-15m-52d ... sha=MATCH split=MATCH funding=MATCH
ethusdt-futures-15m-52d ... sha=MATCH split=MATCH funding=MATCH
btcusdt-futures-1h-83d  ... sha=MATCH split=MATCH funding=MATCH
ethusdt-futures-1h-83d  ... sha=MATCH split=MATCH funding=MATCH
rebuild allVerified=true metricsAllMatch=true overall=VERIFIABLE
```

## 2. 15개 지표 집계

```bash
node docs/candidate-quarantine/20261202-stage2-cost-oos/repro/summarize.mjs
```

- 출력: `verification-summary.json` (pooled 지표·시나리오·fold·편중)

## 3. 보호 대상 무결성 확인 (읽기 전용)

```bash
cd /root/seungjae20260713/market-prediction-lab
python3 - <<'EOF'
import json, hashlib
m = json.load(open('docs/research-loop/research-center-artifacts.sha256.json'))
for path, expected in m['artifacts'].items():
    actual = hashlib.sha256(open(path, 'rb').read()).hexdigest()
    print('OK ' if actual == expected else 'MISMATCH', path, actual[:16])
EOF
sha256sum /root/btc-grid-3regime/out/_frozen/FROZEN.sha256
crontab -l | sha1sum            # d4fb761517bd11c263a996fedaa4f64ab1d32f18, 42줄
ps -o pid,cmd -p 4022323        # BTC Grid Paper Forward 데몬 생존
```

## 4. 산출물 무결성

```bash
cd docs/candidate-quarantine/20261202-stage2-cost-oos
sha256sum -c SHA256SUMS
```

## 5. 재현 시 주의

- 재수집 데이터는 **불변 과거 캔들**이므로 같은 `suiteEndTime` 으로 언제 실행해도 `candleSha256` 이 동일해야 한다.
  다르면 데이터 소스가 바뀐 것이므로 결과를 신뢰하지 말고 `rebuild-verification.json` 을 먼저 확인한다.
- 이 스크립트는 `docs/` 아래 원본을 **쓰지 않는다**. 쓰기 경로는 `docs/candidate-quarantine/...` 뿐이다.
- `liveTrading`, 주문 어댑터, 크론, 실시간 검색기는 이 스크립트에서 참조조차 하지 않는다.

## Stage 5 (2026-12-02) — 데이터 확장 · Virgin Holdout 봉인 · F 고정 · E 원인 분석

순서 고정. 두 번째 스크립트는 첫 번째 산출물(`stage5-proxy-funding.json`)을 입력으로 읽는다.

```bash
cd /root/seungjae20260713/market-prediction-lab
# 1) 펀딩 PROXY 수집 (Binance 공개 · 인증 없음). Bitget 펀딩 보관 한계(3개월) 보완
node docs/candidate-quarantine/20261202-stage2-cost-oos/repro/stage5-proxy-funding.mjs
# 2) 400일 15m 수집 + 무결성 + 구간 봉인 + train 전용 학습/F 선택 + validation 1회 확인 + E 진단
node docs/candidate-quarantine/20261202-stage2-cost-oos/repro/stage5-extend-seal-fit.mjs

# 봉인 검증(Stage 6 개봉 전 필수)
python3 -c "import json;r=json.load(open('docs/candidate-quarantine/20261202-stage2-cost-oos/stage5-registration.json'));print(r['status']);[print(h['symbol'],h['bars'],h['candleSha256']) for h in r['holdoutSeal']]"

# 산출물 무결성
cd docs/candidate-quarantine/20261202-stage2-cost-oos && sha256sum -c SHA256SUMS
```

- `stage5-extend-seal-fit.mjs`는 **virginHoldout 구간의 신호·손익을 계산하지 않는다**(레코드 생성 단계에서 폐기, 해시만 기록).
- 실행 시간 약 4~5분(공개 캔들 2심볼 × 400일 수집 포함).
