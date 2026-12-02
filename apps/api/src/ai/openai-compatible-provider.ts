import {
  AiDeclinedError,
  AiLengthLimitError,
  AiUnavailableError,
  type AiProvider,
  type SummariseInput,
} from './ai-provider.js';

// Fixed, like Anthropic's; the server cuts the text at its own character cap.
const MAX_OUTPUT_TOKENS = 16_000;

export interface OpenAiCompatibleOptions {
  model: string;
  baseUrl: string;
  apiKey?: string | undefined;
}

// Any server that speaks the OpenAI chat completions API (Ollama, LM Studio,
// vLLM), by plain HTTP.
export class OpenAiCompatibleProvider implements AiProvider {
  constructor(private readonly options: OpenAiCompatibleOptions) {}

  async *summarise(input: SummariseInput): AsyncIterable<string> {
    try {
      const response = await fetch(
        `${this.options.baseUrl.replace(/\/+$/, '')}/v1/chat/completions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(this.options.apiKey
              ? { authorization: `Bearer ${this.options.apiKey}` }
              : {}),
          },
          body: JSON.stringify({
            model: this.options.model,
            stream: true,
            max_tokens: MAX_OUTPUT_TOKENS,
            messages: [
              { role: 'system', content: input.instructions },
              { role: 'user', content: input.transcript },
            ],
          }),
          ...(input.signal ? { signal: input.signal } : {}),
        },
      );
      if (!response.ok || !response.body) {
        throw new Error('bad answer');
      }
      yield* textOf(response.body);
    } catch (error) {
      if (
        input.signal?.aborted ||
        error instanceof AiLengthLimitError ||
        error instanceof AiDeclinedError
      ) {
        throw error;
      }
      throw new AiUnavailableError();
    }
  }
}

// The text pieces of a server-sent-events stream of completion chunks.
async function* textOf(
  body: ReadableStream<Uint8Array>,
): AsyncIterable<string> {
  const decoder = new TextDecoder();
  let buffered = '';
  const state = { tooLong: false, declined: false };
  for await (const part of body) {
    buffered += decoder.decode(part, { stream: true });
    const lines = buffered.split('\n');
    buffered = lines.pop() ?? '';
    for (const line of lines) {
      const text = textInLine(line, state);
      if (text) {
        yield text;
      }
    }
  }
  const last = textInLine(buffered + decoder.decode(), state);
  if (last) {
    yield last;
  }
  if (state.declined) {
    throw new AiDeclinedError();
  }
  if (state.tooLong) {
    throw new AiLengthLimitError();
  }
}

function textInLine(
  line: string,
  state: { tooLong: boolean; declined: boolean },
): string {
  const data = line.trim();
  if (!data.startsWith('data:')) {
    return '';
  }
  const payload = data.slice(5).trim();
  if (payload === '[DONE]') {
    return '';
  }
  const chunk = JSON.parse(payload) as {
    error?: unknown;
    choices?: {
      delta?: { content?: string | null };
      finish_reason?: string | null;
    }[];
  };
  if (chunk.error) {
    throw new AiUnavailableError();
  }
  if (chunk.choices?.[0]?.finish_reason === 'length') {
    state.tooLong = true;
  }
  if (chunk.choices?.[0]?.finish_reason === 'content_filter') {
    state.declined = true;
  }
  return chunk.choices?.[0]?.delta?.content ?? '';
}
