CREATE TABLE "conversations" (
  "id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  "archived_at" TIMESTAMP(3),
  CONSTRAINT "conversations_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "generation_tasks"
  ADD COLUMN "conversation_id" TEXT,
  ADD COLUMN "user_prompt" TEXT,
  ADD COLUMN "parent_task_id" TEXT,
  ADD COLUMN "retry_of_task_id" TEXT;

ALTER TABLE "generation_tasks" ADD CONSTRAINT "generation_tasks_conversation_id_fkey"
  FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "conversations" ADD CONSTRAINT "conversations_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE INDEX "conversations_user_id_archived_at_updated_at_id_idx"
  ON "conversations"("user_id", "archived_at", "updated_at" DESC, "id" DESC);
CREATE INDEX "generation_tasks_conversation_id_created_at_id_idx"
  ON "generation_tasks"("conversation_id", "created_at" DESC, "id" DESC);
