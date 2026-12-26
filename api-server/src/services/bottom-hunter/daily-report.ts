/**
 * Bottom Hunter ULTIMATE — 시장별 일일 보고서.
 *
 * - 시장별 시간대 기준 날짜: KR=Asia/Seoul, US=America/New_York, SPOT/FUTURES=UTC(+KST 병기).
 * - 같은 시장·같은 날짜 보고서는 1회만 발송한다(영구 idempotency: reports.jsonl 의 DELIVERED/OUTCOME_UNCONFIRMED).
 * - 데이터가 없으면 0 이 아니라 NOT_AVAILABLE 로 표시한다.
 * - 실제 발송은 BOTTOM_HUNTER_TELEGRAM_ENABLED=true && dryRun=false 일 때만.
 */
import { createHash } from 'node:crypto';
import { LANE_CONFIGS, type LaneId } from './config';
import { resolveStateDir } from './adapter';
import { readLaneLatest, readTransitionsTail } from './scan-service';
import {
  kstIsoOf,
  ledgerPaths,
  latestEvaluations,
  readJsonl,
  type DeliveryStatus,
  type EvaluationRecord,
  type ReportRecord,
  type SignalEventRecord,
  type SignalRecord,
} from './signal-ledger';
import {
  summarizeConversions,
  summarizePerformance,
  TARGET_HIT_NOTE,
  type HorizonPerformance,
  type PerformanceSummary,
} from './performance';
import {
  resolveLaneChatId,
  roomForLane,
  telegramSendingEnabled,
  type TelegramSender,
} from './telegram-market';
import { sendTelegramAlertWithReceipt } from '../telegram-notification.service';

export const REPORT_VERSION = 'bh-report-v1';

export function marketTimezone(lane: LaneId): string {
  switch (lane) {
    case 'KR': return 'Asia/Seoul';
    case 'US': return 'America/New_York';
    case 'SPOT':
    case 'FUTURES': return 'UTC';
  }
}

interface ZonedParts { year: number; month: number; day: number; hour: number; minute: number; }

export function zonedParts(epochMs: number, timeZone: string): ZonedParts {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const parts = fmt.formatToParts(new Date(epochMs));
  const pick = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? '0');
  return { year: pick('year'), month: pick('month'), day: pick('day'), hour: pick('hour'), minute: pick('minute') };
}

export function dateKeyFor(lane: LaneId, epochMs: number): string {
  const p = zonedParts(epochMs, marketTimezone(lane));
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/** UTC epoch 범위 [start,end) for a local date key in a timezone. */
export function dayRangeFor(lane: LaneId, dateKey: string): { start: number; end: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(dateKey);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const tz = marketTimezone(lane);
  // 해당 날짜 정오(UTC 기준 대략)에서 시간대 오프셋을 구해 자정을 역산한다.
  const utcNoon = Date.UTC(y, mo - 1, d, 12, 0, 0);
  const parts = zonedParts(utcNoon, tz);
  const localNoonAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0);
  const offset = localNoonAsUtc - utcNoon;
  const start = Date.UTC(y, mo - 1, d, 0, 0, 0) - offset;
  const end = start + 24 * 3600 * 1000;
  return { start, end };
}

/**
 * 보고서가 발송돼야 하는 기준 날짜.
 *  - KR: 16:10 KST 이후 → 당일(KST)
 *  - US: 17:00 ET 이후 → 당일(NY)
 *  - SPOT/FUTURES: 00:10 UTC 이후 → 전일(UTC)
 */
export function dueReportDate(lane: LaneId, now: number): string | null {
  const p = zonedParts(now, marketTimezone(lane));
  const minutes = p.hour * 60 + p.minute;
  if (lane === 'KR' || lane === 'US') {
    const cutoff = lane === 'KR' ? 16 * 60 + 10 : 17 * 60;
    if (minutes < cutoff) return null;
    return dateKeyFor(lane, now);
  }
  // crypto: UTC 00:10 이후 → 전일 UTC
  if (minutes < 10) return null;
  return dateKeyFor(lane, now - 24 * 3600 * 1000);
}

function pct(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'NOT_AVAILABLE';
  return `${(value * 100).toFixed(digits)}%`;
}

function num(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'NOT_AVAILABLE';
  return value.toFixed(digits);
}

