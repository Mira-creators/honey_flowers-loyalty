import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Slow laptops (Windows, Defender scanning) need far more than the 5 s default per test; a real hang still fails.
    testTimeout: 60_000,
  },
});
