import Anthropic from '@anthropic-ai/sdk';
import {
  AiDeclinedError,
  AiLengthLimitError,
  AiUnavailableError,
  type AiProvider,
  type SummariseInput,
} from './ai-provider.js';

// Thinking shares this budget; the length of the summary itself is kept by
// the server, which stops at its character cap.
const MAX_OUTPUT_TOKENS = 16_000;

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
    let tooLong = false;
    try {
      const events = await this.client.messages.create(
        {
          model: this.options.model,
          max_tokens: MAX_OUTPUT_TOKENS,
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
        } else if (
          event.type === 'message_delta' &&
          (event.delta.stop_reason === 'max_tokens' ||
            (event.delta.stop_reason as string | null) ===
              'model_context_window_exceeded')
        ) {
          tooLong = true;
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
    if (tooLong) {
      throw new AiLengthLimitError();
    }
  }
}
