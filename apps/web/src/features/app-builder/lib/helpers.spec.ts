// @vitest-environment jsdom

import type {
	BuilderModelsResponse,
	BuilderTierOption,
} from "@wandit/contracts";
import {
	APP_THEME_TEMPLATE_SELECTION,
	type AppThemeSource,
	buildAppThemeFile,
} from "@wandit/contracts/v2/app-theme";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	BUILDER_MODEL_STORAGE_KEY_PREFIX,
	BUILDER_THINKING_STORAGE_KEY_PREFIX,
	CHAT_LAYOUT_STORAGE_KEY,
	EXPO_GO_USERNAME_STORAGE_KEY,
} from "./constants";
import {
	brandHexOf,
	copyToClipboard,
	costCapToDraft,
	formatUsdMicros,
	hasThinkingControl,
	isSameThemeSource,
	isThemeDraftStale,
	openChatOf,
	type PublishCustomDomain,
	panelsForKind,
	previewSrcFor,
	publishSlugVerdict,
	readBuilderModel,
	readBuilderThinking,
	readChatLayout,
	readChatOpen,
	readExpoUsername,
	resolvePanel,
	selectPrimaryCustomDomain,
	toCostCapsBody,
	writeChatLayout,
	writeChatOpen,
	writeExpoUsername,
} from "./helpers";

describe("openChatOf", () => {
	const olderChat = {
		id: crypto.randomUUID(),
		title: "Build a shop",
		createdAt: "2026-11-01T08:00:00.000Z",
		lastMessageAt: "2026-11-01T08:05:00.000Z",
		model: "zai/glm-5.3",
	};
	const newerChat = {
		id: crypto.randomUUID(),
		title: null,
		createdAt: "2026-11-05T08:00:00.000Z",
		lastMessageAt: null,
		model: null,
	};
	// The API sorts the list by activity. The newer conversation has none, so its creation date counts.
	const chats = [newerChat, olderChat];

	it.each([
		{
			request: "an id that the list holds",
			chats,
			requestedChatId: olderChat.id,
			expected: {
				id: olderChat.id,
				isOldest: true,
				lockedModelId: "zai/glm-5.3",
			},
		},
		{
			request: "an id that the list does not hold",
			chats,
			requestedChatId: crypto.randomUUID(),
			expected: { id: newerChat.id, isOldest: false, lockedModelId: null },
		},
		{
			request: "no id",
			chats,
			requestedChatId: undefined,
			expected: { id: newerChat.id, isOldest: false, lockedModelId: null },
		},
		{
			request: "an empty list",
			chats: [],
			requestedChatId: olderChat.id,
			expected: null,
		},
	])("opens the right conversation for $request", ({
		chats: listed,
		requestedChatId,
		expected,
	}) => {
		expect(openChatOf(listed, requestedChatId)).toEqual(expected);
	});
});

describe("panelsForKind", () => {
	it("lists domains for a web app and not app stores", () => {
		const panels = panelsForKind("web");
		expect(panels).toContain("domains");
		expect(panels).not.toContain("appStores");
	});

	it("lists app stores for a mobile app and not domains", () => {
		const panels = panelsForKind("mobile");
		expect(panels).toContain("appStores");
		expect(panels).not.toContain("domains");
	});
});

describe("resolvePanel", () => {
	it("keeps a More panel the kind has, with the Cloud gate open or closed", () => {
		expect(resolvePanel("web", "payments", true)).toBe("payments");
		expect(resolvePanel("mobile", "appStores", false)).toBe("appStores");
	});

	it("keeps a Cloud panel only while the Cloud gate is open", () => {
		expect(resolvePanel("web", "logs", true)).toBe("logs");
		expect(resolvePanel("web", "logs", false)).toBe("analytics");
	});

	it("opens Database with the gate open and Analytics with it closed when nothing is requested", () => {
		expect(resolvePanel("web", undefined, true)).toBe("database");
		expect(resolvePanel("mobile", undefined, false)).toBe("analytics");
	});

	it("falls back for a panel the kind does not have", () => {
		expect(resolvePanel("mobile", "domains", false)).toBe("analytics");
		expect(resolvePanel("web", "appStores", true)).toBe("database");
	});
});

