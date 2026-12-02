import { Body, Controller, Param, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import {
  type ChatSummaryRequest,
  chatSummaryRequestSchema,
} from '@tessera/shared';
import { CurrentUser, type SignedInUser } from '../auth/signed-in-user.js';
import { IdParam } from '../common/id-param.js';
import { ZodPipe } from '../common/zod-pipe.js';
import { ChatSummaryService } from './chat-summary.service.js';

@Controller()
export class ChatSummaryController {
  constructor(private readonly summaries: ChatSummaryService) {}

  // The summary as plain text, sent while it is written. A refusal or a
  // failure before the first text is an ordinary error answer; one after it
  // can no longer change the status, so the connection is cut instead, and
  // the reader sees the text end in an error, not normally.
  @Post('chats/:chatId/summary')
  async summarise(
    @CurrentUser() user: SignedInUser,
    @Param('chatId', IdParam) chatId: string,
    @Body(new ZodPipe(chatSummaryRequestSchema)) body: ChatSummaryRequest,
    @Res() response: Response,
  ): Promise<void> {
    // The person stops waiting (Stop, or closes the page): the AI stops too.
    const stopped = new AbortController();
    response.on('close', () => {
      if (!response.writableEnded) {
        stopped.abort();
      }
    });
    const text = await this.summaries.summarise(
      user.id,
      chatId,
      body,
      stopped.signal,
    );
    response.status(200);
    response.setHeader('content-type', 'text/plain; charset=utf-8');
    response.setHeader('cache-control', 'no-store');
    // Tells a proxy in front not to hold the text back.
    response.setHeader('x-accel-buffering', 'no');
    response.flushHeaders();
    try {
      for await (const piece of text) {
        response.write(piece);
      }
      response.end();
    } catch {
      response.destroy();
    }
  }
}
