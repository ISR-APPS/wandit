import { refineServerEnv } from "@wandit/env/server";
import { describe, expect, it, vi } from "vitest";

describe("server env billing guard", () => {
	it("rejects GENERATION_BILLING_MODE=off in production only", () => {
		const production = { addIssue: vi.fn() };
		refineServerEnv(
			{ GENERATION_BILLING_MODE: "off", NODE_ENV: "production" },
			production,
		);
		expect(production.addIssue).toHaveBeenCalledWith(
			expect.objectContaining({
				message:
					"GENERATION_BILLING_MODE=off is not allowed when NODE_ENV=production",
				path: ["GENERATION_BILLING_MODE"],
			}),
		);

		const development = { addIssue: vi.fn() };
		refineServerEnv(
			{ GENERATION_BILLING_MODE: "off", NODE_ENV: "development" },
			development,
		);
		refineServerEnv(
			{ GENERATION_BILLING_MODE: "enforce", NODE_ENV: "production" },
			development,
		);
		expect(development.addIssue).not.toHaveBeenCalled();
	});

	it.each([
		{
			name: "refuses the sandbox host on Railway production",
			values: {
				RAILWAY_ENVIRONMENT_NAME: "production",
				SLICKPAY_PUBLIC_KEY: "key",
				SLICKPAY_ENVIRONMENT: "sandbox",
				SLICKPAY_ACCOUNT_TYPE: "merchant",
			},
			issuePaths: [["SLICKPAY_ENVIRONMENT"]],
		},
		{
			name: "refuses a user key on Railway production",
			values: {
				RAILWAY_ENVIRONMENT_NAME: "production",
				SLICKPAY_PUBLIC_KEY: "key",
				SLICKPAY_ENVIRONMENT: "production",
				SLICKPAY_ACCOUNT_TYPE: "user",
			},
			issuePaths: [["SLICKPAY_ENVIRONMENT"]],
		},
		{
			name: "accepts the sandbox test key on Railway staging",
			values: {
				RAILWAY_ENVIRONMENT_NAME: "staging",
				SLICKPAY_PUBLIC_KEY: "key",
				SLICKPAY_ENVIRONMENT: "sandbox",
				SLICKPAY_ACCOUNT_TYPE: "user",
			},
			issuePaths: [],
		},
		{
			name: "accepts Railway production without a SlickPay key",
			values: {
				RAILWAY_ENVIRONMENT_NAME: "production",
				SLICKPAY_ENVIRONMENT: "sandbox",
				SLICKPAY_ACCOUNT_TYPE: "merchant",
			},
			issuePaths: [],
		},
		{
			name: "accepts the production merchant key on Railway production",
			values: {
				RAILWAY_ENVIRONMENT_NAME: "production",
				SLICKPAY_PUBLIC_KEY: "key",
				SLICKPAY_ENVIRONMENT: "production",
				SLICKPAY_ACCOUNT_TYPE: "merchant",
			},
			issuePaths: [],
		},
	])("SlickPay guard $name", ({ values, issuePaths }) => {
		const ctx = { addIssue: vi.fn<(issue: { path?: string[] }) => void>() };
		refineServerEnv(values, ctx);
		expect(ctx.addIssue.mock.calls.map(([issue]) => issue.path)).toEqual(
			issuePaths,
		);
	});
});
