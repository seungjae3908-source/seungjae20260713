import path from 'node:path';
import { readFile, open } from 'node:fs/promises';
import { Router, type RequestHandler } from 'express';
import { sanitizeResearchCenterOverview } from '../services/research-center-readonly-contract.service';
import { readMlRecords, latestRecord, type MlModelRecord } from '../research/ml-registry';
import { getAllLanePicks, getLanePicks, type PickLane } from '../services/market-picks.service';
import { readForwardObserverDesk } from '../services/forward-observer-desk.service';
import { readAiResearchDesk } from '../services/ai-research-desk.service';

const URL = 'http://127.0.0.1:18090/api/research/overview';
export const createResearchOverviewHandler = (read: typeof fetch = fetch): RequestHandler => async (_req, res) => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Vary', 'Authorization, Cookie');
  try {
    const upstream = await read(URL, { method: 'GET', headers: { Accept: 'application/json' }, signal: controller.signal });
    const payload = upstream.ok ? sanitizeResearchCenterOverview(await upstream.json()) : null;
    if (!payload) return void res.status(503).json({ error: 'RESEARCH_DASHBOARD_UNAVAILABLE', message: '연구 상태를 불러오지 못했습니다.' });
    // Shared research only: the sanitizer rejects private paths/credentials and
    // whitelists the evidence fields. No account, member, or order data is read.
    res.json(payload);
  } catch {
    res.status(503).json({ error: 'RESEARCH_DASHBOARD_UNAVAILABLE', message: '연구 상태를 불러오지 못했습니다.' });
  } finally {
    clearTimeout(timeout);
  }
};

/**
 * ML 모델 레지스트리 읽기 — append-only JSONL 의 마지막 상태만 보여준다.
 *
 * 이 응답은 "후보 순위 모델"의 검증 결과이며 거래 성과가 아니다. 표본·폴드가 모자란 항목은
 * verdict=INSUFFICIENT 그대로 나간다(0건/성공으로 위장하지 않는다).
 */
