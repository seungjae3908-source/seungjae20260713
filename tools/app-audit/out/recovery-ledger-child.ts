/**
 * P3-SIGNAL-EVAL-RECOVERY-LEDGER — 보조 child 프로세스(probe 전용).
 *
 * 부모 probe가 별도 프로세스로 띄워서 검증한다.
 *  - `append`: 같은 idempotencyKey를 여러 프로세스가 동시에 append해도 레코드가 하나만 생기는지.
 *  - `resume`: 프로세스 재시작 후 원장 재조회 + 같은 복구 재실행이 원천 재호출 없이 재사용되는지.
 * 원장 파일은 temp 디렉터리에만 쓴다(애플리케이션 원장 무접촉).
 */
import { readFileSync } from 'node:fs';
import { createRecoveryLedgerStore } from '../../../api-server/src/services/scanner-recovery-ledger.service';
import { recoverMissingBars } from '../../../api-server/src/services/scanner-missing-bar-recovery.service';

async function main() {
  const [mode, ledgerPath, inputPath] = process.argv.slice(2);
  const input = JSON.parse(readFileSync(String(inputPath), 'utf8'));
  const store = createRecoveryLedgerStore({ path: String(ledgerPath) });

  if (mode === 'append') {
    let inserted: boolean | null = null;
    let error: string | null = null;
    try {
      inserted = store.append({ report: input.report, bars: input.bars, barMs: input.barMs, source: input.source }).inserted;
    } catch (thrown) {
      error = thrown instanceof Error ? thrown.message : String(thrown);
    }
    process.stdout.write(JSON.stringify({ pid: process.pid, inserted, error, records: store.inspect().rows.length }));
    return;
  }

  if (mode === 'resume') {
    const before = store.inspect();
    let fetches = 0;
    const result = await recoverMissingBars({
      provenance: input.provenance,
      evaluatedAtIso: input.evaluatedAtIso,
      fetchCandles: async () => { fetches += 1; throw new Error('SHOULD_NOT_REFETCH'); },
      ledger: store,
    });
    process.stdout.write(JSON.stringify({
      pid: process.pid,
      startedAt: new Date().toISOString(),
      recordsBefore: before.rows.length,
      corruptLines: before.corruptLines,
      reused: result.ledger.reused,
      recorded: result.ledger.recorded,
      ledgerError: result.ledger.error,
      fetches,
      idempotencyKey: result.report.idempotencyKey,
      missingSlotsBefore: result.report.missingSlotsBefore,
      recoveredCount: result.report.recoveredCount,
      residualCount: result.report.residualCount,
      unresolvedCount: result.report.unresolvedCount,
      recoveredBars: result.recoveredBars,
    }));
    return;
  }

  throw new Error(`UNKNOWN_CHILD_MODE:${mode}`);
}

void main();
