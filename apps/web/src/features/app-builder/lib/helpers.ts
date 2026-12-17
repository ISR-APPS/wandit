/**
 * Pure helpers of the app builder, with no React. Three list and test the
 * panels of the More view and pick the open one. One picks the open
 * conversation. Five pairs store the open
 * state and the split layout of the chat column, the chat view of local dev,
 * the Expo Go username, and the tier pick. One pair stores the thinking
 * pick, and one rule tells if the thinking control shows. Helpers map opaque
 * tier keys (`standard`, `nuclear`, etc.) for the model slider and lock
 * chip without holding raw provider model ids. One copies
 * text to the clipboard. One puts an app page path on the signed preview URL.
 * Two convert the spending limits between the Settings fields and the API.
 * One formats a USD amount of the chat cost. Three serve the Thème sheet:
 * the drop rule of its draft, the brand color field, and the name rule. One fits the phone or the desktop
 * window into its stage. One tells the build queries that a live build
 * ended. Three serve the web publish popover: slug format check, slug
 * availability verdict, and primary custom domain selection. Called by the
 * page, the More view and its nav, the Settings panel, the chat cards, the
 * Expo Go popover, the publish popover, the preview panel, the web preview,
 * the phone and desktop window stages, the Thème sheet, the model menu, the
 * model pick hook, the mobile and desktop build queries, and the create flow.
 */

import {
	type AppSlugAvailabilityResponse,
	type BuilderModelKey,
	type BuilderModelsResponse,
	type BuilderThinking,
	type BuilderTierOption,
	builderThinkingSchema,
	centiCreditsToCredits,
	creditsToCentiCredits,
	deploymentSlugSchema,
	expoUsernameSchema,
	type ProjectChat,
	type UpdateProjectCostCapsRequest,
	updateProjectCostCapsRequestSchema,
} from "@wandit/contracts";
import type {
	AppThemeFile,
	AppThemeSource,
} from "@wandit/contracts/v2/app-theme";
import type { Locale } from "@wandit/internationalization";

import { type Domain, isDomainTransitional } from "@/features/domains";

import type { AppProjectKind } from "../api/dto";
import {
	BUILDER_MODEL_STORAGE_KEY_PREFIX,
	BUILDER_THINKING_STORAGE_KEY_PREFIX,
	CHAT_LAYOUT_STORAGE_KEY,
	CHAT_OPEN_STORAGE_KEY,
	CHAT_VIEW_STORAGE_KEY,
	CLOUD_PANELS,
	type CloudPanel,
	EXPO_GO_USERNAME_STORAGE_KEY,
	MORE_PANEL_META,
	MORE_PANELS,
	type MorePanel,
	type ProjectPanel,
} from "./constants";
import { chatLayoutSchema } from "./schemas";
import type { ElementSize } from "./use-element-size";

/** More panels the nav lists for a project kind, in nav order. */
export function panelsForKind(kind: AppProjectKind): MorePanel[] {
	return MORE_PANELS.filter((panel) =>
		MORE_PANEL_META[panel].kinds.includes(kind),
	);
}

/**
 * True for an id of the Backend group. More view renders it through
 * CloudPanelContent. PanelShell reads its title from `workspace.cloud` and
 * gives it a wider body.
 */
export function isCloudPanel(
	panel: MorePanel | CloudPanel,
): panel is CloudPanel {
	return CLOUD_PANELS.some((cloudPanel) => cloudPanel === panel);
}

/**
 * The panel the More view opens for the `?panel=` request. A Cloud panel
 * opens only while the Cloud gate is open. A panel the kind does not have,
 * or no request, opens the fallback panel.
 */
export function resolvePanel(
	kind: AppProjectKind,
	requested: MorePanel | CloudPanel | undefined,
	isCloudTabEnabled: boolean,
): ProjectPanel {
	if (requested !== undefined) {
		if (isCloudPanel(requested)) {
			// The Cloud panels are behind a rollout gate. A shared link must not open an empty panel.
			if (isCloudTabEnabled) return requested;
		} else if (panelsForKind(kind).includes(requested)) {
			return requested;
		}
	}
	// Product rule: the backend is the main content of a project, so Database opens first.
	// Analytics is listed for every kind, so it is a valid fallback while the gate is closed.
	return isCloudTabEnabled ? "database" : "analytics";
}

