import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import {
  aiRequests,
  aiScenario,
  seedMessage,
  startAiApp,
  summarise,
} from './support/ai.js';
import type { FakeAiProvider } from './support/fake-ai-provider.js';
import { resetDatabase } from './support/reset-database.js';

// AI PR A, decision 45: AI is switched off while the messages are loading and
// the chat turns out to be too long. Nothing was sent and AI is off, so the
// answer is 403 "AI is off for this project.", with no audit row.
describe('AI summaries: too long, AI switched off during loading (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let provider: FakeAiProvider;

  // A small input limit, so a short chat is "too long".
  beforeAll(async () => {
    ({ app, prisma, provider } = await startAiApp(
      { maxInputChars: 6000 },
      { listen: true },
    ));
  });

  beforeEach(async () => {
    await resetDatabase(prisma);
    provider.calls.length = 0;
    provider.mode = 'ok';
    provider.gate = null;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await app.close();
  });

  it('answers 403 "AI is off", writes no audit row and sends nothing when AI is switched off while a too long chat is loading', async () => {
    const scenario = await aiScenario(app, prisma);
    const { cara, general, project } = scenario;
    // 15 messages of about 480 characters: more than the 6000 allowed.
    for (let day = 1; day <= 15; day++) {
      await seedMessage(prisma, {
        chatId: general.id,
        authorId: scenario.ana.user.id,
        body: `day ${day} ` + 'blah '.repeat(95),
        at: `2026-11-${String(day).padStart(2, '0')}T09:00:00.000Z`,
      });
    }

    // AI is switched off just before the messages are read.
    const original = prisma.message.findMany.bind(prisma.message);
    let switchedOff = false;
    vi.spyOn(prisma.message, 'findMany').mockImplementation(((args: never) => {
      if (switchedOff) return original(args);
      switchedOff = true;
      return prisma.$executeRaw`UPDATE project_ai_configs SET enabled = false
                     WHERE project_id = ${project.id}::uuid`.then(() =>
        original(args),
      );
    }) as never);

    const answer = await summarise(cara.agent, general.id);

    expect(switchedOff).toBe(true);
    expect(answer.status).toBe(403);
    expect(answer.body.message).toBe('AI is off for this project.');
    expect(provider.calls).toHaveLength(0);
    expect(await aiRequests(prisma)).toHaveLength(0);
  });

  it('answers 403 "AI is off", writes no audit row and sends nothing when AI is switched off while a chat with one message bigger than the limit is loading', async () => {
    const scenario = await aiScenario(app, prisma);
    const { cara, general, project } = scenario;
    // One message alone is bigger than the 6000 allowed: no message fits.
    await seedMessage(prisma, {
      chatId: general.id,
      authorId: scenario.ana.user.id,
      body: 'blah '.repeat(1500),
      at: '2026-11-01T09:00:00.000Z',
    });

    const original = prisma.message.findMany.bind(prisma.message);
    let switchedOff = false;
    vi.spyOn(prisma.message, 'findMany').mockImplementation(((args: never) => {
      if (switchedOff) return original(args);
      switchedOff = true;
      return prisma.$executeRaw`UPDATE project_ai_configs SET enabled = false
                     WHERE project_id = ${project.id}::uuid`.then(() =>
        original(args),
      );
    }) as never);

    const answer = await summarise(cara.agent, general.id);

    expect(switchedOff).toBe(true);
    expect(answer.status).toBe(403);
    expect(answer.body.message).toBe('AI is off for this project.');
    expect(provider.calls).toHaveLength(0);
    expect(await aiRequests(prisma)).toHaveLength(0);
  });
});
