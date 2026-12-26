/**
 * Bottom Hunter S1.0 — 읽기/스캔 라우터.
 *
 * 탐지 전용(조건검색)이며 주문·취소·출금 경로가 없다. 모든 응답에 executionAuthority='NONE'.
 * 마운트: routes/index.ts 에서 requireAuthenticated 이후 requireCapability('canAccessBasicInfo') 경계.
 */
import { Router } from 'express';
import { resolveStateDir } from './adapter';
import { BOTTOM_HUNTER_PARAMS_VERSION, BOTTOM_HUNTER_SPEC, LANE_CONFIGS, LANE_IDS, type LaneId } from './config';
import {
  describeRuntimePaths,
  readLaneLatest,
  readStatus,
  readTransitionsTail,
  scanAllLanes,
  type CandidateCard,
  type LaneSummary,
  type PopulationRow,
} from './scan-service';
import {
  readCycleLock,
  readSchedulerRuns,
  readSignalViews,
  runBottomHunterCycle,
  type CycleMode,
} from './cycle-service';
import {
  TARGET_CONFIG_STATUS,
  TARGET_HIT_NOTE,
  latestEvaluationMapFromLedger,
  summarizeConversions,
  summarizePerformance,
  type PerformanceSummary,
} from './performance';
import {
  latestEvaluations,
  ledgerPaths,
  readJsonl,
  type DeliveryRecord,
  type EvaluationRecord,
  type ReportRecord,
  type SignalEventRecord,
  type SignalRecord,
} from './signal-ledger';
import {
  laneRoomStatus,
  telegramSendingEnabled,
  watchSendingEnabled,
} from './telegram-market';
import { buildDailyReportText, dateKeyFor, dayRangeFor, dueReportDate, marketTimezone, sendDailyReport } from './daily-report';
import { laneSessionInfo, readSchedulerState } from './scheduler';
import { cryptoRouter } from './crypto/crypto-router';

function isLane(value: unknown): value is LaneId {
  return typeof value === 'string' && (LANE_IDS as string[]).includes(value);
}

function parseLanes(raw: unknown): LaneId[] | null {
  if (raw === undefined || raw === null || raw === '') return [...LANE_IDS];
  const text = String(raw).trim();
  if (text.toUpperCase() === 'ALL') return [...LANE_IDS];
  const list = text.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
  if (list.length === 0) return [...LANE_IDS];
  if (!list.every((l) => isLane(l))) return null;
  return list as LaneId[];
}

function parseLimit(raw: unknown, fallback: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.floor(n));
}

export const bottomHunterRouter = Router();
bottomHunterRouter.use('/crypto', cryptoRouter);

const noStore = (_req: any, res: any, next: any) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Vary', 'Authorization, Cookie');
  next();
};
bottomHunterRouter.use(noStore);

bottomHunterRouter.get('/config', (_req, res) => {
  res.json({
    ok: true,
    specVersion: BOTTOM_HUNTER_SPEC,
    paramsVersion: BOTTOM_HUNTER_PARAMS_VERSION,
    executionAuthority: 'NONE',
    lanes: LANE_IDS.map((id) => {
      const lane = LANE_CONFIGS[id];
      return {
        lane: id,
        label: lane.label,
        currency: lane.currency,
        timeframe: lane.primaryTfLabel,
        auxTimeframe: lane.auxSuffix.replace(/^_/u, '').replace(/\.json$/u, ''),
        minHistory: lane.minHistory,
        liquidityMin: lane.liqMin,
        weights: lane.weights,
        unavailableGroups: lane.unavailableGroups,
        hasFlows: lane.hasFlows,
        ttlBars: lane.ttlBars,
      };
    }),
  });
});

bottomHunterRouter.get('/paths', (_req, res) => {
  res.json({ ok: true, executionAuthority: 'NONE', paths: describeRuntimePaths() });
});

