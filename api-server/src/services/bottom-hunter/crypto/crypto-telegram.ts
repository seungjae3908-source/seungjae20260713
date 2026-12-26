/**
 * Bottom Hunter CRYPTO ULTIMATE — Telegram 신호·일일 보고서(기존 Bot·전용 방 재사용).
 *
 * - SPOT → CRYPTO_SPOT_ROOM, FUTURES → CRYPTO_FUTURES_ROOM (기존 격리 검증된 방만 사용, 임의 chat_id 대체 금지).
 * - 전략 유형(TYPE A/B)을 제목·본문에 명시, 모의 진입/포지션/손익/신호 ID 포함.
 * - 실제 발송은 BOTTOM_HUNTER_CRYPTO_TELEGRAM_ENABLED==='true' + dryRun=false 일 때만. 기본은 비활성·드라이런.
 * - 중복 방지: deliveries.jsonl(신호 단위) / reports.jsonl(시장·날짜 단위) 영구 기록.
 * - 성과가 없으면 숫자를 만들어내지 않는다(NOT_AVAILABLE/UNKNOWN, 0 위장 금지).
 */
import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  CRYPTO_MARKET_CONFIG, CRYPTO_PARAMS_VERSION, CRYPTO_SPEC_VERSION,
  type CryptoMarket, type CryptoStrategyType,
} from './crypto-config';
import { readCryptoSignals, type CryptoSignalRecord } from './crypto-scan';
import {
  buildPaperSnapshot, readClosedTrades, readPaperConfig, readPaperState,
  type CryptoPaperClosedTrade, type CryptoPaperPosition,
} from './crypto-paper';
import { readJsonlRecords } from './crypto-data';
import { computeStrategyPerformance } from './crypto-performance';
import { resolveLaneChatId, roomForLane } from '../telegram-market';
import { sendTelegramAlertWithReceipt, type TelegramTrackedAlertResult } from '../../telegram-notification.service';
import type { LaneId } from '../config';

export const CRYPTO_DELIVERY_VERSION = 'cu-delivery-v1';
export const CRYPTO_DISCLAIMER = '※ 이 메시지는 조건검색 분석·모의매매 기록 알림이며 매매 지시·수익 보장이 아닙니다. 주문 권한 없음(executionAuthority=NONE). 모의 성과는 실거래 수익성을 보장하지 않습니다.';

export type CryptoTelegramSender = (input: {
  type: 'intelligence_report'; title?: string; details?: string; dedupeKey?: string;
  destinationChatId?: string; symbol?: string; market?: string; duplicateWindowMs?: number; cooldownMs?: number; linkPreview?: boolean;
}) => Promise<TelegramTrackedAlertResult>;

export function cryptoTelegramEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.BOTTOM_HUNTER_CRYPTO_TELEGRAM_ENABLED === 'true';
}

export interface CryptoDeliveryRecord {
  delivery_id: string;
  dedupe_key: string;
  signal_id: string | null;
  market: CryptoMarket;
  room: string;
  kind: 'CRYPTO_SIGNAL' | 'CRYPTO_EXIT' | 'CRYPTO_DAILY_REPORT';
  attempted_at: number;
  attempted_at_kst: string;
  status: 'DELIVERED' | 'FAILED' | 'NOT_CONFIGURED' | 'SKIPPED_DISABLED' | 'SKIPPED_DUPLICATE' | 'OUTCOME_UNCONFIRMED' | 'DRY_RUN';
  message_id: number | null;
  error_code: string | null;
  dry_run: boolean;
  report_date?: string;
}

export function cryptoDeliveriesPath(stateDir: string): string { return path.join(stateDir, 'deliveries.jsonl'); }
export function cryptoReportsPath(stateDir: string): string { return path.join(stateDir, 'reports.jsonl'); }

function kstIso(ms: number): string {
  return new Date(ms + 9 * 3600_000).toISOString().replace('Z', '+09:00');
}
function fmtPrice(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'UNKNOWN';
  if (value >= 100) return value.toLocaleString('en-US', { maximumFractionDigits: 2 });
  if (value >= 1) return value.toLocaleString('en-US', { maximumFractionDigits: 4 });
  return String(Number(value.toPrecision(6)));
}
function fmtPct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'UNKNOWN';
  return `${value >= 0 ? '+' : ''}${value.toFixed(2)}%`;
}

