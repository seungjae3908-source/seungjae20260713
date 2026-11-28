# Auto-Dev Loop (무인 자율 연구·피처 개선)

무료 Gemini → 무료 Groq 듀얼 폴백으로 매 사이클 **가설 1건**을 제안하고, 3단 채점을
통과하면 커밋·승격, 실패/회귀하면 즉시 원상복구하는 파이프라인이다.

## 1. 실행 방법

```bash
cd /root/seungjae20260713/market-prediction-lab

# 1) 드라이런 (파일/커밋/스위트 실행 없음, AI 제안 + 코드 검증까지만)
node scripts/auto-dev-loop.js --dry-run --target crypto-futures-1h

# 2) 실제 1사이클 (check -> test:temporal -> 대상 스위트 -> 커밋 or 롤백)
node scripts/auto-dev-loop.js --target crypto-futures-1h

# 3) 대상 확장
node scripts/auto-dev-loop.js --target SPOT_UPBIT_4H
node scripts/auto-dev-loop.js --target KR_STOCK_1D
node scripts/auto-dev-loop.js --target US_STOCK_1D
```

주요 플래그

| 플래그 | 의미 |
| --- | --- |
| `--dry-run` | 쓰기·커밋·스위트 실행 금지. AI 라우팅/코드 검증/섀도 채점까지만 |
| `--target <id>` | `crypto-futures-1h`(기본), `spot-upbit-4h`/`SPOT_UPBIT_4H`, `kr-stock-1d`/`KR_STOCK_1D`, `us-stock-1d` |
| `--no-code` | 코드(피처) 제안 무시하고 하이퍼파라미터만 반영 |
| `--baseline-mode <m>` | `relative`(기본: 직전 실측 대비 상대 개선) / `absolute`(스위트 자체 v1 대비 규칙) |
| `--no-overlay` | 스위트에 `MPL_AUTO_FEATURES=on`을 넘기지 않음(승격 피처 미사용) |
| `--no-adopt-current` | 현재 `auto-features.js`가 게이트를 통과해도 last-good으로 채택하지 않음 |
| `--skip-suite` | 3단계 스위트 생략(스모크용, 승격 근거 약함) |
| `--no-commit` | 게이트 통과해도 git commit 생략 |
| `--no-ai` / `--require-ai` | AI 미호출 / AI 불가 시 즉시 중단(exit 3) |
| `--json` | 기계 판독용 JSON 출력 |
| `--max-cycles N` | 연속 사이클(실패 시 즉시 중단) |
| `--refresh-manifest` | **(운영자 전용)** 보호 파일 잠금 재설정 |
| `--verify-manifest` | 보호 파일 무결성만 확인 |

종료 코드: `0` 승격, `1` 롤백/게이트 실패, `2` 보호파일 위반·프리플라이트 실패, `3` `--require-ai` 인데 AI 불가.

## 2. 사이클 흐름

```
guard(보호파일 해시 검증) → Failure Memory 요약(history.jsonl)
  → Gemini 1순위 → (429/403/timeout/5xx/파싱실패) → Groq 2순위
  → 결정론적 파싱(JSON + ```js 블록)
  → 코드 후보: 정적검증 → 동적검증(격리 import, NaN/Infinity/문자열/null 픽스처, 결정성·범위)
     → 섀도 채점(오프라인 합성 캔들, 실제 학습기 재사용) 미통과 시 폐기
  → latest-cycle.json 기록 + apply-hypothesis-params.js apply
  → [채택] 코드가 없으면 현재 auto-features.js 자체를 같은 게이트로 평가해 last-good 승격
  → gate1 npm run check → gate2 npm run test:temporal
  → gate3 대상 스위트(MPL_AUTO_FEATURES=on, 승격 피처 포함 학습) + 상대(relative) 승격 판정
  → post-guard(보호파일 재검증)
  → PASS: last-good 갱신 + auto-dev 커밋 / FAIL: auto-features.js 원복 + last-good-params 복구 + history 기록
