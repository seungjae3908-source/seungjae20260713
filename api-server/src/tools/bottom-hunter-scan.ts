/**
 * Bottom Hunter S1.0 — 4개 시장 전체 종목 스캔 실행기(관찰 전용).
 *
 * 사용 예:
 *   node scripts/bottom-hunter-scan.mjs                    # 4개 시장 전체
 *   node scripts/bottom-hunter-scan.mjs --lane=KR          # 한 시장만
 *   node scripts/bottom-hunter-scan.mjs --lane=ALL --now=2026-12-27T00:00:00+09:00
 *   node scripts/bottom-hunter-scan.mjs --symbol-limit=50  # 부분 실행(진단용)
 *
 * 주문·취소·출금 권한 없음(executionAuthority=NONE). 결과는 JSON 으로 저장된다.
 */
import { LANE_IDS, type LaneId } from '../services/bottom-hunter/config';
import { scanAllLanes, type ScanOptions } from '../services/bottom-hunter/scan-service';

function arg(name: string): string | undefined {
  const prefix = `--${name}=`;
  const inline = process.argv.find((a) => a.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const idx = process.argv.indexOf(`--${name}`);
  if (idx >= 0 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith('--')) return process.argv[idx + 1];
  return undefined;
}

function parseLanes(raw: string | undefined): LaneId[] {
  if (!raw || raw.toUpperCase() === 'ALL') return [...LANE_IDS];
  const list = raw.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
  for (const lane of list) {
    if (!(LANE_IDS as string[]).includes(lane)) {
      throw new Error(`알 수 없는 lane: ${lane} (KR, US, SPOT, FUTURES, ALL 중 하나)`);
    }
  }
  return list as LaneId[];
}

async function main(): Promise<void> {
  const dataRoot = arg('data-root') ?? process.env.BOTTOM_HUNTER_DATA_ROOT;
  const stateDir = arg('state-dir') ?? process.env.BOTTOM_HUNTER_STATE_DIR;
  const universePath = arg('universe') ?? process.env.BOTTOM_HUNTER_UNIVERSE_PATH;
  const nowRaw = arg('now');
  const now = nowRaw ? Date.parse(nowRaw) : Date.now();
  if (!Number.isFinite(now)) throw new Error(`--now 해석 실패: ${nowRaw}`);
  const symbolLimit = Number(arg('symbol-limit'));
  const concurrency = Number(arg('concurrency'));
  const persist = arg('no-persist') === undefined;

  const options: ScanOptions = {
    lanes: parseLanes(arg('lane')),
    now,
    dataRoot: dataRoot || undefined,
    stateDir: stateDir || undefined,
    universePath: universePath || undefined,
    persist,
    concurrency: Number.isFinite(concurrency) && concurrency > 0 ? Math.floor(concurrency) : 16,
    maxSymbolsPerLane: Number.isFinite(symbolLimit) && symbolLimit > 0 ? Math.floor(symbolLimit) : undefined,
  };

  const run = await scanAllLanes(options);
  const summary = {
    ranAt: run.ranAtIso,
    executionAuthority: run.executionAuthority,
    stateDir: run.stateDir,
    universePath: run.universePath,
    lanes: Object.fromEntries(
      Object.entries(run.lanes).map(([lane, s]) => [
        lane,
        s
          ? {
              data_status: s.data_status,
              data_status_detail: s.data_status_detail,
              universe_count: s.universe_count,
              evaluated_count: s.evaluated_count,
              missing_data_count: s.missing_data_count,
              state_counts: s.state_counts,
              unknown: s.unknown,
              gate_fail_counts: s.gate_fail_counts,
              top_reject_reasons: s.top_reject_reasons.slice(0, 8),
              freshness: s.freshness,
              scan_failures: s.scan_failures.slice(0, 10),
              duration_ms: s.duration_ms,
              scanned_at_kst: s.scanned_at_kst,
            }
          : null,
      ]),
    ),
    candidateCounts: Object.fromEntries(
      Object.entries(run.outputs).map(([lane, out]) => [
        lane,
        out ? out.candidates.reduce<Record<string, number>>((acc, c) => {
            acc[c.state] = (acc[c.state] ?? 0) + 1;
            return acc;
          }, {}) : null,
      ]),
    ),
  };
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

await main();