describe("chat pane storage", () => {
	const original = Object.getOwnPropertyDescriptor(window, "localStorage");
	const values = new Map<string, string>();
	// A Map-backed stand-in for the browser storage: Node 25 ships a stub without `clear`.
	const fakeStorage = {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => {
			values.set(key, value);
		},
	};

	beforeEach(() => {
		values.clear();
		Object.defineProperty(window, "localStorage", {
			configurable: true,
			value: fakeStorage,
		});
	});

	afterEach(() => {
		if (original) Object.defineProperty(window, "localStorage", original);
	});

	it("is open when nothing is stored", () => {
		expect(readChatOpen()).toBe(true);
	});

	it("reads back what was written", () => {
		writeChatOpen(false);
		expect(readChatOpen()).toBe(false);
		writeChatOpen(true);
		expect(readChatOpen()).toBe(true);
	});

	it("stays open and does not throw when storage is blocked", () => {
		Object.defineProperty(window, "localStorage", {
			configurable: true,
			get() {
				throw new Error("blocked");
			},
		});
		expect(() => writeChatOpen(false)).not.toThrow();
		expect(readChatOpen()).toBe(true);
		expect(() => writeChatLayout({ chat: 30, main: 70 })).not.toThrow();
		expect(readChatLayout()).toBeUndefined();
	});

	it("reads back the split layout it wrote", () => {
		writeChatLayout({ chat: 30, main: 70 });
		expect(readChatLayout()).toEqual({ chat: 30, main: 70 });
	});

	it("ignores a stored layout that is not a map of numbers", () => {
		fakeStorage.setItem(CHAT_LAYOUT_STORAGE_KEY, "{oops");
		expect(readChatLayout()).toBeUndefined();
		fakeStorage.setItem(
			CHAT_LAYOUT_STORAGE_KEY,
			JSON.stringify({ chat: "wide" }),
		);
		expect(readChatLayout()).toBeUndefined();
	});
});

describe("Expo Go username storage", () => {
	const original = Object.getOwnPropertyDescriptor(window, "localStorage");
	const values = new Map<string, string>();
	// The same Map-backed stand-in as the chat pane storage cases, with removeItem.
	const fakeStorage = {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => {
			values.set(key, value);
		},
		removeItem: (key: string) => {
			values.delete(key);
		},
	};

	beforeEach(() => {
		values.clear();
		Object.defineProperty(window, "localStorage", {
			configurable: true,
			value: fakeStorage,
		});
	});

	afterEach(() => {
		if (original) Object.defineProperty(window, "localStorage", original);
	});

	it("reads back the name it wrote, and an empty write removes it", () => {
		expect(readExpoUsername()).toBe("");
		writeExpoUsername("zack_dev");
		expect(readExpoUsername()).toBe("zack_dev");
		writeExpoUsername("");
		expect(values.has(EXPO_GO_USERNAME_STORAGE_KEY)).toBe(false);
		expect(readExpoUsername()).toBe("");
	});

	it("ignores a stored value that the API would reject", () => {
		fakeStorage.setItem(EXPO_GO_USERNAME_STORAGE_KEY, "bad name");
		expect(readExpoUsername()).toBe("");
	});

	it("reads an empty name and does not throw when storage is blocked", () => {
		Object.defineProperty(window, "localStorage", {
			configurable: true,
			get() {
				throw new Error("blocked");
			},
		});
		expect(() => writeExpoUsername("zack")).not.toThrow();
		expect(readExpoUsername()).toBe("");
	});
});

const STANDARD_TIER: BuilderTierOption = {
	id: "standard",
	hasThinking: false,
	isStandard: true,
	costRatio: 1,
};

const HIGH_TIER: BuilderTierOption = {
	id: "high",
	hasThinking: true,
	isStandard: false,
	costRatio: 3.5,
};

const NUCLEAR_TIER: BuilderTierOption = {
	id: "nuclear",
	hasThinking: true,
	isStandard: false,
	costRatio: 14,
};

describe("readBuilderModel", () => {
	const original = Object.getOwnPropertyDescriptor(window, "localStorage");
	const values = new Map<string, string>();
	const PROJECT_ID = "6f1c2a52-8f3e-4b9a-9d55-0c6f6c1e2a10";
	const list: BuilderModelsResponse = {
		defaultTier: "nuclear",
		tiers: [STANDARD_TIER, NUCLEAR_TIER],
	};

	beforeEach(() => {
		values.clear();
		Object.defineProperty(window, "localStorage", {
			configurable: true,
			value: { getItem: (key: string) => values.get(key) ?? null },
		});
	});

	afterEach(() => {
		if (original) Object.defineProperty(window, "localStorage", original);
	});

	// Only a listed opaque tier key survives. Anything else (including retired Fast keys) falls back to the first tier.
	it.each([
		["a tier pick", "nuclear", "nuclear", list],
		["a retired Fast key", "standard", "standard-fast", list],
		["an unlisted tier pick", "standard", "high", list],
		["a legacy raw provider id", "standard", "anthropic/claude-opus-5.5", list],
		["no pick and no listed tier", undefined, null, { ...list, tiers: [] }],
	])("reads %s as %j", (_, expected, stored, models) => {
		if (stored !== null) {
			values.set(`${BUILDER_MODEL_STORAGE_KEY_PREFIX}${PROJECT_ID}`, stored);
		}
		expect(readBuilderModel(PROJECT_ID, models)).toBe(expected);
	});

	it("reads the first tier when storage is blocked", () => {
		Object.defineProperty(window, "localStorage", {
			configurable: true,
			get() {
				throw new Error("blocked");
			},
		});
		expect(readBuilderModel(null, list)).toBe("standard");
	});
});

