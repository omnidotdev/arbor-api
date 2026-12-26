CREATE TABLE "repository_storage_purge" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repository_id" uuid NOT NULL,
	"storage_owner" text NOT NULL,
	"slug" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_attempt_at" timestamp(6) with time zone,
	"created_at" timestamp(6) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "repository_storage_purge_repository_id_index" ON "repository_storage_purge" USING btree ("repository_id");--> statement-breakpoint
CREATE INDEX "repository_storage_purge_last_attempt_at_index" ON "repository_storage_purge" USING btree ("last_attempt_at");--> statement-breakpoint
CREATE VIEW "public"."deleted_organization" AS (select "id" from "organization" where "organization"."deleted_at" is not null);--> statement-breakpoint
ALTER POLICY "repository_select" ON "repository" TO public USING (
  (organization_id is null or organization_id not in (select id from deleted_organization))
  and (
  visibility = 'public'
  or (owner_id = nullif(current_setting('app.user_id', true), '')::uuid and organization_id is null)
  or exists (
    select 1 from repository_collaborator rc
    where rc.repository_id = repository.id and rc.user_id = nullif(current_setting('app.user_id', true), '')::uuid
  )
  or exists (
    select 1 from product_repository_grant prg
    where prg.repository_id = repository.id
      and prg.service_user_id = nullif(current_setting('app.user_id', true), '')::uuid
      and prg.revoked_at is null
  )
  or exists (
    select 1 from organization_member om
    where om.organization_id = repository.organization_id
      and om.user_id = nullif(current_setting('app.user_id', true), '')::uuid
  )
  ));