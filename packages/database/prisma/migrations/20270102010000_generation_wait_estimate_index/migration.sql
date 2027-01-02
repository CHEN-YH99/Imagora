CREATE INDEX IF NOT EXISTS "generation_tasks_model_provider_model_name_started_at_idx"
ON "generation_tasks"("model_provider", "model_name", "started_at" DESC);
