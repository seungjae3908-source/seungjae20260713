# AI 연구센터 기능 완료 선언 (2026-11-30)

## 1. 선언

2026-11-30 부로 AI 연구센터(auto-dev + 5단계 승격 게이트, 4개 시장)의 **기능 구현·연동·오류 통제·통합 검증 완료**를 확정한다.

- 대상 시장: `crypto-futures-1h`, `spot-upbit-4h`, `kr-stock-1d`, `us-stock-1d`
- 대상 영역(10): AI 전략 자동 발굴 / 새로운 전략 생성·실험 / 머신러닝 학습·개선 / 실패 원인 분석·재학습 / 자동 백테스트 / 독립 OOS 검증 / Paper Trading·Forward 검증 경로 / 전략 승격·폐기 관리 / 4개 시장별 연구 관리 / 크론 자동 실행·결과 보고

## 2. 범위 구분 (혼동 금지)

| 구분 | 상태 |
|---|---|
| 시스템 구축·파이프라인 연동 | **완료** |
| 오류 통제(6상태 판정·MISSING/STALE 차단) | **완료** |
| 통합 검증(4개 시장 실측) | **완료** |
| 수익성 검증 | **미완료 (검증 영역)** — 4시장 중 3시장 순 EV 음수, PROMOTED 0건 |
| Paper Forward 실측(READY→VERIFIED→PROMOTED) | **미완료 (별도 단계)** — 활성화 금지 상태, fixture 로만 증명 |

기능 완료는 **수익성 검증 완료도, 실전 승격 완료도 의미하지 않는다.**

## 3. 단계 전환

- 신규 기능 개발 **영구 중단**(Feature Freeze 유지). 허용 범위: 버그 수정, 연동 검증, 실측 축적, 문서 갱신.
- 성능 검증 단계로 전환: 축적된 shadow 실측으로 승격 여부를 판정하되, 기준선·비용표·보호 파일은 그대로 보존한다.

## 4. 보호 조건 (계속 유효)

- `baseline` / `active-params.json` / `last-good-params.json` / `metrics-baseline.json` / `history.jsonl` 보존
- `costs.json` 및 승인 해시(`5705ce51dbfcee673b51944ac423eb1c59a1852a14d47e109e7bdf8fbf801444`) 변경 금지
- 보호 파일 40개: 수정 시 `--refresh-manifest` + `--verify-manifest` 필수
- 연구 루프 cron 4개 job: `#PAUSED-20261130#` 유지 (재개는 별도 승인)
- Paper Forward 활성화 금지 / 실계좌 연결·주문·자동매매 금지
- 데이터가 없거나 오래되면 `MISSING` / `STALE` 로 기록 (임의 생성·최신 위장 금지)

## 5. 승인 반영 내역 (2026-11-30)

일봉 데이터 수집 전용 cron 2줄을 반영했다(연구 루프 4개 job 은 중단 상태 그대로).

| 스케줄(KST) | 대상 | 명령 |
|---|---|---|
| `15 7 * * 2-6` | us-stock-1d | `run-stock-market-suite.js` (MPL_SUITE_GROUPS=us-stock-1d) |
| `40 16 * * 1-5` | kr-stock-1d | `run-stock-market-suite.js` (MPL_SUITE_GROUPS=kr-stock-1d) |

- 반영 전 백업: `/root/backups/auto-dev-final-20261130/crontab.before-stock-collect.txt`
- 두 job 은 데이터 수집/정규화 전용이며 승격·주문·자동매매 권한이 없다.
- 같은 명령을 1회 수동 실행하여 정상 동작(exit 0, `status=pass`)을 확인했다.

## 6. 잔여 항목

| 항목 | 처리 |
|---|---|
| stage-3 STALE 연결 | 보호 파일 수정 불필요(구조적 허점 미입증). PROMOTED 는 `paper.verified` 필수라 현재 도달 불가 |
| 공휴일 달력 미반영 | 알려진 한계로 보류(평일 근사, 보수적 STALE) |
| ABORT > ROLLBACK 우선순위 | 현행 동작 유지(보류) |
| Paper Forward 실전 원장 | 별도 성능 검증 단계로 이월(활성화 금지) |
| 기존 테스트 실패 1건(root chmod) | 범위 밖 유지 |
