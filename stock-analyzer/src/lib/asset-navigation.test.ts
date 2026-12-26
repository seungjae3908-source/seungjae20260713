import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';

// The API test harness bundles these tests as CJS (import.meta.url becomes
// undefined there), while the frontend runner loads them as ESM. Resolve the
// repository root by walking up from cwd so both runtimes work.
function resolveRepositoryRoot(): string {
  let dir = process.cwd();
  for (let depth = 0; depth < 6; depth += 1) {
    if (
      existsSync(path.join(dir, 'stock-analyzer/package.json'))
      && existsSync(path.join(dir, 'api-server/package.json'))
    ) {
      return dir;
    }
    dir = path.dirname(dir);
  }
  throw new Error(`repository root not found from ${process.cwd()}`);
}
const repositoryRoot = resolveRepositoryRoot();

import {
  AssetRouteNotResolved,
  resolveAssetDetailPath,
  resolveLegacyCryptoDetailPath,
} from './asset-navigation.ts';

test('canonical asset resolver routes KR and US assets to stock detail', () => {
  const samsung = resolveAssetDetailPath({ assetClass: 'KR_STOCK', market: 'KR', symbol: '005930', canonicalSymbol: '005930' });
  const aapl = resolveAssetDetailPath({ assetClass: 'US_STOCK', market: 'US', symbol: 'AAPL', canonicalSymbol: 'AAPL' });
  const krEtf = resolveAssetDetailPath({ assetClass: 'KR_ETF', market: 'KR', symbol: '069500', canonicalSymbol: '069500' });
  assert.match(samsung, /^\/stock-info\?/);
  assert.match(samsung, /market=KR/);
  assert.match(samsung, /ticker=005930/);
  assert.match(aapl, /market=US/);
  assert.match(aapl, /ticker=AAPL/);
  assert.match(krEtf, /ticker=069500/);
});

test('canonical asset resolver separates Upbit spot and Bitget futures', () => {
  const spot = resolveAssetDetailPath({ assetClass: 'CRYPTO_SPOT', market: 'UPBIT', symbol: 'KRW-BTC', canonicalSymbol: 'BTC' });
  const futures = resolveAssetDetailPath({ assetClass: 'CRYPTO_FUTURES', market: 'BITGET', symbol: 'BTCUSDT', canonicalSymbol: 'BTCUSDT' });
  assert.match(spot, /coinMarket=spot/);
  assert.match(spot, /symbol=BTC/);
  assert.match(futures, /coinMarket=futures/);
  assert.match(futures, /symbol=BTCUSDT/);
});

test('canonical asset resolver fails closed instead of guessing a detail route', () => {
  assert.throws(
    () => resolveAssetDetailPath({ assetClass: 'CRYPTO_FUTURES', market: 'UPBIT', symbol: 'BTCUSDT', canonicalSymbol: 'BTCUSDT' }),
    AssetRouteNotResolved,
  );
  assert.throws(
    () => resolveAssetDetailPath({ assetClass: 'INDEX', market: 'INDEX', symbol: 'KOSPI', canonicalSymbol: 'KOSPI' }),
    AssetRouteNotResolved,
  );
});

test('legacy crypto route resolves only explicit Upbit spot or Bitget USDT futures identities', () => {
  const spot = resolveLegacyCryptoDetailPath('krw-btc');
  const futures = resolveLegacyCryptoDetailPath('BTCUSDT');
  const ethFutures = resolveLegacyCryptoDetailPath('ethusdt');

  assert.match(spot, /coinMarket=spot/);
  assert.match(spot, /symbol=BTC/);
  assert.match(futures, /coinMarket=futures/);
  assert.match(futures, /symbol=BTCUSDT/);
  assert.match(ethFutures, /coinMarket=futures/);
  assert.match(ethFutures, /symbol=ETHUSDT/);
  assert.throws(() => resolveLegacyCryptoDetailPath('BTC'), AssetRouteNotResolved);
  assert.throws(() => resolveLegacyCryptoDetailPath('BTCUSD'), AssetRouteNotResolved);
  assert.throws(() => resolveLegacyCryptoDetailPath(''), AssetRouteNotResolved);
});

test('legacy stock and crypto 상세 라우트는 3화면 정리와 함께 제거되었다', () => {
  const app = readFileSync(path.join(repositoryRoot, 'stock-analyzer/src/App.tsx'), 'utf8');
  // 2026-12-13 대표 결정: 화면은 /office · /trading · /lab 세 개만 남긴다.
  // 레거시 /stock/:ticker 진입은 화면이 아니라 canonical /stock-info 로의 replace 리다이렉트로만
  // 유지한다(2026-12-27 CI 계약: staging-detail-canonical-route-contract).
  assert.match(app, /<Route path="\/stock\/:ticker" component={LegacyStockDetailRedirect} \/>/);
  assert.match(app, /function LegacyStockDetailRedirect\(\)/);
  assert.match(app, /if \(target\) navigate\(target, \{ replace: true \}\);/);
  assert.doesNotMatch(app, /<Route path="\/crypto\/:symbol"/);
  assert.doesNotMatch(app, /<Route path="\/stock-info"/);
  assert.match(app, /<Redirect to="\/office" replace \/>/);
});
