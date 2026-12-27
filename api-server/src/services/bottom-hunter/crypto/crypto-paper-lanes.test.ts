/**
 * 모의매매 레인(B 돌파 / C 바닥반전 + A TYPE A 편입) 계약 테스트.
 * - 미래참조 차단: 확정봉만 사용, truncation 후 과거 신호 동일.
 * - 중복 진입 차단.
 * - 재시작 복구: state.json 재로드 후 멱등/연속 처리.
 * - 데이터 없음 → null(0 대체 금지), 비용·펀딩 반영.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  advancePaperLanes, buildLaneReport, laneSignalsPath, readLaneLedger, summarizeLanes,
  PAPER_LANE_SAMPLE_MIN_SIGNALS, PAPER_LANE_VERIFICATION_NOTE, laneStatePath,
} from './crypto-paper-lanes';
import type { CryptoMarket, CryptoTimeframe } from './crypto-config';

const TF_MS: Record<string, number> = { '5m': 300_000, '15m': 900_000, '60m': 3_600_000, '4H': 14_400_000, '1D': 86_400_000 };

interface Row { time: number; open: number; high: number; low: number; close: number; volume: number; quoteVolume: number }

function row(time: number, open: number, close: number, high: number, low: number, volume = 1000): Row {
  return { time, open, high: Math.max(high, open, close), low: Math.min(low, open, close), close, volume, quoteVolume: volume * close };
}

async function writeCandles(root: string, market: CryptoMarket, symbol: string, tf: CryptoTimeframe, rows: Row[]) {
  const file = path.join(root, 'candles', market, `${symbol}_${tf}.json`);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, JSON.stringify({
    schemaVersion: 'cu-candles-v1', market, symbol, timeframe: tf, source: 'test', fetchedAt: new Date(0).toISOString(), rows,
  }), 'utf8');
}

async function tempDirs() {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'lanes-test-'));
  const dataRoot = path.join(base, 'data');
  const stateDir = path.join(base, 'state');
  await fsp.mkdir(dataRoot, { recursive: true });
  await fsp.mkdir(stateDir, { recursive: true });
  return { base, dataRoot, stateDir };
}

/** 4H 바닥반전(레인 C) 신호가 나오는 합성 시리즈. */
function buildLaneCSeries(startMs: number) {
  const tf = TF_MS['4H'];
  const rows: Row[] = [];
  const t0 = startMs;
  // 0..119: 완만한 횡보(신저가 아님, RSI 중립)
  for (let i = 0; i < 120; i += 1) {
    rows.push(row(t0 + i * tf, 100, 100, 101, 99.5, 1000));
  }
  // 120..128: 급락 → 128번 봉에서 120봉 신저가 + RSI<30 + 거래량 2.6배
  let price = 100;
  for (let i = 120; i <= 128; i += 1) {
    const next = price - 1.5;
    const vol = i === 128 ? 2600 : 1000;
    rows.push(row(t0 + i * tf, price, next, price + 0.4, next - 0.4, vol));
    price = next;
  }
  // 129..131: 트리거가 아닌 안정 봉(종가가 직전 봉 고가 이하 또는 음봉)
  rows.push(row(t0 + 129 * tf, 86.5, 86.0, 86.6, 85.8, 1000));
  rows.push(row(t0 + 130 * tf, 86.0, 86.2, 86.5, 85.7, 1000));
  rows.push(row(t0 + 131 * tf, 86.2, 86.4, 86.7, 86.0, 1000));
  // 132: 트리거 양봉(직전 고가 86.7 돌파, 종가>시가)
  rows.push(row(t0 + 132 * tf, 86.4, 88.6, 88.9, 86.3, 1000));
  // 133: 진입봉(시가 88.8, 음봉이라 재트리거 아님)
  rows.push(row(t0 + 133 * tf, 88.8, 88.6, 88.8, 88.2, 1000));
  // 134: 목표(3R ≈ 100.8) 도달 봉 — 고가 스파이크 후 음봉 마감(재트리거 아님)
  rows.push(row(t0 + 134 * tf, 88.7, 88.5, 103.0, 88.4, 1000));
  // 135: 이후 봉(직전 고가 103 아래 → 트리거 아님)
  rows.push(row(t0 + 135 * tf, 88.5, 88.4, 88.6, 88.3, 1000));
  return rows;
}