export function createMlModelsHandler(registryPath?: string): RequestHandler {
  return async (_req, res) => {
    const file = registryPath
      ?? process.env.ML_REGISTRY_PATH?.trim()
      ?? path.join(process.cwd(), 'data', 'ml', 'ml-models.jsonl');
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    const records = await readMlRecords(file);
    if (!records.length) {
      return void res.json({
        models: [],
        count: 0,
        registryPath: file,
        note: '아직 학습 기록이 없습니다. node scripts/ml-train.mjs 로 학습을 실행하면 여기에 쌓입니다.',
        updatedAt: new Date().toISOString(),
      });
    }
    const keys = new Map<string, MlModelRecord>();
    for (const record of records) {
      // 롱/숏은 서로 다른 모델이다 — 키에 방향을 넣지 않으면 숏이 롱을 덮어쓴다.
      const key = `${record.market}:${record.symbol}:${record.timeframe}:${record.direction ?? 'long'}`;
      const current = keys.get(key);
      if (!current || current.createdAt < record.createdAt) keys.set(key, record);
    }
    const models = [...keys.values()]
      .sort((a, b) => (b.pooledAuc ?? -1) - (a.pooledAuc ?? -1))
      .map((record) => ({
        id: record.id,
        market: record.market,
        direction: record.direction ?? 'long',
        symbol: record.symbol,
        timeframe: record.timeframe,
        createdAt: record.createdAt,
        samples: record.samples,
        folds: record.folds,
        pooledAuc: record.pooledAuc,
        worstFoldAuc: record.worstFoldAuc,
        liftTop10: record.pooledLiftTop10,
        baseRate: record.baseRate,
        verdict: record.verdict,
        reasons: record.reasons,
        topFeatures: record.featureNames,
        ensemble: record.ensemble ?? null,
        calibration: record.calibration ?? null,
        backtest: record.backtest ?? null,
        disclaimer: record.disclaimer,
      }));
    const latestOverall = latestRecord(records, {});
    // 비용 반영 OOS 백테스트가 남은 모델 중 '기대값 최대 + 거래 30건 이상' — 화면 요약용.
    const withBacktest = models.filter((model) => model.backtest && model.backtest.trades >= 30);
    const bestBacktest = withBacktest
      .slice()
      .sort((a, b) => (b.backtest?.expectancyPct ?? -999) - (a.backtest?.expectancyPct ?? -999))[0] ?? null;
    return void res.json({
      models,
      count: models.length,
      registryPath: file,
      shadowReady: models.filter((model) => model.verdict === 'SHADOW_READY').length,
      rejected: models.filter((model) => model.verdict === 'REJECTED').length,
      insufficient: models.filter((model) => model.verdict === 'INSUFFICIENT').length,
      bestBacktest: bestBacktest ? {
        symbol: bestBacktest.symbol,
        direction: bestBacktest.direction ?? 'long',
        market: bestBacktest.market,
        timeframe: bestBacktest.timeframe,
        trades: bestBacktest.backtest?.trades ?? null,
        expectancyPct: bestBacktest.backtest?.expectancyPct ?? null,
        winRate: bestBacktest.backtest?.winRate ?? null,
        profitFactor: bestBacktest.backtest?.profitFactor ?? null,
        maxDrawdownPct: bestBacktest.backtest?.maxDrawdownPct ?? null,
        verdict: bestBacktest.backtest?.verdict ?? null,
        costApproved: bestBacktest.backtest?.costApproved ?? false,
      } : null,
      withBacktest: withBacktest.length,
      // '검증통과'는 순위 모델 품질이지 수익 증명이 아니다. 백테스트 판정을 따로 센다.
      observationOnly: models.filter((model) => model.backtest?.verdict === 'OBSERVATION_ONLY').length,
      noEdge: models.filter((model) => model.backtest?.verdict === 'NO_EDGE').length,
      costDominated: models.filter((model) => model.backtest?.verdict === 'COST_DOMINATED').length,
      profitableProven: 0,
      totalRecords: records.length,
      latestAt: latestOverall?.createdAt ?? null,
      updatedAt: new Date().toISOString(),
    });
  };
}

/**
 * 4시장 매수 근거 후보 — 화면(분석실)과 텔레그램이 같은 계산을 쓴다.
 * GET /api/research/picks?lane=KR|US|SPOT|FUTURES (없으면 4시장 전부)
 */
export const createMarketPicksHandler: RequestHandler = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  const lane = String(req.query.lane ?? '').toUpperCase();
  const limit = Math.min(5, Math.max(1, Number(req.query.limit ?? 3) || 3));
  try {
    if (['KR', 'US', 'SPOT', 'FUTURES'].includes(lane)) {
      const picks = await getLanePicks(lane as PickLane, limit);
      return void res.json({ generatedAt: new Date().toISOString(), ...picks });
    }
    const lanes = await getAllLanePicks(limit);
    return void res.json({ generatedAt: new Date().toISOString(), lanes });
  } catch {
    return void res.status(503).json({ error: 'PICKS_UNAVAILABLE', message: '후보를 계산하지 못했습니다.' });
  }
};

/**
 * 오늘의 ML 관측 후보 — ml-score 가 만든 파일을 그대로 읽는다.
 * 모델이 없거나 캔들이 부족하면 0건과 사유를 돌려준다(후보를 지어내지 않는다).
 */
export function createMlCandidatesHandler(candidatesDir?: string): RequestHandler {
  return async (req, res) => {
    const lane = String(req.query.lane ?? 'US').toUpperCase();
    if (!['KR', 'US', 'SPOT', 'FUTURES'].includes(lane)) {
      return void res.status(400).json({ error: 'INVALID_LANE', message: 'lane 은 KR/US/SPOT/FUTURES 중 하나입니다.' });
    }
    const dir = candidatesDir ?? process.env.ML_CANDIDATES_DIR?.trim() ?? path.join(process.cwd(), 'data', 'ml');
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    try {
      const body = await readFile(path.join(dir, `candidates-${lane}.json`), 'utf8');
      const payload = JSON.parse(body) as Record<string, unknown>;
      return void res.json({ ...payload, stale: false });
    } catch {
      return void res.json({
        lane,
        generatedAt: null,
        candidates: [],
        avoided: [],
        ranked: [],
        note: '아직 후보 산출 기록이 없습니다. ML 재학습·채점이 실행되면 여기에 쌓입니다.',
      });
    }
  };
}

