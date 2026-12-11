import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // The suites spawn real processes, assert on PIDs and on the shared temp directory, and
    // measure timing. Running the files one after another keeps them from disturbing each other.
    fileParallelism: false,
  },
});
