# AI 연구센터 — 연구 산출물 전수 조사 및 앱 통합 보고 (2026-12-02)

> 이 문서는 읽기 전용 조사 결과와 앱 조회 기능 통합 내역을 기록한다. 실거래·주문·계좌·크론·워커·데몬은 변경하지 않았다. executionAuthority=NONE.

## 1. Git 동기화 상태

| 항목 | 값 |
|---|---|
| 서버 HEAD | `1c9124231` (2026-11-29 21:15 +0900, branch `fix/worker-esy-dirname-20261023`) |
| GitHub main | `00c23ea30ede14d4a0b630508b50057a6e69cc37` (2026-10-23 00:19 UTC) |
| 관계 | **fast-forward 불가(분기)** — main은 HEAD의 조상이 아님, 좌/우 커밋 10469 / 10484 |
| 서버 미커밋 변경 | 기존 다수 파일 수정 상태(연구 산출물·dist 포함). 이번 작업에서 커밋·병합·배포 없음 |

main 병합은 사용자 승인 없이 진행하지 않았다. 서버가 main보다 앞선 별도 이력이므로 강제 병합은 금지 대상이다.

## 2. 산출물 인벤토리 (원본 검증 우선)

| 시장 | 시간봉 | 상태/판정 | 모델 | 데이터 기간 | TRAIN/VAL/OOS | LogLoss 기준→후보 | ECE 기준→후보 | Acc 기준→후보 | MacroF1 기준→후보 | 비용 | 활성/승격 | 원본 경로 | SHA256(앞16) |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| crypto-futures-15m | 15m | SHADOW_CANDIDATE_ISOLATED | tiny-softmax-crypto-futures-15m-funding-v2-calibrated | suite 2026-12-01 | 1674/354/356 | 1.136 → 1.129 | 0.1274 → 0.1143 | 28.37% → 29.21% | 0.2360 → 0.2585 | 미반영 | 활성 아니오 / 승격 아니오 | `docs/candidate-models-v2/crypto-futures-15m-funding-v2.json` | `923103039780502d` |
| crypto-futures-1h | 1H | RESEARCH_HOLD | tiny-softmax-crypto-futures-1h-funding-v2-calibrated | suite 2026-12-01 | 1246/254/256 | 1.230 → 1.229 | 0.2473 → 0.2505 | 17.97% → 17.58% | 0.1307 → 0.1266 | 미반영 | 활성 아니오 / 승격 아니오 | `docs/candidate-models-v2/crypto-futures-1h-funding-v2.json` | `d6191788f185b81c` |
| spot-upbit-4h | 4H | RESEARCH_HOLD | 기준선 유지 | MISSING | —/—/360 | 1.280 → 1.160 | 0.2036 → 0.1459 | 36.11% → 31.39% | 0.2428 → 0.2571 | 왕복 20bps | 활성 아니오 / 승격 아니오 | `docs/upbit-spot-suite-result.json` | `93c624366f0df4d3` |
| kr-stock-1d | 1D | RESEARCH_HOLD | tiny-softmax-kr-stock-1d-v1-calibrated | 2016-12-05~2026-12-01 | 2351/498/498 | 1.265 → 1.150 | 0.1667 → 0.1084 | 42.97% → 34.14% | 0.3497 → 0.3279 | 왕복 33bps | 활성 아니오 / 승격 아니오 | `docs/stock-market-suite-result.kr-stock-1d.json` | `d91a54ba4b6e37ab` |
| us-stock-1d | 1D | RESEARCH_HOLD | tiny-softmax-us-stock-1d-v1-calibrated | 2016-12-05~2026-12-01 | 2421/513/516 | 1.324 → 1.172 | 0.2032 → 0.1562 | 35.08% → 26.94% | 0.3033 → 0.2601 | 왕복 6bps | 활성 아니오 / 승격 아니오 | `docs/stock-market-suite-result.us-stock-1d.json` | `6bd3848963a8666c` |

추가 원본:

| 파일 | SHA256(앞16) | 용도 |
|---|---|---|
| `docs/research-loop/research-center-status.json` | `5a59694c71c98a07` | 존재 |
| `docs/research-loop/history.jsonl` | `f16c6f65e14d35bc` | 존재 |
| `docs/candidate-models-v2/crypto-futures-15m-funding-v2.json` | `923103039780502d` | 존재 |
| `docs/candidate-models-v2/crypto-futures-1h-funding-v2.json` | `d6191788f185b81c` | 존재 |
| `docs/upbit-spot-suite-result.json` | `93c624366f0df4d3` | 존재 |
| `docs/stock-market-suite-result.kr-stock-1d.json` | `d91a54ba4b6e37ab` | 존재 |
| `docs/stock-market-suite-result.us-stock-1d.json` | `6bd3848963a8666c` | 존재 |
| `docs/derivatives-suite-result.json` | `c63bc2256862474e` | 존재 |