/** 4H 상승 추세(EMA50 위 + 상승) 시리즈: 60봉 이상 필요. */
function buildUptrend4H(startMs: number, base = 100, step = 0.5, count = 70) {
  const tf = TF_MS['4H'];
  const rows: Row[] = [];
  let p = base;
  for (let i = 0; i < count; i += 1) {
    const close = p + step;
    rows.push(row(startMs + i * tf, p, close, close + 0.3, p - 0.2, 1000));
    p = close;
  }
  return rows;
}

/** 60m 레인 B 돌파 시리즈: 20봉 고점 돌파 + 거래량 3배 + 4H 필터 충족. */
function buildLaneBSeries(startMs: number) {
  const tf60 = TF_MS['60m'];
  const rows: Row[] = [];
  const t0 = startMs;
  // 충분한 히스토리: 완만히 상승(4H EMA50 위 유지)
  let p = 100;
  for (let i = 0; i < 40; i += 1) {
    const close = p + 0.1;
    rows.push(row(t0 + i * tf60, p, close, close + 0.15, p - 0.1, 1000));
    p = close;
  }
  // 20봉 고점 대비 낮게 횡보(돌파 전 고점 형성)
  for (let i = 40; i < 55; i += 1) {
    rows.push(row(t0 + i * tf60, p, p, p + 0.05, p - 0.05, 1000));
  }
  // 트리거 봉: 직전 20봉 고점 돌파 + 거래량 3배 이상(양봉)
  const j = 55;
  const high20 = Math.max(...rows.slice(j - 20, j).map((r) => r.high));
  const triggerClose = high20 + 0.5;
  rows.push(row(t0 + j * tf60, p, triggerClose, triggerClose + 0.2, p - 0.1, 3500));
  // 진입봉(다음 봉 시가)
  const entryOpen = triggerClose + 0.1;
  rows.push(row(t0 + (j + 1) * tf60, entryOpen, entryOpen + 0.2, entryOpen + 0.4, entryOpen - 0.2, 1200));
  // 상승 후 되돌림(트레일링 스톱 유도)
  rows.push(row(t0 + (j + 2) * tf60, entryOpen + 0.1, entryOpen + 1.0, entryOpen + 1.2, entryOpen - 0.1, 1200));
  rows.push(row(t0 + (j + 3) * tf60, entryOpen + 0.9, entryOpen - 5.0, entryOpen + 1.0, entryOpen - 5.5, 1500));
  rows.push(row(t0 + (j + 4) * tf60, entryOpen - 5.0, entryOpen - 5.2, entryOpen - 4.8, entryOpen - 5.5, 1000));
  return { rows, triggerIndex: j };
}