```

## 3. 파일 역할

| 경로 | 역할 | AI 수정 |
| --- | --- | --- |
| `src/features/auto-features.js` | **유일한 수정 허용 파일.** 순수·결정론 파생 피처 10종, 실패 시 기본값 폴백 | ✅ |
| `scripts/auto-dev-loop.js` | 사이클 오케스트레이터(게이트·커밋·롤백) | ❌ 잠금 |
| `scripts/lib/auto-dev/dual-ai-router.js` | Gemini→Groq 라우터, 코드블록/JSON 파싱, 정적·동적 검증 | ❌ 잠금 |
| `scripts/lib/auto-dev/failure-memory.js` | history.jsonl 압축 요약 + 방향 가이드 | ❌ 잠금 |
| `scripts/lib/auto-dev/protected-lock.js` | 보호 파일 목록·SHA256 매니페스트 | ❌ 잠금 |
| `scripts/lib/auto-dev/suite-gate.js` | 대상 스위트 매핑·승격 판정·베이스라인 | ❌ 잠금 |
| `scripts/lib/auto-dev/shadow-feature-eval.js` | 오프라인 코드 개선 채점(합성 데이터) | ❌ 잠금 |
| `docs/research-loop/protected-manifest.json` | 보호 파일 해시(37개) | ❌ 잠금 |
| `docs/research-loop/{latest-cycle,active-params,last-good-params}.json`, `history.jsonl` | 기존 래퍼와 공유하는 상태 | 데이터 |
| `docs/research-loop/metrics-baseline.json` | PASS 시점의 대상 스위트 지표(다음 사이클 회귀 판정 기준) | 데이터 |
| `docs/research-loop/auto-features/{market}.last-good.js` | **시장별** 마지막 승격 피처 스냅샷(정본). `{market}` = `crypto-futures-1h` / `spot-upbit-4h` / `kr-stock-1d` / `us-stock-1d` | 데이터 |
| `docs/research-loop/auto-features/reverted/` | 강등된 피처 모듈 보관(삭제 아님, 증거) | 데이터 |
| `docs/research-loop/auto-features.last-good.js` | **레거시 전역 파일 — 읽기 전용 폴백**. 2단계 이후 루프는 이 파일을 덮어쓰지 않는다 | 데이터(읽기전용) |
| `docs/stock-market-suite-result.{kr-stock-1d,us-stock-1d}.json` | 시장별 주식 스위트 산출물(정본). `docs/stock-market-suite-result.json`은 레거시 폴백 | 데이터 |

## 4. 잠금(보호) 대상

`protected-lock.js`의 `PROTECTED_PATHS`: 채점기(`run-*-suite.js`), `check-all.js`,
`apply-hypothesis-params.js`, 모델·학습·추론 코어(`tiny-model*.js`, `training-dataset.js`,
`engine.js`, `deployment-inference.js`, `outcomes.js`, `normalizers.js`, `walk-forward.js`,
`derivatives-history.js`), `test:temporal` 테스트 6종, `package.json`, 이 파이프라인의
referee 모듈 5종. 사이클 시작·종료 시 해시가 다르면 **즉시 중단(exit 2)** 한다.

보호 파일을 의도적으로 바꾼 뒤에는 운영자가 `node scripts/auto-dev-loop.js --refresh-manifest`로
재잠금해야 한다(자동 루프는 이 경로를 호출하지 않는다).

## 5. 실패 기억 & 목적 함수

`history.jsonl`의 최근 8사이클을 요약해 프롬프트에 주입한다.
사유 패밀리(`macro_f1_regressed`, `accuracy_regressed`, `log_loss_regressed`,
`log_loss_improvement_insufficient`, `syntax_check_failed`, `temporal_test_failed`,
`suite_failed`, `auto_code_rejected`)별 누적 횟수와, 반복 서명(동일 가설) 감지 시
"다른 메커니즘을 제안하라"는 지시가 자동 추가된다.
목적 함수: **logLoss·ECE 개선 + accuracy/macroF1 비회귀**.

## 6. 주기 실행 (권장)

기본은 하루 2~4회. Gemini 무료 쿼터(429)와 겹치지 않도록 07:20 / 19:20 KST 두 번을 권장한다.

cron (root):
```cron
20 7 * * * cd /root/seungjae20260713/market-prediction-lab && /usr/bin/node scripts/auto-dev-loop.js --target crypto-futures-1h >> logs/auto-dev.log 2>&1
20 19 * * 1-5 cd /root/seungjae20260713/market-prediction-lab && /usr/bin/node scripts/auto-dev-loop.js --target SPOT_UPBIT_4H >> logs/auto-dev.log 2>&1
```

PM2 (cron보다 로그/재시작 관리가 편할 때):
```bash
cd /root/seungjae20260713/market-prediction-lab
pm2 start scripts/auto-dev-loop.js --name auto-dev-1h --cron "20 7,19 * * *" --no-autorestart -- --target crypto-futures-1h
pm2 save
```
> `--no-autorestart` 필수(1회성 배치). 실패(exit 1)는 정상적인 롤백 신호이므로 재시작 루프를 만들지 말 것.

## 7. 운영 주의

- 신호검색기(`sig-*`, `watch_*_signals.mjs`)·실전 주문/계좌 경로는 이 파이프라인이 읽지도 쓰지도 않는다.
- `auto-features.js`는 기본 `enabled=false` opt-in 확장점이며, 프로덕션 모델 `featureOrder`에
  자동으로 붙지 않는다(기존 모델 바이트 동일성 유지). 코드 승격은 섀도 채점 근거와 함께 기록된다.
- 스위트는 실데이터를 네트워크에서 받으므로 실행 중 디스크/메모리 사용이 늘어난다.
- 롤백은 **사이클 시작 시점 파일 내용**으로 복원한다(untracked 파일이라 `git checkout` 불가).

## 8. 승격 피처 → 실제 학습 경로 연결 (overlay)

`src/features/auto-feature-plan.js`(잠금)가 유일한 연결 지점이다.

### 8.1 시장별 격리 (2단계)

승격 피처는 **시장별로 분리**된다. 루프는 스위트 실행 시 `MPL_MARKET=<target id>`를 주입하고,
플랜 로더는 다음 순서로 해석한다.

```
docs/research-loop/auto-features/<MPL_MARKET>.last-good.js   ← 정본(있으면 사용)
docs/research-loop/auto-features.last-good.js                ← 레거시 전역(읽기 전용 폴백)
(없음)                                                        ← overlay 비활성
```

- `MPL_MARKET` 미설정(레거시 호출자·수동 실행)이면 **동작은 2단계 이전과 완전히 동일**하다.
- 시장 파일이 없으면 레거시 전역 파일로 폴백하고 사유를 `legacy_global_fallback`으로 남긴다
  (plan.reason=`promoted_features_legacy_fallback`).
- 오타/미지의 시장값은 `normalizeMarket()`이 `null`로 만들어 **다른 시장 파일을 절대 집지 않는다.**
- 이관: 기존 전역 파일을 그대로 두면 첫 사이클에 각 시장이 알아서 폴백으로 시작하고,
  해당 시장에서 승격이 일어날 때 `<market>.last-good.js`가 새로 생성된다.

### 8.2 학습 경로 연결

- 승격 파일이 존재하면 `buildTrainingRecords`가
  레코드 `features`에 승격 피처를 append하고, `trainTinySoftmaxModel`이
  `featureOrder = BASELINE_MODEL.featureOrder + 승격 키`로 확장한다 → **스위트 산출물의
  `model.featureOrder`에 실제로 반영**(예: 1h 스위트 15 → 25).
- 채점 로직(`evaluateTinyModel`, `calibrateTemperature`, `compareCandidateToBaseline`,
  `test:temporal`, 승격 규칙)은 **한 줄도 바뀌지 않았다**. 스위트 파일도 수정하지 않았다.
- 방어: 파일 없음/문법 오류/키 개수 이상/중복 키/기저 피처와 충돌/NaN·Infinity/±8 초과/
  null 입력에서 throw/키 집합 불안정/시간누수 냄새(`futureClose`, `label.`, `horizon[` 등)가
  감지되면 **즉시 기저 피처 셋으로 폴백**한다. 폴백 사유는 그대로 로그에 남는다.
- 활성화 규칙: `MPL_AUTO_FEATURES=on|off`(강제) · 미설정 시 "승격 파일 존재 + `node --test`
  프로세스 아님"이면 자동. 그래서 **시험 배터리는 항상 15피처로 결정론적으로 유지**된다.

### 승격/강등 안전판

- 같은 사이클에서 승격 피처로 학습한 뒤 상대 판정이 실패하면 해당 시장의
  `auto-features/<market>.last-good.js`를 `auto-features/reverted/auto-features.reverted-<ts>.js`로
  **보관 이동**(삭제 아님)한다. 재채택 금지 검사는 `reverted/`와 레거시 루프 디렉터리를 모두 훑는다.
- 단, 비교 기준선이 15피처(비증강)였다면 데이터 변동과 피처 효과를 구분할 수 없으므로
  `overlay_attribution_inconclusive`로 기록하고 **강등하지 않는다**(교란 방지).
- 한 번 강등된 파일과 내용 해시가 같은 모듈은 재채택하지 않는다(진동 방지).

## 9. 상대(relative) 승격 판정

`--baseline-mode relative`(기본)는 **이번 실측 vs 직전 기준선**을 비교한다.
기준선 우선순위: `metrics-baseline.json`(마지막 승격) → `metrics-observed.json`(마지막 관측)
→ 스위트 실행 직전 산출물(동일 사이클 실측).

통과 조건:
```
(logLoss 개선 ≥ 0.002  또는  ECE 개선 ≥ 0.01 이면서 logLoss 악화 ≤ 0.002)
AND macroF1 변화 ≥ -0.005 AND accuracy 변화 ≥ -0.005
```
기술적 실패(`suite status=fail`), 비유한 지표는 모드와 무관하게 차단한다.
`absolute` 모드는 기존처럼 스위트 자체의 v1 대비 규칙(엄격)을 쓴다.

## 10. AI 폴백 체인

- Gemini: `GEMINI_MODEL` → `gemini-2.5-flash-lite` → `gemini-2.5-flash`
  (Gemini 쿼터는 프로젝트 단위이므로 429면 곧바로 Groq로 전환)
- Groq: `llama-3.3-70b-versatile` → `qwen/qwen3-32b` → `openai/gpt-oss-20b`
  (`GROQ_MODEL`에 커스텀 모델이 있으면 그 모델을 먼저 시도한 뒤 표준 체인)
  Groq 한도는 모델별이므로 429/403이어도 같은 제공자의 다음 모델을 계속 시도한다.

## 11. KR/US 주식 스위트 산출물 분리 (2단계)

문제: `research:stocks`는 KR 3종 + US 3종을 한 프로세스에서 전부 수집·학습하고 **단일 결과 파일**에
덮어썼다. KR(16:10)과 US(07:50) 크론이 겹치거나 연달아 돌면 서로의 산출물을 지웠고, US 사이클이
KR 심볼까지 재학습해 시간을 낭비했다.

해결(전부 **가산적**, env 미설정 시 기존 동작과 동일):

- `scripts/run-stock-market-suite.js`: `MPL_SUITE_GROUPS`(콤마 구분)로 `spec.group`을 필터한다.
  - 미설정/빈 값 → `ACTIVE_SPECS === SUITE_SPECS` (레거시와 동일 경로).
  - `MPL_SUITE_GROUPS=kr-stock-1d` → KR 3종만 수집·학습(`datasetCount=3`), 리포트 `scope`에
    `groups`/`requestedGroups`/`scopedByEnv` 기록.
  - 알 수 없는 그룹이면 네트워크 요청 전에 즉시 exit 1(오타로 전 시장을 재학습하는 사고 방지).
- `suite-gate.js` 대상 정의가 시장별 실행 정보를 갖는다.

| 대상 | suiteEnv | resultPath | legacyResultPath | 후보 모델 |
| --- | --- | --- | --- | --- |
| `kr-stock-1d` | `MPL_SUITE_GROUPS=kr-stock-1d` | `docs/stock-market-suite-result.kr-stock-1d.json` | `docs/stock-market-suite-result.json` | `docs/stock-candidate-models/kr-stock-1d` |
| `us-stock-1d` | `MPL_SUITE_GROUPS=us-stock-1d` | `docs/stock-market-suite-result.us-stock-1d.json` | `docs/stock-market-suite-result.json` | `docs/stock-candidate-models/us-stock-1d` |

- `auto-dev-loop.js`는 `suiteScript`가 있으면 `npm run` 대신 `node scripts/... <args>`로 직접 실행하고,
  산출물은 **정본 → 레거시** 순으로 읽는다(`resultPathCandidates`). AI 프롬프트용 요약
  (`buildCompactSummary`)도 KR/US 파일을 각각 읽어 병합하므로 분리 후에도 비어 보이지 않는다.
- `metrics-observed.json`/`metrics-baseline.json`은 tmp+rename 원자적 쓰기로 기록한다(부분 기록 방지).
- 크론은 시장별 `flock`(1단계) + 시장별 결과 파일(2단계)로 이중 보호된다. 기존 통합 산출물
  `docs/stock-market-suite-result.json`은 삭제하지 않는다(폴백·비교용).

## 12. 주식 피처 가시성 + 비용/EV 관측 (2단계-b)

### 12.1 주식 스위트의 featureOrder 노출

`run-stock-market-suite.js`의 그룹 결과(및 전체 artifact)에 다음 **가산 필드**를 추가했다.
스코어링·보정·승격 규칙은 한 줄도 바뀌지 않았다.

```
featureOrder        : ["return5","...", "afRetSpread", ...]   // 학습에 실제로 쓰인 순서
featureVisibility   : {
  applied           : true|false,
  keys              : ["afRetSpread", ...],   // BASELINE_MODEL.featureOrder와의 정확한 차집합
  baselineLength    : 15,
  effectiveLength   : 25,
  normalizationLength: 25,
  overlayEnv        : "on"|"auto",
  marketEnv         : "kr-stock-1d",
  source            : "trainTinySoftmaxModel(featureOrder)"
}
```

- `readTrainedFeatureOrder()`를 `suite-gate.js`로 옮겨 파생/스팟/주식 **세 가지 artifact 모양**을
  모두 처리한다(`model.featureOrder` 또는 노드 최상위 `featureOrder`). 루프의
  `report.trainedFeatureOrder`가 주식 타깃에서도 `null`이 아니라 실제 목록이 된다.
- 학습 미수행(`research_hold`/`data_blocked`)이면 `featureOrder: null` +
  `featureVisibility.reason="not_trained"`로 명시한다(추측 금지).

### 12.2 비용 테이블

`docs/research-loop/costs.json`(신설, 잠금) — 4개 시장의 왕복 비용(bps)과 시장 특성.

| 시장 | roundTripBps | 구성 | 특성 |
| --- | --- | --- | --- |
| `crypto-futures-1h` | 12 | 수수료 4.5/side + 슬리피지 1.5/side + 펀딩 1 | 숏 가능, 펀딩 캐리, 레버리지(3x 기본) |
| `spot-upbit-4h` | 20 | 수수료 5/side + 슬리피지 5/side | 롱온리(약세 신호=NO-TRADE), 호가 얇음 |
| `us-stock-1d` | 6 | 스프레드 2/side + 슬리피지 1/side | 무수수료 브로커, 대형주 유동성 가정 |
| `kr-stock-1d` | 33 | 위탁 1.5/side + **매도 거래세 20** + 스프레드 4 + 슬리피지 3 | 롱온리, 가격제한폭/VI, 호가·거래세 부담 |

`assumedHorizonMoveBps`는 라벨 지평의 평균 절대 이동폭 가정치(120/180/300/350)이며 **관측용 스케일**일 뿐이다.

### 12.3 EV · 회전율 · NO-TRADE 관측

`scripts/lib/auto-dev/cost-model.js`(잠금)가 사이클마다 계산한다.

```
confusion matrix → predicted counts → 방향성 거래만 집계
  tradeRate      = (pred bullish + pred bearish) / n      ← turnover proxy
  noTradeRatio   = pred neutral / n
  hitRate        = (bullish→bullish + bearish→bearish) / trades
  breakevenHitRate = 0.5 * (1 + roundTripBps / assumedHorizonMoveBps)
  evBpsPerTrade  = (2*hitRate - 1) * assumedHorizonMoveBps - roundTripBps
  evBpsPerSignal = evBpsPerTrade * tradeRate              ← 라벨 중첩 보정(보수적)
```

- 기록 위치: `metrics-observed.json[target].economics`, `history.jsonl[].economics`,
  그리고 사이클 로그의 `economics : ev=... (observation only)` 한 줄.
- **게이트 아님.** 모든 결과에 `observational:true, gating:false`가 박혀 있고, 승격/롤백 판정은
  이 값을 읽지 않는다. 음의 EV여도 PROMOTED가 가능하다.
- 실측 시계열을 몇 주 모은 뒤에야 `--baseline-mode`에 EV 조건을 넣을지 결정한다(그때도 별도 승인).