/**
 * 관측 원장 요약 — 10분 틱이 남긴 ledger.jsonl / ledger-summary.json 을 그대로 읽는다.
 * 실주문 없음. 결산 전에는 승률/기대값을 null 로 둔다(0으로 위장 금지).
 */
export function createMlLedgerHandler(dataDir?: string): RequestHandler {
  return async (_req, res) => {
    const dir = dataDir ?? process.env.ML_LEDGER_DIR?.trim() ?? path.join(process.cwd(), 'data', 'ml');
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    try {
      const raw = await readFile(path.join(dir, 'ledger-summary.json'), 'utf8');
      const summary = JSON.parse(raw) as Record<string, unknown>;
      return void res.json({ ...summary, source: 'ledger-summary.json', note: '관측 기록입니다. 주문 지시가 아닙니다.' });
    } catch {
      return void res.json({
        generatedAt: null,
        totalEntries: 0,
        open: 0,
        pending: 0,
        closed: 0,
        markets: {},
        note: '아직 관측 원장 기록이 없습니다. 10분 틱이 실행되면 여기에 쌓입니다.',
      });
    }
  };
}

/**
 * 횡단면 랭킹·메타 필터 검증 결과 — 파일로 저장된 관측값을 그대로 읽는다.
 * 없으면 0건과 사유를 돌려준다(지어내지 않는다).
 */
export function createMlValidationHandler(fileName: string, dataDir?: string): RequestHandler {
  return async (_req, res) => {
    const dir = dataDir ?? process.env.ML_CANDIDATES_DIR?.trim() ?? path.join(process.cwd(), 'data', 'ml');
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    try {
      const raw = await readFile(path.join(dir, fileName), 'utf8');
      return void res.json({ ...JSON.parse(raw) as Record<string, unknown>, stale: false });
    } catch {
      return void res.json({
        generatedAt: null,
        verdict: 'INSUFFICIENT',
        reasons: ['아직 검증 기록이 없습니다. 횡단면·메타 검증 타이머가 실행되면 쌓입니다.'],
      });
    }
  };
}

const router = Router();
/**
 * 13인 연구위원회 최신 토론 — 스캐너 노이즈 필터가 기록한 committee.jsonl의 마지막 항목만 읽는다.
 * 실제 스캔 결과(의견 13건·반박·합의)만 반환하며 주문·수익 예측이 아니다.
 */
export function createCommitteeLatestHandler(dataDir?: string): RequestHandler {
  return async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    const dir = dataDir ?? process.env.SIGNAL_LEARNING_DIR?.trim() ?? '/opt/stock-app/data/ml/signal-shadow';
    try {
      // 파일이 커져도 마지막 512KB만 읽어 응답이 느려지지 않게 한다.
      const file = path.join(dir, 'committee.jsonl');
      let text: string;
      try {
        const handle = await open(file, 'r');
        try {
          const stat = await handle.stat();
          const length = Math.min(524_288, stat.size);
          const buffer = Buffer.alloc(length);
          await handle.read(buffer, 0, length, stat.size - length);
          text = buffer.toString('utf8');
          if (stat.size > length) text = text.slice(text.indexOf('\n') + 1);
        } finally {
          await handle.close();
        }
      } catch {
        text = await readFile(file, 'utf8');
      }
      const lines = text.split('\n').filter(Boolean).slice(-40).reverse();
      const entries: unknown[] = [];
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          entries.push(parsed);
          if (entries.length >= 12) break;
        } catch { /* 깨진 줄은 건너뛴다 */ }
      }
      return void res.json({
        ok: true,
        count: entries.length,
        entries,
        note: '13인 규칙 기반 연구위원회가 스캐너 후보에 대해 남긴 최신 의견·반박입니다. 주문 지시·수익 보장 아님.',
        updatedAt: new Date().toISOString(),
      });
    } catch {
      return void res.json({ ok: true, count: 0, entries: [], note: '아직 위원회 기록이 없습니다.', updatedAt: new Date().toISOString() });
    }
  };
}

