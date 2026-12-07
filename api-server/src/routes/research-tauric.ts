import { Router, type RequestHandler } from 'express';
import {
  TAURIC_RESEARCH_READONLY_VERSION,
  readTauricResearch,
  type TauricResearchReadback,
} from '../services/tauric-research-readonly.service';

type TauricReader = () => Promise<TauricResearchReadback>;

/**
 * GET 전용. 브라우저가 경로·쿼리를 넘길 수 없고, 서버가 아는 위치의 기록만 읽는다.
 * 실패해도 2xx 로 감싸되 `available:false` + `reason` 을 남긴다(0건으로 꾸미지 않는다).
 */
export const createResearchTauricHandler = (read: TauricReader = () => readTauricResearch()): RequestHandler => async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Vary', 'Authorization, Cookie');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  try {
    const payload = await read();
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

const router = Router();
router.get('/latest', createResearchTauricHandler());
router.all('/latest', (_req, res) => {
  res.setHeader('Allow', 'GET');
  res.status(405).json({ error: 'READ_ONLY', executionAuthority: 'NONE' });
});

export default router;