bottomHunterRouter.get('/status', async (_req, res) => {
  try {
    const status = await readStatus();
    const runtime = describeRuntimePaths();
    if (!status) {
      return void res.json({
        ok: true,
        dataStatus: 'NO_SCAN_YET',
        message: '아직 Bottom Hunter 스캔 기록이 없습니다. POST /api/bottom-hunter/scan 으로 스캔을 실행하세요.',
        executionAuthority: 'NONE',
        runtime: {
          stateDir: runtime.stateDir,
          universeFound: runtime.universeFound,
          universeExists: runtime.universeExists,
          candlesRoot: runtime.candlesRoot,
          flowsRoot: runtime.flowsRoot,
        },
      });
    }
    // 모든 레인이 이번 스캔에서 완료됐는지 여부를 분리 표시한다.
    const laneIds = Object.keys(status.lanes ?? {}) as LaneId[];
    const incomplete = LANE_IDS.filter((id) => {
      const s = (status.lanes ?? {})[id];
      return !s || s.data_status !== 'OK';
    });
    res.json({
      ok: true,
      dataStatus: incomplete.length === 0 ? 'ALL_LANES_SCANNED' : 'PARTIAL',
      incompleteLanes: incomplete,
      lastScanAt: status.lastScanAt ?? null,
      lastScanAtKst: status.lastScanAtKst ?? null,
      updatedAt: status.updatedAt ?? null,
      lanes: status.lanes ?? {},
      comprehensiveComplete: incomplete.length === 0,
      executionAuthority: 'NONE',
      runtime: {
        stateDir: runtime.stateDir,
        universeFound: runtime.universeFound,
        universeExists: runtime.universeExists,
        candlesRoot: runtime.candlesRoot,
        flowsRoot: runtime.flowsRoot,
      },
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'BOTTOM_HUNTER_STATUS_FAILED', message: (error as Error).message });
  }
});

bottomHunterRouter.get('/candidates', async (req, res) => {
  const lanes = parseLanes(req.query.lane);
  if (!lanes) return void res.status(400).json({ ok: false, error: 'INVALID_LANE', message: 'lane 은 KR, US, SPOT, FUTURES 중 하나여야 합니다.' });
  const stateFilter = req.query.state ? String(req.query.state).trim().toUpperCase() : null;
  const allowedStates = new Set(['WATCH', 'EARLY', 'CONFIRM', 'INVALIDATED', 'EXPIRED']);
  if (stateFilter && !allowedStates.has(stateFilter)) {
    return void res.status(400).json({ ok: false, error: 'INVALID_STATE', message: 'state 는 WATCH, EARLY, CONFIRM, INVALIDATED, EXPIRED 중 하나여야 합니다.' });
  }
  const limit = parseLimit(req.query.limit, 30, 200);
  try {
    const perLane: Record<string, {
      status: 'OK' | 'NO_SCAN_YET';
      summary: LaneSummary | null;
      counts: Record<string, number>;
      candidates: CandidateCard[];
    }> = {};
    for (const lane of lanes) {
      const latest = await readLaneLatest(lane);
      if (!latest) {
        perLane[lane] = { status: 'NO_SCAN_YET', summary: null, counts: {}, candidates: [] };
        continue;
      }
      const counts: Record<string, number> = {};
      for (const c of latest.candidates) counts[c.state] = (counts[c.state] ?? 0) + 1;
      const filtered = latest.candidates.filter((c) => !stateFilter || c.state === stateFilter);
      perLane[lane] = {
        status: 'OK',
        summary: latest.summary,
        counts,
        candidates: filtered.slice(0, limit),
      };
    }
    res.json({
      ok: true,
      specVersion: BOTTOM_HUNTER_SPEC,
      executionAuthority: 'NONE',
      stateFilter,
      lanes: perLane,
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'BOTTOM_HUNTER_CANDIDATES_FAILED', message: (error as Error).message });
  }
});

bottomHunterRouter.get('/population', async (req, res) => {
  const lanes = parseLanes(req.query.lane);
  if (!lanes) return void res.status(400).json({ ok: false, error: 'INVALID_LANE', message: 'lane 은 KR, US, SPOT, FUTURES 중 하나여야 합니다.' });
  if (lanes.length > 1) return void res.status(400).json({ ok: false, error: 'LANE_REQUIRED', message: 'population 은 lane 하나를 지정해야 합니다.' });
  const lane = lanes[0];
  const limit = parseLimit(req.query.limit, 100, 500);
  const offset = Math.max(0, Math.floor(Number(req.query.offset) || 0));
  const stateFilter = req.query.state ? String(req.query.state).trim().toUpperCase() : null;
  const reasonFilter = req.query.reason ? String(req.query.reason).trim() : null;
  const query = req.query.q ? String(req.query.q).trim().toLowerCase() : null;
  try {
    const latest = await readLaneLatest(lane);
    if (!latest) {
      return void res.json({
        ok: true,
        lane,
        status: 'NO_SCAN_YET',
        message: '아직 이 시장의 스캔 기록이 없습니다.',
        total: null,
        evaluationStatusCounts: null,
        rows: [],
        executionAuthority: 'NONE',
      });
    }
    const statusCounts: Record<string, number> = {};
    for (const row of latest.population) {
      statusCounts[row.evaluationStatus] = (statusCounts[row.evaluationStatus] ?? 0) + 1;
    }
    let rows: PopulationRow[] = latest.population;
    if (stateFilter) rows = rows.filter((r) => r.state === stateFilter);
    if (reasonFilter) rows = rows.filter((r) => r.reasonCodes.includes(reasonFilter));
    if (query) {
      rows = rows.filter((r) => r.symbol.toLowerCase().includes(query) || (r.name ?? '').toLowerCase().includes(query));
    }
    res.json({
      ok: true,
      lane,
      status: 'OK',
      scannedAt: latest.summary.scanned_at,
      scannedAtKst: latest.summary.scanned_at_kst,
      total: rows.length,
      populationTotal: latest.population.length,
      evaluationStatusCounts: statusCounts,
      summary: latest.summary,
      rows: rows.slice(offset, offset + limit),
      executionAuthority: 'NONE',
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'BOTTOM_HUNTER_POPULATION_FAILED', message: (error as Error).message });
  }
});

