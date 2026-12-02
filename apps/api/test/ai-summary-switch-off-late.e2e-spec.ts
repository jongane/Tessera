import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import { aiScenario, startAiApp, summarise } from './support/ai.js';
import type { FakeAiProvider } from './support/fake-ai-provider.js';
import { resetDatabase } from './support/reset-database.js';

// AI PR A, review round 3 (decisions 36 and 38): switching AI off at the
// points the round 2 fix did not cover. Kept from the antagonist's proofs.
describe('AI summaries: switching AI off late (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let provider: FakeAiProvider;

  beforeAll(async () => {
    ({ app, prisma, provider } = await startAiApp({}, { listen: true }));
  });

  beforeEach(async () => {
    await resetDatabase(prisma);
    provider.calls.length = 0;
    provider.mode = 'ok';
    provider.gate = null;
    provider.chunks = ['The team agreed ', 'to ship on Friday.'];
  });

  afterAll(async () => {
    await app.close();
  });

  // Decision 36: AI is switched off after the re-check passed but before the
  // AI wrote any visible text (here it starts with blanks). The status can
  // still change, so it is the same answer as a switch-off a moment earlier.
  it('answers 403 "AI is off" when AI is switched off before any visible text', async () => {
    const { ana, cara, general, project } = await aiScenario(app, prisma);
    provider.chunks = ['   ', 'The team agreed.'];
    const release = provider.hold();

    const asked = summarise(cara.agent, general.id).then((r) => r);
    await vi.waitFor(() => expect(provider.calls).toHaveLength(1));
    await ana.agent
      .put(`/api/projects/${project.id}/ai`)
      .send({ enabled: false })
      .expect(200);
    release();

    const answer = await asked;
    expect(answer.status).toBe(403);
    expect(answer.body.message).toBe('AI is off for this project.');
  });

  // Decision 38 (25): aiSummary: true is only accepted while AI is on. A post
  // still saving when an admin switches AI off is refused. Here the save waits
  // on a row lock (another transaction holding the same message id, later
  // rolled back); in real use any slow moment between the check and the insert.
  it('refuses a tagged message that is still saving when AI is switched off', async () => {
    const { ana, cara, general, project } = await aiScenario(app, prisma);
    const id = crypto.randomUUID();

    let rollBack!: () => void;
    const rolledBack = new Promise<void>((resolve) => (rollBack = resolve));
    let held!: () => void;
    const isHeld = new Promise<void>((resolve) => (held = resolve));
    const holder = prisma
      .$transaction(
        async (tx) => {
          await tx.$executeRaw`
            INSERT INTO messages (id, chat_id, author_id, body)
            VALUES (${id}::uuid, ${general.id}::uuid,
                    ${cara.user.id}::uuid, 'placeholder')`;
          held();
          await rolledBack;
          throw new Error('roll back');
        },
        { timeout: 20_000 },
      )
      .catch(() => undefined);
    await isHeld;

    const posted = cara.agent
      .post(`/api/chats/${general.id}/messages`)
      .send({ id, body: 'Summary', aiSummary: true })
      .then((r) => r);
    // Wait until the post is waiting on the held row.
    await vi.waitFor(
      async () => {
        const rows = await prisma.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS n FROM pg_locks
          WHERE locktype = 'transactionid' AND NOT granted`;
        expect(Number(rows[0]!.n)).toBe(1);
      },
      { timeout: 5000 },
    );

    await ana.agent
      .put(`/api/projects/${project.id}/ai`)
      .send({ enabled: false })
      .expect(200);
    rollBack();
    await holder;
    const answer = await posted;

    expect(answer.status).toBe(403);
    const rows = await prisma.$queryRaw<{ n: number; tagged: number }[]>`
      SELECT count(*)::int AS n,
             count(*) FILTER (WHERE is_ai_summary)::int AS tagged
      FROM messages WHERE id = ${id}::uuid`;
    expect(rows[0]!.tagged).toBe(0);
    expect(rows[0]!.n).toBe(0);
  });
});
