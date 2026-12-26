/**
 * Bottom Hunter S1.0 — 읽기/스캔 라우터.
 *
 * 탐지 전용(조건검색)이며 주문·취소·출금 경로가 없다. 모든 응답에 executionAuthority='NONE'.
 * 마운트: routes/index.ts 에서 requireAuthenticated 이후 requireCapability('canAccessBasicInfo') 경계.
 */
import { Router } from 'express';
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