export interface CryptoPaperContext {
  status: 'NOT_CONFIGURED' | 'PENDING_ENTRY' | 'OPEN' | 'CLOSED' | 'REJECTED';
  note: string;
  position?: CryptoPaperPosition | null;
  trade?: CryptoPaperClosedTrade | null;
  unrealizedPnl?: number | null;
  unrealizedPct?: number | null;
}

export function buildCryptoSignalTitle(signal: CryptoSignalRecord): string {
  const label = signal.strategy_type === 'TYPE_A' ? 'TYPE A 바닥 반전형' : 'TYPE B 눌림목 돌파형';
  return `[Bottom Hunter CRYPTO · ${label}] ${signal.market} ${signal.symbol}`;
}

export function buildCryptoSignalMessage(signal: CryptoSignalRecord, extras: {
  currentPrice?: number | null; paper?: CryptoPaperContext;
} = {}): string {
  const cfg = CRYPTO_MARKET_CONFIG[signal.market];
  const label = signal.strategy_type === 'TYPE_A' ? 'TYPE A · 바닥 반전형' : 'TYPE B · 눌림목 돌파형';
  const requiredPassed = signal.required_results.filter((r) => r.status === 'T').length;
  const confirmPassed = signal.confirm_results.filter((r) => r.status === 'T').length;
  const confirmUnknown = signal.confirm_results.filter((r) => r.status === 'U').map((r) => r.id);
  const paper = extras.paper;
  const lines: string[] = [];
  lines.push(`전략 유형: ${label} (${signal.strategy_version})`);
  lines.push(`거래쌍: ${signal.symbol}${signal.name && signal.name !== signal.symbol ? ` (${signal.name})` : ''} · 시장 ${cfg.label}`);
  lines.push(`신호 방향: ${signal.direction} — ${signal.direction_basis}`);
  lines.push(`신호 발생 시각: ${signal.bar_time_kst} (15m 확정봉 마감 ${kstIso(signal.bar_close_time)})`);
  lines.push(`신호 발생 가격: ${fmtPrice(signal.reference_price)} (기준봉 종가)`);
  lines.push(`현재 가격: ${extras.currentPrice !== undefined && extras.currentPrice !== null ? fmtPrice(extras.currentPrice) : 'UNKNOWN (추적 전)'}`);
  lines.push(`신호 점수: ${signal.score} (${signal.score_basis})`);
  lines.push(`필수조건 통과: ${requiredPassed}/${signal.required_results.length} — ${signal.required_results.map((r) => r.id).join(', ')}`);
  lines.push(`추가 확인 통과: ${confirmPassed}/${signal.confirm_results.length}${confirmUnknown.length ? ` · UNKNOWN: ${confirmUnknown.join(', ')}` : ''}`);
  lines.push(`데이터 완전성: ${signal.data_completeness.status} (flow ${signal.data_completeness.flow.full15mBars}봉 · 스프레드 ${signal.data_completeness.orderbook.spreadBps?.toFixed(2) ?? 'UNKNOWN'}bps · 차단 사유 없음)`);
  lines.push(`무효화 조건(손절): ${fmtPrice(signal.invalidation_price)} — ${signal.invalidation_summary}`);
  const exitParams = signal.exit_policy_version;
  lines.push(`손절/목표 정책: ${exitParams}`);
  if (signal.market === 'FUTURES') {
    const d = signal.data_completeness.derivatives;
    lines.push(`선물 데이터: OI ${d.openInterest ?? 'UNKNOWN'} · 펀딩비 ${d.fundingRate ?? 'UNKNOWN'} · 청산 ${d.liquidationNote}`);
  }
  if (paper) {
    lines.push(`모의 진입 여부: ${paper.status} — ${paper.note}`);
    if (paper.position) {
      const p = paper.position;
      lines.push(`모의 포지션: ${p.side} ${p.leverage}x · 진입 ${fmtPrice(p.entry_price)} · 수량 ${p.qty} · 손절 ${fmtPrice(p.stop_loss)} · 목표 ${fmtPrice(p.take_profit)}${p.liquidation_price !== null ? ` · 청산가 ${fmtPrice(p.liquidation_price)}` : ''}`);
      lines.push(`현재 손익(모의): ${paper.unrealizedPnl !== undefined && paper.unrealizedPnl !== null ? `${paper.unrealizedPnl.toFixed(2)} KRW (${fmtPct(paper.unrealizedPct ?? null)})` : 'UNKNOWN'}`);
    }
    if (paper.trade) {
      const t = paper.trade;
      lines.push(`모의 청산: ${t.exit_reason} · 진입 ${fmtPrice(t.entry_price)} → 청산 ${fmtPrice(t.exit_price)} · 순손익 ${t.net_pnl.toFixed(2)} KRW (${fmtPct(t.return_on_margin)}) · 수수료 ${(t.fee_entry + t.fee_exit).toFixed(2)} · 펀딩 ${t.funding.toFixed(2)}`);
    }
    if (paper.status === 'REJECTED') lines.push(`모의 미진입 사유: ${paper.note}`);
  }
  lines.push(`신호 ID: ${signal.signal_id}`);
  lines.push(`적중률·수익성은 검증되지 않았습니다(성과 표본 축적 단계).`);
  lines.push(CRYPTO_DISCLAIMER);
  return lines.join('\n');
}