실험 이력(history.jsonl): 총 34 사이클, 중복 experimentKey 0건, 마지막 사이클 2026-11-30T05:52:26.747Z(ABORT). 실패·보류 실험도 삭제하지 않고 그대로 조회된다.

## 3. 오류·불일치 점검 결과

### 3-1. 사용자 설명 vs 원본 아티팩트 차이 (원본 우선)

- **crypto-futures-1h ECE**: 요청 설명은 "ECE 0.254 → 0.2505"였으나, 원본(candidate-models-v2/crypto-futures-1h-funding-v2.json)은 **기준선 v1 ECE 0.2473 → 후보 v2 0.2505**로 **ECE는 오히려 악화(0.003248)**다.
- LogLoss는 1.2303 → 1.2285로 소폭 개선(0.001787)이지만 판정 임계값 미달이며, Accuracy -0.39%p, MacroF1 -0.004077(악화)로 **종합 개선 미달 → research_hold** 판정은 원본과 일치한다.
- 원본 검증 결과를 우선하며, 위 수치 차이는 앱에 원본 값으로 표시된다.

### 3-2. 상태 아티팩트 누락 (중간 심각도)

- `research-center-status.json`의 markets 키는 crypto-futures-1h, spot-upbit-4h, kr-stock-1d, us-stock-1d로, **crypto-futures-15m이 빠져 있다**.
- 15m는 후보 아티팩트(`candidate-models-v2/crypto-futures-15m-funding-v2.json`)에는 존재하고 지표도 완전하므로, UI는 후보 아티팩트를 직접 읽어 표시한다. 상태 파일 재생성은 기존 산출물 변경이므로 이번 작업에서 하지 않았다(후속 승인 필요).

### 3-3. 승격 의미 혼동 위험 (높음, 수정 완료)

- 15m 후보 아티팩트의 `promotion.promoted=true`는 **shadow 후보 등록**을 뜻하며 활성 모델 승격이 아니다. 그대로 표시하면 "승격 완료"로 오인된다.
- 앱 계약에서 `activeModel:false`, `promoted:false`, `promotionBlocked:true`, `realtimeScannerApplied:false`를 **구조적으로 강제**하고, verdict를 `SHADOW_CANDIDATE_ISOLATED`로 고정했다(테스트로 고정).

### 3-4. 비용·표본·누수 점검

- crypto 후보: 비용 미반영(TRAIN/TEST 순수 ML 지표) → 앱에 "비용 미반영"으로 표시. 1H 거래 게이트는 왕복 12bps, 평균 EV -7.39bps(거래 2917건)로 별도 표기.
- spot/kr/us: 거래 게이트 비용 반영(왕복 20/33/6bps), 평균 EV -2.37/-24.42/+38.8bps, 거래 237/808/947건. US는 거래 게이트 pass이나 ML 개선 미달로 research_hold 유지(자동 승격 없음).
- 표본 분리: crypto 1H TRAIN 1246 / VAL 254 / OOS 256 (purged 24), 15m TRAIN 1674 / VAL 354 / OOS 356. 서로 다른 표본 수 결과를 합산하지 않는다.
- 누수 검사 메타: 15m/1H 모두 fundingUsesOnlyRecordsAtOrBeforeAnchor=true, openInterestBackfillUsed=false, currentValuesAppliedToPast=false → 앱에 PASS로 표시.
- 잔여 위험: crypto 후보 OOS는 단일 홀드아웃이며 비용 반영 백테스트가 아니므로, ECE만 개선된 결과를 전체 개선으로 표시하지 않도록 4개 지표를 모두 노출한다.

### 3-5. 중복·최신성

- history experimentKey 중복 0건, 과거 결과가 최신을 덮는 흔적 없음(최신순 정렬).
- `research-center-status.json` generatedAt 2026-11-30T11:56:32.920Z vs 후보/서비스 산출물 최신 2026-12-01T20:49Z(derivatives) → **상태 파일이 약 1일 지연**. 앱은 각 원본을 직접 읽어 지연 영향을 받지 않는다.

## 4. BTC Adaptive Grid (모델 OOS와 분리)