/** The conversation the builder shows. The page makes it with `openChatOf` and gives it to useBuilderThread. */
export type OpenChat = {
	/** Id of the conversation, a row id of `chats`. */
	id: string;
	/** True when no conversation of the project is older. Only that conversation can hold the first turn of the project. */
	isOldest: boolean;
	/**
	 * Opaque tier key of the newest turn with a model, from `projectChatSchema.model`.
	 * Null before the first turn. A set id locks the tier for the conversation.
	 */
	lockedModelId: string | null;
};

/**
 * The conversation the builder opens for the `?chat=` request. `chats` is
 * the conversation list of the project, the most recent activity first. An
 * id that the list does not hold, or no request, opens the first
 * conversation. Null while the list is empty, as during its load.
 */
export function openChatOf(
	chats: readonly ProjectChat[],
	requestedChatId: string | undefined,
): OpenChat | null {
	const chat = chats.find((row) => row.id === requestedChatId) ?? chats.at(0);
	if (chat === undefined) return null;
	const createdAtMs = Date.parse(chat.createdAt);
	return {
		id: chat.id,
		isOldest: chats.every((row) => Date.parse(row.createdAt) >= createdAtMs),
		lockedModelId: chat.model,
	};
}

/** Open state of the chat pane from the last visit. Open when nothing is stored or storage fails. */
export function readChatOpen(): boolean {
	try {
		return window.localStorage.getItem(CHAT_OPEN_STORAGE_KEY) !== "closed";
	} catch {
		return true;
	}
}

/** Stores the chat pane open state. A storage failure is not an error for the user. */
export function writeChatOpen(open: boolean): void {
	try {
		window.localStorage.setItem(
			CHAT_OPEN_STORAGE_KEY,
			open ? "open" : "closed",
		);
	} catch {
		// Private mode or a full quota: the pane state only lasts the session.
	}
}

/** Split layout of the last visit, or undefined when nothing valid is stored. Passed to the panel group as defaultLayout. */
export function readChatLayout(): Record<string, number> | undefined {
	try {
		const raw = window.localStorage.getItem(CHAT_LAYOUT_STORAGE_KEY);
		if (!raw) return undefined;
		// JSON.parse stays inside the try: a user or an extension can corrupt the value.
		const { success, data } = chatLayoutSchema.safeParse(JSON.parse(raw));
		return success ? data : undefined;
	} catch {
		return undefined;
	}
}

/** Stores the split layout after a drag. A storage failure is not an error for the user. */
export function writeChatLayout(layout: Record<string, number>): void {
	try {
		window.localStorage.setItem(
			CHAT_LAYOUT_STORAGE_KEY,
			JSON.stringify(layout),
		);
	} catch {
		// Private mode or a full quota: the layout only lasts the session.
	}
}

/** True when the last visit chose the developer view of the chat. False when nothing is stored or storage fails. */
export function readDeveloperView(): boolean {
	try {
		return window.localStorage.getItem(CHAT_VIEW_STORAGE_KEY) === "developer";
	} catch {
		// Blocked storage: the default production view shows.
		return false;
	}
}

/** Stores the chat view choice of local dev. A storage failure is not an error for the user. */
export function writeDeveloperView(isDeveloperView: boolean): void {
	try {
		window.localStorage.setItem(
			CHAT_VIEW_STORAGE_KEY,
			isDeveloperView ? "developer" : "production",
		);
	} catch {
		// Private mode or a full quota: the view choice only lasts the session.
	}
}

/**
 * Expo Go username of the last visit, or "" when none is stored, the value
 * is not a valid username, or storage fails. The QR panel sends it at mint.
 */
