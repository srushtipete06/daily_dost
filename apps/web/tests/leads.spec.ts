import { test, expect } from '@playwright/test';
import { signIn, openLeads, leadNames, addLeadDialog, SEEDED_LEADS, cleanupE2eLeads } from './helpers';

test.describe('Leads (CRUD)', () => {
  test.beforeEach(async ({ page }) => {
    await signIn(page, 'exec1');
    await openLeads(page);
  });

  test('sees only the exec1-owned seeded leads on first load', async ({ page }) => {
    const names = await leadNames(page);
    for (const lead of SEEDED_LEADS.exec1) {
      expect(names).toContain(lead);
    }
    // exec2's leads are not in exec1's scope.
    for (const lead of SEEDED_LEADS.exec2) {
      expect(names).not.toContain(lead);
    }
  });

  test('creates a lead through the Add Lead form and sees it in the list', async ({ page }) => {
    const name = `E2E New Lead ${Date.now()}`;
    const dialog = addLeadDialog(page);
    await page.getByRole('button', { name: '+ Add lead' }).click();
    await expect(dialog).toBeVisible();

    await dialog.getByLabel('Name *').fill(name);
    await dialog.getByLabel('Company').fill('E2E Co');
    await dialog.getByLabel('Phone').fill('98765 43210');
    await dialog.getByLabel('Email').fill('e2e@example.test');
    await dialog.getByLabel('Stage').selectOption('Proposal');
    await dialog.getByLabel('Temperature').selectOption('Hot');
    await dialog.getByLabel('Potential value (INR)').fill('150000');
    await dialog.getByLabel('Next action', { exact: true }).fill('Send the quote');

    await dialog.getByRole('button', { name: 'Save lead' }).click();

    await expect(dialog).not.toBeVisible();
    await expect(page.getByRole('button', { name: '+ Add lead' })).toBeVisible();

    await expect(async () => {
      expect(await leadNames(page)).toContain(name);
    }).toPass({ timeout: 15_000 });

    // Clean up the lead created through the UI so the next run starts clean.
    await cleanupE2eLeads();
  });

  test('rejects a lead with an empty name (device validation)', async ({ page }) => {
    const dialog = addLeadDialog(page);
    await page.getByRole('button', { name: '+ Add lead' }).click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Save lead' }).click();
    await expect(page.locator('#lead-name-err')).toHaveText('Enter a name.');
    // The modal stays open and nothing is created.
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
  });

  test('rejects an invalid phone number', async ({ page }) => {
    const dialog = addLeadDialog(page);
    await page.getByRole('button', { name: '+ Add lead' }).click();
    await dialog.getByLabel('Name *').fill('E2E Bad Phone');
    await dialog.getByLabel('Phone').fill('not-a-phone');
    await dialog.getByRole('button', { name: 'Save lead' }).click();
    await expect(page.locator('#lead-phone-err')).toHaveText(
      'Enter a phone number: 6 to 20 digits, with + ( ) - and spaces allowed.',
    );
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
  });

  test('rejects an invalid email address', async ({ page }) => {
    const dialog = addLeadDialog(page);
    await page.getByRole('button', { name: '+ Add lead' }).click();
    await dialog.getByLabel('Name *').fill('E2E Bad Email');
    await dialog.getByLabel('Email').fill('not-an-email');
    await dialog.getByRole('button', { name: 'Save lead' }).click();
    await expect(page.locator('#lead-email-err')).toHaveText(
      'Enter an email address like name@example.com.',
    );
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
  });

  test('filters the list by stage', async ({ page }) => {
    await page.getByRole('group', { name: 'Stage' }).getByRole('button', { name: 'Proposal' }).click();
    await expect(async () => {
      const names = await leadNames(page);
      expect(names.length).toBeGreaterThan(0);
      expect(names.every((n) => SEEDED_LEADS.exec1.includes(n))).toBe(true);
    }).toPass({ timeout: 15_000 });
  });
});