describe("readBuilderThinking", () => {
	const original = Object.getOwnPropertyDescriptor(window, "localStorage");
	const values = new Map<string, string>();

	beforeEach(() => {
		values.clear();
		Object.defineProperty(window, "localStorage", {
			configurable: true,
			value: { getItem: (key: string) => values.get(key) ?? null },
		});
	});

	afterEach(() => {
		if (original) Object.defineProperty(window, "localStorage", original);
	});

	// The old control stored "normal". The API refuses it, so it must read as the default level.
	it.each([
		["the old two-level value as balanced", "normal", "balanced"],
		["a current level as itself", "deep", "deep"],
		["no stored value as balanced", null, "balanced"],
	])("reads %s", (_, stored, expected) => {
		if (stored !== null) {
			values.set(`${BUILDER_THINKING_STORAGE_KEY_PREFIX}new`, stored);
		}
		expect(readBuilderThinking(null)).toBe(expected);
	});
});

describe("hasThinkingControl", () => {
	const tiers = [STANDARD_TIER, HIGH_TIER];

	// The page sends a level only on true, and Deep costs more credits.
	it.each([
		["a High pick", tiers, "high", true],
		["a retired High Fast pick", tiers, "high-fast", false],
		["a Standard pick", tiers, "standard", false],
		["a legacy or unknown key", tiers, "legacy", false],
		["no tier pick: the picker hides", tiers, undefined, false],
		["a list that is not loaded", undefined, "high", false],
	])("answers for %s", (_, list, modelId, expected) => {
		expect(hasThinkingControl(list, modelId)).toBe(expected);
	});
});

describe("formatUsdMicros", () => {
	// 1 USD = 1,000,000 micros. The rounded 4-decimal value picks 4 or 2 decimals.
	it.each([
		[1_234, "$0.0012"],
		[999_949, "$0.9999"],
		[999_950, "$1.00"],
		[12_345_678, "$12.35"],
	])("formats %i micros as %s", (usdMicros, text) => {
		expect(formatUsdMicros(usdMicros, "en")).toBe(text);
	});
});

describe("copyToClipboard", () => {
	afterEach(() => {
		Reflect.deleteProperty(navigator, "clipboard");
		vi.restoreAllMocks();
	});

	it("writes the text and returns true", async () => {
		const writeText = vi.fn().mockResolvedValue(undefined);
		Object.defineProperty(navigator, "clipboard", {
			value: { writeText },
			configurable: true,
		});
		expect(await copyToClipboard("+ const a = 1;")).toBe(true);
		expect(writeText).toHaveBeenCalledWith("+ const a = 1;");
	});

	it("logs and returns false when the browser has no clipboard", async () => {
		// jsdom has no navigator.clipboard, so the write throws inside the try.
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		expect(await copyToClipboard("text")).toBe(false);
		expect(errorSpy).toHaveBeenCalledOnce();
	});
});

describe("previewSrcFor", () => {
	const previewUrl = "https://r-abcdef123456--p-p1.wanditpreview.app/?wt=t1";

	// The path comes from the route picker or from a message of the app frame. The origin and the token must never change.
	it.each([
		["/", previewUrl],
		["/login", "https://r-abcdef123456--p-p1.wanditpreview.app/login?wt=t1"],
		[
			"/posts?tab=new#top",
			"https://r-abcdef123456--p-p1.wanditpreview.app/posts?wt=t1&tab=new#top",
		],
		[
			"//evil.example/steal",
			"https://r-abcdef123456--p-p1.wanditpreview.app/steal?wt=t1",
		],
		[
			"https://evil.example/x?wt=stolen",
			"https://r-abcdef123456--p-p1.wanditpreview.app/x?wt=t1&wt=stolen",
		],
	])("%s gives %s", (path, src) => {
		expect(previewSrcFor(previewUrl, path)).toBe(src);
	});
});