async function alreadyDelivered(stateDir: string, dedupeKey: string): Promise<boolean> {
  const { records } = await readJsonlRecords<CryptoDeliveryRecord>(cryptoDeliveriesPath(stateDir));
  return records.some((r) => r.dedupe_key === dedupeKey && (r.status === 'DELIVERED' || r.status === 'OUTCOME_UNCONFIRMED'));
}

export interface CryptoDeliverOptions {
  stateDir: string; nowMs: number; dryRun: boolean; env?: NodeJS.ProcessEnv;
  sender?: CryptoTelegramSender; resolveChatId?: (market: CryptoMarket) => string | null;
  currentPrice?: number | null; paper?: CryptoPaperContext; kind?: 'CRYPTO_SIGNAL' | 'CRYPTO_EXIT';
  text?: string; title?: string;
}

export interface CryptoDeliveryOutcome {
  status: CryptoDeliveryRecord['status'];
  messageId: number | null;
  errorCode: string | null;
  room: string;
  dedupeKey: string;
}

async function recordDelivery(stateDir: string, record: CryptoDeliveryRecord): Promise<void> {
  await fsp.mkdir(stateDir, { recursive: true });
  await fsp.appendFile(cryptoDeliveriesPath(stateDir), `${JSON.stringify(record)}\n`, 'utf8');
}

