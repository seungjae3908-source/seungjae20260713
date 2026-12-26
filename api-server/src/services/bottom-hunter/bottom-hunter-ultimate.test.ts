/**
 * Bottom Hunter ULTIMATE 2.0 테스트.
 *
 * 필수 항목: 신호 원장, 시장별 방 분리/잘못된 chat_id, Telegram 오류·타임아웃·재시도·중복 방지,
 * 상태 전이(INVALIDATED/EXPIRED), 가격 추적 정확성·미래 데이터 차단·확정봉, UNKNOWN 전파·결측,
 * 거래일·시간대 경계, 상장폐지, 일일 집계 재현성, 보고서 중복 방지, 재시작 복구·동시 실행·파일 손상,
 * API 가드.
 * 실행: esbuild 번들 후 node --test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { mkdtemp, mkdir, writeFile, readFile, rm, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BOTTOM_HUNTER_PARAMS_VERSION, BOTTOM_HUNTER_SPEC, LANE_CONFIGS, LANE_IDS, type LaneId } from './config';
import {
  EVALUATION_VERSION,
  appendSignalsOnce,
  buildSignalRecord,
  directionForLane,
  latestEvaluations,
  ledgerPaths,
  readJsonl,
  signalIdFor,
  type DeliveryRecord,
  type EvaluationRecord,
  type ReportRecord,
  type SchedulerRunRecord,
  type SignalEventRecord,
  type SignalRecord,
} from './signal-ledger';
import {
  buildExitMessage,
  buildExitTitle,
  buildSignalMessage,
  buildSignalTitle,
  deliverExitAnnouncement,
  deliverSignal,
  laneRoomStatus,
  resolveLaneChatId,
  roomForLane,
  telegramSendingEnabled,
  watchSendingEnabled,
} from './telegram-market';
import {
  HORIZON_SPECS,
  TARGET_CONFIG_STATUS,
  TARGET_HIT_NOTE,
  evaluateHorizon,
  horizonBarsFor,
  latestEvaluationMapFromLedger,
  runOutcomeEvaluation,
  summarizeConversions,
  summarizePerformance,
  type PostBar,
} from './performance';
import {
  buildDailyReportText,
  dateKeyFor,
  dayRangeFor,
  dueReportDate,
  marketTimezone,
  sendDailyReport,
} from './daily-report';
import { laneSessionInfo, readSchedulerState, scanIntervalMsFor, schedulerTick } from './scheduler';
import {
  acquireCycleLock,
  cycleLockPath,
  readCycleLock,
  readSignalViews,
  retryFailedDeliveries,
  runBottomHunterCycle,
} from './cycle-service';
import { scanLane } from './scan-service';
import { bottomHunterRouter } from './router';
import type { TelegramAlertInput, TelegramTrackedAlertResult } from '../telegram-notification.service';
import type { CandidateCard } from './scan-service';
import type { Candle } from './engine';

const DAY = 24 * 3600 * 1000;
const HOUR = 3600 * 1000;

const ROOM_ENV = {
  TELEGRAM_BOT_TOKEN: 'test-bot-token',
  TELEGRAM_KR_STOCK_CHAT_ID: '-1001111111111',
  TELEGRAM_US_STOCK_CHAT_ID: '-1002222222222',
  TELEGRAM_CRYPTO_SPOT_CHAT_ID: '-1003333333333',
  TELEGRAM_CRYPTO_FUTURES_CHAT_ID: '-1004444444444',
  TELEGRAM_PERSONAL_HOLDINGS_CHAT_ID: '-1005555555555',
  TELEGRAM_AUTO_TRADING_CHAT_ID: '-1006666666666',
  BOTTOM_HUNTER_TELEGRAM_ENABLED: 'true',
  BOTTOM_HUNTER_TELEGRAM_WATCH_ENABLED: 'true',
} as NodeJS.ProcessEnv;

type FakeMode = 'ok' | 'throw' | 'failed' | 'timeout' | 'duplicate';

function fakeSender(mode: FakeMode = 'ok', messageId = 9001) {
  const calls: TelegramAlertInput[] = [];
  const sender = async (input: TelegramAlertInput): Promise<TelegramTrackedAlertResult> => {
    calls.push(input);
    if (mode === 'throw') throw new Error('network down');
    if (mode === 'ok') {
      return { ok: true, attempts: 1, receipt: { messageId, messageKind: 'text', renderedText: input.details ?? '', chatId: input.destinationChatId } as any };
    }
    if (mode === 'duplicate') return { ok: false, attempts: 1, skipped: 'DUPLICATE' };
    return { ok: false, attempts: 1, skipped: 'DELIVERY_FAILED', errorCode: mode === 'timeout' ? 'TIMEOUT' : 'TELEGRAM_API_ERROR' };
  };
  return { sender, calls };
}

function makeCard(overrides: {
  market?: LaneId;
  symbol?: string;
  state?: 'EARLY' | 'CONFIRM' | 'WATCH';
  close?: number;
  asof?: string;
  evidence?: Array<{ group: string; label: string; status: 'T' | 'F' | 'U'; detail: string; threshold: string }>;
} = {}): CandidateCard {
  const market = overrides.market ?? 'US';
  const symbol = overrides.symbol ?? 'AAA';
  const evidence = overrides.evidence ?? [
    { group: 'E1', label: '상대강도', status: 'T', detail: 'RS 상위', threshold: '상위 20%' },
    { group: 'E2', label: '거래대금', status: 'T', detail: '거래대금 1.8x', threshold: '1.5x' },
    { group: 'E3', label: '가격구조', status: 'T', detail: '구조 전환', threshold: '종가>구조' },
    { group: 'E4', label: '수급', status: 'U', detail: '수급 데이터 없음', threshold: '순매수' },
    { group: 'E5', label: 'VWAP', status: 'T', detail: 'VWAP 위', threshold: '종가>VWAP' },
    { group: 'E6', label: '거래량', status: 'F', detail: '거래량 부족', threshold: '1.5x' },
  ];
  return {
    card_id: `${market}:${symbol}`,
    spec_version: BOTTOM_HUNTER_SPEC,
    params_version: BOTTOM_HUNTER_PARAMS_VERSION,
    market,
    lane_label: LANE_CONFIGS[market].label,
    symbol,
    name: `${symbol}테스트`,
    timeframe: LANE_CONFIGS[market].primaryTfLabel,
    state: overrides.state ?? 'EARLY',
    detected_at_kst: '2026-12-24T09:00:00+09:00',
    asof_bar_close_kst: overrides.asof ?? '2026-12-24T09:00:00+09:00',
    freshness_sec: 10,
    price: {
      close: overrides.close ?? 100, currency: LANE_CONFIGS[market].currency, atr: 2, atr_pct: 2,
      vwap: 99, poc_proxy: 98, low_n: 95, high_n: 105, swing_low: 94, ret20: 0.05, rs_rank: 0.9,
    },
    evidence: evidence.map((e) => ({ ...e, value: 1, score: 0.5 })) as any,
    missing_confirmations: [{ code: 'CONFIRM_COUNT', label: '확인 요소 부족', status: 'U', detail: '확인 1개' }] as any,
    invalidation: [] as any,
    invalidation_condition_summary: ['종가 < 구조저점 - 0.5×ATR', '종가 < 기준가 × (1-0.08)', '종가 < 기준가 - 1.5×ATR'],
    risks: [],
    score: { total: 72.5, confidence: 0.8, rank: 1, rank_score: 70, top_n: 5 } as any,
    setup: {} as any,
    confirms: {} as any,
    reason: 'fixture',
    reason_codes: [],
    data_quality: {} as any,
    population_ref: `${market}:${symbol}`,
    execution_authority: 'NONE',
    disclaimers: ['매매 지시 아님'],
  } as unknown as CandidateCard;
}

function makeSignal(overrides: Parameters<typeof makeCard>[0] & { now?: number } = {}): SignalRecord {
  const market = overrides.market ?? 'US';
  const now = overrides.now ?? Date.UTC(2026, 11, 24, 0, 0, 0);
  return buildSignalRecord(makeCard(overrides), {
    failPct: LANE_CONFIGS[market].failPct,
    failAtrMult: LANE_CONFIGS[market].failAtrMult,
    paramsVersion: BOTTOM_HUNTER_PARAMS_VERSION,
    specVersion: BOTTOM_HUNTER_SPEC,
    now,
  });
}

function baseEval(signal: SignalRecord, overrides: Partial<EvaluationRecord> = {}): EvaluationRecord {
  return {
    evaluation_id: `${signal.signal_id}:1D`,
    signal_id: signal.signal_id,
    market: signal.market,
    symbol: signal.symbol,
    signal_type: signal.signal_type,
    timeframe: signal.reference_timeframe,
    horizon: '1D',
    horizon_days: 1,
    horizon_bars: 1,
    evaluated_at: signal.emitted_at + DAY,
    evaluated_at_kst: new Date(signal.emitted_at + DAY).toISOString(),
    status: 'EVALUATED',
    direction: signal.direction,
    direction_judgable: signal.direction !== 'UNSPECIFIED',
    direction_correct: true,
    return_pct: 0.05,
    mfe: 0.08,
    mae: -0.02,
    invalidation_hit: false,
    invalidation_hit_bar: null,
    bars_available: 1,
    target_hit: null,
    target_hit_note: TARGET_HIT_NOTE,
    price_snapshots: [],
    evaluation_version: EVALUATION_VERSION,
    ...overrides,
  };
}

// ───────────────────────── 1. 신호 원장 ─────────────────────────

test('원장: buildSignalRecord 필드·signal_id·FUTURES 방향 미확정·무효화 규칙', () => {
  const signal = makeSignal({ market: 'US', symbol: 'AAA', state: 'EARLY' });
  assert.equal(signal.ledger_version, 'bh-ledger-v1');
  assert.equal(signal.evaluation_version, 'bh-eval-v1');
  assert.equal(signal.signal_id, `US:AAA:${signal.reference_bar_time}:EARLY`);
  assert.ok(signal.signal_id.startsWith('US:AAA:'));
  assert.equal(signal.direction, 'LONG');
  assert.equal(signal.reference_price, 100);
  assert.equal(signal.confirmed_evidence.length, 4);
  assert.deepEqual(signal.unknown_evidence.map((e) => e.group), ['E4']);
  assert.equal(signal.evidence_status.length, 6);
  assert.equal(signal.missing_evidence.length, 1);
  // 무효화 가격 = 세 후보 중 최댓값(가장 보수적)
  const levels = [94 - 0.5 * 2, 100 * (1 - 0.08), 100 - 1.5 * 2];
  assert.equal(signal.invalidation_rule.invalidation_price, Math.max(...levels));
  assert.equal(signal.invalidation_rule.description.length, 3);
  assert.equal(signal.telegram_delivery_status, 'PENDING');
  assert.equal(signal.outcome_status, 'PENDING');
  assert.deepEqual(signal.price_snapshots, []);

  const futures = makeSignal({ market: 'FUTURES', symbol: 'BTCUSDT' });
  assert.equal(futures.direction, 'UNSPECIFIED', 'FUTURES 는 방향 판정 근거가 없으므로 LONG/SHORT 를 임의 생성하지 않는다');
  assert.ok(futures.direction_basis.includes('방향 미확정') || futures.direction_basis.includes('미연결'));
  const dir = directionForLane('FUTURES');
  assert.equal(dir.direction, 'UNSPECIFIED');
  assert.equal(signalIdFor('KR', '005930', 1700000000000, 'CONFIRM'), 'KR:005930:1700000000000:CONFIRM');
});

test('원장: appendSignalsOnce 중복 무시, 실패 발송 신호도 모집단에 보존', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bh-ledger-'));
  try {
    const s1 = makeSignal({ symbol: 'AAA' });
    const s2 = makeSignal({ symbol: 'BBB' });
    const fresh1 = await appendSignalsOnce(dir, [s1, s2]);
    assert.equal(fresh1.length, 2);
    const fresh2 = await appendSignalsOnce(dir, [s1, makeSignal({ symbol: 'CCC' })]);
    assert.equal(fresh2.length, 1);
    assert.equal(fresh2[0].symbol, 'CCC');
    const stored = (await readJsonl<SignalRecord>(ledgerPaths(dir).signals)).records;
    assert.equal(stored.length, 3);

    // 발송 실패를 기록해도 signals.jsonl 의 신호는 그대로 남는다.
    const sender = fakeSender('failed').sender;
    const outcome = await deliverSignal(s1, { stateDir: dir, dryRun: false, env: ROOM_ENV, sender });
    assert.equal(outcome.status, 'FAILED');
    const after = (await readJsonl<SignalRecord>(ledgerPaths(dir).signals)).records;
    assert.ok(after.some((s) => s.signal_id === s1.signal_id), '발송 실패 신호는 모집단에서 삭제하지 않는다');
    const views = await readSignalViews({ stateDir: dir });
    const v = views.signals.find((x) => x.signal_id === s1.signal_id);
    assert.equal(v?.latest_delivery_status, 'FAILED');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('원장: readJsonl 손상 라인 건너뛰기 + 파일 없음 구분', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bh-jsonl-'));
  try {
    const missing = await readJsonl<SignalRecord>(ledgerPaths(dir).signals);
    assert.equal(missing.found, false);
    assert.equal(missing.records.length, 0);
    assert.equal(missing.corruptLines, 0);

    const s1 = makeSignal({ symbol: 'AAA' });
    const s2 = makeSignal({ symbol: 'BBB' });
    await appendFile(ledgerPaths(dir).signals, `${JSON.stringify(s1)}\n{"broken": \n${JSON.stringify(s2)}\n`, 'utf8');
    const res = await readJsonl<SignalRecord>(ledgerPaths(dir).signals);
    assert.equal(res.found, true);
    assert.equal(res.corruptLines, 1);
    assert.equal(res.records.length, 2);
    void s1;
    void s2;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ───────────────────────── 2. Telegram 방 분리·메시지 ─────────────────────────

test('Telegram 방: 시장별 전용 방 매핑, 6방 격리 실패·미설정 시 임의 chat_id 대체 금지', () => {
  assert.equal(roomForLane('KR'), 'KR_STOCK_ROOM');
  assert.equal(roomForLane('US'), 'US_STOCK_ROOM');
  assert.equal(roomForLane('SPOT'), 'CRYPTO_SPOT_ROOM');
  assert.equal(roomForLane('FUTURES'), 'CRYPTO_FUTURES_ROOM');

  const ids = LANE_IDS.map((lane) => resolveLaneChatId(lane, ROOM_ENV));
  assert.deepEqual(ids, ['-1001111111111', '-1002222222222', '-1003333333333', '-1004444444444']);
  assert.equal(new Set(ids).size, 4, '각 시장은 서로 다른 전용 방을 사용한다');

  // 중복 chat_id(잘못된 설정) → 6방 격리 실패 → 모든 레인 null
  const dupEnv = { ...ROOM_ENV, TELEGRAM_US_STOCK_CHAT_ID: ROOM_ENV.TELEGRAM_KR_STOCK_CHAT_ID };
  for (const lane of LANE_IDS) assert.equal(resolveLaneChatId(lane, dupEnv), null, '중복 chat_id 는 사용하지 않는다');
  const status = laneRoomStatus('US', dupEnv);
  assert.equal(status.configured, false);
  assert.equal(status.isolationOk, false);

  // 한 방 미설정 → 그 레인만 null, 다른 레인은 정상
  const missingEnv = { ...ROOM_ENV, TELEGRAM_CRYPTO_FUTURES_CHAT_ID: '  ' };
  assert.equal(resolveLaneChatId('FUTURES', missingEnv), null);
  assert.deepEqual(resolveLaneChatId('KR', missingEnv), '-1001111111111');
  const futStatus = laneRoomStatus('FUTURES', missingEnv);
  assert.equal(futStatus.missingEnvKey, 'TELEGRAM_CRYPTO_FUTURES_CHAT_ID');
  assert.equal(futStatus.botTokenPresent, true);

  // 레거시 공용 방으로 fallback 하지 않는다
  const legacyOnly = { TELEGRAM_STOCK_CHAT_ID: '-1009999999999', TELEGRAM_CRYPTO_CHAT_ID: '-1008888888888' } as NodeJS.ProcessEnv;
  assert.equal(resolveLaneChatId('KR', legacyOnly), null);
  assert.equal(resolveLaneChatId('SPOT', legacyOnly), null);
});

test('Telegram 메시지: KR/US·SPOT·FUTURES 형식, UNKNOWN 비승격, 방향 미확정, 면책 문구', () => {
  const disclaimer = '매매 지시';
  const kr = makeSignal({ market: 'KR', symbol: '005930', state: 'CONFIRM' });
  const krText = buildSignalMessage(kr, 101);
  for (const token of ['종목', '005930', 'CONFIRM', '탐지 시각', '기준봉', '탐지 가격', '현재 가격', 'Bottom Hunter 점수', '확인된 근거', '판정 불가(UNKNOWN) 근거', '부족한 확인 항목', '무효화 조건', '신선도', '신호 ID']) {
    assert.ok(krText.includes(token), `KR 메시지에 ${token} 포함`);
  }
  assert.ok(krText.includes(disclaimer));
  assert.ok(krText.includes('executionAuthority=NONE'));
  assert.ok(krText.includes('UNKNOWN'), '판정 불가 근거를 UNKNOWN 으로 표시');
  // 확인된 근거 줄에는 T 근거(E1/E2/E3/E5)만, U 근거(E4)는 별도 줄
  const confirmedLine = krText.split('\n').find((l) => l.startsWith('[확인된 근거]'))!;
  assert.ok(!confirmedLine.includes('E4'), 'UNKNOWN 근거를 확인된 근거로 표시하지 않는다');
  const unknownLine = krText.split('\n').find((l) => l.startsWith('[판정 불가(UNKNOWN) 근거]'))!;
  assert.ok(unknownLine.includes('E4'));
  assert.ok(buildSignalTitle(kr).includes('CONFIRM'));

  const spot = makeSignal({ market: 'SPOT', symbol: 'KRW-BTC' });
  const spotText = buildSignalMessage(spot, 50000000);
  for (const token of ['거래쌍', 'KRW-BTC', '거래량·수급', 'VWAP 상태', '위험', '신호 ID', disclaimer]) {
    assert.ok(spotText.includes(token), `SPOT 메시지에 ${token} 포함`);
  }

  const fut = makeSignal({ market: 'FUTURES', symbol: 'BTCUSDT' });
  const futText = buildSignalMessage(fut, 90000);
  for (const token of ['계약', 'BTCUSDT', '방향 미확정', 'OI/CVD/펀딩', '청산 위험', '레버리지 권유 없음', '신호 ID', disclaimer]) {
    assert.ok(futText.includes(token), `FUTURES 메시지에 ${token} 포함`);
  }
  const dirLine = futText.split('\n').find((l) => l.startsWith('[방향]'))!;
  assert.ok(dirLine.includes('방향 미확정'));
  assert.ok(!/^\[방향\]\s*(LONG|SHORT)\b/.test(dirLine), '근거 없는 LONG/SHORT 를 만들지 않는다');
  assert.ok(!futText.includes('레버리지 추천') && !futText.includes('레버리지 사용을 권장'));
});

// ───────────────────────── 3. 발송·재시도·중복·종료 알림 ─────────────────────────

test('deliverSignal: dry-run·비활성·미설정·전송오류·타임아웃·성공·중복 차단 + 시장별 방 분리', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bh-deliver-'));
  try {
    // dry-run: sender 호출 없음, DRY_RUN 기록(성공 위장 금지)
    const sDry = makeSignal({ symbol: 'DRY' });
    const drySender = fakeSender('ok');
    const dryOut = await deliverSignal(sDry, { stateDir: dir, dryRun: true, env: ROOM_ENV, sender: drySender.sender });
    assert.equal(dryOut.status, 'DRY_RUN');
    assert.equal(drySender.calls.length, 0);
    assert.equal(dryOut.messageId, null);

    // ENV 비활성
    const disabledOut = await deliverSignal(makeSignal({ symbol: 'DIS' }), {
      stateDir: dir, dryRun: false, env: { ...ROOM_ENV, BOTTOM_HUNTER_TELEGRAM_ENABLED: 'false' }, sender: fakeSender('ok').sender,
    });
    assert.equal(disabledOut.status, 'SKIPPED_DISABLED');
    assert.equal(disabledOut.errorCode, 'BOTTOM_HUNTER_TELEGRAM_ENABLED_NOT_TRUE');
    assert.equal(telegramSendingEnabled(ROOM_ENV), true);

    // 방 미설정 → NOT_CONFIGURED, sender 호출 없음
    const noRoomSender = fakeSender('ok');
    const noRoomOut = await deliverSignal(makeSignal({ market: 'US', symbol: 'NOROOM' }), {
      stateDir: dir, dryRun: false, env: { ...ROOM_ENV, TELEGRAM_US_STOCK_CHAT_ID: '' }, sender: noRoomSender.sender,
    });
    assert.equal(noRoomOut.status, 'NOT_CONFIGURED');
    assert.ok(noRoomOut.errorCode?.includes('ROOM_NOT_CONFIGURED:TELEGRAM_US_STOCK_CHAT_ID'));
    assert.equal(noRoomSender.calls.length, 0);

    // 잘못된/중복 chat_id → 격리 실패 → NOT_CONFIGURED(임의 대체 금지)
    const dupSender = fakeSender('ok');
    const dupOut = await deliverSignal(makeSignal({ market: 'US', symbol: 'DUP' }), {
      stateDir: dir, dryRun: false, env: { ...ROOM_ENV, TELEGRAM_US_STOCK_CHAT_ID: ROOM_ENV.TELEGRAM_KR_STOCK_CHAT_ID }, sender: dupSender.sender,
    });
    assert.equal(dupOut.status, 'NOT_CONFIGURED');
    assert.equal(dupSender.calls.length, 0);

    // 전송 예외
    const throwOut = await deliverSignal(makeSignal({ symbol: 'ERR' }), {
      stateDir: dir, dryRun: false, env: ROOM_ENV, sender: fakeSender('throw').sender,
    });
    assert.equal(throwOut.status, 'FAILED');
    assert.ok(throwOut.errorCode?.startsWith('SENDER_THREW'));

    // 타임아웃(API 오류 코드) → FAILED
    const timeoutOut = await deliverSignal(makeSignal({ symbol: 'TMO' }), {
      stateDir: dir, dryRun: false, env: ROOM_ENV, sender: fakeSender('timeout').sender,
    });
    assert.equal(timeoutOut.status, 'FAILED');
    assert.equal(timeoutOut.errorCode, 'TIMEOUT');

    // 성공 + 시장별 방 분리(4개 레인이 각자 다른 chat_id 로)
    const okSender = fakeSender('ok', 777);
    for (const lane of LANE_IDS) {
      const out = await deliverSignal(makeSignal({ market: lane, symbol: `SEP-${lane}` }), {
        stateDir: dir, dryRun: false, env: ROOM_ENV, sender: okSender.sender,
      });
      assert.equal(out.status, 'DELIVERED');
      assert.equal(out.messageId, 777);
    }
    assert.deepEqual(
      okSender.calls.map((c) => c.destinationChatId),
      ['-1001111111111', '-1002222222222', '-1003333333333', '-1004444444444'],
    );
    assert.ok(okSender.calls.every((c) => c.type === 'intelligence_report'));

    // 중복 발송 금지: 같은 signal_id 재시도는 sender 호출 없이 SKIPPED_DUPLICATE
    const sDup = makeSignal({ market: 'KR', symbol: 'SEP-KR' });
    const beforeCalls = okSender.calls.length;
    const dupSecond = await deliverSignal(sDup, { stateDir: dir, dryRun: false, env: ROOM_ENV, sender: okSender.sender });
    assert.equal(dupSecond.status, 'SKIPPED_DUPLICATE');
    assert.equal(okSender.calls.length, beforeCalls, '이미 발송된 신호는 다시 보내지 않는다');

    const deliveries = (await readJsonl<DeliveryRecord>(ledgerPaths(dir).deliveries)).records;
    assert.ok(deliveries.some((d) => d.status === 'DRY_RUN' && d.dry_run === true));
    assert.equal(deliveries.some((d) => d.status === 'DRY_RUN' && d.message_id !== null), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('deliverSignal: WATCH 는 별도 설정에서만 발송, 실패 재시도는 최대 3회', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bh-watch-'));
  try {
    const watchNoEnv = { ...ROOM_ENV, BOTTOM_HUNTER_TELEGRAM_WATCH_ENABLED: 'false' } as NodeJS.ProcessEnv;
    assert.equal(watchSendingEnabled(watchNoEnv), false);
    const watchSender = fakeSender('ok');
    const watchOut = await deliverSignal(makeSignal({ market: 'KR', symbol: 'WATCH1', state: 'WATCH' }), {
      stateDir: dir, dryRun: false, env: watchNoEnv, sender: watchSender.sender,
    });
    assert.equal(watchOut.status, 'SKIPPED_DISABLED');
    assert.equal(watchOut.errorCode, 'WATCH_SENDING_DISABLED');
    assert.equal(watchSender.calls.length, 0);

    // 실패 1회 → 재시도(2회째) → 3회째 실패 → 4회째는 재시도 중단
    const signal = makeSignal({ market: 'KR', symbol: 'RETRY1' });
    const signal2 = makeSignal({ market: 'KR', symbol: 'RETRY2' });
    await appendSignalsOnce(dir, [signal, signal2]);
    const failSender = fakeSender('failed');
    const first = await deliverSignal(signal, { stateDir: dir, dryRun: false, env: ROOM_ENV, sender: failSender.sender });
    assert.equal(first.status, 'FAILED');

    const r1 = await retryFailedDeliveries({ stateDir: dir, dryRun: false, env: ROOM_ENV, sender: failSender.sender, now: Date.now() });
    assert.equal(r1.attempted, 1);
    assert.equal(r1.deliveries[0].status, 'FAILED');
    const r2 = await retryFailedDeliveries({ stateDir: dir, dryRun: false, env: ROOM_ENV, sender: failSender.sender, now: Date.now() + 1000 });
    assert.equal(r2.attempted, 1);
    const r3 = await retryFailedDeliveries({ stateDir: dir, dryRun: false, env: ROOM_ENV, sender: failSender.sender, now: Date.now() + 2000 });
    assert.equal(r3.attempted, 0, '같은 키의 실패가 3회에 도달하면 재시도하지 않는다');
    assert.equal(failSender.calls.length, 3);

    // 재시도 성공 시나리오: 실패 후 성공하면 이후 재시도 대상에서 빠진다
    await deliverSignal(signal2, { stateDir: dir, dryRun: false, env: ROOM_ENV, sender: fakeSender('failed').sender });
    const okSender = fakeSender('ok', 555);
    const retried = await retryFailedDeliveries({ stateDir: dir, dryRun: false, env: ROOM_ENV, sender: okSender.sender, now: Date.now() + 3000 });
    assert.ok(retried.deliveries.some((d) => d.signal_id === signal2.signal_id && d.status === 'DELIVERED'));
    const again = await retryFailedDeliveries({ stateDir: dir, dryRun: false, env: ROOM_ENV, sender: okSender.sender, now: Date.now() + 4000 });
    assert.ok(!again.deliveries.some((d) => d.signal_id === signal2.signal_id), '성공한 키는 재시도하지 않는다');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('deliverExitAnnouncement: INVALIDATED/EXPIRED 알림·면책·중복 차단', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bh-exit-'));
  try {
    const signal = makeSignal({ market: 'KR', symbol: '005930' });
    await appendSignalsOnce(dir, [signal]);
    const event: SignalEventRecord = {
      event_id: `KR:005930:${signal.reference_bar_time}:INVALIDATED`,
      signal_id: signal.signal_id,
      market: 'KR',
      symbol: '005930',
      kind: 'INVALIDATED',
      at: signal.emitted_at + DAY,
      at_kst: new Date(signal.emitted_at + DAY).toISOString(),
      bar_time: signal.reference_bar_time + DAY,
      price: 80,
      reason_codes: ['SWING_LOW_BREAK'],
    };
    assert.ok(buildExitTitle(event).includes('무효화'));
    const msg = buildExitMessage(event, signal);
    assert.ok(msg.includes('INVALIDATED'));
    assert.ok(msg.includes('매매 지시'));
    assert.ok(msg.includes(signal.signal_id));

    const sender = fakeSender('ok', 321);
    const out = await deliverExitAnnouncement(event, signal, { stateDir: dir, dryRun: false, env: ROOM_ENV, sender: sender.sender });
    assert.equal(out.status, 'DELIVERED');
    assert.equal(out.recorded.kind, 'INVALIDATED');
    assert.equal(sender.calls.length, 1);
    assert.ok(sender.calls[0].details?.includes('무효화'));
    const again = await deliverExitAnnouncement(event, signal, { stateDir: dir, dryRun: false, env: ROOM_ENV, sender: sender.sender });
    assert.equal(again.status, 'SKIPPED_DUPLICATE');
    assert.equal(sender.calls.length, 1);

    const expired: SignalEventRecord = { ...event, event_id: `KR:005930:${signal.reference_bar_time}:EXPIRED`, kind: 'EXPIRED' };
    assert.ok(buildExitTitle(expired).includes('만료'));
    const expOut = await deliverExitAnnouncement(expired, signal, { stateDir: dir, dryRun: false, env: ROOM_ENV, sender: sender.sender });
    assert.equal(expOut.status, 'DELIVERED');
    assert.equal(sender.calls.length, 2);
    assert.equal(expOut.recorded.room, 'KR_STOCK_ROOM');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ───────────────────────── 4. 가격 추적·성과 평가 ─────────────────────────

function barsAfter(refTime: number, count: number, startPrice: number, step: number, barMs = DAY): PostBar[] {
  const bars: PostBar[] = [];
  for (let i = 0; i < count; i++) {
    const close = startPrice + step * (i + 1);
    bars.push({
      time: refTime + (i + 1) * barMs,
      open: close - step,
      high: close + 2,
      low: close - 3,
      close,
      volume: 1000,
    });
  }
  return bars;
}

test('성과 평가: Look-ahead 차단·확정봉만 사용·horizon 봉 수·MFE/MAE·무효화·방향미확정', () => {
  // horizonBarsFor: 1D/4H/60m
  assert.equal(horizonBarsFor('1D', 1), 1);
  assert.equal(horizonBarsFor('4H', 1), 6);
  assert.equal(horizonBarsFor('60m', 3), 72);
  assert.equal(horizonBarsFor('1D', 30), 30);

  const signal = makeSignal({ market: 'US', symbol: 'AAA', close: 100 });
  const spec1D = HORIZON_SPECS.find((h) => h.horizon === '1D')!;
  // 기준봉 시각 이하(이전 봉)와 미래 데이터 혼입 시도: postBars 에 기준봉/이전봉을 넣어도 필터된다.
  const lookAhead = [
    { time: signal.reference_bar_time, open: 100, high: 999, low: 1, close: 500, volume: 1 },
    { time: signal.reference_bar_time - DAY, open: 100, high: 999, low: 1, close: 500, volume: 1 },
  ];
  const notDue = evaluateHorizon(signal, spec1D, lookAhead, { now: signal.emitted_at + HOUR, universeHasSymbol: true });
  assert.equal(notDue.status, 'NOT_DUE');
  assert.equal(notDue.return_pct, null);
  assert.equal(notDue.bars_available, 0, '기준봉 이하 봉은 평가에 포함하지 않는다');
  assert.equal(notDue.target_hit, null);

  // 확정봉 1개: 100 → 108 (+8%), high 110(+10%), low 97(-3%)
  const bars: PostBar[] = [
    { time: signal.reference_bar_time + DAY, open: 100, high: 110, low: 97, close: 108, volume: 1 },
    { time: signal.reference_bar_time + 2 * DAY, open: 108, high: 130, low: 100, close: 120, volume: 1 },
  ];
  const evaluated = evaluateHorizon(signal, spec1D, bars, { now: signal.emitted_at + 2 * DAY, universeHasSymbol: true });
  assert.equal(evaluated.status, 'EVALUATED');
  assert.equal(evaluated.direction_correct, true);
  assert.ok(Math.abs((evaluated.return_pct ?? 0) - 0.08) < 1e-9);
  assert.ok(Math.abs((evaluated.mfe ?? 0) - 0.10) < 1e-9, 'MFE 는 horizon 구간(1봉)만 사용: 두 번째 봉 130 미포함');
  assert.ok(Math.abs((evaluated.mae ?? 0) - -0.03) < 1e-9);
  assert.equal(evaluated.invalidation_hit, false);
  assert.equal(evaluated.price_snapshots.length, 1);
  assert.equal(evaluated.price_snapshots[0].close, 108);
  assert.equal(evaluated.target_hit, null);
  assert.equal(evaluated.target_hit_note, TARGET_HIT_NOTE);

  // 무효화 조건 도달: invalidation_price = max(93, 92, 97) = 97 → 종가 95 < 97
  assert.equal(signal.invalidation_rule.invalidation_price, 97);
  const invBars: PostBar[] = [{ time: signal.reference_bar_time + DAY, open: 100, high: 101, low: 94, close: 95, volume: 1 }];
  const invEval = evaluateHorizon(signal, spec1D, invBars, { now: signal.emitted_at + 2 * DAY, universeHasSymbol: true });
  assert.equal(invEval.status, 'EVALUATED');
  assert.equal(invEval.invalidation_hit, true);
  assert.equal(invEval.invalidation_hit_bar, 1);
  assert.equal(invEval.direction_correct, false, '종가 95 < 기준가 100');

  // FUTURES(방향 미확정)는 성공/실패로 강제 분류하지 않는다. FUTURES 기준봉은 4H → 1D horizon = 6봉
  const fut = makeSignal({ market: 'FUTURES', symbol: 'BTCUSDT', close: 100 });
  assert.equal(fut.reference_timeframe, '4H');
  const futBars = barsAfter(fut.reference_bar_time, 6, 100, 1, 4 * HOUR);
  const futEval = evaluateHorizon(fut, spec1D, futBars, { now: fut.emitted_at + 2 * DAY, universeHasSymbol: true });
  assert.equal(futEval.status, 'EVALUATED');
  assert.equal(futEval.direction_judgable, false);
  assert.equal(futEval.direction_correct, null, '방향 미확정 신호를 성공/실패로 강제 분류하지 않는다');
  assert.ok((futEval.return_pct ?? 0) > 0);
});

test('성과 평가: NOT_DUE/IN_PROGRESS/DATA_MISSING/DELISTED 분리, 상장폐지 오분류 방지', () => {
  const signal = makeSignal({ market: 'US', symbol: 'AAA', close: 100 });
  const spec30 = HORIZON_SPECS.find((h) => h.horizon === '30D')!;
  // 30봉 중 5봉만 있고 아직 30일 기간 미도래
  const partial = barsAfter(signal.reference_bar_time, 5, 100, 1);
  const notDue = evaluateHorizon(signal, spec30, partial, { now: signal.emitted_at + 5 * DAY, universeHasSymbol: true });
  assert.equal(notDue.status, 'NOT_DUE');
  // 기간은 지났고(30일 후) 데이터는 27봉에서 신선하게 멈춘 상태 → 진행 중
  const partial27 = barsAfter(signal.reference_bar_time, 27, 100, 1);
  const inProgress = evaluateHorizon(signal, spec30, partial27, { now: signal.reference_bar_time + 31 * DAY, universeHasSymbol: true });
  assert.equal(inProgress.status, 'IN_PROGRESS');
  // 기간도 지났는데 데이터가 7일 이상 멈춘 경우 → DATA_MISSING
  const dataMissing = evaluateHorizon(signal, spec30, partial, { now: signal.reference_bar_time + 40 * DAY, universeHasSymbol: true });
  assert.equal(dataMissing.status, 'DATA_MISSING');
  // 유니버스에서 사라졌고 데이터도 없음 → DELISTED
  const delistedNow = signal.reference_bar_time + 40 * DAY;
  const delisted = evaluateHorizon(signal, spec30, [], { now: delistedNow, universeHasSymbol: false });
  assert.equal(delisted.status, 'DELISTED');
  // 유니버스에 있으나 데이터 없음 → DELISTED 아님(DATA_MISSING)
  const notDelisted = evaluateHorizon(signal, spec30, [], { now: delistedNow, universeHasSymbol: true });
  assert.notEqual(notDelisted.status, 'DELISTED');
});

test('집계: 적중률 분모=성공+실패, 진행중·결측·상장폐지·방향미확정은 별도 카운트, 전환율', () => {
  const now = Date.UTC(2026, 11, 24, 0, 0, 0);
  const s1 = makeSignal({ market: 'US', symbol: 'S1', now });
  const s2 = makeSignal({ market: 'US', symbol: 'S2', now });
  const s3 = makeSignal({ market: 'US', symbol: 'S3', now });
  const s4 = makeSignal({ market: 'US', symbol: 'S4', now });
  const fut = makeSignal({ market: 'FUTURES', symbol: 'F1', now });
  const evalMap = new Map<string, EvaluationRecord>();
  // 1D: 성공 1, 실패 1, 진행중 1, 데이터결측 1, 방향미확정 1 (horizon 별로 다르게)
  const add = (sig: SignalRecord, horizon: '1D' | '3D', overrides: Partial<EvaluationRecord>) => {
    const row = baseEval(sig, { horizon, evaluation_id: `${sig.signal_id}:${horizon}`, ...overrides });
    evalMap.set(row.evaluation_id, row);
  };
  add(s1, '1D', { status: 'EVALUATED', direction_correct: true });
  add(s2, '1D', { status: 'EVALUATED', direction_correct: false });
  add(s3, '1D', { status: 'IN_PROGRESS', direction_correct: null });
  add(s4, '1D', { status: 'DATA_MISSING', direction_correct: null, return_pct: null, mfe: null, mae: null });
  add(fut, '1D', { status: 'EVALUATED', direction_correct: null, direction_judgable: false, direction: 'UNSPECIFIED' });
  add(s1, '3D', { status: 'EVALUATED', direction_correct: true });

  const usPerf = summarizePerformance([s1, s2, s3, s4], evalMap, { label: '전체', market: 'US' });
  const h1 = usPerf.horizons.find((h) => h.horizon === '1D')!;
  assert.equal(h1.total, 4);
  assert.equal(h1.evaluated, 2);
  assert.equal(h1.success, 1);
  assert.equal(h1.failure, 1);
  assert.equal(h1.in_progress, 1);
  assert.equal(h1.data_missing, 1);
  assert.equal(h1.hit_rate, 0.5);
  assert.equal(h1.hit_rate_denominator, 2, '분모는 성공+실패만');
  assert.equal(h1.target_hit_rate, null, '방향 적중률과 목표 도달률을 섞지 않는다');
  assert.ok(h1.target_hit_note.includes('미승인'));
  assert.equal(TARGET_CONFIG_STATUS, 'NOT_REGISTERED_AWAITING_APPROVAL');
  // 진행중·결측은 total 에서 빠지지 않고 별도로 표시된다
  assert.equal(h1.evaluated + h1.in_progress + h1.data_missing + h1.not_due + h1.delisted, h1.total);

  // FUTURES: 방향미확정은 not_judgable, 적중률 분모 0 → null (0% 위장 금지)
  const futPerf = summarizePerformance([fut], evalMap, { label: '전체', market: 'FUTURES' });
  const fh = futPerf.horizons.find((h) => h.horizon === '1D')!;
  assert.equal(fh.evaluated, 1);
  assert.equal(fh.not_judgable, 1);
  assert.equal(fh.hit_rate, null);
  assert.equal(fh.hit_rate_denominator, 0);

  // 전환율: EARLY → CONFIRM 전환, CONFIRM 이후 무효화
  const early = makeSignal({ market: 'US', symbol: 'E1', state: 'EARLY', now: now - DAY, asof: '2026-12-23T09:00:00+09:00' });
  const earlyConverted = makeSignal({ market: 'US', symbol: 'E1', state: 'CONFIRM', now, asof: '2026-12-24T09:00:00+09:00' });
  const confirm = makeSignal({ market: 'US', symbol: 'C1', state: 'CONFIRM', now });
  const events: SignalEventRecord[] = [
    { event_id: 'e1', signal_id: earlyConverted.signal_id, market: 'US', symbol: 'E1', kind: 'INVALIDATED', at: now, at_kst: '', bar_time: null, price: 90, reason_codes: [] },
    { event_id: 'c1', signal_id: confirm.signal_id, market: 'US', symbol: 'C1', kind: 'INVALIDATED', at: now, at_kst: '', bar_time: null, price: 90, reason_codes: [] },
  ];
  const conv = summarizeConversions([early, earlyConverted, confirm], events, { market: 'US' });
  assert.equal(conv.early_total, 1);
  assert.equal(conv.early_converted_to_confirm, 1);
  assert.equal(conv.conversion_rate, 1);
  assert.equal(conv.confirm_total, 2);
  assert.equal(conv.confirm_invalidated, 2);
  assert.equal(conv.confirm_invalidation_rate, 1);
});

test('runOutcomeEvaluation: 발송 실패 신호도 평가, 캔들 없으면 DATA_MISSING, 확정봉만·미래봉 배제, persist', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bh-eval-'));
  try {
    const dataRoot = path.join(dir, 'data');
    const stateDir = path.join(dataRoot, 'bottom-hunter');
    await mkdir(path.join(dataRoot, 'indicator-research', 'candles-all', 'US'), { recursive: true });
    // 기준봉 2026-12-23 (US 1D), 신호 발생 now 기준
    const barClose = Date.UTC(2026, 11, 24, 0, 0, 0);
    const refBarTime = barClose - DAY;
    const signal = makeSignal({ market: 'US', symbol: 'AAA', close: 100, asof: new Date(barClose).toISOString() });
    assert.equal(signal.reference_bar_time, refBarTime);

    // 케andle: 기준봉 다음 확정봉 1개(+5%) + 아직 진행 중인 봉(now 이후 종료, 급등 500) → 진행봉은 배제되어야 한다.
    const now = refBarTime + 2 * DAY + 12 * HOUR; // 진행 중 봉: time = refBarTime+2D, closes at +3D > now
    const rows: Candle[] = [
      { time: refBarTime, open: 99, high: 101, low: 98, close: 100, volume: 1000 },
      { time: refBarTime + DAY, open: 100, high: 107, low: 99, close: 105, volume: 1000 },
      { time: refBarTime + 2 * DAY, open: 105, high: 600, low: 104, close: 500, volume: 1000 },
    ];
    await writeFile(
      path.join(dataRoot, 'indicator-research', 'candles-all', 'US', 'AAA_1D.json'),
      JSON.stringify({ lane: 'US', symbol: 'AAA', timeframe: '_1D.json', source: 'fixture', rows }),
      'utf8',
    );
    const universePath = path.join(dataRoot, 'bottom-hunter', 'universe.json');
    await mkdir(path.dirname(universePath), { recursive: true });
    await writeFile(universePath, JSON.stringify({ lanes: { US: { symbols: [{ symbol: 'AAA' }] } } }), 'utf8');

    // 발송 실패 상태의 신호도 평가 대상이다(원장에 존재하면).
    const failedSender = fakeSender('failed').sender;
    const out = await deliverSignal(signal, { stateDir, dryRun: false, env: ROOM_ENV, sender: failedSender });
    assert.equal(out.status, 'FAILED');
    await appendSignalsOnce(stateDir, [signal]);
    // 캔들 파일이 없는 신호(상장폐지 아님 → DATA_MISSING)
    const noCandle = makeSignal({ market: 'US', symbol: 'NOCANDLE', close: 50, asof: new Date(barClose).toISOString() });
    await appendSignalsOnce(stateDir, [noCandle]);

    const result = await runOutcomeEvaluation({ now, dataRoot, stateDir, universePath, persist: true });
    assert.equal(result.evaluatedSignals, 2);
    assert.equal(result.rows.length, 10, '신호 2건 × horizon 5개');
    const oneDay = result.rows.filter((r) => r.signal_id === signal.signal_id && r.horizon === '1D');
    assert.equal(oneDay.length, 1);
    const r1 = oneDay[0];
    assert.equal(r1.status, 'EVALUATED');
    // 진행 중 봉(500)이 섞이면 return_pct 가 +400% 가 되어버린다 → 확정봉만(+5%) 사용 확인
    assert.ok(Math.abs((r1.return_pct ?? 0) - 0.05) < 1e-9, `진행봉 배제: return_pct=${r1.return_pct}`);
    assert.ok(Math.abs((r1.mfe ?? 0) - 0.07) < 1e-9);

    const missing = result.rows.filter((r) => r.signal_id === noCandle.signal_id);
    assert.equal(missing.length, 5);
    assert.ok(missing.every((r) => r.status === 'DATA_MISSING'), '캔들 파일 없음은 DATA_MISSING(실패/0 아님)');

    // persist: evaluations.jsonl 에 기록, 재평가는 최신 평가만 유지
    const stored = (await readJsonl<EvaluationRecord>(ledgerPaths(stateDir).evaluations)).records;
    assert.equal(stored.length, 10);
    const latest = latestEvaluationMapFromLedger(stored);
    assert.equal(latest.get(`${signal.signal_id}:1D`)?.status, 'EVALUATED');

    const views = await readSignalViews({ stateDir });
    const view = views.signals.find((v) => v.signal_id === signal.signal_id)!;
    assert.equal(view.evaluation_summary.evaluated, 1, '1D 평가 완료, 나머지 horizon 은 진행중/미도래');
    assert.equal(view.evaluation_summary.pending, 4);
    assert.equal(view.latest_delivery_status, 'FAILED');
    void latestEvaluations;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ───────────────────────── 5. 일일 보고서 ─────────────────────────

test('일일 보고서: 시간대(KR/US/UTC) 날짜 경계와 dueReportDate', () => {
  assert.equal(marketTimezone('KR'), 'Asia/Seoul');
  assert.equal(marketTimezone('US'), 'America/New_York');
  assert.equal(marketTimezone('SPOT'), 'UTC');
  assert.equal(marketTimezone('FUTURES'), 'UTC');

  // KR 2026-12-24 하루 = 2026-12-23T15:00Z ~ 2026-12-24T15:00Z
  const krRange = dayRangeFor('KR', '2026-12-24')!;
  assert.equal(krRange.start, Date.UTC(2026, 11, 23, 15, 0, 0));
  assert.equal(krRange.end, Date.UTC(2026, 11, 24, 15, 0, 0));
  assert.equal(dateKeyFor('KR', Date.UTC(2026, 11, 23, 14, 59, 59)), '2026-12-23');
  assert.equal(dateKeyFor('KR', Date.UTC(2026, 11, 23, 15, 0, 0)), '2026-12-24');

  // US 2026-12-24 (EST = UTC-5) = 2026-12-24T05:00Z ~ 2026-12-25T05:00Z
  const usRange = dayRangeFor('US', '2026-12-24')!;
  assert.equal(usRange.start, Date.UTC(2026, 11, 24, 5, 0, 0));
  assert.equal(usRange.end, Date.UTC(2026, 11, 25, 5, 0, 0));

  // UTC
  const utcRange = dayRangeFor('SPOT', '2026-12-24')!;
  assert.equal(utcRange.start, Date.UTC(2026, 11, 24, 0, 0, 0));
  assert.equal(utcRange.end, Date.UTC(2026, 11, 25, 0, 0, 0));
  assert.equal(dayRangeFor('SPOT', 'bad-date'), null);

  // dueReportDate: KR 16:10 KST, US 17:00 ET, crypto 00:10 UTC(전일)
  assert.equal(dueReportDate('KR', Date.UTC(2026, 11, 24, 7, 9, 0)), null, 'KR 16:09 KST → 아직 아님');
  assert.equal(dueReportDate('KR', Date.UTC(2026, 11, 24, 7, 10, 0)), '2026-12-24', 'KR 16:10 KST → 당일');
  assert.equal(dueReportDate('US', Date.UTC(2026, 11, 24, 21, 59, 0)), null, 'US 16:59 ET → 아직 아님');
  assert.equal(dueReportDate('US', Date.UTC(2026, 11, 24, 22, 0, 0)), '2026-12-24', 'US 17:00 ET → 당일');
  assert.equal(dueReportDate('SPOT', Date.UTC(2026, 11, 24, 0, 5, 0)), null, 'UTC 00:05 → 아직 아님');
  assert.equal(dueReportDate('SPOT', Date.UTC(2026, 11, 24, 0, 10, 0)), '2026-12-23', 'UTC 00:10 → 전일 UTC');
});

test('일일 보고서: 데이터 없을 때 UNKNOWN/NOT_AVAILABLE(0 위장 금지), A~D 섹션, 표본 적음 명시', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bh-report-empty-'));
  try {
    const now = Date.UTC(2026, 11, 24, 8, 0, 0); // KR 17:00 KST
    const empty = await buildDailyReportText({ lane: 'KR', reportDate: '2026-12-24', now, stateDir: dir });
    assert.equal(empty.reportId, 'KR:2026-12-24');
    for (const section of ['[A] 당일 검색 결과', '[B] 오늘 평가 완료된 신호 성과', '[C] 누적 성과', '[D] 데이터 및 시스템 상태']) {
      assert.ok(empty.text.includes(section), `섹션 ${section} 포함`);
    }
    assert.ok(empty.text.includes('NOT_AVAILABLE'), '데이터 없음은 NOT_AVAILABLE 로 표시');
    assert.ok(empty.text.includes('0건 아님'), '오늘 평가 0건을 실제 0건으로 위장하지 않는다');
    assert.ok(empty.text.includes('목표 도달률 NOT_AVAILABLE'));
    assert.ok(empty.text.includes('매매 지시'));
    assert.ok(empty.text.includes('수익성'), '수익성 아님 명시');
    // 적중률을 0%로 위장하지 않는다
    assert.ok(!/적중률\(방향\) 0(\.0)?%/.test(empty.text));

    // 표본 1건 성공 → 표본 적음·통계 검증 아님 표시 + 적중률 100%
    const stateDir = dir;
    const nowKst = Date.UTC(2026, 11, 24, 8, 0, 0);
    const signal = makeSignal({ market: 'KR', symbol: '005930', close: 100, now: nowKst - HOUR });
    await appendSignalsOnce(stateDir, [signal]);
    const evalRow = baseEval(signal, {
      evaluated_at: nowKst - 10 * 60 * 1000,
      direction_correct: true,
      return_pct: 0.03,
      mfe: 0.04,
      mae: -0.01,
    });
    await appendFile(ledgerPaths(stateDir).evaluations, `${JSON.stringify(evalRow)}\n`, 'utf8');
    const withData = await buildDailyReportText({ lane: 'KR', reportDate: '2026-12-24', now: now, stateDir });
    assert.ok(withData.text.includes('표본 적음·통계 검증 아님'), '표본이 적으면 표본 수와 미검증을 명시');
    assert.ok(withData.text.includes('성공 1/1건'));
    assert.ok(withData.text.includes('100.0%'));
    assert.ok(withData.text.includes('목표 도달률 NOT_AVAILABLE'));
    // 각 레인 보고서는 자기 시장 데이터만
    const usReport = await buildDailyReportText({ lane: 'US', reportDate: '2026-12-24', now, stateDir });
    assert.ok(!usReport.text.includes('005930'), '다른 시장의 종목이 섞이지 않는다');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('일일 보고서: 발송 idempotency(같은 날짜·같은 레인 중복 금지), 레인별 방 분리, dry-run 비기록', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bh-report-send-'));
  try {
    const now = Date.UTC(2026, 11, 24, 8, 0, 0); // KR 17:00 KST (KR due), US 03:00 ET (not due)
    // due 아닌 레인은 NOT_DUE
    const notDue = await sendDailyReport('US', { stateDir: dir, now, dryRun: true, env: ROOM_ENV });
    assert.equal(notDue.status, 'NOT_DUE');

    // dry-run: 텍스트만 반환, reports.jsonl 기록 없음, sender 호출 없음
    const drySender = fakeSender('ok');
    const dry = await sendDailyReport('KR', { stateDir: dir, now, dryRun: true, env: ROOM_ENV, sender: drySender.sender });
    assert.equal(dry.status, 'DRY_RUN');
    assert.ok((dry.text ?? '').includes('Bottom Hunter 일일 보고서'));
    assert.equal(drySender.calls.length, 0);
    assert.equal((await readJsonl<ReportRecord>(ledgerPaths(dir).reports)).found, false);

    // ENV 비활성 → SKIPPED_DISABLED 기록(성공 위장 금지)
    const disabled = await sendDailyReport('KR', {
      stateDir: dir, now, dryRun: false, env: { ...ROOM_ENV, BOTTOM_HUNTER_TELEGRAM_ENABLED: 'false' }, sender: fakeSender('ok').sender,
    });
    assert.equal(disabled.status, 'SKIPPED_DISABLED');

    // 실제 발송(테스트 sender) → DELIVERED + KR 방으로만
    const sender = fakeSender('ok', 8080);
    const sent = await sendDailyReport('KR', { stateDir: dir, now, dryRun: false, env: ROOM_ENV, sender: sender.sender });
    assert.equal(sent.status, 'DELIVERED');
    assert.equal(sent.messageId, 8080);
    assert.equal(sender.calls.length, 1);
    assert.equal(sender.calls[0].destinationChatId, '-1001111111111');
    assert.ok((sender.calls[0].details ?? '').includes('[A] 당일 검색 결과'));

    // 같은 날짜 같은 레인 중복 발송 금지
    const dup = await sendDailyReport('KR', { stateDir: dir, now: now + 1000, dryRun: false, env: ROOM_ENV, sender: sender.sender });
    assert.equal(dup.status, 'SKIPPED_DUPLICATE');
    assert.equal(dup.errorCode, 'ALREADY_SENT');
    assert.equal(sender.calls.length, 1);

    // 다른 레인은 별도 보고서(별도 방)
    const spotNow = Date.UTC(2026, 11, 24, 8, 0, 0); // UTC 08:00 → 전일 2026-12-23
    const spotSent = await sendDailyReport('SPOT', { stateDir: dir, now: spotNow, dryRun: false, env: ROOM_ENV, sender: sender.sender });
    assert.equal(spotSent.status, 'DELIVERED');
    assert.equal(spotSent.reportDate, '2026-12-23');
    assert.equal(sender.calls[1].destinationChatId, '-1003333333333');

    const reports = (await readJsonl<ReportRecord>(ledgerPaths(dir).reports)).records;
    assert.ok(reports.some((r) => r.report_id === 'KR:2026-12-24' && r.status === 'DELIVERED' && r.message_id === 8080));
    assert.ok(reports.some((r) => r.report_id === 'KR:2026-12-24' && r.status === 'SKIPPED_DISABLED'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ───────────────────────── 6. 스케줄러·사이클·복구 ─────────────────────────

function makeBars(count: number, opts: { start?: number; end?: number; volume?: number; endTime?: number; wobble?: number } = {}): Candle[] {
  const endTime = opts.endTime ?? Date.UTC(2029, 11, 30);
  const startPrice = opts.start ?? 100;
  const endPrice = opts.end ?? 90;
  const bars: Candle[] = [];
  for (let i = 0; i < count; i++) {
    const frac = count > 1 ? i / (count - 1) : 1;
    const base = startPrice + (endPrice - startPrice) * frac;
    const wobble = opts.wobble ?? 0.4;
    const open = base;
    const close = base + (i % 2 === 0 ? wobble : -wobble);
    bars.push({
      time: endTime - (count - 1 - i) * DAY,
      open,
      high: Math.max(open, close) + 0.2,
      low: Math.min(open, close) - 0.2,
      close,
      volume: opts.volume ?? 1_000_000,
    });
  }
  return bars;
}

async function writeCandle(root: string, lane: string, symbol: string, suffix: string, rows: Candle[]): Promise<void> {
  const dir = path.join(root, 'indicator-research', 'candles-all', lane);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, `${symbol}${suffix}`), JSON.stringify({ lane, symbol, timeframe: suffix, source: 'fixture', rows }), 'utf8');
}

async function buildUltimateFixture(now: number) {
  const root = await mkdtemp(path.join(tmpdir(), 'bh-ultimate-'));
  const dataRoot = path.join(root, 'data');
  const stateDir = path.join(dataRoot, 'bottom-hunter');
  await mkdir(stateDir, { recursive: true });
  const base = makeBars(160, { start: 100, end: 90, volume: 1_000_000, endTime: Date.UTC(2029, 11, 30), wobble: 0.8 })
    .map((b) => ({ ...b, time: b.time - 20 * DAY }));
  base.push(...makeBars(20, { start: 90, end: 90, volume: 1_000_000, endTime: Date.UTC(2029, 11, 30), wobble: 0.1 }));
  base.push({ time: Date.UTC(2029, 11, 31), open: 90, high: 91.2, low: 89.8, close: 91.0, volume: 4_000_000 });
  await writeCandle(dataRoot, 'US', 'AAA', '_1D.json', base);
  const aux: Candle[] = [];
  for (let i = 0; i < 120; i++) {
    const price = 89 + (i % 5) * 0.4;
    aux.push({ time: now - (120 - i) * HOUR, open: price, high: price + 0.3, low: price - 0.3, close: price + 0.1, volume: 100_000 });
  }
  await writeCandle(dataRoot, 'US', 'AAA', '_60m.json', aux);
  await writeCandle(dataRoot, 'US', 'BBB', '_1D.json', makeBars(180, { start: 100, end: 70, endTime: Date.UTC(2029, 11, 30), wobble: 0.5 }));
  await writeCandle(dataRoot, 'US', 'DDD', '_1D.json', makeBars(50, { start: 10, end: 10, endTime: Date.UTC(2029, 11, 30), wobble: 0.05 }));
  const universePath = path.join(stateDir, 'universe.json');
  await writeFile(universePath, JSON.stringify({
    generatedAt: '2029-12-31T00:00:00.000Z',
    lanes: {
      US: {
        source: 'fixture',
        symbols: [
          { symbol: 'AAA', name: '에이에이', medianDailyValue: 50_000_000, historyDays: 200 },
          { symbol: 'BBB', name: '비비비', medianDailyValue: 50_000_000, historyDays: 200 },
          { symbol: 'DDD', name: '디디디', medianDailyValue: 50_000_000, historyDays: 50 },
          { symbol: 'CCC', name: '씨씨씨', medianDailyValue: 50_000_000, historyDays: 200 },
        ],
      },
    },
  }), 'utf8');
  return { root, dataRoot, stateDir, universePath };
}

test('스케줄러: 시장 세션 판정(KRX 휴장일·주말·크립토 24시간)과 스캔 주기', () => {
  // KR 2026-12-24 10:00 KST (목요일, 정상 거래일)
  const krSession = laneSessionInfo('KR', Date.UTC(2026, 11, 24, 1, 0, 0));
  assert.equal(krSession.state, 'SESSION');
  assert.equal(krSession.exchangeCalendar, 'KRX');
  assert.equal(krSession.timezone, 'Asia/Seoul');
  // KR 2026-12-25 성탄절 휴장
  const krHoliday = laneSessionInfo('KR', Date.UTC(2026, 11, 25, 1, 0, 0));
  assert.equal(krHoliday.state, 'OUTSIDE_SESSION');
  assert.equal(krHoliday.dayStatus, 'HOLIDAY');
  // 주말
  assert.equal(laneSessionInfo('KR', Date.UTC(2026, 11, 26, 1, 0, 0)).state, 'OUTSIDE_SESSION');
  // US 2026-12-24 11:00 ET (16:00 UTC) 정상 거래일 세션
  const usSession = laneSessionInfo('US', Date.UTC(2026, 11, 24, 16, 0, 0));
  assert.equal(usSession.state, 'SESSION');
  assert.equal(usSession.exchangeCalendar, 'NYSE');
  assert.equal(usSession.timezone, 'America/New_York');
  // US 새벽(03:00 ET)
  assert.equal(laneSessionInfo('US', Date.UTC(2026, 11, 24, 8, 0, 0)).state, 'OUTSIDE_SESSION');
  // 크립토는 항상 OPEN
  for (const lane of ['SPOT', 'FUTURES'] as LaneId[]) {
    const info = laneSessionInfo(lane, Date.UTC(2026, 11, 25, 3, 0, 0));
    assert.equal(info.state, 'ALWAYS_OPEN');
    assert.equal(info.inSession, true);
  }
  // 스캔 주기: 세션 중 < 장외 < 크립토(24h)
  const sessionMs = scanIntervalMsFor('KR', Date.UTC(2026, 11, 24, 1, 0, 0));
  const outsideMs = scanIntervalMsFor('KR', Date.UTC(2026, 11, 25, 1, 0, 0));
  const cryptoMs = scanIntervalMsFor('SPOT', Date.UTC(2026, 11, 24, 1, 0, 0));
  assert.equal(sessionMs, 15 * 60 * 1000);
  assert.equal(outsideMs, 120 * 60 * 1000);
  assert.equal(cryptoMs, 60 * 60 * 1000);
});

test('사이클: 스캔→신호 원장→발송(드라이런/실제)->평가→보고서, 중복 없음, 동시 실행 잠금', async () => {
  const now = Date.UTC(2030, 0, 2, 0, 0, 0);
  const fx = await buildUltimateFixture(now);
  const prevStateDir = process.env.BOTTOM_HUNTER_STATE_DIR;
  const prevDataRoot = process.env.BOTTOM_HUNTER_DATA_ROOT;
  const prevUniverse = process.env.BOTTOM_HUNTER_UNIVERSE_PATH;
  try {
    // 1) dry-run(기본) 사이클: 신호·발송(DRY_RUN)·평가 기록, 실제 sender 호출 없음
    const drySender = fakeSender('ok');
    const dryRun = await runBottomHunterCycle({
      mode: 'full',
      lanes: ['US'],
      now,
      dataRoot: fx.dataRoot,
      stateDir: fx.stateDir,
      universePath: fx.universePath,
      env: ROOM_ENV,
      sender: drySender.sender,
      concurrency: 4,
    });
    assert.equal(dryRun.status, 'OK');
    assert.equal(drySender.calls.length, 0, '기본 dry-run 은 실제 발송을 하지 않는다');
    assert.ok(dryRun.newSignals.length >= 1, '후보 전이가 신호로 기록되어야 한다');
    for (const s of dryRun.newSignals) {
      assert.ok(['EARLY', 'CONFIRM', 'WATCH'].includes(s.signal_type));
      assert.equal(s.market, 'US');
    }
    assert.ok(dryRun.deliveries.every((d) => d.status === 'DRY_RUN' && d.dry_run === true));
    assert.ok(dryRun.evaluations && dryRun.evaluations.signals >= 1);
    // 스캔 시점엔 신호 기준봉 이후 새 확정봉이 없으므로 평가는 진행중/미도래로 남는다(0으로 위장하지 않음).
    const evalCounts = dryRun.evaluations!.statusCounts;
    assert.ok((evalCounts.IN_PROGRESS ?? 0) >= 1 || (evalCounts.EVALUATED ?? 0) >= 1);
    assert.ok((evalCounts.NOT_DUE ?? 0) >= 1);
    assert.equal(evalCounts.DATA_MISSING ?? 0, 0);

    // 원장 파일 존재
    const paths = ledgerPaths(fx.stateDir);
    assert.equal((await readJsonl<SignalRecord>(paths.signals)).records.length, dryRun.newSignals.length);
    assert.equal((await readJsonl<DeliveryRecord>(paths.deliveries)).records.length, dryRun.deliveries.length);
    assert.ok((await readJsonl<EvaluationRecord>(paths.evaluations)).records.length >= dryRun.newSignals.length * 5);
    const run1 = (await readJsonl<SchedulerRunRecord>(paths.schedulerRuns)).records[0];
    assert.equal(run1.status, 'OK');
    assert.equal(run1.dry_run, true);

    // 2) 같은 now 재실행: 전이 없음 → 신호 중복 생성 없음, 중복 발송 없음
    const rerun = await runBottomHunterCycle({
      mode: 'full',
      lanes: ['US'],
      now: now + 1000,
      dataRoot: fx.dataRoot,
      stateDir: fx.stateDir,
      universePath: fx.universePath,
      env: ROOM_ENV,
      sender: fakeSender('ok').sender,
      concurrency: 4,
    });
    assert.equal(rerun.newSignals.length, 0, '동일 전이·동일 signal_id 는 중복 기록하지 않는다');
    assert.equal((await readJsonl<SignalRecord>(paths.signals)).records.length, dryRun.newSignals.length);

    // 3) 실제 발송 경로(dryRun=false, 테스트 sender): 신규 전이가 없으면 발송도 없지만,
    //    별도 신호로 실제 발송+중복 차단은 deliverSignal 테스트에서 검증. 여기서는 보고서 실제 발송을 검증한다.
    // US 보고서는 now=07:00 ET 로 아직 due 아님 → 수동 날짜(force) 로 1회 발송
    const reportSender = fakeSender('ok', 4321);
    const reportCycle = await runBottomHunterCycle({
      mode: 'report',
      lanes: ['US'],
      now,
      dataRoot: fx.dataRoot,
      stateDir: fx.stateDir,
      universePath: fx.universePath,
      dryRun: false,
      reportDate: '2029-12-31',
      env: ROOM_ENV,
      sender: reportSender.sender,
    });
    assert.equal(reportCycle.status, 'OK');
    assert.equal(reportCycle.reports.length, 1);
    assert.equal(reportCycle.reports[0].status, 'DELIVERED');
    assert.equal(reportSender.calls.length, 1);
    assert.equal(reportSender.calls[0].destinationChatId, '-1002222222222', 'US 보고서는 US 방으로만');
    assert.ok(reportCycle.record.reports_sent === 1);

    // 같은 날짜 보고서 재실행 → 중복 발송 금지(force 없이)
    const dupReport = await runBottomHunterCycle({
      mode: 'report',
      lanes: ['US'],
      now: now + 60000,
      dataRoot: fx.dataRoot,
      stateDir: fx.stateDir,
      universePath: fx.universePath,
      dryRun: false,
      reportDate: '2029-12-31',
      env: ROOM_ENV,
      sender: reportSender.sender,
    });
    assert.equal(dupReport.reports[0].status, 'SKIPPED_DUPLICATE');
    assert.equal(reportSender.calls.length, 1, '같은 날짜 같은 레인 보고서는 두 번 보내지 않는다');

    // 4) 잠금: 다른 실행이 잠금을 보유하면 SKIPPED_LOCKED
    const held = await acquireCycleLock(fx.stateDir, {
      pid: process.pid, run_id: 'other-run', mode: 'full', started_at: now + 5000, started_at_kst: new Date(now + 5000).toISOString(),
    });
    assert.equal(held.acquired, true);
    const locked = await runBottomHunterCycle({
      mode: 'evaluate', lanes: ['US'], now, dataRoot: fx.dataRoot, stateDir: fx.stateDir, universePath: fx.universePath,
    });
    assert.equal(locked.status, 'SKIPPED_LOCKED');
    assert.equal(locked.lock.acquired, false);
    assert.equal(locked.lock.heldBy?.run_id, 'other-run');
    assert.ok((await readJsonl<SchedulerRunRecord>(paths.schedulerRuns)).records.some((r) => r.status === 'SKIPPED_LOCKED'));
    // 잠금 파일은 다른 주인의 것이므로 그대로 남아있어야 한다
    assert.equal((await readCycleLock(fx.stateDir))?.run_id, 'other-run');
    await rm(cycleLockPath(fx.stateDir), { force: true });

    // 5) 오래된(stale) 잠금은 회수하고 진행한다
    await writeFile(cycleLockPath(fx.stateDir), JSON.stringify({
      pid: process.pid, run_id: 'stale-run', mode: 'full', started_at: now - 2 * 3600 * 1000, started_at_kst: '',
    }), 'utf8');
    const recovered = await runBottomHunterCycle({
      mode: 'evaluate', lanes: ['US'], now: now + 2000, dataRoot: fx.dataRoot, stateDir: fx.stateDir, universePath: fx.universePath,
    });
    assert.equal(recovered.status, 'OK');
    assert.equal(recovered.lock.acquired, true);
    assert.equal(recovered.lock.staleRecovered, true);
    assert.equal(await readCycleLock(fx.stateDir), null, '정상 종료 시 잠금을 해제한다');

    // 6) 동시 실행: 두 사이클을 동시에 시작해도 잠금으로 중복 작업이 생기지 않는다.
    //    (한쪽이 먼저 끝나면 다른 쪽은 순차 실행 OK, 겹치면 SKIPPED_LOCKED 로 기록된다.)
    const signalCountBefore = (await readJsonl<SignalRecord>(paths.signals)).records.length;
    const deliveryCountBefore = (await readJsonl<DeliveryRecord>(paths.deliveries)).records.length;
    const [c1, c2] = await Promise.all([
      runBottomHunterCycle({ mode: 'evaluate', lanes: ['US'], now: now + 3000, dataRoot: fx.dataRoot, stateDir: fx.stateDir, universePath: fx.universePath }),
      runBottomHunterCycle({ mode: 'evaluate', lanes: ['US'], now: now + 3000, dataRoot: fx.dataRoot, stateDir: fx.stateDir, universePath: fx.universePath }),
    ]);
    for (const c of [c1, c2]) assert.ok(['OK', 'SKIPPED_LOCKED'].includes(c.status));
    assert.equal((await readJsonl<SignalRecord>(paths.signals)).records.length, signalCountBefore, '동시 실행으로 신호가 중복 생성되지 않는다');
    assert.equal((await readJsonl<DeliveryRecord>(paths.deliveries)).records.length, deliveryCountBefore, '동시 실행으로 발송이 중복되지 않는다');
    assert.equal(await readCycleLock(fx.stateDir), null, '양쪽 모두 잠금을 남기지 않는다');
    // 잠금이 실제로 겹치면 SKIPPED_LOCKED 가 실행 이력에 남는다
    const lock2 = await acquireCycleLock(fx.stateDir, { pid: process.pid, run_id: 'overlap', mode: 'evaluate', started_at: now + 4000, started_at_kst: '' });
    assert.equal(lock2.acquired, true);
    const blocked = await runBottomHunterCycle({ mode: 'evaluate', lanes: ['US'], now: now + 4000, dataRoot: fx.dataRoot, stateDir: fx.stateDir, universePath: fx.universePath });
    assert.equal(blocked.status, 'SKIPPED_LOCKED');
    assert.equal(blocked.lock.heldBy?.run_id, 'overlap');
    await rm(cycleLockPath(fx.stateDir), { force: true });

    // API 용 신호 뷰에서 조회 가능
    void prevStateDir; void prevDataRoot; void prevUniverse;
  } finally {
    await rm(fx.root, { recursive: true, force: true });
  }
});

test('사이클: INVALIDATED 전이 → 이벤트 기록·알림(중복 방지)', async () => {
  const now = Date.UTC(2030, 0, 2, 0, 0, 0);
  const fx = await buildUltimateFixture(now);
  try {
    const first = await runBottomHunterCycle({
      mode: 'scan',
      lanes: ['US'],
      now,
      dataRoot: fx.dataRoot,
      stateDir: fx.stateDir,
      universePath: fx.universePath,
      dryRun: true,
      env: ROOM_ENV,
      concurrency: 4,
    });
    assert.equal(first.status, 'OK');
    assert.ok(first.newSignals.length >= 1, '초기 스캔에서 활성 후보 신호가 있어야 한다');
    const activeSymbol = first.newSignals[0].symbol;

    // 해당 종목 캔들에 급락 확정봉 추가(기준가 대비 -40% 이상)
    const candleFile = path.join(fx.dataRoot, 'indicator-research', 'candles-all', 'US', `${activeSymbol}_1D.json`);
    const original = JSON.parse(await readFile(candleFile, 'utf8')) as { rows: Candle[] };
    const lastTime = original.rows[original.rows.length - 1].time;
    original.rows.push({ time: lastTime + DAY, open: 90, high: 91, low: 49, close: 50, volume: 3_000_000 });
    await writeFile(candleFile, JSON.stringify(original), 'utf8');

    // 프리픽스 로그 핸들러: 2회째 스캔에서 INVALIDATED 전이 기대
    const crashNow = now + 2 * DAY;
    const sender = fakeSender('ok', 606);
    const second = await runBottomHunterCycle({
      mode: 'full',
      lanes: ['US'],
      now: crashNow,
      dataRoot: fx.dataRoot,
      stateDir: fx.stateDir,
      universePath: fx.universePath,
      dryRun: true, // 발송은 dry-run 으로 확인
      env: ROOM_ENV,
      sender: sender.sender,
      concurrency: 4,
    });
    assert.equal(second.status, 'OK');
    assert.ok(second.exitEvents.length >= 1, '무효화 전이가 이벤트로 기록되어야 한다');
    const ev = second.exitEvents.find((e) => e.symbol === activeSymbol && e.kind === 'INVALIDATED');
    assert.ok(ev, '활성 후보의 급락은 INVALIDATED 이벤트');
    assert.ok(ev!.reason_codes.length >= 1);
    assert.ok(ev!.signal_id, '이전 신호 ID 와 연결된다');

    const events = (await readJsonl<SignalEventRecord>(ledgerPaths(fx.stateDir).events)).records;
    assert.ok(events.some((e) => e.event_id === ev!.event_id));
    // dry-run 종료 알림은 DRY_RUN 으로 기록(성공 위장 금지)
    assert.ok(second.deliveries.some((d) => d.kind === 'INVALIDATED' && d.status === 'DRY_RUN' && d.signal_id === ev!.signal_id));

    // 같은 전이가 다시 발생해도 이벤트·알림은 중복 기록되지 않는다
    const third = await runBottomHunterCycle({
      mode: 'scan', lanes: ['US'], now: crashNow + 1000, dataRoot: fx.dataRoot, stateDir: fx.stateDir, universePath: fx.universePath,
      dryRun: true, env: ROOM_ENV, sender: sender.sender, concurrency: 4,
    });
    assert.equal(third.exitEvents.length, 0, '동일 이벤트는 중복 기록하지 않는다');
    assert.equal(sender.calls.length, 0);

    // 실제 발송 경로 확인: 첫 신호를 live 로 전송하면 INVALIDATED 알림도 같은 방으로 1회만
    assert.equal((await readJsonl<SignalEventRecord>(ledgerPaths(fx.stateDir).events)).records.filter((e) => e.event_id === ev!.event_id).length, 1);
  } finally {
    await rm(fx.root, { recursive: true, force: true });
  }
});

test('스케줄러 틱: 재시작 복구·보고서 1일 1회·세션 반영·손상 잠금 회복', async () => {
  const now = Date.UTC(2030, 0, 2, 0, 0, 0);
  const fx = await buildUltimateFixture(now);
  try {
    // 손상된 잠금 파일 → readCycleLock null, 다음 사이클이 회수
    await writeFile(cycleLockPath(fx.stateDir), 'not-json{{{', 'utf8');
    assert.equal(await readCycleLock(fx.stateDir), null);

    // 1) 첫 틱: 스캔 필요 → full 사이클(dry-run) 실행
    const tick1 = await schedulerTick({
      lanes: ['US'],
      now,
      dataRoot: fx.dataRoot,
      stateDir: fx.stateDir,
      universePath: fx.universePath,
      dryRun: true,
      env: ROOM_ENV,
      cycleOptions: { concurrency: 4 },
      pid: process.pid,
    });
    assert.deepEqual(tick1.dueScanLanes, ['US']);
    assert.ok(tick1.cycle);
    assert.equal(tick1.cycle!.status, 'OK');
    assert.ok(tick1.cycle!.newSignals.length >= 1);
    assert.equal(tick1.cycle!.lock.staleRecovered, true, '손상 잠금 파일은 회수된다');
    assert.ok(tick1.state.last_scan_at_by_lane.US === now);
    const persisted = await readSchedulerState(fx.stateDir);
    assert.ok(persisted);
    assert.equal(persisted!.last_scan_at_by_lane.US, now);

    // 2) 재시작 복구: 상태 파일에서 직전 스캔 시각을 읽어, 곧바로 재스캔하지 않는다(장외 120분 주기)
    const tick2 = await schedulerTick({
      lanes: ['US'],
      now: now + 5 * 60 * 1000,
      dataRoot: fx.dataRoot,
      stateDir: fx.stateDir,
      universePath: fx.universePath,
      dryRun: true,
      env: ROOM_ENV,
      cycleOptions: { concurrency: 4 },
      pid: process.pid,
    });
    assert.deepEqual(tick2.dueScanLanes, [], '재시작 직후 같은 주기 안에서는 재스캔하지 않는다');
    assert.equal(tick2.cycle, null);

    // 3) 주기 경과 후에는 다시 스캔
    const tick3 = await schedulerTick({
      lanes: ['US'],
      now: now + 121 * 60 * 1000,
      dataRoot: fx.dataRoot,
      stateDir: fx.stateDir,
      universePath: fx.universePath,
      dryRun: true,
      env: ROOM_ENV,
      cycleOptions: { concurrency: 4 },
      pid: process.pid,
    });
    assert.deepEqual(tick3.dueScanLanes, ['US']);

    // 4) 보고서: KR 16:20 KST(US 03:20 ET, US not due / KR due). KR 는 스캔 시각 최신으로 두어 스캔 스킵.
    const nowKrReport = Date.UTC(2026, 11, 24, 7, 20, 0); // KR 16:20 KST
    const tick4 = await schedulerTick({
      lanes: ['KR'],
      now: nowKrReport,
      dataRoot: fx.dataRoot,
      stateDir: fx.stateDir,
      universePath: fx.universePath,
      dryRun: true,
      env: ROOM_ENV,
      previousState: {
        version: 1, pid: process.pid, started_at: null, started_at_kst: null,
        last_tick_at: null, last_tick_at_kst: null, tick_count: 0, last_cycle: null,
        last_scan_at_by_lane: { KR: nowKrReport }, last_report_sent_at_by_lane: {},
        cadence: { inSessionScanMs: 15 * 60 * 1000, outOfSessionScanMs: 120 * 60 * 1000, alwaysOpenScanMs: 60 * 60 * 1000 },
        dry_run: true, executionAuthority: 'NONE',
      },
      pid: process.pid,
    });
    assert.deepEqual(tick4.dueScanLanes, [], '스캔은 방금 했으므로 스킵');
    assert.deepEqual(tick4.dueReportLanes, ['KR']);
    assert.equal(tick4.reportCycles.length, 1);
    assert.equal(tick4.reportCycles[0].reports[0].status, 'DRY_RUN');
    assert.ok((tick4.reportCycles[0].reports[0].text ?? '').includes('Bottom Hunter 일일 보고서 · KR'));

    // 5) 같은 날짜에 실제로 발송 기록이 있으면 다시 due 로 잡지 않는다(중복 발송 금지)
    await appendFile(ledgerPaths(fx.stateDir).reports, `${JSON.stringify({
      report_id: 'KR:2026-12-24', market: 'KR', report_date: '2026-12-24', timezone: 'Asia/Seoul',
      generated_at: nowKrReport, generated_at_kst: '', status: 'DELIVERED', message_id: 1, error_code: null,
      text_hash: 'x', dry_run: false,
    })}\n`, 'utf8');
    const tick5 = await schedulerTick({
      lanes: ['KR'],
      now: nowKrReport + 60000,
      dataRoot: fx.dataRoot,
      stateDir: fx.stateDir,
      universePath: fx.universePath,
      dryRun: true,
      env: ROOM_ENV,
      previousState: { ...tick4.state, last_scan_at_by_lane: { KR: nowKrReport + 60000 } },
      pid: process.pid,
    });
    assert.deepEqual(tick5.dueReportLanes, [], '이미 발송된 날짜의 보고서는 다시 발송 대상이 아니다');
  } finally {
    await rm(fx.root, { recursive: true, force: true });
  }
});

test('손상 파일 복구: signals.jsonl 깨진 줄이 있어도 나머지 신호로 조회·집계 가능', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bh-corrupt-'));
  try {
    const s1 = makeSignal({ market: 'US', symbol: 'AAA' });
    const s2 = makeSignal({ market: 'US', symbol: 'BBB' });
    await appendFile(ledgerPaths(dir).signals, `${JSON.stringify(s1)}\n<<<CORRUPT>>>\n${JSON.stringify(s2)}\n`, 'utf8');
    const views = await readSignalViews({ stateDir: dir });
    assert.equal(views.total, 2);
    assert.deepEqual(views.signals.map((s) => s.symbol).sort(), ['AAA', 'BBB']);
    // evaluation 파일도 깨진 줄 무시
    await appendFile(ledgerPaths(dir).evaluations, `{bad json}\n${JSON.stringify(baseEval(s1))}\n`, 'utf8');
    const evalRead = await readJsonl<EvaluationRecord>(ledgerPaths(dir).evaluations);
    assert.equal(evalRead.records.length, 1);
    assert.equal(evalRead.corruptLines, 1);
    const latest = latestEvaluationMapFromLedger(evalRead.records);
    assert.equal(latest.size, 1);
    // scheduler 상태 파일이 깨져도 null 로 안전하게 처리
    await writeFile(path.join(dir, 'scheduler-state.json'), '{broken', 'utf8');
    assert.equal(await readSchedulerState(dir), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ───────────────────────── 7. API ─────────────────────────

test('API: /signals /deliveries /performance /reports /scheduler /telegram /overview /cycle /reports/send 가드', async () => {
  const now = Date.UTC(2030, 0, 2, 0, 0, 0);
  const fx = await buildUltimateFixture(now);
  const prevEnv = {
    stateDir: process.env.BOTTOM_HUNTER_STATE_DIR,
    dataRoot: process.env.BOTTOM_HUNTER_DATA_ROOT,
    universe: process.env.BOTTOM_HUNTER_UNIVERSE_PATH,
    enabled: process.env.BOTTOM_HUNTER_TELEGRAM_ENABLED,
  };
  let server: any = null;
  try {
    const cycle = await runBottomHunterCycle({
      mode: 'full',
      lanes: ['US'],
      now,
      dataRoot: fx.dataRoot,
      stateDir: fx.stateDir,
      universePath: fx.universePath,
      dryRun: true,
      env: ROOM_ENV,
      concurrency: 4,
    });
    assert.equal(cycle.status, 'OK');
    process.env.BOTTOM_HUNTER_STATE_DIR = fx.stateDir;
    process.env.BOTTOM_HUNTER_DATA_ROOT = fx.dataRoot;
    process.env.BOTTOM_HUNTER_UNIVERSE_PATH = fx.universePath;
    process.env.TELEGRAM_BOT_TOKEN = ROOM_ENV.TELEGRAM_BOT_TOKEN;
    process.env.TELEGRAM_KR_STOCK_CHAT_ID = ROOM_ENV.TELEGRAM_KR_STOCK_CHAT_ID;
    process.env.TELEGRAM_US_STOCK_CHAT_ID = ROOM_ENV.TELEGRAM_US_STOCK_CHAT_ID;
    process.env.TELEGRAM_CRYPTO_SPOT_CHAT_ID = ROOM_ENV.TELEGRAM_CRYPTO_SPOT_CHAT_ID;
    process.env.TELEGRAM_CRYPTO_FUTURES_CHAT_ID = ROOM_ENV.TELEGRAM_CRYPTO_FUTURES_CHAT_ID;
    process.env.TELEGRAM_PERSONAL_HOLDINGS_CHAT_ID = ROOM_ENV.TELEGRAM_PERSONAL_HOLDINGS_CHAT_ID;
    process.env.TELEGRAM_AUTO_TRADING_CHAT_ID = ROOM_ENV.TELEGRAM_AUTO_TRADING_CHAT_ID;
    delete process.env.BOTTOM_HUNTER_TELEGRAM_ENABLED;

    const app = express();
    app.use(express.json());
    app.use('/api/bottom-hunter', bottomHunterRouter);
    server = await new Promise<any>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as any).port;
    const base = `http://127.0.0.1:${port}/api/bottom-hunter`;

    const signals = await (await fetch(`${base}/signals?lane=US`)).json() as any;
    assert.equal(signals.ok, true);
    assert.equal(signals.executionAuthority, 'NONE');
    assert.ok(signals.total >= 1);
    assert.ok(signals.signals[0].signal_id);
    assert.ok('latest_delivery_status' in signals.signals[0]);
    assert.ok(signals.signals[0].evaluation_summary);

    const deliveries = await (await fetch(`${base}/deliveries?lane=US`)).json() as any;
    assert.equal(deliveries.ok, true);
    assert.ok(deliveries.total >= 1);
    assert.ok(deliveries.countsByStatus.DRY_RUN >= 1);

    const perf = await (await fetch(`${base}/performance?lane=US`)).json() as any;
    assert.equal(perf.ok, true);
    assert.equal(perf.targetConfigStatus, 'NOT_REGISTERED_AWAITING_APPROVAL');
    assert.ok(perf.windows.d7.lanes.US.performance.horizons.length === 5);
    assert.ok(perf.windows.all.lanes.US.early.horizons.length === 5);
    assert.ok(perf.windows.d30.lanes.US.conversions);
    assert.ok(perf.note.includes('수익성 아님'));

    const reports = await (await fetch(`${base}/reports?lane=US`)).json() as any;
    assert.equal(reports.ok, true);
    assert.equal(reports.timezoneByLane.US, 'America/New_York');
    assert.ok('dueReportDateByLane' in reports);

    const preview = await (await fetch(`${base}/reports/preview?lane=US&date=2029-12-31`)).json() as any;
    assert.equal(preview.ok, true);
    assert.equal(preview.reportId, 'US:2029-12-31');
    assert.ok(preview.text.includes('[A] 당일 검색 결과'));
    const badPreview = await fetch(`${base}/reports/preview?lane=US&date=bad`);
    assert.equal(badPreview.status, 400);

    const schedulerRes = await (await fetch(`${base}/scheduler`)).json() as any;
    assert.equal(schedulerRes.ok, true);
    assert.ok(Array.isArray(schedulerRes.runs));
    assert.ok(schedulerRes.sessions.US);

    const telegram = await (await fetch(`${base}/telegram`)).json() as any;
    assert.equal(telegram.ok, true);
    assert.equal(telegram.sendingEnabled, false, '서버 ENV 에 발송 플래그가 없으면 비활성');
    assert.equal(telegram.rooms.US.configured, true, '프로세스 ENV 에 US 방이 있으므로 설정됨');
    assert.equal(JSON.stringify(telegram).includes('-1002222222222'), false, 'chat_id 원문은 노출하지 않는다');

    const overview = await (await fetch(`${base}/overview`)).json() as any;
    assert.equal(overview.ok, true);
    assert.equal(overview.executionAuthority, 'NONE');
    assert.ok(overview.lanes.US);
    assert.ok(overview.lanes.US.todaySignals);
    assert.ok(overview.lanes.US.performance.d7);
    assert.ok(overview.lanes.US.performance.d30);
    assert.ok(overview.lanes.US.performance.early);
    assert.ok(overview.lanes.US.performance.confirm);
    assert.ok(overview.scheduler);
    assert.ok(overview.lanes.US.room.configured);
    assert.ok(overview.lanes.US.evalCounts.total >= 5);
    assert.ok(overview.lanes.US.evalCounts.pending >= 1, '평가 대기 신호가 노출된다');

    // POST /reports/send: 기본 dry-run, confirm 없이 실제 발송 거부
    const sendDry = await (await fetch(`${base}/reports/send`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lane: 'US', reportDate: '2029-12-31' }),
    })).json() as any;
    assert.equal(sendDry.ok, true);
    assert.equal(sendDry.dryRun, true);
    assert.equal(sendDry.results[0].status, 'DRY_RUN');
    assert.ok(sendDry.results[0].text.includes('[A] 당일 검색 결과'));

    const sendNoConfirm = await fetch(`${base}/reports/send`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lane: 'US', reportDate: '2029-12-31', dryRun: false }),
    });
    assert.equal(sendNoConfirm.status, 400);
    assert.equal((await sendNoConfirm.json() as any).error, 'CONFIRM_REQUIRED');

    const sendLiveButDisabled = await (await fetch(`${base}/reports/send`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lane: 'US', reportDate: '2029-12-31', dryRun: false, confirm: true }),
    })).json() as any;
    assert.equal(sendLiveButDisabled.results[0].status, 'SKIPPED_DISABLED', '서버 ENV 비활성이면 실제 발송하지 않는다');

    // POST /cycle: 기본 dry-run + confirm 요구 + 잘못된 mode 거부
    const badMode = await fetch(`${base}/cycle`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'kill' }),
    });
    assert.equal(badMode.status, 400);
    const cycleNoConfirm = await fetch(`${base}/cycle`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'evaluate', lane: 'US', dryRun: false }),
    });
    assert.equal(cycleNoConfirm.status, 400);
    const cycleEval = await (await fetch(`${base}/cycle`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'evaluate', lane: 'US' }),
    })).json() as any;
    assert.equal(cycleEval.ok, true);
    assert.equal(cycleEval.status, 'OK');
    assert.equal(cycleEval.dryRun, true);
    assert.equal(cycleEval.executionAuthority, 'NONE');

    const badLane = await fetch(`${base}/signals?lane=ZZ`);
    assert.equal(badLane.status, 400);
  } finally {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevEnv.stateDir === undefined) delete process.env.BOTTOM_HUNTER_STATE_DIR; else process.env.BOTTOM_HUNTER_STATE_DIR = prevEnv.stateDir;
    if (prevEnv.dataRoot === undefined) delete process.env.BOTTOM_HUNTER_DATA_ROOT; else process.env.BOTTOM_HUNTER_DATA_ROOT = prevEnv.dataRoot;
    if (prevEnv.universe === undefined) delete process.env.BOTTOM_HUNTER_UNIVERSE_PATH; else process.env.BOTTOM_HUNTER_UNIVERSE_PATH = prevEnv.universe;
    if (prevEnv.enabled === undefined) delete process.env.BOTTOM_HUNTER_TELEGRAM_ENABLED; else process.env.BOTTOM_HUNTER_TELEGRAM_ENABLED = prevEnv.enabled;
    for (const key of ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_KR_STOCK_CHAT_ID', 'TELEGRAM_US_STOCK_CHAT_ID', 'TELEGRAM_CRYPTO_SPOT_CHAT_ID', 'TELEGRAM_CRYPTO_FUTURES_CHAT_ID', 'TELEGRAM_PERSONAL_HOLDINGS_CHAT_ID', 'TELEGRAM_AUTO_TRADING_CHAT_ID']) {
      delete process.env[key];
    }
    await rm(fx.root, { recursive: true, force: true });
  }
});

void scanLane;