function horizonBlock(p: HorizonPerformance): string {
  if (p.evaluated === 0 && p.not_due === 0 && p.in_progress === 0 && p.data_missing === 0 && p.delisted === 0) {
    return `  ${p.horizon}: NOT_AVAILABLE(표본 없음)`;
  }
  const hit = p.hit_rate === null ? `NOT_AVAILABLE(평가완료 ${p.hit_rate_denominator}건)` : `${pct(p.hit_rate)} (성공 ${p.success}/${p.hit_rate_denominator}건${p.hit_rate_denominator < 30 ? ', 표본 적음·통계 검증 아님' : ''})`;
  return [
    `  ${p.horizon}(${p.horizon_days}일): 적중률 ${hit} · 평가완료 ${p.evaluated} · 방향미확정 ${p.not_judgable} · 진행중 ${p.in_progress} · 기간미도래 ${p.not_due} · 데이터결측 ${p.data_missing} · 상장폐지 ${p.delisted}`,
    `    무효화율 ${p.invalidation_rate === null ? 'NOT_AVAILABLE' : pct(p.invalidation_rate)} · 평균 MFE ${pct(p.avg_mfe, 2)} · 평균 MAE ${pct(p.avg_mae, 2)} · 평균평가시간 ${p.avg_evaluation_hours === null ? 'NOT_AVAILABLE' : `${p.avg_evaluation_hours}h`}`,
  ].join('\n');
}

function summaryBlock(title: string, summary: PerformanceSummary): string {
  const lines = [`${title} (신호 ${summary.signals}건)`];
  for (const h of summary.horizons) lines.push(horizonBlock(h));
  return lines.join('\n');
}

export interface DailyReportInput {
  lane: LaneId;
  reportDate: string;
  now: number;
  stateDir: string;
}