export function readExpoUsername(): string {
	try {
		// A user or an extension can put any text in storage; the API accepts only the schema.
		const stored = expoUsernameSchema.safeParse(
			window.localStorage.getItem(EXPO_GO_USERNAME_STORAGE_KEY),
		);
		return stored.success ? stored.data : "";
	} catch {
		return "";
	}
}

/** Stores the Expo Go username; "" removes it. A storage failure is not an error for the user. */
export function writeExpoUsername(expoUsername: string): void {
	try {
		if (expoUsername === "") {
			window.localStorage.removeItem(EXPO_GO_USERNAME_STORAGE_KEY);
		} else {
			window.localStorage.setItem(EXPO_GO_USERNAME_STORAGE_KEY, expoUsername);
		}
	} catch {
		// Private mode or a full quota: the username only lasts the session.
	}
}

/**
 * Tier key of the next turn for a project, or for the next new project when
 * `projectId` is null. The stored pick wins when it matches a listed tier,
 * then the first listed tier. Undefined sends no key: the server picks its default.
 */
export function readBuilderModel(
	projectId: string | null,
	list: BuilderModelsResponse,
): BuilderModelKey | undefined {
	let stored: string | null;
	try {
		stored = window.localStorage.getItem(
			pickStorageKey(BUILDER_MODEL_STORAGE_KEY_PREFIX, projectId),
		);
	} catch {
		// Private mode can block storage. The first tier then runs.
		stored = null;
	}
	if (stored !== null && isListedTierKey(list.tiers, stored)) {
		return stored;
	}
	return list.tiers[0]?.id;
}

/** Stores the model pick of a project, or of the next new project when `projectId` is null. A storage failure is not an error for the user. */
export function writeBuilderModel(
	projectId: string | null,
	modelId: string,
): void {
	try {
		window.localStorage.setItem(
			pickStorageKey(BUILDER_MODEL_STORAGE_KEY_PREFIX, projectId),
			modelId,
		);
	} catch {
		// Private mode or a full quota: the pick only lasts the session.
	}
}

/**
 * Thinking pick of a project, or of the next new project when `projectId`
 * is null. "balanced" when nothing valid is stored or storage fails. A
 * stored "normal" of the old two-level control fails the parse, so it
 * reads as "balanced" too.
 */
export function readBuilderThinking(projectId: string | null): BuilderThinking {
	try {
		// A user or an extension can put any text in storage; the API accepts only the schema.
		const stored = builderThinkingSchema.safeParse(
			window.localStorage.getItem(
				pickStorageKey(BUILDER_THINKING_STORAGE_KEY_PREFIX, projectId),
			),
		);
		return stored.success ? stored.data : "balanced";
	} catch {
		// Private mode can block storage. The default level then runs.
		return "balanced";
	}
}

/** Stores the thinking pick of a project, or of the next new project when `projectId` is null. A storage failure is not an error for the user. */
export function writeBuilderThinking(
	projectId: string | null,
	thinking: BuilderThinking,
): void {
	try {
		window.localStorage.setItem(
			pickStorageKey(BUILDER_THINKING_STORAGE_KEY_PREFIX, projectId),
			thinking,
		);
	} catch {
		// Private mode or a full quota: the pick only lasts the session.
	}
}

/** Storage key of one pick of a project. The read and the write must use the same key, so both call this. */
function pickStorageKey(prefix: string, projectId: string | null): string {
	return `${prefix}${projectId ?? "new"}`;
}

/** True when `modelKey` is an active opaque tier key in `tiers`. */
export function isListedTierKey(
	tiers: readonly BuilderTierOption[],
	modelKey: string,
): modelKey is BuilderModelKey {
	return builderTierOf(tiers, modelKey) !== undefined;
}

/** Active tier option matching `modelKey`, or undefined for legacy or unlisted keys. */
export function builderTierOf(
	tiers: readonly BuilderTierOption[],
	modelKey: string,
): BuilderTierOption | undefined {
	return tiers.find((tier) => tier.id === modelKey);
}

