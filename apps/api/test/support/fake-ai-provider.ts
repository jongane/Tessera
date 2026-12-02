import {
  AiDeclinedError,
  AiLengthLimitError,
  AiUnavailableError,
  type AiProvider,
} from '../../src/ai/ai-provider.js';

// The AI provider the end-to-end tests give the API in place of a real one
// (CI never calls a real AI). It streams fixed text, remembers what it was
// asked, and can be made to fail or to decline.
//
// The AiProvider interface the API must offer (src/ai/ai-provider.ts):
//   summarise(input: { instructions: string; transcript: string;
//                      signal?: AbortSignal }): AsyncIterable<string>
// A provider that declines throws AiDeclinedError, one that cannot be reached
// throws AiUnavailableError (both exported from the same file; their messages
// are the two texts in docs "The AI declined to summarise this chat." and
// "The AI service didn’t answer. Try again in a moment.").

export interface AiCall {
  instructions: string;
  transcript: string;
  // The most the provider may write (decision 27). The plan says only that
  // "the provider gets a max output setting"; the name is the tester's.
  maxOutputChars?: number;
}

export class FakeAiProvider implements AiProvider {
  // Every call, in order.
  readonly calls: AiCall[] = [];
  // What it streams, one piece at a time.
  chunks: string[] = ['The team agreed ', 'to ship on Friday.'];
  // 'ok' streams the chunks; 'declined' and 'unavailable' throw before any
  // text is written. 'fails-midway' streams the first chunk, then (after the
  // gate, if there is one) throws AiUnavailableError, as when the AI service
  // drops out while the summary is being written. 'length-limit' throws
  // AiLengthLimitError before any text, as when the AI service stops for its
  // own length limit without having written anything.
  mode: 'ok' | 'declined' | 'unavailable' | 'fails-midway' | 'length-limit' =
    'ok';
  // While set, the stream waits for it after the first chunk, so a test can
  // look at what the person has received so far.
  gate: Promise<void> | null = null;

  // Settles when the request of the latest call is aborted (the person
  // pressed Stop or closed the page), so a test can wait for the server to
  // notice instead of guessing a time.
  aborted: Promise<void> = Promise.resolve();

  get text(): string {
    return this.chunks.join('');
  }

  // Asks the provider to wait after the first chunk until `release()`.
  hold(): () => void {
    let release: () => void = () => {};
    this.gate = new Promise<void>((resolve) => (release = resolve));
    return () => {
      this.gate = null;
      release();
    };
  }

  async *summarise(input: {
    instructions: string;
    transcript: string;
    maxOutputChars?: number;
    signal?: AbortSignal;
  }): AsyncIterable<string> {
    this.calls.push({
      instructions: input.instructions,
      transcript: input.transcript,
      maxOutputChars: input.maxOutputChars,
    });
    const { signal } = input;
    this.aborted = new Promise<void>((resolve) => {
      if (signal?.aborted) resolve();
      signal?.addEventListener('abort', () => resolve(), { once: true });
    });
    if (this.mode === 'declined') {
      throw new AiDeclinedError();
    }
    if (this.mode === 'unavailable') {
      throw new AiUnavailableError();
    }
    if (this.mode === 'length-limit') {
      throw new AiLengthLimitError();
    }
    const gate = this.gate;
    let first = true;
    for (const chunk of this.chunks) {
      yield chunk;
      if (first && gate) await gate;
      if (first && this.mode === 'fails-midway') throw new AiUnavailableError();
      first = false;
    }
  }
}
