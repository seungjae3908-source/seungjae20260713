/**
 * AI 교차검증 승인 (AI_CROSS_VERIFICATION_V1).
 *
 * 규칙(사용자 확정): Gemini 와 Groq 가 **둘 다 ADOPT** 일 때만 승인.
 * - 한쪽이라도 PILOT/REJECT, 응답 실패, 의견 불일치 → 보류(HELD)
 * - 규칙 게이트를 통과하지 못하면 AI를 호출하지 않는다.
 * - 무료 쿼터 보호를 위해 회원당 1시간에 1회만 실제 호출한다.
 * - 판정은 append-only 원장(JSONL)에 남긴다.
 * - 유료 폴백 없음(paidFallback:false).
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { Router } from 'express';

const router = Router();

const CONTRACT = 'AI_CROSS_VERIFICATION_V1';
const DOMAINS = new Set(['SIGNAL', 'STRATEGY', 'DISCLOSURE', 'CHART', 'NEWS', 'RISK', 'GRID']);
const VERDICTS = new Set(['ADOPT', 'PILOT', 'REJECT']);
const QUOTA_MS = 60 * 60 * 1000;
const quotas = new Map<string, number>();

const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const GROQ_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-20b';

type Verdict = 'ADOPT' | 'PILOT' | 'REJECT';
type ProviderResult = {
  provider: 'gemini' | 'groq';
  model: string;
  status: 'OK' | 'UNAVAILABLE';
  verdict: Verdict | null;
  reason: string | null;
  latencyMs: number;
  error?: string;
};

function ledgerPath() {
  return process.env.RESEARCH_LEDGER_PATH
    || path.resolve(process.cwd(), 'data/research-cross-verification/ledger.jsonl');
}

function prompt(claim: string, evidence: readonly string[], domain: string) {
  return [
    '너는 알고리즘 트레이딩 연구의 검토자다. 아래 주장과 근거만 보고 판정하라.',
    `분야: ${domain}`,
    `주장: ${claim}`,
    '근거:',
    ...evidence.map((row, index) => `${index + 1}) ${row}`),
    '',
    '판정 기준:',
    '- ADOPT: 근거가 주장을 직접 뒷받침하고, 비용/기간/시장이 명시되어 재현 가능하다.',
    '- PILOT: 방향은 타당하나 표본 부족, 비용 미반영, 재현 정보 부족 중 하나 이상이 있다.',
    '- REJECT: 근거가 주장을 뒷받침하지 못하거나 미래 정보 누출·생존편향·과최적화 위험이 있다.',
    '규칙: 근거에 없는 숫자를 만들어내지 말고, 모르면 PILOT 이하로 판정한다.',
    'JSON만 출력: {"verdict":"ADOPT|PILOT|REJECT","reason":"한국어 1~2문장","risks":["..."]}',
  ].join('\n');
}

function parseVerdict(raw: string): { verdict: Verdict | null; reason: string | null } {
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return { verdict: null, reason: null };
  try {
    const parsed = JSON.parse(match[0]) as { verdict?: unknown; reason?: unknown };
    const verdict = typeof parsed.verdict === 'string' && VERDICTS.has(parsed.verdict.toUpperCase())
      ? parsed.verdict.toUpperCase() as Verdict
      : null;
    const reason = typeof parsed.reason === 'string' ? parsed.reason.slice(0, 400) : null;
    return { verdict, reason };
  } catch {
    return { verdict: null, reason: null };
  }
}

async function callGemini(text: string): Promise<ProviderResult> {
  const startedAt = Date.now();
  const key = process.env.GEMINI_API_KEY;
  const base: ProviderResult = {
    provider: 'gemini', model: GEMINI_MODEL, status: 'UNAVAILABLE', verdict: null, reason: null, latencyMs: 0,
  };
  if (!key) return { ...base, error: 'GEMINI_KEY_MISSING', latencyMs: Date.now() - startedAt };
  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(key)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text }] }],
          generationConfig: { temperature: 0, maxOutputTokens: 400, responseMimeType: 'application/json' },
        }),
        signal: AbortSignal.timeout(25_000),
      },
    );
    if (!response.ok) return { ...base, error: `GEMINI_HTTP_${response.status}`, latencyMs: Date.now() - startedAt };
    const payload = await response.json() as any;
    const raw = payload?.candidates?.[0]?.content?.parts?.map((part: any) => part?.text ?? '').join('') ?? '';
    const parsed = parseVerdict(String(raw));
    return {
      ...base, status: parsed.verdict ? 'OK' : 'UNAVAILABLE', verdict: parsed.verdict,
      reason: parsed.reason, error: parsed.verdict ? undefined : 'GEMINI_UNPARSEABLE',
      latencyMs: Date.now() - startedAt,
    };
  } catch (error) {
    return { ...base, error: error instanceof Error ? error.message.split(':')[0]! : 'GEMINI_FAILED', latencyMs: Date.now() - startedAt };
  }
}

async function callGroq(text: string): Promise<ProviderResult> {
  const startedAt = Date.now();
  const key = process.env.GROQ_API_KEY;
  const base: ProviderResult = {
    provider: 'groq', model: GROQ_MODEL, status: 'UNAVAILABLE', verdict: null, reason: null, latencyMs: 0,
  };
  if (!key) return { ...base, error: 'GROQ_KEY_MISSING', latencyMs: Date.now() - startedAt };
  try {
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: GROQ_MODEL,
        temperature: 0,
        max_tokens: 700,
        messages: [
          { role: 'system', content: 'You are a strict quantitative research reviewer. Output JSON only.' },
          { role: 'user', content: text },
        ],
      }),
      signal: AbortSignal.timeout(25_000),
    });
    if (!response.ok) return { ...base, error: `GROQ_HTTP_${response.status}`, latencyMs: Date.now() - startedAt };
    const payload = await response.json() as any;
    const message = payload?.choices?.[0]?.message ?? {};
    const raw = String(message.content || message.reasoning || message.reasoning_content || '');
    const parsed = parseVerdict(raw);
    return {
      ...base, status: parsed.verdict ? 'OK' : 'UNAVAILABLE', verdict: parsed.verdict,
      reason: parsed.reason, error: parsed.verdict ? undefined : 'GROQ_UNPARSEABLE',
      latencyMs: Date.now() - startedAt,
    };
  } catch (error) {
    return { ...base, error: error instanceof Error ? error.message.split(':')[0]! : 'GROQ_FAILED', latencyMs: Date.now() - startedAt };
  }
}

router.post('/verify', async (req: any, res: any) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  try {
    const memberId = req.member?.id as string | undefined;
    if (!memberId) return res.status(401).json({ ok: false, error: 'LOGIN_REQUIRED' });

    const body = (req.body ?? {}) as Record<string, unknown>;
    const claim = typeof body.claim === 'string' ? body.claim.trim() : '';
    const domain = String(body.domain ?? 'SIGNAL').toUpperCase();
    const evidence = Array.isArray(body.evidence)
      ? body.evidence.filter((row): row is string => typeof row === 'string' && row.trim() !== '')
        .slice(0, 8).map((row) => row.trim().slice(0, 800))
      : [];

    const blockers: string[] = [];
    if (claim.length < 10) blockers.push('CLAIM_TOO_SHORT');
    if (evidence.length < 1) blockers.push('EVIDENCE_REQUIRED');
    if (!DOMAINS.has(domain)) blockers.push('DOMAIN_UNSUPPORTED');
    if (blockers.length) {
      return res.status(422).json({ ok: false, error: 'APPROVAL_GATE_FAILED', blockers, contract: CONTRACT });
    }

    const now = Date.now();
    const lastCall = quotas.get(memberId) ?? 0;
    if (now - lastCall < QUOTA_MS) {
      return res.status(429).json({
        ok: false, error: 'FREE_QUOTA_WAIT', retryAt: new Date(lastCall + QUOTA_MS).toISOString(), contract: CONTRACT,
      });
    }
    quotas.set(memberId, now);

    const text = prompt(claim, evidence, domain);
    const [gemini, groq] = await Promise.all([callGemini(text), callGroq(text)]);

    let decision: 'APPROVED' | 'HELD' | 'REJECTED' = 'HELD';
    let decisionReason = 'PAIR_NOT_BOTH_ADOPT';
    if (gemini.verdict === 'ADOPT' && groq.verdict === 'ADOPT') {
      decision = 'APPROVED';
      decisionReason = 'BOTH_ADOPT';
    } else if (gemini.verdict === 'REJECT' && groq.verdict === 'REJECT') {
      decision = 'REJECTED';
      decisionReason = 'BOTH_REJECT';
    } else if (gemini.verdict == null || groq.verdict == null) {
      decision = 'HELD';
      decisionReason = 'PROVIDER_UNAVAILABLE';
    } else if (gemini.verdict !== groq.verdict) {
      decision = 'HELD';
      decisionReason = 'PROVIDER_DISAGREEMENT';
    }

    const entry = {
      contract: CONTRACT,
      recordedAt: new Date().toISOString(),
      memberId,
      domain,
      claim,
      evidenceCount: evidence.length,
      decision,
      decisionReason,
      providers: [gemini, groq],
      paidFallback: false,
      orderSubmitted: false,
    };

    let ledgerAppended = false;
    let ledgerFile: string | null = null;
    try {
      const file = ledgerPath();
      await mkdir(path.dirname(file), { recursive: true });
      await appendFile(file, `${JSON.stringify(entry)}\n`, 'utf8');
      ledgerAppended = true;
      ledgerFile = file;
    } catch {
      ledgerAppended = false;
    }

    return res.json({ ok: true, ...entry, ledgerAppended, ledgerFile });
  } catch (error) {
    const code = error instanceof Error ? error.message.split(':')[0]! : 'APPROVAL_FAILED';
    return res.status(500).json({ ok: false, error: code });
  }
});

router.get('/ledger', async (req: any, res: any) => {
  if (!req.member?.id) return res.status(401).json({ ok: false, error: 'LOGIN_REQUIRED' });
  const limit = Math.min(50, Math.max(1, Number.parseInt(String(req.query.limit ?? '10'), 10) || 10));
  try {
    const raw = await readFile(ledgerPath(), 'utf8');
    const rows = raw.split('\n').filter((line) => line.trim() !== '').slice(-limit).reverse()
      .map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      })
      .filter((row) => row != null)
      .map((row: any) => ({
        recordedAt: row.recordedAt ?? null,
        domain: row.domain ?? null,
        claim: row.claim ?? null,
        decision: row.decision ?? null,
        decisionReason: row.decisionReason ?? null,
        gemini: row.providers?.[0]?.verdict ?? null,
        groq: row.providers?.[1]?.verdict ?? null,
      }));
    return res.json({ ok: true, items: rows, count: rows.length, contract: CONTRACT });
  } catch {
    return res.json({ ok: true, items: [], count: 0, contract: CONTRACT, note: 'LEDGER_EMPTY' });
  }
});

export default router;
