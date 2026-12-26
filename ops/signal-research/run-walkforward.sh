#!/usr/bin/env bash
# 워크포워드 재선택(WF_K=5): fold<k 데이터만으로 직전 누적 t 최대 규칙 선택 → fold k 평가
set -u
cd /root/seungjae20260713
S=ops/signal-research/strategy-family-tournament.mjs
HEAP=--max-old-space-size=2560
OUT=data/all-market-research
MK=5
LT() { local f="$OUT/lift-$1-$2-$3.json"; [ -f "$f" ] && echo 12 || echo 0; }
runN() { local lane=$1 tf=$2 side=$3 n=$4 extra=${5:-}; local lt=$(LT $lane $tf $side)
  echo "=== $(date +%H:%M:%S) WF $lane $tf $side shards=$n liftTop=$lt $extra"
  local parts=""
  for i in $(seq 0 $((n-1))); do
    node $HEAP $S --lane=$lane --tf=$tf --side=$side --liftTop=$lt $extra --shard=$i/$n --partOut=$OUT/wf-part-$lane-$tf-$side-$i.jsonl --out=/tmp/wf-discard.json > /tmp/wf-$lane-$tf-$side-$i.log 2>&1 &
    parts="${parts:+$parts,}$OUT/wf-part-$lane-$tf-$side-$i.jsonl"
  done
  wait
  node $HEAP $S --lane=$lane --tf=$tf --side=$side --liftTop=$lt $extra --merge=$parts --walkforward=$MK --wfOut=$OUT/walkforward-$lane-$tf-$side.json --out=/tmp/wf-discard2.json > /tmp/wf-merge-$lane-$tf-$side.log 2>&1
  grep -E "^\[wf\]|^   fold" /tmp/wf-merge-$lane-$tf-$side.log
  rm -f $(echo $parts | tr ',' ' ')
}
runPair() { local lane=$1 tf=$2 n=$3; local lt=$(LT $lane $tf LONG)
  echo "=== $(date +%H:%M:%S) WF $lane $tf LONG+SHORT shards=$n liftTop=$lt"
  for side in LONG SHORT; do
    local parts=""
    for i in $(seq 0 $((n-1))); do
      node $HEAP $S --lane=$lane --tf=$tf --side=$side --liftTop=$lt --shard=$i/$n --partOut=$OUT/wf-part-$lane-$tf-$side-$i.jsonl --out=/tmp/wf-discard.json > /tmp/wf-$lane-$tf-$side-$i.log 2>&1 &
      parts="${parts:+$parts,}$OUT/wf-part-$lane-$tf-$side-$i.jsonl"
    done
    echo "$parts" > /tmp/wf-parts-$lane-$tf-$side.txt
  done
  wait
  for side in LONG SHORT; do
    node $HEAP $S --lane=$lane --tf=$tf --side=$side --liftTop=$lt --merge=$(cat /tmp/wf-parts-$lane-$tf-$side.txt) --walkforward=$MK --wfOut=$OUT/walkforward-$lane-$tf-$side.json --out=/tmp/wf-discard2.json > /tmp/wf-merge-$lane-$tf-$side.log 2>&1
    grep -E "^\[wf\]|^   fold" /tmp/wf-merge-$lane-$tf-$side.log
    rm -f $(cat /tmp/wf-parts-$lane-$tf-$side.txt | tr ',' ' ')
  done
}
runN KR 1D LONG 2
runN KR 60m LONG 2
runN US 1D LONG 3
runN US 60m LONG 3
runN SPOT 1D LONG 1 --costKey=spot-upbit-4h
runN SPOT 4H LONG 2
runN SPOT 60m LONG 2
runPair FUTURES 4H 1
runPair FUTURES 60m 1
echo "=== $(date +%H:%M:%S) WALKFORWARD ALL DONE"
