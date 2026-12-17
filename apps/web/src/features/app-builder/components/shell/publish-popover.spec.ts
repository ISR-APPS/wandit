// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
	type AppBuild,
	type AppDeployment,
	type AppPublishStatus,
	type ListMobileBuildsResponse,
	type MobileBuild,
	type MobileBuildStatus,
	type PublishGateFinding,
	projectPromptMaxLength,
} from "@wandit/contracts";
import { fallbackDictionary } from "@wandit/internationalization";
import { I18nProvider } from "@wandit/internationalization/react";
import { TooltipProvider } from "@wandit/ui/components/tooltip";
import { type ComponentProps, createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { domainKeys } from "@/features/domains";
import { WorkspaceProvider } from "@/features/workspaces";
import { ApiClientError } from "@/lib/api-client";

// Third-party modules stubbed so PublishPopover renders outside RouterProvider and live auth fetches.
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("better-auth/react", () => ({
	createAuthClient: () => ({
		useSession: () => ({ data: null, isPending: false }),
	}),
}));

import type { AppProject } from "../../api/dto";
import { mobileBuildsKeys } from "../../api/mobile-builds.queries";
import { appPublishKeys } from "../../api/publish.queries";
import type { AndroidBuildCardProps } from "./android-build-card";
import {
	PublishMobileTargets,
	PublishPopover,
	PublishWebTargets,
} from "./publish-popover";

function withI18n(children: ReactNode) {
	const providerProps: ComponentProps<typeof I18nProvider> = {
		locale: "en",
		dictionary: fallbackDictionary,
		setLocale: () => {},
		children,
	};
	return createElement(I18nProvider, providerProps);
}

function renderWithI18n(children: ReactNode) {
	return render(withI18n(children));
}

const APK_URL = "https://expo.dev/artifacts/eas/abc123.apk";

/** One Android build of `status`. A finished build has an APK URL, a failed one an error code. */
function build(status: MobileBuildStatus): MobileBuild {
	return {
		id: crypto.randomUUID(),
		projectId: "project-1",
		platform: "android",
		kind: "apk",
		status,
		commitSha: "d".repeat(40),
		artifactUrl: status === "finished" ? APK_URL : null,
		errorCode: status === "failed" ? "plugin_not_allowed" : null,
		createdAt: "2026-09-26T10:00:00.000Z",
		completedAt: null,
	};
}

/** Card props with no build and no-op actions. A case overrides what it checks. */
function androidProps(
	overrides: Partial<AndroidBuildCardProps> = {},
): AndroidBuildCardProps {
	return {
		builds: [],
		isStarting: false,
		isCanceling: false,
		onBuild: () => {},
		onCancel: () => {},
		...overrides,
	};
}

const MOBILE_PROJECT: AppProject = {
	id: "project-1",
	name: "Nadi Fitness",
	kind: "mobile",
	languages: ["en"],
	templateVersion: "1.0.0",
	engine: "v2_app",
	versionNumber: 0,
	unpublishedChanges: 0,
	hasCodeChanges: true,
	starterTemplateId: null,
};

const WEB_PROJECT: AppProject = {
	...MOBILE_PROJECT,
	id: "project-2",
	name: "Booking App",
	kind: "web",
	versionNumber: 5,
	unpublishedChanges: 2,
};

/**
 * An empty cache. The infinite stale time and `retryOnMount: false` keep
 * every seeded query from a fetch, a failed one too.
 */
function mobileClient(): QueryClient {
	return new QueryClient({
		defaultOptions: {
			queries: {
				retry: false,
				retryOnMount: false,
				staleTime: Number.POSITIVE_INFINITY,
			},
		},
	});
}

const LIVE_URL = "https://booking-app.wandit.app";

/** One publish attempt of `status`. A failed one has an error code. */
function appBuild(status: AppBuild["status"]): AppBuild {
	return {
		id: crypto.randomUUID(),
		projectId: WEB_PROJECT.id,
		status,
		commitSha: "e".repeat(40),
		sourceBuildId: null,
		errorCode: status === "failed" ? "build_failed" : null,
		createdAt: "2026-10-01T10:00:00.000Z",
		completedAt: null,
		gateFindings: [],
		gateOverride: false,
	};
}

/** A block finding of the anonymous RLS probe: a visitor can read `relation`. Overridable. */
function rlsFinding(relation: string): PublishGateFinding {
	return {
		kind: "rls_probe",
		severity: "block",
		relation,
		reason: "rows_returned",
	};
}

/** One app deployment of `status` on the commit `sha`. */
function deployment(
	status: AppDeployment["status"],
	sha: string,
): AppDeployment {
	return {
		id: crypto.randomUUID(),
		status,
		slug: "booking-app",
		commitSha: sha,
		buildId: crypto.randomUUID(),
		createdAt: "2026-09-30T10:00:00.000Z",
	};
}

/** The status of an app that is live on `LIVE_URL`, with `overrides` on top. */
function liveStatus(
	overrides: Partial<AppPublishStatus> = {},
): AppPublishStatus {
	return {
		live: {
			deploymentId: crypto.randomUUID(),
			url: LIVE_URL,
			slug: "booking-app",
			commitSha: "e".repeat(40),
			publishedAt: "2026-10-01T10:00:00.000Z",
		},
		latestBuild: appBuild("published"),
		history: [],
		suspension: null,
		gateOverrideAllowed: false,
		suggestedSlug: "booking-app",
		sitesDomain: "wandit.app",
		...overrides,
	};
}

/** Web target props with the status of a live app and no-op actions. A case overrides what it checks. */
function webProps(
	overrides: Partial<ComponentProps<typeof PublishWebTargets>> = {},
): ComponentProps<typeof PublishWebTargets> {
	return {
		status: liveStatus(),
		customDomains: [],
		draftSlug: null,
		slugAvailability: undefined,
		slugCheckError: null,
		isCheckingSlug: false,
		isSlugSaving: false,
		isPublishPending: false,
		isUnpublishPending: false,
		canAskFix: true,
		onAskFix: () => {},
		onSlugInputChange: () => {},
		onConfirmDraftSlug: () => {},
		onSaveSlug: () => {},
		onPublish: () => {},
		onRollback: () => {},
		onOverride: () => {},
		onUnpublish: () => {},
		onAddDomain: () => {},
		onConnectDomain: () => {},
		...overrides,
	};
}

/** Renders the popover of the mobile project with `builds` in the cache and opens it. */
function openMobilePopover(builds: MobileBuild[]) {
	const queryClient = mobileClient();
	queryClient.setQueryData(mobileBuildsKeys.list(MOBILE_PROJECT.id), {
		items: builds,
		nextCursor: null,
	} satisfies ListMobileBuildsResponse);
	renderOpenPopover(queryClient);
}

/** Renders the popover of `project` on `queryClient` and opens it. The trigger has a tooltip, so it needs the provider. */
function renderOpenPopover(
	queryClient: QueryClient,
	project: AppProject = MOBILE_PROJECT,
) {
	renderWithI18n(
		createElement(
			QueryClientProvider,
			{ client: queryClient },
			createElement(
				WorkspaceProvider,
				null,
				createElement(
					TooltipProvider,
					null,
					createElement(PublishPopover, {
						project,
						canAskFix: true,
						onAskFix: () => {},
					}),
				),
			),
		),
	);
	fireEvent.click(screen.getByRole("button", { name: "Publish" }));
}

afterEach(cleanup);

describe("PublishWebTargets", () => {
	it("shows Live, the host, Update, the live link, and Unpublish for a live app", () => {
		const onPublish = vi.fn();
		const onUnpublish = vi.fn();
		renderWithI18n(
			createElement(PublishWebTargets, webProps({ onPublish, onUnpublish })),
		);
		expect(screen.getByText("Live")).toBeTruthy();
		expect(
			screen.getByRole("button", { name: "booking-app.wandit.app" }),
		).toBeTruthy();
		expect(screen.getByText("No security findings")).toBeTruthy();
		expect(
			screen
				.getByRole("link", { name: "Open the live app" })
				.getAttribute("href"),
		).toBe(LIVE_URL);

		fireEvent.click(screen.getByRole("button", { name: "Update" }));
		fireEvent.click(screen.getByRole("button", { name: "Unpublish" }));
		expect(onPublish).toHaveBeenCalledOnce();
		expect(onUnpublish).toHaveBeenCalledOnce();
	});

	it("shows Not published and Publish before the first publish", () => {
		renderWithI18n(
			createElement(
				PublishWebTargets,
				webProps({
					status: liveStatus({ live: null, latestBuild: null }),
				}),
			),
		);
		expect(screen.getByText("Not published")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Publish" })).toBeTruthy();
		expect(screen.queryByText("Live")).toBeNull();
		expect(screen.queryByRole("button", { name: "Unpublish" })).toBeNull();
	});

	it("shows the running step and disables every action while a publish runs", () => {
		renderWithI18n(
			createElement(
				PublishWebTargets,
				webProps({
					status: liveStatus({
						latestBuild: appBuild("building"),
						history: [deployment("superseded", "c".repeat(40))],
					}),
				}),
			),
		);
		expect(screen.getByText("Building your app")).toBeTruthy();
		expect(
			screen.getByText("The publish continues when you close this panel."),
		).toBeTruthy();
		expect(screen.queryByText("Live")).toBeNull();
		for (const name of ["Update", "Unpublish", "Roll back"]) {
			expect(
				screen.getByRole("button", { name }).hasAttribute("disabled"),
			).toBe(true);
		}
	});

	it.each([
		{ request: "publish", pending: { isPublishPending: true }, spins: true },
		{
			request: "unpublish",
			pending: { isUnpublishPending: true },
			spins: false,
		},
	])("disables every action while the $request request runs, and the pill spins: $spins", ({
		pending,
		spins,
	}) => {
		renderWithI18n(
			createElement(
				PublishWebTargets,
				webProps({
					...pending,
					status: liveStatus({
						history: [deployment("superseded", "c".repeat(40))],
					}),
				}),
			),
		);
		for (const name of ["Update", "Unpublish", "Roll back"]) {
			expect(
				screen.getByRole("button", { name }).hasAttribute("disabled"),
			).toBe(true);
		}
		const pill = screen.getByRole("button", { name: "Update" });
		expect(pill.querySelector(".animate-spin") !== null).toBe(spins);
	});

	it("shows the text of the error code of a failed or blocked publish", () => {
		renderWithI18n(
			createElement(
				PublishWebTargets,
				webProps({
					status: liveStatus({ live: null, latestBuild: appBuild("failed") }),
				}),
			),
		);
		expect(
			screen.getByText(
				"The build of your app failed. Ask Wandit in the chat to fix it, then publish again.",
			),
		).toBeTruthy();
		cleanup();

		renderWithI18n(
			createElement(
				PublishWebTargets,
				webProps({
					status: liveStatus({
						live: null,
						latestBuild: { ...appBuild("blocked"), errorCode: "gate_blocked" },
					}),
				}),
			),
		);
		expect(
			screen.getByText(
				"The safety check stopped this publish. Ask Wandit in the chat to fix the problems.",
			),
		).toBeTruthy();
	});

	it("lists an overridable finding of a Publish anyway attempt under Warnings", () => {
		const secret: PublishGateFinding = {
			kind: "secret",
			severity: "block",
			path: "client/assets/index.js",
			rule: "stripe_live_secret_key",
			sample: ["sk", "live", "…a1b2"].join("_"),
		};
		renderWithI18n(
			createElement(
				PublishWebTargets,
				webProps({
					status: liveStatus({
						live: null,
						latestBuild: {
							...appBuild("blocked"),
							errorCode: "gate_blocked",
							gateOverride: true,
							gateFindings: [secret, rlsFinding("notes")],
						},
					}),
				}),
			),
		);
		const blockGroup = screen.getByText("Fix before you publish").parentElement;
		const warnGroup = screen.getByText("Warnings").parentElement;
		expect(blockGroup?.textContent).toContain(
			"The public file client/assets/index.js holds a secret key",
		);
		expect(blockGroup?.textContent).not.toContain("notes");
		expect(warnGroup?.textContent).toContain(
			"Anyone can read the table notes without signing in.",
		);
	});

	it("keeps the Ask the AI to fix message within the prompt limit and counts the cut findings", () => {
		const onAskFix = vi.fn<(text: string) => void>();
		renderWithI18n(
			createElement(
				PublishWebTargets,
				webProps({
					onAskFix,
					status: liveStatus({
						latestBuild: {
							...appBuild("blocked"),
							gateFindings: Array.from({ length: 200 }, (_, index) =>
								rlsFinding(`table_${index}`),
							),
						},
					}),
				}),
			),
		);
		fireEvent.click(screen.getByRole("button", { name: "Ask the AI to fix" }));

		expect(onAskFix).toHaveBeenCalledOnce();
		const [text] = onAskFix.mock.calls[0];
		const lines = text.split("\n");
		const restCount = Number(
			/^- \(\+(\d+) more\)$/.exec(lines.at(-1) ?? "")?.[1],
		);
		expect(text.length).toBeLessThanOrEqual(projectPromptMaxLength);
		expect(lines[1]).toBe(
			"- [block] rls_probe relation=table_0 reason=rows_returned",
		);
		// The intro and the rest line are not findings. The listed and the cut lines cover all 200.
		expect(lines.length - 2 + restCount).toBe(200);
	});

	it("lists only the versions that were live once and rolls one back by its id", () => {
		const replaced = deployment("superseded", "c".repeat(40));
		const onRollback = vi.fn();
		renderWithI18n(
			createElement(
				PublishWebTargets,
				webProps({
					onRollback,
					status: liveStatus({
						history: [
							deployment("active", "e".repeat(40)),
							deployment("failed", "f".repeat(40)),
							replaced,
							deployment("unpublished", "d".repeat(40)),
						],
					}),
				}),
			),
		);
		expect(screen.getByText("Earlier versions")).toBeTruthy();
		expect(screen.getByText("ccccccc")).toBeTruthy();
		expect(screen.getByText("ddddddd")).toBeTruthy();
		expect(screen.queryByText("fffffff")).toBeNull();
		expect(screen.queryByText("eeeeeee")).toBeNull();

		fireEvent.click(screen.getAllByRole("button", { name: "Roll back" })[0]);
		expect(onRollback).toHaveBeenCalledWith(replaced.id);
	});

	it("calls onConnectDomain from the Connect one link", () => {
		const onConnectDomain = vi.fn();
		renderWithI18n(
			createElement(PublishWebTargets, webProps({ onConnectDomain })),
		);
		fireEvent.click(screen.getByRole("button", { name: "Connect one" }));
		expect(onConnectDomain).toHaveBeenCalledOnce();
	});

	it("saves a pre-publish subdomain draft and sends it on Publish", () => {
		const onConfirmDraftSlug = vi.fn();
		const onPublish = vi.fn();
		const { rerender } = renderWithI18n(
			createElement(
				PublishWebTargets,
				webProps({
					status: liveStatus({ live: null, latestBuild: null }),
					slugAvailability: {
						slug: "custom-shop",
						available: true,
						reason: null,
					},
					onConfirmDraftSlug,
					onPublish,
				}),
			),
		);

		fireEvent.click(screen.getByRole("button", { name: "Edit subdomain" }));
		fireEvent.change(screen.getByRole("textbox", { name: "Edit subdomain" }), {
			target: { value: "Custom-Shop" },
		});
		expect(screen.getByText("Available")).toBeTruthy();

		fireEvent.click(screen.getByRole("button", { name: "Save subdomain" }));
		expect(onConfirmDraftSlug).toHaveBeenCalledWith("custom-shop");

		rerender(
			withI18n(
				createElement(
					PublishWebTargets,
					webProps({
						status: liveStatus({ live: null, latestBuild: null }),
						draftSlug: "custom-shop",
						onConfirmDraftSlug,
						onPublish,
					}),
				),
			),
		);
		expect(
			screen.getByRole("button", { name: "custom-shop.wandit.app" }),
		).toBeTruthy();

		fireEvent.click(screen.getByRole("button", { name: "Publish" }));
		expect(onPublish).toHaveBeenCalledWith("custom-shop");
	});

	it("sends the edited subdomain directly when clicking Publish while editing an available slug", () => {
		const onConfirmDraftSlug = vi.fn();
		const onPublish = vi.fn();
		renderWithI18n(
			createElement(
				PublishWebTargets,
				webProps({
					status: liveStatus({ live: null, latestBuild: null }),
					slugAvailability: {
						slug: "direct-shop",
						available: true,
						reason: null,
					},
					onConfirmDraftSlug,
					onPublish,
				}),
			),
		);

		fireEvent.click(screen.getByRole("button", { name: "Edit subdomain" }));
		fireEvent.change(screen.getByRole("textbox", { name: "Edit subdomain" }), {
			target: { value: "direct-shop" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Publish" }));

		expect(onConfirmDraftSlug).toHaveBeenCalledWith("direct-shop");
		expect(onPublish).toHaveBeenCalledWith("direct-shop");
		expect(
			screen.queryByRole("textbox", { name: "Edit subdomain" }),
		).toBeNull();
	});

	it("restores the previous subdomain and clears the live input when canceling an edit", () => {
		const onSlugInputChange = vi.fn();
		renderWithI18n(
			createElement(
				PublishWebTargets,
				webProps({
					status: liveStatus({ live: null, latestBuild: null }),
					onSlugInputChange,
				}),
			),
		);

		fireEvent.click(screen.getByRole("button", { name: "Edit subdomain" }));
		fireEvent.change(screen.getByRole("textbox", { name: "Edit subdomain" }), {
			target: { value: "bad_slug!" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

		expect(
			screen.queryByRole("textbox", { name: "Edit subdomain" }),
		).toBeNull();
		expect(
			screen.getByRole("button", { name: "booking-app.wandit.app" }),
		).toBeTruthy();
		expect(onSlugInputChange).toHaveBeenLastCalledWith(null);
	});

	it.each([
		{
			label: "invalid",
			typed: "bad_slug!",
			availability: undefined,
			message: "Use lowercase letters, numbers, and hyphens only.",
		},
		{
			label: "taken",
			typed: "taken-shop",
			availability: {
				slug: "taken-shop",
				available: false,
				reason: "taken" as const,
			},
			message: "This address is already taken.",
		},
		{
			label: "reserved",
			typed: "admin",
			availability: {
				slug: "admin",
				available: false,
				reason: "reserved" as const,
			},
			message: "This address is reserved.",
		},
		{
			label: "blocked",
			typed: "paypal-login",
			availability: {
				slug: "paypal-login",
				available: false,
				reason: "blocked" as const,
			},
			message: "This address is not allowed.",
		},
	])("disables Save and Publish when the edited subdomain is $label", ({
		typed,
		availability,
		message,
	}) => {
		renderWithI18n(
			createElement(
				PublishWebTargets,
				webProps({
					status: liveStatus({ live: null, latestBuild: null }),
					slugAvailability: availability,
				}),
			),
		);

		fireEvent.click(screen.getByRole("button", { name: "Edit subdomain" }));
		fireEvent.change(screen.getByRole("textbox", { name: "Edit subdomain" }), {
			target: { value: typed },
		});

		expect(screen.getByText(message)).toBeTruthy();
		expect(
			screen
				.getByRole("button", { name: "Save subdomain" })
				.hasAttribute("disabled"),
		).toBe(true);
		expect(
			screen.getByRole("button", { name: "Publish" }).hasAttribute("disabled"),
		).toBe(true);
	});

	it("calls onSaveSlug when renaming the subdomain of a live app and closes edit mode on callback", () => {
		const onSaveSlug = vi.fn((_slug: string, onSaved: () => void) => onSaved());
		renderWithI18n(
			createElement(
				PublishWebTargets,
				webProps({
					slugAvailability: {
						slug: "fresh-booking",
						available: true,
						reason: null,
					},
					onSaveSlug,
				}),
			),
		);

		fireEvent.click(screen.getByRole("button", { name: "Edit subdomain" }));
		fireEvent.change(screen.getByRole("textbox", { name: "Edit subdomain" }), {
			target: { value: "fresh-booking" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Save subdomain" }));

		expect(onSaveSlug).toHaveBeenCalledWith(
			"fresh-booking",
			expect.any(Function),
		);
		expect(
			screen.queryByRole("textbox", { name: "Edit subdomain" }),
		).toBeNull();
	});

	it("renders active primary and configuring custom domains and switches the footer to Manage", () => {
		renderWithI18n(
			createElement(
				PublishWebTargets,
				webProps({
					customDomains: [
						{
							id: "d-active",
							name: "acme.com",
							source: "purchased",
							status: "active",
							isPrimary: true,
						},
						{
							id: "d-pending",
							name: "shop.example.com",
							source: "external",
							status: "configuring",
							isPrimary: false,
						},
					],
				}),
			),
		);

		expect(screen.getByText("acme.com")).toBeTruthy();
		expect(screen.getByText("Primary")).toBeTruthy();
		expect(
			screen
				.getByRole("link", { name: "Open in a new tab: acme.com" })
				.getAttribute("href"),
		).toBe("https://acme.com");
		expect(screen.getByText("shop.example.com")).toBeTruthy();
		expect(screen.getByText("Setting up DNS and SSL…")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Manage" })).toBeTruthy();
	});
});

describe("PublishPopover", () => {
	it("reads the publish status of a web project and its version counts", async () => {
		const queryClient = mobileClient();
		queryClient.setQueryData(
			appPublishKeys.status(WEB_PROJECT.id),
			liveStatus(),
		);
		queryClient.setQueryData(domainKeys.list(WEB_PROJECT.id), []);
		renderOpenPopover(queryClient, WEB_PROJECT);

		expect(
			await screen.findByRole("button", { name: "booking-app.wandit.app" }),
		).toBeTruthy();
		expect(screen.getByText("v5 · 2 changes")).toBeTruthy();
	});

	it("shows the download link and the QR code of a finished build", async () => {
		openMobilePopover([build("finished")]);

		const link = await screen.findByRole("link", { name: "Download APK" });
		expect(link.getAttribute("href")).toBe(APK_URL);
		expect(screen.getByTitle("QR code of the APK download link")).toBeTruthy();
		expect(
			screen.getByRole("button", { name: "Build APK · 50 credits" }),
		).toBeTruthy();
	});

	it("shows Cancel and no build button while a build runs", async () => {
		openMobilePopover([build("building")]);

		expect(await screen.findByRole("button", { name: "Cancel" })).toBeTruthy();
		expect(screen.getByText(/^Building · /)).toBeTruthy();
		expect(
			screen.getByText("The build continues when you close this panel."),
		).toBeTruthy();
		expect(screen.queryByRole("button", { name: /^Build APK/ })).toBeNull();
	});

	it("shows the text of the error code and Retry after a failed build", async () => {
		openMobilePopover([build("failed")]);

		expect(
			await screen.findByText(
				"Your app uses a native plugin that builds do not support yet.",
			),
		).toBeTruthy();
		expect(
			screen.getByRole("button", { name: "Retry · 50 credits" }),
		).toBeTruthy();
		expect(screen.queryByRole("link", { name: "Download APK" })).toBeNull();
	});

	it("shows the generic build error for a failed build without a code", async () => {
		openMobilePopover([{ ...build("failed"), errorCode: null }]);

		expect(
			await screen.findByText("An error occurred during the build. Try again."),
		).toBeTruthy();
	});

	it("shows the API error when the first read of the builds fails", async () => {
		const queryClient = mobileClient();
		await queryClient.prefetchQuery({
			queryKey: mobileBuildsKeys.list(MOBILE_PROJECT.id),
			queryFn: async () => {
				throw new ApiClientError(
					{
						code: "WORKSPACE_PERMISSION_DENIED",
						message: "Forbidden.",
						path: `/api/v2/projects/${MOBILE_PROJECT.id}/mobile-builds`,
						requestId: "req-1",
						statusCode: 403,
						timestamp: "2026-09-26T10:00:00.000Z",
					},
					{ hasServerEnvelopeMessage: true },
				);
			},
		});
		renderOpenPopover(queryClient);

		expect(
			await screen.findByText(
				"Your workspace role does not allow this action.",
			),
		).toBeTruthy();
		expect(screen.queryByRole("button", { name: /^Build APK/ })).toBeNull();
	});
});

describe("PublishMobileTargets", () => {
	it("offers Build APK before the first build and Show QR, with no iOS row", () => {
		const onBuild = vi.fn();
		const onToggleQr = vi.fn();
		renderWithI18n(
			createElement(PublishMobileTargets, {
				isQrOpen: false,
				onToggleQr,
				qrPanel: null,
				android: androidProps({ onBuild }),
			}),
		);
		expect(
			screen.getByText("Install your app on an Android phone"),
		).toBeTruthy();
		expect(screen.getByText("Backend deploys with every publish")).toBeTruthy();
		// WANDIT-194 follow-up: the mock iOS row with TestFlight testers is gone.
		expect(screen.queryByText(/App Store|TestFlight/)).toBeNull();

		fireEvent.click(
			screen.getByRole("button", { name: "Build APK · 50 credits" }),
		);
		fireEvent.click(screen.getByRole("button", { name: "Show QR" }));
		expect(onBuild).toHaveBeenCalledOnce();
		expect(onToggleQr).toHaveBeenCalledOnce();
	});

	it("cancels the live build by its id", () => {
		const live = build("queued");
		const onCancel = vi.fn();
		renderWithI18n(
			createElement(PublishMobileTargets, {
				isQrOpen: false,
				onToggleQr: () => {},
				qrPanel: null,
				android: androidProps({ builds: [live], onCancel }),
			}),
		);
		expect(screen.getByText(/^Waiting to start · /)).toBeTruthy();

		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		expect(onCancel).toHaveBeenCalledWith(live.id);
	});

	it("lists the older builds with a download link for a finished one", () => {
		renderWithI18n(
			createElement(PublishMobileTargets, {
				isQrOpen: false,
				onToggleQr: () => {},
				qrPanel: null,
				android: androidProps({
					builds: [build("canceled"), build("finished"), build("failed")],
				}),
			}),
		);
		expect(screen.getByText("Earlier builds")).toBeTruthy();
		expect(screen.getByText(/^Canceled · /)).toBeTruthy();
		expect(screen.getByText(/^Ready · /)).toBeTruthy();
		expect(screen.getByText(/^Failed · /)).toBeTruthy();
		expect(
			screen.getByRole("link", { name: "Download APK" }).getAttribute("href"),
		).toBe(APK_URL);
		// The latest build is canceled, so the card offers a new build and no QR code.
		expect(
			screen.getByRole("button", { name: "Build APK · 50 credits" }),
		).toBeTruthy();
		expect(screen.queryByTitle("QR code of the APK download link")).toBeNull();
	});

	it("shows at most five older builds after a create adds one to the list", () => {
		renderWithI18n(
			createElement(PublishMobileTargets, {
				isQrOpen: false,
				onToggleQr: () => {},
				qrPanel: null,
				android: androidProps({
					builds: [
						build("queued"),
						...Array.from({ length: 6 }, () => build("failed")),
					],
				}),
			}),
		);
		expect(screen.getAllByText(/^Failed · /)).toHaveLength(5);
	});
});
