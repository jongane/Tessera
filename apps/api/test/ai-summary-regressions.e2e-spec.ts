import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';
import { vi } from 'vitest';
import { AiDeclinedError } from '../src/ai/ai-provider.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import {
  aiRequests,
  aiScenario,
  seedMessage,
  startAiApp,
  streamSummary,
  summarise,
} from './support/ai.js';
import type { FakeAiProvider } from './support/fake-ai-provider.js';
import { cookieOf } from './support/live.js';
import { resetDatabase } from './support/reset-database.js';

// Regression tests for breaks found in review round 1 of AI PR A.
const TOO_LONG = 'This is too long to summarise. Pick a later start date.';

type Input = { instructions: string; transcript: string; signal?: AbortSignal };

describe('AI summaries: regressions (e2e)', () => {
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
    provider.chunks = ['The team agreed ', 'to ship on Friday.'];
    // Back to the class's own summarise.
    delete (provider as unknown as Record<string, unknown>)['summarise'];
  });

  afterAll(async () => {
    await app.close();
  });

  // Decision 21: a summary the person stops is logged "stopped", also when
  // they stop it before the first word arrives (the AI is still thinking).
  it('logs stopped, not failed, when the person stops before the first text', async () => {
    const { cara, general } = await aiScenario(app, prisma);
    let called!: () => void;
    const asked = new Promise<void>((resolve) => (called = resolve));
    // Like the real providers: waits for the AI, and when the request is
    // aborted throws the abort error as it is.
    (provider as unknown as { summarise: unknown }).summarise =
      async function* (input: Input): AsyncIterable<string> {
        called();
        await new Promise<void>((_, reject) => {
          input.signal!.addEventListener('abort', () =>
            reject(input.signal!.reason as Error),
          );
        });
        yield 'never';
      };

    const { port } = (
      app.getHttpServer() as unknown as Server
    ).address() as AddressInfo;
    const controller = new AbortController();
    const answer = fetch(
      `http://127.0.0.1:${port}/api/chats/${general.id}/summary`,
      {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'content-type': 'application/json',
          cookie: cookieOf(cara.agent),
        },
        body: '{}',
      },
    ).catch(() => null);
    await asked;
    // The server is waiting for the first text; the person presses Stop.
    controller.abort();
    await answer;

    await vi
      .waitFor(
        async () => {
          expect(await aiRequests(prisma)).toHaveLength(1);
          expect((await aiRequests(prisma))[0]!.outcome).not.toBe('failed');
        },
        { timeout: 3000 },
      )
      .catch(() => undefined);
    const rows = await aiRequests(prisma);
    expect(rows.map((r) => r.outcome)).toEqual(['stopped']);
  });

  // Plan: outcome "declined" when the AI declines. Claude says it declines
  // at the end of the stream (stop_reason "refusal"), after text may have
  // been written.
  it('logs declined, not failed, when the AI declines after some text', async () => {
    const { cara, general } = await aiScenario(app, prisma);
    (provider as unknown as { summarise: unknown }).summarise =
      async function* (): AsyncIterable<string> {
        yield 'Partly ';
        throw new AiDeclinedError();
      };

    const stream = await streamSummary(app, cara.agent, general.id);
    // Decision 24: the text ends with the declined marker (NUL, "declined").
    let text = '';
    for (let p = await stream.next(); p !== null; p = await stream.next()) {
      text += p;
    }
    expect(text).toBe('Partly \u0000declined');

    await vi.waitFor(async () => {
      expect(await aiRequests(prisma)).toHaveLength(1);
    });
    expect((await aiRequests(prisma))[0]!.outcome).toBe('declined');
  });

  // Decision 10: a range too long to send gives 413 "This is too long...".
  // A single message longer than the room says "no messages" instead.
  it('gives 413, not "no messages", when the newest message alone is too long', async () => {
    const { cara, general, ana } = await aiScenario(app);
    await seedMessage(prisma, {
      chatId: general.id,
      authorId: ana.user.id,
      body: 'x'.repeat(7000),
      at: '2026-11-01T09:00:00.000Z',
    });

    const response = await summarise(cara.agent, general.id);

    expect(response.status).toBe(413);
    expect(response.body.message).toBe(TOO_LONG);
  });

  // The same when the card's details alone fill the room.
  it('gives 413, not "no messages", when the card details alone are too long', async () => {
    const { cara, cardChat, ana, card } = await aiScenario(app);
    await ana.agent
      .patch(`/api/cards/${card.id}`)
      .send({ description: 'd'.repeat(7000) })
      .expect(200);
    await seedMessage(prisma, {
      chatId: cardChat.id,
      authorId: ana.user.id,
      body: 'short',
      at: '2026-11-01T09:00:00.000Z',
    });

    const response = await summarise(cara.agent, cardChat.id);

    expect(response.status).toBe(413);
    expect(response.body.message).toBe(TOO_LONG);
  });
});
