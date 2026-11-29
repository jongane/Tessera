import { Body, Controller, Get, Param, Put } from '@nestjs/common';
import {
  type ProjectAiChange,
  projectAiChangeSchema,
  type ServerAi,
} from '@tessera/shared';
import { CurrentUser, type SignedInUser } from '../auth/signed-in-user.js';
import { IdParam } from '../common/id-param.js';
import { ZodPipe } from '../common/zod-pipe.js';
import { AiService } from './ai.service.js';

@Controller()
export class AiController {
  constructor(private readonly ai: AiService) {}

  // Whether the server admin has set up AI, for signed-in people only.
  @Get('server/ai')
  serverInfo(): ServerAi {
    return this.ai.serverInfo();
  }

  // Project admins only. Sends the project live signal (live-rules.ts).
  @Put('projects/:projectId/ai')
  change(
    @CurrentUser() user: SignedInUser,
    @Param('projectId', IdParam) projectId: string,
    @Body(new ZodPipe(projectAiChangeSchema)) body: ProjectAiChange,
  ): Promise<{ enabled: boolean }> {
    return this.ai.setEnabled(user.id, projectId, body.enabled);
  }
}
