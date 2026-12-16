CREATE TABLE "product_repository_grant" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repository_id" uuid NOT NULL,
	"service_user_id" uuid NOT NULL,
	"granted_by_id" uuid,
	"ref_patterns" text[] NOT NULL,
	"land_when_checks_pass" boolean DEFAULT false NOT NULL,
	"created_at" timestamp(6) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(6) with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp(6) with time zone
);
--> statement-breakpoint
ALTER TABLE "product_repository_grant" ADD CONSTRAINT "product_repository_grant_repository_id_repository_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repository"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_repository_grant" ADD CONSTRAINT "product_repository_grant_service_user_id_user_id_fk" FOREIGN KEY ("service_user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_repository_grant" ADD CONSTRAINT "product_repository_grant_granted_by_id_user_id_fk" FOREIGN KEY ("granted_by_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "product_repository_grant_repository_id_service_user_id_index" ON "product_repository_grant" USING btree ("repository_id","service_user_id");--> statement-breakpoint
CREATE INDEX "product_repository_grant_service_user_id_index" ON "product_repository_grant" USING btree ("service_user_id");--> statement-breakpoint
ALTER POLICY "repository_select" ON "repository" TO public USING (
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
  ));