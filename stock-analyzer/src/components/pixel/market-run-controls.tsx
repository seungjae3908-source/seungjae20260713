import { useState } from 'react';
import { authorizedFetch } from '@/lib/auth-fetch';
import { PIXEL, PIXEL_SANS } from '@/lib/pixel-floor';

/**
 * 4시장 완전 격리 제어판.
 *
 * 시장마다 [자동/수동] · [시작/정지] · [비상정지] 버튼이 따로 있고, 한 시장을
 * 누르면 그 시장만 바뀐다. 서버는 `POST /api/trade-automation/run`
 * body.market 으로 시장을 구분하고, 그 시장의 marketEnabled/exchangeEnabled만
 * 토글한다(다른 시장은 그대로).
 *
 * 주식(국내/미국)은 실거래가 코드 레벨에서 차단되어 있어 시작을 누르면
 * 서버가 STOCK_LIVE_TRADING_BLOCKED(409)로 막고, 화면에는 그 이유가 뜬다.
 */

export type MarketRunKey = 'KR_STOCK' | 'US_STOCK' | 'CRYPTO_SPOT' | 'CRYPTO_FUTURES';

type Row = { key: MarketRunKey; label: string; stock: boolean; assetClass: string };

const ROWS: readonly Row[] = [
  { key: 'KR_STOCK', label: '국내주식', stock: true, assetClass: 'domestic_stock' },
  { key: 'US_STOCK', label: '미국주식', stock: true, assetClass: 'us_stock' },
  { key: 'CRYPTO_SPOT', label: '코인현물', stock: false, assetClass: 'crypto_spot' },
  { key: 'CRYPTO_FUTURES', label: '코인선물', stock: false, assetClass: 'crypto_futures' },
];

const BLOCK_MESSAGE = '실거래가 차단되어 시작할 수 없습니다. 주식은 모의투자만 가능합니다.';

function reasonMessage(error: string | undefined, stock: boolean) {
  switch (error) {
    case 'STOCK_LIVE_TRADING_BLOCKED':
      return BLOCK_MESSAGE;
    case 'GLOBAL_EMERGENCY_STOP_ACTIVE':
      return '전역 긴급정지가 켜져 있어 시작할 수 없습니다.';
    case 'MEMBER_TRADING_RESUME_REQUIRED':
      return '회원 비상정지가 켜져 있어 재개 확인이 필요합니다.';
    case 'AUTO_RUN_LIVE_CONFIRMATION_REQUIRED':
      return '실거래 시장은 자동매매 화면에서 한 번 확인해야 작동할 수 있습니다.';
    default:
      return stock ? BLOCK_MESSAGE : '요청을 처리하지 못했습니다.';
  }
}

export function MarketRunControls({
  marketEnabled,
  blocked,
  onChanged,
}: {
  marketEnabled: Record<string, boolean>;
  blocked: boolean;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState('');

  async function post(path: string, body: Record<string, unknown>, busyKey: string) {
    setBusy(busyKey);
    setNotice('');
    try {
      const response = await authorizedFetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const payload = (await response.json().catch(() => null)) as { error?: string } | null;
      const row = ROWS.find((item) => busyKey.startsWith(item.key));
      if (!response.ok) {
        setNotice(`${row?.label ?? ''} ${reasonMessage(payload?.error, Boolean(row?.stock))}`.trim());
        return;
      }
      const action = busyKey.endsWith(':kill')
        ? '비상정지를 실행했습니다.'
        : busyKey.endsWith(':stop')
          ? '정지했습니다.'
          : busyKey.endsWith(':start')
            ? '자동매매를 시작했습니다.'
            : '모드를 바꿨습니다.';
      setNotice(`${row?.label ?? ''} ${action}`.trim());
      onChanged();
    } catch {
      setNotice('요청이 실패했습니다. 잠시 후 다시 시도해 주세요.');
    } finally {
      setBusy(null);
    }
  }

  const button = (
    label: string,
    tone: 'gold' | 'red' | 'line',
    disabled: boolean,
    onClick: () => void,
    testId: string,
  ) => (
    <button
      type="button"
      data-testid={testId}
      disabled={disabled}
      onClick={onClick}
      style={{
        padding: '5px 9px',
        border: `1px solid ${tone === 'line' ? PIXEL.line : tone === 'gold' ? PIXEL.gold : '#ef4444'}`,
        background: tone === 'line' ? 'transparent' : tone === 'gold' ? 'rgba(212,175,55,0.14)' : 'rgba(239,68,68,0.14)',
        color: tone === 'line' ? PIXEL.text : tone === 'gold' ? PIXEL.gold : '#fca5a5',
        fontFamily: PIXEL_SANS,
        fontSize: 10.5,
        fontWeight: 700,
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.45 : 1,
        borderRadius: 6,
        whiteSpace: 'nowrap',
      }}
    >
      {label}
    </button>
  );

  return (
    <section aria-label="시장별 자동매매 제어" data-testid="market-run-controls" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <p style={{ margin: 0, fontFamily: PIXEL_SANS, fontSize: 11, fontWeight: 800, color: PIXEL.text }}>시장별 제어</p>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(230px, 1fr))', gap: 6 }}>
        {ROWS.map((row) => {
          const auto = marketEnabled[row.assetClass] === true;
          const busyRow = busy?.startsWith(row.key) ?? false;
          return (
            <div
              key={row.key}
              data-testid={`market-card-${row.key}`}
              style={{ border: `1px solid ${PIXEL.line}`, background: PIXEL.shell, borderRadius: 8, padding: 8, display: 'flex', flexDirection: 'column', gap: 6 }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                <span style={{ fontFamily: PIXEL_SANS, fontSize: 11.5, fontWeight: 800, color: PIXEL.text }}>{row.label}</span>
                <span
                  data-testid={`market-mode-${row.key}`}
                  style={{ fontFamily: PIXEL_SANS, fontSize: 10, fontWeight: 700, color: auto ? PIXEL.gold : PIXEL.textMuted }}
                >
                  {auto ? '자동' : '수동'}
                </span>
              </div>
              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', justifyContent: 'center' }}>
                {button(
                  auto ? '수동' : '자동',
                  'line',
                  busyRow,
                  () => void post('/api/trade-automation/run', { running: !auto, market: row.key }, `${row.key}:mode`),
                  `market-auto-${row.key}`,
                )}
                {button(
                  '시작',
                  'gold',
                  busyRow || blocked,
                  () => void post(
                    '/api/trade-automation/run',
                    { running: true, market: row.key, confirmation: { liveAutomaticWithoutPerOrderApproval: true } },
                    `${row.key}:start`,
                  ),
                  `market-start-${row.key}`,
                )}
                {button(
                  '정지',
                  'line',
                  busyRow,
                  () => void post('/api/trade-automation/run', { running: false, market: row.key }, `${row.key}:stop`),
                  `market-stop-${row.key}`,
                )}
                {button(
                  '비상정지',
                  'red',
                  busyRow,
                  () => void post('/api/trade-automation/run/kill', { market: row.key }, `${row.key}:kill`),
                  `market-kill-${row.key}`,
                )}
              </div>
            </div>
          );
        })}
      </div>
      {notice ? (
        <p role="status" data-testid="market-run-notice" style={{ margin: 0, fontFamily: PIXEL_SANS, fontSize: 11, lineHeight: 1.5, color: PIXEL.text }}>
          {notice}
        </p>
      ) : null}
    </section>
  );
}

export default MarketRunControls;
