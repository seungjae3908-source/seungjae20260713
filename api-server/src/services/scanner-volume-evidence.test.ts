import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  BITGET_POST_BARS_SOURCE,
  YAHOO_POST_BARS_SOURCE,
  normalizePostSignalBars,
  parseBitgetCandles,
  parseUpbitCandles,
  parseYahooChart,
  volumeEvidenceHashOf,
  volumeStateOf,
  volumeUnitOf,
  turnoverUnitOf,
  type RawSourceBar,
} from './scanner-post-bars.service';
import { missingSlotsOf, recoverMissingBars } from './scanner-missing-bar-recovery.service';
import { barHashOf, barHashOf as ledgerBarHashOf, createRecoveryLedgerStore, rawBarsFromRecord, readRecoveryLedger } from './scanner-recovery-ledger.service';

const EVALUATED_AT = '2026-12-01T07:00:00.000Z';
const T0 = Date.parse('2026-12-01T00:00:00.000Z');

function bar(minutes: number, overrides: Partial<RawSourceBar> = {}): RawSourceBar {
  const ms = T0 + minutes * 60_000;
  return { sourceTimestamp: String(ms), timestamp: ms, open: 100, high: 101, low: 99, close: 100, ...overrides };
}

function futuresProvenance(bars: readonly RawSourceBar[]) {
  return normalizePostSignalBars({
    signalId: 'volume-s1', symbol: 'BTCUSDT', market: 'CRYPTO_FUTURES', granularity: '15m',
    source: BITGET_POST_BARS_SOURCE, floorIso: '2026-12-01T00:00:00.000Z',
    evaluatedAtIso: EVALUATED_AT, observedAtIso: EVALUATED_AT, bars,
  });
}

