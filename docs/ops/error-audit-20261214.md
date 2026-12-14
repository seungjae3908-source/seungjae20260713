# 앱 전체 UI·기능 전수 오류 감사 (2026-12-14 23:39 KST~)

범위: https://lsj119.com 로그인 후 연구실(/lab) · 분석실(/office) · 트레이딩(/trading) · 환경설정(팝업: 메뉴/계정/텔레그램/계좌연동/자동매매) × 시장 4개(KR/US/SPOT/FUTURES) × 시간봉 6개(1m~1D) + 전체차트 모달 + 모바일(390px).
증거: `/tmp/audit-20261214/*.png`, `metrics.json`, `events.json` (Playwright, serviceWorkers 차단, 실제 네트워크).

| ID | 화면/기능 | 입력 | 상태 | 결과 | 증거/조치 |
|---|---|---|---|---|---|
| UI-01 | 환경설정·계좌연동·자동매매 팝업 색 | 데스크톱/모바일 | 라이트 | FIXED | 실측: `--card-alpha: 0.72`, `--bg-alpha: 0`으로 팝업이 반투명 → 뒤 차트가 비침. `settings.tsx` card-alpha 1, 계좌연동·자동매매 팝업 `bg-card`, 오버레이 `bg-black/60` 통일 |
| UI-02 | 팝업 헤더 제목 정렬 | 3개 팝업 | 전체 | FIXED | 제목이 뒤로가기 버튼 옆 왼쪽 정렬. `ModalHeader` 3열 그리드로 제목 중앙정렬 |
| UI-03 | 첫 로딩 빈 화면 | /trading 첫 진입 | 로딩 | FIXED | `PageFallback` 스켈레톤이 `bg-muted/40`이라 배경과 거의 같아 빈 화면(5~9초). 스켈레톤 대비 상향 + 보이는 "화면을 불러오는 중입니다." 스피너 추가 |
| UI-04 | 분석실 MTF 그리드 틀어짐 | /office 1H | 정상 | FIXED | 6칸이 5열+1개(일봉 왼쪽 고립). `minmax(210px)` → `minmax(160px)`로 6열 정렬 |
| UI-05 | 연구실 말풍선 단어 중간 줄바꿈 | /lab KR | 정상 | FIXED | "매수 근거 상위 3종목 (국내주\n식)"로 괄호 안 단어가 쪼개짐. `wordBreak: keep-all` |
| UI-06 | 사이드바 중복 라벨 | 데스크톱 | 전체 | FIXED | 그룹 제목 "사무실/트레이딩/연구실"과 단일 항목 라벨이 같은데 두 번 표시. 같으면 그룹 제목 숨김 |
| FN-01 | 로그인 후 4개 화면 로드 | 전 화면 | 정상 | PASS | 콘솔 오류 0, 페이지 오류 0 |
| FN-02 | 분석실 4시장 전환 | KR/US/SPOT/FUTURES | 정상 | PASS | 각 시장 차트 캔버스 7개, HTTP 4xx/5xx 0 |
| FN-03 | 분석실 6시간봉 | 1m/5m/15m/1H/4H/1D | 정상 | PASS | 각 캔버스 7개, HTTP 오류 0 |
| FN-04 | 전체차트 모달 | /office | 정상 | PASS | 캔버스 14개, 닫기 동작 |
| FN-05 | 환경설정 메뉴·계정·텔레그램 | 팝업 | 정상 | PASS | 각 화면 표시, HTTP 오류 0 |
| FN-06 | 계좌연동·자동매매 팝업 | 팝업 | 정상 | PASS | 표시·닫기 동작, 읽기 전용(저장/실행 버튼 미클릭) |
| FN-07 | 모바일 390px | /lab /office /trading /설정 | 정상 | PASS | 가로 넘침 0(scrollWidth 390=innerWidth 390), 차트 표시 |
| FN-08 | 서버 로그 4xx/5xx | 배포 후 | — | PASS | 브라우저 스윕 HTTP 4xx/5xx 0건 |
| DATA-01 | KR 1H 마지막 봉 시각 | 005930 1H | 장 마감 | BLOCKED | 마지막 봉 19:00 KST(정규장 15:30 이후). 키움 1H 시간외 봉 정책 확인 필요(기존 백로그) |
| DATA-02 | 폐장 후 AI 리스크 문구 | 005930 1H | 장 마감 | OBSERVE | "데이터 상태가 오래되었으며 거래량이 저조합니다" — 장 마감을 오래된 데이터로 해석한 AI 문구 |
| PERF-01 | 첫 로딩 지연 | /trading 첫 진입 | 정상 | OBSERVE | 첫 캔버스 7.3초(체크리스트 기준 실측). 이전 4.0초(/office)와 편차 존재 |
| AI-01 | 종합분석 AI 해설 | /office·/trading 전환 반복 | 일시 | OBSERVE | 재검증 중 `POST /api/ai/chat` 503 1건(`AI_TEMPORARILY_UNAVAILABLE`, Gemini→Groq 무료 공급자 동시 실패/한도). 화면은 규칙 기반 종합판정으로 계속 표시. 프론트 캐시·쿨다운 존재, 서버 모델 로테이션·Groq 폴백 존재 |

