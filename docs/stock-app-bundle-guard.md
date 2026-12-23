# /opt/stock-app 배포 번들 가드 (2026-12-22)

## 배경
- 로컬 운영 브랜치(`fix/signal-scanner-data-state-20261219`, HEAD a26a14903)와 `origin/main`은 루트 커밋이 다른 별개 이력이다.
- `futures-web-grid`(거미줄 자동매매) 런타임 서비스와 `api-server/src/index.ts`의 `startFuturesWebGridWorker()` 호출은 **로컬 브랜치에만 존재**한다.
- 2026-12-22 07:31 `origin/main` 기반 번들(f47cef9ff)을 `/opt/stock-app`에 배포하자 거미줄 워커가 번들에서 누락 →
  `live_positions.json` / `agent_pipeline_runs.json` mtime 정지 → watchdog이 `TICK_STALE` / `PIPELINE_STALE`로 `pm2 restart stock-app`을 197회 반복.

## 규칙
1. `/opt/stock-app/api-server/dist/index.mjs`는 **로컬 브랜치(a26a14903 계열)에서 `cd api-server && node ./build.mjs`로 빌드한 번들**만 배포한다. main 기반 번들은 8790 signal-intelligence에만 사용한다.
2. 배포 전·후 반드시 `bash ops/futures-web-grid/verify-stock-app-bundle.sh`를 실행해 exit 0(거미줄 워커 마커 존재 + tick 신선도)을 확인한다.
3. 배포 후 확인: `curl https://lsj119.com/api/health`(ok, identityMatch true), `SITE=200`, `PM2 26/26 online`, `[futures-web-grid] worker started` 로그, `live_positions.json` mtime 갱신, watchdog 신규 RESTART 없음.

## 정상 번들 백업
- `/root/backups/index.mjs.good-a26a14903-20261222` (4949819 bytes, webgrid 마커 1)
