-- CreateEnum
CREATE TYPE "ai_request_kind" AS ENUM ('chat_summary', 'project_question');

-- CreateEnum
CREATE TYPE "ai_request_outcome" AS ENUM ('ok', 'failed', 'declined', 'too_long');

-- AlterTable
ALTER TABLE "messages" ADD COLUMN     "is_ai_summary" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "project_ai_configs" (
    "project_id" UUID NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "enabled_by_id" UUID,
    "enabled_at" TIMESTAMPTZ(3),

    CONSTRAINT "project_ai_configs_pkey" PRIMARY KEY ("project_id")
);

-- CreateTable
CREATE TABLE "ai_requests" (
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "chat_id" UUID,
    "user_id" UUID,
    "kind" "ai_request_kind" NOT NULL,
    "provider" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "input_chars" INTEGER NOT NULL,
    "output_chars" INTEGER NOT NULL,
    "outcome" "ai_request_outcome" NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ai_requests_user_id_created_at_idx" ON "ai_requests"("user_id", "created_at");

-- AddForeignKey
ALTER TABLE "project_ai_configs" ADD CONSTRAINT "project_ai_configs_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_ai_configs" ADD CONSTRAINT "project_ai_configs_enabled_by_id_fkey" FOREIGN KEY ("enabled_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_requests" ADD CONSTRAINT "ai_requests_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_requests" ADD CONSTRAINT "ai_requests_chat_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "chats"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_requests" ADD CONSTRAINT "ai_requests_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
