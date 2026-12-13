import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { describeErrorForDisplay } from './error-reason.ts';

const root = fileURLToPath(new URL('../', import.meta.url));

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}${entry.name}`;
    if (entry.isDirectory()) return filesUnder(`${path}/`);
    return entry.name.endsWith('.tsx') && !entry.name.includes('.test.') ? [path] : [];
  });
}

const UI_FILES = [...filesUnder(`${root}pages/`), ...filesUnder(`${root}components/`)];
const source = (file: string) => readFileSync(file, 'utf8');

// 개발자 도구 화면은 zod 이슈 코드를 그대로 보여주는 것이 목적이므로 예외로 둔다.
// 삭제한 화면(화면 배치 편집·자동매매/페이퍼 전용 패널)은 번들에 포함되지 않는다.
const RAW_ERROR_RENDER_WHITELIST = [
  'ui-builder-layout-control.tsx',
  'components/auto-trading-position-summary.tsx',
  'components/paper-execution-settings.tsx',
];

describe('오류 표시는 공통 error-reason 매핑을 거친다', () => {
  it('원시 에러 문자열을 그대로 렌더하는 화면이 없다', () => {
    const offenders = UI_FILES.filter((file) => !RAW_ERROR_RENDER_WHITELIST.some((name) => file.endsWith(name)))
      .filter((file) => /\{error\.message\}|\{err\.message\}|\{error\}<|\{error\}\s*<\/p>/.test(source(file)))
      .map((file) => file.replace(root, ''));
    assert.deepEqual(offenders, []);
  });

  it('정규화한 화면들은 describeErrorForDisplay 를 실제로 사용한다', () => {
    const fixed = [
      'pages/admin.tsx',
      'pages/ai-chat.tsx',
      'pages/portfolio-v2.tsx',
      'components/research-copilot-panel.tsx',
      'components/user-broker-telegram-panel.tsx',
      'components/paper-trading-panel.tsx',
      'components/paper-journal-sync-analytics-panel.tsx',
      'components/unified-trade-journal-panel.tsx',
      'components/brokerage-account-connections.tsx',
      'components/auto-trading-safety-gate-panel.tsx',
      'components/backtest-research-panel.tsx',
      'components/trading-ai-review-panel.tsx',
      'components/unified-asset-search.tsx',
      'components/crypto-trading-workspace.tsx',
    ];
    for (const relative of fixed) {
      const text = source(`${root}${relative}`);
      assert.ok(text.includes('describeErrorForDisplay'), `${relative} should normalize its error text`);
    }
  });

  it('인증(401)·권한(403)·타임아웃 문구가 서로 구분된다', () => {
    const unauthorized = describeErrorForDisplay({ status: 401 });
    const forbidden = describeErrorForDisplay({ status: 403 });
    const timeout = describeErrorForDisplay(Object.assign(new Error('x'), { name: 'AbortError' }));
    assert.match(unauthorized, /로그인/);
    assert.match(forbidden, /권한/);
    assert.match(timeout, /시간/);
    assert.equal(new Set([unauthorized, forbidden, timeout]).size, 3);
  });

  it('이미 한국어로 작성된 안내 문구는 덮어쓰지 않는다', () => {
    const authored = '회원 목록의 최신 상태를 확인한 뒤 다시 시도해 주세요.';
    assert.equal(describeErrorForDisplay(authored), authored);
  });

  it('원시 전송 오류는 한국어 설명으로 바뀐다', () => {
    assert.equal(/Failed to fetch/.test(describeErrorForDisplay(new TypeError('Failed to fetch'))), false);
  });
});
