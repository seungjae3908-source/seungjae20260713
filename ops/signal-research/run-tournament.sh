#!/usr/bin/env bash
# 전략 계열 토너먼트 실행 (레인/방향 분리). 결과: data/all-market-research/tourn-<LANE>-<TF>-<SIDE>.json
set -u
cd /root/seungjae20260713
S=ops/signal-research/strategy-family-tournament.mjs
HEAP=--max-old-space-size=2560
prewarm() { node $HEAP $S --lane=$1 --tf=$2 --side=$3 --limit=1 --partOut=/tmp/tw-pre-$1-$2-$3.json --out=/tmp/tw-pre-out.json >/dev/null 2>&1; }
run1() { echo "=== $(date +%H:%M:%S) RUN $1 $2 $3"; prewarm $1 $2 $3; node $HEAP $S --lane=$1 --tf=$2 --side=$3 2>&1 | grep -E "DONE|^  " | head -12; }
runN() { # lane tf side nshards
  local lane=$1 tf=$2 side=$3 n=$4
  echo "=== $(date +%H:%M:%S) RUN $lane $tf $side shards=$n"
  prewarm $lane $tf $side
  local parts=""
  for i in $(seq 0 $((n-1))); do
    node $HEAP $S --lane=$lane --tf=$tf --side=$side --shard=$i/$n > /tmp/tourn-$lane-$tf-$side-$i.log 2>&1 &
    parts="${parts:+$parts,}data/all-market-research/tourn-part-$lane-$tf-$side-$i.json"
  done
  wait
  node $HEAP $S --lane=$lane --tf=$tf --side=$side --merge=$parts 2>&1 | grep -E "DONE|^  " | head -12
  rm -f $(echo $parts | tr ',' ' ')
}
runPair() { # lane tf nshardsPerSide : LONG/SHORT 동시 실행
  local lane=$1 tf=$2 n=$3
  echo "=== $(date +%H:%M:%S) RUN $lane $tf LONG+SHORT shards=$n"
  prewarm $lane $tf LONG; prewarm $lane $tf SHORT
  for side in LONG SHORT; do
    local parts=""
    for i in $(seq 0 $((n-1))); do
      node $HEAP $S --lane=$lane --tf=$tf --side=$side --shard=$i/$n > /tmp/tourn-$lane-$tf-$side-$i.log 2>&1 &
      parts="${parts:+$parts,}data/all-market-research/tourn-part-$lane-$tf-$side-$i.json"
    done
    echo "$parts" > /tmp/tourn-parts-$lane-$tf-$side.txt
  done
  wait
  for side in LONG SHORT; do
    node $HEAP $S --lane=$lane --tf=$tf --side=$side --merge=$(cat /tmp/tourn-parts-$lane-$tf-$side.txt) 2>&1 | grep -E "DONE|^  " | head -12
    rm -f $(cat /tmp/tourn-parts-$lane-$tf-$side.txt | tr ',' ' ')
  done
}
runPair FUTURES 4H 1
run1 SPOT 4H LONG
runN KR 1D LONG 2
runN KR 60m LONG 2
runN US 1D LONG 3
runPair FUTURES 60m 1
runN US 60m LONG 3
run1 SPOT 60m LONG
echo "=== $(date +%H:%M:%S) TOURNAMENT ALL DONE"