bottomHunterRouter.get('/history', async (req, res) => {
  const lanes = parseLanes(req.query.lane);
  if (!lanes) return void res.status(400).json({ ok: false, error: 'INVALID_LANE', message: 'lane 값이 올바르지 않습니다.' });
  const limit = parseLimit(req.query.limit, 100, 500);
  const stateFilter = req.query.state ? String(req.query.state).trim().toUpperCase() : null;
  try {
    const all = await readTransitionsTail(undefined, 1000);
    const filtered = all.filter((r) => {
      if (!lanes.includes(r.lane)) return false;
      if (stateFilter && r.to !== stateFilter) return false;
      return true;
    });
    res.json({
      ok: true,
      total: filtered.length,
      transitions: filtered.slice(0, limit),
      executionAuthority: 'NONE',
      message: '상태 전이 이력입니다. INVALIDATED/EXPIRED 를 포함하며 매매 신호가 아닙니다.',
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'BOTTOM_HUNTER_HISTORY_FAILED', message: (error as Error).message });
  }
});

bottomHunterRouter.post('/scan', async (req, res) => {
  const body = (req.body ?? {}) as { lane?: string; laneId?: string };
  const requested = body.lane ?? body.laneId;
  let lanes: LaneId[];
  if (requested === undefined || requested === null || requested === '' || String(requested).toUpperCase() === 'ALL') {
    lanes = [...LANE_IDS];
  } else if (isLane(String(requested).toUpperCase())) {
    lanes = [String(requested).toUpperCase() as LaneId];
  } else {
    return void res.status(400).json({ ok: false, error: 'INVALID_LANE', message: 'lane 은 KR, US, SPOT, FUTURES, ALL 중 하나여야 합니다.' });
  }
  try {
    const run = await scanAllLanes({ lanes });
    res.json({
      ok: true,
      executionAuthority: 'NONE',
      ranAt: run.ranAtIso,
      lanes: Object.fromEntries(
        lanes.map((lane) => [lane, summarizeForResponse(run.lanes[lane])]),
      ),
      note: '스캔은 조건검색(관찰) 전용입니다. 주문을 생성하지 않습니다.',
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'BOTTOM_HUNTER_SCAN_FAILED', message: (error as Error).message });
  }
});

function summarizeForResponse(summary: LaneSummary | undefined | null) {
  if (!summary) return null;
  return {
    lane: summary.lane,
    data_status: summary.data_status,
    data_status_detail: summary.data_status_detail,
    universe_count: summary.universe_count,
    evaluated_count: summary.evaluated_count,
    missing_data_count: summary.missing_data_count,
    state_counts: summary.state_counts,
    duration_ms: summary.duration_ms,
    scanned_at_kst: summary.scanned_at_kst,
    scan_failures: summary.scan_failures?.slice(0, 10) ?? [],
  };
}


// ───────────────────── ULTIMATE 2.0: 신호 원장·성과·보고서·스케줄러 API ─────────────────────

const DAY_MS = 24 * 3600 * 1000;
const CYCLE_MODES: CycleMode[] = ['scan', 'evaluate', 'report', 'full'];

