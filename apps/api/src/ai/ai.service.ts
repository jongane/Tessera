import { ConflictException, Inject, Injectable } from '@nestjs/common';
import type { ServerAi } from '@tessera/shared';
import { PrismaService } from '../prisma/prisma.service.js';
import { requireAdmin } from '../projects/project-access.js';
import { RunningSummaries } from './running-summaries.js';
import { AI_SETTINGS, type AiSettings } from './ai-settings.js';

export const AI_NOT_SET_UP = 'Your server admin hasn’t set up AI yet.';

// Whether AI is set up on the server, and whether it is on for a project.
@Injectable()
export class AiService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(AI_SETTINGS) private readonly settings: AiSettings,
    private readonly running: RunningSummaries,
  ) {}

  // Only the kind of provider, never the key or the address.
  serverInfo(): ServerAi {
    switch (this.settings.provider) {
      case 'anthropic':
        return { available: true, provider: 'Claude (Anthropic)' };
      case 'openai-compatible':
        return { available: true, provider: 'Local model' };
      default:
        return { available: false, provider: null };
    }
  }

  async isEnabled(projectId: string): Promise<boolean> {
    const config = await this.prisma.projectAiConfig.findUnique({
      where: { projectId },
      select: { enabled: true },
    });
    return config?.enabled ?? false;
  }

  // The ones among `projectIds` that have AI on.
  async enabledAmong(projectIds: string[]): Promise<Set<string>> {
    const rows = await this.prisma.projectAiConfig.findMany({
      where: { projectId: { in: projectIds }, enabled: true },
      select: { projectId: true },
    });
    return new Set(rows.map((row) => row.projectId));
  }

  // Only a project admin switches AI. It cannot be switched on when the
  // server has none set up.
  async setEnabled(
    userId: string,
    projectId: string,
    enabled: boolean,
  ): Promise<{ enabled: boolean }> {
    await requireAdmin(this.prisma, userId, projectId, 'change AI settings');
    if (enabled && this.settings.provider === null) {
      throw new ConflictException(AI_NOT_SET_UP);
    }
    const on = enabled
      ? { enabled, enabledById: userId, enabledAt: new Date() }
      : { enabled };
    await this.prisma.projectAiConfig.upsert({
      where: { projectId },
      create: { projectId, ...on },
      update: on,
    });
    if (!enabled) {
      this.running.cutAll(projectId);
    }
    return { enabled };
  }
}
