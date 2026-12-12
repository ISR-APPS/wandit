/**
 * Pure rules of the admin cost check: the cost rule of each operation, the UTC day range, the flags, and the totals.
 * AdminUsageService calls it with the rows of AdminUsageRepository.costCheckRows.
 * It reads the credit prices of @wandit/contracts. It calls no database.
 */
import {
	type AdminCostCheckFlag,
	type AdminCostCheckResponse,
	type AdminCostCheckRow,
	type AdminCostRule,
	CENTI_CREDITS_PER_CREDIT,
	listPriceMarginPct,
	TOPUP_CREDITS_PER_USD,
	vendorCostToCentiCredits,
} from "@wandit/contracts";

import type { AiUsageOperation } from "../../../metering/domain/operation-registry";

// LIMIT: the check shows only the costs that a usage event or an LLM proxy row records.
// R2 storage and operations, code.storage bytes, Resend emails, and the Trigger.dev compute of each task
// other than the builder turn are platform costs that it does not show. The turn drawer shows the turn compute.
// Upgrade: the package of each vendor writes a usage event with its cost.

// The cost rule of each usage operation. The satisfies check stops the build when a new operation has no rule.
const ADMIN_COST_RULE_BY_OPERATION = {
	// The AI anchor prices these from the model tokens or the model price table.
	agent_session: "ai_anchor",
	app_ai_gateway: "ai_anchor",
	chat: "ai_anchor",
	image: "ai_anchor",
	marketing: "ai_anchor",
	page_build: "ai_anchor",
	theme_design: "ai_anchor",
	transcription: "ai_anchor",
	// Founder rule F2: the real vendor cost plus VENDOR_MARKUP_PERCENT.
	app_hosting: "third_party_markup",
	backend_hosting: "third_party_markup",
	mobile_preview: "third_party_markup",
	site_capture: "third_party_markup",
	web_fetch: "third_party_markup",
	web_search: "third_party_markup",
	// Founder rule G3: builds and lead scrapes keep their value price. They only record the vendor cost.
	desktop_build: "fixed_price",
	lead_scrape: "fixed_price",
	mobile_build: "fixed_price",
	// Connector media and its video child can run on the own Higgsfield plan of the user, so the cost does not follow the charge.
	connector: "fixed_price",
	video: "fixed_price",
	// The platform pays these. Founder rule F4 keeps sandbox compute out of scope.
	sandbox: "platform_cost",
	topup_adjust: "platform_cost",
} satisfies Record<AiUsageOperation, AdminCostRule>;

// The SQL row gives the operation as text, so the lookup is by string.
const costRuleByOperation = new Map<string, AdminCostRule>(
	Object.entries(ADMIN_COST_RULE_BY_OPERATION),
);

// Older rows bill the table price, and their gateway cost can be a little higher.
// The cost also counts rows that the settle does not bill, and rounding moves the sum.
// 2 percent hides this noise. A real undercharge is larger.
const COST_RULE_TOLERANCE_PERCENT = 2;

const MS_PER_DAY = 86_400_000;

/** The fields of one (UTC day, operation) group of AdminUsageRepository.costCheckRows, as numbers. */
export type CostCheckDbRow = Omit<
	AdminCostCheckRow,
	"costRule" | "revenueUsdMicros" | "marginPct" | "flags"
>;

/**
 * The range of a cost check: `days` whole UTC days that end with today.
 * `to` is 00:00 UTC of tomorrow and is excluded, so the events of today count.
 */
export function costCheckRange(
	now: Date,
	days: number,
): { from: Date; to: Date } {
	// Date.UTC moves a day overflow into the next month or year.
	const to = new Date(
		Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
	);

	return { from: new Date(to.getTime() - days * MS_PER_DAY), to };
}

/**
 * Adds the cost rule, the list-price revenue, the margin, and the flags to one SQL row.
 * aiUsdMicrosPerCredit is the AI anchor: USD micros of provider cost per whole credit.
 * The rule flags omit the refunded cost. The margin and negative_margin include it, because it is real spend.
 */
export function assembleCostCheckRow(
	row: CostCheckDbRow,
	aiUsdMicrosPerCredit: number,
): AdminCostCheckRow {
	// A DB enum value that this build does not know (deploy skew) gets the rule with the fewest flags.
	const costRule = costRuleByOperation.get(row.operation) ?? "fixed_price";
	const revenueUsdMicros = listPriceRevenueUsdMicros(row.chargedCenti);
	const flags: AdminCostCheckFlag[] = [];

	if (costRule !== "platform_cost" && row.costUsdMicros > revenueUsdMicros) {
		flags.push("negative_margin");
	}
	// The rules refund this work on purpose (G2, X8), so its cost is not part of the charged work. refunded_with_cost reports it.
	const chargedCostUsdMicros = row.costUsdMicros - row.refundedCostUsdMicros;
	if (costRule === "ai_anchor") {
		// Centi-credits that the AI anchor asks for this cost, rounded up like a settle.
		const anchorCenti = Math.ceil(
			(chargedCostUsdMicros * CENTI_CREDITS_PER_CREDIT) / aiUsdMicrosPerCredit,
		);
		// Integer percent math: the charge can be up to COST_RULE_TOLERANCE_PERCENT below the anchor price.
		if (
			row.chargedCenti * (100 + COST_RULE_TOLERANCE_PERCENT) <
			anchorCenti * 100
		) {
			flags.push("below_ai_anchor");
		}
	}
	if (
		costRule === "third_party_markup" &&
		row.chargedCenti < vendorCostToCentiCredits(chargedCostUsdMicros)
	) {
		flags.push("below_markup");
	}
	if (row.refundedCostUsdMicros > 0) {
		flags.push("refunded_with_cost");
	}
	if (costRule !== "platform_cost" && row.unpricedEvents > 0) {
		flags.push("unpriced_events");
	}
	// The project scope has no ledger (null), so it never drifts.
	if (row.ledgerCenti !== null && row.ledgerCenti !== row.chargedCenti) {
		flags.push("ledger_drift");
	}

	return {
		...row,
		costRule,
		revenueUsdMicros,
		marginPct: listPriceMarginPct(row.costUsdMicros, row.chargedCenti),
		flags,
	};
}

/** Sums of all rows of one cost check. marginPct is the margin of the sums, not a mean of the row margins. */
export function costCheckTotals(
	rows: readonly AdminCostCheckRow[],
): AdminCostCheckResponse["totals"] {
	let costUsdMicros = 0;
	let chargedCenti = 0;
	let revenueUsdMicros = 0;
	let flaggedRows = 0;
	for (const row of rows) {
		costUsdMicros += row.costUsdMicros;
		chargedCenti += row.chargedCenti;
		revenueUsdMicros += row.revenueUsdMicros;
		if (row.flags.length > 0) flaggedRows += 1;
	}

	return {
		costUsdMicros,
		chargedCenti,
		revenueUsdMicros,
		marginPct: listPriceMarginPct(costUsdMicros, chargedCenti),
		flaggedRows,
	};
}

// 1 USD (1,000,000 micros) buys TOPUP_CREDITS_PER_USD credits. At 10 credits per USD, 1 centi-credit is 1,000 micros.
function listPriceRevenueUsdMicros(chargedCenti: number): number {
	return Math.round(
		(chargedCenti * 1_000_000) /
			(TOPUP_CREDITS_PER_USD * CENTI_CREDITS_PER_CREDIT),
	);
}