/**
 * True when the thinking control works for the tier of the next turn,
 * and the page sends the thinking pick. False when the control shows disabled:
 * the list is not loaded, `modelKey` is undefined, or the tier has no thinking control.
 */
export function hasThinkingControl(
	tiers: readonly BuilderTierOption[] | undefined,
	modelKey: string | undefined,
): boolean {
	// Deep costs more credits, so a level goes out only when the user sees the control enabled.
	if (tiers === undefined || modelKey === undefined) return false;
	return builderTierOf(tiers, modelKey)?.hasThinking === true;
}

/**
 * Thinking level a turn or a project create sends. The builder page and the
 * dashboard call it. Undefined runs "balanced" on the server.
 */
export function sentThinkingOf(
	tiers: readonly BuilderTierOption[] | undefined,
	modelKey: string | undefined,
	thinking: BuilderThinking,
): BuilderThinking | undefined {
	// Deep costs more credits, so the pick goes out only where the control shows it.
	return hasThinkingControl(tiers, modelKey) ? thinking : undefined;
}

/** 1 USD in the unit of the chat cost route. */
const USD_MICROS_PER_USD = 1_000_000;

/**
 * USD text of an amount in USD micros. Below 1 dollar it shows 4 decimals,
 * so a cheap chat does not read $0.00. From 1 dollar it shows 2 decimals.
 */
export function formatUsdMicros(usdMicros: number, locale: Locale): string {
	// 100 micros are 0.0001 USD, and 10,000 of those are 1 USD. The rounded
	// value decides, so 0.99996 USD shows as $1.00, not $1.0000.
	const tenThousandthsOfUsd = Math.round(usdMicros / 100);
	const fractionDigits = tenThousandthsOfUsd < 10_000 ? 4 : 2;
	return new Intl.NumberFormat(locale, {
		style: "currency",
		currency: "USD",
		minimumFractionDigits: fractionDigits,
		maximumFractionDigits: fractionDigits,
	}).format(usdMicros / USD_MICROS_PER_USD);
}

/** Writes text to the clipboard. False, with a console error, when the browser refuses. */
export async function copyToClipboard(text: string): Promise<boolean> {
	try {
		await navigator.clipboard.writeText(text);
		return true;
	} catch (error) {
		// The browser refuses the clipboard outside a user gesture or a secure origin.
		console.error("Copy to the clipboard failed", error);
		return false;
	}
}

/**
 * The iframe src for one page of the app: the signed preview URL with the
 * path, query, and hash of `path`. Only those parts move, so the origin and
 * the `wt` token of the preview URL stay. `/` returns the URL unchanged.
 */
export function previewSrcFor(previewUrl: string, path: string): string {
	if (path === "/") return previewUrl;
	const url = new URL(previewUrl);
	// The base only lets the URL parser read a relative path. Its origin is never used.
	const target = new URL(path, "https://preview.invalid");
	url.pathname = target.pathname;
	// append keeps the token first, and the proxy reads the first `wt`.
	for (const [name, value] of target.searchParams) {
		url.searchParams.append(name, value);
	}
	url.hash = target.hash;
	return url.toString();
}

/** Text of a spending-limit field for one stored cap: credits with up to 2 decimals, or "" for no cap. */
export function costCapToDraft(centiCredits: number | null): string {
	return centiCredits === null
		? ""
		: String(centiCreditsToCredits(centiCredits));
}

/**
 * Validates the Settings and AI fields and converts credits to centi-credits.
 * Blank fields use the API defaults. Invalid fields block the entire save.
 */
