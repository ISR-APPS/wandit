// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
} from "@testing-library/react";
import type { ProjectSecretSummary, TurnSecretAnswer } from "@wandit/contracts";
import { fallbackDictionary, I18nProvider } from "@wandit/internationalization";
import { TooltipProvider } from "@wandit/ui/components/tooltip";
import { type ComponentProps, createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { cloudKeys } from "../../../api/cloud.queries";
import { SecretRequestTray } from "./secret-request-tray";

const PROJECT_ID = "00000000-0000-4000-8000-000000000042";

function renderTray(options: {
	existingSecrets?: ProjectSecretSummary[];
	putSecret?: (
		projectId: string,
		name: string,
		body: { value: string },
	) => Promise<void>;
	onAnswer?: (input: {
		message: string;
		secretAnswer: TurnSecretAnswer;
	}) => Promise<boolean>;
	onOpenSecrets?: () => void;
}) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	queryClient.setQueryData(
		cloudKeys.secrets(PROJECT_ID),
		options.existingSecrets ?? [],
	);
	const putSecret = options.putSecret ?? vi.fn(async () => undefined);
	const onAnswer = options.onAnswer ?? vi.fn(async () => true);

	const tooltipProps: ComponentProps<typeof TooltipProvider> = {
		children: createElement(SecretRequestTray, {
			isDisabled: false,
			onAnswer,
			onOpenSecrets: options.onOpenSecrets,
			projectId: PROJECT_ID,
			putSecret,
			request: {
				isAnswered: false,
				isOpen: true,
				secrets: [
					{
						helper: "Copy from your dashboard",
						label: "Resend key",
						name: "RESEND_API_KEY",
					},
				],
				toolCallId: "call-secret-1",
			},
		}),
	};
	const providerProps: ComponentProps<typeof I18nProvider> = {
		children: createElement(TooltipProvider, tooltipProps),
		dictionary: fallbackDictionary,
		locale: "en",
		setLocale: () => {},
	};
	const result = render(
		createElement(
			QueryClientProvider,
			{ client: queryClient },
			createElement(I18nProvider, providerProps),
		),
	);
	return { onAnswer, putSecret, queryClient, ...result };
}

describe("SecretRequestTray", () => {
	afterEach(() => {
		cleanup();
	});

	it("encrypts via putSecret, invalidates Cloud secrets, clears input, and resumes with names only", async () => {
		const { onAnswer, putSecret, queryClient } = renderTray({});
		expect(screen.getByText("Add secret")).toBeTruthy();

		const input = screen.getByLabelText("RESEND_API_KEY");
		if (!(input instanceof HTMLInputElement)) {
			throw new Error("expected an input element");
		}
		expect(input.type).toBe("password");

		// Eye toggle reveals and masks the secret value.
		fireEvent.click(screen.getByRole("button", { name: "Show value" }));
		expect(input.type).toBe("text");
		fireEvent.click(screen.getByRole("button", { name: "Hide value" }));
		expect(input.type).toBe("password");

		fireEvent.change(input, { target: { value: "re_live_super_secret_123" } });
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Submit" }));
		});

		expect(putSecret).toHaveBeenCalledWith(PROJECT_ID, "RESEND_API_KEY", {
			value: "re_live_super_secret_123",
		});
		expect(
			queryClient.getQueryState(cloudKeys.secrets(PROJECT_ID))?.isInvalidated,
		).toBe(true);
		// Security: plaintext value clears immediately and never enters chat or turn payload.
		expect(input.value).toBe("");
		expect(onAnswer).toHaveBeenCalledWith({
			message: "Saved secret: RESEND_API_KEY",
			secretAnswer: {
				saved: ["RESEND_API_KEY"],
				skipped: [],
				toolCallId: "call-secret-1",
			},
		});
		expect(JSON.stringify(vi.mocked(onAnswer).mock.calls)).not.toContain(
			"re_live_super_secret_123",
		);
	});

	it("shows Update secret when the key already exists and supports Skip without saving", async () => {
		const { onAnswer, putSecret } = renderTray({
			existingSecrets: [
				{
					createdAt: "2026-12-15T12:00:00.000Z",
					kind: "user",
					name: "RESEND_API_KEY",
					updatedAt: "2026-12-15T12:00:00.000Z",
				},
			],
		});

		expect(screen.getByText("Update secret")).toBeTruthy();
		expect(screen.getByText("Saved")).toBeTruthy();

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Skip" }));
		});

		expect(putSecret).not.toHaveBeenCalled();
		expect(onAnswer).toHaveBeenCalledWith({
			message: "Skipped secret setup: RESEND_API_KEY",
			secretAnswer: {
				saved: [],
				skipped: ["RESEND_API_KEY"],
				toolCallId: "call-secret-1",
			},
		});
	});
});
