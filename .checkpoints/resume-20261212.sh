#!/usr/bin/env bash
# 2026-12-12 작업 재개 스크립트 — 쉘창이 꺼져도 이 파일로 이어서 진행할 수 있다.
# 사용법: bash .checkpoints/resume-20261212.sh [status]
set -uo pipefail
REPO=/root/seungjae20260713
cd "$REPO" || exit 1
MODE=${1:-resume}

echo "===== 상태 ====="
echo "브랜치: $(git branch --show-current)"
echo "최신커밋: $(git log -1 --format='%h %s')"
echo "원격: $(git ls-remote origin refs/heads/$(git branch --show-current) | cut -c1-9)"
echo "미커밋 파일수: $(git status --short | wc -l)"
echo "사이트: $(curl -s -o /dev/null -w '%{http_code}' https://lsj119.com/)"
pm2 list 2>/dev/null | grep -c "online" | xargs -I{} echo "PM2 online: {}"

if [ "$MODE" = "status" ]; then exit 0; fi

echo "===== 남은 작업 이어서 ====="
# 1) 임시 진단/프로브 스크립트 보관 이동 (삭제 아님)
DEST="$REPO/backups/tmp-20261212"
mkdir -p "$DEST"
moved=0
for f in "$REPO"/stock-analyzer/diag*.mjs "$REPO"/stock-analyzer/probe-*.mjs \
         "$REPO"/stock-analyzer/check-lab-after.mjs "$REPO"/stock-analyzer/patch-events-movers.mjs \
         "$REPO"/api-server/run-one-tmp.mjs "$REPO"/api-server/run-one.temp.mjs; do
  [ -e "$f" ] || continue
  case "$(basename "$f")" in probe-check.mjs) continue;; esac
  mv "$f" "$DEST"/ && moved=$((moved+1))
done
echo "이동한 임시 스크립트: $moved 개 → $DEST"

# 2) 데이터 산출물은 코드와 분리 커밋
git add market-prediction-lab 2>/dev/null
if ! git diff --cached --quiet; then
  git commit -q -m "chore(data): 4시장 1d 데이터셋 재생성 산출물 (2026-12-12)" && echo "데이터 커밋 완료"
else
  echo "데이터 변경 없음"
fi

# 3) 원격 푸시
TOKEN=$(cat "$REPO/.gh_token")
BR=$(git branch --show-current)
git push "https://x-access-token:${TOKEN}@github.com/seungjae3908-source/seungjae20260713.git" "HEAD:refs/heads/$BR" 2>&1 | tail -3

echo "===== 완료 ====="
git log --oneline -2
