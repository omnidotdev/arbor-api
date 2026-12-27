CREATE TABLE "repository_storage_task" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repository_id" uuid NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_attempt_at" timestamp(6) with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp(6) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "repository_storage_task_repositoryId_unique" UNIQUE("repository_id")
);
--> statement-breakpoint
CREATE INDEX "repository_storage_task_last_attempt_at_index" ON "repository_storage_task" USING btree ("last_attempt_at");