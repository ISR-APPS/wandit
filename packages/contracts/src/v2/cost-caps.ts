/**
 * Cost-cap contract for V2 app projects (`/api/v2/projects/:id/cost-caps`).
 * The route reads and writes the `project_cost_caps` row of the project.
 * Owners use it to bound builder-turn spend and the monthly spend of the
 * app AI gateway. A null field means the default applies.
 */
import { z } from "zod";

/** Largest value of a Postgres `integer` column. A bigger cap fails the insert with a 500. */
const POSTGRES_INTEGER_MAX = 2_147_483_647;

/**
 * 10_000 cc = 100 credits. ESTIMATE of the founder default. The budget of one
 * project for the AI calls of its app in one UTC month, when the owner set no value.
 */
export const APP_AI_DEFAULT_MONTHLY_CAP_CREDITS = 10_000;

/**
 * The caps of one project, in centi-credits (1 credit = 100 cc).
 * A null monthly cap or daily AI cap means no limit; a null turn cap or monthly AI cap uses the default.
 */
export const projectCostCapsSchema = z.object({
	// Monthly spend cap in centi-credits; null means no monthly limit.
	monthlyCapCredits: z.int().positive().max(POSTGRES_INTEGER_MAX).nullable(),
	// Single-turn spend cap in centi-credits; null uses the plan default.
	// The 1_000_000 cc max equals DEFAULT_PER_TURN_CAP_CREDITS in the server `turn-caps.ts`.
	// The GET route answers that default, so a lower max fails the client parse.
	perTurnCapCredits: z.int().positive().max(1_000_000).nullable(),
	// Monthly budget of the app AI gateway in centi-credits; null uses APP_AI_DEFAULT_MONTHLY_CAP_CREDITS.
	appAiMonthlyCapCredits: z
		.int()
		.positive()
		.max(POSTGRES_INTEGER_MAX)
		.nullable(),
	// Daily budget of the app AI gateway in centi-credits; null means no daily limit.
	appAiDailyCapCredits: z.int().positive().max(POSTGRES_INTEGER_MAX).nullable(),
});

/** The `project_cost_caps` row the GET route answers. */
export type ProjectCostCaps = z.infer<typeof projectCostCapsSchema>;

/**
 * Body of `PUT /api/v2/projects/:id/cost-caps`. `appAiDailyCapCredits`
 * defaults to null so an older client omitting it still validates cleanly.
 */
export const updateProjectCostCapsRequestSchema = projectCostCapsSchema.extend({
	appAiDailyCapCredits: z
		.int()
		.positive()
		.max(POSTGRES_INTEGER_MAX)
		.nullable()
		.default(null),
});

/** The body the PUT route stores in `project_cost_caps`. */
export type UpdateProjectCostCapsRequest = z.infer<
	typeof updateProjectCostCapsRequestSchema
>;