test('레인 C(4H 바닥반전): 확정봉 조건 → 다음 봉 시가 진입 → 3R 목표, 데이터 없음은 null', async () => {
  const { base, dataRoot, stateDir } = await tempDirs();
  try {
    const startMs = Date.UTC(2026, 0, 1);
    const rows = buildLaneCSeries(startMs);
    await writeCandles(dataRoot, 'SPOT', 'KRW-TEST', '4H', rows);
    const tf = TF_MS['4H'];
    const nowMs = rows[rows.length - 1].time + tf + 1000;
    const result = await advancePaperLanes({ stateDir, dataRoot, nowMs, markets: ['SPOT'] });
    assert.ok(result.signalsCreated >= 1);
    const ledger = await readLaneLedger(stateDir);
    assert.ok(ledger);
    const signals = ledger.signals.filter((s) => s.strategy === 'C');
    assert.equal(signals.length, 1, '트리거 봉 1개당 신호 1개');
    const sig = signals[0];
    assert.equal(sig.timeframe, '4H');
    assert.equal(sig.signal_bar_time, rows[132].time);
    // 진입은 다음 봉(133) 시가
    assert.equal(sig.entry_time, new Date(rows[133].time).toISOString());
    const trades = ledger.trades.filter((t) => t.strategy === 'C');
    assert.equal(trades.length, 1);
    const trade = trades[0];
    assert.equal(trade.exit_reason, 'TAKE_PROFIT');
    assert.ok(Math.abs(trade.result_r - 3) < 0.15, `목표 3R 근사 (실제 ${trade.result_r})`);
    // 데이터가 없는 보조 필드(호가/체결량/펀딩/흐름)는 null + data_missing, 0으로 채우지 않는다.
    assert.equal(sig.funding_rate, null);
    assert.equal(sig.buy_fill_volume, null);
    assert.equal(sig.sell_fill_volume, null);
    assert.equal(sig.orderbook, null);
    assert.ok(sig.data_missing.includes('orderbook'));
    assert.ok(sig.data_missing.includes('buy_sell_fill_volume'));
    // 거래량 배수는 계산 가능하므로 non-null
    assert.equal(typeof sig.volume_multiple, 'number');
    assert.equal(sig.execution_authority, 'NONE');
    // 진입가는 진입봉 시가 이상(슬리피지 없음 → 시가와 동일)
    assert.ok(Math.abs(trade.entry_price - rows[133].open) < 1e-9);
  } finally {
    await fsp.rm(base, { recursive: true, force: true });
  }
});

test('레인 B(1H 돌파): 20봉 고점 돌파 + 거래량 3배 + 코인·BTC 4H EMA50 상승 → 다음 봉 시가 진입, 4ATR 트레일링', async () => {
  const { base, dataRoot, stateDir } = await tempDirs();
  try {
    const startMs = Date.UTC(2026, 0, 1);
    const { rows, triggerIndex } = buildLaneBSeries(startMs);
    const tf60 = TF_MS['60m'];
    await writeCandles(dataRoot, 'SPOT', 'KRW-TEST', '60m', rows);
    // 코인 4H 상승 추세(신호 시점까지 EMA50 위 + 상승)
    const early4h = startMs - 90 * TF_MS['4H'];
    await writeCandles(dataRoot, 'SPOT', 'KRW-TEST', '4H', buildUptrend4H(early4h, 100, 0.2, 110));
    // BTC 4H 상승 추세(KRW-BTC)
    await writeCandles(dataRoot, 'SPOT', 'KRW-BTC', '4H', buildUptrend4H(early4h, 1000, 2, 110));
    const nowMs = rows[rows.length - 1].time + tf60 + 1000;
    const result = await advancePaperLanes({ stateDir, dataRoot, nowMs, markets: ['SPOT'] });
    assert.ok(result.signalsCreated >= 1);
    const ledger = await readLaneLedger(stateDir);
    assert.ok(ledger);
    const signals = ledger.signals.filter((s) => s.strategy === 'B');
    assert.ok(signals.length >= 1);
    const sig = signals.find((s) => s.signal_bar_time === rows[triggerIndex].time);
    assert.ok(sig, '트리거 봉 신호 존재');
    assert.equal(sig.timeframe, '60m');
    assert.equal(sig.entry_time, new Date(rows[triggerIndex + 1].time).toISOString());
    assert.ok(sig.btc_trend && sig.btc_trend.above && sig.btc_trend.rising, 'BTC 4H EMA50 상승/상회 기록');
    assert.ok(sig.volume_multiple !== null && sig.volume_multiple >= 3);
    const trades = ledger.trades.filter((t) => t.strategy === 'B');
    assert.equal(trades.length, 1);
    const trade = trades[0];
    assert.ok(['TRAILING_STOP', 'STOP_LOSS', 'STOP_GAP'].includes(trade.exit_reason), `트레일링/손절 청산 (${trade.exit_reason})`);
    // 손절 폭 = 4×ATR14(1H)이므로 리스크가 0보다 크다
    assert.ok(trade.risk_per_unit > 0);
    assert.equal(trade.target_price, null, '레인 B는 고정 목표 없음');
  } finally {
    await fsp.rm(base, { recursive: true, force: true });
  }
});

