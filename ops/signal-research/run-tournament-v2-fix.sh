#!/usr/bin/env bash
# v2 보완 재집계: sharpePortAnnual(용량 제약 연환산 샤프) 필드 추가 레인만 재실행
set -u
cd /root/seungjae20260713
S=ops/signal-research/strategy-family-tournament.mjs
HEAP=--max-old-space-size=2560
OUT=data/all-market-research
runN() { local lane=$1 tf=$2 side=$3 n=$4 lt=$5 extra=${6:-}
  echo "=== $(date +%H:%M:%S) FIX $lane $tf $side shards=$n"
  local parts=""
  for i in $(seq 0 $((n-1))); do
    node $HEAP $S --lane=$lane --tf=$tf --side=$side --liftTop=$lt $extra --shard=$i/$n --partOut=$OUT/t2f-part-$lane-$tf-$side-$i.jsonl --out=$OUT/tourn2-$lane-$tf-$side.json > /tmp/t2f-$lane-$tf-$side-$i.log 2>&1 &
    parts="${parts:+$parts,}$OUT/t2f-part-$lane-$tf-$side-$i.jsonl"
  done
  wait
  node $HEAP $S --lane=$lane --tf=$tf --side=$side --liftTop=$lt $extra --merge=$parts --out=$OUT/tourn2-$lane-$tf-$side.json 2>&1 | grep -E "DONE" | head -3
  rm -f $(echo $parts | tr ',' ' ')
}
runPair() { local lane=$1 tf=$2 n=$3 lt=$4
  echo "=== $(date +%H:%M:%S) FIX $lane $tf LONG+SHORT"
  for side in LONG SHORT; do
    local parts=""
    for i in $(seq 0 $((n-1))); do
      node $HEAP $S --lane=$lane --tf=$tf --side=$side --liftTop=$lt --shard=$i/$n --partOut=$OUT/t2f-part-$lane-$tf-$side-$i.jsonl --out=$OUT/tourn2-$lane-$tf-$side.json > /tmp/t2f-$lane-$tf-$side-$i.log 2>&1 &
      parts="${parts:+$parts,}$OUT/t2f-part-$lane-$tf-$side-$i.jsonl"
    done
    echo "$parts" > /tmp/t2f-parts-$lane-$tf-$side.txt
  done
  wait
  for side in LONG SHORT; do
    node $HEAP $S --lane=$lane --tf=$tf --side=$side --liftTop=$lt --merge=$(cat /tmp/t2f-parts-$lane-$tf-$side.txt) --out=$OUT/tourn2-$lane-$tf-$side.json 2>&1 | grep -E "DONE" | head -3
    rm -f $(cat /tmp/t2f-parts-$lane-$tf-$side.txt | tr ',' ' ')
  done
}
runN SPOT 1D LONG 1 0 --costKey=spot-upbit-4h
runN KR 1D LONG 2 12
runN US 1D LONG 3 12
runPair FUTURES 4H 1 12
echo "=== $(date +%H:%M:%S) FIX ALL DONE"