export async function buildDailyReportText(input: DailyReportInput): Promise<{ text: string; reportId: string; summary: any }> {
  const { lane, reportDate, now, stateDir } = input;
  const tz = marketTimezone(lane);
  const range = dayRangeFor(lane, reportDate);
  const paths = ledgerPaths(stateDir);
  const laneLabel = LANE_CONFIGS[lane].label;
  const latest = await readLaneLatest(lane, stateDir);
  const signals = (await readJsonl<SignalRecord>(paths.signals)).records.filter((s) => s.market === lane);
  const evalRecords = (await readJsonl<EvaluationRecord>(paths.evaluations)).records.filter((e) => e.market === lane);
  const events = (await readJsonl<SignalEventRecord>(paths.events)).records.filter((e) => e.market === lane);
  const deliveries = (await readJsonl<any>(paths.deliveries)).records.filter((d) => d.market === lane);
  const transitions = (await readTransitionsTail(stateDir, 5000)).filter((t) => t.lane === lane);
  const latestEval = latestEvaluations(evalRecords);

  const dayTransitions = range ? transitions.filter((t) => t.at >= range.start && t.at < range.end) : [];
  const countTo = (state: string) => dayTransitions.filter((t) => t.to === state).length;
  const daySignals = range ? signals.filter((s) => s.emitted_at >= range.start && s.emitted_at < range.end) : [];
  const dayEvals = range ? [...latestEval.values()].filter((e) => e.evaluated_at >= range.start && e.evaluated_at < range.end) : [];
  const dayEvaluated = dayEvals.filter((e) => e.status === 'EVALUATED');
  const daySuccess = dayEvaluated.filter((e) => e.direction_correct === true).length;
  const dayFailure = dayEvaluated.filter((e) => e.direction_correct === false).length;
  const dayInProgress = dayEvals.filter((e) => e.status === 'IN_PROGRESS' || e.status === 'NOT_DUE').length;
  const dayDataMissing = dayEvals.filter((e) => e.status === 'DATA_MISSING' || e.status === 'DELISTED').length;
  const dayDirJudgable = daySuccess + dayFailure;
  const dayHitRate = dayDirJudgable > 0 ? daySuccess / dayDirJudgable : null;
  const dayInvRows = dayEvaluated.filter((e) => e.invalidation_hit !== null);
  const dayInvHit = dayInvRows.filter((e) => e.invalidation_hit === true).length;
  const dayInvRate = dayInvRows.length > 0 ? dayInvHit / dayInvRows.length : null;
  const dayMfe = dayEvaluated.filter((e) => e.mfe !== null);
  const avg = (vals: number[]) => (vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null);
  const dayAvgMfe = avg(dayMfe.map((e) => e.mfe as number));
  const dayAvgMae = avg(dayMfe.map((e) => e.mae as number));
  const dayEvalHours = avg(
    dayEvaluated
      .map((e) => {
        const s = signals.find((x) => x.signal_id === e.signal_id);
        return s ? Math.max(0, (e.evaluated_at - s.emitted_at) / 3600_000) : null;
      })
      .filter((x): x is number => x !== null),
  );

  const weekFrom = now - 7 * 24 * 3600 * 1000;
  const monthFrom = now - 30 * 24 * 3600 * 1000;
  const perfAll = summarizePerformance(signals, latestEval, { label: '전체', market: lane });
  const perf7 = summarizePerformance(signals, latestEval, { label: '최근 7일', from: weekFrom, market: lane });
  const perf30 = summarizePerformance(signals, latestEval, { label: '최근 30일', from: monthFrom, market: lane });
  const perfEarly = summarizePerformance(signals, latestEval, { label: 'EARLY', market: lane, signalType: 'EARLY' });
  const perfConfirm = summarizePerformance(signals, latestEval, { label: 'CONFIRM', market: lane, signalType: 'CONFIRM' });
  const timeframes = [...new Set(signals.map((s) => s.reference_timeframe))];
  const perfByTf = timeframes.map((tf) => summarizePerformance(signals, latestEval, { label: tf, market: lane, timeframe: tf }));
  const conversion = summarizeConversions(signals, events, { market: lane });
  const conversion7 = summarizeConversions(signals, events, { market: lane, from: weekFrom });

  const telegramFailedToday = range
    ? deliveries.filter((d) => d.kind !== 'DAILY_REPORT' && (d.status === 'FAILED' || d.status === 'NOT_CONFIGURED' || d.status === 'OUTCOME_UNCONFIRMED') && d.attempted_at >= range.start && d.attempted_at < range.end).length
    : null;
  const telegramDeliveredToday = range
    ? deliveries.filter((d) => d.kind !== 'DAILY_REPORT' && d.status === 'DELIVERED' && d.attempted_at >= range.start && d.attempted_at < range.end).length
    : null;

  const s = latest?.summary ?? null;
  const lines: string[] = [];
  lines.push(`Bottom Hunter 일일 보고서 · ${lane} ${laneLabel} · ${reportDate} (${tz} 기준)`);
  if (lane === 'SPOT' || lane === 'FUTURES') {
    lines.push(`※ UTC 날짜 기준 보고서입니다. KST 기준으로는 ${reportDate} 09:00 ~ 다음날 08:59 범위입니다.`);
  }
  lines.push('');
  lines.push('[A] 당일 검색 결과');
  lines.push(`- 현재 스냅샷: 유니버스 ${s ? s.universe_count : 'NOT_AVAILABLE'} · 평가 ${s ? s.evaluated_count : 'NOT_AVAILABLE'} · 수집 실패/데이터없음 ${s ? s.missing_data_count : 'NOT_AVAILABLE'}`);
  lines.push(`- 상태 분포(현재): EARLY ${s ? s.state_counts.EARLY : 'NOT_AVAILABLE'} · CONFIRM ${s ? s.state_counts.CONFIRM : 'NOT_AVAILABLE'} · WATCH ${s ? s.state_counts.WATCH : 'NOT_AVAILABLE'} · INVALIDATED ${s ? s.state_counts.INVALIDATED : 'NOT_AVAILABLE'} · EXPIRED ${s ? s.state_counts.EXPIRED : 'NOT_AVAILABLE'}`);
  lines.push(`- 당일 발생(전이): EARLY ${countTo('EARLY')} · CONFIRM ${countTo('CONFIRM')} · WATCH ${countTo('WATCH')} · INVALIDATED ${countTo('INVALIDATED')} · EXPIRED ${countTo('EXPIRED')} · 당일 신호기록 ${daySignals.length}`);
  lines.push(`- 데이터 UNKNOWN: 그룹 판정불가 비율 ${s && s.unknown.group_unknown_rate !== null ? pct(s.unknown.group_unknown_rate) : 'NOT_AVAILABLE'} · UNKNOWN 포함 심볼 ${s ? s.unknown.symbols_with_unknown_group : 'NOT_AVAILABLE'} · 스캔 실패 ${s ? s.scan_failures.length : 'NOT_AVAILABLE'}`);
  lines.push('');
  lines.push('[B] 오늘 평가 완료된 신호 성과 (모든 horizon 합산, 중복 horizon 주의)');
  if (dayEvals.length === 0) {
    lines.push('- 오늘 평가 완료 기록: NOT_AVAILABLE(0건 아님·평가 미수행 또는 신호 없음)');
    lines.push(`- 목표 도달률 NOT_AVAILABLE (${TARGET_HIT_NOTE})`);
  } else {
    lines.push(`- 평가완료 ${dayEvaluated.length} · 성공 ${daySuccess} · 실패 ${dayFailure} · 방향미확정(평가완료 중) ${dayEvaluated.length - dayDirJudgable} · 진행중/미도래 ${dayInProgress} · 데이터결측/상장폐지 ${dayDataMissing}`);
    lines.push(`- 적중률(방향) ${dayHitRate === null ? 'NOT_AVAILABLE(평가완료 0건)' : `${pct(dayHitRate)} (성공 ${daySuccess}/${dayDirJudgable}건${dayDirJudgable < 30 ? ', 표본 적음·통계 검증 아님' : ''})`}`);
    lines.push(`- 목표 도달률 NOT_AVAILABLE (${TARGET_HIT_NOTE})`);
    lines.push(`- 무효화율 ${dayInvRate === null ? 'NOT_AVAILABLE' : `${pct(dayInvRate)} (${dayInvHit}/${dayInvRows.length}건)`} · 평균 MFE ${pct(dayAvgMfe, 2)} · 평균 MAE ${pct(dayAvgMae, 2)} · 평균 평가 소요 ${dayEvalHours === null ? 'NOT_AVAILABLE' : `${dayEvalHours.toFixed(1)}h`}`);
  }
  lines.push('');
  lines.push('[C] 누적 성과 (원장 재계산)');
  lines.push(summaryBlock('전체 누적', perfAll));
  lines.push(summaryBlock('최근 7일', perf7));
  lines.push(summaryBlock('최근 30일', perf30));
  lines.push(summaryBlock('EARLY 성과(전체)', perfEarly));
  lines.push(summaryBlock('CONFIRM 성과(전체)', perfConfirm));
  for (const tfSummary of perfByTf) lines.push(summaryBlock(`시간봉 ${tfSummary.window.label}`, tfSummary));
  lines.push(`EARLY→CONFIRM 전환율: 전체 ${conversion.conversion_rate === null ? 'NOT_AVAILABLE' : `${pct(conversion.conversion_rate)} (${conversion.early_converted_to_confirm}/${conversion.early_total})`} · 최근7일 ${conversion7.conversion_rate === null ? 'NOT_AVAILABLE' : `${pct(conversion7.conversion_rate)} (${conversion7.early_converted_to_confirm}/${conversion7.early_total})`}`);
  lines.push(`CONFIRM 이후 무효화율: ${conversion.confirm_invalidation_rate === null ? 'NOT_AVAILABLE' : `${pct(conversion.confirm_invalidation_rate)} (${conversion.confirm_invalidated}/${conversion.confirm_total})`} · 만료 ${conversion.confirm_expired}`);
  lines.push('');
  lines.push('[D] 데이터 및 시스템 상태');
  lines.push(`- 마지막 정상 스캔: ${s ? s.scanned_at_kst : 'NOT_AVAILABLE'} (data_status ${s ? s.data_status : 'NOT_AVAILABLE'})`);
  lines.push(`- 유니버스 ${s ? s.universe_count : 'NOT_AVAILABLE'} · 실제 평가 ${s ? s.evaluated_count : 'NOT_AVAILABLE'} · 결측 종목 ${s ? s.missing_data_count : 'NOT_AVAILABLE'}`);
  lines.push(`- 데이터 신선도: 신선 ${s ? s.freshness.fresh_count : 'NOT_AVAILABLE'} · 지연 ${s ? s.freshness.stale_count : 'NOT_AVAILABLE'} · 기준봉 최신 ${s && s.freshness.latest_bar_iso ? s.freshness.latest_bar_iso : 'NOT_AVAILABLE'}`);
  lines.push(`- API/스캔 오류: ${s ? s.scan_failures.length : 'NOT_AVAILABLE'}건${s && s.scan_failures.length ? ` (${s.scan_failures.slice(0, 3).join(', ')})` : ''}`);
  lines.push(`- 텔레그램 발송: 성공 ${telegramDeliveredToday === null ? 'NOT_AVAILABLE' : telegramDeliveredToday} · 실패/미설정 ${telegramFailedToday === null ? 'NOT_AVAILABLE' : telegramFailedToday}`);
  lines.push(`- 미평가 신호(평가 대기): ${[...latestEval.values()].filter((e) => e.status === 'NOT_DUE' || e.status === 'IN_PROGRESS').length}건`);
  lines.push('');
  lines.push('※ 적중률은 방향 일치 비율이며 수익성이 아닙니다(수수료·세금·스프레드·슬리피지·펀딩 미반영). 매매 지시가 아닙니다(executionAuthority=NONE).');

  const text = lines.join('\n');
  return { text, reportId: `${lane}:${reportDate}`, summary: { perfAll, conversion } };
}