/**
 * 관찰 데스크: 전진 관찰 사이클이 남긴 산출물(summary/admission-policy/state)만 읽는다.
 * 읽을 수 없으면 503으로 실패를 알린다 — 빈 0건 성공처럼 보이지 않는다.
 */
export function createForwardObserverDeskHandler(stateDir?: string): RequestHandler {
  return async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.setHeader('Vary', 'Authorization, Cookie');
    const dir = stateDir ?? process.env.FORWARD_OBSERVER_STATE_DIR?.trim() ?? undefined;
    const payload = await readForwardObserverDesk(dir ? { stateDir: dir } : {});
    if (!payload) {
      return void res.status(503).json({
        ok: false,
        reason: 'FORWARD_OBSERVER_DESK_UNAVAILABLE',
        message: '관찰 기록을 불러오지 못했습니다.',
      });
    }
    res.json(payload);
  };
}

/**
 * AI 데스크: AI 연구소가 남긴 기록(무료 AI 게이트·유튜브 조사·ML 레지스트리·연구 코디네이터)만 읽는다.
 * 읽을 수 있는 기록이 하나도 없으면 0건 성공처럼 보이지 않게 503으로 알린다.
 */
export function createAiResearchDeskHandler(input: { stateRoot?: string; mlRegistryPath?: string } = {}): RequestHandler {
  return async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.setHeader('Vary', 'Authorization, Cookie');
    const stateRoot = input.stateRoot ?? process.env.RESEARCH_PRODUCTION_STATE_ROOT?.trim() ?? undefined;
    const mlRegistryPath = input.mlRegistryPath ?? process.env.ML_MODELS_REGISTRY_PATH?.trim() ?? undefined;
    const payload = await readAiResearchDesk({
      ...(stateRoot ? { stateRoot } : {}),
      ...(mlRegistryPath ? { mlRegistryPath } : {}),
    });
    const anyRecord = payload.machineLearning.records > 0
      || payload.freeAi.providers.length > 0
      || payload.indicatorLab !== null
      || payload.groqResearch !== null
      || payload.youtube !== null
      || payload.quantResearch.coordinatorStatus !== null
      || payload.quantResearch.factoryStatus !== null;
    if (!anyRecord) {
      return void res.status(503).json({
        ok: false,
        reason: 'AI_RESEARCH_DESK_UNAVAILABLE',
        message: 'AI 연구 기록을 불러오지 못했습니다.',
      });
    }
    res.json(payload);
  };
}

router.get('/forward-observer/desk', createForwardObserverDeskHandler());
router.get('/ai-research/desk', createAiResearchDeskHandler());
router.get('/committee/latest', createCommitteeLatestHandler());
router.get('/overview', createResearchOverviewHandler());
router.get('/ml/models', createMlModelsHandler());
router.get('/picks', createMarketPicksHandler);
router.get('/ml/candidates', createMlCandidatesHandler());
router.get('/ml/ledger', createMlLedgerHandler());
router.get('/ml/cross-section', createMlValidationHandler('cross-section-US-1D-top1.json'));
router.get('/ml/meta-filter', createMlValidationHandler('meta-filter-US-1D.json'));
router.get('/ml/pbo', createMlValidationHandler('cross-section-US-1D-sweep.json'));
router.get('/ml/event-study', createMlValidationHandler('event-study-KR-dedup.json'));
router.get('/ml/event-magnitude', createMlValidationHandler('event-study-KR-magnitude.json'));
router.get('/ml/event-study-us', createMlValidationHandler('event-study-US.json'));
router.get('/ml/promotion', createMlValidationHandler('promotion-report.json'));
router.get('/ml/paper', createMlValidationHandler('paper-summary.json'));
export default router;
