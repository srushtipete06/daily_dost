import { test, expect } from '@playwright/test';
import { signIn, openLeads, leadNames, SEEDED_LEADS, hasAddLeadButton } from './helpers';

test.describe('Authorization (as shown in the UI)', () => {
  test("viewer can read leads but cannot create one", async ({ page }) => {
    await signIn(page, 'viewer');
    await openLeads(page);
    // VIEWER has lead:read (all) but not lead:create.
    const names = await leadNames(page);
    expect(names.length).toBeGreaterThan(0);
    await expect(await hasAddLeadButton(page)).toBe(false);
  });

  test("manager sees the whole team's leads", async ({ page }) => {
    await signIn(page, 'manager');
    await openLeads(page);
    const names = await leadNames(page);
    for (const lead of SEEDED_LEADS.all) {
      expect(names).toContain(lead);
    }
  });

  test("exec1 sees only their own leads, not exec2's", async ({ page }) => {
    await signIn(page, 'exec1');
    await openLeads(page);
    const names = await leadNames(page);
    for (const lead of SEEDED_LEADS.exec1) {
      expect(names).toContain(lead);
    }
    for (const lead of SEEDED_LEADS.exec2) {
      expect(names).not.toContain(lead);
    }
  });
});