test('레인 B: BTC 4H 추세가 꺾이면(EMA50 아래) 신호가 생성되지 않는다', async () => {
  const { base, dataRoot, stateDir } = await tempDirs();
  try {
    const startMs = Date.UTC(2026, 0, 1);
    const { rows } = buildLaneBSeries(startMs);
    const tf60 = TF_MS['60m'];
    await writeCandles(dataRoot, 'SPOT', 'KRW-TEST', '60m', rows);
    const early4h = startMs - 90 * TF_MS['4H'];
    await writeCandles(dataRoot, 'SPOT', 'KRW-TEST', '4H', buildUptrend4H(early4h, 100, 0.2, 110));
    // BTC 4H는 하락 추세(EMA50 아래)
    const tf4 = TF_MS['4H'];
    const down: Row[] = [];
    let p = 1000;
    for (let i = 0; i < 110; i += 1) {
      const close = p - 5;
      down.push(row(early4h + i * tf4, p, close, p + 1, close - 1, 1000));
      p = close;
    }
    await writeCandles(dataRoot, 'SPOT', 'KRW-BTC', '4H', down);
    const nowMs = rows[rows.length - 1].time + tf60 + 1000;
    await advancePaperLanes({ stateDir, dataRoot, nowMs, markets: ['SPOT'] });
    const ledger = await readLaneLedger(stateDir);
    assert.ok(ledger);
    assert.equal(ledger.signals.filter((s) => s.strategy === 'B').length, 0);
  } finally {
    await fsp.rm(base, { recursive: true, force: true });
  }
});

test('미래참조 차단: 데이터를 잘라도 과거 신호가 동일하다', async () => {
  const { base, dataRoot, stateDir } = await tempDirs();
  const { base: base2, dataRoot: dataRoot2, stateDir: stateDir2 } = await tempDirs();
  try {
    const startMs = Date.UTC(2026, 0, 1);
    const full = buildLaneCSeries(startMs);
    const tf = TF_MS['4H'];
    // 신호 봉(132)과 진입 봉(133)까지만 있는 잘린 데이터
    const cutoffBar = 133;
    const cutNow = full[cutoffBar].time + tf + 1000;
    const truncated = full.slice(0, cutoffBar + 1);
    await writeCandles(dataRoot, 'SPOT', 'KRW-TEST', '4H', truncated);
    await writeCandles(dataRoot2, 'SPOT', 'KRW-TEST', '4H', full);

    await advancePaperLanes({ stateDir, dataRoot, nowMs: cutNow, markets: ['SPOT'] });
    const cutLedger = await readLaneLedger(stateDir);
    assert.ok(cutLedger);
    // 잘린 시점에는 아직 future 봉(목표 도달)이 없으므로 포지션은 열려 있어야 한다.
    assert.equal(cutLedger.trades.length, 0);
    assert.equal(cutLedger.engine.C.positions.length, 1);
    const cutSig = cutLedger.signals.filter((s) => s.strategy === 'C');
    assert.equal(cutSig.length, 1);

    // 전체 데이터를 늦은 시점까지 처리
    await advancePaperLanes({ stateDir: stateDir2, dataRoot: dataRoot2, nowMs: full[full.length - 1].time + tf + 1000, markets: ['SPOT'] });
    const fullLedger = await readLaneLedger(stateDir2);
    assert.ok(fullLedger);
    const fullSig = fullLedger.signals.find((s) => s.signal_id === cutSig[0].signal_id);
    assert.ok(fullSig);
    // 과거 신호의 판정 필드(시각·진입·손절·거래량 배수·BTC 추세)는 미래 봉 유무에 따라 달라지지 않는다.
    assert.equal(cutSig[0].signal_time, fullSig.signal_time);
    assert.equal(cutSig[0].entry_time, fullSig.entry_time);
    assert.equal(cutSig[0].stop_price, fullSig.stop_price);
    assert.equal(cutSig[0].volume_multiple, fullSig.volume_multiple);
    assert.deepEqual(cutSig[0].btc_trend, fullSig.btc_trend);
    // 잘린 실행 이후 더 늦은 시점까지 이어서 처리해도 동일 신호가 중복 생성되지 않는다.
    const beforeCount = cutLedger.signals.length;
    await writeCandles(dataRoot, 'SPOT', 'KRW-TEST', '4H', full);
    await advancePaperLanes({ stateDir, dataRoot, nowMs: full[full.length - 1].time + tf + 1000, markets: ['SPOT'] });
    const resumed = await readLaneLedger(stateDir);
    assert.ok(resumed);
    assert.equal(resumed.signals.filter((s) => s.strategy === 'C').length, 1, '신호 중복 생성 없음');
    assert.ok(resumed.signals.length >= beforeCount);
    assert.equal(resumed.trades.filter((t) => t.strategy === 'C').length, 1, '청산 1회만 기록');
  } finally {
    await fsp.rm(base, { recursive: true, force: true });
    await fsp.rm(base2, { recursive: true, force: true });
  }
});

