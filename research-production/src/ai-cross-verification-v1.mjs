// Independent cross verification between the two free research providers.
// An agreement is never treated as proof: conflicting opinions are recorded and
// block promotion. The ledger is append-only so no history is ever rewritten.
import { mkdir, open } from 'node:fs/promises';
import { dirname } from 'node:path';

export const CROSS_VERIFICATION_CONTRACT_V1 = 'AI_CROSS_VERIFICATION_V1';
const DECISIONS = Object.freeze(['ADOPT', 'PILOT', 'REJECT']);
const SECRET = /(?:sk-[A-Za-z0-9_-]{10,}|bearer\s+\S+|(?:api[_ -]?key|secret|password)\s*[:=]\s*\S+)/iu;

function normalizeClaim(value) {
  return String(value).normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

function readOpinion(opinion, name) {
  if (!opinion || typeof opinion !== 'object') throw new Error(`CROSS_VERIFICATION_${name}_MISSING`);
  if (opinion.status === 'FAILED') {
    return Object.freeze({
      status: 'FAILED',
      model: typeof opinion.model === 'string' ? opinion.model : '',
      decision: null,
      claims: Object.freeze([]),
      basis: Object.freeze([]),
      errorCode: typeof opinion.errorCode === 'string' ? opinion.errorCode.slice(0, 80) : 'UNKNOWN',
    });
  }
  if (opinion.status !== 'OK') throw new Error(`CROSS_VERIFICATION_${name}_STATUS_INVALID`);
  if (!DECISIONS.includes(opinion.decision)) throw new Error(`CROSS_VERIFICATION_${name}_DECISION_INVALID`);
  if (!Array.isArray(opinion.claims)) throw new Error(`CROSS_VERIFICATION_${name}_CLAIMS_INVALID`);
  if (!Array.isArray(opinion.basis)) throw new Error(`CROSS_VERIFICATION_${name}_BASIS_INVALID`);
  const claims = opinion.claims.map(claim => {
    if (typeof claim !== 'string' || !claim.trim() || claim.length > 400) throw new Error(`CROSS_VERIFICATION_${name}_CLAIM_INVALID`);
    return claim.normalize('NFKC').trim();
  });
  const basis = opinion.basis.map(item => {
    if (typeof item !== 'string' || item.length > 400) throw new Error(`CROSS_VERIFICATION_${name}_BASIS_ITEM_INVALID`);
    return item.normalize('NFKC').trim();
  });
  return Object.freeze({
    status: 'OK',
    model: typeof opinion.model === 'string' ? opinion.model.slice(0, 120) : '',
    decision: opinion.decision,
    claims: Object.freeze(claims),
    basis: Object.freeze(basis),
    errorCode: null,
  });
}

export function classifyCrossVerificationV1({ hypothesisId, gemini, groq, nowMs = Date.now() } = {}) {
  if (typeof hypothesisId !== 'string' || !hypothesisId.trim() || hypothesisId.length > 160) {
    throw new Error('CROSS_VERIFICATION_HYPOTHESIS_ID_INVALID');
  }
  if (!Number.isInteger(nowMs) || nowMs < 0) throw new Error('CROSS_VERIFICATION_NOW_INVALID');
  const g = readOpinion(gemini, 'GEMINI');
  const q = readOpinion(groq, 'GROQ');

  const failures = [];
  if (g.status === 'FAILED') failures.push(Object.freeze({ provider: 'gemini', code: g.errorCode }));
  if (q.status === 'FAILED') failures.push(Object.freeze({ provider: 'groq', code: q.errorCode }));

  let agreed = [];
  let conflicting = [];
  let finalDecision = 'INSUFFICIENT';
  let conflictReason = null;

  if (failures.length > 0) {
    conflictReason = 'PROVIDER_FAILURE';
  } else {
    const gKeys = new Map(g.claims.map(claim => [normalizeClaim(claim), claim]));
    const qKeys = new Map(q.claims.map(claim => [normalizeClaim(claim), claim]));
    agreed = [...gKeys.keys()].filter(key => qKeys.has(key)).map(key => gKeys.get(key));
    conflicting = [
      ...[...gKeys.keys()].filter(key => !qKeys.has(key)).map(key => gKeys.get(key)),
      ...[...qKeys.keys()].filter(key => !gKeys.has(key)).map(key => qKeys.get(key)),
    ];
    if (conflicting.length > 0) {
      conflictReason = 'OPINION_CONFLICT';
    } else if (g.decision === 'REJECT' || q.decision === 'REJECT') {
      finalDecision = 'REJECT';
    } else if (g.decision === 'ADOPT' && q.decision === 'ADOPT') {
      finalDecision = 'ADOPT';
    } else {
      finalDecision = 'PILOT';
    }
  }

  const record = Object.freeze({
    contract: CROSS_VERIFICATION_CONTRACT_V1,
    hypothesisId: hypothesisId.trim(),
    gemini: g,
    groq: q,
    agreedClaims: Object.freeze(agreed),
    conflictingClaims: Object.freeze(conflicting),
    conflictReason,
    finalDecision,
    decisionBasis: Object.freeze(conflicting.length === 0 && failures.length === 0
      ? ['BOTH_PROVIDERS_AGREE', `GEMINI_${g.decision}`, `GROQ_${q.decision}`]
      : [conflictReason === 'PROVIDER_FAILURE' ? 'PROVIDER_FAILURE_RECORDED' : 'CONFLICT_REQUIRES_EVIDENCE']),
    calledAtIso: new Date(nowMs).toISOString(),
    failures: Object.freeze(failures),
  });

  if (SECRET.test(JSON.stringify(record))) throw new Error('CROSS_VERIFICATION_SECRET_REJECTED');
  return record;
}

export function assertPromotableV1(record) {
  if (!record || record.contract !== CROSS_VERIFICATION_CONTRACT_V1) throw new Error('CROSS_VERIFICATION_RECORD_INVALID');
  if (record.finalDecision !== 'ADOPT') {
    throw Object.assign(new Error('CROSS_VERIFICATION_NOT_ADOPTED'), { code: 'CROSS_VERIFICATION_NOT_ADOPTED', finalDecision: record.finalDecision });
  }
  return true;
}

export async function appendCrossVerificationV1({ filePath, record }) {
  if (typeof filePath !== 'string' || !filePath.trim()) throw new Error('CROSS_VERIFICATION_PATH_INVALID');
  if (!record || record.contract !== CROSS_VERIFICATION_CONTRACT_V1) throw new Error('CROSS_VERIFICATION_RECORD_INVALID');
  const line = `${JSON.stringify(record)}\n`;
  if (SECRET.test(line)) throw new Error('CROSS_VERIFICATION_SECRET_REJECTED');
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const handle = await open(filePath, 'a', 0o600);
  try { await handle.write(line); } finally { await handle.close(); }
  return Object.freeze({ appended: true, bytes: Buffer.byteLength(line), filePath });
}