export interface SendDailyReportOptions {
  stateDir?: string;
  now?: number;
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
  sender?: TelegramSender;
  resolveChatId?: (lane: LaneId) => string | null;
  /** 수동 재발송/미리보기용 날짜 지정(YYYY-MM-DD). */
  reportDate?: string;
  force?: boolean;
}

export interface SendDailyReportResult {
  lane: LaneId;
  reportDate: string | null;
  reportId: string | null;
  status: DeliveryStatus | 'NOT_DUE';
  messageId: number | null;
  errorCode: string | null;
  text?: string;
}

export async function sendDailyReport(lane: LaneId, options: SendDailyReportOptions = {}): Promise<SendDailyReportResult> {
  const now = options.now ?? Date.now();
  const stateDir = options.stateDir ?? resolveStateDir();
  const env = options.env ?? process.env;
  const dryRun = options.dryRun === true;
  const reportDate = options.reportDate ?? dueReportDate(lane, now);
  if (!reportDate) {
    return { lane, reportDate: null, reportId: null, status: 'NOT_DUE', messageId: null, errorCode: null };
  }
  const reportId = `${lane}:${reportDate}`;
  const paths = ledgerPaths(stateDir);
  const existingReports = await readJsonl<ReportRecord>(paths.reports);
  if (!options.force && existingReports.records.some((r) => r.report_id === reportId && (r.status === 'DELIVERED' || r.status === 'OUTCOME_UNCONFIRMED'))) {
    return { lane, reportDate, reportId, status: 'SKIPPED_DUPLICATE', messageId: null, errorCode: 'ALREADY_SENT' };
  }
  const { text } = await buildDailyReportText({ lane, reportDate, now, stateDir });
  const textHash = createHash('sha256').update(text).digest('hex');
  if (dryRun) {
    return { lane, reportDate, reportId, status: 'DRY_RUN', messageId: null, errorCode: null, text };
  }
  const record = async (status: DeliveryStatus, messageId: number | null, errorCode: string | null): Promise<SendDailyReportResult> => {
    const rec: ReportRecord = {
      report_id: reportId,
      market: lane,
      report_date: reportDate,
      timezone: marketTimezone(lane),
      generated_at: now,
      generated_at_kst: kstIsoOf(now),
      status,
      message_id: messageId,
      error_code: errorCode,
      text_hash: textHash,
      dry_run: false,
    };
    const { appendJsonl } = await import('./signal-ledger');
    await appendJsonl(paths.reports, [rec]);
    return { lane, reportDate, reportId, status, messageId, errorCode };
  };

  if (!telegramSendingEnabled(env)) {
    return record('SKIPPED_DISABLED', null, 'BOTTOM_HUNTER_TELEGRAM_ENABLED_NOT_TRUE');
  }
  const resolveChat = options.resolveChatId ?? ((l: LaneId) => resolveLaneChatId(l, env));
  const chatId = resolveChat(lane);
  if (!chatId) return record('NOT_CONFIGURED', null, 'ROOM_NOT_CONFIGURED');
  const sender = options.sender ?? sendTelegramAlertWithReceipt;
  let result;
  try {
    result = await sender({
      type: 'intelligence_report',
      title: `[Bottom Hunter 일일 보고서] ${lane} ${reportDate}`,
      details: text,
      dedupeKey: `bottom-hunter:daily-report:${reportId}`,
      destinationChatId: chatId,
      duplicateWindowMs: 24 * 3600 * 1000,
      cooldownMs: 0,
      linkPreview: false,
    });
  } catch (error) {
    return record('FAILED', null, `SENDER_THREW:${(error as Error).message}`.slice(0, 200));
  }
  if (result.ok) return record('DELIVERED', result.receipt.messageId, null);
  if (result.skipped === 'NOT_CONFIGURED') return record('NOT_CONFIGURED', null, 'NOT_CONFIGURED');
  if (result.skipped === 'DUPLICATE' || result.skipped === 'COOLDOWN') return record('SKIPPED_DUPLICATE', null, result.skipped);
  if (result.skipped === 'OUTCOME_UNCONFIRMED') return record('OUTCOME_UNCONFIRMED', null, result.errorCode ?? 'OUTCOME_UNCONFIRMED');
  return record('FAILED', null, result.errorCode ?? 'DELIVERY_FAILED');
}

export function reportRoom(lane: LaneId): string {
  return roomForLane(lane);
}
