import { Test } from '@nestjs/testing';
import { PrismaModule } from '../prisma/prisma.module.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { resetDatabase } from '../../test/support/reset-database.js';
import {
  createBareBoard,
  createProject,
  createUser,
} from '../../test/support/factories.js';

// AI PR A (plan "ai-summaries-plan.md", "Database"): the new tables
// project_ai_configs (ProjectAiConfig) and ai_requests (AiRequest), and the
// new column messages.is_ai_summary. Like file-rules.db-spec.ts, these write
// with plain SQL to prove the database itself keeps its rules, and do not
// depend on the generated Prisma client. A refusal is told by its PostgreSQL
// error code: 23514 (a check), 23503 (a foreign key), 23505 (a unique index),
// 23502 (not null) and 22P02 (a value an enum does not have).
//
// Names these tests assume (the plan names the columns; the table names
// follow the existing plural snake_case, e.g. project_codes):
//   project_ai_configs: project_id (key), enabled (default false),
//     enabled_by_id, enabled_at
//   ai_requests: id, project_id, chat_id, user_id (empty once the account is
//     deleted), kind, provider, model, input_chars, output_chars, outcome,
//     created_at
describe('AI tables (database)', () => {
  let prisma: PrismaService;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [PrismaModule],
    }).compile();
    prisma = moduleRef.get(PrismaService);
  });

  beforeEach(async () => {
    await resetDatabase(prisma);
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  const CHECK_OR_ENUM = /23514|22P02/;
  const FOREIGN_KEY = /23503/;
  const UNIQUE = /23505/;
  const NOT_NULL = /23502/;
  const UNKNOWN_ID = '00000000-0000-4000-8000-000000000000';

  async function setUp() {
    const ana = await createUser(prisma, 'ana');
    const project = await createProject(prisma, ana.id, 'Website', 'WEB');
    const { board } = await createBareBoard(prisma, project.id);
    const chat = await prisma.chat.create({
      data: { boardId: board.id, kind: 'GENERAL', title: 'General' },
    });
    return { ana, project, board, chat };
  }

  interface RequestRow {
    projectId: string;
    chatId: string | null;
    userId: string | null;
    kind: string;
    outcome: string;
    provider: string;
    model: string;
    inputChars: number;
    outputChars: number;
  }

  // One row of the audit log. `kind` and `outcome` are written as SQL text, so
  // they work whether the database holds them as text with a check or as an
  // enum; only fixed values from these tests are ever passed in.
  function insertRequest(
    base: {
      projectId: string;
      chatId: string | null;
      userId: string | null;
    },
    fields: Partial<RequestRow> = {},
  ) {
    const row: RequestRow = {
      ...base,
      kind: 'chat_summary',
      outcome: 'ok',
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      inputChars: 1200,
      outputChars: 300,
      ...fields,
    };
    return prisma.$executeRawUnsafe(
      `INSERT INTO ai_requests (id, project_id, chat_id, user_id, kind,
                                provider, model, input_chars, output_chars,
                                outcome)
       VALUES (gen_random_uuid(), $1::uuid, $2::uuid, $3::uuid,
               '${row.kind}', $4, $5, $6, $7, '${row.outcome}')`,
      row.projectId,
      row.chatId,
      row.userId,
      row.provider,
      row.model,
      row.inputChars,
      row.outputChars,
    );
  }

  describe('project_ai_configs', () => {
    function insertConfig(fields: {
      projectId: string;
      enabledById?: string | null;
      enabled?: boolean;
    }) {
      if (fields.enabled === undefined) {
        return prisma.$executeRaw`
          INSERT INTO project_ai_configs (project_id)
          VALUES (${fields.projectId}::uuid)`;
      }
      return prisma.$executeRaw`
        INSERT INTO project_ai_configs (project_id, enabled, enabled_by_id,
                                        enabled_at)
        VALUES (${fields.projectId}::uuid, ${fields.enabled},
                ${fields.enabledById ?? null}::uuid, now())`;
    }

    // 5
    it('keeps AI off for a project unless it is switched on (enabled defaults to false)', async () => {
      const { project } = await setUp();

      await insertConfig({ projectId: project.id });

      const rows = await prisma.$queryRaw<
        {
          enabled: boolean;
          enabled_by_id: string | null;
          enabled_at: Date | null;
        }[]
      >`SELECT enabled, enabled_by_id, enabled_at FROM project_ai_configs`;
      expect(rows).toEqual([
        { enabled: false, enabled_by_id: null, enabled_at: null },
      ]);
    });

    // 9
    it('keeps who switched AI on and when', async () => {
      const { ana, project } = await setUp();

      await insertConfig({
        projectId: project.id,
        enabled: true,
        enabledById: ana.id,
      });

      const rows = await prisma.$queryRaw<
        { enabled: boolean; enabled_by_id: string; enabled_at: Date }[]
      >`SELECT enabled, enabled_by_id, enabled_at FROM project_ai_configs`;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ enabled: true, enabled_by_id: ana.id });
      expect(rows[0]!.enabled_at).toBeInstanceOf(Date);
    });

    // Decision 20
    it('keeps the switch, with no person, when the account that switched AI on is deleted', async () => {
      const { project } = await setUp();
      const cara = await createUser(prisma, 'cara');
      await insertConfig({
        projectId: project.id,
        enabled: true,
        enabledById: cara.id,
      });

      await prisma.$executeRaw`DELETE FROM users WHERE id = ${cara.id}::uuid`;

      const rows = await prisma.$queryRaw<
        { enabled: boolean; enabled_by_id: string | null; enabled_at: Date }[]
      >`SELECT enabled, enabled_by_id, enabled_at FROM project_ai_configs`;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ enabled: true, enabled_by_id: null });
      expect(rows[0]!.enabled_at).toBeInstanceOf(Date);
    });

    // Decision 20
    it('deletes the project’s switch with the project', async () => {
      const { project } = await setUp();
      await insertConfig({ projectId: project.id });

      await prisma.$executeRaw`DELETE FROM projects WHERE id = ${project.id}::uuid`;

      expect(await prisma.$queryRaw`SELECT 1 FROM project_ai_configs`).toEqual(
        [],
      );
    });

    // 5
    it('holds at most one row for a project', async () => {
      const { project } = await setUp();
      await insertConfig({ projectId: project.id });

      await expect(insertConfig({ projectId: project.id })).rejects.toThrow(
        UNIQUE,
      );
    });

    // 5
    it('refuses a row for a project that does not exist', async () => {
      await setUp();

      await expect(insertConfig({ projectId: UNKNOWN_ID })).rejects.toThrow(
        FOREIGN_KEY,
      );
    });

    // 9
    it('refuses a switched-on-by person who does not exist', async () => {
      const { project } = await setUp();

      await expect(
        insertConfig({
          projectId: project.id,
          enabled: true,
          enabledById: UNKNOWN_ID,
        }),
      ).rejects.toThrow(FOREIGN_KEY);
    });
  });

  describe('ai_requests', () => {
    // 19
    it('keeps who asked, where, what for, which provider and model, the sizes and the outcome', async () => {
      const { ana, project, chat } = await setUp();

      await insertRequest(
        { projectId: project.id, chatId: chat.id, userId: ana.id },
        { inputChars: 1200, outputChars: 300 },
      );

      const rows = await prisma.$queryRaw<Record<string, unknown>[]>`
        SELECT project_id, chat_id, user_id, kind::text AS kind, provider,
               model, input_chars, output_chars, outcome::text AS outcome,
               created_at
        FROM ai_requests`;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        project_id: project.id,
        chat_id: chat.id,
        user_id: ana.id,
        kind: 'chat_summary',
        provider: 'anthropic',
        model: 'claude-opus-5-5',
        input_chars: 1200,
        output_chars: 300,
        outcome: 'ok',
      });
      expect(rows[0]!['created_at']).toBeInstanceOf(Date);
    });

    // 19
    it.each(['ok', 'failed', 'declined', 'too_long', 'stopped', 'capped'])(
      'accepts the outcome %s',
      async (outcome) => {
        const { ana, project, chat } = await setUp();

        await insertRequest(
          { projectId: project.id, chatId: chat.id, userId: ana.id },
          { outcome },
        );
      },
    );

    // 19, decision 21 (a summary the person stopped is not a failure)
    it('refuses an outcome that is not one of the six', async () => {
      const { ana, project, chat } = await setUp();

      await expect(
        insertRequest(
          { projectId: project.id, chatId: chat.id, userId: ana.id },
          { outcome: 'maybe' },
        ),
      ).rejects.toThrow(CHECK_OR_ENUM);
    });

    // 19
    it('refuses a kind that is not a kind of request', async () => {
      const { ana, project, chat } = await setUp();

      await expect(
        insertRequest(
          { projectId: project.id, chatId: chat.id, userId: ana.id },
          { kind: 'poem' },
        ),
      ).rejects.toThrow(CHECK_OR_ENUM);
    });

    // 19
    it('keeps the request, with no person, when the account is deleted', async () => {
      const { ana, project, chat } = await setUp();
      const cara = await createUser(prisma, 'cara');
      await insertRequest({
        projectId: project.id,
        chatId: chat.id,
        userId: cara.id,
      });
      await insertRequest({
        projectId: project.id,
        chatId: chat.id,
        userId: ana.id,
      });

      await prisma.$executeRaw`DELETE FROM users WHERE id = ${cara.id}::uuid`;

      const rows = await prisma.$queryRaw<{ user_id: string | null }[]>`
        SELECT user_id FROM ai_requests ORDER BY user_id NULLS FIRST`;
      expect(rows).toEqual([{ user_id: null }, { user_id: ana.id }]);
    });

    // Decision 20
    it('keeps the request, with no chat, when the chat is deleted', async () => {
      const { ana, project, board, chat } = await setUp();
      const other = await prisma.chat.create({
        data: { boardId: board.id, kind: 'TOPIC', title: 'Other' },
      });
      await insertRequest({
        projectId: project.id,
        chatId: chat.id,
        userId: ana.id,
      });
      await insertRequest({
        projectId: project.id,
        chatId: other.id,
        userId: ana.id,
      });

      await prisma.$executeRaw`DELETE FROM chats WHERE id = ${chat.id}::uuid`;

      const rows = await prisma.$queryRaw<{ chat_id: string | null }[]>`
        SELECT chat_id FROM ai_requests ORDER BY chat_id NULLS FIRST`;
      expect(rows).toEqual([{ chat_id: null }, { chat_id: other.id }]);
    });

    // Decision 20
    it('deletes the project’s requests with the project, and no one else’s', async () => {
      const { ana, project, chat } = await setUp();
      const other = await createProject(prisma, ana.id, 'Other', 'OTH');
      const { board: otherBoard } = await createBareBoard(prisma, other.id);
      const otherChat = await prisma.chat.create({
        data: { boardId: otherBoard.id, kind: 'GENERAL', title: 'General' },
      });
      await insertRequest({
        projectId: project.id,
        chatId: chat.id,
        userId: ana.id,
      });
      await insertRequest({
        projectId: other.id,
        chatId: otherChat.id,
        userId: ana.id,
      });

      await prisma.$executeRaw`DELETE FROM projects WHERE id = ${project.id}::uuid`;

      const rows = await prisma.$queryRaw<{ project_id: string }[]>`
        SELECT project_id FROM ai_requests`;
      expect(rows).toEqual([{ project_id: other.id }]);
    });

    // 19
    it('refuses a request for a project or a chat that does not exist', async () => {
      const { ana, project, chat } = await setUp();

      await expect(
        insertRequest({
          projectId: UNKNOWN_ID,
          chatId: chat.id,
          userId: ana.id,
        }),
      ).rejects.toThrow(FOREIGN_KEY);
      await expect(
        insertRequest({
          projectId: project.id,
          chatId: UNKNOWN_ID,
          userId: ana.id,
        }),
      ).rejects.toThrow(FOREIGN_KEY);
    });

    // 19
    it('has no column for the summary, the focus words or the chat text', async () => {
      await setUp();

      const columns = await prisma.$queryRaw<{ column_name: string }[]>`
        SELECT column_name FROM information_schema.columns
        WHERE table_name = 'ai_requests'`;

      expect(columns.map((c) => c.column_name).sort()).toEqual(
        [
          'id',
          'project_id',
          'chat_id',
          'user_id',
          'kind',
          'provider',
          'model',
          'input_chars',
          'output_chars',
          'outcome',
          'created_at',
        ].sort(),
      );
    });
  });

  describe('messages.is_ai_summary', () => {
    // 21
    it('is false for a message unless it is saved as an AI summary', async () => {
      const { ana, chat } = await setUp();

      await prisma.$executeRaw`
        INSERT INTO messages (id, chat_id, author_id, body)
        VALUES (gen_random_uuid(), ${chat.id}::uuid, ${ana.id}::uuid, 'Hello')`;
      await prisma.$executeRaw`
        INSERT INTO messages (id, chat_id, author_id, body, is_ai_summary)
        VALUES (gen_random_uuid(), ${chat.id}::uuid, ${ana.id}::uuid,
                'The summary', true)`;

      const rows = await prisma.$queryRaw<
        { body: string; is_ai_summary: boolean }[]
      >`SELECT body, is_ai_summary FROM messages ORDER BY body`;
      expect(rows).toEqual([
        { body: 'Hello', is_ai_summary: false },
        { body: 'The summary', is_ai_summary: true },
      ]);
    });

    // 21
    it('is never empty', async () => {
      const { ana, chat } = await setUp();

      await expect(
        prisma.$executeRaw`
          INSERT INTO messages (id, chat_id, author_id, body, is_ai_summary)
          VALUES (gen_random_uuid(), ${chat.id}::uuid, ${ana.id}::uuid,
                  'Hello', NULL)`,
      ).rejects.toThrow(NOT_NULL);
    });
  });
});