| 항목 | 값 |
|---|---|
| 전략 | D 규칙(RANGE 하단 이탈 시 신규 매수 차단) Paper Forward |
| 판정 | PAPER_FORWARD_CONTINUE (승격 없음) |
| 시드 워밍업 | 2026-11-01 ~ 12-01, 2,880봉, D -99.40 USDT / MDD 13.83% / RT 24 |
| 실제 포워드 | 2026-12-02 07:15 KST 이후 1봉(관측 0.02일) — 시드와 합산하지 않음 |
| D_REDUCED | 손실·MDD·비용 약 1/3 축소, 순손익/MDD -0.726 vs D -0.719(위험 단위 성과 개선 아님) / 계획 상한 120 USDT vs 실제 누적 최대 363 USDT 구분 표기 |
| 실행 권한 | NONE · 실거래 미승격 |

BTC Grid는 4개 시장 예측 모델의 OOS 표에 합산하지 않는다.

## 5. 앱 통합 내역

기존 연구센터를 재사용하고 중복 화면을 만들지 않았다.

| 파일 | 변경 |
|---|---|
| `research-dashboard/server.mjs` | `readResearchMarkets()` 추가 — 상태/후보/서비스/실험 산출물을 읽어 `researchMarkets`로 제공, SHA256·누락·중복 계산. 실패 시 MISSING, 값 보정 없음 |
| `api-server/src/services/research-center-readonly-contract.service.ts` | `researchMarkets` 화이트리스트 sanitizer — 절대경로/비밀값 차단, verdict enum 제한, 활성/승격 강제 false |
| `stock-analyzer/src/lib/research-center.ts` | `ResearchMarkets` 타입 및 overview 필드 추가 |
| `stock-analyzer/src/components/research-markets-panel.tsx` | 시장 선택·시간봉·기준선/후보 4지표·표본·비용·누수·판정 사유·실험 이력·상세 근거(원본 경로/SHA) 패널. 승격 버튼 없음 |
| `stock-analyzer/src/pages/research-center.tsx` | 연구 현황 탭에 패널 렌더 |
| `stock-analyzer/src/components/research-center-general.tsx` | 간편 보기(기본 진입)에도 동일 패널 렌더 |

조회 항목: A 전체 현황(시장 5개·최근 사이클·업데이트·성공/실패/보류·기준선·후보 수·OOS 상태), B 시장별 결과(시간봉·모델·기간·TRAIN/VAL/OOS·4지표·기준선 대비·비용·누수·판정·근거), C 실험 이력(가설·상태·사유 보존), D 후보 관리(격리·비활성·승격 불가 사유), E 안전(executionAuthority=NONE·주문 없음·SHA·MISSING), F 상세 조회(모바일/데스크톱 공통 다이얼로그).

## 6. 테스트

| 대상 | 결과 |
|---|---|
| research-dashboard `node --test test/*.test.mjs` | 64/64 PASS (신규 2건 포함) |
| research-dashboard 신규 `research-markets.test.mjs` | 2/2 PASS — 5개 시장, 15m 격리, 활성/승격 false, SHA 형식, 상대경로, 상태 아티팩트 누락 보고 |
| api-server `research-overview.test.ts` | 3/3 PASS |
| api-server 신규 sanitizer 테스트 | 2/2 PASS — 승격 강제 차단, 절대경로 redaction, 잘못된 verdict 거부 |
| api-server `tsc --noEmit` | PASS |
| stock-analyzer `tsc --noEmit` | PASS |

## 7. 보호 시스템 확인

- 실시간 검색기 4종·`watch_*.mjs`·스캔 워커·크론·데몬·BTC Grid 설정: **무변경**.
- 실계좌/거래소 개인 API/주문 어댑터: **미사용**, executionAuthority=NONE.
- 기존 기준선·D1 기준선·`FROZEN.sha256`·연구 원본 아티팩트: **수정/삭제 없음**(읽기만 수행).
- 배포·PM2 재시작·main 병합: **미수행**.

## 8. 남은 제한 / 후속(승인 필요)

1. `research-center-status.json` 재생성으로 15m 시장을 포함시키는 작업(기존 산출물 갱신) — 별도 승인 필요.
2. GitHub main과 서버 이력 분기(10469/10484) 해소 방침 — 사용자 승인 없이 병합 금지.
3. crypto 후보의 비용 반영 OOS 백테스트는 아직 없음(비용 미반영 표시 유지).
4. US 주식 거래 게이트 pass와 ML hold가 공존 — 자동 승격 없이 research_hold 유지.
5. 실제 운영 배포/PM2 반영은 이번 범위에서 제외(코드·테스트만).
