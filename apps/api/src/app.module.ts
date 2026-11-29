import { Module } from '@nestjs/common';
import { ActivityModule } from './activity/activity.module.js';
import { AiModule } from './ai/ai.module.js';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { AuthModule } from './auth/auth.module.js';
import { BoardsModule } from './boards/boards.module.js';
import { CardsModule } from './cards/cards.module.js';
import { ChatsModule } from './chats/chats.module.js';
import { ChecklistsModule } from './checklists/checklists.module.js';
import { FilesModule } from './files/files.module.js';
import { LabelsModule } from './labels/labels.module.js';
import { LiveModule } from './live/live.module.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { ProjectsModule } from './projects/projects.module.js';
import { StorageModule } from './storage/storage.module.js';
import { TimeModule } from './time/time.module.js';
import { webAppModules } from './web-app.module.js';

@Module({
  imports: [
    PrismaModule,
    StorageModule,
    AuthModule,
    ProjectsModule,
    AiModule,
    ActivityModule,
    BoardsModule,
    CardsModule,
    ChecklistsModule,
    LabelsModule,
    ChatsModule,
    TimeModule,
    FilesModule,
    LiveModule,
    ...webAppModules(),
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