export async function deliverCryptoSignal(signal: CryptoSignalRecord, options: CryptoDeliverOptions): Promise<CryptoDeliveryOutcome> {
  const env = options.env ?? process.env;
  const room = roomForLane(signal.market as LaneId);
  const dedupeKey = `bottom-hunter-crypto:signal:${signal.signal_id}`;
  const kind = options.kind ?? 'CRYPTO_SIGNAL';
  const deliveryId = `${dedupeKey}:${options.nowMs}`;
  const finish = async (
    status: CryptoDeliveryRecord['status'], messageId: number | null = null, errorCode: string | null = null,
  ): Promise<CryptoDeliveryOutcome> => {
    await recordDelivery(options.stateDir, {
      delivery_id: deliveryId, dedupe_key: dedupeKey, signal_id: signal.signal_id, market: signal.market,
      room, kind, attempted_at: options.nowMs, attempted_at_kst: kstIso(options.nowMs),
      status, message_id: messageId, error_code: errorCode, dry_run: options.dryRun,
    });
    return { status, messageId, errorCode, room, dedupeKey };
  };

  if (await alreadyDelivered(options.stateDir, dedupeKey)) {
    return finish('SKIPPED_DUPLICATE', null, 'ALREADY_DELIVERED');
  }
  const text = options.text ?? buildCryptoSignalMessage(signal, { currentPrice: options.currentPrice, paper: options.paper });
  const title = options.title ?? buildCryptoSignalTitle(signal);
  if (options.dryRun) return finish('DRY_RUN', null, null);
  if (!cryptoTelegramEnabled(env)) return finish('SKIPPED_DISABLED', null, 'BOTTOM_HUNTER_CRYPTO_TELEGRAM_ENABLED_NOT_TRUE');
  const resolve = options.resolveChatId ?? ((market: CryptoMarket) => resolveLaneChatId(market as LaneId, env));
  const chatId = resolve(signal.market);
  if (!chatId) return finish('NOT_CONFIGURED', null, `ROOM_NOT_CONFIGURED:${CRYPTO_MARKET_CONFIG[signal.market].venue === 'UPBIT' ? 'TELEGRAM_CRYPTO_SPOT_CHAT_ID' : 'TELEGRAM_CRYPTO_FUTURES_CHAT_ID'}`);
  const sender = options.sender ?? (sendTelegramAlertWithReceipt as unknown as CryptoTelegramSender);
  try {
    const result = await sender({
      type: 'intelligence_report', title, details: text, dedupeKey, destinationChatId: chatId,
      symbol: signal.symbol, market: signal.market, duplicateWindowMs: 12 * 3600_000, cooldownMs: 0, linkPreview: false,
    });
    if (result.ok) return finish('DELIVERED', result.receipt?.messageId ?? null, null);
    if (result.skipped === 'OUTCOME_UNCONFIRMED') return finish('OUTCOME_UNCONFIRMED', null, 'TELEGRAM_OUTCOME_UNCONFIRMED');
    if (result.skipped === 'NOT_CONFIGURED') return finish('NOT_CONFIGURED', null, 'TELEGRAM_NOT_CONFIGURED');
    if (result.skipped === 'DUPLICATE' || result.skipped === 'COOLDOWN') return finish('SKIPPED_DUPLICATE', null, `TELEGRAM_${result.skipped}`);
    return finish('FAILED', null, `TELEGRAM_${result.skipped ?? 'DELIVERY_FAILED'}`);
  } catch (error) {
    return finish('FAILED', null, error instanceof Error ? error.message.slice(0, 80) : 'TELEGRAM_EXCEPTION');
  }
}

// ───────────────────────── 일일 보고서 ─────────────────────────
export interface CryptoReportRecord {
  report_id: string; market: CryptoMarket; report_date: string; timezone: 'UTC';
  generated_at: number; generated_at_kst: string; status: CryptoDeliveryRecord['status'];
  message_id: number | null; error_code: string | null; text_hash: string; dry_run: boolean;
}

export function cryptoDueReportDate(nowMs: number): string {
  // 크립토는 24시간: 00:10 UTC 이후 전일(UTC) 보고서 확정
  const d = new Date(nowMs);
  const utcMidnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const dayKey = nowMs >= utcMidnight + 10 * 60_000
    ? new Date(utcMidnight - 86_400_000).toISOString().slice(0, 10)
    : new Date(utcMidnight - 2 * 86_400_000).toISOString().slice(0, 10);
  return dayKey;
}

