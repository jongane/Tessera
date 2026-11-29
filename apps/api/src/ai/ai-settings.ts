// The settings for AI, read once when the API starts from environment
// variables (apps/api/.env.example lists them). A wrong one stops the API
// from starting, with a message that names it. The messages never hold a
// setting's value, so the key cannot leak.

export type AiProviderName = 'anthropic' | 'openai-compatible';

export interface AiSettings {
  // Null when the server admin has not set up AI.
  provider: AiProviderName | null;
  model: string;
  apiKey?: string;
  baseUrl?: string;
  requestsPerHour: number;
  maxInputChars: number;
}

// The settings, as the app's modules receive them.
export const AI_SETTINGS = Symbol('AI_SETTINGS');

type Env = Record<string, string | undefined>;

const DEFAULT_CLAUDE_MODEL = 'claude-opus-5-5';
const DEFAULT_REQUESTS_PER_HOUR = 30;
const DEFAULT_MAX_INPUT_CHARS = 400_000;

function given(env: Env, name: string): string | undefined {
  const value = env[name];
  return value === undefined || value === '' ? undefined : value;
}

function required(env: Env, name: string): string {
  const value = given(env, name);
  if (value === undefined) {
    throw new Error(`${name} is not set (see apps/api/.env.example)`);
  }
  return value;
}

function wholeNumber(env: Env, name: string, fallback: number): number {
  const value = given(env, name);
  if (value === undefined) {
    return fallback;
  }
  const number = /^[0-9]{1,15}$/.test(value) ? Number(value) : 0;
  if (!(number >= 1)) {
    throw new Error(`${name} must be a whole number of 1 or more`);
  }
  return number;
}

export function readAiSettings(env: Env): AiSettings {
  const provider = given(env, 'AI_PROVIDER');
  const limits = {
    requestsPerHour: DEFAULT_REQUESTS_PER_HOUR,
    maxInputChars: DEFAULT_MAX_INPUT_CHARS,
  };
  if (provider === undefined) {
    return { provider: null, model: '', ...limits };
  }
  if (provider !== 'anthropic' && provider !== 'openai-compatible') {
    throw new Error('AI_PROVIDER must be "anthropic" or "openai-compatible"');
  }
  const settings: AiSettings =
    provider === 'anthropic'
      ? {
          provider,
          model: given(env, 'AI_MODEL') ?? DEFAULT_CLAUDE_MODEL,
          apiKey: required(env, 'AI_API_KEY'),
          ...limits,
        }
      : {
          provider,
          model: required(env, 'AI_MODEL'),
          baseUrl: required(env, 'AI_BASE_URL'),
          ...limits,
        };
  const key = given(env, 'AI_API_KEY');
  if (key !== undefined) {
    settings.apiKey = key;
  }
  settings.requestsPerHour = wholeNumber(
    env,
    'AI_REQUESTS_PER_HOUR',
    DEFAULT_REQUESTS_PER_HOUR,
  );
  settings.maxInputChars = wholeNumber(
    env,
    'AI_MAX_INPUT_CHARS',
    DEFAULT_MAX_INPUT_CHARS,
  );
  return settings;
}