export function toCostCapsBody(draft: {
	/** Text of the per-turn field. */
	perTurnCredits: string;
	/** Text of the monthly field. */
	monthlyCredits: string;
	/** Text of the app AI budget field: the monthly limit of the AI calls of the generated app. */
	appAiMonthlyCredits: string;
	/** An empty field removes the daily AI limit. */
	appAiDailyCredits?: string;
}): UpdateProjectCostCapsRequest | null {
	const perTurnCapCredits = creditsTextToCap(draft.perTurnCredits);
	const monthlyCapCredits = creditsTextToCap(draft.monthlyCredits);
	const appAiMonthlyCapCredits = creditsTextToCap(draft.appAiMonthlyCredits);
	const appAiDailyCapCredits = creditsTextToCap(draft.appAiDailyCredits ?? "");
	if (
		perTurnCapCredits === undefined ||
		monthlyCapCredits === undefined ||
		appAiMonthlyCapCredits === undefined ||
		appAiDailyCapCredits === undefined
	) {
		return null;
	}
	// The contract holds the API bounds, for example 1,000,000 cc at most per turn.
	const parsed = updateProjectCostCapsRequestSchema.safeParse({
		perTurnCapCredits,
		monthlyCapCredits,
		appAiMonthlyCapCredits,
		appAiDailyCapCredits,
	});
	return parsed.success ? parsed.data : null;
}

/** Digits with at most 2 decimals. The API unit is 1 centi-credit, which is 0.01 credit. */
const CREDITS_TEXT = /^\d+(\.\d{1,2})?$/;

/** "" gives null, a credit amount gives its centi-credits, any other text gives undefined. */
function creditsTextToCap(text: string): number | null | undefined {
	const trimmed = text.trim();
	if (trimmed === "") return null;
	if (!CREDITS_TEXT.test(trimmed)) return undefined;
	const centiCredits = creditsToCentiCredits(Number(trimmed));
	// A cap of 0 would stop every turn or every app AI call, so the contract asks for 1 cc at least.
	return centiCredits >= 1 ? centiCredits : undefined;
}

/**
 * The draft theme of the Thème sheet. `theme` shows in the preview iframe. `basedOn` is the saved
 * theme.json of the theme query when the user made the draft.
 */
export type ThemeDraft = { theme: AppThemeFile; basedOn: AppThemeFile };

/**
 * True when the draft must go: a turn runs, or the saved theme.json changed under it.
 * The files compare by reference. After THEME_HEAD_MOVED, the refetch can answer an equal file.
 * Structural sharing of TanStack Query then keeps the old object, so the draft stays.
 */
export function isThemeDraftStale(input: {
	draft: ThemeDraft;
	/** The `theme` of the theme query now. Undefined while the query has no data. */
	savedTheme: AppThemeFile | undefined;
	isTurnRunning: boolean;
}): boolean {
	return input.isTurnRunning || input.draft.basedOn !== input.savedTheme;
}

/**
 * True when two theme sources give the same palette: the same look, the same world, or the same three seeds.
 * The Thème sheet keeps the theme name, for example a name of the AI designer, only while the source stays.
 */
export function isSameThemeSource(
	current: AppThemeSource,
	next: AppThemeSource,
): boolean {
	switch (current.kind) {
		case "look":
			return next.kind === "look" && next.look === current.look;
		case "world":
			return next.kind === "world" && next.world === current.world;
		case "seeds":
			return (
				next.kind === "seeds" &&
				next.background === current.background &&
				next.foreground === current.foreground &&
				next.primary === current.primary
			);
	}
}

/** Six hex digits, with or without the leading "#". Case does not matter. */
const BRAND_HEX_TEXT = /^#?([0-9a-f]{6})$/i;

/**
 * The brand color that the user typed, in the `#rrggbb` lower-case form of the theme schema.
 * null for any other text, for example "#fff" or "blue".
 */
export function brandHexOf(text: string): `#${string}` | null {
	const digits = BRAND_HEX_TEXT.exec(text.trim())?.[1];
	return digits === undefined ? null : `#${digits.toLowerCase()}`;
}

/** Smallest scale of a fitted frame. A collapsed stage must not flip the frame with a negative scale. */
const MIN_FRAME_SCALE = 0.1;

/**
 * Scale that fits a frame of fixed design size into a stage, with `paddingPx` free on each side.
 * At most 1: the frame never grows past its design size. The phone and desktop window stages call it.
 */
