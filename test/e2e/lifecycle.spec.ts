import { expect, test } from '@playwright/test';

const FIXTURE_URL = 'http://127.0.0.1:5173/e2e-fixtures/plugin.js';

test('install, persist storage across reload, and clean unmount', async ({ page }) => {
  await page.goto('/');

  await page.getByLabel('Plugin Source URL').fill(FIXTURE_URL);
  await page.getByRole('button', { name: 'Install Plugin' }).click();

  await expect(page.getByRole('heading', { name: '安裝插件' })).toBeVisible();
  await page.getByRole('button', { name: '確認安裝' }).click();

  const fixtureRoot = page.locator('[data-testid="fixture-root"]');
  await expect(fixtureRoot).toBeVisible();
  await expect(page.locator('[data-testid="fixture-value"]')).toHaveText('0');

  // The style must live inside the plugin shadow root, not the host head.
  const shadowStyleCount = await page.evaluate(() => {
    const wrapper = document.querySelector('.orbit-plugin-sandbox');
    return wrapper?.shadowRoot?.querySelectorAll('style').length ?? 0;
  });
  expect(shadowStyleCount).toBeGreaterThan(0);

  await page.locator('[data-testid="fixture-increment"]').click();
  await expect(page.locator('[data-testid="fixture-value"]')).toHaveText('1');
  await expect(fixtureRoot).toHaveAttribute('data-saved', '1');

  // Reload: the tab list is restored, storage must survive.
  await page.reload();
  await page.getByRole('tab', { name: /Installed Plugins/ }).click();
  await page.getByRole('button', { name: 'Open', exact: true }).first().click();

  await expect(page.locator('[data-testid="fixture-root"]')).toBeVisible();
  await expect(page.locator('[data-testid="fixture-value"]')).toHaveText('1');

  // Close the tab: plugin must unmount and release its event handlers.
  await page.getByRole('button', { name: 'Close E2E Fixture' }).click();

  await expect(page.locator('.orbit-plugin-sandbox')).toHaveCount(0);
  await expect(page.locator('[data-testid="fixture-root"]')).toHaveCount(0);

  const listenerCount = await page.evaluate(() => window.__ORBIT_DEBUG__?.listenerCount() ?? -1);
  expect(listenerCount).toBe(0);
});
