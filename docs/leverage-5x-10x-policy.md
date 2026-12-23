# 코인선물 레버리지 5배·10배 운용 정책 (2026-12-22 대표 승인)

## 근거
- 게이트 통과 실측(12-14~21): SPOT 55%·+1.43%, FUTURES 47.2%·+0.27%(SHORT 80% n=10, LONG 39.5%), US 26.7%(n=35, 표본 부족).
- FUTURES 통과 LONG: BTC 6h<0 13건 15.4%·-1.60% vs BTC 6h>=0 11건 54.5%·+0.81%.
- 승률 80~90%는 1.5R 구조에서 비현실적 → 현실 목표는 55~60%(1.5R) + 기대값/낙폭 개선.

## 확정 원칙
1. 메인 트레이딩(거미줄 자동매매)은 **5배 고정** 유지.
2. **1회 리스크 = 원금 1% 고정**.
   - 적용: `/opt/stock-app/start-stock-app.sh` `FUTURES_WEB_GRID_RISK_PCT=1` (기존 2).
   - 롤백: `FUTURES_WEB_GRID_RISK_PCT=2` 후 `pm2 restart stock-app --update-env`.
3. **손익비 1.5R**: 손절 증거금 15%(가격 -3% @5x), 익절 증거금 22.5%(가격 +4.5% @5x).
   - 적용: `/opt/stock-app/data/futures-web-grid/engine_config.json` `tpMarginPct: 22.5`, `slMarginPct: 15`, `leverage: 5`.
   - 자본 736.38 USDT 기준: 1건 증거금 49.09 USDT, 명목 245.46 USDT, 손절 시 -7.36 USDT(1%), 익절 시 +11.05 USDT.
4. **BTC 추세 필터**:
   - 알림(선물 watcher): `futures_accuracy_gate.mjs` `LONG_BTC_DOWNTREND` — BTC 1H 마감봉 6시간 수익률 < 0 이면 LONG 차단(컨텍스트 조회 실패 시 fail-open). 롤백 `VETO_LONG_BTC_DOWNTREND=0`.
   - 자동매매: 기존 `crypto-market-regime` 리스크오프(`MARKET_REGIME_RISK_OFF`) 시 live LONG 차단 유지.
5. **10배 특화는 메인으로 쓰지 않음(조건부 서브 전략, 별도 소액 전진 검증 후에만)**:
   - 손절 가격 1.5~2.5% 이하(증거금 손절 15~25% @10x).
   - 청산 거리(약 8.5%) ≥ 손절 거리 ×3 보장 → 1회 리스크 원금 0.5% 이하.
   - 펀딩·수수료 필터 필수: 펀딩 지급 시각 전후 신규 진입 금지, 음의 펀딩 LONG 차단 유지.
   - 전진 표본 100건 이상에서 승률·기대값(비용 후) 확인 전까지 확대 금지.
   - 레버리지 자체는 승률을 올리지 않으므로 기대값(원금 기준)은 5배와 동일, 변동성만 커진다는 점 유의.

## 백업
- `/root/backups/start-stock-app.sh.bak.20261222-092336`
- `/root/backups/engine_config.json.bak.20261222-092336`
- `/root/futures_accuracy_gate.mjs.bak.20261222-090038`, `/root/watch_futures_signals.mjs.bak.20261222-090038`

## 재검증 기준
- 23:20 일일 정확도 크론 산출물로 2주간 누적:
  - FUTURES 전체 승률 55% 이상, BTC 게이트 차단 로그 정상, 기대값(수수료·펀딩 후) > 0.
  - 최대낙폭 -10% 이내, 연속 4패 이상 구간에도 규칙 유지.
- 기준 미달 시 리스크 0.5%로 추가 축소 또는 게이트 강화.

## 10배 후보 기준선 (2026-12-22, eval 12-14~21)
- 게이트 통과 + 손절 ≤2.5% (10배 조건) 부분집합:
  - LONG: 21건 승률 47.6%, 평균 +0.37%
  - SHORT: 10건 승률 80.0%, 평균 +1.58% (표본 10건 — 확대 금지)
