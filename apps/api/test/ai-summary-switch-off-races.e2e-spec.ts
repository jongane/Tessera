import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import { aiRequests, aiScenario, startAiApp, summarise } from './support/ai.js';
import type { FakeAiProvider } from './support/fake-ai-provider.js';
import { resetDatabase } from './support/reset-database.js';

// AI PR A, review round 2 (decisions 26 and 31): switching AI off while a
// request is on its way, and a resend of a saved AI summary after AI is off.
// Kept from the antagonist's proofs.
describe('AI summaries: switching AI off during a request (e2e)', () => {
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
  });

  afterAll(async () => {
    await app.close();
  });

  // Switching AI off while a summary request is between its "AI on?" check
  // and the moment it registers as running (here: waiting for the hourly
  // limit lock) does not stop it: the chat still goes to the AI provider
  // after the admin switched AI off.
  it('sends nothing to the AI when AI is switched off before the request reaches the provider', async () => {
    const { ana, cara, general, project } = await aiScenario(app, prisma);
    const caraId = cara.user.id;

    // Another request of Cara's holds the limit lock for a moment.
    let unlock!: () => void;
    const unlocked = new Promise<void>((resolve) => (unlock = resolve));
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${caraId}))`;
        locked();
        await unlocked;
      },
      { timeout: 20_000 },
    );
    await isLocked;

    const asked = summarise(cara.agent, general.id).then((r) => r);
    // Wait until the summary request is waiting for the lock.
    await vi.waitFor(
      async () => {
        const rows = await prisma.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS n FROM pg_locks
          WHERE locktype = 'advisory' AND NOT granted`;
        expect(Number(rows[0]!.n)).toBe(1);
      },
      { timeout: 5000 },
    );

    await ana.agent
      .put(`/api/projects/${project.id}/ai`)
      .send({ enabled: false })
      .expect(200);
    unlock();
    await holder;

    const answer = await asked;
    expect(provider.calls).toHaveLength(0);
    expect(answer.status).toBe(403);
    expect(answer.body.message).toBe('AI is off for this project.');
    // Decision 37: refused at the AI re-check, so nothing is logged and it
    // does not count toward the hourly limit.
    expect(await aiRequests(prisma)).toHaveLength(0);
  });

  // Decision 31. "Sending the same message again answers with the one already saved"
  // (docs/api.md). A Post to chat whose answer was lost, retried after AI
  // was switched off, gets 403 although the message is saved: the web app
  // shows it as failed.
  it('answers a retried AI summary post with the saved message after AI is switched off', async () => {
    const { ana, cara, general, project } = await aiScenario(app, prisma);
    const id = crypto.randomUUID();
    await cara.agent
      .post(`/api/chats/${general.id}/messages`)
      .send({ id, body: 'Summary', aiSummary: true })
      .expect(201);
    await ana.agent
      .put(`/api/projects/${project.id}/ai`)
      .send({ enabled: false })
      .expect(200);

    const again = await cara.agent
      .post(`/api/chats/${general.id}/messages`)
      .send({ id, body: 'Summary', aiSummary: true });
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(id);
    expect(again.body.body).toBe('Summary');
    // Nothing changed: still one message, still tagged.
    const rows = await prisma.$queryRaw<{ n: number; tagged: number }[]>`
      SELECT count(*)::int AS n,
             count(*) FILTER (WHERE is_ai_summary)::int AS tagged
      FROM messages WHERE id = ${id}::uuid`;
    expect(rows[0]).toEqual({ n: 1, tagged: 1 });
  });
});
