import { useEffect, useMemo, useState } from 'react';
import { Coins, Rocket, ShieldCheck } from 'lucide-react';
import { authorizedFetch } from '@/lib/auth-fetch';
import { SaveConfirmDialog } from '@/components/ui/save-confirm-dialog';
import {
  PAPER_EXECUTION_MARKET_LABELS, PAPER_INVESTMENT_PRESETS_KRW, PAPER_LEVERAGE_PRESETS,
  PAPER_MIN_INVESTMENT_KRW, capPaperLeverage, normalizePaperInvestmentKrw,
  readPaperExecutionPreference, writePaperExecutionPreference,
  type PaperExecutionMarket, type PaperExecutionPreference,
} from '@/lib/paper-execution-preference';

const money = (value: number) => `${value.toLocaleString('ko-KR')}원`;

const MARKET_ORDER: PaperExecutionMarket[] = ['crypto_futures', 'crypto_spot', 'domestic_stock', 'us_stock'];

/**
 * 모의매매 실행 설정 — 시장 · 투자금액 · 레버리지.
 * 저장값은 모의매매 화면의 로컬 설정이며, 실거래 스위치·자동매매 ON/OFF·운영 DB 정책을 바꾸지 않는다.
 * 레버리지 적용값은 서버 status 가 알려준 상한을 넘지 않는다(예: 10배 요청 → 7배 적용).
 */
