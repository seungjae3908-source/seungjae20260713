export interface Candle {
  ts: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export function buildFeatures(candles: Candle[], maxLag = 5) {
  const rows: { ts: string; x: number[]; y: number | null }[] = [];
  for (let i = maxLag; i < candles.length; i++) {
    const prev = candles.slice(i - maxLag, i);
    const rets = prev.map((c, k) =>
      k === 0 ? 0 : (c.close - prev[k - 1].close) / prev[k - 1].close,
    );
    const vol = prev.reduce((a, c) => a + c.volume, 0) / prev.length;
    rows.push({ ts: candles[i].ts, x: [...rets, vol], y: null });
  }
  return rows;
}

export function labelPreSurge(
  candles: Candle[],
  horizon: number,
  targetPct: number,
  chaseGuardPct: number,
): number[] {
  const labels: number[] = [];
  for (let i = 0; i < candles.length; i++) {
    if (i + horizon >= candles.length) {
      labels.push(-1);
      continue;
    }
    const base = candles[i].close;
    const pastWindow = candles.slice(Math.max(0, i - horizon), i + 1);
    const pastGain = ((base - pastWindow[0].close) / pastWindow[0].close) * 100;
    if (pastGain >= chaseGuardPct) {
      labels.push(0);
      continue;
    }
    let hit = false;
    for (let j = i + 1; j <= i + horizon; j++) {
      if (((candles[j].high - base) / base) * 100 >= targetPct) {
        hit = true;
        break;
      }
    }
    labels.push(hit ? 1 : 0);
  }
  return labels;
}

export function timeSplit<T>(rows: T[], trainR = 0.6, validR = 0.2) {
  const n = rows.length;
  const a = Math.floor(n * trainR);
  const b = Math.floor(n * (trainR + validR));
  return {
    train: rows.slice(0, a),
    valid: rows.slice(a, b),
    test: rows.slice(b),
  };
}
