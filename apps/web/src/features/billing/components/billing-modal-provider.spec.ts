// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { fallbackDictionary, I18nProvider } from "@wandit/internationalization";
import { type ComponentProps, createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { publicSettingsQuery } from "@/features/settings";
import { billingKeys } from "../api/billing.queries";
import { canBuyForPayer } from "./billing-modal-provider";
import { TopupDialog } from "./topup-dialog";

vi.mock("@/features/auth", () => ({
	useAuthModal: () => ({ open: vi.fn() }),
	useSession: () => ({ data: null }),
}));

vi.mock("@/features/workspaces/lib/workspace-provider", () => ({
	useWorkspace: () => ({ actorCanManageBilling: true, isPersonal: true }),
}));

vi.mock("../lib/billing-error-dispatch", () => ({
	subscribeToBillingErrors: () => () => undefined,
}));

vi.mock(
	"@/features/workspaces/components/workspace-billing-notice-dialog",
	async () => {
		const { createElement } = await import("react");

		return {
			WorkspaceBillingNoticeDialog: () => createElement("div"),
		};
	},
);

afterEach(cleanup);

it("keeps the price and contact details when the buyer switches methods above the amount", () => {
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false } },
	});
	client.setQueryData([...publicSettingsQuery.queryKey], {
		topupsEnabled: true,
		manualPaymentsEnabled: false,
	});
	client.setQueryData(billingKeys.localPricing(), { dzdPerUsdRate: 250 });
	client.setQueryData(billingKeys.wallet(), {
		topup: {
			enabled: true,
			minAmountUsd: 10,
			maxAmountUsd: 1000,
			presetAmountsUsd: [20, 40],
		},
	});
	const language: ComponentProps<typeof I18nProvider> = {
		locale: "en",
		dictionary: fallbackDictionary,
		setLocale: () => {},
		children: createElement(TopupDialog, {
			open: true,
			onOpenChange: vi.fn(),
			surface: "marketing_pricing",
		}),
	};
	render(
		createElement(
			QueryClientProvider,
			{ client },
			createElement(I18nProvider, language),
		),
	);
	const visa = screen.getByRole("radio", { name: /Visa card/ });
	const cib = screen.getByRole("radio", { name: /CIB/ });
	const amount = screen.getByRole("textbox", { name: "Amount in US dollars" });
	expect(
		cib.compareDocumentPosition(amount) & Node.DOCUMENT_POSITION_FOLLOWING,
	).toBeTruthy();
	fireEvent.change(amount, { target: { value: "43" } });
	fireEvent.click(cib);
	fireEvent.change(screen.getByRole("textbox", { name: "Full name" }), {
		target: { value: "Leila Amari" },
	});
	fireEvent.click(visa);
	expect(screen.queryByRole("textbox", { name: "Full name" })).toBeNull();
	expect(screen.getByRole("button", { name: /Pay \$43/ })).toBeTruthy();
	fireEvent.click(cib);
	expect(screen.getByDisplayValue("Leila Amari")).toBeTruthy();
	expect(
		screen.getByRole("button", { name: /Pay 10\s?750\sDZD/ }),
	).toBeTruthy();
});

describe("canBuyForPayer", () => {
	const ownPool = {
		kind: "user",
		isActor: true,
		organizationId: null,
	} as const;
	const otherPersonalPool = {
		kind: "user",
		isActor: false,
		organizationId: null,
	} as const;
	const teamPool = {
		kind: "org",
		isActor: false,
		organizationId: "org-1",
	} as const;

	it.each([
		// Older API: the old rule on the active workspace.
		{
			payer: undefined,
			active: "org-1",
			isPersonal: false,
			billing: true,
			expected: true,
		},
		{
			payer: undefined,
			active: "org-1",
			isPersonal: false,
			billing: false,
			expected: false,
		},
		{
			payer: ownPool,
			active: "personal",
			isPersonal: true,
			billing: true,
			expected: true,
		},
		// A turn of a shared project spent another user's pool.
		{
			payer: otherPersonalPool,
			active: "personal",
			isPersonal: true,
			billing: true,
			expected: false,
		},
		// The own pool paid, but a purchase now credits the active team.
		{
			payer: ownPool,
			active: "org-1",
			isPersonal: false,
			billing: true,
			expected: false,
		},
		{
			payer: teamPool,
			active: "org-1",
			isPersonal: false,
			billing: true,
			expected: true,
		},
		{
			payer: teamPool,
			active: "org-1",
			isPersonal: false,
			billing: false,
			expected: false,
		},
		// A team project opened from the personal workspace.
		{
			payer: teamPool,
			active: "personal",
			isPersonal: true,
			billing: true,
			expected: false,
		},
	])("payer $payer.kind in $active, billing $billing: $expected", (row) => {
		expect(
			canBuyForPayer({
				payer: row.payer,
				activeWorkspaceId: row.active,
				isPersonal: row.isPersonal,
				actorCanManageBilling: row.billing,
			}),
		).toBe(row.expected);
	});
});