export function PaperExecutionSettings() {
  const [preference, setPreference] = useState<PaperExecutionPreference>(() =>
    readPaperExecutionPreference(typeof window === 'undefined' ? null : window.localStorage));
  const [serverMaximum, setServerMaximum] = useState<number | null>(null);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await authorizedFetch('/api/trade-automation/status', { signal: controller.signal });
        const payload = await response.json() as { maximumBitgetLeverage?: number };
        if (cancelled) return;
        if (response.ok && Number.isFinite(Number(payload.maximumBitgetLeverage))) {
          setServerMaximum(Number(payload.maximumBitgetLeverage));
        }
      } catch {
        // 읽기 실패 시 상한을 단정하지 않는다(화면은 '서버 상한 확인 필요'로 표시).
        if (!cancelled) setServerMaximum(null);
      }
    })();
    return () => { cancelled = true; controller.abort(); };
  }, []);

  const leverage = useMemo(
    () => capPaperLeverage(preference.leverage, serverMaximum ?? preference.leverage),
    [preference.leverage, serverMaximum],
  );
  const notionalKrw = preference.investmentKrw * leverage.applied;

  function update(next: Partial<PaperExecutionPreference>) {
    setPreference((current) => ({ ...current, ...next }));
    setError('');
  }

  function save() {
    if (preference.investmentKrw < PAPER_MIN_INVESTMENT_KRW) {
      setError(`투자금액은 ${money(PAPER_MIN_INVESTMENT_KRW)} 이상이어야 합니다.`);
      return;
    }
    writePaperExecutionPreference(window.localStorage, {
      market: preference.market,
      investmentKrw: normalizePaperInvestmentKrw(preference.investmentKrw),
      leverage: leverage.requested,
    });
    setSaved(true);
  }

  return (
    <section className="space-y-4" data-testid="paper-execution-settings">
      <div>
        <div className="flex items-center gap-2">
          <Coins className="h-4 w-4 text-primary" aria-hidden />
          <h2 className="text-sm font-bold">모의매매 실행 설정</h2>
        </div>
        <p className="mt-1 break-keep text-[11px] leading-4 text-muted-foreground">
          여기서 정한 시장·투자금액·레버리지는 모의 주문 금액 계산에만 쓰입니다. 실거래 스위치와 자동매매 ON/OFF는 바뀌지 않습니다.
        </p>
      </div>

      <div>
        <p className="text-xs font-semibold">시장</p>
        <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
          {MARKET_ORDER.map((market) => (
            <button
              key={market}
              type="button"
              onClick={() => update({ market })}
              data-testid={`paper-execution-market-${market}`}
              data-active={preference.market === market}
              className={[
                'min-h-11 rounded-xl border px-2 text-xs font-bold transition',
                preference.market === market
                  ? 'border-primary bg-primary/10 text-primary'
                  : 'border-card-border bg-card text-foreground',
              ].join(' ')}
            >
              {PAPER_EXECUTION_MARKET_LABELS[market]}
            </button>
          ))}
        </div>
      </div>

      <div>
        <label className="text-xs font-semibold" htmlFor="paper-investment-krw">투자금액</label>
        <div className="mt-1 flex items-center gap-2">
          <input
            id="paper-investment-krw"
            data-testid="paper-investment-krw"
            className="h-11 min-w-0 flex-1 rounded-xl border border-border bg-background px-3 text-sm font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring"
            type="number"
            min={PAPER_MIN_INVESTMENT_KRW}
            step={1000}
            inputMode="numeric"
            value={preference.investmentKrw}
            onChange={(event) => update({ investmentKrw: Number(event.target.value) })}
          />
          <span className="text-xs font-semibold text-muted-foreground">원</span>
        </div>
        <div className="mt-2 flex flex-wrap gap-2">
          {PAPER_INVESTMENT_PRESETS_KRW.map((amount) => (
            <button
              key={amount}
              type="button"
              onClick={() => update({ investmentKrw: amount })}
              data-testid={`paper-investment-preset-${amount}`}
              className={[
                'min-h-9 rounded-lg border px-3 text-xs font-bold',
                preference.investmentKrw === amount ? 'border-primary text-primary' : 'border-card-border text-foreground',
              ].join(' ')}
            >
              {money(amount)}
            </button>
          ))}
        </div>
      </div>

      <div>
        <p className="text-xs font-semibold">레버리지</p>
        <div className="mt-2 grid grid-cols-3 gap-2">
          {PAPER_LEVERAGE_PRESETS.map((requested) => {
            const preview = capPaperLeverage(requested, serverMaximum ?? requested);
            return (
              <button
                key={requested}
                type="button"
                onClick={() => update({ leverage: requested })}
                data-testid={`paper-leverage-preset-${requested}`}
                className={[
                  'min-h-11 rounded-xl border px-2 text-xs font-bold',
                  preference.leverage === requested ? 'border-primary bg-primary/10 text-primary' : 'border-card-border bg-card text-foreground',
                ].join(' ')}
              >
                {requested}배{preview.capped ? ` → ${preview.applied}배` : ''}
              </button>
            );
          })}
        </div>
        <p className="mt-2 break-keep text-[11px] font-semibold text-muted-foreground" data-testid="paper-leverage-applied">
          요청 {leverage.requested}배 · 적용 {leverage.applied}배 · 서버 상한 {leverage.maximumKnown ? `${leverage.maximum}배` : '확인 필요'}
          {leverage.capped ? ' (요청값이 상한을 넘어 자동 제한)' : ''}
        </p>
      </div>

      <dl className="grid grid-cols-2 gap-2 rounded-xl border border-card-border bg-muted/40 p-3 text-xs">
        <div><dt className="font-semibold text-muted-foreground">주문 명목가치</dt><dd className="mt-1 font-black">{money(notionalKrw)}</dd></div>
        <div><dt className="font-semibold text-muted-foreground">필요 증거금(참고)</dt><dd className="mt-1 font-black">{money(preference.investmentKrw)}</dd></div>
      </dl>

      <p className="flex items-start gap-1 break-keep text-[11px] leading-4 text-muted-foreground">
        <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600" aria-hidden />
        레버리지 변경은 새 모의 주문부터 적용되며, 이미 열린 모의포지션의 배율은 서버가 기록한 값 그대로 유지됩니다.
      </p>

      {error ? <p role="alert" className="text-xs font-bold text-amber-700">{error}</p> : null}

      <button
        type="button"
        onClick={save}
        data-testid="paper-execution-save"
        className="flex min-h-11 w-full items-center justify-center gap-2 rounded-xl bg-primary text-sm font-extrabold text-primary-foreground"
      >
        <Rocket className="h-4 w-4" aria-hidden />
        모의매매 설정 저장
      </button>

      <SaveConfirmDialog
        open={saved}
        onConfirm={() => setSaved(false)}
        detail={`${PAPER_EXECUTION_MARKET_LABELS[preference.market]} · ${money(preference.investmentKrw)} · ${leverage.applied}배`}
      />
    </section>
  );
}
