CREATE TABLE "purged_organization" (
	"idp_organization_id" text PRIMARY KEY NOT NULL,
	"purged_at" timestamp(6) with time zone DEFAULT now() NOT NULL
);
