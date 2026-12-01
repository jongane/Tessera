import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import type { Message } from '@tessera/shared';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import {
  aiRequests,
  aiScenario,
  enableAiInDatabase,
  startAiApp,
  streamSummary,
  summarise,
  SUMMARY_OK,
} from './support/ai.js';
import type { FakeAiProvider } from './support/fake-ai-provider.js';
import { boardScenario } from './support/board-scenario.js';
import { resetDatabase } from './support/reset-database.js';
import { startTestApp } from './support/test-app.js';

// AI PR A, "Summaries" (acceptance criteria 10, 11, 12, 16 and 21):
// POST /api/chats/:chatId/summary { since?, focus? } answers with text that is
// streamed as it is written; POST /api/chats/:chatId/messages takes
// aiSummary: true (only while AI is on for the project, decision 25). The plan does not say whether a summary answers 200 or
// 201, so both count.
const NUL_MESSAGE = 'This contains a hidden character that can’t be saved';
const UNKNOWN_ID = '00000000-0000-4000-8000-000000000000';

describe('Chat summaries (e2e)', () => {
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
    provider.chunks = ['The team agreed ', 'to ship on Friday.'];
  });

  afterAll(async () => {
    await app.close();
  });

  describe('who can ask (criteria 10 to 12)', () => {
    // 10
    it('streams the summary to a project member', async () => {
      const { cara, general } = await aiScenario(app, prisma);

      const response = await summarise(cara.agent, general.id);

      expect(SUMMARY_OK).toContain(response.status);
      expect(response.headers['content-type']).toMatch(/^text\/plain/);
      expect(response.text).toBe('The team agreed to ship on Friday.');
      expect(provider.calls).toHaveLength(1);
    });

    // 10
    it('streams the summary to the project admin, for a card’s chat too', async () => {
      const { ana, cardChat } = await aiScenario(app, prisma);

      const response = await summarise(ana.agent, cardChat.id);

      expect(SUMMARY_OK).toContain(response.status);
      expect(response.text).toBe('The team agreed to ship on Friday.');
    });

    // 10
    it('sends the text as it is written, not when it is finished', async () => {
      const { cara, general } = await aiScenario(app, prisma);
      const release = provider.hold();

      const stream = await streamSummary(app, cara.agent, general.id);
      const first = await stream.next();

      // The second piece is still held back by the provider.
      expect(SUMMARY_OK).toContain(stream.status);
      expect(first).toBe('The team agreed ');
      release();
      let rest = '';
      for (
        let piece = await stream.next();
        piece;
        piece = await stream.next()
      ) {
        rest += piece;
      }
      expect(rest).toBe('to ship on Friday.');
    });

    // 10
    it('gives someone who is not in the project 404, as other chat routes do, and asks the AI nothing', async () => {
      const { ben, general } = await aiScenario(app, prisma);

      await summarise(ben.agent, general.id).expect(404);
      await summarise(ben.agent, UNKNOWN_ID).expect(404);

      expect(provider.calls).toHaveLength(0);
      expect(await aiRequests(prisma)).toEqual([]);
    });

    // 10
    it('needs a signed-in person', async () => {
      const { general } = await aiScenario(app, prisma);

      await request(app.getHttpServer())
        .post(`/api/chats/${general.id}/summary`)
        .send({})
        .expect(401);

      expect(provider.calls).toHaveLength(0);
    });

    // 11
    it('gives 403 when AI is off for the project (the default), and asks the AI nothing', async () => {
      const { ana, cara, general } = await boardScenario(app).then(
        async (scenario) => {
          const chats = (
            await scenario.ana.agent.get(
              `/api/boards/${scenario.board.id}/chats`,
            )
          ).body as { id: string; kind: string }[];
          return {
            ...scenario,
            general: chats.find((c) => c.kind === 'GENERAL')!,
          };
        },
      );

      await summarise(cara.agent, general.id).expect(403);
      await summarise(ana.agent, general.id).expect(403);

      expect(provider.calls).toHaveLength(0);
      expect(await aiRequests(prisma)).toEqual([]);
    });

    // 11
    it('gives 403 again once an admin has switched AI off', async () => {
      const { ana, cara, general, project } = await aiScenario(app, prisma);
      await summarise(cara.agent, general.id);
      expect(provider.calls).toHaveLength(1);
      await ana.agent
        .put(`/api/projects/${project.id}/ai`)
        .send({ enabled: false });

      await summarise(cara.agent, general.id).expect(403);

      expect(provider.calls).toHaveLength(1);
    });

    // 11
    it('does not let AI on in one project open another project’s chats', async () => {
      const { ana, general, board } = await aiScenario(app, prisma);
      const other = (
        await ana.agent
          .post('/api/projects')
          .send({ name: 'Other', code: 'OTH' })
      ).body as { id: string };
      const otherBoard = (
        await ana.agent
          .post(`/api/projects/${other.id}/boards`)
          .send({ name: 'Elsewhere' })
      ).body as { id: string };
      const otherChats = (
        await ana.agent.get(`/api/boards/${otherBoard.id}/chats`)
      ).body as { id: string; kind: string }[];
      const otherGeneral = otherChats.find((c) => c.kind === 'GENERAL')!;
      expect(general.id).not.toBe(otherGeneral.id);
      expect(board.id).not.toBe(otherBoard.id);

      await summarise(ana.agent, otherGeneral.id).expect(403);

      expect(provider.calls).toHaveLength(0);
    });
  });

  describe('when the text stops while it is being written (decision 19)', () => {
    // The answer has begun (200), so the API cannot change the status. It
    // cuts the connection, so the reader sees an error and not a normal end;
    // the web app then shows "The summary stopped early. Try again."
    it('keeps the text sent so far and then breaks the connection instead of ending normally', async () => {
      const { cara, general } = await aiScenario(app, prisma);
      provider.mode = 'fails-midway';
      const release = provider.hold();

      const stream = await streamSummary(app, cara.agent, general.id);
      const first = await stream.next();
      release();

      expect(SUMMARY_OK).toContain(stream.status);
      expect(first).toBe('The team agreed ');
      await expect(
        (async () => {
          // A normal end gives null; an aborted one throws.
          while ((await stream.next()) !== null) {
            // keep reading
          }
        })(),
      ).rejects.toThrow();
    });
  });

  describe('when the person stops the summary (decision 21)', () => {
    async function logged() {
      // The row is closed a moment after the connection is.
      for (let tries = 0; tries < 50; tries++) {
        const rows = await aiRequests(prisma);
        if (rows.length === 1 && rows[0]!.outcome !== 'failed') return rows;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return aiRequests(prisma);
    }

    // 21
    it('logs outcome stopped, with the characters written so far, when the request is aborted', async () => {
      const { cara, general } = await aiScenario(app, prisma);
      const release = provider.hold();

      const stream = await streamSummary(app, cara.agent, general.id);
      expect(await stream.next()).toBe('The team agreed ');
      stream.abort();
      // Go on only once the server has seen the connection close.
      await provider.aborted;
      release();

      const rows = await logged();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.outcome).toBe('stopped');
      // At least the first piece (16 characters); never more than the whole.
      expect(rows[0]!.output_chars).toBeGreaterThanOrEqual(16);
      expect(rows[0]!.output_chars).toBeLessThanOrEqual(34);
    });

    // 21
    it('still logs ok when the summary is read to the end', async () => {
      const { cara, general } = await aiScenario(app, prisma);

      await summarise(cara.agent, general.id);

      const rows = await aiRequests(prisma);
      expect(rows.map((r) => [r.outcome, r.output_chars])).toEqual([
        ['ok', 34],
      ]);
    });
  });

  describe('when the server has no AI (criterion 12)', () => {
    // 12
    it('gives 503 even for a project where AI is on, and asks nothing', async () => {
      const started = await startTestApp();
      try {
        const scenario = await boardScenario(started.app);
        const chats = (
          await scenario.ana.agent.get(`/api/boards/${scenario.board.id}/chats`)
        ).body as { id: string; kind: string }[];
        const general = chats.find((c) => c.kind === 'GENERAL')!;
        await enableAiInDatabase(
          started.prisma,
          scenario.project.id,
          scenario.ana.user.id,
        );

        await summarise(scenario.cara.agent, general.id).expect(503);

        expect(await aiRequests(started.prisma)).toEqual([]);
      } finally {
        await started.app.close();
      }
    });
  });

  describe('focus and since (criterion 16)', () => {
    // 16
    it('puts the focus words in the instructions the AI gets', async () => {
      const { cara, general } = await aiScenario(app, prisma);

      const response = await summarise(cara.agent, general.id, {
        focus: 'invoice, deadline',
      });

      expect(SUMMARY_OK).toContain(response.status);
      expect(provider.calls).toHaveLength(1);
      expect(provider.calls[0]!.instructions).toContain('invoice, deadline');
    });

    // 16
    it('adds nothing about focus when none is given', async () => {
      const { cara, general } = await aiScenario(app, prisma);

      await summarise(cara.agent, general.id, {});
      await summarise(cara.agent, general.id, { focus: 'invoice' });

      expect(provider.calls[0]!.instructions).not.toContain('invoice');
      expect(provider.calls[1]!.instructions).toContain('invoice');
    });

    // Decision 20
    it('trims the focus words before they reach the instructions', async () => {
      const { cara, general } = await aiScenario(app, prisma);

      await summarise(cara.agent, general.id, { focus: '   zebra   ' });

      const { instructions } = provider.calls[0]!;
      expect(instructions).toContain('zebra');
      expect(instructions).not.toMatch(/ {3}zebra/);
      expect(instructions).not.toMatch(/zebra {3}/);
    });

    // Decision 20
    it('treats blank focus words as no focus at all', async () => {
      const { cara, general } = await aiScenario(app, prisma);

      await summarise(cara.agent, general.id, {});
      const blank = await summarise(cara.agent, general.id, {
        focus: '  \t ',
      });

      expect(SUMMARY_OK).toContain(blank.status);
      expect(provider.calls).toHaveLength(2);
      expect(provider.calls[1]!.instructions).toBe(
        provider.calls[0]!.instructions,
      );
    });

    // 16
    it('takes 200 characters of focus and refuses 201 with "Use at most 200 characters"', async () => {
      const { cara, general } = await aiScenario(app, prisma);

      const ok = await summarise(cara.agent, general.id, {
        focus: 'x'.repeat(200),
      });
      expect(SUMMARY_OK).toContain(ok.status);

      const tooLong = await summarise(cara.agent, general.id, {
        focus: 'x'.repeat(201),
      }).expect(400);
      expect(JSON.stringify(tooLong.body.message)).toContain(
        'Use at most 200 characters',
      );
      expect(provider.calls).toHaveLength(1);
    });

    // 16
    it('refuses a NUL character in the focus words with 400 and the shared message', async () => {
      const { cara, general } = await aiScenario(app, prisma);

      const response = await summarise(cara.agent, general.id, {
        focus: 'in\u0000voice',
      }).expect(400);

      expect(JSON.stringify(response.body.message)).toContain(NUL_MESSAGE);
      expect(provider.calls).toHaveLength(0);
      expect(await aiRequests(prisma)).toEqual([]);
    });

    // 16
    it('refuses a since that is not a date-time, and fields it does not know, with 400', async () => {
      const { cara, general } = await aiScenario(app, prisma);

      await summarise(cara.agent, general.id, { since: 'yesterday' }).expect(
        400,
      );
      await summarise(cara.agent, general.id, { model: 'other' }).expect(400);

      expect(provider.calls).toHaveLength(0);
      expect(await aiRequests(prisma)).toEqual([]);
    });
  });

  describe('posting a summary (criterion 21)', () => {
    // 21
    it('saves and returns the AI summary tag when a message is posted with aiSummary true', async () => {
      const { cara, general } = await aiScenario(app);

      const response = await cara.agent
        .post(`/api/chats/${general.id}/messages`)
        .send({ body: 'The team agreed to ship on Friday.', aiSummary: true })
        .expect(201);

      expect(response.body).toMatchObject({
        body: 'The team agreed to ship on Friday.',
        isAiSummary: true,
        author: { id: cara.user.id },
      });
      const listed = (
        await cara.agent.get(`/api/chats/${general.id}/messages`).expect(200)
      ).body as { messages: (Message & { isAiSummary: boolean })[] };
      expect(listed.messages.map((m) => m.isAiSummary)).toEqual([true]);
      const single = await cara.agent
        .get(`/api/messages/${response.body.id}`)
        .expect(200);
      expect(single.body.isAiSummary).toBe(true);
    });

    // Decision 25 (replaces the earlier "may be posted when AI was never
    // switched on"). 403 "AI is off for this project." is the tester's pick,
    // as for a summary asked while AI is off.
    it('refuses aiSummary true with 403 "AI is off for this project." when AI was never switched on, and saves no message', async () => {
      const scenario = await boardScenario(app);
      const chats = (
        await scenario.ana.agent.get(`/api/boards/${scenario.board.id}/chats`)
      ).body as { id: string; kind: string }[];
      const general = chats.find((c) => c.kind === 'GENERAL')!;

      const response = await scenario.cara.agent
        .post(`/api/chats/${general.id}/messages`)
        .send({ body: 'A summary made earlier', aiSummary: true });

      expect(response.status).toBe(403);
      expect(response.body.message).toBe('AI is off for this project.');
      const listed = await scenario.cara.agent
        .get(`/api/chats/${general.id}/messages`)
        .expect(200);
      expect(listed.body.messages).toEqual([]);
    });

    // Decision 25 (replaces "a summary may be posted after AI is switched
    // off", decision 20).
    it('refuses aiSummary true once AI has been switched off', async () => {
      const { ana, cara, general, project } = await aiScenario(app, prisma);
      const summary = await summarise(cara.agent, general.id);
      await ana.agent
        .put(`/api/projects/${project.id}/ai`)
        .send({ enabled: false });

      const response = await cara.agent
        .post(`/api/chats/${general.id}/messages`)
        .send({ body: summary.text, aiSummary: true });

      expect(response.status).toBe(403);
      expect(response.body.message).toBe('AI is off for this project.');
    });

    // Decision 25
    it('still takes an ordinary message, and aiSummary false, while AI is off', async () => {
      const scenario = await boardScenario(app);
      const chats = (
        await scenario.ana.agent.get(`/api/boards/${scenario.board.id}/chats`)
      ).body as { id: string; kind: string }[];
      const general = chats.find((c) => c.kind === 'GENERAL')!;

      await scenario.cara.agent
        .post(`/api/chats/${general.id}/messages`)
        .send({ body: 'Hello' })
        .expect(201);
      const explicit = await scenario.cara.agent
        .post(`/api/chats/${general.id}/messages`)
        .send({ body: 'Hello again', aiSummary: false })
        .expect(201);

      expect(explicit.body.isAiSummary).toBe(false);
    });

    // Decision 25
    it('removes the AI summary tag when the message is edited', async () => {
      const { cara, general } = await aiScenario(app);
      const posted = await cara.agent
        .post(`/api/chats/${general.id}/messages`)
        .send({ body: 'The team agreed to ship on Friday.', aiSummary: true })
        .expect(201);
      expect(posted.body.isAiSummary).toBe(true);

      const edited = await cara.agent
        .patch(`/api/messages/${posted.body.id}`)
        .send({ body: 'I now say something quite different.' })
        .expect(200);

      expect(edited.body.isAiSummary).toBe(false);
      const single = await cara.agent
        .get(`/api/messages/${posted.body.id}`)
        .expect(200);
      expect(single.body.isAiSummary).toBe(false);
      expect(single.body.body).toBe('I now say something quite different.');
    });

    // 21
    it('gives an ordinary message isAiSummary false', async () => {
      const { cara, general } = await aiScenario(app, prisma);

      const plain = await cara.agent
        .post(`/api/chats/${general.id}/messages`)
        .send({ body: 'Hello' })
        .expect(201);
      const explicit = await cara.agent
        .post(`/api/chats/${general.id}/messages`)
        .send({ body: 'Hello again', aiSummary: false })
        .expect(201);

      expect(plain.body.isAiSummary).toBe(false);
      expect(explicit.body.isAiSummary).toBe(false);
    });

    // 21
    it('refuses an aiSummary that is not true or false', async () => {
      const { cara, general } = await aiScenario(app, prisma);

      await cara.agent
        .post(`/api/chats/${general.id}/messages`)
        .send({ body: 'Hello', aiSummary: 'yes' })
        .expect(400);
    });
  });
});
