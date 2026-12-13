/**
 * Read queries of the admin settings page and their cache keys.
 * The settings page, its cards, and the settings mutations use them. They call settings.services.ts.
 */
import { useQuery } from "@tanstack/react-query";

import {
	getProductSettings,
	listUnsettledBillingWebhooks,
} from "./settings.services";

export const settingsKeys = {
	all: ["admin-settings"] as const,
	detail: () => [...settingsKeys.all, "detail"] as const,
	unsettledWebhooks: () => [...settingsKeys.all, "unsettled-webhooks"] as const,
};

export function useProductSettingsQuery() {
	return useQuery({
		queryKey: settingsKeys.detail(),
		queryFn: getProductSettings,
	});
}

/** The Stripe webhook events that are not processed. The Billing ops card lists them. */
export function useUnsettledBillingWebhooksQuery() {
	return useQuery({
		queryKey: settingsKeys.unsettledWebhooks(),
		queryFn: listUnsettledBillingWebhooks,
	});
}
