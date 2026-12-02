import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import {
  aiRequests,
  aiScenario,
  seedMessage,
  seedRequests,
  startAiApp,
  summarise,
} from './support/ai.js';
import type { FakeAiProvider } from './support/fake-ai-provider.js';
import { resetDatabase } from './support/reset-database.js';

// A too long request counts toward the hourly limit, so it is counted under
// the person's lock like any other request.
describe('AI summaries: too long requests and the hourly limit (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let provider: FakeAiProvider;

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

  afterAll(async () => {
    await app.close();
  });

  // docs/api.md: "The limit is checked twice: once early, and again together
  // with saving the audit row, one person at a time, so two requests made at
  // the same moment cannot both slip under it." and a too_long row "does
  // count toward the hourly limit". saveTooLong() must count again under the
  // person's lock, so two too-long requests at once (here: both waiting for
  // the lock, held by another request of Cara's) must not both get 413: with
  // 29 rows and a limit of 30, one gets 413 and the other 429.
  it('lets at most the limit of too-long requests through when two arrive at once', async () => {
    const scenario = await aiScenario(app, prisma);
    const { cara, general, project } = scenario;
    for (let day = 1; day <= 15; day++) {
      await seedMessage(prisma, {
        chatId: general.id,
        authorId: scenario.ana.user.id,
        body: `day ${day} ` + 'blah '.repeat(95),
        at: `2026-11-${String(day).padStart(2, '0')}T09:00:00.000Z`,
      });
    }
    await seedRequests(prisma, {
      projectId: project.id,
      chatId: general.id,
      userId: cara.user.id,
      count: 29,
    });

    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let held!: () => void;
    const isHeld = new Promise<void>((resolve) => (held = resolve));
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${cara.user.id}))`;
        held();
        await released;
      },
      { timeout: 20_000 },
    );
    await isHeld;

    // Calling .then makes supertest send the request now, so both are
    // queued behind the held lock before the wait below.
    const first = summarise(cara.agent, general.id).then((r) => r);
    const second = summarise(cara.agent, general.id).then((r) => r);
    await vi.waitFor(
      async () => {
        const rows = await prisma.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS n FROM pg_locks
          WHERE locktype = 'advisory' AND NOT granted`;
        expect(Number(rows[0]!.n)).toBe(2);
      },
      { timeout: 5000 },
    );
    release();
    await holder;
    const statuses = [(await first).status, (await second).status].sort(
      (a, b) => a - b,
    );

    expect(provider.calls).toHaveLength(0);
    expect(statuses).toEqual([413, 429]);
    expect(await aiRequests(prisma)).toHaveLength(30);
  });
});