async function loadLedgerState() {
  const stateDir = resolveStateDir();
  const paths = ledgerPaths(stateDir);
  const [signals, evaluations, events, deliveries, reports] = await Promise.all([
    readJsonl<SignalRecord>(paths.signals),
    readJsonl<EvaluationRecord>(paths.evaluations),
    readJsonl<SignalEventRecord>(paths.events),
    readJsonl<DeliveryRecord>(paths.deliveries),
    readJsonl<ReportRecord>(paths.reports),
  ]);
  return {
    stateDir,
    signals,
    evaluations,
    events,
    deliveries,
    reports,
    corrupt: {
      signals: signals.corruptLines,
      evaluations: evaluations.corruptLines,
      events: events.corruptLines,
      deliveries: deliveries.corruptLines,
      reports: reports.corruptLines,
    },
  };
}

bottomHunterRouter.get('/signals', async (req, res) => {
  const lanes = parseLanes(req.query.lane);
  if (!lanes) return void res.status(400).json({ ok: false, error: 'INVALID_LANE', message: 'lane 값이 올바르지 않습니다.' });
  const limit = parseLimit(req.query.limit, 100, 300);
  const sinceDays = Number(req.query.sinceDays);
  try {
    const since = Number.isFinite(sinceDays) && sinceDays > 0 ? Date.now() - sinceDays * DAY_MS : undefined;
    const { signals, total } = await readSignalViews({ lanes, limit, since });
    res.json({
      ok: true,
      total,
      limit,
      signals,
      executionAuthority: 'NONE',
      note: '신호 원장(signals.jsonl + deliveries.jsonl + evaluations.jsonl)에서 재현한 기록입니다. 발송 실패 신호도 모집단에 포함됩니다.',
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'BOTTOM_HUNTER_SIGNALS_FAILED', message: (error as Error).message });
  }
});

bottomHunterRouter.get('/deliveries', async (req, res) => {
  const lanes = parseLanes(req.query.lane);
  if (!lanes) return void res.status(400).json({ ok: false, error: 'INVALID_LANE', message: 'lane 값이 올바르지 않습니다.' });
  const limit = parseLimit(req.query.limit, 100, 500);
  const kindFilter = req.query.kind ? String(req.query.kind).trim().toUpperCase() : null;
  const allowedKinds = new Set(['SIGNAL', 'INVALIDATED', 'EXPIRED', 'DAILY_REPORT']);
  if (kindFilter && !allowedKinds.has(kindFilter)) {
    return void res.status(400).json({ ok: false, error: 'INVALID_KIND', message: 'kind 는 SIGNAL, INVALIDATED, EXPIRED, DAILY_REPORT 중 하나여야 합니다.' });
  }
  try {
    const stateDir = resolveStateDir();
    const all = await readJsonl<DeliveryRecord>(ledgerPaths(stateDir).deliveries);
    const rows = all.records
      .filter((d) => lanes.includes(d.market) && (!kindFilter || d.kind === kindFilter))
      .sort((a, b) => b.attempted_at - a.attempted_at);
    const countsByStatus: Record<string, number> = {};
    for (const row of rows) countsByStatus[row.status] = (countsByStatus[row.status] ?? 0) + 1;
    res.json({
      ok: true,
      total: rows.length,
      countsByStatus,
      corruptLines: all.corruptLines,
      deliveries: rows.slice(0, limit),
      executionAuthority: 'NONE',
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'BOTTOM_HUNTER_DELIVERIES_FAILED', message: (error as Error).message });
  }
});

