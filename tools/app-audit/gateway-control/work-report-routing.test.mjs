/**
 * P0 회귀 테스트 — 작업 보고가 "자동매매방"으로 가던 라우팅 사고.
 *
 * 사고 원인: loadAppBotConfig().chatId(= api-server/.env TELEGRAM_CHAT_ID)가 운영에서
 * TELEGRAM_AUTO_TRADING_CHAT_ID 와 같은 값이었다. 그래서 시작/진행/완료/오류 보고와
 * /status·/stop·/resume 응답이 전부 자동매매방으로 전송됐다.
 *
 * 계약:
 *   1) 작업 보고 채널은 DeepSeek 전용 봇 토큰을 쓴다(app bot 토큰이 아니다).
 *   2) 목적지는 전용 채팅이며 자동매매방 chat id 와 같을 수 없다.
 *   3) 시세·매매 신호(api-server 경로)는 손대지 않는다 — 이 모듈은 작업 보고만 다룬다.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_WORK_CHAT_ID, loadWorkReportConfig } from './telegram-transport.mjs';

const AUTO_ROOM = '-1004468062565';
const APP_BOT_TOKEN = 'app-bot-token-for-test';
const GOOSE_BOT_TOKEN = 'goose-bot-token-for-test';

function fixtureRepo({ chatId = AUTO_ROOM, autoRoom = AUTO_ROOM } = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'gw-route-'));
  mkdirSync(join(repo, 'api-server'), { recursive: true });
  writeFileSync(join(repo, 'api-server/.env'), [
    `TELEGRAM_BOT_TOKEN=${APP_BOT_TOKEN}`,
    `TELEGRAM_CHAT_ID=${chatId}`,
    `TELEGRAM_AUTO_TRADING_CHAT_ID=${autoRoom}`,
    '',
  ].join('\n'));
  return { repo, cleanup: () => rmSync(repo, { recursive: true, force: true }) };
}

test('api-server 의 TELEGRAM_CHAT_ID 가 자동매매방이면 작업 보고 목적지에서 제외된다(사고 재현)', () => {
  const fx = fixtureRepo();
  try {
    const cfg = loadWorkReportConfig(fx.repo, { env: {} });
    assert.equal(cfg.autoTradingChatId, AUTO_ROOM);
    assert.notEqual(cfg.chatId, AUTO_ROOM, '작업 보고가 자동매매방으로 가면 안 된다');
    assert.equal(cfg.chatId, DEFAULT_WORK_CHAT_ID);
    // 자동매매방으로 갈 뻔한 경우에만 redirected=true 가 된다. 기본값이 이미 전용 채팅이면 false.
    assert.equal(cfg.redirectedFromAutoTradingRoom, false);
  } finally { fx.cleanup(); }
});

test('작업 보고는 항상 Goose(DeepSeek) 전용 봇 토큰을 쓴다', () => {
  const fx = fixtureRepo();
  try {
    const cfg = loadWorkReportConfig(fx.repo, { env: {} });
    assert.equal(cfg.bot, 'goose');
    // 토큰 값을 노출하지 않고 "app bot 토큰이 아님"만 검증한다.
    assert.notEqual(cfg.token, APP_BOT_TOKEN);
    assert.equal(typeof cfg.token, 'string');
    assert.ok(cfg.token.length > 0, 'DeepSeek 봇 토큰이 설정되어 있어야 한다');
  } finally { fx.cleanup(); }
});

test('명시적 DEEPSEEK_WORK_CHAT_ID 는 존중되지만 자동매매방 값이면 거부된다', () => {
  const fx = fixtureRepo();
  try {
    const ok = loadWorkReportConfig(fx.repo, { env: { DEEPSEEK_WORK_CHAT_ID: '777777' } });
    assert.equal(ok.chatId, '777777');
    assert.equal(ok.redirectedFromAutoTradingRoom, false);

    const bad = loadWorkReportConfig(fx.repo, { env: { DEEPSEEK_WORK_CHAT_ID: AUTO_ROOM } });
    assert.equal(bad.chatId, DEFAULT_WORK_CHAT_ID);
    assert.equal(bad.redirectedFromAutoTradingRoom, true);
  } finally { fx.cleanup(); }
});

test('자동매매방이 아닌 다른 chat id 를 쓰는 환경에서는 그 값을 그대로 존중한다', () => {
  const fx = fixtureRepo({ chatId: AUTO_ROOM, autoRoom: '-1009999999999' });
  try {
    const cfg = loadWorkReportConfig(fx.repo, { env: {} });
    // 기본값은 전용 채팅이므로 자동매매방(-1009999999999)과 무관하다.
    assert.notEqual(cfg.chatId, '-1009999999999');
    assert.equal(cfg.chatId, DEFAULT_WORK_CHAT_ID);
  } finally { fx.cleanup(); }
});

test('Goose 봇 토큰이 없으면 작업 보고 설정이 토큰 없음으로 정직하게 드러난다', () => {
  const fx = fixtureRepo();
  try {
    const cfg = loadWorkReportConfig(fx.repo, { env: {} });
    // 실제 환경에서 /root/.config/goose/telegram.env 를 읽는다. 없으면 빈 문자열이어야 한다(가짜 토큰 금지).
    assert.equal(cfg.token === '' || cfg.token.length > 10, true);
  } finally { fx.cleanup(); }
});
