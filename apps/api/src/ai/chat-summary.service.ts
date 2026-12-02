import {
  BadGatewayException,
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { ChatSummaryRequest } from '@tessera/shared';
import { boardsVisibleTo } from '../boards/board-access.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AI_NOT_SET_UP } from './ai.service.js';
import {
  AI_PROVIDER,
  AiDeclinedError,
  AiLengthLimitError,
  type AiProvider,
  AiUnavailableError,
} from './ai-provider.js';
import {
  cardBlock,
  chatBlock,
  messageLine,
  summaryInstructions,
  type CardDetails,
  type TranscriptMessage,
} from './ai-prompt.js';
import { RunningSummaries, type RunningSummary } from './running-summaries.js';
import { AI_SETTINGS, type AiSettings } from './ai-settings.js';

export const AI_IS_OFF = 'AI is off for this project.';
export const TOO_LONG =
  'This is too long to summarise. Pick a later start date.';
export const NO_MESSAGES = 'There are no messages to summarise in this range.';

export const NOTHING_WRITTEN = 'The AI didn’t write anything. Try again.';
// The text a summary ends with when the AI declined after some text. The web
// app reads it (a NUL character cannot be in the text itself).
export const DECLINED_MARKER = '\u0000declined';
// The text a summary ends with when the 10,000-character cap stopped it.
export const CAPPED_MARKER = '\u0000capped';
// The text a summary ends with when the AI itself hit its length limit.
export const LIMIT_MARKER = '\u0000limit';
// A summary always fits a message.
export const MAX_OUTPUT_CHARS = 10_000;

const BATCH = 200;
const HOUR_MS = 60 * 60 * 1000;

const chatWithCard = {
  board: { select: { projectId: true } },
  card: {
    include: {
      column: { select: { name: true } },
      labels: { include: { label: { select: { name: true } } } },
      assignees: {
        include: {
          member: { include: { user: { select: { displayName: true } } } },
        },
      },
      checklists: {
        orderBy: { position: 'asc' },
        include: { items: { orderBy: { position: 'asc' } } },
      },
    },
  },
} satisfies Prisma.ChatInclude;

type ChatRow = Prisma.ChatGetPayload<{ include: typeof chatWithCard }>;

interface Reservation {
  projectId: string;
  chatId: string;
  userId: string;
}

type Outcome = 'OK' | 'FAILED' | 'DECLINED' | 'STOPPED' | 'CAPPED';

// Summaries of a chat: the checks, the hourly limit, the audit row and the
// stream from the provider. The summary is never saved, only the audit row
// (who, where, sizes, outcome).
@Injectable()
export class ChatSummaryService {
  private readonly log = new Logger(ChatSummaryService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(AI_SETTINGS) private readonly settings: AiSettings,
    @Inject(AI_PROVIDER) private readonly provider: AiProvider | null,
    private readonly running: RunningSummaries,
  ) {}

  // Checks the request and asks the provider. Throws (before any text is
  // written) when the request is refused or the AI gives nothing; otherwise
  // gives the text, piece by piece. When the text breaks off midway, the
  // iteration throws.
  async summarise(
    userId: string,
    chatId: string,
    request: ChatSummaryRequest,
    signal: AbortSignal,
  ): Promise<AsyncIterable<string>> {
    const chat = await this.findChat(userId, chatId);
    const provider = await this.requireAiOn(chat);
    await this.requireUnderLimit(userId);

    const where: Reservation = {
      projectId: chat.board.projectId,
      chatId: chat.id,
      userId,
    };
    const instructions = summaryInstructions(request.focus || undefined);
    const card = chat.card ? cardBlock(cardDetails(chat.card)) : null;
    const room =
      this.settings.maxInputChars - instructions.length - (card?.length ?? 0);
    const found = await this.loadMessages(chat.id, request.since, room);
    if (found.messages.length === 0 && found.truncated) {
      await this.saveTooLong(where, instructions.length + (card?.length ?? 0));
      throw new PayloadTooLargeException(TOO_LONG);
    }
    if (found.messages.length === 0) {
      throw new BadRequestException(NO_MESSAGES);
    }
    const transcript = [card, chatBlock(found.messages)]
      .filter((part) => part !== null)
      .join('\n');
    const inputChars = instructions.length + transcript.length;
    if (found.truncated || inputChars > this.settings.maxInputChars) {
      await this.saveTooLong(where, inputChars);
      throw new PayloadTooLargeException(TOO_LONG);
    }

    const requestId = await this.reserve(where, inputChars);
    const run = this.running.start(where.projectId, signal);
    // AI may have been switched off while the row was being saved. The run is
    // already registered, so a later switch-off cuts it.
    try {
      await this.requireAiStillOn(where.projectId);
    } catch (error) {
      run.end();
      // Refused before any work: nothing is logged or counted.
      await this.discard(requestId);
      throw error;
    }
    const chunks = provider
      .summarise({
        instructions,
        transcript,
        maxOutputChars: MAX_OUTPUT_CHARS,
        signal: run.signal,
      })
      [Symbol.asyncIterator]();
    let first: IteratorResult<string>;
    try {
      first = await this.firstText(chunks, run);
    } catch (error) {
      const cut = run.wasCut() && !signal.aborted;
      run.end();
      await this.close(requestId, this.outcomeOf(error, signal), 0);
      if (cut) {
        // Switched off before any visible text: the status can still change.
        throw new ForbiddenException(AI_IS_OFF);
      }
      if (error instanceof AiLengthLimitError && !signal.aborted) {
        // Cut short before any visible text: the same as an empty answer.
        throw new BadGatewayException(NOTHING_WRITTEN);
      }
      throw this.refusal(error, signal);
    }
    if (first.done) {
      run.end();
      await this.close(requestId, 'FAILED', 0);
      throw new BadGatewayException(NOTHING_WRITTEN);
    }
    return this.relay(requestId, first.value, chunks, run, signal);
  }

  private outcomeOf(error: unknown, signal: AbortSignal): Outcome {
    if (signal.aborted) {
      // The person stopped before any text came: not a failure.
      return 'STOPPED';
    }
    return error instanceof AiDeclinedError ? 'DECLINED' : 'FAILED';
  }

  // The first text with something visible in it, with any blank pieces before
  // it kept. Done when the AI wrote nothing but blanks.
  private async firstText(
    chunks: AsyncIterator<string>,
    run: RunningSummary,
  ): Promise<IteratorResult<string>> {
    let lead = '';
    for (;;) {
      const next = await this.nextText(chunks, run);
      if (next.done) {
        return next;
      }
      lead += next.value;
      if (lead.trim() !== '') {
        return { done: false, value: lead };
      }
    }
  }

  // The next piece with text in it (NUL characters and empty pieces dropped),
  // or done. Gives up at once when the summary is cut, without waiting for a
  // provider that is slow to notice.
  private async nextText(
    chunks: AsyncIterator<string>,
    run: RunningSummary,
  ): Promise<IteratorResult<string>> {
    for (;;) {
      const next = await Promise.race([chunks.next(), run.cut]);
      if (next.done) {
        return next;
      }
      const text = next.value.split('\u0000').join('');
      if (text !== '') {
        return { done: false, value: text };
      }
    }
  }

  // Sends the text on until the AI ends, the cap is passed or the summary is
  // cut. A decline after text is written as a marker the web app reads, since
  // the status can no longer change.
  private async *relay(
    requestId: string,
    firstText: string,
    chunks: AsyncIterator<string>,
    run: RunningSummary,
    signal: AbortSignal,
  ): AsyncIterable<string> {
    let written = 0;
    let outcome: Outcome | null = null;
    try {
      for (
        let next: IteratorResult<string> = { done: false, value: firstText };
        !next.done;
        next = await this.nextText(chunks, run)
      ) {
        const room = MAX_OUTPUT_CHARS - written;
        if (next.value.length > room) {
          // More text than fits: the cap stopped it, and a marker says so.
          const piece = cutAt(next.value, room);
          written += piece.length;
          if (piece !== '') {
            yield piece;
          }
          yield CAPPED_MARKER;
          await this.stopProvider(chunks, run);
          outcome = 'CAPPED';
          return;
        }
        written += next.value.length;
        yield next.value;
      }
      outcome = 'OK';
    } catch (error) {
      // The person stopping the summary is not a failure.
      if (signal.aborted) {
        outcome = 'STOPPED';
        throw error;
      }
      if (error instanceof AiLengthLimitError && !run.wasCut()) {
        outcome = 'CAPPED';
        yield LIMIT_MARKER;
        return;
      }
      if (error instanceof AiDeclinedError && !run.wasCut()) {
        outcome = 'DECLINED';
        yield DECLINED_MARKER;
        return;
      }
      outcome = 'FAILED';
      throw error;
    } finally {
      // Also when the reader stops reading or the request is aborted: the
      // request was made, but the text did not reach its end.
      // The signal only fires when the reader left before the end, so a
      // provider that ends quietly after an abort is still "stopped".
      const stopped = outcome === null || (outcome === 'OK' && signal.aborted);
      run.end();
      await this.close(requestId, stopped ? 'STOPPED' : outcome!, written);
    }
  }

  // Tells the AI service to stop; what it says on the way out does not matter.
  private async stopProvider(
    chunks: AsyncIterator<string>,
    run: RunningSummary,
  ): Promise<void> {
    run.stop();
    try {
      await chunks.return?.();
    } catch {
      // Nothing more to do.
    }
  }

  private async findChat(userId: string, chatId: string): Promise<ChatRow> {
    const chat = await this.prisma.chat.findFirst({
      where: { id: chatId, board: boardsVisibleTo(userId) },
      include: chatWithCard,
    });
    if (!chat) {
      throw new NotFoundException('Chat not found');
    }
    return chat;
  }

  private async requireAiStillOn(
    projectId: string,
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<void> {
    const config = await db.projectAiConfig.findUnique({
      where: { projectId },
      select: { enabled: true },
    });
    if (!config?.enabled) {
      throw new ForbiddenException(AI_IS_OFF);
    }
  }

  private async requireAiOn(chat: ChatRow): Promise<AiProvider> {
    await this.requireAiStillOn(chat.board.projectId);
    if (this.provider === null) {
      throw new ServiceUnavailableException(AI_NOT_SET_UP);
    }
    return this.provider;
  }

  // Every request counts, also one that was too long or gave nothing.
  private countLastHour(db: Prisma.TransactionClient, userId: string) {
    return db.aiRequest.count({
      where: {
        userId,
        createdAt: { gt: new Date(Date.now() - HOUR_MS) },
      },
    });
  }

  private async requireUnderLimit(userId: string): Promise<void> {
    if (
      (await this.countLastHour(this.prisma, userId)) >=
      this.settings.requestsPerHour
    ) {
      throw this.tooManyRequests();
    }
  }

  private tooManyRequests(): HttpException {
    return new HttpException(
      `You’ve reached the limit of ${this.settings.requestsPerHour} AI requests an hour. Try again later.`,
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  // Counts and saves the row together, one person at a time, so two requests
  // at once cannot both slip under the limit. The row says "failed" until the
  // answer has finished, also if the server stops meanwhile.
  private reserve(where: Reservation, inputChars: number): Promise<string> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${where.userId}))`;
      if (
        (await this.countLastHour(tx, where.userId)) >=
        this.settings.requestsPerHour
      ) {
        throw this.tooManyRequests();
      }
      // Refused here, after the wait for the lock: nothing is saved or counted.
      await this.requireAiStillOn(where.projectId, tx);
      return (await this.save(where, inputChars, 'FAILED', tx)).id;
    });
  }

  // Like reserve(): one person at a time. Refused with 429 when the person is
  // already at the hourly limit, and refused when AI has been switched off
  // meanwhile; in both cases no row is saved. A "too long" row counts too.
  private saveTooLong(where: Reservation, inputChars: number) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${where.userId}))`;
      if (
        (await this.countLastHour(tx, where.userId)) >=
        this.settings.requestsPerHour
      ) {
        throw this.tooManyRequests();
      }
      await this.requireAiStillOn(where.projectId, tx);
      return this.save(where, inputChars, 'TOO_LONG', tx);
    });
  }

  private save(
    where: Reservation,
    inputChars: number,
    outcome: Outcome | 'TOO_LONG',
    db: Prisma.TransactionClient = this.prisma,
  ) {
    return db.aiRequest.create({
      data: {
        ...where,
        kind: 'CHAT_SUMMARY',
        provider: this.settings.provider!,
        model: this.settings.model,
        inputChars,
        outputChars: 0,
        outcome,
      },
      select: { id: true },
    });
  }

  private close(
    id: string,
    outcome: Outcome,
    outputChars: number,
  ): Promise<unknown> {
    return this.prisma.aiRequest
      .update({ where: { id }, data: { outcome, outputChars } })
      .catch((error: unknown) =>
        this.log.error(`Could not update the AI request log: ${String(error)}`),
      );
  }

  private discard(id: string): Promise<unknown> {
    return this.prisma.aiRequest
      .delete({ where: { id } })
      .catch((error: unknown) =>
        this.log.error(`Could not delete the AI request log: ${String(error)}`),
      );
  }

  private refusal(error: unknown, signal: AbortSignal): HttpException {
    if (signal.aborted) {
      return new BadGatewayException(new AiUnavailableError().message);
    }
    if (error instanceof AiDeclinedError) {
      return new UnprocessableEntityException(error.message);
    }
    if (!(error instanceof AiUnavailableError)) {
      this.log.warn(`The AI provider failed: ${String(error)}`);
    }
    return new BadGatewayException(new AiUnavailableError().message);
  }

  // The messages from `since` on that were not deleted, oldest first, and
  // whether there are more than fit in `room` characters. Reads from the
  // newest back and stops when it is too much, so a huge chat is not loaded.
  private async loadMessages(
    chatId: string,
    since: string | undefined,
    room: number,
  ): Promise<{ messages: TranscriptMessage[]; truncated: boolean }> {
    const messages: TranscriptMessage[] = [];
    let used = 0;
    let cursor: string | undefined;
    for (;;) {
      const rows = await this.prisma.message.findMany({
        where: {
          chatId,
          deletedAt: null,
          ...(since && { createdAt: { gte: new Date(since) } }),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: BATCH,
        ...(cursor && { cursor: { id: cursor }, skip: 1 }),
        select: {
          id: true,
          createdAt: true,
          body: true,
          author: { select: { displayName: true } },
          files: { select: { name: true }, orderBy: { createdAt: 'asc' } },
        },
      });
      for (const row of rows) {
        const message: TranscriptMessage = {
          createdAt: row.createdAt,
          authorName: row.author?.displayName ?? null,
          body: row.body,
          fileNames: row.files.map((file) => file.name),
        };
        used += messageLine(message).length + 1;
        if (used > room) {
          return { messages: messages.reverse(), truncated: true };
        }
        messages.push(message);
      }
      if (rows.length < BATCH) {
        return { messages: messages.reverse(), truncated: false };
      }
      cursor = rows[rows.length - 1]!.id;
    }
  }
}

function cardDetails(card: NonNullable<ChatRow['card']>): CardDetails {
  return {
    title: card.title,
    columnName: card.column.name,
    description: card.description,
    priority: card.priority,
    dueAt: card.dueAt,
    dueHasTime: card.dueHasTime,
    estimateMinutes: card.estimateMinutes,
    isComplete: card.isComplete,
    labels: card.labels.map((l) => l.label.name),
    assignees: card.assignees.map((a) => a.member.user.displayName),
    checklists: card.checklists.map((list) => ({
      name: list.name,
      items: list.items.map((i) => ({ text: i.text, isDone: i.isDone })),
    })),
  };
}

// At most `max` characters, without splitting a character in two.
function cutAt(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}
