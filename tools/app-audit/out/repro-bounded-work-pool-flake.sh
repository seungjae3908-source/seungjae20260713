#!/usr/bin/env bash
# P3-WORK-POOL-TIMING-FLAKE 재현/검증 하네스 (읽기 전용).
#
# 2코어 호스트에서 CPU 경쟁을 인위적으로 만들어(백그라운드 busy loop 3개)
# bounded-work-pool / bounded-scanner 타이밍 계약 테스트를 반복 실행한다.
# 애플리케이션 코드·데이터는 건드리지 않고 테스트만 실행한다.
#
# 사용법: tools/app-audit/out/repro-bounded-work-pool-flake.sh [반복횟수] [burner수]
set -u
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
N=${1:-12}
BURNERS=${2:-3}
cd "$ROOT" || exit 1

for _ in $(seq 1 "$BURNERS"); do (while :; do :; done) & done
PIDS=$(jobs -p)

FAILS=0
for run in $(seq 1 "$N"); do
  out=$(npx --no-install tsx --test \
    api-server/src/lib/bounded-work-pool.test.ts \
    api-server/src/services/bounded-scanner.service.test.ts 2>&1)
  if ! printf '%s' "$out" | grep -q '^# fail 0'; then
    FAILS=$((FAILS + 1))
    echo "--- run $run FAILED ---"
    printf '%s\n' "$out" | grep -A 18 '^not ok'
  fi
done

# shellcheck disable=SC2086
# shellcheck disable=SC2086
kill $PIDS 2>/dev/null
echo "FAILED_RUNS=$FAILS/$N"
