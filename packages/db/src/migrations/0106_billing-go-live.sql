ALTER TYPE "public"."ai_cost_transport" ADD VALUE IF NOT EXISTS 'supabase';--> statement-breakpoint
ALTER TYPE "public"."ai_cost_transport" ADD VALUE IF NOT EXISTS 'cloudflare';--> statement-breakpoint
ALTER TYPE "public"."ai_usage_operation" ADD VALUE IF NOT EXISTS 'backend_hosting' BEFORE 'topup_adjust';--> statement-breakpoint
ALTER TYPE "public"."ai_usage_operation" ADD VALUE IF NOT EXISTS 'app_hosting' BEFORE 'topup_adjust';--> statement-breakpoint
ALTER TABLE "app_backends" ADD COLUMN "compute_billed_through" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app_backends" ADD COLUMN "mau_month" text;--> statement-breakpoint
ALTER TABLE "app_backends" ADD COLUMN "mau_billed" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "app_builds" ADD COLUMN "stored_bytes" integer;--> statement-breakpoint
ALTER TABLE "builder_turns" ADD COLUMN "compute_usd_micros" integer;--> statement-breakpoint
ALTER TABLE "ai_usage_events" ADD COLUMN "live_spend_credits" integer;--> statement-breakpoint
ALTER TABLE "project_cost_caps" ADD COLUMN "app_ai_monthly_cap_credits" integer;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "hosting_unpaid_since" timestamp with time zone;--> statement-breakpoint
-- Hand-written: add the column nullable first, so the stored rows can get their points.
ALTER TABLE "user_trophies" ADD COLUMN "points" integer;--> statement-breakpoint
-- Hand-written: give each stored trophy the points of its rarity in the catalog of this release.
UPDATE "user_trophies" SET "points" = CASE WHEN "trophy_id" IN ('first_project','first_app','first_publish','art_director','time_traveler','explorer','first_lead','ambassador','bug_hunter','spend_spark','spend_apprentice','backer') THEN 10 WHEN "trophy_id" IN ('projects_5','builds_50','marathon','publishes_10','live_3','own_domain','mobile_build','desktop_build','images_25','research_25','open_source','mentor','team_player','steady_4','spend_builder','spend_artisan') THEN 25 WHEN "trophy_id" IN ('projects_25','builds_500','publishes_50','polyglot','leads_100','rainmaker','shaped_wandit','seasoned_12','spend_master','early_adopter') THEN 60 WHEN "trophy_id" IN ('half_year','spend_legend') THEN 150 ELSE 0 END;--> statement-breakpoint
-- Hand-written: every row has points now, so the column becomes NOT NULL like the schema.
ALTER TABLE "user_trophies" ALTER COLUMN "points" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "ai_usage_events_parentEventId_idx" ON "ai_usage_events" USING btree ("parent_event_id") WHERE "ai_usage_events"."parent_event_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "project_cost_caps" ADD CONSTRAINT "project_cost_caps_app_ai_monthly_cap_nonnegative_ck" CHECK ("project_cost_caps"."app_ai_monthly_cap_credits" IS NULL OR "project_cost_caps"."app_ai_monthly_cap_credits" >= 0);--> statement-breakpoint
-- Hand-written: hosting billing starts at the migration. No debit covers the time before it.
UPDATE "app_backends" SET "compute_billed_through" = date_trunc('milliseconds', now()) WHERE "status" = 'active';--> statement-breakpoint
-- Hand-written: rows older than this column have an R2 object. The raw size is the estimate.
UPDATE "app_builds" SET "stored_bytes" = "bytes" WHERE "source_build_id" IS NULL AND "bytes" IS NOT NULL;
