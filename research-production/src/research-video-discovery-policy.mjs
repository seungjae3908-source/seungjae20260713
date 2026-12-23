// Pure configuration shared by consent planning and the public discovery worker.
// Missing optional rotation uses the existing eight research topics; an explicit
// malformed/empty/unsafe rotation is never repaired or replaced with defaults.
const DEFAULT_QUERIES = Object.freeze([
  '국내 주식 외인 기관 수급 눌림목 매수 전략',
  'korea stock foreign institutional accumulation strategy',
  'US stock earnings gap fill pullback buy strategy',
  '미국 주식 실적 발표 갭 메우기 눌림 매수',
  'bitcoin halving cycle altcoin accumulation strategy',
  'crypto short squeeze liquidation heatmap strategy',
  'coin futures RSI divergence reversal strategy',
  'crypto long squeeze bottom reversal strategy',
]);
const secretPattern = /(?:bearer\s+\S+|sk-[A-Za-z0-9_-]{12,}|(?:api[_ -]?key|access[_ -]?token|password|secret)\s*[:=]\s*\S+)/iu;
const controlPattern = /[\u0000-\u001f\u007f]/u;

export function resolveResearchVideoDiscoveryQueries(env = {}) {
  const raw = String(env.RESEARCH_VIDEO_DISCOVERY_QUERIES_JSON ?? '').trim();
  if (!raw) return [...DEFAULT_QUERIES];
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw new Error('VIDEO_DISCOVERY_QUERIES_INVALID'); }
  if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 8) {
    throw new Error('VIDEO_DISCOVERY_QUERIES_INVALID');
  }
  const queries = parsed.map(value => typeof value === 'string' ? value.normalize('NFKC').trim() : null);
  if (queries.some(query => !query || query.length > 120 || controlPattern.test(query) || secretPattern.test(query))
    || new Set(queries).size !== queries.length) throw new Error('VIDEO_DISCOVERY_QUERIES_INVALID');
  return queries;
}
