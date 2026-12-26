#!/usr/bin/env bash
# 전 종목 라벨 역산(lift) 파이프라인 — 남은 레인 순차 실행(US는 4샤드 병렬 후 병합)
set -u
cd /root/seungjae20260713 || exit 1
OUT=data/all-market-research
LOG=/tmp/lift-run.log
mkdir -p "$OUT"

run_simple() { # lane tf side
  local lane=$1 tf=$2 side=$3
  local plan="$OUT/plan-$lane-$tf-$side.json"
  echo "=== $(date +%H:%M:%S) PLAN $lane $tf $side" >> "$LOG"
  node ops/signal-research/all-market-lift-screen.mjs --lane=$lane --tf=$tf --side=$side --sample=240 --shortlist=40 --pairs=80 --triples=2000 --planOut="$plan" >> "$LOG" 2>&1
  echo "=== $(date +%H:%M:%S) FULL $lane $tf $side" >> "$LOG"
  node ops/signal-research/all-market-lift-screen.mjs --lane=$lane --tf=$tf --side=$side --plan="$plan" --out="$OUT/lift-$lane-$tf-$side.json" >> "$LOG" 2>&1
}

run_sharded() { # lane tf side shards
  local lane=$1 tf=$2 side=$3 n=$4
  local plan="$OUT/plan-$lane-$tf-$side.json"
  echo "=== $(date +%H:%M:%S) PLAN $lane $tf $side" >> "$LOG"
  node ops/signal-research/all-market-lift-screen.mjs --lane=$lane --tf=$tf --side=$side --sample=240 --shortlist=40 --pairs=80 --triples=2000 --planOut="$plan" >> "$LOG" 2>&1
  echo "=== $(date +%H:%M:%S) FULL(shared $n) $lane $tf $side" >> "$LOG"
  local parts=()
  for i in $(seq 0 $((n-1))); do
    local part="$OUT/lift-part-$lane-$tf-$side-$i.json"
    parts+=("$part")
    node ops/signal-research/all-market-lift-screen.mjs --lane=$lane --tf=$tf --side=$side --plan="$plan" --shard="$i/$n" --out="$part" >> "$LOG" 2>&1 &
  done
  wait
  echo "=== $(date +%H:%M:%S) MERGE $lane $tf $side" >> "$LOG"
  node ops/signal-research/all-market-lift-merge.mjs --plan="$plan" --parts="$(IFS=,; echo "${parts[*]}")" --out="$OUT/lift-$lane-$tf-$side.json" >> "$LOG" 2>&1
  rm -f "${parts[@]}"
}

run_sharded US 1D LONG 4
run_sharded US 60m LONG 4
run_simple SPOT 4H LONG
run_simple FUTURES 4H LONG
run_simple FUTURES 4H SHORT
run_simple FUTURES 60m LONG
run_simple FUTURES 60m SHORT
run_simple SPOT 60m LONG
echo "=== $(date +%H:%M:%S) ALL LIFTS DONE" >> "$LOG"
