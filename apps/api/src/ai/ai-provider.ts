// The small layer between the app and an AI service. Feature code only ever
// talks to an AiProvider, never to a service directly (CLAUDE.md, "AI
// features"). Two implementations: anthropic-provider.ts and
// openai-compatible-provider.ts.

export interface SummariseInput {
  // What the AI is told to do. Never holds chat text.
  instructions: string;
  // The chat, as data inside markers.
  transcript: string;
  // The most characters the summary may have; the provider turns it into its
  // own maximum output setting.
  maxOutputChars?: number;
  // Stops the request when the person stops waiting.
  signal?: AbortSignal;
}

export interface AiProvider {
  // The summary as it is written, piece by piece. Throws AiDeclinedError when
  // the AI refuses, AiUnavailableError when the service fails.
  summarise(input: SummariseInput): AsyncIterable<string>;
}

// The provider the API uses, or null when the server admin has not set up AI.
export const AI_PROVIDER = Symbol('AI_PROVIDER');

export class AiDeclinedError extends Error {
  constructor() {
    super('The AI declined to summarise this chat.');
    this.name = 'AiDeclinedError';
  }
}

export class AiUnavailableError extends Error {
  constructor() {
    super('The AI service didn’t answer. Try again in a moment.');
    this.name = 'AiUnavailableError';
  }
}

// The AI stopped because it reached its own length limit, so the text so far
// is cut short. Thrown after that text has been given.
export class AiLengthLimitError extends Error {
  constructor() {
    super('The AI reached its length limit.');
    this.name = 'AiLengthLimitError';
  }
}
