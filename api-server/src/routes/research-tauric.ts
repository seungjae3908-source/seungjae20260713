import { Router, type RequestHandler } from 'express';
import type { AuthenticatedRequest } from '../middleware/auth';
import {
  TAURIC_RESEARCH_READONLY_VERSION,
  readTauricResearch,
  type TauricResearchReadback,
} from '../services/tauric-research-readonly.service';
import {
  TAURIC_AGENT_JOB_VERSION,
  TauricAgentJobBusy,
  createTauricAgentJobs,
  type TauricAgentJobs,
} from '../services/tauric-agent-job.service';

type TauricReader = () => Promise<TauricResearchReadback>;

let sharedJobs: TauricAgentJobs | null = null;
function jobs(): TauricAgentJobs {
  if (!sharedJobs) sharedJobs = createTauricAgentJobs();
  return sharedJobs;
}

/** 사용자별 질문 폭주 방지(분당 6회). 엔진 호출은 무료 쿼터를 쓰므로 서버에서 먼저 막는다. */
const askBuckets = new Map<string, { count: number; resetAt: number }>();
function acceptAsk(userId: string, now = Date.now()): boolean {
  for (const [key, bucket] of askBuckets) if (bucket.resetAt <= now) askBuckets.delete(key);
  const bucket = askBuckets.get(userId);
  if (!bucket || bucket.resetAt <= now) {
    askBuckets.set(userId, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  bucket.count += 1;
  return bucket.count <= 6;
}

/**
 * 실행기록(JSONL) 읽기는 파일 크기에 따라 4초까지 걸린다(실측 12/13 /api/research/tauric/latest 4.4초).
 * 화면이 여러 번 불러도 같은 결과이므로 5초만 재사용하고 동시 요청은 한 번만 읽는다.
 * 실패는 캐시하지 않는다(값을 지어내지 않고 매번 다시 읽는다).
 */
const TAURIC_READBACK_CACHE_TTL_MS = 5_000;
let tauricReadbackCache: { at: number; payload: TauricResearchReadback } | null = null;
let tauricReadbackInFlight: Promise<TauricResearchReadback> | null = null;

const defaultTauricReader: TauricReader = () => readTauricResearch();

async function readTauricWithCache(read: TauricReader): Promise<TauricResearchReadback> {
  if (read !== defaultTauricReader) return read();
  const now = Date.now();
  if (tauricReadbackCache && now - tauricReadbackCache.at < TAURIC_READBACK_CACHE_TTL_MS) {
    return tauricReadbackCache.payload;
  }
  if (tauricReadbackInFlight) return tauricReadbackInFlight;
  const started = read().then((payload) => {
    tauricReadbackCache = { at: Date.now(), payload };
    return payload;
  });
  tauricReadbackInFlight = started;
  started.then(
    () => { tauricReadbackInFlight = null; },
    () => { tauricReadbackInFlight = null; },
  );
  return started;
}

/**
 * GET 전용 조회 + 질문 접수. 브라우저가 경로·쿼리를 넘길 수 없고, 서버가 아는 위치만 읽는다.
 * 실패해도 2xx 로 감싸되 `available:false` + `reason` 을 남긴다(0건으로 꾸미지 않는다).
 */
export const createResearchTauricHandler = (read: TauricReader = defaultTauricReader): RequestHandler => async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Vary', 'Authorization, Cookie');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  try {
    const payload = await readTauricWithCache(read);
    return void res.status(200).json(payload);
  } catch {
    return void res.status(200).json({
      schemaVersion: TAURIC_RESEARCH_READONLY_VERSION,
      available: false,
      reason: 'TAURIC_READBACK_FAILED',
      checkedAt: new Date().toISOString(),
      totalRuns: null,
      skippedLines: 0,
      runs: [],
      evidence: {
        isEvidence: false,
        label: 'EXTERNAL_RESEARCH_NOT_EVIDENCE',
        note: '외부 리서치 엔진의 의견입니다. 비용표·원장·paper forward 증거와 결속되지 않았습니다.',
      },
      authority: {
        executionAuthority: 'NONE',
        orderAllowed: false,
        numericPerformanceAuthority: false,
        paidFallback: false,
        researchProposalOnly: true,
      },
    });
  }
};

export function createResearchTauricRouter(agentJobs: TauricAgentJobs = jobs()): Router {
  const router = Router();

  router.get('/latest', createResearchTauricHandler());

  // 질문 접수 → 자식 프로세스로 격리 실행. 응답은 즉시 jobId.
  router.post('/ask', (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    const member = req.member;
    if (!member) return void res.status(401).json({ ok: false, code: 'LOGIN_REQUIRED' });
    const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
    const question = typeof body.question === 'string' ? body.question.trim() : '';
    if (!question) return void res.status(400).json({ ok: false, code: 'TAURIC_QUESTION_REQUIRED', message: '질문을 입력해 주세요.' });
    if (question.length > 500) return void res.status(400).json({ ok: false, code: 'TAURIC_QUESTION_TOO_LONG', message: '질문은 500자 이내로 입력해 주세요.' });
    if (!acceptAsk(member.id)) {
      return void res.status(429).json({ ok: false, code: 'TAURIC_RATE_LIMITED', message: '잠시 후 다시 시도해 주세요.' });
    }
    try {
      const job = agentJobs.start({ question, provider: 'gemini', userId: member.id });
      return void res.status(202).json({ ok: true, schemaVersion: TAURIC_AGENT_JOB_VERSION, job });
    } catch (error) {
      if (error instanceof TauricAgentJobBusy) {
        const status = error.code === 'TAURIC_RESEARCH_BUSY' || error.code === 'TAURIC_RESEARCH_ALREADY_RUNNING' ? 409 : 400;
        return void res.status(status).json({ ok: false, code: error.code, executionAuthority: 'NONE' });
      }
      return void res.status(500).json({ ok: false, code: 'TAURIC_START_FAILED', executionAuthority: 'NONE' });
    }
  });

  router.get('/job/:id', (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    const member = req.member;
    if (!member) return void res.status(401).json({ ok: false, code: 'LOGIN_REQUIRED' });
    const job = agentJobs.get(String(req.params.id ?? ''), member.id);
    // 소유자가 아니면 존재 여부도 알려주지 않는다.
    if (!job) return void res.status(404).json({ ok: false, code: 'TAURIC_JOB_NOT_FOUND' });
    return void res.status(200).json({ ok: true, job });
  });

  router.all('/latest', (_req, res) => {
    res.setHeader('Allow', 'GET');
    res.status(405).json({ error: 'READ_ONLY', executionAuthority: 'NONE' });
  });
  router.all('/ask', (_req, res) => {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ error: 'POST_ONLY', executionAuthority: 'NONE' });
  });

  return router;
}

const router = createResearchTauricRouter();
export default router;
