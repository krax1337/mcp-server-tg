import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Tool output shows local time; pin the zone so expectations hold on any machine.
    env: { TZ: 'UTC' },
  },
});
