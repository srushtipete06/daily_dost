import { expect, type Page } from '@playwright/test';

/** The seeded demo workspace every user signs into. */
export const TENANT = 'demo';
/** Password given to every seeded user by db:seed. */
export const SEED_PASSWORD = 'Demo@12345';
/** The API the web app talks to (VITE_API_URL). */
export const API_BASE = 'http://localhost:3000';

/** The six seeded roles and their emails. */
export const USERS = {
  owner: 'owner@demo.test',
  manager: 'manager@demo.test',
  exec1: 'exec1@demo.test',
  exec2: 'exec2@demo.test',
  marketing: 'marketing@demo.test',
  viewer: 'viewer@demo.test',
} as const;

export type Role = keyof typeof USERS;

/** Leads seeded for exec1 (3) and exec2 (2), used to assert list scoping. */
export const SEEDED_LEADS = {
  exec1: ['Rahul Sharma', 'Priya Mehta', 'Rajesh Patil'],
  exec2: ['Kiran Patil', 'Neha Joshi'],
  all: ['Rahul Sharma', 'Priya Mehta', 'Kiran Patil', 'Neha Joshi', 'Rajesh Patil'],
} as const;

/**
 * Sign in as a seeded user and wait until the app shell has rendered.
 * Returns the page, already on the Today home screen.
 */
export async function signIn(page: Page, role: Role, { password = SEED_PASSWORD } = {}): Promise<Page> {
  await page.goto('/');
  await page.getByLabel('Workspace').fill(TENANT);
  await page.getByLabel('Email').fill(USERS[role]);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  // The shell renders once the session is stored: the who-bar shows name + role.
  await page
    .getByText(/Olivia Owner|Manish Manager|Rahul Exec|Priya Exec|Mira Marketing|Vik Viewer/)
    .waitFor({ state: 'visible', timeout: 15_000 });
  return page;
}

/** Open the Leads screen from the shell sidebar, waiting for the list to hydrate. */
export async function openLeads(page: Page): Promise<void> {
  await page.getByRole('link', { name: 'Leads' }).click();
  await page.getByRole('heading', { name: 'Leads' }).waitFor({ state: 'visible', timeout: 15_000 });
  // The initial sync pull populates the local lead list asynchronously.
  await expect(async () => {
    const names = await leadNames(page);
    expect(names.length).toBeGreaterThan(0);
  }).toPass({ timeout: 25_000 });
}

/** Return the visible text of every lead row on the Leads screen. */
export async function leadNames(page: Page): Promise<string[]> {
  return page.locator('.lead strong').allTextContents();
}

/** True when the "+ Add lead" button is present (only for roles with lead:create). */
export async function hasAddLeadButton(page: Page): Promise<boolean> {
  return page.getByRole('button', { name: '+ Add lead' }).isVisible();
}

/** The Add Lead dialog, scoped so background lead-list controls are not matched. */
export function addLeadDialog(page: Page) {
  return page.getByRole('dialog', { name: 'Add a lead' });
}

/**
 * Bearer token for a seeded role, obtained through the real login endpoint.
 * Cached per role within the test worker.
 */
const tokenCache: Record<Role, string | null> = {
  owner: null, manager: null, exec1: null, exec2: null, marketing: null, viewer: null,
};
async function accessTokenFor(role: Role): Promise<string> {
  if (tokenCache[role]) return tokenCache[role]!;
  const res = await fetch(`${API_BASE}/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tenant: TENANT, email: USERS[role], password: SEED_PASSWORD, deviceId: 'playwright-setup' }),
  });
  if (!res.ok) throw new Error(`setup login for ${role} failed: ${res.status}`);
  const body = await res.json();
  tokenCache[role] = body.accessToken as string;
  return tokenCache[role]!;
}

/** Create a lead through the API, owned by the given seeded role, returning its id. */
export async function createLeadViaApi(
  owner: Role,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const res = await fetch(`${API_BASE}/v1/records/leads`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await accessTokenFor(owner)}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      name: `E2E ${overrides.name ?? 'Probe Lead'} ${Date.now()}`,
      stage: 'New',
      temp: 'Warm',
      valueMinor: 0,
      currency: 'INR',
      tags: [],
      waOptIn: false,
      ...overrides,
    }),
  });
  if (!res.ok) throw new Error(`create lead via API failed: ${res.status}`);
  const body = await res.json();
  return body.id as string;
}

/** Delete every lead whose name starts with "E2E " so runs stay isolated. */
export async function cleanupE2eLeads(): Promise<void> {
  const ownerToken = await accessTokenFor('owner');
  const leads = await fetch(`${API_BASE}/v1/records/leads?limit=200`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  if (!leads.ok) return;
  const body = await leads.json();
  for (const item of (body.items ?? []) as Array<{ id: string; name: string }>) {
    if (item.name.startsWith('E2E ')) {
      await fetch(`${API_BASE}/v1/records/leads/${item.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
    }
  }
}
