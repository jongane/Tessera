import type { AiProvider } from './ai-provider.js';
import type { AiSettings } from './ai-settings.js';
import { AnthropicProvider } from './anthropic-provider.js';
import { OpenAiCompatibleProvider } from './openai-compatible-provider.js';

// The provider the settings name, or null when AI is not set up. The
// settings were checked when they were read, so what is needed is there.
export function createAiProvider(settings: AiSettings): AiProvider | null {
  if (settings.provider === 'anthropic') {
    return new AnthropicProvider({
      model: settings.model,
      apiKey: settings.apiKey!,
    });
  }
  if (settings.provider === 'openai-compatible') {
    return new OpenAiCompatibleProvider({
      model: settings.model,
      baseUrl: settings.baseUrl!,
      apiKey: settings.apiKey,
    });
  }
  return null;
}
