import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import { aiScenario, startAiApp } from './support/ai.js';
import type { FakeAiProvider } from './support/fake-ai-provider.js';
import { resetDatabase } from './support/reset-database.js';

// AI PR A, decision 44: a tagged AI summary post and switching AI off are
// ordered.
describe('AI summaries: tagged post and switching AI off (e2e)', () => {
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

  // Decision 44: switching AI off waits for a tagged post that is already
  // saving, and the post keeps its tag. Here the post's COMMIT is made slow by
  // a deferred trigger that waits on an advisory lock (in real use: a slow
  // disk, a busy database). The switch-off must not answer 200 before the post
  // is saved; the post is saved with its tag (201).
  it('makes the switch-off wait for a tagged post that is already saving, and the post keeps its tag', async () => {
    const { ana, cara, general, project } = await aiScenario(app, prisma);
    const LOCK = 7_740_404;
    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION slow_commit_for_test() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.body = 'Slow summary' THEN
          PERFORM pg_advisory_xact_lock(${LOCK});
        END IF;
        RETURN NULL;
      END $$`);
    await prisma.$executeRawUnsafe(`
      CREATE CONSTRAINT TRIGGER slow_commit_for_test
      AFTER INSERT ON messages DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION slow_commit_for_test()`);
    try {
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      let held!: () => void;
      const isHeld = new Promise<void>((resolve) => (held = resolve));
      const holder = prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK}::bigint)`;
          held();
          await released;
        },
        { timeout: 20_000 },
      );
      await isHeld;

      const posted = cara.agent
        .post(`/api/chats/${general.id}/messages`)
        .send({ body: 'Slow summary', aiSummary: true })
        .then((r) => r);
      // The post has passed its AI check and waits at COMMIT.
      await vi.waitFor(
        async () => {
          const rows = await prisma.$queryRaw<{ n: bigint }[]>`
            SELECT count(*) AS n FROM pg_locks
            WHERE locktype = 'advisory' AND NOT granted`;
          expect(Number(rows[0]!.n)).toBe(1);
        },
        { timeout: 5000 },
      );

      let switchedOff = false;
      const switching = ana.agent
        .put(`/api/projects/${project.id}/ai`)
        .send({ enabled: false })
        .then((r) => {
          switchedOff = r.status === 200;
          return r;
        });
      // Give the switch-off time to finish if nothing holds it back.
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const switchedOffBeforePostSaved = switchedOff;
      release();
      await holder;
      const answer = await posted;
      await switching;

      const rows = await prisma.$queryRaw<{ tagged: number }[]>`
        SELECT count(*) FILTER (WHERE is_ai_summary)::int AS tagged
        FROM messages WHERE body = 'Slow summary'`;
      expect(switchedOffBeforePostSaved).toBe(false);
      expect({ status: answer.status, tagged: rows[0]!.tagged }).toEqual({
        status: 201,
        tagged: 1,
      });
      expect((await switching).status).toBe(200);
    } finally {
      await prisma.$executeRawUnsafe(
        'DROP TRIGGER IF EXISTS slow_commit_for_test ON messages',
      );
      await prisma.$executeRawUnsafe(
        'DROP FUNCTION IF EXISTS slow_commit_for_test()',
      );
    }
  });
});
