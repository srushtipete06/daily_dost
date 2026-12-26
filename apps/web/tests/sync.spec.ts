import { test, expect } from '@playwright/test';
import { signIn, openLeads, leadNames, SEEDED_LEADS, cleanupE2eLeads } from './helpers';

test.describe('Sync & offline simulation', () => {
  test.beforeEach(async ({ page }) => {
    await signIn(page, 'exec1');
    await openLeads(page);
    // Wait for the initial sync pull to populate the local lead list.
    await expect(async () => {
      expect(await leadNames(page)).toContain(SEEDED_LEADS.exec1[0]);
    }).toPass({ timeout: 20_000 });
  });

  test('shows "Up to date" while online', async ({ page }) => {
    await expect(page.locator('.syncbar [role="status"]')).toHaveText('Up to date');
  });

  test('creates a lead while offline, then syncs it on reconnect', async ({ page, request }) => {
    const name = `E2E Offline Lead ${Date.now()}`;

    // Go offline: all API requests fail, writes go to the local outbox only.
    await page.context().setOffline(true);

    await page.getByRole('button', { name: '+ Add lead' }).click();
    await page.getByLabel('Name *').fill(name);
    await page.getByRole('button', { name: 'Save lead' }).click();
    await expect(page.getByRole('dialog', { name: 'Add a lead' })).not.toBeVisible();

    // The change is pending locally and the sync centre reports offline.
    await expect(async () => {
      const text = await page.locator('.syncbar').textContent();
      expect(text).toContain('pending');
    }).toPass({ timeout: 15_000 });
    await expect(page.locator('.syncbar [role="status"]')).toHaveText('Offline');

    // Reconnect and flush the outbox.
    await page.context().setOffline(false);
    await page.getByRole('button', { name: 'Sync now' }).click();

    await expect(async () => {
      const text = await page.locator('.syncbar').textContent();
      expect(text).toBe('Up to date');
    }).toPass({ timeout: 30_000 });

    // The offline-created lead is now in the list.
    await expect(async () => {
      expect(await leadNames(page)).toContain(name);
    }).toPass({ timeout: 15_000 });

    // It survives a reload: IndexedDB kept it locally and the server accepted it.
    await page.reload();
    await expect(async () => {
      expect(await leadNames(page)).toContain(name);
    }).toPass({ timeout: 20_000 });

    await cleanupE2eLeads();
  });
});