bottomHunterRouter.get('/performance', async (req, res) => {
  const lanes = parseLanes(req.query.lane);
  if (!lanes) return void res.status(400).json({ ok: false, error: 'INVALID_LANE', message: 'lane 값이 올바르지 않습니다.' });
  try {
    const now = Date.now();
    const bundle = await loadLedgerState();
    const signals = bundle.signals.records;
    const events = bundle.events.records;
    const latestEval = latestEvaluations(bundle.evaluations.records);
    const windows: Array<{ key: string; label: string; from: number | null }> = [
      { key: 'd1', label: '최근 1일', from: now - 1 * DAY_MS },
      { key: 'd3', label: '최근 3일', from: now - 3 * DAY_MS },
      { key: 'd7', label: '최근 7일', from: now - 7 * DAY_MS },
      { key: 'd14', label: '최근 14일', from: now - 14 * DAY_MS },
      { key: 'd30', label: '최근 30일', from: now - 30 * DAY_MS },
      { key: 'all', label: '전체 누적', from: null },
    ];
    const out: Record<string, any> = {};
    for (const w of windows) {
      const perLane: Record<string, any> = {};
      for (const lane of lanes) {
        const perf = summarizePerformance(signals, latestEval, { label: w.label, from: w.from, market: lane });
        const early = summarizePerformance(signals, latestEval, { label: 'EARLY', from: w.from, market: lane, signalType: 'EARLY' });
        const confirm = summarizePerformance(signals, latestEval, { label: 'CONFIRM', from: w.from, market: lane, signalType: 'CONFIRM' });
        const timeframes = [...new Set(signals.filter((s) => s.market === lane).map((s) => s.reference_timeframe))];
        perLane[lane] = {
          performance: perf,
          early,
          confirm,
          byTimeframe: timeframes.map((tf) => summarizePerformance(signals, latestEval, { label: tf, from: w.from, market: lane, timeframe: tf })),
          conversions: summarizeConversions(signals, events, { from: w.from, market: lane }),
        };
      }
      out[w.key] = { label: w.label, from: w.from, lanes: perLane };
    }
    res.json({
      ok: true,
      generatedAt: now,
      generatedAtKst: new Date(now + 9 * 3600 * 1000).toISOString().replace('Z', '+09:00'),
      targetConfigStatus: TARGET_CONFIG_STATUS,
      targetHitNote: TARGET_HIT_NOTE,
      windows: out,
      corruptLines: bundle.corrupt,
      note: '적중률 = 방향 일치 성공/(성공+실패). 진행중·기간미도래·데이터결측·상장폐지·방향미확정은 분모에서 제외하지 않고 별도 표시. 수익성 아님(수수료·세금·스프레드·슬리피지·펀딩 미반영).',
      executionAuthority: 'NONE',
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'BOTTOM_HUNTER_PERFORMANCE_FAILED', message: (error as Error).message });
  }
});

bottomHunterRouter.get('/reports', async (req, res) => {
  const lanes = parseLanes(req.query.lane);
  if (!lanes) return void res.status(400).json({ ok: false, error: 'INVALID_LANE', message: 'lane 값이 올바르지 않습니다.' });
  const limit = parseLimit(req.query.limit, 50, 200);
  try {
    const now = Date.now();
    const stateDir = resolveStateDir();
    const reports = await readJsonl<ReportRecord>(ledgerPaths(stateDir).reports);
    const rows = reports.records
      .filter((r) => lanes.includes(r.market))
      .sort((a, b) => b.generated_at - a.generated_at);
    const lastSentByLane: Record<string, { report_id: string; report_date: string; generated_at: number; message_id: number | null } | null> = {};
    const dueByLane: Record<string, string | null> = {};
    const timezoneByLane: Record<string, string> = {};
    for (const lane of lanes) {
      const sent = rows.find((r) => r.market === lane && (r.status === 'DELIVERED' || r.status === 'OUTCOME_UNCONFIRMED'));
      lastSentByLane[lane] = sent
        ? { report_id: sent.report_id, report_date: sent.report_date, generated_at: sent.generated_at, message_id: sent.message_id }
        : null;
      dueByLane[lane] = dueReportDate(lane, now);
      timezoneByLane[lane] = marketTimezone(lane);
    }
    res.json({
      ok: true,
      total: rows.length,
      corruptLines: reports.corruptLines,
      timezoneByLane,
      dueReportDateByLane: dueByLane,
      lastSentByLane,
      reports: rows.slice(0, limit),
      executionAuthority: 'NONE',
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'BOTTOM_HUNTER_REPORTS_FAILED', message: (error as Error).message });
  }
});

bottomHunterRouter.get('/reports/preview', async (req, res) => {
  const lanes = parseLanes(req.query.lane);
  if (!lanes) return void res.status(400).json({ ok: false, error: 'INVALID_LANE', message: 'lane 값이 올바르지 않습니다.' });
  if (lanes.length !== 1) return void res.status(400).json({ ok: false, error: 'LANE_REQUIRED', message: 'reports/preview 는 lane 하나를 지정해야 합니다.' });
  const lane = lanes[0];
  const now = Date.now();
  const dateRaw = req.query.date ? String(req.query.date).trim() : null;
  if (dateRaw && !/^\d{4}-\d{2}-\d{2}$/u.test(dateRaw)) {
    return void res.status(400).json({ ok: false, error: 'INVALID_DATE', message: 'date 는 YYYY-MM-DD 형식이어야 합니다.' });
  }
  const reportDate = dateRaw ?? dueReportDate(lane, now) ?? dateKeyFor(lane, now);
  try {
    const { text, reportId } = await buildDailyReportText({ lane, reportDate, now, stateDir: resolveStateDir() });
    res.json({
      ok: true,
      lane,
      reportDate,
      reportId,
      timezone: marketTimezone(lane),
      text,
      executionAuthority: 'NONE',
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'BOTTOM_HUNTER_REPORT_PREVIEW_FAILED', message: (error as Error).message });
  }
});

