import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    // Unit tests only; tests/*.spec.ts are Playwright (B22) and run with `playwright test`.
    include: ['src/**/*.test.{ts,tsx}'],
    restoreMocks: true,
  },
});
