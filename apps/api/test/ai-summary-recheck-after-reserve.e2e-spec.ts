import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import { aiRequests, aiScenario, startAiApp, summarise } from './support/ai.js';
import type { FakeAiProvider } from './support/fake-ai-provider.js';
import { resetDatabase } from './support/reset-database.js';

// AI PR A, decisions 42 and 43: what the audit log says when AI is switched
// off after the row was reserved.
describe('AI summaries: AI switched off after the row was reserved (e2e)', () => {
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

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await app.close();
  });

  // Decision 42: the second "AI on?" check (after the row is reserved and the
  // run is registered, before the provider is called) refuses. Nothing was
  // sent, so it leaves no row and does not count, like decision 37.
  it('leaves no audit row and sends nothing when AI is switched off right after the row was reserved', async () => {
    const { cara, general, project } = await aiScenario(app, prisma);

    // The first check (before reserving) and the check inside the reserving
    // transaction see AI on. The next check is the second one: AI is switched
    // off just before it reads.
    const original = prisma.projectAiConfig.findUnique.bind(
      prisma.projectAiConfig,
    );
    let reads = 0;
    vi.spyOn(prisma.projectAiConfig, 'findUnique').mockImplementation(((
      args: never,
    ) => {
      reads += 1;
      if (reads !== 2) return original(args);
      return prisma
        .$executeRaw`UPDATE project_ai_configs SET enabled = false
                     WHERE project_id = ${project.id}::uuid`.then(() =>
        original(args),
      );
    }) as never);

    const answer = await summarise(cara.agent, general.id);

    expect(reads).toBe(2);
    expect(answer.status).toBe(403);
    expect(answer.body.message).toBe('AI is off for this project.');
    expect(provider.calls).toHaveLength(0);
    expect(await aiRequests(prisma)).toHaveLength(0);
  });

  // Decision 43: AI is switched off after the provider was called but before
  // any visible text. The request was sent, so it keeps one row, "failed",
  // which counts toward the hourly limit.
  it('keeps one failed audit row when AI is switched off after the provider was called but before any visible text', async () => {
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
    const rows = await aiRequests(prisma);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.outcome).toBe('failed');
    expect(rows[0]!.output_chars).toBe(0);
  });
});
