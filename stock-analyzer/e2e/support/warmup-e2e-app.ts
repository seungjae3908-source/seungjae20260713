// 로컬 E2E 웜업: Vite 개발 서버는 첫 요청에서 라우트 청크를 컴파일하느라 ~25초 화면이 비어 있다.
// 테스트 자체의 대기시간을 늘리는 대신, 실행 전에 한 번 데워서 개별 테스트는 짧은 대기로 유지한다.
import { chromium } from '@playwright/test';

// 3화면 계약(사무실·트레이딩·연구실) + 상단 탭(바닥헌터). 삭제된 픽스처 경로 대신 실제 화면 청크를 데운다.
const ROUTES = ['/office', '/trading', '/lab', '/hunter', '/scanner'];

export default async function warmup(): Promise<void> {
  const baseURL = process.env.E2E_BASE_URL ?? `http://127.0.0.1:${process.env.RESEARCH_E2E_PORT ?? 4173}`;
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
    for (const route of ROUTES) {
      await page.goto(`${baseURL}${route}`, { waitUntil: 'load', timeout: 60_000 });
      // 첫 main/헤딩이 뜰 때까지 기다린다(컴파일 완료 신호).
      await page.locator('main, h1').first().waitFor({ state: 'attached', timeout: 120_000 });
    }
  } finally {
    await browser.close();
  }
}
