import { expect, test } from '@playwright/test';

/**
 * 설치 안내(/install) — 공개 화면의 실제 버튼 동작 검증 (읽기 전용).
 *
 * 쓰기/설치 강행은 하지 않는다. "링크 복사"만 눌러 사용자 피드백이 실제로 나오는지 확인한다.
 * (클립보드 권한은 insecure context/헤드리스에서 실패할 수 있으므로, 실패해도 사용자에게
 *  실패를 알리는 피드백이 있으면 정상으로 본다. 아무 반응이 없는 것만 결함이다.)
 */

test('[install] 링크 복사 버튼이 사용자 피드백을 돌려준다', async ({ page, context }, testInfo) => {
  const writes: string[] = [];
  const pageErrors: string[] = [];
  await context.route('**/*', async (route) => {
    const method = route.request().method().toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return route.continue();
    writes.push(`${method} ${new URL(route.request().url()).pathname}`);
    return route.abort('blockedbyclient');
  });
  page.on('pageerror', (error) => pageErrors.push(String(error.message).slice(0, 160)));

  await page.goto('/install', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('button', { name: /링크 복사/u })).toBeVisible({ timeout: 30_000 });

  await page.getByRole('button', { name: /링크 복사/u }).click();
  // 클릭 후 "복사" 상태 문구가 버튼/주변에 나타나야 한다(성공/실패 무관, 무반응은 결함).
  await expect
    .poll(async () => ((await page.textContent('body')) ?? '').replace(/\s+/gu, ' '), { timeout: 8_000 })
    .toMatch(/복사(됨|했|되었|실패|불가|지원)/u);

  const text = ((await page.textContent('body')) ?? '').replace(/\s+/gu, ' ').trim();
  await testInfo.attach('install-interaction.json', {
    body: JSON.stringify({ afterCopy: text.slice(0, 500), writes, pageErrors }, null, 2),
    contentType: 'application/json',
  });
  console.log(`INSTALL_CLICK ${JSON.stringify({ writes, pageErrors, tail: text.slice(-160) })}`);

  expect(writes, '설치 안내 화면에서 쓰기 요청이 나가면 안 된다').toEqual([]);
  expect(pageErrors, '설치 안내 화면에서 pageerror 가 없어야 한다').toEqual([]);
});
