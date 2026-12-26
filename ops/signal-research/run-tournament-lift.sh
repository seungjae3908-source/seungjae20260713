#!/usr/bin/env bash
# lift(등락률 역산) 상위 조건 + 계열 규칙 통합 실행: --liftTop=12 (레인/방향별)
set -u
cd /root/seungjae20260713
S=ops/signal-research/strategy-family-tournament.mjs
HEAP=--max-old-space-size=2560
OUTDIR=data/all-market-research
runL() { # lane tf side nshards
  local lane=$1 tf=$2 side=$3 n=$4
  local lift="$OUTDIR/lift-$lane-$tf-$side.json"
  [ -f "$lift" ] || { echo "SKIP no lift $lift"; return; }
  echo "=== $(date +%H:%M:%S) LIFT-TOURN $lane $tf $side shards=$n"
  local parts=""
  for i in $(seq 0 $((n-1))); do
    node $HEAP $S --lane=$lane --tf=$tf --side=$side --liftTop=12 --shard=$i/$n --partOut=$OUTDIR/lp-part-$lane-$tf-$side-$i.json --out=$OUTDIR/lift-tourn-$lane-$tf-$side.json > /tmp/lp-$lane-$tf-$side-$i.log 2>&1 &
    parts="${parts:+$parts,}$OUTDIR/lp-part-$lane-$tf-$side-$i.json"
  done
  wait
  node $HEAP $S --lane=$lane --tf=$tf --side=$side --liftTop=12 --merge=$parts --out=$OUTDIR/lift-tourn-$lane-$tf-$side.json 2>&1 | grep -E "DONE|^  " | head -14
  rm -f $(echo $parts | tr ',' ' ')
}
runL KR 1D LONG 2
runL KR 60m LONG 2
runL US 1D LONG 3
runL US 60m LONG 3
runL SPOT 4H LONG 1
runL SPOT 60m LONG 1
runL FUTURES 4H LONG 1
runL FUTURES 4H SHORT 1
runL FUTURES 60m LONG 1
runL FUTURES 60m SHORT 1
echo "=== $(date +%H:%M:%S) LIFT-TOURNAMENT ALL DONE"
