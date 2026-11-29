import { existsSync } from 'node:fs'
import { defineConfig, devices } from '@playwright/test'

// Browser tests: the real web app, served by the real API, on a real
// database. They use the test database (TEST_DATABASE_URL in
// apps/api/.env, or set by CI), never the development one. Files go to a
// real SeaweedFS, in the bucket TEST_S3_BUCKET.
if (existsSync('../api/.env')) {
  process.loadEnvFile('../api/.env')
}
const databaseUrl = process.env.TEST_DATABASE_URL
if (!databaseUrl) {
  throw new Error(
    'TEST_DATABASE_URL is not set. Copy apps/api/.env.example to apps/api/.env.',
  )
}

// Not 3000, so a development API can keep running alongside.
const port = 3100
// The fake AI service the API talks to (e2e/fake-ai-server.mjs).
const aiPort = 3199

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://localhost:${port}`,
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  // Builds everything, brings the test database up to date, then starts
  // the API, which also serves the built web app (docs/adr/0001).
  webServer: [
    // A fake AI service (AI PR A): the API below is set up to use it, so the
    // real provider code runs and no real AI is ever called.
    {
      command: `node e2e/fake-ai-server.mjs`,
      url: `http://127.0.0.1:${aiPort}/`,
      env: { FAKE_AI_PORT: String(aiPort) },
      timeout: 30_000,
      reuseExistingServer: false,
    },
    {
      command: [
        'npm run build -w packages/shared',
        'npm run build -w apps/web',
        'npm run build -w apps/api',
        'npm exec -w apps/api -- prisma migrate deploy',
        'npm run start:prod -w apps/api',
      ].join(' && '),
      cwd: '../..',
      url: `http://localhost:${port}/api`,
      env: {
        DATABASE_URL: databaseUrl,
        PORT: String(port),
        // The file storage settings (S3_*) come from apps/api/.env or CI, but
        // the API uses the tests' own bucket, never the development one.
        ...(process.env.TEST_S3_BUCKET
          ? { S3_BUCKET: process.env.TEST_S3_BUCKET }
          : {}),
        // AI is set up against the fake service above, whatever apps/api/.env
        // says, so the tests never use a real key.
        AI_PROVIDER: 'openai-compatible',
        AI_MODEL: 'fake-model',
        AI_BASE_URL: `http://127.0.0.1:${aiPort}`,
        AI_API_KEY: '',
        AI_REQUESTS_PER_HOUR: '1000',
      },
      timeout: 180_000,
      reuseExistingServer: false,
    },
  ],
})
