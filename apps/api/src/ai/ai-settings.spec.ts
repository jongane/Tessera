import { readAiSettings } from './ai-settings.js';

// AI provider layer, PR A, acceptance criteria 1 and 2: the settings for AI,
// read once when the API starts from environment variables (like
// storage-settings.ts). A wrong setting stops the start with a message that
// names it and never holds a setting's value.
//
// Contract these tests assume, in apps/api/src/ai/ai-settings.ts (the plan
// names the settings; the function name and result fields are the tester's
// choice, to be confirmed):
//   readAiSettings(env): {
//     provider: 'anthropic' | 'openai-compatible' | null,  // null: not set up
//     model: string, apiKey?: string, baseUrl?: string,
//     requestsPerHour: number, maxInputChars: number }
//   AI_PROVIDER anthropic | openai-compatible | unset (or empty: not set up)
//   AI_MODEL     default claude-opus-5-5 for anthropic; required otherwise
//   AI_API_KEY   required for anthropic; optional for openai-compatible
//   AI_BASE_URL  required for openai-compatible
//   AI_REQUESTS_PER_HOUR default 30; AI_MAX_INPUT_CHARS default 400000
//   (both whole numbers of 1 or more)
type Env = Record<string, string | undefined>;

const claude: Env = { AI_PROVIDER: 'anthropic', AI_API_KEY: 'sk-ant-secret' };
const local: Env = {
  AI_PROVIDER: 'openai-compatible',
  AI_MODEL: 'llama3.1',
  AI_BASE_URL: 'http://localhost:11434',
};

describe('readAiSettings: not set up', () => {
  // 1
  it('says AI is not set up when AI_PROVIDER is left out', () => {
    expect(readAiSettings({}).provider).toBeNull();
  });

  // 1
  it('treats an empty AI_PROVIDER as left out', () => {
    expect(readAiSettings({ AI_PROVIDER: '' }).provider).toBeNull();
  });

  // 1
  it('does not need the other settings when AI is not set up', () => {
    expect(() => readAiSettings({ AI_MODEL: 'x' })).not.toThrow();
  });
});

describe('readAiSettings: Claude (anthropic)', () => {
  // 2
  it('reads the key and uses the defaults', () => {
    expect(readAiSettings({ ...claude })).toMatchObject({
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      apiKey: 'sk-ant-secret',
      requestsPerHour: 30,
      maxInputChars: 400_000,
    });
  });

  // 2
  it('lets the server admin name another model, limit and input size', () => {
    expect(
      readAiSettings({
        ...claude,
        AI_MODEL: 'claude-haiku-5-5',
        AI_REQUESTS_PER_HOUR: '5',
        AI_MAX_INPUT_CHARS: '20000',
      }),
    ).toMatchObject({
      model: 'claude-haiku-5-5',
      requestsPerHour: 5,
      maxInputChars: 20_000,
    });
  });

  // 2
  it('refuses to start without AI_API_KEY, naming it', () => {
    expect(() => readAiSettings({ AI_PROVIDER: 'anthropic' })).toThrow(
      'AI_API_KEY',
    );
    expect(() =>
      readAiSettings({ AI_PROVIDER: 'anthropic', AI_API_KEY: '' }),
    ).toThrow('AI_API_KEY');
  });
});

describe('readAiSettings: OpenAI-compatible (a local model)', () => {
  // 2
  it('reads the model and the address, and needs no key', () => {
    const settings = readAiSettings({ ...local });
    expect(settings).toMatchObject({
      provider: 'openai-compatible',
      model: 'llama3.1',
      baseUrl: 'http://localhost:11434',
      requestsPerHour: 30,
      maxInputChars: 400_000,
    });
    expect(settings.apiKey).toBeFalsy();
  });

  // 2
  it('keeps a key when there is one', () => {
    expect(readAiSettings({ ...local, AI_API_KEY: 'local-key' }).apiKey).toBe(
      'local-key',
    );
  });

  // 2
  it.each(['AI_MODEL', 'AI_BASE_URL'])(
    'refuses to start without %s, naming it',
    (name) => {
      const env: Env = { ...local };
      delete env[name];
      expect(() => readAiSettings(env)).toThrow(name);
      expect(() => readAiSettings({ ...env, [name]: '' })).toThrow(name);
    },
  );
});

describe('readAiSettings: wrong settings', () => {
  // 2
  it('refuses an AI_PROVIDER it does not know, naming it', () => {
    expect(() => readAiSettings({ AI_PROVIDER: 'gemini' })).toThrow(
      'AI_PROVIDER',
    );
  });

  // 2
  it.each(['AI_REQUESTS_PER_HOUR', 'AI_MAX_INPUT_CHARS'])(
    'refuses a %s that is not a whole number, naming it',
    (name) => {
      for (const bad of ['abc', '1.5', '-5', '10 000']) {
        expect(() => readAiSettings({ ...claude, [name]: bad }), bad).toThrow(
          name,
        );
      }
    },
  );

  // 2
  it('never puts a setting value in a message, so the key cannot leak', () => {
    const attempts: Env[] = [
      { ...claude, AI_REQUESTS_PER_HOUR: 'abc' },
      { ...claude, AI_PROVIDER: 'gemini' },
      { ...local, AI_API_KEY: 'sk-ant-secret', AI_BASE_URL: '' },
    ];
    for (const env of attempts) {
      let message = '';
      try {
        readAiSettings(env);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).not.toBe('');
      expect(message).not.toContain('sk-ant-secret');
      expect(message).not.toContain('gemini');
      expect(message).not.toContain('abc');
    }
  });
});
