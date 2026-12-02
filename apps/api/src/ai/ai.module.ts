import { Module } from '@nestjs/common';
import { AiController } from './ai.controller.js';
import { AiService } from './ai.service.js';
import { AI_PROVIDER } from './ai-provider.js';
import { AI_SETTINGS, readAiSettings, type AiSettings } from './ai-settings.js';
import { ChatSummaryController } from './chat-summary.controller.js';
import { ChatSummaryService } from './chat-summary.service.js';
import { RunningSummaries } from './running-summaries.js';
import { createAiProvider } from './create-ai-provider.js';

// AI: the server's setup (read once at start from AI_* settings; a wrong one
// stops the start, naming it), the switch per project, and chat summaries.
@Module({
  controllers: [AiController, ChatSummaryController],
  providers: [
    {
      provide: AI_SETTINGS,
      useFactory: () => readAiSettings(process.env),
    },
    {
      provide: AI_PROVIDER,
      inject: [AI_SETTINGS],
      useFactory: (settings: AiSettings) => createAiProvider(settings),
    },
    AiService,
    ChatSummaryService,
    RunningSummaries,
  ],
  exports: [AiService],
})
export class AiModule {}