- 10x 전환 판단은 이 기준선 대비 전진 표본 100건 이상 확보 후 진행한다.
  - LONG은 47.6%로 아직 기준 미달 → 10x 대상에서 제외하고 5x 유지.
  - SHORT는 손절 ≤2.5% 조건에서만 후보(현재 게이트 SHORT 손절 <2%와 동일).

## paper 전용 숏 검증 규칙 (2026-12-22 대표 승인, 커밋 3757d89ab)
- 배경: live 숏 16건 -89.25USDT · paper 숏 9건 -29.29USDT(하락형 SELL 13건 -80.08). 다만 선물 알림 게이트 통과 숏은 10건 80%·+1.58%(손절 2% 이하).
- 적용 범위: **paper만**. live 숏은 계속 `FUTURES_WEB_GRID_ALLOW_SHORT=1` 명시 해제 전까지 차단(`SHORT_ENTRY_DISABLED`).
- 진입 조건(전부 통과해야 함):
  1. AI 13인 확인 신호만(규칙 폴백 숏 금지: `SHORT_AI_CONFIRMATION_REQUIRED`).
  2. 확신도 80 이상(`SHORT_CONFIDENCE_BELOW_80`).
  3. AI 손절가가 현재가 위 2% 이내(`SHORT_STOP_ABOVE_2PCT` / 없으면 `SHORT_STOP_INVALID`).
  4. 반등 거부 확인: 현재가 < EMA20 && MACD 히스토그램 < 0(`SHORT_REBOUND_NOT_REJECTED`).
- 운용 파라미터(`shortEntryConfig`): 물타기 금지(1칸) · 리스크 0.5%(롱 1%의 절반) · 익절 ROE +10%(가격 -2% @5x) · 손절 가격 +2%(증거금 -10% @5x) · 트레일링 비활성(`trailingDisabled`, 고정 절대 TP/SL).
  - 자본 736.38 USDT 기준 1건 증거금 36.82 USDT(명목 184.1 USDT), 손절 시 -3.68 USDT, 익절 시 +3.68 USDT(비용 전).
- 롤백: `FUTURES_WEB_GRID_PAPER_SHORT=0` 설정 후 재기동(코드 변경 불필요).
- live 개방 기준: paper 숏 전진 표본 20~30건에서 승률 55% 이상·기대값(비용 후) 플러스 확인 후 live 1% 리스크로 검토.

## paper 롱·숏 물타기 실험 (2026-12-22 대표 지시, 커밋 a29bbde61)
- 배경: 시뮬레이션 F3(1/4 분할×3회 추가·리스크 고정·TP 10% ROE/SL 15%·트레일링 비활성)에서만 손익분기 승률 63% 대비 여유가 있었다. 숏도 같은 방식으로 paper 검증한다.
- 적용 범위: **paper만**(롱·숏 공통). live 는 기존 설정(MAX_SLOTS=1·트레일링 유지·숏 물타기 금지) 그대로.
- paper 거미줄 설정(`paperGridConfig`): `maxSlots=4`, 1차·추가칸 각 `25%`(합계=필요증거금 100% → 리스크 유지), `TP=증거금 +10% ROE(가격 ±2% @5x)`, 롱 `SL=증거금 15%(가격 -3%)`, 숏 `SL=가격 +2%(증거금 10%)`, 트레일링 비활성(고정 절대 TP/SL, 평단 변경 시 재계산).
- 추가칸(물타기) 자동 조건: 직전 체결가 대비 역방향 **롱 1.2% / 숏 0.7%** 이상, 평단보다 불리, 60분 간격, 손절가 0.5% 이내 접근 금지, 최대 4칸.
  - 숏 SL 이 2%로 좁아 롱(1.2%)보다 촘촘한 0.7% 간격을 쓴다(4칸 합계 손실은 리스크 0.5% 유지).
- 롤백: `FUTURES_WEB_GRID_PAPER_GRID=0` 설정 후 재기동(코드 변경 불필요).
- 검증 기준: paper 롱·숏 각 20건 이상 누적 후 승률 55%↑·비용 후 기대값 플러스면 파라미터 고정 및 live 검토.
