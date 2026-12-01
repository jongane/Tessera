import Anthropic from '@anthropic-ai/sdk';
import {
  AiDeclinedError,
  AiUnavailableError,
  type AiProvider,
  type SummariseInput,
} from './ai-provider.js';

// Plenty for a summary; the effort is low, so thinking stays short.
const MAX_OUTPUT_TOKENS = 16_000;

// About three characters to a token, so the text cannot pass the cap.
function maxTokens(maxOutputChars: number | undefined): number {
  return maxOutputChars === undefined
    ? MAX_OUTPUT_TOKENS
    : Math.ceil(maxOutputChars / 3);
}

export interface AnthropicOptions {
  model: string;
  apiKey: string;
  // The API's address; left out in production.
  baseUrl?: string;
}

// Claude, through the official SDK: streaming, adaptive thinking, low effort
// (summaries are simple, which keeps cost and waiting down).
export class AnthropicProvider implements AiProvider {
  private readonly client: Anthropic;

  constructor(private readonly options: AnthropicOptions) {
    this.client = new Anthropic({
      apiKey: options.apiKey,
      ...(options.baseUrl ? { baseURL: options.baseUrl } : {}),
    });
  }

  async *summarise(input: SummariseInput): AsyncIterable<string> {
    let refused = false;
    try {
      const events = await this.client.messages.create(
        {
          model: this.options.model,
          max_tokens: maxTokens(input.maxOutputChars),
          stream: true,
          thinking: { type: 'adaptive' },
          output_config: { effort: 'low' },
          system: input.instructions,
          messages: [{ role: 'user', content: input.transcript }],
        },
        input.signal ? { signal: input.signal } : undefined,
      );
      for await (const event of events) {
        if (
          event.type === 'content_block_delta' &&
          event.delta.type === 'text_delta'
        ) {
          yield event.delta.text;
        } else if (
          event.type === 'message_delta' &&
          event.delta.stop_reason === 'refusal'
        ) {
          refused = true;
        }
      }
    } catch (error) {
      // Whatever the SDK says may name the key or the address: the person
      // only learns that the service did not answer.
      if (input.signal?.aborted) {
        throw error;
      }
      throw new AiUnavailableError();
    }
    if (refused) {
      throw new AiDeclinedError();
    }
  }
}
