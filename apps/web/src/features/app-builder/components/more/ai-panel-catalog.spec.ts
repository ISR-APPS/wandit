import { APP_AI_MEDIA_MODELS, APP_AI_MODELS } from "@wandit/contracts";
import { describe, expect, it } from "vitest";
import { AI_MODELS, buildDailyUsageSeries } from "./ai-panel-catalog";

describe("AI model catalog", () => {
	it("gives every gateway model a readable name without its route", () => {
		for (const id of [
			...APP_AI_MODELS,
			...Object.values(APP_AI_MEDIA_MODELS).flat(),
		]) {
			const { label, provider } = AI_MODELS[id];
			expect(label.trim()).not.toBe("");
			expect(label).not.toContain("/");
			expect(label).not.toBe(id.split("/")[1]);
			expect(provider.trim()).not.toBe("");
		}
	});
});

describe("buildDailyUsageSeries", () => {
	it.each([
		[7, "2025-12-28"],
		[30, "2025-12-05"],
	] as const)("fills %i UTC dates across New Year and excludes older calls", (days, start) => {
		const first = { date: start, credits: 145, requests: 2 };
		const last = { date: "2026-01-03", credits: 20, requests: 1 };
		const series = buildDailyUsageSeries(
			[last, { date: "2025-12-04", credits: 88, requests: 1 }, first],
			days,
			new Date("2026-01-02T19:10:00-05:00"),
		);
		expect(series).toHaveLength(days);
		expect(series[0]).toEqual(first);
		expect(series.slice(-4)).toEqual([
			{ date: "2025-12-31", credits: 0, requests: 0 },
			{ date: "2026-01-01", credits: 0, requests: 0 },
			{ date: "2026-01-02", credits: 0, requests: 0 },
			last,
		]);
	});
});