test('중복 진입 금지: 포지션 보유 중 같은 종목 신호는 SKIPPED 로 기록되고 진입하지 않는다', async () => {
  const { base, dataRoot, stateDir } = await tempDirs();
  try {
    const startMs = Date.UTC(2026, 0, 1);
    const tf = TF_MS['4H'];
    const rows = buildLaneCSeries(startMs);
    // 포지션이 열린 진입 봉(133)에서 직전 봉 고가(88.9)를 넘는 양봉이 한 번 더 나온다.
    // 같은 종목 포지션이 열려 있으므로 두 번째 신호는 SKIPPED 로 기록되어야 한다.
    rows[133] = row(rows[133].time, 88.8, 89.5, 89.8, 88.4, 1000);
    await writeCandles(dataRoot, 'SPOT', 'KRW-TEST', '4H', rows);
    const nowMs = rows[rows.length - 1].time + tf + 1000;
    await advancePaperLanes({ stateDir, dataRoot, nowMs, markets: ['SPOT'] });
    const ledger = await readLaneLedger(stateDir);
    assert.ok(ledger);
    const cSignals = ledger.signals.filter((s) => s.strategy === 'C' && s.symbol === 'KRW-TEST');
    assert.equal(cSignals.length, 2, '두 번째 신호도 원장에 기록');
    const skipped = cSignals.filter((s) => s.status === 'SKIPPED');
    assert.equal(skipped.length, 1);
    assert.equal(skipped[0].skip_reason, 'DUPLICATE_OPEN_POSITION_OR_PENDING');
    assert.equal(skipped[0].signal_bar_time, rows[133].time);
    // 실제 진입(체결)은 종목당 1건만 일어난다.
    const entered = cSignals.filter((s) => s.status === 'ENTERED' || s.status === 'CLOSED');
    assert.equal(entered.length, 1);
    assert.equal(ledger.trades.filter((t) => t.symbol === 'KRW-TEST').length, 1);
  } finally {
    await fsp.rm(base, { recursive: true, force: true });
  }
});

