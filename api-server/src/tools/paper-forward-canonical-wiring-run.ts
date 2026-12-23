/**
 * paper-forward canonical wiring 러너 (cron 전용 shim).
 *
 * 고정된 paper-forward 스케줄 CLI(PAPER_FORWARD_RUNTIME_ENTRY)를 canonical
 * wiring 모드로 1회 실행한다. 실행 권한은 CLI env 계약이 결정하며
 * (PAPER_FORWARD_CANONICAL_WIRING_EXECUTE=1, LIVE/REAL_ORDER=false),
 * 이 파일은 주문·실거래 권한을 만들지 않는다.
 *
 * 후보 관찰(observation)만 허용한다:
 * - RESEARCH_PRODUCTION=true 로 CLI 의 canonical source wiring 경로를 활성화하되,
 *   PAPER_FORWARD_OBSERVATION_ONLY=1 로 정산 적립(outcome accumulation)은 끈다.
 * - CRYPTO_FUTURES 레인만 canonical 자연 후보 런타임(api-server 소유 wiring의
 *   scan/paper 후보/리스크·비용 증거)으로 감싼다. KR/US/SPOT 레인은 기존 공개
 *   증거 프로바이더를 그대로 사용해 다른 시장이 사이클 전체를 차단하지 않게 한다.
 */
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const TRUTHY = new Set(['1', 'true', 'yes', 'on', 'enabled']);
const FORBIDDEN_LIVE_KEYS = [
  'LIVE_TRADING',
  'LIVE_TRADING_ENABLED',
  'REAL_ORDER_ENABLED',
  'PRIVATE_API_ENABLED',
  'PRIVATE_ACCOUNT_ACCESS',
  'PRIVATE_TRADING_API_ALLOWED',
] as const;

function truthy(value: unknown): boolean {
  return TRUTHY.has(String(value ?? '').trim().toLowerCase());
}

function fatal(message: string, code: number): never {
  console.error(`[paper-forward-wiring] ${message}`);
  process.exit(code);
}

async function main(): Promise<void> {
  if (!truthy(process.env.PAPER_FORWARD_CANONICAL_WIRING_EXECUTE)) {
    fatal('PAPER_FORWARD_CANONICAL_WIRING_EXECUTE must be explicitly true', 65);
  }
  for (const key of FORBIDDEN_LIVE_KEYS) {
    if (truthy(process.env[key])) fatal(`forbidden live/private flag enabled: ${key}`, 65);
  }
  const entry = process.env.PAPER_FORWARD_RUNTIME_ENTRY ?? '';
  if (!entry) fatal('PAPER_FORWARD_RUNTIME_ENTRY missing', 66);
  const entryPath = resolve(entry);
  const releaseRoot = resolve(dirname(entryPath), '..');
  const mod: any = await import(pathToFileURL(entryPath).href);
  if (typeof mod.runPaperForwardScheduleCli !== 'function') {
    fatal('runPaperForwardScheduleCli export missing', 66);
  }

  const loadRelease = async (relativePath: string): Promise<any> =>
    import(pathToFileURL(join(releaseRoot, relativePath)).href);
  const naturalFunnelMod = await loadRelease('src/authoritative-paper-natural-funnel-v1.js');
  const factoryMod = await loadRelease('src/authoritative-paper-runtime-factory-v1.js');
  const evidenceRuntimeMod = await loadRelease('src/paper-forward-evidence-runtime-v1.js');
  const meaningfulSearchMod = await loadRelease('src/meaningful-search-scheduled-paper-provider-v1.js');
  if (typeof naturalFunnelMod.createNaturalFunnelObservedPaperRuntimeFromSourceWiring !== 'function'
    || typeof factoryMod.auditAuthoritativePaperSourceWiring !== 'function'
    || typeof evidenceRuntimeMod.createCanonicalPaperForwardEvidenceProvider !== 'function'
    || typeof meaningfulSearchMod.wrapPaperForwardProviderWithMeaningfulSearch !== 'function') {
    fatal('pinned release canonical wiring modules incomplete', 66);
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PAPER_FORWARD_SCHEDULE_ACTIVE: process.env.PAPER_FORWARD_SCHEDULE_ACTIVE ?? 'true',
    PAPER_FORWARD_OBSERVATION_ONLY: '1',
    PAPER_FORWARD_OUTCOME_ACCUMULATION_ENABLED: 'false',
    RESEARCH_PRODUCTION: 'true',
  };
  // 관찰 전용 모드가 실제로 정산 적립을 끄는지 사전 확인한다.
  if (typeof mod.resolveOutcomeAccumulationEnabled === 'function'
    && truthy(mod.resolveOutcomeAccumulationEnabled(env))) {
    fatal('observation-only mode would enable outcome accumulation', 70);
  }

  const authoritativePaperDependenciesFactory = ({ sourceWiring, providerOptions }: any) => {
    const sourceWiringAudit = factoryMod.auditAuthoritativePaperSourceWiring(sourceWiring);
    const paperRuntimeForMarket = naturalFunnelMod.createNaturalFunnelObservedPaperRuntimeFromSourceWiring({
      sourceWiring,
      now: () => Date.now(),
    });
    // 기본 공개 증거 프로바이더는 시장별 캔들 READY 증거만 만든다. 자연 후보
    // 런타임은 CRYPTO_FUTURES 레인에만 결선한다.
    const providerEnv: NodeJS.ProcessEnv = {
      ...(providerOptions?.env ?? env),
      RESEARCH_PRODUCTION: 'false',
      PAPER_FORWARD_OBSERVATION_ONLY: '1',
    };
    const baseProvider = evidenceRuntimeMod.createCanonicalPaperForwardEvidenceProvider({
      env: providerEnv,
      clock: Date.now,
    });
    const futuresProvider = meaningfulSearchMod.wrapPaperForwardProviderWithMeaningfulSearch({
      provider: baseProvider,
      paperRuntimeForMarket,
    });
    const publicEvidenceProvider = Object.freeze({
      async collectPublicEvidence(input: any) {
        if (input?.market === 'CRYPTO_FUTURES') {
          return futuresProvider.collectPublicEvidence(input);
        }
        return baseProvider.collectPublicEvidence(input);
      },
    });
    return Object.freeze({ paperRuntimeForMarket, publicEvidenceProvider, sourceWiringAudit });
  };

  const settled = await mod.runPaperForwardScheduleCli(env, { authoritativePaperDependenciesFactory });
  if (settled) {
    const stage = settled?.canonicalNaturalStageEvidence?.stageCounts ?? {};
    console.log(
      '[paper-forward-wiring] status=' + String(settled.status ?? 'NONE')
      + ' cycle=' + String(settled.cycleId ?? 'NONE')
      + ' signalCandidate=' + String(stage.signalCandidate?.count ?? settled.signalCandidateCount ?? 'null')
      + ' entryEligible=' + String(stage.entryEligible?.count ?? settled.entryEligibleCount ?? 'null')
      + ' entry=' + String(stage.entry?.count ?? settled.entryCount ?? 'null')
      + ' firstZero=' + String(settled.naturalFirstZeroStage ?? settled.canonicalNaturalFirstZeroStage ?? 'UNKNOWN')
      + ':' + String(settled.naturalFirstZeroReason ?? settled.canonicalNaturalFirstZeroReason ?? 'UNKNOWN'),
    );
  }
}

void main();
