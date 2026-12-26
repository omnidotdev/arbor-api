CREATE TABLE "repository_storage_task" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repository_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"storage_owner" text NOT NULL,
	"slug" text NOT NULL,
	"target_owner" text,
	"previous_target_owner" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_attempt_at" timestamp(6) with time zone,
	"created_at" timestamp(6) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "repository_storage_task_repository_id_kind_index" ON "repository_storage_task" USING btree ("repository_id","kind");--> statement-breakpoint
CREATE INDEX "repository_storage_task_last_attempt_at_index" ON "repository_storage_task" USING btree ("last_attempt_at");