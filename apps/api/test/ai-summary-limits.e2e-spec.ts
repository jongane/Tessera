import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import {
  aiRequests,
  aiScenario,
  auditLogText,
  seedMessage,
  seedRequests,
  startAiApp,
  streamSummary,
  summarise,
  SUMMARY_OK,
} from './support/ai.js';
import type { FakeAiProvider } from './support/fake-ai-provider.js';
import { resetDatabase } from './support/reset-database.js';

// AI PR A, "Summaries", limits and the audit log (acceptance criteria 17, 18
// and 19, and the error messages of criterion 3 as the API answers them).
const TOO_LONG = 'This is too long to summarise. Pick a later start date.';
const LIMIT =
  'You’ve reached the limit of 30 AI requests an hour. Try again later.';
const UNAVAILABLE = 'The AI service didn’t answer. Try again in a moment.';
const DECLINED = 'The AI declined to summarise this chat.';
const NO_MESSAGES = 'There are no messages to summarise in this range.';

describe('Summary limits and the audit log (e2e)', () => {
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
    provider.chunks = ['The team agreed ', 'to ship on Friday.'];
  });

  afterAll(async () => {
    await app.close();
  });

  // A long chat: 15 messages of about 480 characters, a day apart, more than
  // the 6000 characters this app may send. The last day alone is short enough.
  async function longChat() {
    const scenario = await aiScenario(app, prisma);
    for (let day = 1; day <= 15; day++) {
      await seedMessage(prisma, {
        chatId: scenario.general.id,
        authorId: scenario.ana.user.id,
        body: `day ${day} ` + 'blah '.repeat(95),
        at: `2026-11-${String(day).padStart(2, '0')}T09:00:00.000Z`,
      });
    }
    return scenario;
  }

  const LAST_DAY = '2026-11-15T00:00:00.000Z';

  describe('too long (criterion 17)', () => {
    // 17
    it('gives 413 with the message, and sends nothing to the AI', async () => {
      const { cara, general } = await longChat();

      const response = await summarise(cara.agent, general.id).expect(413);

      expect(response.body.message).toBe(TOO_LONG);
      expect(provider.calls).toHaveLength(0);
    });

    // 17
    it('lets a later start date through when what is left fits', async () => {
      const { cara, general } = await longChat();

      await summarise(cara.agent, general.id).expect(413);
      const response = await summarise(cara.agent, general.id, {
        since: LAST_DAY,
      });

      expect(SUMMARY_OK).toContain(response.status);
      expect(provider.calls).toHaveLength(1);
    });

    // 17
    it('writes a too_long row to the log', async () => {
      const { cara, general, project } = await longChat();

      await summarise(cara.agent, general.id).expect(413);

      expect(await aiRequests(prisma)).toEqual([
        expect.objectContaining({
          project_id: project.id,
          chat_id: general.id,
          user_id: cara.user.id,
          kind: 'chat_summary',
          outcome: 'too_long',
        }),
      ]);
    });

    // 17, decision 27 (replaces "does not count toward the hourly limit")
    it('counts toward the hourly limit: 25 requests and 5 too long ones use it up', async () => {
      const { cara, general, project } = await longChat();
      await seedRequests(prisma, {
        projectId: project.id,
        chatId: general.id,
        userId: cara.user.id,
        count: 25,
      });
      await seedRequests(prisma, {
        projectId: project.id,
        chatId: general.id,
        userId: cara.user.id,
        count: 5,
        outcome: 'too_long',
      });

      const response = await summarise(cara.agent, general.id, {
        since: LAST_DAY,
      }).expect(429);

      expect(response.body.message).toBe(LIMIT);
      expect(provider.calls).toHaveLength(0);
    });

    // 17, decision 27
    it('counts the request that was too long itself: the one after the 30th is refused', async () => {
      const { cara, general, project } = await longChat();
      await seedRequests(prisma, {
        projectId: project.id,
        chatId: general.id,
        userId: cara.user.id,
        count: 29,
      });

      // The 30th request is too long, and still uses the last of the hour.
      await summarise(cara.agent, general.id).expect(413);
      await summarise(cara.agent, general.id, { since: LAST_DAY }).expect(429);

      expect(provider.calls).toHaveLength(0);
    });
  });

  describe('the hourly limit (criterion 18)', () => {
    async function shortChat() {
      const scenario = await aiScenario(app, prisma);
      await seedMessage(prisma, {
        chatId: scenario.general.id,
        authorId: scenario.ana.user.id,
        body: 'a short chat',
        at: '2026-11-01T09:00:00.000Z',
      });
      return scenario;
    }

    // 18
    it('lets 30 requests an hour through and refuses the 31st with 429 and the message', async () => {
      const { cara, general, project } = await shortChat();
      await seedRequests(prisma, {
        projectId: project.id,
        chatId: general.id,
        userId: cara.user.id,
        count: 29,
      });

      const thirtieth = await summarise(cara.agent, general.id);
      expect(SUMMARY_OK).toContain(thirtieth.status);
      const thirtyFirst = await summarise(cara.agent, general.id).expect(429);

      expect(thirtyFirst.body.message).toBe(LIMIT);
      expect(provider.calls).toHaveLength(1);
    });

    // 18
    it('counts failed and declined requests too', async () => {
      const { cara, general, project } = await shortChat();
      await seedRequests(prisma, {
        projectId: project.id,
        chatId: general.id,
        userId: cara.user.id,
        count: 15,
        outcome: 'failed',
      });
      await seedRequests(prisma, {
        projectId: project.id,
        chatId: general.id,
        userId: cara.user.id,
        count: 15,
        outcome: 'declined',
      });

      await summarise(cara.agent, general.id).expect(429);
    });

    // 18
    it('counts a person’s requests in every project', async () => {
      const { ana, cara, general, project } = await shortChat();
      const other = (
        await ana.agent
          .post('/api/projects')
          .send({ name: 'Other', code: 'OTH' })
      ).body as { id: string };
      const board = (
        await ana.agent
          .post(`/api/projects/${other.id}/boards`)
          .send({ name: 'Elsewhere' })
      ).body as { id: string };
      const otherChat = (
        (await ana.agent.get(`/api/boards/${board.id}/chats`)).body as {
          id: string;
          kind: string;
        }[]
      ).find((c) => c.kind === 'GENERAL')!;
      await seedRequests(prisma, {
        projectId: other.id,
        chatId: otherChat.id,
        userId: cara.user.id,
        count: 30,
      });
      expect(project.id).not.toBe(other.id);

      await summarise(cara.agent, general.id).expect(429);
    });

    // 18
    it('counts only the last hour', async () => {
      const { cara, general, project } = await shortChat();
      await seedRequests(prisma, {
        projectId: project.id,
        chatId: general.id,
        userId: cara.user.id,
        count: 30,
        minutesAgo: 61,
      });

      const response = await summarise(cara.agent, general.id);

      expect(SUMMARY_OK).toContain(response.status);
    });

    // 18
    it('counts each person on their own', async () => {
      const { ana, cara, general, project } = await shortChat();
      await seedRequests(prisma, {
        projectId: project.id,
        chatId: general.id,
        userId: cara.user.id,
        count: 30,
      });

      await summarise(cara.agent, general.id).expect(429);
      const anas = await summarise(ana.agent, general.id);

      expect(SUMMARY_OK).toContain(anas.status);
    });

    // 18
    it('can be changed by the server admin (AI_REQUESTS_PER_HOUR)', async () => {
      const started = await startAiApp({ requestsPerHour: 2 });
      try {
        await resetDatabase(started.prisma);
        const { cara, general } = await aiScenario(started.app, started.prisma);

        for (let i = 0; i < 2; i++) {
          const ok = await summarise(cara.agent, general.id);
          expect(SUMMARY_OK).toContain(ok.status);
        }
        await summarise(cara.agent, general.id).expect(429);
      } finally {
        await started.app.close();
      }
    });

    // 18
    it('writes no log row for a request refused with 429', async () => {
      const { cara, general, project } = await shortChat();
      await seedRequests(prisma, {
        projectId: project.id,
        chatId: general.id,
        userId: cara.user.id,
        count: 30,
      });

      await summarise(cara.agent, general.id).expect(429);

      expect(await aiRequests(prisma)).toHaveLength(30);
    });
  });

  describe('the audit log (criterion 19)', () => {
    async function shortChat() {
      const scenario = await aiScenario(app, prisma);
      await seedMessage(prisma, {
        chatId: scenario.general.id,
        authorId: scenario.ana.user.id,
        body: 'confidential roadmap talk',
        at: '2026-11-01T09:00:00.000Z',
      });
      return scenario;
    }

    // 19
    it('writes one ok row for a summary: who, where, kind, provider, model and sizes', async () => {
      const { cara, general, project } = await shortChat();

      const response = await summarise(cara.agent, general.id, {
        focus: 'roadmap',
      });
      expect(SUMMARY_OK).toContain(response.status);

      const rows = await aiRequests(prisma);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        project_id: project.id,
        chat_id: general.id,
        user_id: cara.user.id,
        kind: 'chat_summary',
        provider: 'anthropic',
        model: 'claude-opus-5-5',
        outcome: 'ok',
        output_chars: 'The team agreed to ship on Friday.'.length,
      });
      expect(rows[0]!.input_chars).toBeGreaterThan(0);
    });

    // 19
    it('writes a failed row, with the 502 message, when the AI service does not answer', async () => {
      const { cara, general } = await shortChat();
      provider.mode = 'unavailable';

      const response = await summarise(cara.agent, general.id).expect(502);

      expect(response.body.message).toBe(UNAVAILABLE);
      const rows = await aiRequests(prisma);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ outcome: 'failed', output_chars: 0 });
    });

    // 19
    it('writes a declined row, with the message, when the AI declines', async () => {
      const { cara, general } = await shortChat();
      provider.mode = 'declined';

      const response = await summarise(cara.agent, general.id).expect(422);

      expect(response.body.message).toBe(DECLINED);
      const rows = await aiRequests(prisma);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ outcome: 'declined', output_chars: 0 });
    });

    // 19, decision 19
    it('writes a failed row with the text so far when the AI service drops out while writing', async () => {
      const { cara, general } = await shortChat();
      provider.mode = 'fails-midway';
      const release = provider.hold();
      const stream = await streamSummary(app, cara.agent, general.id);
      expect(await stream.next()).toBe('The team agreed ');

      release();
      await stream.next().catch(() => null);

      await vi.waitFor(async () => {
        expect(await aiRequests(prisma)).toHaveLength(1);
      });
      expect(await aiRequests(prisma)).toEqual([
        expect.objectContaining({
          outcome: 'failed',
          output_chars: 'The team agreed '.length,
        }),
      ]);
    });

    // 19
    it('writes one row per request', async () => {
      const { cara, general } = await shortChat();

      await summarise(cara.agent, general.id);
      await summarise(cara.agent, general.id);
      provider.mode = 'unavailable';
      await summarise(cara.agent, general.id);

      expect((await aiRequests(prisma)).map((r) => r.outcome)).toEqual([
        'ok',
        'ok',
        'failed',
      ]);
    });

    // 19
    it('records the model the server is set to use', async () => {
      const started = await startAiApp({
        provider: 'openai-compatible',
        model: 'llama3.1',
      });
      try {
        await resetDatabase(started.prisma);
        const { cara, general } = await aiScenario(started.app, started.prisma);

        await summarise(cara.agent, general.id);

        expect(await aiRequests(started.prisma)).toEqual([
          expect.objectContaining({
            provider: 'openai-compatible',
            model: 'llama3.1',
          }),
        ]);
      } finally {
        await started.app.close();
      }
    });

    // 19
    it('saves no summary, no focus words and no chat text', async () => {
      const { cara, general } = await shortChat();

      await summarise(cara.agent, general.id, { focus: 'roadmap-focus-words' });

      const log = await auditLogText(prisma);
      expect(log).toContain('chat_summary');
      expect(log).not.toContain('confidential roadmap talk');
      expect(log).not.toContain('roadmap-focus-words');
      expect(log).not.toContain('The team agreed');
      expect(log).not.toContain('Friday');
    });

    // Decision 20: a range with no messages
    it('gives 400 "There are no messages to summarise in this range." for a range with no messages, asks the AI nothing and writes no row', async () => {
      const { cara, general } = await shortChat();

      const response = await summarise(cara.agent, general.id, {
        since: '2026-11-02T00:00:00.000Z',
      }).expect(400);

      expect(response.body.message).toBe(NO_MESSAGES);
      expect(provider.calls).toHaveLength(0);
      expect(await aiRequests(prisma)).toEqual([]);
    });

    // Decision 20
    it('gives the same 400 for a chat with no messages at all', async () => {
      const { cara, general } = await aiScenario(app);

      const response = await summarise(cara.agent, general.id).expect(400);

      expect(response.body.message).toBe(NO_MESSAGES);
      expect(provider.calls).toHaveLength(0);
      expect(await aiRequests(prisma)).toEqual([]);
    });

    // Decision 20
    it('does not count a range with no messages toward the hourly limit', async () => {
      const { cara, general, project } = await shortChat();
      await seedRequests(prisma, {
        projectId: project.id,
        chatId: general.id,
        userId: cara.user.id,
        count: 29,
      });

      await summarise(cara.agent, general.id, {
        since: '2026-11-02T00:00:00.000Z',
      }).expect(400);
      const response = await summarise(cara.agent, general.id);

      expect(SUMMARY_OK).toContain(response.status);
    });

    // 19
    it('writes no row for a request that was refused before it started (403, 404, 400)', async () => {
      const { ben, cara, general } = await shortChat();

      await summarise(ben.agent, general.id).expect(404);
      await summarise(cara.agent, general.id, {
        focus: 'x'.repeat(201),
      }).expect(400);

      expect(await aiRequests(prisma)).toEqual([]);
    });
  });
});
