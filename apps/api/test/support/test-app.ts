import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../../src/app.module.js';
import { configureApp } from '../../src/configure-app.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';

// What a test can put in place of the AI settings and the AI provider the
// API reads from its environment (AI PR A). The tokens are in
// src/ai/ai-provider.ts (AI_PROVIDER) and src/ai/ai-settings.ts
// (AI_SETTINGS); CI never calls a real AI, so a test gives the API a
// FakeAiProvider (see fake-ai-provider.ts) and the settings it should read.
export interface TestAi {
  provider: unknown;
  settings: unknown;
}

// The whole API, set up as main.ts does, for end-to-end tests. With `ai`, the
// API uses that provider and those settings instead of reading AI_*.
export async function startTestApp(options: { ai?: TestAi } = {}): Promise<{
  app: INestApplication<App>;
  prisma: PrismaService;
}> {
  let builder = Test.createTestingModule({ imports: [AppModule] });
  if (options.ai) {
    // Loaded only when a test asks, so the tests that use no AI do not depend
    // on these files.
    const { AI_PROVIDER } = await import('../../src/ai/ai-provider.js');
    const { AI_SETTINGS } = await import('../../src/ai/ai-settings.js');
    builder = builder
      .overrideProvider(AI_PROVIDER)
      .useValue(options.ai.provider)
      .overrideProvider(AI_SETTINGS)
      .useValue(options.ai.settings);
  }
  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication<INestApplication<App>>();
  configureApp(app);
  await app.init();
  return { app, prisma: app.get(PrismaService) };
}

export const testPassword = 'a long enough password';

// A browser with its own cookies, signed up as `name`.
export async function signedUpAs(app: INestApplication<App>, name: string) {
  const agent = request.agent(app.getHttpServer());
  const response = await agent
    .post('/api/auth/sign-up')
    .send({
      email: `${name}@example.com`,
      displayName: name,
      password: testPassword,
    })
    .expect(201);
  return { agent, user: response.body as { id: string; email: string } };
}
