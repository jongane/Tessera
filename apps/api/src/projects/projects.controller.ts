import {
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import type { Project } from '../generated/prisma/client.js';
import { CurrentUser, type SignedInUser } from '../auth/signed-in-user.js';
import { IdParam } from '../common/id-param.js';
import { ZodPipe } from '../common/zod-pipe.js';
import {
  type NewProjectBody,
  newProjectSchema,
  type ProjectChanges,
  projectChangesSchema,
  type SuggestCodeQuery,
  suggestCodeQuerySchema,
} from '@tessera/shared';
import { AiService } from '../ai/ai.service.js';
import { ProjectsService } from './projects.service.js';

@Controller('projects')
export class ProjectsController {
  constructor(
    private readonly projects: ProjectsService,
    private readonly ai: AiService,
  ) {}

  // The projects the signed-in person is a member of, by name.
  @Get()
  async list(@CurrentUser() user: SignedInUser): Promise<ProjectView[]> {
    const projects = await this.projects.listProjectsForUser(user.id);
    const on = await this.ai.enabledAmong(projects.map((p) => p.id));
    return projects.map((p) => ({ ...p, aiEnabled: on.has(p.id) }));
  }

  // The person who creates a project becomes its admin.
  @Post()
  async create(
    @CurrentUser() user: SignedInUser,
    @Body(new ZodPipe(newProjectSchema)) body: NewProjectBody,
  ): Promise<ProjectView> {
    return {
      ...(await this.projects.createProject(user.id, body)),
      aiEnabled: false,
    };
  }

  // For the "new project" form: the first free code made from a name.
  @Get('suggest-code')
  async suggestCode(
    @Query(new ZodPipe(suggestCodeQuerySchema)) query: SuggestCodeQuery,
  ): Promise<{ code: string }> {
    return { code: await this.projects.suggestCode(query.name) };
  }

  // Old codes work too.
  @Get('by-code/:code')
  async findByCode(
    @CurrentUser() user: SignedInUser,
    @Param('code') code: string,
  ): Promise<ProjectView> {
    return this.withAi(
      found(await this.projects.findProjectByCodeForUser(code, user.id)),
    );
  }

  @Get(':projectId')
  async find(
    @CurrentUser() user: SignedInUser,
    @Param('projectId', IdParam) projectId: string,
  ): Promise<ProjectView> {
    return this.withAi(
      found(await this.projects.findProjectForUser(projectId, user.id)),
    );
  }

  // Admins only. The time zone is checked before anything is changed.
  @Patch(':projectId')
  async change(
    @CurrentUser() user: SignedInUser,
    @Param('projectId', IdParam) projectId: string,
    @Body(new ZodPipe(projectChangesSchema)) body: ProjectChanges,
  ): Promise<ProjectView> {
    if (body.timeZone !== undefined) {
      await this.projects.setTimeZone(user.id, projectId, body.timeZone);
    }
    if (body.code !== undefined) {
      await this.projects.changeProjectCode(user.id, projectId, body.code);
    }
    if (body.relationColours !== undefined) {
      await this.projects.setRelationColours(
        user.id,
        projectId,
        body.relationColours,
      );
    }
    return this.withAi(
      found(await this.projects.findProjectForUser(projectId, user.id)),
    );
  }

  private async withAi(project: Project): Promise<ProjectView> {
    return { ...project, aiEnabled: await this.ai.isEnabled(project.id) };
  }
}

// A project as the API sends it (the Project type in @tessera/shared).
type ProjectView = Project & { aiEnabled: boolean };

function found(project: Project | null): Project {
  if (!project) {
    throw new NotFoundException('Project not found');
  }
  return project;
}
