import { expect, test } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

/**
 * 시장별 연구 결과 패널 검증.
 * - 실행 조건: RESEARCH_MARKETS_E2E_BASE_URL + 인증 세션(스토리지 상태)이 제공될 때만 실행.
 * - 운영 배포/PM2 재시작 없이, 스테이징 또는 로컬 프리뷰에 대해 읽기 전용으로만 검사한다.
 * - 캡처는 docs/research-ui-captures/ 에 저장한다(강제 승인 전 배포 금지).
 */
const baseUrl = String(process.env.RESEARCH_MARKETS_E2E_BASE_URL ?? '').replace(/\/$/, '');
const enabled = Boolean(baseUrl) && process.env.RESEARCH_MARKETS_E2E === 'true';
// ESM 환경: cwd는 stock-analyzer 이므로 상위 docs 로 저장한다.
const captureDir = path.resolve(process.cwd(), '../docs/research-ui-captures');

async function openResearchCenter(page: import('@playwright/test').Page) {
  await page.goto(`${baseUrl}/research-center`, { waitUntil: 'domcontentloaded' });
  const panel = page.getByTestId('research-markets-panel');
  await expect(panel).toBeVisible({ timeout: 30_000 });
  return panel;
}

test.describe('시장별 연구 결과 패널 (읽기 전용)', () => {
  test.skip(!enabled, 'RESEARCH_MARKETS_E2E=1 과 RESEARCH_MARKETS_E2E_BASE_URL, 인증 세션이 필요합니다.');

  test('모바일: 4개 시장 결과와 상태 배지가 보인다', async ({ page }) => {
    mkdirSync(captureDir, { recursive: true });
    await page.setViewportSize({ width: 390, height: 844 });
    const panel = await openResearchCenter(page);
    await expect(panel).toContainText('시장별 연구 결과');
    await expect(panel.getByRole('tab')).toHaveCount(5);
    await panel.getByRole('tab', { name: /코인 선물 15m/ }).click();
    await expect(panel).toContainText('shadow 후보');
    await expect(panel).toContainText('SHA 일치');
    await page.screenshot({ path: path.join(captureDir, 'research-markets-mobile.png'), fullPage: true });
  });

  test('데스크톱: 1H 개선 미달과 기준선/후보 비교가 보인다', async ({ page }) => {
    mkdirSync(captureDir, { recursive: true });
    await page.setViewportSize({ width: 1440, height: 900 });
    await openResearchCenter(page);
    const panel = page.getByTestId('research-markets-panel');
    await panel.getByRole('tab', { name: /코인 선물 1H/ }).click();
    await expect(panel).toContainText('연구 보류');
    await expect(panel).toContainText('LogLoss');
    await expect(panel).toContainText('악화');
    await expect(panel).not.toContainText('/root/');
    await page.screenshot({ path: path.join(captureDir, 'research-markets-desktop.png'), fullPage: true });
  });
});