describe('volume evidence (P3-SIGNAL-EVAL-NO-TRADE-EVIDENCE)', () => {
  it('keeps zero, null and missing volume as three different states', () => {
    assert.equal(volumeStateOf({ volume: 12.5 }), 'POSITIVE');
    assert.equal(volumeStateOf({ volume: 0 }), 'ZERO');
    assert.equal(volumeStateOf({ volume: null }), 'NULL');
    assert.equal(volumeStateOf({}), 'MISSING');

    const provenance = futuresProvenance([
      bar(15, { volume: 3 }),
      bar(30, { volume: 0 }),
      bar(45, { volume: null }),
      bar(60), // 필드 미제공
    ]);
    const evidence = provenance.volumeEvidence!;
    assert.equal(evidence.checkedBars, 4);
    assert.equal(evidence.positive, 1);
    assert.equal(evidence.zero, 1);
    assert.equal(evidence.nullValue, 1);
    assert.equal(evidence.missingField, 1);
    assert.equal(evidence.provided, 3, 'provided counts zero and null too');
    assert.equal(evidence.positive + evidence.zero + evidence.nullValue + evidence.missingField, evidence.checkedBars);
    assert.equal(evidence.volumeUnit, 'BASE_ASSET');
  });

  it('accepts a zero-volume candle with valid OHLC but drops an invalid candle even with positive volume', () => {
    const zeroVolume = futuresProvenance([bar(15, { volume: 0 }), bar(30, { volume: 5 })]);
    assert.equal(zeroVolume.accepted, 2, 'volume 0 does not invalidate a candle');
    assert.equal(zeroVolume.volumeEvidence!.zero, 1);

    const invalid = futuresProvenance([
      bar(15, { volume: 999, high: 90, low: 99 }), // high < low → 무효
      bar(30, { volume: 999 }),
    ]);
    assert.equal(invalid.fetched, 2);
    assert.equal(invalid.accepted, 1);
    assert.equal(invalid.droppedInvalid, 1, 'positive volume never rescues an invalid candle');
    assert.equal(invalid.volumeEvidence!.checkedBars, 1, 'evidence only covers accepted candles');
  });

  it('records turnover availability separately and never invents it', () => {
    const withTurnover = futuresProvenance([bar(15, { volume: 2, turnover: 200 }), bar(30, { volume: 3 })]);
    assert.equal(withTurnover.volumeEvidence!.turnoverProvided, 1);
    assert.equal(withTurnover.volumeEvidence!.turnoverMissingField, 1);
    assert.equal(withTurnover.volumeEvidence!.turnoverUnit, 'QUOTE_ASSET');
  });

  it('keeps exchange-specific volume units apart', () => {
    assert.equal(volumeUnitOf('CRYPTO_FUTURES'), 'BASE_ASSET');
    assert.equal(volumeUnitOf('CRYPTO_SPOT'), 'BASE_ASSET');
    assert.equal(volumeUnitOf('KR_STOCK'), 'SHARES');
    assert.equal(volumeUnitOf('US_STOCK'), 'SHARES');
    assert.equal(turnoverUnitOf('CRYPTO_FUTURES'), 'QUOTE_ASSET');
    assert.equal(turnoverUnitOf('KR_STOCK'), null, 'Yahoo does not provide turnover');
  });

  it('preserves volume/turnover per exchange without converting null into 0', () => {
    const bitget = parseBitgetCandles({ code: '00000', data: [
      ['1796085000000', '100', '101', '99', '100', '12.5', '1250'],
      ['1796085900000', '100', '101', '99', '100', '0', '0'],
      ['1796086800000', '100', '101', '99', '100', ''],
    ] });
    assert.deepEqual(bitget.map((row) => [row.volume, row.turnover]), [[12.5, 1250], [0, 0], [null, undefined]], 'short rows keep turnover as 미제공');
    assert.equal(volumeStateOf(bitget[1]!), 'ZERO');
    assert.equal(volumeStateOf(bitget[2]!), 'NULL', 'an empty string is null, not zero');

    const upbit = parseUpbitCandles([{
      candle_date_time_utc: '2026-12-01T00:15:00', opening_price: 100, high_price: 101, low_price: 99,
      trade_price: 100, candle_acc_trade_volume: 4.2, candle_acc_trade_price: 420_000,
    }]);
    assert.equal(upbit[0]!.volume, 4.2);
    assert.equal(upbit[0]!.turnover, 420_000);

    const yahoo = parseYahooChart({ chart: { result: [{
      timestamp: [1796085000, 1796085900],
      indicators: { quote: [{ open: [100, 100], high: [101, 101], low: [99, 99], close: [100, 100], volume: [1500, null] }] },
    }] } });
    assert.equal(yahoo[0]!.volume, 1500);
    assert.equal(yahoo[1]!.volume, null);
    assert.equal(yahoo[1]!.turnover, undefined, 'turnover is not provided by the chart API');
  });

  it('counts a source-reported zero-volume bar as NO_TRADE instead of a recovered loss', async () => {
    // 00:15, 00:30, 01:30 → 00:45·01:00·01:15 후보 3개
    const provenance = futuresProvenance([bar(15, { volume: 5 }), bar(30, { volume: 5 }), bar(90, { volume: 5 })]);
    const slots = missingSlotsOf(provenance).slots;
    assert.equal(slots.length, 3);

    const result = await recoverMissingBars({
      provenance, evaluatedAtIso: EVALUATED_AT,
      fetchCandles: async () => [
        bar(45, { volume: 0 }),   // 원천이 '명시적 0 거래' 봉을 제공 → 결측 아님
        bar(60, { volume: 7 }),   // 실제로는 전달 유실이었음 → MISSING 확정
      ],
    });
    const stages = result.report.stages!;
    assert.equal(stages.detected, 3);
    assert.equal(stages.noTrade, 1);
    assert.equal(stages.missingConfirmed, 1);
    assert.equal(stages.unverified, 1);
    assert.equal(stages.sourceUnavailable, 0);
    assert.equal(stages.detected, stages.missingConfirmed + stages.noTrade + stages.unverified + stages.sourceUnavailable);
    // 봉은 2개 확보(0 거래 봉도 실제 봉이다) — 항등식은 그대로 성립한다.
    assert.equal(result.report.recoveredCount, 2);
    assert.equal(result.report.missingSlotsBefore, result.report.recoveredCount + result.report.residualCount + result.report.unresolvedCount);
    assert.equal(result.report.volumeEvidence!.recoveredZeroVolume, 1);
    assert.equal(result.report.volumeEvidence!.recoveredWithVolume, 1);
    // 무거래 봉도 OHLC가 유효하면 평가에 쓴다(봉을 버리지 않는다).
    assert.equal(result.recoveredBars.length, 2);
  });

  it('never claims NO_TRADE from a missing or null volume field', async () => {
    const provenance = futuresProvenance([bar(15, { volume: 5 }), bar(30, { volume: 5 }), bar(90, { volume: 5 })]);
    const result = await recoverMissingBars({
      provenance, evaluatedAtIso: EVALUATED_AT,
      fetchCandles: async () => [bar(45), bar(60, { volume: null })], // 미제공·null
    });
    assert.equal(result.report.stages!.noTrade, 0, 'missing/null volume is not evidence of no trading');
    assert.equal(result.report.stages!.missingConfirmed, 2);
    assert.equal(result.report.volumeEvidence!.recoveredMissingField, 1);
    assert.equal(result.report.volumeEvidence!.recoveredNullVolume, 1);
  });

  it('records neighbour zero-volume only as a candidate, and keeps source failure out of it', async () => {
    const provenance = futuresProvenance([bar(15, { volume: 0 }), bar(30, { volume: 0 }), bar(90, { volume: 0 })]);
    assert.equal(provenance.volumeEvidence!.neighborZeroVolumeCandidates >= 1, true);

    const failed = await recoverMissingBars({
      provenance, evaluatedAtIso: EVALUATED_AT,
      fetchCandles: async () => { throw new Error('BITGET_HTTP_429'); },
    });
    assert.equal(failed.report.stages!.noTrade, 0, 'a failed lookup is not a no-trade signal');
    assert.equal(failed.report.stages!.unverified, 0);
    assert.equal(failed.report.stages!.sourceUnavailable, 3);
    assert.equal(failed.report.volumeEvidence!.neighborZeroVolumeCandidates >= 1, true);
  });

  it('keeps the existing barHash contract while adding a separate volume evidence hash', () => {
    const plain = bar(15);
    const withVolume = bar(15, { volume: 9, turnover: 900 });
    assert.equal(barHashOf(plain), barHashOf(withVolume), 'barHash is still OHLC+timestamp only');
    assert.notEqual(volumeEvidenceHashOf(plain), volumeEvidenceHashOf(withVolume));
    assert.equal(volumeEvidenceHashOf({ ...withVolume, volume: 10 }), volumeEvidenceHashOf({ ...withVolume, volume: 10 }));
    assert.notEqual(volumeEvidenceHashOf({ ...withVolume, volume: 10 }), volumeEvidenceHashOf(withVolume), 'volume change is detectable');
    assert.notEqual(volumeEvidenceHashOf({ ...withVolume, volume: null }), volumeEvidenceHashOf({ ...withVolume, volume: 0 }), 'null and 0 differ');
  });

  it('preserves volume/turnover across a ledger restart without touching barHash', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'volume-ledger-'));
    try {
      const file = path.join(dir, 'ledger.jsonl');
      const provenance = futuresProvenance([bar(15, { volume: 1 }), bar(30, { volume: 2 }), bar(90, { volume: 3 })]);
      const recovered = bar(45, { volume: 0, turnover: 0 });
      const second = bar(60, { volume: 4.5, turnover: 450 });
      const first = await recoverMissingBars({
        provenance, evaluatedAtIso: EVALUATED_AT, ledger: createRecoveryLedgerStore({ path: file }),
        fetchCandles: async () => [recovered, second],
      });
      assert.equal(first.ledger.recorded, true);
      const [record] = readRecoveryLedger(file);
      assert.equal(record!.recovered[0]!.volume, 0);
      assert.equal(record!.recovered[0]!.volumeState, 'ZERO');
      assert.equal(record!.recovered[0]!.turnover, 0);
      assert.equal(record!.recovered[1]!.volume, 4.5);
      assert.equal(record!.recovered[1]!.turnover, 450);
      assert.equal(record!.recovered[0]!.barHash, ledgerBarHashOf(recovered), 'barHash unchanged by volume');
      assert.equal(record!.recovered[0]!.volumeHash, volumeEvidenceHashOf(recovered));
      assert.equal(record!.volumeEvidence!.recoveredZeroVolume, 1);
      assert.equal(record!.volumeEvidence!.recoveredWithVolume, 1);
      assert.equal(record!.volumeEvidence!.turnoverProvidedRecovered, 2);

      // 재시작: 새 저장소로 재사용 → 원본 volume/turnover/barHash 그대로 복원.
      const restored = rawBarsFromRecord(record!);
      assert.deepEqual(restored.map((row) => [row.volume, row.turnover]), [[0, 0], [4.5, 450]]);
      assert.deepEqual(restored[0], recovered);
      let fetches = 0;
      const second2 = await recoverMissingBars({
        provenance, evaluatedAtIso: EVALUATED_AT, ledger: createRecoveryLedgerStore({ path: file }),
        fetchCandles: async () => { fetches += 1; return []; },
      });
      assert.equal(fetches, 0);
      assert.equal(second2.ledger.reused, true);
      assert.equal(second2.report.stages!.noTrade, 1);
      assert.equal(second2.report.volumeEvidence!.turnoverProvidedRecovered, 2);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('detects a tampered volume through the volume hash without breaking 22nd-round records', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'volume-tamper-'));
    try {
      const file = path.join(dir, 'ledger.jsonl');
      const provenance = futuresProvenance([bar(15, { volume: 1 }), bar(30, { volume: 2 }), bar(90, { volume: 3 })]);
      await recoverMissingBars({
        provenance, evaluatedAtIso: EVALUATED_AT, ledger: createRecoveryLedgerStore({ path: file }),
        fetchCandles: async () => [bar(45, { volume: 8, turnover: 800 })],
      });
      {
        const rows = readRecoveryLedger(file);
        // volumeHash가 없는 22차 형식 레코드도 그대로 읽힌다(하위 호환).
        const legacy = { ...rows[0]!, recovered: rows[0]!.recovered.map((row) => {
          const { volumeHash: _drop, ...rest } = row;
          return rest;
        }) };
        fs.writeFileSync(file, `${JSON.stringify(legacy)}\n`);
        const legacyRows = readRecoveryLedger(file);
        assert.equal(rawBarsFromRecord(legacyRows[0]!)[0]!.volume, 8, 'legacy record still restores the raw value');

        // volume만 변조하면 volumeHash 검증에서 걸린다(barHash는 그대로).
        const tampered = {
          ...rows[0]!,
          recovered: rows[0]!.recovered.map((row) => ({ ...row, volume: 999 })),
        };
        fs.writeFileSync(file, `${JSON.stringify(tampered)}\n`);
        assert.throws(() => rawBarsFromRecord(readRecoveryLedger(file)[0]!), /VOLUME_HASH_MISMATCH/u);
      }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('does not let volume evidence change the outcome contract', async () => {
    // volume 유무와 무관하게 신호 평가·계약(EXPIRED·금액 null)은 그대로다.
    const provenance = futuresProvenance([bar(15, { volume: 0 }), bar(30, { volume: 0 }), bar(45, { volume: 0 }), bar(60, { volume: 0 })]);
    assert.equal(provenance.directionPolicy, 'LONG_SHORT');
    assert.equal(provenance.volumeEvidence!.zero, 4);
    assert.equal(provenance.accepted, 4);
  });
});