### 수정 후 실사이트 재측정 (commit 1e8428d13, release-verify PASS, finalize EXIT=0)
- MTF 6칸 1행 정렬(이전 5+1 고립), 말풍선 keep-all 적용, 설정/계좌연동 팝업 배경 `rgb(245, 247, 250)` 불투명, 팝업 제목 중심 = 모달 중심(700px) 일치.
- 단위테스트 520/520, 타입체크 0. 실측 페이지 오류 0(단 `/api/ai/chat` 503 1건 일시 관찰).
- 전체 오류 재현 스윕: 4개 탭·4개 시장·6개 시간봉·전체차트·팝업 5종·모바일 390px에서 HTTP 4xx/5xx 0(검증 중 AI 1건 제외), 가로 넘침 0.

비고: 실거래 스위치·주문·저장/삭제 버튼은 감사 중 누르지 않았다. 수익 예측력은 미검증이다.

## 2차 — 기능(함수) 단위 전수 감사 (2026-12-15 00:05~ KST)

| ID | 기능 | 입력/조건 | 상태 | 결과 | 증거/조치 |
|---|---|---|---|---|---|
| FN-09 | 연구실 에이전트 칸 초기 문구 | 첫 진입(응답 전) | 오류 | FIXED | `states`에 없는 id가 빠져 `ResearchOffice` 기본 문구 "연결 안 됨"으로 표시됨(실측 첫 12초 14칸 전부). `agent-board.tsx` live를 DEPARTMENTS 전체 기준으로 만들어 미응답 칸은 "조회 중" |
| FN-10 | 자동 연구 루프 생존 | research-production@forward.timer | 오류 | FIXED | systemd 저널: `research storage free space below safety floor: free=4918222848 required=5368709120`로 23:06·00:05 사이클 실패(failed_closed). 디스크 94%(4.7G 여유). 비활성 snap 이전 리비전 10개·snapd 캐시·apt 목록·회전된 pm2 로그 정리 → 7.0G 여유. `systemctl start research-production@forward.service` 성공, `/api/research/overview` `missedCycles=0, status=LIVE, latestCycleAt=00:32` 확인 |
| FN-11 | 전체 공시 이력 조회 | `/api/stocks/005930/disclosures?all=1` | 오류(502/44s) | FIXED | DART 전체 이력 10,226건=103페이지를 순차 조회(페이지당 ~0.6s)해 프록시 타임아웃. `stocks.ts` DART 페이지 병렬 4개·최대 20페이지·총 9초 예산·페이지 타임아웃 8s, 결과 날짜 정렬, `truncated`/`totalCount` 추가, 전체 이력 캐시 10분. SEC 이력도 병렬·타임아웃·최대 6파일. `stock-info.tsx` 과거 이력은 50건씩 "더 보기"로 DOM 폭주 방지 |
| FN-12 | 코인 자동매매 손절/익절 감시 | `crypto-auto-pilot` exit tick | P0 오류 | FIXED | 운영 로그 `exit tick skipped STILL_RUNNING` 856회 연속(00:46까지): `runWithBudget`의 2회 연속 초과 잠금 해제가 skip 가드 뒤에만 있어 한 번 멈추면 영영 재검사되지 않는 사각지대. `createSingleFlightGuard`로 '이미 실행 중' 경로에서 경과 검사(예산 2배=180초 시 강제 해제, 시도 번호로 옛 finally 격리), 청산 판정 DB 읽기 3종에 15초 상한, 30초 스킵 로그는 5분 1회로 제한. 회귀 테스트 추가(53/53 통과) |
| FN-13 | 자동매매 손절/익절·보호주문 로직 | 단위 계약 75건 | 정상 | PASS | exit-plan·exit-session·bitget 보호주문 읽기전용·trade-risk-envelope·bitget tpsl·safety-gate·member-trading-stop·주문안전성·member-investment 75/75 통과. 실주문 없음 |
| AI-02 | 종합분석 AI 해설 지연/502 | `/api/ai/chat` KR/US 컨텍스트 | 오류(간헐 502) | FIXED | 공개 컨텍스트 4개 공급자(시세·기업·뉴스·재무)에 상한이 없어 6~12초 소요 → 시세/기업/뉴스/재무 각 3.5초 상한, 성공 컨텍스트 45초 캐시(asOf는 실제 수집 시각 유지, 완전 실패는 캐시 안 함), 남은 예산에서 컨텍스트 소요를 빼 공급자에 배정(최소 5초)해 504 대신 502/503으로 정직하게 종료. AI 채팅 테스트 53건 중 해당분 통과 |
| FN-14 | 전략실 tauric 일일 실행 | crontab `30 23` | 관찰 | OBSERVE | crontab 시각은 서버 cron이 UTC로 평가해 08:30 KST에 실행(주석 의도와 일치). 실행 기록은 12-07 및 12-14 20:41 수동 1건 → 당일 08:30 KST 첫 자동 실행 예정. 실패 아님(스케줄 대기) |