export async function buildCryptoDailyReportText(input: {
  market: CryptoMarket; reportDate: string; stateDir: string; nowMs: number;
}): Promise<{ text: string; reportId: string; summary: Record<string, unknown> }> {
  const { market, reportDate, stateDir, nowMs } = input;
  const dayStart = Date.parse(`${reportDate}T00:00:00Z`);
  const dayEnd = dayStart + 86_400_000;
  const signals = (await readCryptoSignals(stateDir)).records;
  const todaysSignals = signals.filter((s) => s.market === market && Date.parse(s.detected_at) >= dayStart && Date.parse(s.detected_at) < dayEnd);
  const { trades } = await readClosedTrades(stateDir);
  const todaysTrades = trades.filter((t) => t.market === market && t.exit_time >= dayStart && t.exit_time < dayEnd);
  const state = await readPaperState(stateDir);
  const config = await readPaperConfig(stateDir);
  const snapshot = buildPaperSnapshot(state, config);
  const incomplete = await readJsonlRecords<{ at: string; market: CryptoMarket; dataIncomplete: number; symbols: { symbol: string; missing: string[] }[] }>(path.join(stateDir, 'incomplete.jsonl'));
  const todaysIncomplete = incomplete.records.filter((r) => r.market === market && Date.parse(r.at) >= dayStart && Date.parse(r.at) < dayEnd);
  const runs = await readJsonlRecords<{ at: string; market: CryptoMarket; errors?: string[] }>(path.join(stateDir, 'runs.jsonl'));
  const todaysRuns = runs.records.filter((r) => r.market === market && Date.parse(r.at) >= dayStart && Date.parse(r.at) < dayEnd);
  const errors = todaysRuns.flatMap((r) => r.errors ?? []);

  const label = market === 'SPOT' ? 'Upbit 현물(SPOT)' : 'Bitget USDT 무기한 선물(FUTURES)';
  const lines: string[] = [];
  lines.push(`[Bottom Hunter CRYPTO 일일 보고서] ${market} · ${reportDate} (UTC 기준 하루, 24시간 시장)`);
  lines.push(`기준 시각: ${new Date(nowMs).toISOString()} / ${kstIso(nowMs)}`);
  lines.push(`스펙 ${CRYPTO_SPEC_VERSION} · 파라미터 ${CRYPTO_PARAMS_VERSION}`);
  lines.push('');
  lines.push('A. 오늘 포착 종목');
  if (!todaysSignals.length) {
    lines.push(`- 오늘 신호 기록: NOT_AVAILABLE(신호 0건 — 신호 없음이 정상일 수 있음, 0 위장 아님)`);
  } else {
    const symbols = [...new Set(todaysSignals.map((s) => s.symbol))];
    lines.push(`- 포착 종목 수: ${symbols.length} — ${symbols.slice(0, 12).join(', ')}${symbols.length > 12 ? ' 외' : ''}`);
    for (const s of todaysSignals.slice(0, 20)) {
      lines.push(`  · ${s.symbol} ${s.strategy_type === 'TYPE_A' ? 'TYPE A 바닥반전' : 'TYPE B 눌림목돌파'} · 점수 ${s.score} · 기준가 ${fmtPrice(s.reference_price)} · ${s.bar_time_kst} · ${s.signal_id}`);
    }
  }
  lines.push('');
  lines.push('B. 전략별 신호·모의 진입·청산');
  for (const strategy of ['TYPE_A', 'TYPE_B'] as CryptoStrategyType[]) {
    const sig = todaysSignals.filter((s) => s.strategy_type === strategy);
    const tr = todaysTrades.filter((t) => t.strategy_type === strategy);
    lines.push(`- ${strategy === 'TYPE_A' ? 'TYPE A 바닥 반전형' : 'TYPE B 눌림목 돌파형'}: 신호 ${sig.length} · 모의 청산 ${tr.length}`);
  }
  lines.push('');
  lines.push('C. 모의 성과(전략별 분리 — 합산 금지)');
  const account = snapshot.accounts[market];
  if (!account?.configured) {
    lines.push('- 모의계좌 미설정(PAPER_CAPITAL_NOT_CONFIGURED) — 초기 자본은 운영자 설정값이 필요합니다. 성과 미생성.');
  } else if (!todaysTrades.length) {
    lines.push('- 오늘 청산된 모의 거래 없음 — 승률·순손익·MDD: NOT_AVAILABLE(0 위장 금지)');
  }
  for (const strategy of ['TYPE_A', 'TYPE_B'] as CryptoStrategyType[]) {
    const tr = todaysTrades.filter((t) => t.strategy_type === strategy);
    if (!tr.length) continue;
    const perf = computeStrategyPerformance({ trades: tr, market, strategyType: strategy });
    lines.push(`- ${strategy}: 청산 ${perf.trades} · 승률 ${perf.win_rate_pct ?? 'UNKNOWN'}% (${perf.sample_status}) · 순손익 ${perf.net_pnl ?? 'UNKNOWN'} KRW · 수수료 ${perf.fees_total ?? 'UNKNOWN'} · 슬리피지 ${perf.slippage_cost_total ?? 'UNKNOWN'} · 펀딩비 ${perf.funding_total ?? 'UNKNOWN'} · MDD ${perf.mdd_abs ?? 'UNKNOWN'} · PF ${perf.profit_factor ?? 'UNKNOWN'}`);
    lines.push(`  · ${perf.sample_note}`);
  }
  lines.push('');
  lines.push('D. 진행 중 모의 포지션');
  const openPositions = snapshot.positions.filter((p) => p.market === market);
  if (!openPositions.length) lines.push('- 진행 중 포지션 없음');
  for (const p of openPositions) {
    lines.push(`- ${p.symbol} ${p.strategy_type} ${p.side} ${p.leverage}x · 진입 ${fmtPrice(p.entry_price)} · 현재 ${fmtPrice(p.last_price)} · 미실현 ${p.unrealized_pnl.toFixed(2)} KRW (${fmtPct(p.unrealized_pct)}) · 손절 ${fmtPrice(p.stop_loss)} · 목표 ${fmtPrice(p.take_profit)}`);
  }
  if (account?.configured) {
    lines.push(`- 계좌: 자본 ${fmtPrice(account.initial_capital)} KRW · 현금 ${fmtPrice(account.cash)} · 평가금액 ${fmtPrice(account.equity)} · 실현손익 ${account.realized_pnl?.toFixed(2) ?? 'UNKNOWN'} KRW · 미실현 ${account.unrealized_pnl?.toFixed(2) ?? 'UNKNOWN'} KRW`);
  }
  lines.push('');
  lines.push('E. 데이터 UNKNOWN / 시스템 오류');
  const incompleteSymbols = todaysIncomplete.reduce((s, r) => s + (r.dataIncomplete ?? 0), 0);
  lines.push(`- DATA_INCOMPLETE 기록: ${todaysIncomplete.length ? `${todaysIncomplete.length}회 / 심볼 ${incompleteSymbols}건(최신 ${todaysIncomplete[todaysIncomplete.length - 1]?.symbols?.slice(0, 5).map((s) => s.symbol).join(', ') ?? '-'})` : 'UNKNOWN(스캔 미실행 또는 결측 없음)'}`);
  lines.push(`- 청산 데이터: UNKNOWN(Bitget 공개 REST 미제공 — 0 아님)`);
  lines.push(`- 시스템 오류: ${errors.length ? `${errors.length}건 — ${errors.slice(0, 3).join(' | ')}` : '기록 없음'}`);
  lines.push('');
  lines.push('F. 텔레그램 발송 상태');
  const deliveries = await readJsonlRecords<CryptoDeliveryRecord>(cryptoDeliveriesPath(stateDir));
  const todayDeliveries = deliveries.records.filter((d) => d.market === market && d.attempted_at >= dayStart && d.attempted_at < dayEnd);
  const delivered = todayDeliveries.filter((d) => d.status === 'DELIVERED').length;
  lines.push(`- 오늘 신호 발송: 성공 ${delivered} · 실패 ${todayDeliveries.filter((d) => d.status === 'FAILED').length} · 미설정 ${todayDeliveries.filter((d) => d.status === 'NOT_CONFIGURED').length} · 비활성 ${todayDeliveries.filter((d) => d.status === 'SKIPPED_DISABLED').length} · 중복차단 ${todayDeliveries.filter((d) => d.status === 'SKIPPED_DUPLICATE').length}`);
  lines.push('');
  lines.push('※ 모의매매 기준 성과이며 실거래 수익성을 보장하지 않습니다. TYPE A/B 성과는 합산하지 않습니다.');
  lines.push(CRYPTO_DISCLAIMER);

  const text = lines.join('\n');
  return {
    text, reportId: `${market}:${reportDate}`,
    summary: { market, reportDate, signals: todaysSignals.length, trades: todaysTrades.length, openPositions: openPositions.length },
  };
}

