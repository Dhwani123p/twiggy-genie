import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    env: { PGLITE_DIR: 'memory://', DATABASE_URL: '', SIM_SECONDS_PER_MINUTE: '0.05', LLM_API_KEY: '' },
    testTimeout: 30_000,
    hookTimeout: 60_000,
    fileParallelism: false,
  },
});
