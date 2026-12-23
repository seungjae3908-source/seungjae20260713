#!/usr/bin/env node
/**
 * ai-dev-loop CLI — 무인 개발 루프 기반의 수동 진입점.
 *
 *   node tools/app-audit/ai-dev-loop.mjs status            # 큐/동결/게이트 현황(읽기 전용)
 *   node tools/app-audit/ai-dev-loop.mjs queue:backup      # 큐 원본 백업 + 해시
 *   node tools/app-audit/ai-dev-loop.mjs queue:merge <f>   # 병합(dry-run 기본) [--apply]
 *   node tools/app-audit/ai-dev-loop.mjs notify:dry-run    # 알림 7종 dry-run 검증
 *   node tools/app-audit/ai-dev-loop.mjs run [--dry-run]   # 루프 1회(기본 dry-run, DeepSeek 미승인 시 실행 안 함)
 *
 * 안전: 이 CLI 는 build-next-queue.mjs 를 실행하지 않는다. 실발송은 AI_DEV_LOOP_NOTIFY_MODE=LIVE 일 때만.
 */
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  REPO_ROOT_V1, QUEUE_MERGE_WRITER_CONTRACT_V1, applyMergeV1, assertLegacyWriterFrozenV1, backupQueueV1,
  queueStatsV1, readQueueDocSync, validateQueueDocV1, queuePathIn,
} from './lib/ai-dev-loop/queue-merge-writer.mjs';
import { classifyRiskV1 } from './lib/ai-dev-loop/risk-classifier.mjs';
import { decideDeepSeekRunV1, inspectDeepSeekConfigV1, resolveLoopLimitsV1 } from './lib/ai-dev-loop/deepseek-gate.mjs';
import { evaluatePeakWindowV1, resolvePeakPolicyV1, kstIsoV1 } from './lib/ai-dev-loop/peak-window.mjs';
import { NOTIFY_TYPES_V1, buildCrossReviewSummaryV1, notifyV1, readNotifyLedgerV1 } from './lib/ai-dev-loop/telegram-notify.mjs';
import { snapshotProtectedFilesV1, scanKeyLeaksV1, SAFETY_INVARIANTS_V1 } from './lib/ai-dev-loop/safety-guard.mjs';
import { createDeepSeekAdapterV1, runAiDevLoopV1 } from './lib/ai-dev-loop/loop-runner.mjs';

const argv = process.argv.slice(2);
const command = argv[0] ?? 'status';
const json = (value) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
const dryRun = argv.includes('--dry-run') || !argv.includes('--apply');

