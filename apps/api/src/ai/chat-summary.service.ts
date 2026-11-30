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
import { AI_SETTINGS, type AiSettings } from './ai-settings.js';

export const AI_IS_OFF = 'AI is off for this project.';
export const TOO_LONG =
  'This is too long to summarise. Pick a later start date.';
export const NO_MESSAGES = 'There are no messages to summarise in this range.';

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

type Outcome = 'OK' | 'FAILED' | 'DECLINED' | 'STOPPED';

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
      await this.save(
        where,
        instructions.length + (card?.length ?? 0),
        'TOO_LONG',
      );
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
      await this.save(where, inputChars, 'TOO_LONG');
      throw new PayloadTooLargeException(TOO_LONG);
    }

    const requestId = await this.reserve(where, inputChars);
    const chunks = provider
      .summarise({ instructions, transcript, signal })
      [Symbol.asyncIterator]();
    let first: IteratorResult<string>;
    try {
      first = await chunks.next();
    } catch (error) {
      if (signal.aborted) {
        // The person stopped before any text came: not a failure.
        await this.close(requestId, 'STOPPED', 0);
        throw new BadGatewayException(new AiUnavailableError().message);
      }
      const declined = error instanceof AiDeclinedError;
      await this.close(requestId, declined ? 'DECLINED' : 'FAILED', 0);
      throw this.refusal(error);
    }
    return this.relay(requestId, first, chunks, signal);
  }

  private async *relay(
    requestId: string,
    first: IteratorResult<string>,
    chunks: AsyncIterator<string>,
    signal: AbortSignal,
  ): AsyncIterable<string> {
    let written = 0;
    let outcome: Outcome | null = null;
    try {
      for (let next = first; !next.done; next = await chunks.next()) {
        written += next.value.length;
        yield next.value;
      }
      outcome = 'OK';
    } catch (error) {
      // The person stopping the summary is not a failure.
      outcome = signal.aborted
        ? 'STOPPED'
        : error instanceof AiDeclinedError
          ? 'DECLINED'
          : 'FAILED';
      throw error;
    } finally {
      // Also when the reader stops reading or the request is aborted: the
      // request was made, but the text did not reach its end.
      // The signal only fires when the reader left before the end, so a
      // provider that ends quietly after an abort is still "stopped".
      const stopped = outcome === null || (outcome === 'OK' && signal.aborted);
      await this.close(requestId, stopped ? 'STOPPED' : outcome!, written);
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

  private async requireAiOn(chat: ChatRow): Promise<AiProvider> {
    const config = await this.prisma.projectAiConfig.findUnique({
      where: { projectId: chat.board.projectId },
      select: { enabled: true },
    });
    if (!config?.enabled) {
      throw new ForbiddenException(AI_IS_OFF);
    }
    if (this.provider === null) {
      throw new ServiceUnavailableException(AI_NOT_SET_UP);
    }
    return this.provider;
  }

  // Requests that were too long do not count.
  private countLastHour(db: Prisma.TransactionClient, userId: string) {
    return db.aiRequest.count({
      where: {
        userId,
        outcome: { not: 'TOO_LONG' },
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
      return (await this.save(where, inputChars, 'FAILED', tx)).id;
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

  private refusal(error: unknown): HttpException {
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
