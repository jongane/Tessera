import { z } from 'zod';
import { textWithoutNul } from './text.js';

export const AI_FOCUS_MAX = 200;

// POST /api/chats/:chatId/summary. `since` is an exact moment (the web app
// works out the start of the picked day in the project's time zone). Blank
// focus words mean no focus.
export const chatSummaryRequestSchema = z.strictObject({
  since: z.iso.datetime({ offset: true }).optional(),
  focus: textWithoutNul()
    .trim()
    .max(AI_FOCUS_MAX, `Use at most ${AI_FOCUS_MAX} characters`)
    .optional(),
});

export type ChatSummaryRequest = z.infer<typeof chatSummaryRequestSchema>;

// PUT /api/projects/:id/ai
export const projectAiChangeSchema = z.strictObject({
  enabled: z.boolean(),
});

export type ProjectAiChange = z.infer<typeof projectAiChangeSchema>;
