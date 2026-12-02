import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';
import type TestAgent from 'supertest/lib/agent.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import type { FakeAiProvider } from './fake-ai-provider.js';
import { boardScenario } from './board-scenario.js';
import { cookieOf, startLiveApp } from './live.js';
import { startTestApp } from './test-app.js';

// Helpers for the AI end-to-end tests (AI PR A).

type Agent = InstanceType<typeof TestAgent>;

// The AI settings the API reads (see src/ai/ai-settings.ts): Claude, the
// default model and limits, unless `fields` change them.
export function aiSettings(fields: Record<string, unknown> = {}) {
  return {
    provider: 'anthropic',
    model: 'claude-opus-5-5',
    apiKey: 'test-key',
    requestsPerHour: 30,
    maxInputChars: 400_000,
    ...fields,
  };
}

// The API with AI set up on the server and a FakeAiProvider behind it.
export async function startAiApp(
  settings: Record<string, unknown> = {},
  options: { listen?: boolean } = {},
) {
  // Loaded when the test starts, so a test fails on what it checks rather
  // than on a missing file.
  const { FakeAiProvider } = await import('./fake-ai-provider.js');
  const provider: FakeAiProvider = new FakeAiProvider();
  const start = options.listen ? startLiveApp : startTestApp;
  const started = await start({
    ai: { provider, settings: aiSettings(settings) },
  });
  return { ...started, provider };
}

// The text the API streams back, once it has finished (a status of 200 or 201
// both count as "worked": the plan does not say which).
export const SUMMARY_OK = [200, 201];

export function summarise(
  agent: Agent,
  chatId: string,
  body: Record<string, unknown> = {},
) {
  return agent.post(`/api/chats/${chatId}/summary`).send(body);
}

// Turns AI on for a project straight in the database, as when the server
// had AI set up at the time (the API refuses the switch when it has not).
export async function enableAiInDatabase(
  prisma: PrismaService,
  projectId: string,
  adminId: string,
): Promise<void> {
  await prisma.$executeRaw`
    INSERT INTO project_ai_configs (project_id, enabled, enabled_by_id,
                                    enabled_at)
    VALUES (${projectId}::uuid, true, ${adminId}::uuid, now())
    ON CONFLICT (project_id) DO UPDATE SET enabled = true`;
}

// Turns AI on through the API, as the project's admin does.
export async function switchAiOn(agent: Agent, projectId: string) {
  await agent.put(`/api/projects/${projectId}/ai`).send({ enabled: true });
}

export interface RequestRow {
  project_id: string;
  chat_id: string | null;
  user_id: string | null;
  kind: string;
  provider: string;
  model: string;
  input_chars: number;
  output_chars: number;
  outcome: string;
}

// The audit log, oldest first.
export function aiRequests(prisma: PrismaService) {
  return prisma.$queryRaw<RequestRow[]>`
    SELECT project_id, chat_id, user_id, kind::text AS kind, provider, model,
           input_chars::int AS input_chars, output_chars::int AS output_chars,
           outcome::text AS outcome
    FROM ai_requests ORDER BY created_at, id`;
}

// Everything the log holds, as one text: to check that no summary, focus
// words or chat text are in it.
export async function auditLogText(prisma: PrismaService): Promise<string> {
  const rows = await prisma.$queryRaw<{ text: string }[]>`
    SELECT row_to_json(r)::text AS text FROM ai_requests r`;
  return rows.map((r) => r.text).join('\n');
}

// Puts `count` rows in the audit log for `userId` straight into the database,
// `minutesAgo` minutes old, each with `outcome`.
export async function seedRequests(
  prisma: PrismaService,
  rows: {
    projectId: string;
    chatId: string;
    userId: string;
    count: number;
    minutesAgo?: number;
    outcome?: 'ok' | 'failed' | 'declined' | 'too_long' | 'stopped' | 'capped';
  },
): Promise<void> {
  // Written as SQL text so it works whether kind and outcome are enums or
  // text with a check; only fixed values from the tests are passed in.
  await prisma.$executeRawUnsafe(
    `INSERT INTO ai_requests (id, project_id, chat_id, user_id, kind, provider,
                              model, input_chars, output_chars, outcome,
                              created_at)
     SELECT gen_random_uuid(), $1::uuid, $2::uuid, $3::uuid, 'chat_summary',
            'anthropic', 'claude-opus-5-5', 100, 50, '${rows.outcome ?? 'ok'}',
            now() - make_interval(mins => $4::int)
     FROM generate_series(1, $5::int)`,
    rows.projectId,
    rows.chatId,
    rows.userId,
    rows.minutesAgo ?? 1,
    rows.count,
  );
}

// The app's type, for helpers that take it.
export type AiApp = INestApplication<App>;

// boardScenario with AI switched on for project WEB, plus the board's general
// chat and the card's own chat. Ana is the project's admin, Cara a plain
// member, Ben not a member. The server must have AI set up (startAiApp).
export async function aiScenario(app: AiApp, prisma?: PrismaService) {
  const scenario = await boardScenario(app);
  const { ana, board, card, project } = scenario;
  const chats = (await ana.agent.get(`/api/boards/${board.id}/chats`)).body as {
    id: string;
    kind: string;
  }[];
  const general = chats.find((c) => c.kind === 'GENERAL')!;
  const cardChat = (await ana.agent.get(`/api/cards/${card.id}`)).body.chat as {
    id: string;
  };
  const on = await ana.agent
    .put(`/api/projects/${project.id}/ai`)
    .send({ enabled: true });
  if (![200, 204].includes(on.status)) {
    throw new Error(`Switching AI on gave ${on.status}`);
  }
  // Pass `prisma` to give each chat one old message, so there is something
  // to summarise (a chat with no messages gives 400).
  if (prisma) {
    for (const chat of [general, cardChat]) {
      await seedMessage(prisma, {
        chatId: chat.id,
        authorId: scenario.ana.user.id,
        body: 'An early note',
        at: '2026-10-01T09:00:00.000Z',
      });
    }
  }
  return { ...scenario, general, cardChat };
}

// A message written straight into the database, with a time of our choosing.
export async function seedMessage(
  prisma: PrismaService,
  message: {
    chatId: string;
    authorId: string;
    body: string;
    at: string;
    deletedById?: string;
  },
): Promise<string> {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    INSERT INTO messages (id, chat_id, author_id, body, created_at,
                          deleted_at, deleted_by_id)
    VALUES (gen_random_uuid(), ${message.chatId}::uuid,
            ${message.authorId}::uuid, ${message.body},
            ${message.at}::timestamptz,
            ${message.deletedById ? message.at : null}::timestamptz,
            ${message.deletedById ?? null}::uuid)
    RETURNING id`;
  return rows[0]!.id;
}

// The summary as a browser reads it: the response arrives while the text is
// still being written. `next()` gives the next piece of text, or null at the
// end.
export async function streamSummary(
  app: AiApp,
  agent: Agent,
  chatId: string,
  body: Record<string, unknown> = {},
) {
  const { port } = (
    app.getHttpServer() as unknown as Server
  ).address() as AddressInfo;
  const controller = new AbortController();
  const response = await fetch(
    `http://127.0.0.1:${port}/api/chats/${chatId}/summary`,
    {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        cookie: cookieOf(agent),
      },
      body: JSON.stringify(body),
    },
  );
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  return {
    status: response.status,
    // The person stops the summary or closes the page: the request is aborted.
    abort(): void {
      controller.abort();
    },
    async next(): Promise<string | null> {
      const { done, value } = await reader.read();
      return done ? null : decoder.decode(value, { stream: true });
    },
  };
}