test('재시작 복구: 같은 시각 재실행은 멱등, 이후 시각 실행은 이어서 처리한다', async () => {
  const { base, dataRoot, stateDir } = await tempDirs();
  try {
    const startMs = Date.UTC(2026, 0, 1);
    const rows = buildLaneCSeries(startMs);
    const tf = TF_MS['4H'];
    await writeCandles(dataRoot, 'SPOT', 'KRW-TEST', '4H', rows);
    const t1 = rows[133].time + tf + 1000; // 진입 봉까지 확정
    const r1 = await advancePaperLanes({ stateDir, dataRoot, nowMs: t1, markets: ['SPOT'] });
    const state1 = await readLaneLedger(stateDir);
    assert.ok(state1);
    assert.equal(state1.engine.C.positions.length, 1);
    assert.equal(state1.signals.filter((s) => s.strategy === 'C').length, 1);
    const signalsFile1 = await fsp.readFile(laneSignalsPath(stateDir), 'utf8');

    // "재시작": 상태 파일을 그대로 다시 읽고 같은 시각으로 재실행 → 멱등
    const r2 = await advancePaperLanes({ stateDir, dataRoot, nowMs: t1, markets: ['SPOT'] });
    assert.equal(r2.signalsCreated, 0);
    assert.equal(r2.entries, 0);
    const state2 = await readLaneLedger(stateDir);
    assert.ok(state2);
    assert.equal(state2.signals.filter((s) => s.strategy === 'C').length, 1);
    assert.equal(state2.engine.C.positions.length, 1);
    const signalsFile2 = await fsp.readFile(laneSignalsPath(stateDir), 'utf8');
    assert.equal(signalsFile2, signalsFile1, 'append-only 신호 원장에 중복 기록 없음');

    // 이후 시각으로 이어 실행 → 기존 포지션이 청산된다(진입 중복 없음).
    const t2 = rows[rows.length - 1].time + tf + 1000;
    const r3 = await advancePaperLanes({ stateDir, dataRoot, nowMs: t2, markets: ['SPOT'] });
    assert.ok(r3.exits >= 1);
    assert.equal(r3.entries, 0, '기존 포지션 외 신규 진입 없음');
    const state3 = await readLaneLedger(stateDir);
    assert.ok(state3);
    assert.equal(state3.engine.C.positions.length, 0);
    assert.equal(state3.trades.filter((t) => t.strategy === 'C').length, 1);
    // state.json 저장 파일 존재 확인
    const raw = JSON.parse(await fsp.readFile(laneStatePath(stateDir), 'utf8'));
    assert.equal(raw.schema_version, 'cu-paper-lanes-v1');
    assert.ok(r1.signalsCreated >= 1);
  } finally {
    await fsp.rm(base, { recursive: true, force: true });
  }
});

test('선물 펀딩비: 보유 구간 8시간 경계마다 펀딩비를 비용으로 반영한다', async () => {
  const { base, dataRoot, stateDir } = await tempDirs();
  try {
    const startMs = Date.UTC(2026, 0, 1);
    const rows = buildLaneCSeries(startMs);
    // 목표 도달 봉(134)을 제거해 시간 청산 대신 여러 봉 보유하게 만들고,
    // 진입(133)~청산(≥135) 사이 8시간 경계가 생기도록 한다.
    const tf = TF_MS['4H'];
    rows[134] = row(rows[134].time, 88.8, 88.6, 89.0, 88.2, 1000);
    rows[135] = row(rows[135].time, 88.8, 80.0, 89.0, 79.0, 1000); // 8시간 경계를 넘긴 뒤 손절 도달
    await writeCandles(dataRoot, 'FUTURES', 'TESTUSDT', '4H', rows);
    const derivFile = path.join(dataRoot, 'derivatives', 'FUTURES', 'TESTUSDT.jsonl');
    await fsp.mkdir(path.dirname(derivFile), { recursive: true });
    await fsp.writeFile(derivFile, `${JSON.stringify({
      schemaVersion: 'cu-derivatives-v1', market: 'FUTURES', symbol: 'TESTUSDT', at: rows[130].time,
      openInterest: 1, fundingRate: 0.001, nextFundingTime: null, markPrice: null, liquidation: null,
      liquidationNote: 'test',
    })}\n`, 'utf8');
    const nowMs = rows[rows.length - 1].time + tf + 1000;
    await advancePaperLanes({ stateDir, dataRoot, nowMs, markets: ['FUTURES'] });
    const ledger = await readLaneLedger(stateDir);
    assert.ok(ledger);
    const trade = ledger.trades.find((t) => t.strategy === 'C' && t.symbol === 'TESTUSDT');
    assert.ok(trade, '레인 C 거래 기록');
    assert.ok(trade.funding_cost_per_unit > 0, `펀딩비 반영 (${trade.funding_cost_per_unit})`);
    assert.ok(trade.fee_cost_per_unit > 0, '수수료 반영');
    const sig = ledger.signals.find((s) => s.signal_id === trade.signal_id);
    assert.ok(sig);
    // 신호 시점(≤ 신호 확정 시각) 스냅샷이 있으므로 펀딩비가 기록된다.
    assert.equal(sig.funding_rate, 0.001);
  } finally {
    await fsp.rm(base, { recursive: true, force: true });
  }
});

