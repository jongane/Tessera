import { describe, expect, it } from 'vitest';
import {
  chatSummaryRequestSchema,
  newMessageSchema,
  projectAiChangeSchema,
} from './index.js';

// AI provider layer, AI switch and chat summaries (PR A, plan
// "ai-summaries-plan.md"). The shared rules the API and the web app both use.
//
// Names these tests assume, in packages/shared (the plan does not name them;
// the tester's choice, to be confirmed):
//   chatSummaryRequestSchema: the body of POST /api/chats/:chatId/summary,
//     { since?: ISO date-time with an offset, focus?: text up to 200 chars }
//   projectAiChangeSchema: the body of PUT /api/projects/:id/ai, { enabled }
const NUL_MESSAGE = 'This contains a hidden character that can’t be saved';

describe('chatSummaryRequestSchema', () => {
  // 16
  it('accepts an empty request: the whole chat, nothing to focus on', () => {
    expect(chatSummaryRequestSchema.safeParse({}).success).toBe(true);
  });

  // 16
  it('accepts a since date-time and focus words', () => {
    expect(
      chatSummaryRequestSchema.parse({
        since: '2026-11-20T00:00:00.000Z',
        focus: 'invoice, deadline',
      }),
    ).toEqual({
      since: '2026-11-20T00:00:00.000Z',
      focus: 'invoice, deadline',
    });
    expect(
      chatSummaryRequestSchema.safeParse({ since: '2026-11-20T09:00:00+01:00' })
        .success,
    ).toBe(true);
  });

  // 16
  it('refuses a since that is not a date-time', () => {
    for (const bad of ['yesterday', '', 'not a date', 20261120]) {
      expect(
        chatSummaryRequestSchema.safeParse({ since: bad }).success,
        String(bad),
      ).toBe(false);
    }
  });

  // 16
  it('accepts exactly 200 characters of focus and refuses 201 with "Use at most 200 characters"', () => {
    expect(
      chatSummaryRequestSchema.safeParse({ focus: 'x'.repeat(200) }).success,
    ).toBe(true);

    const result = chatSummaryRequestSchema.safeParse({
      focus: 'x'.repeat(201),
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toBe('Use at most 200 characters');
  });

  // Decision 20
  it('trims the focus words', () => {
    const result = chatSummaryRequestSchema.safeParse({
      focus: '  invoice, deadline \t',
    });
    expect(result.success).toBe(true);
    expect(result.data?.focus).toBe('invoice, deadline');
  });

  // Decision 20
  it('accepts blank focus words and means no focus by them', () => {
    for (const focus of ['', '   ', ' \t ']) {
      const result = chatSummaryRequestSchema.safeParse({ focus });
      expect(result.success).toBe(true);
      expect(result.data?.focus || undefined).toBeUndefined();
    }
  });

  // 16
  it('refuses a NUL character in the focus words with the shared NUL message', () => {
    const result = chatSummaryRequestSchema.safeParse({
      focus: 'in\u0000voice',
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toBe(NUL_MESSAGE);
  });

  // 16
  it('refuses fields it does not know', () => {
    expect(
      chatSummaryRequestSchema.safeParse({ focus: 'a', model: 'other' })
        .success,
    ).toBe(false);
  });
});

describe('projectAiChangeSchema', () => {
  // 6
  it('accepts enabled true or false and nothing else', () => {
    expect(projectAiChangeSchema.parse({ enabled: true })).toEqual({
      enabled: true,
    });
    expect(projectAiChangeSchema.parse({ enabled: false })).toEqual({
      enabled: false,
    });
    for (const bad of [
      {},
      { enabled: 'yes' },
      { enabled: 1 },
      { enabled: true, x: 1 },
    ]) {
      expect(projectAiChangeSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe('newMessageSchema with aiSummary', () => {
  // 21
  it('accepts aiSummary true or false next to the body', () => {
    expect(
      newMessageSchema.parse({ body: 'The summary', aiSummary: true }),
    ).toEqual({ body: 'The summary', aiSummary: true });
    expect(
      newMessageSchema.safeParse({ body: 'Hello', aiSummary: false }).success,
    ).toBe(true);
    expect(newMessageSchema.safeParse({ body: 'Hello' }).success).toBe(true);
    expect(
      newMessageSchema.safeParse({ body: 'Hello', aiSummary: 'yes' }).success,
    ).toBe(false);
  });
});
