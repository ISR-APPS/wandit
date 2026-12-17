CREATE TYPE "public"."app_backend_pause_reason" AS ENUM('idle', 'no_credits');--> statement-breakpoint
ALTER TABLE "app_backends" ADD COLUMN "pause_reason" "app_backend_pause_reason";--> statement-breakpoint
-- Backfill: a backend that is paused, waking, or failed now gets the reason of its last pause audit row.
-- The sweeps wrote `idle_unpublished` and `idle` for an idle pause. The stop of an `error` row writes a
-- null reason, so the subquery skips it. A row with no such audit row stays null.
UPDATE "app_backends" AS "backend"
SET "pause_reason" = CASE "last_pause"."reason" WHEN 'no_credits' THEN 'no_credits'::"app_backend_pause_reason" ELSE 'idle'::"app_backend_pause_reason" END
FROM (
	SELECT DISTINCT ON ("target_id") "target_id", "metadata" ->> 'reason' AS "reason"
	FROM "audit_events"
	WHERE "action" = 'backend.paused'
		AND "target_type" = 'app_backend'
		AND "metadata" ->> 'reason' IN ('no_credits', 'idle', 'idle_unpublished')
	ORDER BY "target_id", "created_at" DESC
) AS "last_pause"
WHERE "last_pause"."target_id" = "backend"."id"::text
	AND "backend"."status" IN ('paused', 'restoring', 'error');