bottomHunterRouter.post('/reports/send', async (req, res) => {
  const body = (req.body ?? {}) as { lane?: string; reportDate?: string; dryRun?: boolean; force?: boolean; confirm?: boolean };
  const requested = body.lane;
  let lanes: LaneId[];
  if (requested === undefined || requested === null || requested === '' || String(requested).toUpperCase() === 'ALL') {
    lanes = [...LANE_IDS];
  } else if (isLane(String(requested).toUpperCase())) {
    lanes = [String(requested).toUpperCase() as LaneId];
  } else {
    return void res.status(400).json({ ok: false, error: 'INVALID_LANE', message: 'lane 은 KR, US, SPOT, FUTURES, ALL 중 하나여야 합니다.' });
  }
  const dryRun = body.dryRun !== false;
  if (!dryRun && body.confirm !== true) {
    return void res.status(400).json({ ok: false, error: 'CONFIRM_REQUIRED', message: '실제 발송은 confirm: true 가 필요합니다. 미리보기는 dryRun: true 를 사용하세요.' });
  }
  if (body.reportDate && !/^\d{4}-\d{2}-\d{2}$/u.test(String(body.reportDate))) {
    return void res.status(400).json({ ok: false, error: 'INVALID_DATE', message: 'reportDate 는 YYYY-MM-DD 형식이어야 합니다.' });
  }
  try {
    const now = Date.now();
    const results = [];
    for (const lane of lanes) {
      results.push(await sendDailyReport(lane, {
        now,
        dryRun,
        reportDate: body.reportDate,
        force: body.force === true,
      }));
    }
    res.json({
      ok: true,
      dryRun,
      telegramSendingEnabled: telegramSendingEnabled(),
      results: results.map((r) => ({ ...r, text: dryRun ? r.text : undefined })),
      executionAuthority: 'NONE',
      note: 'dry-run 은 렌더링만 수행하며 발송 성공으로 기록하지 않습니다.',
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'BOTTOM_HUNTER_REPORT_SEND_FAILED', message: (error as Error).message });
  }
});

bottomHunterRouter.post('/cycle', async (req, res) => {
  const body = (req.body ?? {}) as {
    mode?: string; lane?: string; dryRun?: boolean; reportDate?: string; forceReport?: boolean;
    confirm?: boolean; forceUnlock?: boolean; symbolLimit?: number;
  };
  const mode = body.mode ? (String(body.mode).trim().toLowerCase() as CycleMode) : 'full';
  if (!CYCLE_MODES.includes(mode)) {
    return void res.status(400).json({ ok: false, error: 'INVALID_MODE', message: 'mode 는 scan, evaluate, report, full 중 하나여야 합니다.' });
  }
  const requested = body.lane;
  let lanes: LaneId[];
  if (requested === undefined || requested === null || requested === '' || String(requested).toUpperCase() === 'ALL') {
    lanes = [...LANE_IDS];
  } else if (isLane(String(requested).toUpperCase())) {
    lanes = [String(requested).toUpperCase() as LaneId];
  } else {
    return void res.status(400).json({ ok: false, error: 'INVALID_LANE', message: 'lane 은 KR, US, SPOT, FUTURES, ALL 중 하나여야 합니다.' });
  }
  const dryRun = body.dryRun !== false;
  if (!dryRun && body.confirm !== true) {
    return void res.status(400).json({ ok: false, error: 'CONFIRM_REQUIRED', message: '실제 발송을 포함한 사이클은 confirm: true 가 필요합니다.' });
  }
  try {
    const result = await runBottomHunterCycle({
      mode,
      lanes,
      dryRun,
      reportDate: body.reportDate,
      forceReport: body.forceReport === true,
      forceUnlock: body.forceUnlock === true,
      maxSymbolsPerLane: Number.isFinite(Number(body.symbolLimit)) && Number(body.symbolLimit) > 0 ? Math.floor(Number(body.symbolLimit)) : undefined,
    });
    res.json({
      ok: true,
      executionAuthority: 'NONE',
      dryRun,
      runId: result.runId,
      status: result.status,
      startedAtKst: result.startedAtKst,
      finishedAt: result.finishedAt,
      lanes: result.lanes,
      scannedLanes: result.scannedLanes,
      newSignals: result.newSignals.map((s) => ({ signal_id: s.signal_id, market: s.market, symbol: s.symbol, signal_type: s.signal_type, score: s.score })),
      deliveries: result.deliveries,
      exitEvents: result.exitEvents,
      evaluations: result.evaluations,
      reports: result.reports,
      errors: result.errors,
      lock: result.lock,
      record: result.record,
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'BOTTOM_HUNTER_CYCLE_FAILED', message: (error as Error).message });
  }
});

