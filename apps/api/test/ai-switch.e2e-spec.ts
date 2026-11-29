import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import { startAiApp } from './support/ai.js';
import { boardScenario } from './support/board-scenario.js';
import {
  closeAllSockets,
  connect,
  cookieOf,
  join,
  LIVE_HEADER,
  quiet,
  until,
} from './support/live.js';
import { resetDatabase } from './support/reset-database.js';
import { startTestApp } from './support/test-app.js';

// AI PR A, "Switch" (acceptance criteria 5 to 9): GET /api/projects/:id gains
// aiEnabled; PUT /api/projects/:id/ai { enabled } is for project admins only.
// The answer of the PUT is not described by the plan: 200 or 204 both count.
const WORKED = [200, 204];

describe('The AI switch (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;

  beforeAll(async () => {
    ({ app, prisma } = await startAiApp({}, { listen: true }));
  });

  beforeEach(async () => {
    await resetDatabase(prisma);
  });

  afterEach(() => {
    closeAllSockets();
  });

  afterAll(async () => {
    await app.close();
  });

  // Ana is the project's admin, Cara a plain member, Ben not a member.
  const setUp = () => boardScenario(app);

  describe('the state', () => {
    // 5
    it('is off for a new project, by id and by code', async () => {
      const { ana, project } = await setUp();

      const byId = await ana.agent.get(`/api/projects/${project.id}`);
      const byCode = await ana.agent.get('/api/projects/by-code/WEB');

      expect(byId.status).toBe(200);
      expect(byId.body.aiEnabled).toBe(false);
      expect(byCode.status).toBe(200);
      expect(byCode.body.aiEnabled).toBe(false);
    });
  });

  describe('switching', () => {
    // 6
    it('lets a project admin switch it on and off', async () => {
      const { ana, cara, project } = await setUp();

      const on = await ana.agent
        .put(`/api/projects/${project.id}/ai`)
        .send({ enabled: true });
      expect(WORKED).toContain(on.status);
      const seenOn = await cara.agent.get(`/api/projects/${project.id}`);
      expect(seenOn.body.aiEnabled).toBe(true);
      expect(
        (await ana.agent.get('/api/projects/by-code/WEB')).body.aiEnabled,
      ).toBe(true);

      const off = await ana.agent
        .put(`/api/projects/${project.id}/ai`)
        .send({ enabled: false });
      expect(WORKED).toContain(off.status);
      expect(
        (await cara.agent.get(`/api/projects/${project.id}`)).body.aiEnabled,
      ).toBe(false);
    });

    // 6
    it('gives a project member who is not an admin 403, and changes nothing', async () => {
      const { ana, cara, project } = await setUp();

      await cara.agent
        .put(`/api/projects/${project.id}/ai`)
        .send({ enabled: true })
        .expect(403);

      expect(
        (await ana.agent.get(`/api/projects/${project.id}`)).body.aiEnabled,
      ).toBe(false);
    });

    // 6
    it('tells someone who is not in the project that it was not found, as other project routes do', async () => {
      const { ana, ben, project } = await setUp();

      await ben.agent
        .put(`/api/projects/${project.id}/ai`)
        .send({ enabled: true })
        .expect(404);

      expect(
        (await ana.agent.get(`/api/projects/${project.id}`)).body.aiEnabled,
      ).toBe(false);
    });

    // 6
    it('needs a signed-in person', async () => {
      const { project } = await setUp();
      await request(app.getHttpServer())
        .put(`/api/projects/${project.id}/ai`)
        .send({ enabled: true })
        .expect(401);
    });

    // 6
    it('refuses a body that is not { enabled: true or false }', async () => {
      const { ana, project } = await setUp();

      for (const bad of [{}, { enabled: 'yes' }, { enabled: true, x: 1 }]) {
        await ana.agent
          .put(`/api/projects/${project.id}/ai`)
          .send(bad)
          .expect(400);
      }
    });

    // 9
    it('saves who switched it on and when', async () => {
      const { ana, project } = await setUp();
      const before = Date.now();

      await ana.agent
        .put(`/api/projects/${project.id}/ai`)
        .send({ enabled: true });

      const rows = await prisma.$queryRaw<
        { enabled: boolean; enabled_by_id: string; enabled_at: Date }[]
      >`SELECT enabled, enabled_by_id, enabled_at FROM project_ai_configs
        WHERE project_id = ${project.id}::uuid`;
      expect(rows).toHaveLength(1);
      expect(rows[0]!.enabled).toBe(true);
      expect(rows[0]!.enabled_by_id).toBe(ana.user.id);
      expect(rows[0]!.enabled_at.getTime()).toBeGreaterThanOrEqual(
        before - 1000,
      );
      expect(rows[0]!.enabled_at.getTime()).toBeLessThanOrEqual(
        Date.now() + 1000,
      );
    });

    // 9
    it('saves the person and time of the latest switch-on', async () => {
      const { ana, cara, project } = await setUp();
      await ana.agent
        .patch(`/api/projects/${project.id}/members/${cara.user.id}`)
        .send({ role: 'ADMIN' })
        .expect(200);
      await ana.agent
        .put(`/api/projects/${project.id}/ai`)
        .send({ enabled: true });
      await ana.agent
        .put(`/api/projects/${project.id}/ai`)
        .send({ enabled: false });

      await cara.agent
        .put(`/api/projects/${project.id}/ai`)
        .send({ enabled: true });

      const rows = await prisma.$queryRaw<{ enabled_by_id: string }[]>`
        SELECT enabled_by_id FROM project_ai_configs
        WHERE project_id = ${project.id}::uuid`;
      expect(rows[0]!.enabled_by_id).toBe(cara.user.id);
    });
  });

  describe('when the server has no AI', () => {
    // 7
    it('gives 409 when an admin switches it on, and it stays off', async () => {
      const started = await startTestApp();
      try {
        const scenario = await boardScenario(started.app);

        await scenario.ana.agent
          .put(`/api/projects/${scenario.project.id}/ai`)
          .send({ enabled: true })
          .expect(409);

        const project = await scenario.ana.agent.get(
          `/api/projects/${scenario.project.id}`,
        );
        expect(project.body.aiEnabled).toBe(false);
      } finally {
        await started.app.close();
      }
    });
  });

  describe('live signal', () => {
    async function liveSetUp() {
      const scenario = await setUp();
      const anaLive = await connect(app, cookieOf(scenario.ana.agent));
      const caraLive = await connect(app, cookieOf(scenario.cara.agent));
      expect(await join(anaLive, scenario.board.id)).toBe(true);
      expect(await join(caraLive, scenario.board.id)).toBe(true);
      return { ...scenario, anaLive, caraLive };
    }

    // 8
    it('sends a project signal to people in the project’s boards when AI is switched on or off', async () => {
      const { ana, project, board, anaLive, caraLive } = await liveSetUp();

      await ana.agent
        .put(`/api/projects/${project.id}/ai`)
        .set(LIVE_HEADER, anaLive.id)
        .send({ enabled: true });

      await until(
        () => caraLive.signals.some((s) => s.type === 'project'),
        'a project signal after switching AI on',
      );
      expect(caraLive.signals.filter((s) => s.type === 'project')).toEqual([
        { type: 'project', boardId: board.id, by: anaLive.id },
      ]);

      await ana.agent
        .put(`/api/projects/${project.id}/ai`)
        .set(LIVE_HEADER, anaLive.id)
        .send({ enabled: false });
      await until(
        () => caraLive.signals.filter((s) => s.type === 'project').length === 2,
        'a project signal after switching AI off',
      );
    });

    // 8, decision 16
    it('sends a project signal for every board of the project, and none to another project’s boards', async () => {
      const { ana, cara, project, board, anaLive, caraLive } =
        await liveSetUp();
      const second = (
        await ana.agent
          .post(`/api/projects/${project.id}/boards`)
          .send({ name: 'Sprint 2' })
      ).body as { id: string };
      // A connection is in one board's room at a time: one per board.
      const caraSecond = await connect(app, cookieOf(cara.agent));
      expect(await join(caraSecond, second.id)).toBe(true);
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
      const elsewhere = await connect(app, cookieOf(ana.agent));
      expect(await join(elsewhere, otherBoard.id)).toBe(true);

      await ana.agent
        .put(`/api/projects/${project.id}/ai`)
        .set(LIVE_HEADER, anaLive.id)
        .send({ enabled: true });

      const projectSignals = (client: typeof caraLive) =>
        client.signals.filter((s) => s.type === 'project');
      await until(
        () =>
          projectSignals(caraLive).length >= 1 &&
          projectSignals(caraSecond).length >= 1,
        'a project signal for each of the two boards',
      );
      await quiet();
      expect(projectSignals(caraLive)).toEqual([
        { type: 'project', boardId: board.id, by: anaLive.id },
      ]);
      expect(projectSignals(caraSecond)).toEqual([
        { type: 'project', boardId: second.id, by: anaLive.id },
      ]);
      expect(elsewhere.signals).toEqual([]);
    });

    // 8
    it('sends no signal when the switch is refused', async () => {
      const { cara, project, anaLive, caraLive } = await liveSetUp();

      await cara.agent
        .put(`/api/projects/${project.id}/ai`)
        .set(LIVE_HEADER, caraLive.id)
        .send({ enabled: true })
        .expect(403);
      await quiet();

      expect(anaLive.signals).toEqual([]);
      expect(caraLive.signals).toEqual([]);
    });

    // 8
    it('sends no signal when the server has no AI (409)', async () => {
      const started = await startTestApp();
      await started.app.listen(0);
      try {
        const scenario = await boardScenario(started.app);
        const anaLive = await connect(
          started.app,
          cookieOf(scenario.ana.agent),
        );
        expect(await join(anaLive, scenario.board.id)).toBe(true);

        await scenario.ana.agent
          .put(`/api/projects/${scenario.project.id}/ai`)
          .set(LIVE_HEADER, anaLive.id)
          .send({ enabled: true })
          .expect(409);
        await quiet();

        expect(anaLive.signals).toEqual([]);
      } finally {
        closeAllSockets();
        await started.app.close();
      }
    });
  });
});
