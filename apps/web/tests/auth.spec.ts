import { test, expect } from '@playwright/test';
import { signIn, TENANT, USERS } from './helpers';

test.describe('Authentication', () => {
  test('sign-in page loads with workspace, email and password fields', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByLabel('Workspace')).toBeVisible();
    await expect(page.getByLabel('Email')).toBeVisible();
    await expect(page.getByLabel('Password')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
    await expect(page.getByText('SimpleCRM', { exact: false })).toBeVisible();
  });

  test('signing in as owner reaches the app shell', async ({ page }) => {
    await signIn(page, 'owner');
    await expect(page.getByText('Olivia Owner')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
  });

  test('every seeded role can sign in and reaches the shell', async ({ page }) => {
    for (const role of Object.keys(USERS)) {
      await signIn(page, role as (typeof USERS)[keyof typeof USERS]);
      // The who-bar shows the signed-in person's name and role, proving a session exists.
      await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
      // Sign out so the next iteration starts at the sign-in page.
      await page.getByRole('button', { name: 'Sign out' }).click();
      await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
    }
  });

  test('rejects invalid credentials and stays on the sign-in page', async ({ page }) => {
    await page.goto('/');
    await page.getByLabel('Workspace').fill(TENANT);
    await page.getByLabel('Email').fill(USERS.owner);
    await page.getByLabel('Password').fill('wrong-password');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByRole('alert')).toHaveText('Invalid credentials');
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
  });

  test('requires all fields before submitting', async ({ page }) => {
    await page.goto('/');
    await page.getByRole('button', { name: 'Sign in' }).click();
    // Native required-field validation keeps the form on screen; no session is created.
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
    await expect(page.getByLabel('Email')).toBeVisible();
  });
});
