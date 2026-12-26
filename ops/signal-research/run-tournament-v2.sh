#!/usr/bin/env bash
# v2: lift train 기준 선정 + 거래량 배수 2·3배/임계값 변형 규칙 + 연도별·비용+50% 지표. SPOT 1D 포함.
set -u
cd /root/seungjae20260713
S=ops/signal-research/strategy-family-tournament.mjs
HEAP=--max-old-space-size=2560
OUT=data/all-market-research
LT() { local f="$OUT/lift-$1-$2-$3.json"; [ -f "$f" ] && echo 12 || echo 0; }
runN() { # lane tf side nshards
  local lane=$1 tf=$2 side=$3 n=$4; local lt=$(LT $lane $tf $side)
  echo "=== $(date +%H:%M:%S) V2 $lane $tf $side shards=$n liftTop=$lt"
  local parts=""
  for i in $(seq 0 $((n-1))); do
    node $HEAP $S --lane=$lane --tf=$tf --side=$side --liftTop=$lt --shard=$i/$n --partOut=$OUT/t2-part-$lane-$tf-$side-$i.jsonl --out=$OUT/tourn2-$lane-$tf-$side.json > /tmp/t2-$lane-$tf-$side-$i.log 2>&1 &
    parts="${parts:+$parts,}$OUT/t2-part-$lane-$tf-$side-$i.jsonl"
  done
  wait
  node $HEAP $S --lane=$lane --tf=$tf --side=$side --liftTop=$lt --merge=$parts --out=$OUT/tourn2-$lane-$tf-$side.json 2>&1 | grep -E "DONE|^  " | head -10
  rm -f $(echo $parts | tr ',' ' ')
}
runPair() { local lane=$1 tf=$2 n=$3; local lt=$(LT $lane $tf LONG)
  echo "=== $(date +%H:%M:%S) V2 $lane $tf LONG+SHORT shards=$n liftTop=$lt"
  for side in LONG SHORT; do
    local parts=""
    for i in $(seq 0 $((n-1))); do
      node $HEAP $S --lane=$lane --tf=$tf --side=$side --liftTop=$lt --shard=$i/$n --partOut=$OUT/t2-part-$lane-$tf-$side-$i.jsonl --out=$OUT/tourn2-$lane-$tf-$side.json > /tmp/t2-$lane-$tf-$side-$i.log 2>&1 &
      parts="${parts:+$parts,}$OUT/t2-part-$lane-$tf-$side-$i.jsonl"
    done
    echo "$parts" > /tmp/t2-parts-$lane-$tf-$side.txt
  done
  wait
  for side in LONG SHORT; do
    node $HEAP $S --lane=$lane --tf=$tf --side=$side --liftTop=$lt --merge=$(cat /tmp/t2-parts-$lane-$tf-$side.txt) --out=$OUT/tourn2-$lane-$tf-$side.json 2>&1 | grep -E "DONE|^  " | head -10
    rm -f $(cat /tmp/t2-parts-$lane-$tf-$side.txt | tr ',' ' ')
  done
}
runN KR 1D LONG 2
runN KR 60m LONG 2
runN US 1D LONG 3
runN US 60m LONG 3
runN SPOT 4H LONG 1
runN SPOT 60m LONG 1
runN SPOT 1D LONG 1
runPair FUTURES 4H 1
runPair FUTURES 60m 1
echo "=== $(date +%H:%M:%S) V2 TOURNAMENT ALL DONE"
