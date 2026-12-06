# Stage-5 (실전 성과) 승격 게이트

auto-dev 루프의 최종 판정은 `scripts/lib/auto-dev/trading-gate.js` 하나에서 나온다.
ML 품질(1~4단계)과 거래 성과(5단계)는 **합치지 않고** 각각 기록한 뒤 상태 기계로 조합한다.

## 상태 기계

| 상태 | 의미 | EXIT |
| --- | --- | --- |
| `PROMOTED` | ML·Temporal·OOS·비용 차감 순 EV·Paper Forward 모두 통과 (연구 챔피언 승격만. 실계좌/자동매매 권한 없음) | 0 |
| `PASS` | 연구 검증 통과 + 정책상 Paper Forward 불필요(`paperForward.required=false`) | 0 |
| `PAPER_CANDIDATE` | 연구 검증 통과, Paper Forward 산출물은 있으나 미검증 | 7 |
| `PAPER_PENDING` | 연구 검증 통과, Paper Forward 산출물 자체가 없음 | 6 |
| `ROLLBACK` | 유효한 검증 결과에서 성능 악화(순 EV ≤ 0, fold 미달, MDD 초과, ML 미달) | 1 |
| `ABORT` | API/데이터/파싱/검증 오류, 필수 데이터 부재(비용 누락·미승인, 방향 분해 불가, 표본 부족) | 5 |

판정 순서: `ml.aborted → ABORT` → `trading.blocked → ABORT` → `!ml.pass → ROLLBACK`
→ `trading.fail → ROLLBACK` → (`paperForward.required=false → PASS`) → `paper.verified → PROMOTED`
→ 산출물 있음 → `PAPER_CANDIDATE` → 없음 → `PAPER_PENDING`.

`PASS/PAPER_*` 는 운영 경로에 미검증 코드를 남기지 않는다. 코드/파라미터 스냅샷은
`docs/research-loop/paper-candidates/<target>-<codeDigest>-<paramsHash>.js` 와
`paper-candidates.jsonl` 에 남기고, active-params 는 last-good 으로 되돌린다.
de-promotion(기존 promoted 모듈 회수)은 `ROLLBACK` 에서만 수행한다.

## 비용 (중복 차감 금지)

* 순손익은 shadow 엔진이 이미 `config.costBps` 를 반영해 계산한다.
* 게이트는 **엔진 costBps == costs.json roundTripBps** 인지만 검증한다(`cost_assumption_mismatch` → ABORT).
* costs.json 에 값이 없으면 낙관적 기본값으로 채우지 않고 `MISSING` → ABORT.
* 구성 항목 합산이 선언 roundTripBps 와 다르면 `component_sum_mismatch` 경고만 남긴다
  (순손익은 선언값으로 계산됐고, 그 값이 엔진과 일치하는지는 위에서 검증됨).
* `0` 은 결측이 아니다(예: us-stock commission 0bp).

## 임계값 정책 (`docs/research-loop/gate-policy.json`)

* 최소 거래 수는 상수로 두지 않고 관측 승률·비용·가정 이동에서 유도한다
  (`requiredTrades`: 손익분기 승률 b=0.5(1+c/move), 95% 신뢰 n=⌈z²p(1-p)/(p-b)²⌉).
* MDD 상한 / 연속 손실 한도 / fold 집중도는 **기본 null = 미강제**. 사람이 실측
  (Paper Forward)을 근거로 값을 넣을 때만 enforce 된다.
* 게이트는 강제하지 않는 대신 `riskProposal`(관측 worstMdd × 1.5, 관측 최대 연속 손실)을
  기록으로 남겨 정책 확정의 근거로 쓴다.

## costs.json 보호

`costs.json` 은 보호 파일이다(자동 루프가 수정하면 post-guard 에서 차단). 값 변경은
사람이 직접 하고, `node scripts/record-cost-table-approval.js --by "<승인자>" --note "<사유>"`
로 sha256 을 `docs/research-loop/cost-table-approvals.jsonl` 에 append 한다. 승인 로그에
현재 해시가 없으면 게이트는 `cost_table_unapproved` 로 ABORT 한다.

## 방향 평가

* `crypto-futures-1h` 만 LONG/SHORT 를 분리 평가한다. 양방향 모두 순 EV > 0 이고
  방향별 표본이 충분해야 통과한다(한 방향 통과가 다른 방향을 대신하지 못함).
* 방향 분해는 거래 단위 레코드가 필요하다. 엔진이 아직 남기지 않으면
  `direction_breakdown_unavailable` → ABORT (통과로 처리하지 않는다).
* 엔진이 `direction-stats.json` 또는 `trades.jsonl`(`{side,netBps}`)을 남기면
  게이트 코드 수정 없이 자동으로 연결된다.
* kr/us/spot 은 `long_only` 정책을 유지한다.
