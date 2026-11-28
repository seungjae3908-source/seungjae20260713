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
  → gate1 npm run check → gate2 npm run test:temporal → gate3 대상 스위트 + 승격 판정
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
| `docs/research-loop/auto-features.last-good.js` | 마지막 승격 시점 피처 파일 스냅샷 | 데이터 |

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
