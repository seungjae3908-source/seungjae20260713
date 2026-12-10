#!/bin/bash
# stock-app 런타임 환경 고정 가드
#
# 왜 필요한가:
#   같은 키가 여러 .env(/opt, 저장소, 릴리스 디렉터리)에 복사돼 있고, pm2 는 시작 시점의
#   환경을 계속 들고 있다. 그래서 .env 를 고쳐도 실행 중 프로세스는 옛 키를 쓰는 일이 생긴다.
#   (실제 사고: Gemini 키가 만료본으로 남아 /api/ai/chat 이 502)
#
# 하는 일:
#   정본 /opt/stock-app/api-server/.env 와 실행 중 프로세스 환경을 비교해서
#   다르면 정본 값으로 재기동하고 pm2 dump 를 갱신한다. 같으면 아무 것도 하지 않는다.
#
# 사용: cron */5 * * * * /root/seungjae20260713/ops/ensure-stock-app-env.sh
set -uo pipefail

CANON="${CANON:-/opt/stock-app/api-server/.env}"
APP="${APP:-stock-app}"
LOG="${LOG:-/var/log/stock-app-env-guard.log}"

log() { echo "$(date -Is) $*" >> "$LOG"; }

[ -r "$CANON" ] || { log "canonical_env_unreadable=$CANON"; exit 1; }

PID=$(pm2 pid "$APP" 2>/dev/null | tail -1 | tr -d '[:space:]')
case "$PID" in
  ''|0) log "no_running_pid app=$APP"; exit 0 ;;
esac
[ -r "/proc/$PID/environ" ] || { log "environ_unreadable pid=$PID"; exit 0; }

DRIFT=$(python3 - "$CANON" "/proc/$PID/environ" <<'PY'
import sys
canon_path, proc_path = sys.argv[1], sys.argv[2]
canon = {}
for line in open(canon_path, encoding='utf-8', errors='replace'):
    line = line.strip()
    if not line or line.startswith('#') or '=' not in line:
        continue
    k, v = line.split('=', 1)
    canon[k.strip()] = v.strip().strip('"').strip("'")
proc = {}
for item in open(proc_path, 'rb').read().decode('utf-8', 'replace').split('\0'):
    if '=' in item:
        k, v = item.split('=', 1)
        proc[k] = v
skip = {'NODE_ENV', 'PORT', 'PATH', 'HOME', 'PWD', 'npm_config_*'}
drift = sorted(k for k, v in canon.items()
               if k not in skip and not k.startswith('npm_')
               and v and proc.get(k, '') != v)
print(','.join(drift[:12]))
PY
)

# 저장소 .env 도 같은 키 값을 쓰도록 맞춘다(다른 키를 들고 있으면 같은 사고가 반복된다).
REPO_ENV="/root/seungjae20260713/api-server/.env"
if [ -r "$REPO_ENV" ]; then
  python3 /root/seungjae20260713/ops/sync-repo-env.py "$CANON" "$REPO_ENV" >/dev/null 2>&1 || true
fi

if [ -z "$DRIFT" ]; then
  exit 0
fi

log "drift_detected pid=$PID keys=$DRIFT -> restart with canonical env"
set -a
# shellcheck disable=SC1090
. "$CANON"
set +a
pm2 restart "$APP" --update-env >/dev/null 2>&1
sleep 6
NEWPID=$(pm2 pid "$APP" 2>/dev/null | tail -1 | tr -d '[:space:]')
pm2 save >/dev/null 2>&1 || true
if [ -n "$NEWPID" ] && [ "$NEWPID" != "0" ]; then
  log "restarted pid=$NEWPID"
else
  log "restart_failed"
  exit 1
fi
