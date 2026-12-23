# `costs.json` intent 전환 제안서 (OBSERVATION → GATE)

- 작성: 2026-12-06
- 상태: **제안 (미적용)** — AI는 `costs.json`을 수정하지 않았다. `protected-lock`이 차단한다.
- 관련 스킬: `cost-model-approval`

## 1. 현재 상태 (실측)

| 항목 | 값 |
|---|---|
| 파일 | `market-prediction-lab/docs/research-loop/costs.json` |
| sha256 | `5705ce51dbfcee673b51944ac423eb1c59a1852a14d47e109e7bdf8fbf801444` |
| 승인 로그 | `cost-table-approvals.jsonl` — operator, 2026-11-30T05:09:17.936Z, 동일 해시 |
| protected | `PROTECTED_PATHS` 40개 중 포함, manifest 해시 일치 |
| 쓰기 차단 검증 | `assertMutablePath("docs/research-loop/costs.json")` → **BLOCKED** |
| `intent` | `OBSERVATION ONLY. … They are NOT a promotion gate …` |

## 2. 왜 전환이 필요한가

현재 EV/턴오버는 **관측용**이다. `history.jsonl`에서 음수 EV 사이클도 `PROMOTED`될 수 있는 구조다.
게이트로 전환하면 "비용 반영 후 EV가 음수인 사이클"은 승격될 수 없다.

## 3. 선행 조건 (충족 전 전환 금지)

1. **비용 구성 합계 불일치 해소** — 현재 `feeBpsPerSide 4.5×2 + slippageBpsPerSide 1.5×2 + funding 1 = 13bps` vs 선언 `roundTripBps 12`. 게이트로 쓰면 1bps 과소 계상이 그대로 승격 판정에 들어간다.
   - 근거: `history.jsonl` → `"assumptions":["component_sum_mismatch:sum=13,declared=12"]`
2. **관측 시리즈 검토** — `metrics-observed.json` / `history.jsonl`에서 최소 N사이클의 EV 분포 확인 (권장 N≥30, 음수 비율·MDD 포함).
3. **비용 정본 단일화** — 홀드아웃 엔진은 `historical-backtest-data.js`의 하드코딩 비용(≈20bps)을 쓴다. 게이트 기준(12bps)과 다르므로, 어느 쪽을 정본으로 할지 먼저 결정한다. (`docs/research-audit-final-holdout-20261206.md` F3)

## 4. 변경 내용 (정확한 diff)

```diff
-  "intent": "OBSERVATION ONLY. These numbers feed the EV / turnover / NO-TRADE telemetry in metrics-observed.json and history.jsonl. They are NOT a promotion gate: a cycle can still be PROMOTED with a negative EV estimate. Promote to a gate only after the observation series is reviewed.",
+  "intent": "PROMOTION GATE. Net-of-cost EV from this table blocks promotion: a cycle with negative EV after costs cannot be PROMOTED. Components must sum to roundTripBps and the sha256 must appear in cost-table-approvals.jsonl.",
```

## 5. 절차 (operator 전용 — AI 실행 금지)

```bash
cd /root/seungjae20260713/market-prediction-lab

# 1) (선행) 구성 합계를 roundTripBps와 일치시킨다 (12 → 13 또는 수수료 조정)
#    값 변경은 반드시 사람이 판단한다.

# 2) intent 문구 교체 후, 새 해시를 승인 로그에 append
node scripts/record-cost-table-approval.js --by "<승인자>" --note "intent: observation -> promotion gate"

# 3) protected manifest 재생성 (보호 파일이 바뀌었으므로 필수)
node -e "import('./scripts/lib/auto-dev/protected-lock.js').then(m=>m.writeManifest(process.cwd(),{note:'costs intent gate promotion'}))"

# 4) 무결성 확인
node -e "import('./scripts/lib/auto-dev/protected-lock.js').then(async m=>console.log(JSON.stringify(await m.verifyProtectedIntegrity(process.cwd()))))"
```

## 6. 롤백

```bash
# intent를 observation 문구로 되돌리고, 다시 승인 + manifest 재생성
git checkout -- docs/research-loop/costs.json
node scripts/record-cost-table-approval.js --by "<승인자>" --note "rollback to observation-only"
node -e "import('./scripts/lib/auto-dev/protected-lock.js').then(m=>m.writeManifest(process.cwd(),{note:'rollback'}))"
```

기존 승인 로그는 **append-only**이므로 삭제하지 않는다.

## 7. 리스크

- 전환 즉시, 그동안 `PROMOTED`되던 음수 EV 사이클이 전부 `ABORT`로 바뀔 수 있다. 먼저 shadow 모드에서 1~2사이클 dry-run 권장.
- 홀드아웃 엔진 비용(≈20bps)과 테이블(12bps)이 다르면, 같은 전략이 엔진에 따라 다른 판정을 받는다. 3번 선행 조건 없이는 전환하지 않는다.

## 8. 이 문서의 한계

- 방법론 제안이며 투자 조언이 아니다.
- AI는 `costs.json`·manifest·승인 로그를 **수정하지 않았다**. 위 명령은 사람이 실행해야 한다.