describe("toCostCapsBody", () => {
	// The fields hold credits with at most 2 decimals; the API stores centi-credits (1 credit = 100 cc).
	it.each([
		[
			"50",
			"",
			"",
			{
				perTurnCapCredits: 5_000,
				monthlyCapCredits: null,
				appAiMonthlyCapCredits: null,
			},
		],
		[
			"",
			" 1000 ",
			"",
			{
				perTurnCapCredits: null,
				monthlyCapCredits: 100_000,
				appAiMonthlyCapCredits: null,
			},
		],
		[
			"10000",
			"",
			"",
			{
				perTurnCapCredits: 1_000_000,
				monthlyCapCredits: null,
				appAiMonthlyCapCredits: null,
			},
		],
		["10000.01", "", "", null],
		["0", "", "", null],
		["", "-3", "", null],
		[
			"1.5",
			"123.45",
			" 100 ",
			{
				perTurnCapCredits: 150,
				monthlyCapCredits: 12_345,
				appAiMonthlyCapCredits: 10_000,
			},
		],
		[
			"0.01",
			"",
			"0.01",
			{
				perTurnCapCredits: 1,
				monthlyCapCredits: null,
				appAiMonthlyCapCredits: 1,
			},
		],
		["1.234", "", "", null],
		["", "21474836.48", "", null],
		["", "ten", "", null],
		["", "", "1e3", null],
	])("turns %j, %j, and %j into %j", (perTurnCredits, monthlyCredits, appAiMonthlyCredits, body) => {
		expect(
			toCostCapsBody({ perTurnCredits, monthlyCredits, appAiMonthlyCredits }),
		).toEqual(body && { ...body, appAiDailyCapCredits: null });
	});

	it.each([
		["", null],
		["0.01", 1],
		[" 15.75 ", 1575],
		["21474836.47", 2147483647],
		["21474836.48", undefined],
		["0", undefined],
		["-1", undefined],
		["0.005", undefined],
		["abc", undefined],
	])("validates the daily AI limit %j without changing the other limits", (appAiDailyCredits, expected) => {
		const body = toCostCapsBody({
			perTurnCredits: "2",
			monthlyCredits: "40",
			appAiMonthlyCredits: "20",
			appAiDailyCredits,
		});
		expect(body).toEqual(
			expected === undefined
				? null
				: {
						perTurnCapCredits: 200,
						monthlyCapCredits: 4000,
						appAiMonthlyCapCredits: 2000,
						appAiDailyCapCredits: expected,
					},
		);
	});

	it("reads back a stored part-credit cap as a valid field text", () => {
		expect(costCapToDraft(12_345)).toBe("123.45");
		expect(costCapToDraft(null)).toBe("");
		expect(
			toCostCapsBody({
				perTurnCredits: costCapToDraft(12_345),
				monthlyCredits: costCapToDraft(null),
				appAiMonthlyCredits: costCapToDraft(null),
			}),
		).toEqual({
			perTurnCapCredits: 12_345,
			monthlyCapCredits: null,
			appAiMonthlyCapCredits: null,
			appAiDailyCapCredits: null,
		});
	});
});

describe("isThemeDraftStale", () => {
	const saved = buildAppThemeFile({
		selection: APP_THEME_TEMPLATE_SELECTION,
		origin: "template",
	});
	const draft = {
		theme: buildAppThemeFile({
			selection: { ...APP_THEME_TEMPLATE_SELECTION, mode: "dark" },
			origin: "user",
		}),
		basedOn: saved,
	};

	// A kept stale draft shows a theme in the preview that Save would write over a newer file.
	it.each([
		["the same saved file and no turn", false, saved, false],
		["a running turn", true, saved, true],
		["no saved file", true, undefined, false],
	])("with %s, drops the draft: %s", (_case, isStale, savedTheme, isTurnRunning) => {
		expect(isThemeDraftStale({ draft, savedTheme, isTurnRunning })).toBe(
			isStale,
		);
	});
});

