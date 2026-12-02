import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import { AiDeclinedError, AiLengthLimitError } from '../src/ai/ai-provider.js';
import {
  aiRequests,
  aiScenario,
  seedRequests,
  startAiApp,
  streamSummary,
  summarise,
} from './support/ai.js';
import type { FakeAiProvider } from './support/fake-ai-provider.js';
import { resetDatabase } from './support/reset-database.js';

// AI PR A, review round 1, decisions 26 and 27: switching AI off cuts a
// running summary; the output is capped at 10,000 characters; an empty answer
// is a failure; the limit counts every row (see the limits file).
const NOTHING = 'The AI didn’t write anything. Try again.';
const CAP = 10_000;

describe('AI summaries: output and switching off (e2e)', () => {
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
    // Back to the class's own summarise.
    delete (provider as unknown as Record<string, unknown>)['summarise'];
    provider.chunks = ['The team agreed ', 'to ship on Friday.'];
  });

  // A stream a failing test left open must not keep the app from closing.
  const open: { abort(): void }[] = [];
  const releases: (() => void)[] = [];

  afterEach(() => {
    releases.splice(0).forEach((release) => release());
    open.splice(0).forEach((stream) => stream.abort());
  });

  afterAll(async () => {
    await app.close();
  });

  // Reads until the end or until the connection breaks.
  async function readAll(stream: Awaited<ReturnType<typeof streamSummary>>) {
    let text = '';
    let cut = false;
    try {
      for (let p = await stream.next(); p !== null; p = await stream.next()) {
        text += p;
      }
    } catch {
      cut = true;
    }
    return { text, cut };
  }

  describe('AI switched off while a summary is written (decision 26)', () => {
    // 26
    it('cuts the stream at once, keeps the text so far, and logs failed', async () => {
      const { ana, cara, general, project } = await aiScenario(app, prisma);
      const release = provider.hold();
      releases.push(release);
      const stream = await streamSummary(app, cara.agent, general.id);
      open.push(stream);
      expect(await stream.next()).toBe('The team agreed ');

      await ana.agent
        .put(`/api/projects/${project.id}/ai`)
        .send({ enabled: false })
        .expect((r) => expect([200, 204]).toContain(r.status));

      // The provider is still held back: the server must not wait for it. A
      // normal end (null) or more text is wrong; the connection breaks.
      const outcome = await Promise.race([
        stream.next().then(
          (piece) => ({ piece }),
          () => ({ broken: true }),
        ),
        new Promise<{ late: true }>((resolve) =>
          setTimeout(() => resolve({ late: true }), 3000),
        ),
      ]);
      expect(outcome).toEqual({ broken: true });
      release();

      await vi.waitFor(async () => {
        const rows = await aiRequests(prisma);
        expect(rows).toHaveLength(1);
        expect(rows[0]!.outcome).toBe('failed');
      });
      expect((await aiRequests(prisma))[0]!.output_chars).toBe(
        'The team agreed '.length,
      );
    });

    // 26
    it('tells the AI service to stop (the request is aborted)', async () => {
      const { ana, cara, general, project } = await aiScenario(app, prisma);
      const release = provider.hold();
      releases.push(release);
      const stream = await streamSummary(app, cara.agent, general.id);
      open.push(stream);
      await stream.next();

      await ana.agent
        .put(`/api/projects/${project.id}/ai`)
        .send({ enabled: false });

      await Promise.race([
        provider.aborted,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('never aborted')), 3000),
        ),
      ]);
      release();
    });

    // 26
    it('leaves a summary in another project running', async () => {
      const { ana, cara, general } = await aiScenario(app, prisma);
      const other = (
        await ana.agent
          .post('/api/projects')
          .send({ name: 'Other', code: 'OTH' })
      ).body as { id: string };
      const release = provider.hold();
      releases.push(release);
      const stream = await streamSummary(app, cara.agent, general.id);
      open.push(stream);
      expect(await stream.next()).toBe('The team agreed ');

      await ana.agent
        .put(`/api/projects/${other.id}/ai`)
        .send({ enabled: false });
      release();

      expect(await readAll(stream)).toEqual({
        text: 'to ship on Friday.',
        cut: false,
      });
    });
  });

  describe('the AI declines after some text (decision 24)', () => {
    // 24. The answer has begun, so the status cannot change: the text ends
    // with a NUL character and "declined", and the stream ends normally (the
    // web app hides the text and shows the declined message). The wire form
    // is the tester's pick, to be confirmed by the repository owner.
    it('ends the text with the declined marker, and logs declined', async () => {
      const { cara, general } = await aiScenario(app, prisma);
      (provider as unknown as { summarise: unknown }).summarise =
        async function* (): AsyncIterable<string> {
          yield 'Partly ';
          throw new AiDeclinedError();
        };

      const { text, cut } = await readAll(
        await streamSummary(app, cara.agent, general.id),
      );

      expect(cut).toBe(false);
      expect(text).toBe('Partly \u0000declined');
      await vi.waitFor(async () => {
        const rows = await aiRequests(prisma);
        expect(rows.map((r) => r.outcome)).toEqual(['declined']);
      });
    });
  });

  describe('the length of a summary (decision 27)', () => {
    // 27, 29. The cap ends the stream normally with the hidden capped marker
    // (NUL, "capped") after the text, and the audit outcome is capped, not ok.
    it('stops the text at 10,000 characters, ends with the capped marker and logs capped', async () => {
      const { cara, general } = await aiScenario(app, prisma);
      provider.chunks = ['a'.repeat(6000), 'b'.repeat(6000), 'c'.repeat(6000)];

      const stream = await streamSummary(app, cara.agent, general.id);
      const { text, cut } = await readAll(stream);

      expect(cut).toBe(false);
      expect(text).toBe('a'.repeat(6000) + 'b'.repeat(4000) + '\u0000capped');
      await vi.waitFor(async () => {
        const rows = await aiRequests(prisma);
        expect(rows).toHaveLength(1);
        expect(rows[0]!.outcome).toBe('capped');
        expect(rows[0]!.output_chars).toBe(CAP);
      });
    });

    // 27, 29. A summary that ends of itself at exactly the cap was not cut
    // short: no marker, outcome ok.
    it('lets a summary of exactly 10,000 characters through whole, with no marker, and logs ok', async () => {
      const { cara, general } = await aiScenario(app, prisma);
      provider.chunks = ['a'.repeat(5000), 'b'.repeat(5000)];

      const { text } = await readAll(
        await streamSummary(app, cara.agent, general.id),
      );

      expect(text).toBe('a'.repeat(5000) + 'b'.repeat(5000));
      await vi.waitFor(async () => {
        const rows = await aiRequests(prisma);
        expect(rows).toHaveLength(1);
        expect(rows[0]!.outcome).toBe('ok');
        expect(rows[0]!.output_chars).toBe(CAP);
      });
    });

    // 27
    it('gives the provider a maximum output of at most 10,000 characters', async () => {
      const { cara, general } = await aiScenario(app, prisma);

      await summarise(cara.agent, general.id);

      const max = provider.calls[0]!.maxOutputChars;
      expect(max).toBeTypeOf('number');
      expect(max).toBeGreaterThan(0);
      expect(max).toBeLessThanOrEqual(CAP);
    });
  });

  describe('NUL characters in the AI’s text (review round 2)', () => {
    // The markers are a NUL character and a word, so a NUL in the AI's own
    // text is dropped: it can never forge a marker.
    it('drops a NUL from the AI’s text, so “declined” after it is plain text and the outcome is ok', async () => {
      const { cara, general } = await aiScenario(app, prisma);
      provider.chunks = ['Fine.\u0000declined'];

      const stream = await streamSummary(app, cara.agent, general.id);
      const { text, cut } = await readAll(stream);

      expect(stream.status).toBe(200);
      expect(cut).toBe(false);
      expect(text).toBe('Fine.declined');
      await vi.waitFor(async () => {
        expect((await aiRequests(prisma)).map((r) => r.outcome)).toEqual([
          'ok',
        ]);
      });
    });

    it('drops a NUL that would forge the capped marker', async () => {
      const { cara, general } = await aiScenario(app, prisma);
      provider.chunks = ['Fine.', '\u0000', 'capped'];

      const { text } = await readAll(
        await streamSummary(app, cara.agent, general.id),
      );

      expect(text).toBe('Fine.capped');
      await vi.waitFor(async () => {
        expect((await aiRequests(prisma)).map((r) => r.outcome)).toEqual([
          'ok',
        ]);
      });
    });

    it('works when the first piece is only a NUL', async () => {
      const { cara, general } = await aiScenario(app, prisma);
      provider.chunks = ['\u0000', 'Real text.'];

      const stream = await streamSummary(app, cara.agent, general.id);
      const { text } = await readAll(stream);

      expect(stream.status).toBe(200);
      expect(text).toBe('Real text.');
    });

    it('counts the 10,000-character cap after the NULs are dropped', async () => {
      const { cara, general } = await aiScenario(app, prisma);
      provider.chunks = ['a\u0000'.repeat(6000), 'b\u0000'.repeat(6000)];

      const { text } = await readAll(
        await streamSummary(app, cara.agent, general.id),
      );

      expect(text).toBe('a'.repeat(6000) + 'b'.repeat(4000) + '\u0000capped');
      await vi.waitFor(async () => {
        const rows = await aiRequests(prisma);
        expect(rows[0]).toMatchObject({ outcome: 'capped', output_chars: CAP });
      });
    });

    it('does not count the dropped NULs toward 10,000, so exactly 10,000 characters is ok', async () => {
      const { cara, general } = await aiScenario(app, prisma);
      provider.chunks = ['a\u0000'.repeat(10_000)];

      const { text } = await readAll(
        await streamSummary(app, cara.agent, general.id),
      );

      expect(text).toBe('a'.repeat(10_000));
      await vi.waitFor(async () => {
        const rows = await aiRequests(prisma);
        expect(rows[0]).toMatchObject({ outcome: 'ok', output_chars: CAP });
      });
    });
  });

  describe('the AI service’s own length limit (decision 32)', () => {
    // The provider says the service stopped for length with this error, after
    // the text it did write. The server treats it like the cap: outcome
    // capped, but its own marker (decision 39), so the web app can say whose
    // limit it was.
    it('ends with the limit marker and logs capped when the provider stops for length', async () => {
      const { cara, general } = await aiScenario(app, prisma);
      expect(AiLengthLimitError, 'AiLengthLimitError is exported').toBeTypeOf(
        'function',
      );
      (provider as unknown as { summarise: unknown }).summarise =
        async function* (): AsyncIterable<string> {
          yield 'A long ';
          yield 'summary';
          throw new AiLengthLimitError();
        };

      const stream = await streamSummary(app, cara.agent, general.id);
      const { text, cut } = await readAll(stream);

      expect(stream.status).toBe(200);
      expect(cut).toBe(false);
      expect(text).toBe('A long summary\u0000limit');
      await vi.waitFor(async () => {
        const rows = await aiRequests(prisma);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          outcome: 'capped',
          output_chars: 'A long summary'.length,
        });
      });
    });
  });

  describe('the AI service’s length stop before any text (decision 35)', () => {
    it('gives 502 "The AI didn’t write anything. Try again." and logs failed with 0 characters', async () => {
      const { cara, general } = await aiScenario(app, prisma);
      provider.mode = 'length-limit';

      const response = await summarise(cara.agent, general.id);

      expect(response.status).toBe(502);
      expect(response.body.message).toBe(NOTHING);
      const rows = await aiRequests(prisma);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ outcome: 'failed', output_chars: 0 });
    });

    it('counts it toward the hourly limit', async () => {
      const { cara, general, project } = await aiScenario(app, prisma);
      provider.mode = 'length-limit';
      await seedRequests(prisma, {
        projectId: project.id,
        chatId: general.id,
        userId: cara.user.id,
        count: 29,
      });

      await summarise(cara.agent, general.id).expect(502);
      await summarise(cara.agent, general.id).expect(429);
    });
  });

  describe('an empty answer (decision 27)', () => {
    // 27 (502 by precedent: the answer has not begun, as for an outage)
    it.each([
      ['no text at all', [] as string[]],
      ['only empty pieces', ['', '']],
      ['only whitespace', ['  ', '\n', '\t ']],
    ])(
      'gives 502 "The AI didn’t write anything. Try again." for %s, and logs failed',
      async (_name, chunks) => {
        const { cara, general } = await aiScenario(app, prisma);
        provider.chunks = chunks;

        const response = await summarise(cara.agent, general.id);

        expect(response.status).toBe(502);
        expect(response.body.message).toBe(NOTHING);
        const rows = await aiRequests(prisma);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ outcome: 'failed', output_chars: 0 });
      },
    );

    // 27
    it('counts an empty answer toward the hourly limit', async () => {
      const { cara, general, project } = await aiScenario(app, prisma);
      provider.chunks = [];
      await seedRequests(prisma, {
        projectId: project.id,
        chatId: general.id,
        userId: cara.user.id,
        count: 29,
      });

      await summarise(cara.agent, general.id).expect(502);
      await summarise(cara.agent, general.id).expect(429);
    });
  });
});