async function main() {
  if (command === 'status') {
    const stats = queueStatsV1(REPO_ROOT_V1);
    const { doc } = readQueueDocSync(queuePathIn(REPO_ROOT_V1));
    const peakPolicy = resolvePeakPolicyV1(process.env);
    const nowMs = Date.now();
    const gate = decideDeepSeekRunV1({ nowMs, gate: null, windows: peakPolicy.windows, bufferMinutes: peakPolicy.bufferMinutes });
    const snapshot = snapshotProtectedFilesV1({ repoRoot: REPO_ROOT_V1 });
    json({
      contract: QUEUE_MERGE_WRITER_CONTRACT_V1,
      nowKst: kstIsoV1(nowMs),
      queue: { sha256: stats.sha256, counts: stats.counts, round: stats.round, docIntegrity: validateQueueDocV1(doc).ok },
      legacyWriter: assertLegacyWriterFrozenV1({}),
      peak: evaluatePeakWindowV1({ nowMs, windows: peakPolicy.windows, bufferMinutes: peakPolicy.bufferMinutes }),
      gate,
      deepseek: inspectDeepSeekConfigV1(process.env),
      limits: resolveLoopLimitsV1(process.env),
      protectedFiles: { count: snapshot.count, manifestReadable: snapshot.manifestReadable },
      safety: SAFETY_INVARIANTS_V1,
    });
    return;
  }

  if (command === 'queue:backup') {
    json(backupQueueV1({}));
    return;
  }

  if (command === 'queue:merge') {
    const file = argv[1];
    if (!file || file.startsWith('--')) { console.error('usage: queue:merge <file.json> [--apply]'); process.exit(2); }
    const incoming = JSON.parse(readFileSync(resolve(file), 'utf8'));
    const items = Array.isArray(incoming) ? incoming : incoming.items ?? [];
    json(applyMergeV1({ incoming: items, dryRun, source: 'ai-dev-loop-cli' }));
    return;
  }

  if (command === 'classify') {
    const finding = JSON.parse(readFileSync(resolve(argv[1]), 'utf8'));
    json(classifyRiskV1({ text: finding.text ?? '', files: finding.files ?? [], symbols: finding.symbols ?? [], categoryHint: finding.categoryHint ?? null }));
    return;
  }

  if (command === 'notify:dry-run') {
    // 야간/주간 두 시각 모두에서 7종 알림의 보류/즉시/중복 차단을 검증한다(실발송 없음).
    const stateRoot = mkdtempSync(join(tmpdir(), 'ai-dev-loop-notify-dry-'));
    const nowMs = Date.now();
    const results = [];
    for (const type of NOTIFY_TYPES_V1) {
      results.push(await notifyV1({ stateRoot, type, payload: { taskId: 'DRY-RUN', reason: 'dry-run 검증' }, nowMs, env: {}, dryRun: true }));
      results.push(await notifyV1({ stateRoot, type, payload: { taskId: 'DRY-RUN', reason: 'dry-run 검증' }, nowMs, env: {}, dryRun: true }));
    }
    const ledger = readNotifyLedgerV1(stateRoot);
    json({
      mode: 'DRY_RUN',
      stateRoot,
      decisions: results.map((entry) => ({ type: entry.message.type, reason: entry.reason, dedupeKey: entry.message.dedupeKey.slice(0, 12), crossReviewLabel: entry.message.text.includes('교차검토') ? entry.message.text.split('\n').find((line) => line.startsWith('판정:')) : null })),
      ledgerCounts: { sent: ledger.sent.length, pending: ledger.pending.length },
      duplicateSuppressed: results.filter((entry) => entry.reason === 'DUPLICATE_SUPPRESSED').length,
      crossReviewBothVerified: buildCrossReviewSummaryV1({ gemini: null, groq: null }).bothVerified,
      networkCalls: 0,
      safety: SAFETY_INVARIANTS_V1,
    });
    return;
  }

  if (command === 'run') {
    const { doc } = readQueueDocSync(queuePathIn(REPO_ROOT_V1));
    const stateRoot = process.env.AI_DEV_LOOP_STATE_ROOT ?? '/var/lib/investment-research-production';
    const adapter = createDeepSeekAdapterV1(process.env);
    const result = await runAiDevLoopV1({
      repoRoot: REPO_ROOT_V1,
      stateRoot: argv.includes('--state-root') ? argv[argv.indexOf('--state-root') + 1] : mkdtempSync(join(tmpdir(), 'ai-dev-loop-run-')),
      nowMs: Date.now(),
      queueItems: doc.items ?? doc.nextQueue,
      deps: { deepseek: adapter, applyPatch: async () => { throw Object.assign(new Error('PATCH_EXECUTOR_NOT_CONFIGURED'), { code: 'PATCH_EXECUTOR_NOT_CONFIGURED' }); }, runTests: async () => { throw Object.assign(new Error('TEST_RUNNER_NOT_CONFIGURED'), { code: 'TEST_RUNNER_NOT_CONFIGURED' }); }, reReview: async () => ({ gemini: { ok: false, errorCode: 'REVIEW_NOT_CONFIGURED' }, groq: { ok: false, errorCode: 'REVIEW_NOT_CONFIGURED' } }) },
      env: process.env,
      notifyDryRun: true,
      limits: resolveLoopLimitsV1(process.env),
    });
    json({ note: 'run 은 dry-run 알림 + 주입 deps 로만 동작한다(실제 패치 실행기 미구성). live stateRoot 사용 시 읽기 전용.', requestedStateRoot: stateRoot, result, keyLeakScan: scanKeyLeaksV1(JSON.stringify(result)) });
    return;
  }

  console.error(`unknown command: ${command}`);
  process.exit(2);
}

main().catch((error) => {
  console.error(`ai-dev-loop: ${error?.code ?? 'ERROR'} ${String(error?.message ?? error)}`);
  process.exit(1);
});
