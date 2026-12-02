import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { aiSettings, startAiApp } from './support/ai.js';
import { resetDatabase } from './support/reset-database.js';
import { signedUpAs, startTestApp } from './support/test-app.js';

// AI PR A, "Provider layer" (acceptance criteria 1 and 2): the API starts
// without AI and says so; a wrong AI setting stops the start with a message
// naming it. The settings come from the environment (AI_PROVIDER and the
// others in apps/api/.env.example), as the storage settings do.
const AI_SETTINGS = [
  'AI_PROVIDER',
  'AI_MODEL',
  'AI_API_KEY',
  'AI_BASE_URL',
  'AI_REQUESTS_PER_HOUR',
  'AI_MAX_INPUT_CHARS',
];

describe('AI on the server (e2e)', () => {
  let app: INestApplication<App> | undefined;
  const before: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const name of AI_SETTINGS) {
      before[name] = process.env[name];
      delete process.env[name];
    }
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    for (const name of AI_SETTINGS) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
  });

  // Starts the API and signs Ana up on a clean database.
  async function startAndSignUp(
    start: () => ReturnType<typeof startTestApp> = startTestApp,
  ) {
    const started = await start();
    app = started.app;
    await resetDatabase(started.prisma);
    return signedUpAs(app, 'ana');
  }

  // The message the API stops with, or a failure when it starts anyway.
  async function startFailure(): Promise<string> {
    let started: Awaited<ReturnType<typeof startTestApp>>;
    try {
      started = await startTestApp();
    } catch (error) {
      return (error as Error).message;
    }
    await started.app.close();
    throw new Error('The API started although an AI setting is wrong');
  }

  // 1
  it('starts with no AI_PROVIDER and says AI is not available', async () => {
    const { agent } = await startAndSignUp();

    const response = await agent.get('/api/server/ai').expect(200);

    expect(response.body).toEqual({ available: false, provider: null });
  });

  // Decision 20
  it('is for signed-in people only: 401 when signed out, and nothing about the setup', async () => {
    process.env['AI_PROVIDER'] = 'anthropic';
    process.env['AI_API_KEY'] = 'sk-ant-never-shown';
    await startAndSignUp();

    const response = await request(app!.getHttpServer())
      .get('/api/server/ai')
      .expect(401);

    expect(response.text).not.toContain('Claude');
    expect(response.text).not.toContain('sk-ant-never-shown');
  });

  // 1
  it('says AI is available as "Claude (Anthropic)" when it is set up for Claude, and tells nothing else', async () => {
    process.env['AI_PROVIDER'] = 'anthropic';
    process.env['AI_API_KEY'] = 'sk-ant-never-shown';
    const { agent } = await startAndSignUp();

    const response = await agent.get('/api/server/ai').expect(200);

    expect(response.body).toEqual({
      available: true,
      provider: 'Claude (Anthropic)',
    });
    expect(response.text).not.toContain('sk-ant-never-shown');
  });

  // 1
  it('says AI is available as "Local model" for an OpenAI-compatible server, without its address', async () => {
    process.env['AI_PROVIDER'] = 'openai-compatible';
    process.env['AI_MODEL'] = 'llama3.1';
    process.env['AI_BASE_URL'] = 'http://localhost:11434';
    const { agent } = await startAndSignUp();

    const response = await agent.get('/api/server/ai').expect(200);

    expect(response.body).toEqual({
      available: true,
      provider: 'Local model',
    });
    expect(response.text).not.toContain('11434');
  });

  // 1
  it('answers the same from the settings a test gives the API', async () => {
    const { agent } = await startAndSignUp(() =>
      startAiApp(aiSettings({ provider: 'openai-compatible' })),
    );

    const response = await agent.get('/api/server/ai').expect(200);

    expect(response.body).toEqual({
      available: true,
      provider: 'Local model',
    });
  });

  // 2
  it('refuses to start for Claude without AI_API_KEY, naming it', async () => {
    process.env['AI_PROVIDER'] = 'anthropic';

    expect(await startFailure()).toContain('AI_API_KEY');
  });

  // 2
  it('refuses to start for an OpenAI-compatible server without AI_BASE_URL, naming it', async () => {
    process.env['AI_PROVIDER'] = 'openai-compatible';
    process.env['AI_MODEL'] = 'llama3.1';

    expect(await startFailure()).toContain('AI_BASE_URL');
  });

  // 2
  it('refuses to start for an OpenAI-compatible server without AI_MODEL, naming it', async () => {
    process.env['AI_PROVIDER'] = 'openai-compatible';
    process.env['AI_BASE_URL'] = 'http://localhost:11434';

    expect(await startFailure()).toContain('AI_MODEL');
  });

  // 2
  it('refuses to start with an AI_PROVIDER it does not know, naming it', async () => {
    process.env['AI_PROVIDER'] = 'gemini';

    expect(await startFailure()).toContain('AI_PROVIDER');
  });

  // 2
  it('refuses to start with a limit that is not a whole number, naming it', async () => {
    process.env['AI_PROVIDER'] = 'anthropic';
    process.env['AI_API_KEY'] = 'sk-ant-test';
    process.env['AI_REQUESTS_PER_HOUR'] = 'many';

    expect(await startFailure()).toContain('AI_REQUESTS_PER_HOUR');
  });
});