export function fitFrameScale(
	stageSize: ElementSize | null,
	frameSize: ElementSize,
	paddingPx: number,
): number {
	// A stage without a size (not laid out yet) keeps the design size.
	if (stageSize === null || stageSize.width <= 0) return 1;
	return Math.max(
		Math.min(
			1,
			(stageSize.width - 2 * paddingPx) / frameSize.width,
			(stageSize.height - 2 * paddingPx) / frameSize.height,
		),
		MIN_FRAME_SCALE,
	);
}

/**
 * True when a build that is live in the cached answer has ended in the fresh answer.
 * The mobile and desktop build queries then refresh the credits: a build end settles or returns its held credits.
 * No cached answer gives false.
 */
export function hasEndedLiveBuild<Status extends string>(
	cachedBuilds: readonly { id: string; status: Status }[] | undefined,
	freshBuilds: readonly { id: string; status: Status }[],
	liveStatuses: ReadonlySet<Status>,
): boolean {
	const liveIds = new Set(
		cachedBuilds
			?.filter((build) => liveStatuses.has(build.status))
			.map((build) => build.id),
	);
	return freshBuilds.some(
		(build) => liveIds.has(build.id) && !liveStatuses.has(build.status),
	);
}

/** True when `slug` matches the contract DNS label rule for `{slug}.{sitesDomain}`. */
export function isValidPublishSlug(slug: string): boolean {
	return deploymentSlugSchema.safeParse(slug).success;
}

/** Live validation state of the subdomain editor inside the web publish popover. */
export type PublishSlugVerdict =
	| "idle"
	| "invalid"
	| "checking"
	| "error"
	| "taken"
	| "reserved"
	| "blocked"
	| "available";

/**
 * Resolves the UI verdict for an edited publish subdomain.
 * Stays `"idle"` until the user edits the slug, then checks syntax before availability.
 */
export function publishSlugVerdict(input: {
	/** Lowercased draft text inside the subdomain editor. */
	slug: string;
	/** True after the user edits the subdomain text. */
	dirty: boolean;
	/** True when `slug` equals the current saved or suggested slug. */
	unchanged: boolean;
	/** True while debounce or the availability query is running. */
	checking: boolean;
	/** True when the availability request failed. */
	isError: boolean;
	/** Latest availability response from `appSlugAvailabilityQuery`. */
	availability: AppSlugAvailabilityResponse | undefined;
}): PublishSlugVerdict {
	if (!input.dirty || input.unchanged) return "idle";
	if (!isValidPublishSlug(input.slug)) return "invalid";
	// Report a failed availability lookup instead of leaving the spinner stuck.
	if (input.isError) return "error";
	// Ignore a stale response for a previous draft while the new slug settles.
	if (
		input.checking ||
		input.availability === undefined ||
		input.availability.slug !== input.slug
	) {
		return "checking";
	}
	if (input.availability.available) return "available";
	// Fall back to "taken" if the server omits a reason on an unavailable slug.
	return input.availability.reason ?? "taken";
}

/** Minimal custom domain fields that the publish popover reads to show its status row. */
export type PublishCustomDomain = Pick<
	Domain,
	"id" | "name" | "source" | "status" | "isPrimary"
>;

/**
 * Picks the primary active custom domain, or the first active one.
 * Also returns the first transitional domain for the popover card.
 */
export function selectPrimaryCustomDomain(
	domains: readonly PublishCustomDomain[],
): {
	/** Active custom domain to show as live, primary first. Null when none is active. */
	active: PublishCustomDomain | null;
	/** First domain currently registering or configuring DNS and SSL. Null when none is in flight. */
	configuring: PublishCustomDomain | null;
} {
	const active =
		domains.find((domain) => domain.status === "active" && domain.isPrimary) ??
		domains.find((domain) => domain.status === "active") ??
		null;
	const configuring =
		domains.find((domain) => isDomainTransitional(domain.status)) ?? null;
	return { active, configuring };
}