test('레인 리포트: 검증 전 문구와 표본 부족 기준(신호 200건·진입일 60일) 표시', async () => {
  const { base, stateDir } = await tempDirs();
  try {
    const empty = summarizeLanes(null);
    assert.equal(empty.verification_note, PAPER_LANE_VERIFICATION_NOTE);
    assert.equal(empty.verification_note, '검증 전');
    assert.equal(empty.lanes.A.sample_insufficient, true);
    assert.equal(empty.lanes.A.signal_count, 0);
    const report = await buildLaneReport({ stateDir });
    assert.equal(report.lanes.B.verification_note, '검증 전');
    assert.equal(report.lanes.C.sample_insufficient, true);
    assert.equal(report.thresholds.min_signals, PAPER_LANE_SAMPLE_MIN_SIGNALS);
    assert.equal(report.thresholds.min_entry_days, 60);
    // 표본 충분 조건: 신호 200건 + 진입일 60일을 모두 만족해야 insufficient=false
    const signals = Array.from({ length: 200 }, (_, i) => ({
      signal_id: `s${i}`, strategy: 'A' as const, strategy_version: 'v', market: 'SPOT' as const, symbol: 'X',
      timeframe: '15m' as const, signal_bar_time: i, signal_time: new Date(0).toISOString(),
      entry_time: null, entry_price: null, stop_price: null, target_price: null,
      exit_time: null, exit_price: null, exit_reason: null, volume_multiple: null, btc_trend: null,
      funding_rate: null, buy_fill_volume: null, sell_fill_volume: null, orderbook: null,
      result_r: null, status: 'SIGNAL' as const, skip_reason: null, data_missing: [],
      execution_authority: 'NONE' as const, source: 'LANE_ENGINE' as const,
    }));
    const day = 86_400_000;
    const trades = Array.from({ length: 60 }, (_, i) => ({
      trade_id: `t${i}`, signal_id: `s${i}`, strategy: 'A' as const, market: 'SPOT' as const, symbol: 'X',
      entry_time: i * day, exit_time: i * day + 1000, entry_price: 1, exit_price: 1.1,
      stop_price: 0, target_price: null, exit_reason: 'TP', bars_held: 1, risk_per_unit: 1,
      gross_pnl_per_unit: 0.1, fee_cost_per_unit: 0.01, funding_cost_per_unit: 0, net_pnl_per_unit: 0.09,
      result_r: 1.5, costs_complete: true, data_missing: [], execution_authority: 'NONE' as const,
    }));
    const ledger = {
      schema_version: 'cu-paper-lanes-v1', params_version: 'PL', updated_at: new Date(0).toISOString(),
      engine: { B: { last_processed_bar: {}, pending: [], positions: [] }, C: { last_processed_bar: {}, pending: [], positions: [] } },
      signals, trades, ingested_type_a_signal_ids: [], execution_authority: 'NONE' as const,
    };
    const summary = summarizeLanes(ledger);
    assert.equal(summary.lanes.A.signal_count, 200);
    assert.equal(summary.lanes.A.trade_count, 60);
    assert.equal(summary.lanes.A.entry_day_count, 60);
    assert.equal(summary.lanes.A.sample_insufficient, false);
    assert.equal(summary.lanes.A.avg_r, 1.5);
    assert.ok(summary.lanes.A.by_date.length === 60);
    assert.equal(summary.lanes.B.sample_insufficient, true);
  } finally {
    await fsp.rm(base, { recursive: true, force: true });
  }
});