bottomHunterRouter.get('/scheduler', async (req, res) => {
  const lanes = parseLanes(req.query.lane);
  if (!lanes) return void res.status(400).json({ ok: false, error: 'INVALID_LANE', message: 'lane 값이 올바르지 않습니다.' });
  const limit = parseLimit(req.query.limit, 20, 100);
  try {
    const now = Date.now();
    const stateDir = resolveStateDir();
    const [state, lock, runs] = await Promise.all([
      readSchedulerState(stateDir),
      readCycleLock(stateDir),
      readSchedulerRuns(stateDir, limit),
    ]);
    res.json({
      ok: true,
      now,
      state,
      lock,
      locked: lock !== null,
      runs: runs.runs,
      corruptLines: runs.corruptLines,
      sessions: Object.fromEntries(lanes.map((lane) => [lane, laneSessionInfo(lane, now)])),
      executionAuthority: 'NONE',
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'BOTTOM_HUNTER_SCHEDULER_FAILED', message: (error as Error).message });
  }
});

bottomHunterRouter.get('/telegram', async (req, res) => {
  const lanes = parseLanes(req.query.lane);
  if (!lanes) return void res.status(400).json({ ok: false, error: 'INVALID_LANE', message: 'lane 값이 올바르지 않습니다.' });
  try {
    const now = Date.now();
    const stateDir = resolveStateDir();
    const deliveries = await readJsonl<DeliveryRecord>(ledgerPaths(stateDir).deliveries);
    const rooms = Object.fromEntries(lanes.map((lane) => [lane, laneRoomStatus(lane)]));
    const todayByLane: Record<string, Record<string, number>> = {};
    const todayRangeByLane: Record<string, { date: string; start: number; end: number } | null> = {};
    for (const lane of lanes) {
      const date = dateKeyFor(lane, now);
      const range = dayRangeFor(lane, date);
      todayRangeByLane[lane] = range ? { date, ...range } : null;
      const counts: Record<string, number> = {};
      if (range) {
        for (const d of deliveries.records) {
          if (d.market !== lane) continue;
          if (d.attempted_at < range.start || d.attempted_at >= range.end) continue;
          counts[d.status] = (counts[d.status] ?? 0) + 1;
        }
      }
      todayByLane[lane] = counts;
    }
    const recent = deliveries.records
      .filter((d) => lanes.includes(d.market))
      .sort((a, b) => b.attempted_at - a.attempted_at)
      .slice(0, 20);
    res.json({
      ok: true,
      sendingEnabled: telegramSendingEnabled(),
      watchSendingEnabled: watchSendingEnabled(),
      rooms,
      todayByLane,
      todayRangeByLane,
      recent,
      corruptLines: deliveries.corruptLines,
      executionAuthority: 'NONE',
      note: 'chat_id 원문은 응답에 포함하지 않습니다(설정 여부·격리 검증만 노출).',
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'BOTTOM_HUNTER_TELEGRAM_FAILED', message: (error as Error).message });
  }
});