export interface SendCryptoReportResult {
  market: CryptoMarket; reportDate: string; reportId: string;
  status: CryptoDeliveryRecord['status'] | 'SKIPPED_DUPLICATE';
  messageId: number | null; errorCode: string | null; text?: string;
}

export async function sendCryptoDailyReport(options: {
  market: CryptoMarket; stateDir: string; nowMs: number; dryRun: boolean;
  env?: NodeJS.ProcessEnv; sender?: CryptoTelegramSender; resolveChatId?: (market: CryptoMarket) => string | null;
  reportDate?: string; force?: boolean;
}): Promise<SendCryptoReportResult> {
  const env = options.env ?? process.env;
  const reportDate = options.reportDate ?? cryptoDueReportDate(options.nowMs);
  const reportId = `${options.market}:${reportDate}`;
  const existing = (await readJsonlRecords<CryptoReportRecord>(cryptoReportsPath(options.stateDir))).records;
  if (!options.force && existing.some((r) => r.report_id === reportId && (r.status === 'DELIVERED' || r.status === 'OUTCOME_UNCONFIRMED'))) {
    return { market: options.market, reportDate, reportId, status: 'SKIPPED_DUPLICATE', messageId: null, errorCode: 'ALREADY_SENT' };
  }
  const { text } = await buildCryptoDailyReportText({ market: options.market, reportDate, stateDir: options.stateDir, nowMs: options.nowMs });
  const textHash = createHash('sha256').update(text).digest('hex');
  if (options.dryRun) {
    return { market: options.market, reportDate, reportId, status: 'DRY_RUN', messageId: null, errorCode: null, text };
  }
  const record = async (status: CryptoDeliveryRecord['status'], messageId: number | null, errorCode: string | null): Promise<SendCryptoReportResult> => {
    await fsp.mkdir(options.stateDir, { recursive: true });
    const rec: CryptoReportRecord = {
      report_id: reportId, market: options.market, report_date: reportDate, timezone: 'UTC',
      generated_at: options.nowMs, generated_at_kst: kstIso(options.nowMs),
      status, message_id: messageId, error_code: errorCode, text_hash: textHash, dry_run: false,
    };
    await fsp.appendFile(cryptoReportsPath(options.stateDir), `${JSON.stringify(rec)}\n`, 'utf8');
    return { market: options.market, reportDate, reportId, status, messageId, errorCode };
  };
  if (!cryptoTelegramEnabled(env)) return record('SKIPPED_DISABLED', null, 'BOTTOM_HUNTER_CRYPTO_TELEGRAM_ENABLED_NOT_TRUE');
  const resolve = options.resolveChatId ?? ((market: CryptoMarket) => resolveLaneChatId(market as LaneId, env));
  const chatId = resolve(options.market);
  if (!chatId) return record('NOT_CONFIGURED', null, `ROOM_NOT_CONFIGURED:${options.market === 'SPOT' ? 'TELEGRAM_CRYPTO_SPOT_CHAT_ID' : 'TELEGRAM_CRYPTO_FUTURES_CHAT_ID'}`);
  const sender = options.sender ?? (sendTelegramAlertWithReceipt as unknown as CryptoTelegramSender);
  const dedupeKey = `bottom-hunter-crypto:report:${reportId}`;
  try {
    const result = await sender({
      type: 'intelligence_report', title: `[Bottom Hunter CRYPTO 일일 보고서] ${options.market} ${reportDate}`,
      details: text, dedupeKey, destinationChatId: chatId, market: options.market,
      duplicateWindowMs: 24 * 3600_000, cooldownMs: 0, linkPreview: false,
    });
    if (result.ok) return record('DELIVERED', result.receipt?.messageId ?? null, null);
    if (result.skipped === 'OUTCOME_UNCONFIRMED') return record('OUTCOME_UNCONFIRMED', null, 'TELEGRAM_OUTCOME_UNCONFIRMED');
    if (result.skipped === 'DUPLICATE' || result.skipped === 'COOLDOWN') return record('SKIPPED_DUPLICATE', null, `TELEGRAM_${result.skipped}`);
    return record('FAILED', null, `TELEGRAM_${result.skipped ?? 'DELIVERY_FAILED'}`);
  } catch (error) {
    return record('FAILED', null, error instanceof Error ? error.message.slice(0, 80) : 'TELEGRAM_EXCEPTION');
  }
}