원칙: 실주문·실거래 플래그·임계값 인하 없음. 값이 없으면 null/확인 불가. 수익 예측력은 미검증.

### 2차 수정 후 실측 (commit b7b261e69 / 4c9b818ee, release-verify PASS, finalize EXIT=0)
- 전체 공시(`/api/stocks/005930/disclosures?all=1`): 로컬 21.9초→2.02초, 실사이트 0.45초(캐시), HTTP 200. `items 40, totalCount 10226, truncated true` — 2000건 상한을 숨기지 않고 필드로 노출.
- AI 해설(`/api/ai/chat` KR 005930): 4.28초 200, `data.status=partial`, `missing=["뉴스"]`(3.5초 상한 초과분을 누락으로 정직 표시).
- 연구실: 재기동 후 첫 화면 14칸 "조회 중"(연결 안 됨 0), 20초 뒤 "자동 연구 정지" 표시 없음, 페이지 오류 0. `/api/research/overview` `missedCycles=0, status=LIVE, latestCycleAt` 갱신 확인.
- 코인 손절/익절 감시: 재기동 직후 `SPOT_EXIT_WATCH status=NO_OPEN_POSITION ticks=0` 정상, `exit tick skipped STILL_RUNNING` 신규 0건. 냉시작 5회 타임아웃(15초) 후 회복하는 패턴을 확인해 상태 읽기 상한을 30초로 올림(4c9b818ee) → 이후 실패 0건.
- 자동매매 회귀: exit-plan/exit-session/bitget 보호주문/trade-risk-envelope/tpsl/safety-gate/member-trading-stop/주문안전성/member-investment 75/75, 코인 파일럿+AI 테스트 53/53, stock-analyzer 단위 520/520, 타입체크 0.

### 잔여 관찰
- 재기동 직후 첫 1~2회 코인 청산 tick 이 Supabase 상태 읽기 지연으로 `CRYPTO_PILOT_EXIT_STATE_TIMEOUT` 1회 기록되지만, 잠금 강제 해제/재시도로 다음 주기부터 정상 동작(`STILL_RUNNING` 신규 0건, SPOT_EXIT_WATCH 정상). 실거래 스위치·주문 없음.
- AI 안전 필터가 추천성 문장을 감지하면 `AI_CHAT_UNSAFE_RESPONSE`(502)로 차단(의도된 안전 동작, 일반 질의는 200).
- 연구 루프 디스크 여유는 정리 후 6.9G(기준 5G). `research-production` runs 누적(4.2G)으로 재발 가능하니 모니터링 필요.