bottomHunterRouter.get('/overview', async (req, res) => {
  const lanes = parseLanes(req.query.lane);
  if (!lanes) return void res.status(400).json({ ok: false, error: 'INVALID_LANE', message: 'lane 값이 올바르지 않습니다.' });
  try {
    const now = Date.now();
    const bundle = await loadLedgerState();
    const signals = bundle.signals.records;
    const events = bundle.events.records;
    const latestEval = latestEvaluations(bundle.evaluations.records);
    const [schedulerState, runs, lock] = await Promise.all([
      readSchedulerState(bundle.stateDir),
      readSchedulerRuns(bundle.stateDir, 5),
      readCycleLock(bundle.stateDir),
    ]);
    const perLane: Record<string, any> = {};
    for (const lane of lanes) {
      const date = dateKeyFor(lane, now);
      const range = dayRangeFor(lane, date);
      const daySignals = range
        ? signals.filter((s) => s.market === lane && s.emitted_at >= range.start && s.emitted_at < range.end)
        : [];
      const todayCounts: Record<string, number> = { EARLY: 0, CONFIRM: 0, WATCH: 0, total: daySignals.length };
      for (const s of daySignals) todayCounts[s.signal_type] = (todayCounts[s.signal_type] ?? 0) + 1;

      const laneEval = [...latestEval.values()].filter((e) => e.market === lane);
      const evalCounts: Record<string, number> = {};
      for (const e of laneEval) evalCounts[e.status] = (evalCounts[e.status] ?? 0) + 1;
      const pending = (evalCounts.NOT_DUE ?? 0) + (evalCounts.IN_PROGRESS ?? 0);
      const dataMissing = (evalCounts.DATA_MISSING ?? 0) + (evalCounts.DELISTED ?? 0);

      const perf7 = summarizePerformance(signals, latestEval, { label: '최근 7일', from: now - 7 * DAY_MS, market: lane });
      const perf30 = summarizePerformance(signals, latestEval, { label: '최근 30일', from: now - 30 * DAY_MS, market: lane });
      const perfAll = summarizePerformance(signals, latestEval, { label: '전체 누적', from: null, market: lane });
      const earlyAll = summarizePerformance(signals, latestEval, { label: 'EARLY', from: null, market: lane, signalType: 'EARLY' });
      const confirmAll = summarizePerformance(signals, latestEval, { label: 'CONFIRM', from: null, market: lane, signalType: 'CONFIRM' });
      const conversions = summarizeConversions(signals, events, { market: lane });

      const laneReports = bundle.reports.records
        .filter((r) => r.market === lane && (r.status === 'DELIVERED' || r.status === 'OUTCOME_UNCONFIRMED'))
        .sort((a, b) => b.generated_at - a.generated_at);
      const lastReport = laneReports[0] ?? null;
      const dayDeliveries = range
        ? bundle.deliveries.records.filter((d) => d.market === lane && d.attempted_at >= range.start && d.attempted_at < range.end)
        : [];
      const deliveryCounts: Record<string, number> = {};
      for (const d of dayDeliveries) deliveryCounts[d.status] = (deliveryCounts[d.status] ?? 0) + 1;

      const latest = await readLaneLatest(lane, bundle.stateDir);
      const summary = latest?.summary ?? null;

      perLane[lane] = {
        timezone: marketTimezone(lane),
        date,
        room: laneRoomStatus(lane),
        session: laneSessionInfo(lane, now),
        todaySignals: todayCounts,
        totalSignals: signals.filter((s) => s.market === lane).length,
        unknownSymbols: summary ? summary.unknown.symbols_with_unknown_group : null,
        unknownGroupRate: summary ? summary.unknown.group_unknown_rate : null,
        lastScanAt: summary ? summary.scanned_at : null,
        lastScanAtKst: summary ? summary.scanned_at_kst : null,
        dataStatus: summary ? summary.data_status : null,
        evalCounts: {
          evaluated: evalCounts.EVALUATED ?? 0,
          pending,
          dataMissing,
          total: laneEval.length,
        },
        performance: { d7: perf7, d30: perf30, all: perfAll, early: earlyAll, confirm: confirmAll },
        conversions,
        todayDeliveries: deliveryCounts,
        lastReportSentAt: lastReport ? lastReport.generated_at : null,
        lastReportSentAtKst: lastReport ? lastReport.generated_at_kst : null,
        lastReportId: lastReport ? lastReport.report_id : null,
      };
    }
    res.json({
      ok: true,
      generatedAt: now,
      executionAuthority: 'NONE',
      telegram: { sendingEnabled: telegramSendingEnabled(), watchSendingEnabled: watchSendingEnabled() },
      scheduler: {
        state: schedulerState,
        lock,
        locked: lock !== null,
        runs: runs.runs,
        corruptLines: runs.corruptLines,
      },
      targetConfigStatus: TARGET_CONFIG_STATUS,
      targetHitNote: TARGET_HIT_NOTE,
      lanes: perLane,
      corrupt: bundle.corrupt,
      recentDeliveries: bundle.deliveries.records
        .filter((d) => lanes.includes(d.market))
        .sort((a, b) => b.attempted_at - a.attempted_at)
        .slice(0, 20),
      note: '모든 값은 원본 신호·발송·평가·보고서 원장에서 재현한 것입니다. 0으로 위장하지 않으며 데이터가 없으면 null/NOT_AVAILABLE 입니다.',
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'BOTTOM_HUNTER_OVERVIEW_FAILED', message: (error as Error).message });
  }
});
