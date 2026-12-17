ALTER TABLE "project_cost_caps" ADD COLUMN "app_ai_daily_cap_credits" integer;--> statement-breakpoint
ALTER TABLE "project_cost_caps" ADD CONSTRAINT "project_cost_caps_app_ai_daily_cap_nonnegative_ck" CHECK ("project_cost_caps"."app_ai_daily_cap_credits" IS NULL OR "project_cost_caps"."app_ai_daily_cap_credits" >= 0);