describe("isSameThemeSource", () => {
	const seeds = {
		kind: "seeds",
		background: "#ffffff",
		foreground: "#111111",
		primary: "#1f6098",
	} satisfies AppThemeSource;
	const ardoise: AppThemeSource = { kind: "look", look: "ardoise" };
	// A wrong answer keeps an old name after a new look, or drops the AI name after a radius change.
	it.each<[string, boolean, AppThemeSource, AppThemeSource]>([
		["the same look", true, ardoise, { kind: "look", look: "ardoise" }],
		["another look", false, ardoise, { kind: "look", look: "brume" }],
		[
			"the same world",
			true,
			{ kind: "world", world: "promenade" },
			{ kind: "world", world: "promenade" },
		],
		["equal seeds", true, seeds, { ...seeds }],
		[
			"seeds with another primary",
			false,
			seeds,
			{ ...seeds, primary: "#aa0000" },
		],
		["a look after seeds", false, seeds, ardoise],
	])("with %s, keeps the name: %s", (_case, isSame, current, next) => {
		expect(isSameThemeSource(current, next)).toBe(isSame);
	});
});

describe("brandHexOf", () => {
	// The theme schema takes only lower-case `#rrggbb`. Any other text must not reach the draft.
	it.each([
		["#1F6098", "#1f6098"],
		["1f6098", "#1f6098"],
		[" #a0b1c2 ", "#a0b1c2"],
		["#fff", null],
		["#1f60988", null],
		["#gg0000", null],
		["blue", null],
		["", null],
	])("reads %j as %j", (text, hex) => {
		expect(brandHexOf(text)).toBe(hex);
	});
});

describe("publishSlugVerdict", () => {
	it("returns idle when not dirty or unchanged", () => {
		expect(
			publishSlugVerdict({
				slug: "Bad!",
				dirty: false,
				unchanged: false,
				checking: false,
				isError: false,
				availability: undefined,
			}),
		).toBe("idle");
		expect(
			publishSlugVerdict({
				slug: "booking-app",
				dirty: true,
				unchanged: true,
				checking: true,
				isError: true,
				availability: undefined,
			}),
		).toBe("idle");
	});

	it("checks syntax before error or availability and ignores stale slug responses", () => {
		expect(
			publishSlugVerdict({
				slug: "bad_slug",
				dirty: true,
				unchanged: false,
				checking: false,
				isError: true,
				availability: { slug: "other", available: true, reason: null },
			}),
		).toBe("invalid");
		expect(
			publishSlugVerdict({
				slug: "new-shop",
				dirty: true,
				unchanged: false,
				checking: false,
				isError: true,
				availability: undefined,
			}),
		).toBe("error");
		expect(
			publishSlugVerdict({
				slug: "new-shop",
				dirty: true,
				unchanged: false,
				checking: false,
				isError: false,
				availability: { slug: "old-shop", available: true, reason: null },
			}),
		).toBe("checking");
		expect(
			publishSlugVerdict({
				slug: "new-shop",
				dirty: true,
				unchanged: false,
				checking: true,
				isError: false,
				availability: { slug: "new-shop", available: true, reason: null },
			}),
		).toBe("checking");
	});

	it.each([
		[{ slug: "my-shop", available: true, reason: null }, "available"],
		[{ slug: "my-shop", available: false, reason: "taken" }, "taken"],
		[{ slug: "admin", available: false, reason: "reserved" }, "reserved"],
		[{ slug: "paypal", available: false, reason: "blocked" }, "blocked"],
		[{ slug: "my-shop", available: false, reason: null }, "taken"],
	] as const)("maps availability %j to %s", (availability, expected) => {
		expect(
			publishSlugVerdict({
				slug: availability.slug,
				dirty: true,
				unchanged: false,
				checking: false,
				isError: false,
				availability,
			}),
		).toBe(expected);
	});
});

describe("selectPrimaryCustomDomain", () => {
	const makeDomain = (
		overrides: Partial<PublishCustomDomain>,
	): PublishCustomDomain => ({
		id: crypto.randomUUID(),
		name: "example.com",
		source: "external",
		status: "active",
		isPrimary: false,
		...overrides,
	});

	it("prefers the primary active domain, falls back to first active, and picks first transitional", () => {
		const secondary = makeDomain({
			name: "secondary.com",
			status: "active",
			isPrimary: false,
		});
		const primary = makeDomain({
			name: "primary.com",
			status: "active",
			isPrimary: true,
		});
		const configuring = makeDomain({
			name: "pending.com",
			status: "configuring",
		});
		const failed = makeDomain({ name: "broken.com", status: "failed" });

		expect(
			selectPrimaryCustomDomain([secondary, configuring, primary, failed]),
		).toEqual({
			active: primary,
			configuring,
		});
		expect(selectPrimaryCustomDomain([secondary, failed])).toEqual({
			active: secondary,
			configuring: null,
		});
		expect(selectPrimaryCustomDomain([])).toEqual({
			active: null,
			configuring: null,
		});
	});
});
