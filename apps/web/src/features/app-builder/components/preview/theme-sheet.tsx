/**
 * The Thème sheet of a web project. It edits src/styles/theme.json with no agent turn.
 * web-preview.tsx lazy-loads it, because it holds the large contracts look catalog.
 * A control change resolves the theme in the browser with buildAppThemeFile. "Design with AI" asks the design route.
 * ThemeMockup shows the draft in the sheet. PreviewPanel also sends it to the preview iframe.
 * Save calls the theme PUT, and Generate calls the theme design POST, through theme.mutations.ts.
 */

import { ArrowCounterClockwiseIcon } from "@phosphor-icons/react/ArrowCounterClockwise";
import { ArrowUpRightIcon } from "@phosphor-icons/react/ArrowUpRight";
import { CaretDownIcon } from "@phosphor-icons/react/CaretDown";
import { CheckIcon } from "@phosphor-icons/react/Check";
import { CircleNotchIcon } from "@phosphor-icons/react/CircleNotch";
import { MoonStarsIcon } from "@phosphor-icons/react/MoonStars";
import { PaletteIcon } from "@phosphor-icons/react/Palette";
import { ShuffleIcon } from "@phosphor-icons/react/Shuffle";
import { SparkleIcon } from "@phosphor-icons/react/Sparkle";
import { SunIcon } from "@phosphor-icons/react/Sun";
import { XIcon } from "@phosphor-icons/react/X";
import {
	APP_BODY_FONT_IDS,
	APP_DISPLAY_FONT_IDS,
	APP_LOOK_IDS,
	APP_THEME_OPTIONS,
	type AppLookId,
	type AppThemeCategory,
	type AppThemeFile,
	type AppThemePalette,
	type AppThemeSelection,
	appThemeNameSchema,
	buildAppThemeFile,
	coherentSelection,
	designAppThemeBodySchema,
	type GetAppThemeResponse,
	randomSelection,
} from "@wandit/contracts/v2/app-theme";
import {
	APP_FONTS,
	APP_HUES,
	APP_LOOK_FAMILIES,
	APP_LOOKS,
	APP_THEME_CATEGORIES,
} from "@wandit/contracts/v2/app-theme-catalog";
import { parseColor, toHex } from "@wandit/contracts/v2/app-theme-color";
import { Sentry } from "@wandit/observability/browser";
import { Button } from "@wandit/ui/components/button";
import { Input } from "@wandit/ui/components/input";
import {
	Select,
	SelectContent,
	SelectGroup,
	SelectItem,
	SelectLabel,
	SelectTrigger,
	SelectValue,
} from "@wandit/ui/components/select";
import {
	Sheet,
	SheetClose,
	SheetContent,
	SheetDescription,
	SheetFooter,
	SheetHeader,
	SheetTitle,
} from "@wandit/ui/components/sheet";
import { Textarea } from "@wandit/ui/components/textarea";
import { useIsMobile } from "@wandit/ui/hooks/use-mobile";
import { cn } from "@wandit/ui/lib/utils";
import {
	type KeyboardEvent,
	type ReactNode,
	useEffect,
	useId,
	useState,
} from "react";
import { toast } from "sonner";

import { Spark } from "@/components/logo";
import { KeycapButton } from "@/features/landing";
import { getApiErrorMessage, isApiClientError } from "@/lib/api-client";
import { formatNumber, useTranslation } from "@/lib/i18n";
import { useDesignAppTheme, useSaveAppTheme } from "../../api/theme.mutations";
import { brandHexOf, isSameThemeSource } from "../../lib/helpers";
import ThemeMockup from "../chat/request-tray/theme-mockup";
import { PANEL_INPUT_CLASS } from "../more/panel-shell";
import { SegmentedControl } from "../shell/segmented-control";
import { IconAction } from "../shell/top-bar";

/** Props of the lazy sheet. web-preview.tsx owns the open state and the draft. */
export type ThemeSheetProps = {
	/** The open project. Save writes its theme. */
	projectId: string;
	open: boolean;
	/** Closes the sheet on the X or on Escape. WebPreview then drops the draft. */
	onClose: () => void;
	/** The theme GET answer: the saved theme.json, the card of its world, and its head commit. */
	saved: GetAppThemeResponse;
	/** The draft that the preview shows, or null. With null, the controls show the saved theme. */
	draft: AppThemeFile | null;
	/** Sets or clears the draft. WebPreview passes the draft to PreviewPanel, which posts it to the preview iframe. */
	onDraftChange: (draft: AppThemeFile | null) => void;
	/** True while a turn runs. The controls and the buttons are disabled then. */
	isReadOnly: boolean;
};

/** The look ids of each family, in catalog order. The Look select shows one group per family. */
const LOOKS_BY_FAMILY = APP_LOOK_FAMILIES.map((family) => ({
	family,
	lookIds: APP_LOOK_IDS.filter((id) => APP_LOOKS[id].family === family),
}));

/**
 * The choices of the industry filter of the Look row. "other" is the fallback of the deal, not an industry.
 * The catalog spec gives each category 4 looks or more, so no choice shows an empty list.
 */
const INDUSTRY_FILTERS = APP_THEME_CATEGORIES.filter(
	(category): category is Exclude<AppThemeCategory, "other"> =>
		category !== "other",
);

/** The example briefs of "Design with AI". A chip puts its localized text in the field. */
const DESIGN_EXAMPLES = ["clinic", "hotel", "school", "law"] as const;

/** The prompt limit of the design route body. The field stops there, so a long brief never gets a 400. */
const DESIGN_PROMPT_MAX_LENGTH =
	designAppThemeBodySchema.shape.prompt.maxLength ?? undefined;

/** The choices of the Font row: the look font, then the body faces. */
const FONT_CHOICES = ["look", ...APP_BODY_FONT_IDS] as const;
/** The choices of the Display font row: the look font, then the display and the body faces. */
const DISPLAY_FONT_CHOICES = ["look", ...APP_DISPLAY_FONT_IDS] as const;
/** The display faces first: a heading face is the usual pick of this row. */
const DISPLAY_FONT_GROUPS = [
	APP_DISPLAY_FONT_IDS.filter((id) => APP_FONTS[id].role === "display"),
	APP_DISPLAY_FONT_IDS.filter((id) => APP_FONTS[id].role === "body"),
] as const;

/** The sheet. It never boots a sandbox: Save answers PREVIEW_NOT_RUNNING when the preview is off. */
export default function ThemeSheet({
	projectId,
	open,
	onClose,
	saved,
	draft,
	onDraftChange,
	isReadOnly,
}: ThemeSheetProps) {
	const { t, locale } = useTranslation();
	const isMobile = useIsMobile();
	const save = useSaveAppTheme(projectId);
	const design = useDesignAppTheme(projectId);
	const current = draft ?? saved.theme;
	const { selection } = current;
	const palette = current.resolved[selection.mode];
	const saveError =
		save.error === null ? null : saveErrorText(save.error, draft !== null, t);
	const designError =
		design.error === null ? null : designErrorText(design.error, t);
	// The controls lock during a save and during a design. A change then would be lost under the answer.
	const isLocked = isReadOnly || save.isPending || design.isPending;
	const [prompt, setPrompt] = useState("");
	const designHintId = useId();
	const canDesign = !isLocked && prompt.trim() !== "";
	// The industry of the Look row filter. "all" shows every look.
	const [industry, setIndustry] = useState<AppThemeCategory | "all">("all");
	// A family with no look of the industry hides.
	// `some` and not `includes`: each look keeps its own literal `fits` list, so on their union `includes` takes `never`.
	const shownFamilies = LOOKS_BY_FAMILY.map(({ family, lookIds }) => ({
		family,
		lookIds: lookIds.filter(
			(id) =>
				industry === "all" ||
				APP_LOOKS[id].fits.some((fit) => fit === industry),
		),
	})).filter(({ lookIds }) => lookIds.length > 0);
	// The look of the selection. A world or a seeds source has none.
	const selectedLook =
		selection.source.kind === "look" ? selection.source.look : undefined;
	// The resolved theme includes custom colors and fonts that the catalog does not show.
	const currentTheme = (
		<>
			{/* ThemeMockup needs room for the sidebar, the chart and the action. Hide it only on very narrow screens. */}
			<span
				aria-hidden
				className="@max-[234px]/look:hidden h-28 w-[48%] min-w-[152px] shrink-0 overflow-hidden rounded-lg border"
			>
				<ThemeMockup theme={current} />
			</span>
			<span className="flex min-w-0 flex-1 flex-col gap-1 text-start">
				<span
					dir="auto"
					title={current.name}
					className="truncate font-bold text-[15px] text-foreground"
				>
					{current.name}
				</span>
				<span className="truncate font-sans text-muted-foreground text-xs">
					{current.resolved.fonts.display.family}
				</span>
				<span aria-hidden className="mt-1.5 flex gap-1">
					{(["primary", "foreground", "card", "canvas"] as const).map(
						(slot) => (
							<span
								key={slot}
								className="size-3.5 rounded-[5px] ring-1 ring-foreground/10 ring-inset"
								style={{ backgroundColor: palette[slot] }}
							/>
						),
					)}
				</span>
			</span>
		</>
	);

	// A close drops the draft, so a reopen must not show the error of its last save.
	// A pending save settles first: its success still clears the draft and shows the toast.
	useEffect(() => {
		if (!open && !save.isPending) save.reset();
	}, [open, save.isPending, save.reset]);

	// A close or a turn drops the draft. A design that ends after it must not make a draft or a toast.
	// The reset removes the success callback of the pending design. The credits still refetch.
	useEffect(() => {
		if (!open || isReadOnly) design.reset();
	}, [open, isReadOnly, design.reset]);

	function applySelection(next: AppThemeSelection) {
		// A new change makes the errors of the last save and of the last design old.
		save.reset();
		design.reset();
		let file: AppThemeFile;
		try {
			file = buildAppThemeFile({
				selection: next,
				origin: "user",
				world: saved.world ?? undefined,
				// The same source keeps the name, for example a name of the AI designer, after a radius change.
				// A new source takes its default name: the look name, the world name, or "Brand colors".
				name: isSameThemeSource(selection.source, next.source)
					? current.name
					: undefined,
			});
		} catch (error) {
			// Only a world source without its world card throws. The GET sends the card, so this is a server bug.
			Sentry.captureException(error, {
				tags: { source: "theme-sheet" },
				extra: { sourceKind: next.source.kind },
			});
			toast.error(t("errors.generic"));
			return;
		}
		onDraftChange(file);
	}

	const change = (patch: Partial<AppThemeSelection>) =>
		applySelection({ ...selection, ...patch });

	function pickLook(lookId: AppLookId) {
		const { defaults } = APP_LOOKS[lookId];
		// A look shows as designed, as its icon in the Look select: its mode, colors, fonts, corners, border, and shadow.
		// The layout stays. coherentSelection fixes a layout value that clashes with the new mode, as a contrast sidebar on a dark page.
		applySelection(
			coherentSelection({
				...selection,
				source: { kind: "look", look: lookId },
				mode: defaults.mode,
				primary: "look",
				font: "look",
				displayFont: "look",
				radius: defaults.radius,
				border: defaults.border,
				shadow: defaults.shadow,
				shadowStyle: defaults.shadowStyle,
			}),
		);
	}

	function saveDraft() {
		if (draft === null) return;
		// Only a seeds theme (from the AI designer or a brand) has its own name. A look or a world keeps its catalog name.
		// The PUT refuses control characters, which the file schema allows. The server then writes "Brand colors".
		const name =
			draft.selection.source.kind === "seeds" &&
			appThemeNameSchema.safeParse(draft.name).success
				? draft.name
				: undefined;
		save.mutate(
			{ selection: draft.selection, expectedHeadSha: saved.headSha, name },
			{
				onSuccess: (answer) => {
					onDraftChange(null);
					toast.success(
						t("appBuilder.theme.saved", { name: answer.theme.name }),
					);
				},
			},
		);
	}

	function designTheme() {
		if (!canDesign) return;
		// A new design makes the error of the last save old. The new mutation clears the old design error.
		save.reset();
		design.mutate(
			{
				prompt: prompt.trim(),
				current: { name: current.name, selection },
			},
			{
				onSuccess: (answer) => {
					// The field keeps its text, so the user can edit the brief and generate again.
					onDraftChange(answer.theme);
					toast.success(
						t("appBuilder.theme.design.designed", { name: answer.theme.name }),
					);
				},
			},
		);
	}

	function onPromptKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
		// Cmd+Enter or Ctrl+Enter generates. A plain Enter writes a new line. Enter that ends an IME composition does nothing.
		if (
			event.key !== "Enter" ||
			!(event.metaKey || event.ctrlKey) ||
			event.nativeEvent.isComposing
		) {
			return;
		}
		event.preventDefault();
		designTheme();
	}

	const resolvedPrimary = parseColor(palette.primary);
	// The resolver writes only valid colors, so the black fallback never shows.
	const resolvedPrimaryHex =
		resolvedPrimary === null ? "#000000" : toHex(resolvedPrimary);

	return (
		<Sheet
			open={open}
			modal={false}
			onOpenChange={(next) => {
				if (!next) onClose();
			}}
		>
			<SheetContent
				// A phone needs part of the live preview above the controls. Closing the sheet discards the draft.
				side={isMobile ? "bottom" : "right"}
				showCloseButton={false}
				// The preview stays usable: a click in the app or in the builder keeps the sheet open.
				onInteractOutside={(event) => event.preventDefault()}
				className={cn(
					"gap-0 overflow-hidden bg-card p-0 text-foreground motion-reduce:animate-none",
					isMobile
						? "h-[70dvh] rounded-t-[20px] shadow-[0_-12px_44px_-12px_rgb(11_16_51/0.3)]"
						: "inset-y-2 end-2 h-auto w-full max-w-[416px] rounded-[20px] border shadow-panel sm:max-w-[416px]",
				)}
			>
				<SheetHeader className="relative isolate shrink-0 gap-3 overflow-hidden bg-night px-4 py-4 text-paper sm:px-5 [@media(max-height:480px)]:py-2">
					<Spark className="pointer-events-none absolute -end-5 -top-10 -z-10 size-44 -rotate-12 fill-none stroke-spark/15 [stroke-width:1.5px] [&_path]:[vector-effect:non-scaling-stroke]" />
					<div className="flex items-center gap-3">
						<span className="grid size-10 shrink-0 place-items-center rounded-xl bg-spark text-night">
							<PaletteIcon aria-hidden weight="duotone" className="size-6" />
						</span>
						<div className="min-w-0 flex-1">
							<SheetTitle className="font-bold font-grotesk text-paper text-xl leading-tight tracking-tight rtl:tracking-normal">
								{t("appBuilder.theme.title")}
							</SheetTitle>
							<p className="flex items-center gap-2 text-paper/75 text-xs leading-relaxed">
								<span dir="auto" title={current.name} className="truncate">
									{current.name}
								</span>
								{draft !== null ? (
									<span className="inline-flex shrink-0 items-center gap-1.5 font-medium text-spark">
										<span
											aria-hidden
											className="size-1.5 rounded-full bg-spark"
										/>
										{t("appBuilder.theme.unsaved")}
									</span>
								) : null}
							</p>
						</div>
						<SheetClose
							aria-label={t("appBuilder.theme.close")}
							className="grid size-8 shrink-0 place-items-center rounded-xl bg-white/10 text-paper outline-none transition-colors hover:bg-white/20 focus-visible:ring-2 focus-visible:ring-spark"
						>
							<XIcon aria-hidden weight="bold" className="size-4" />
						</SheetClose>
					</div>
					<SheetDescription className="text-pretty text-[13px] text-paper/80 leading-snug [@media(max-height:480px)]:sr-only">
						{t("appBuilder.theme.description")}
					</SheetDescription>
				</SheetHeader>
				<div className="scroll-warm min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 sm:px-5">
					{isReadOnly ? (
						<p
							role="status"
							className="mb-4 rounded-xl bg-spark/15 px-3.5 py-2.5 font-medium text-[13px] leading-snug"
						>
							{t("appBuilder.theme.turnRunning")}
						</p>
					) : null}
					{/* A disabled fieldset disables every control inside it, also the segmented groups. */}
					{/* The controls also lock during a save and a design. A change resets the save, and then its success never runs. */}
					<fieldset
						disabled={isLocked}
						className={cn(
							"flex min-w-0 flex-col gap-4 transition-opacity",
							isReadOnly && "opacity-55",
						)}
					>
						{/* Keep the manual controls in view until the user wants to describe a design. */}
						<details className="group/design rounded-2xl border border-spark/35 bg-spark/10 open:bg-background">
							<summary className="flex min-h-12 cursor-pointer list-none items-center gap-2.5 rounded-2xl px-3 py-2 font-bold font-grotesk text-[15px] leading-snug outline-none hover:bg-spark/10 focus-visible:ring-2 focus-visible:ring-ring/60 [&::-webkit-details-marker]:hidden">
								<span className="grid size-7 shrink-0 place-items-center rounded-[10px] bg-night text-spark dark:bg-accent">
									<SparkleIcon weight="fill" aria-hidden className="size-4" />
								</span>
								{design.isPending
									? t("appBuilder.theme.design.generating")
									: t("appBuilder.theme.design.label")}
								<CaretDownIcon
									aria-hidden
									weight="bold"
									className="ms-auto size-3.5 shrink-0 text-muted-foreground group-open/design:rotate-180 motion-safe:transition-transform"
								/>
							</summary>
							<div className="flex flex-col gap-2.5 px-3 pb-3">
								<Textarea
									aria-label={t("appBuilder.theme.design.label")}
									aria-describedby={designHintId}
									// The user writes the brief in any language.
									dir="auto"
									rows={3}
									value={prompt}
									maxLength={DESIGN_PROMPT_MAX_LENGTH}
									placeholder={t("appBuilder.theme.design.placeholder")}
									onChange={(event) => setPrompt(event.target.value)}
									onKeyDown={onPromptKeyDown}
									className={cn(
										PANEL_INPUT_CLASS,
										"h-auto max-h-40 min-h-20 resize-none rounded-xl py-2.5 text-base leading-snug md:text-sm dark:bg-card",
									)}
								/>
								<div className="grid grid-cols-2 gap-1.5">
									{DESIGN_EXAMPLES.map((example) => {
										const brief = t(
											`appBuilder.theme.design.examples.${example}`,
										);
										return (
											<button
												key={example}
												type="button"
												onClick={() => setPrompt(brief)}
												className="group flex items-center justify-between gap-1 rounded-[10px] border bg-card px-2 py-1.5 text-start font-grotesk font-medium text-ink-soft text-xs leading-snug outline-none transition-colors hover:border-ember/40 hover:bg-cream/40 focus-visible:ring-2 focus-visible:ring-ring/50 dark:hover:bg-accent"
											>
												{brief}
												<ArrowUpRightIcon
													aria-hidden
													className="size-3.5 shrink-0 text-ember-text transition-transform motion-safe:group-hover:-translate-y-0.5 rtl:-scale-x-100"
												/>
											</button>
										);
									})}
								</div>
								<p
									id={designHintId}
									className="text-muted-foreground text-xs leading-snug"
								>
									{t("appBuilder.theme.design.hint")}
								</p>
								<Button
									size="sm"
									disabled={!canDesign}
									onClick={designTheme}
									aria-describedby={designHintId}
									className="w-full bg-night font-semibold text-[13px] text-paper shadow-key hover:bg-night/90 disabled:opacity-60 dark:bg-muted dark:hover:bg-accent"
								>
									{design.isPending ? (
										<CircleNotchIcon
											aria-hidden
											className="motion-safe:animate-spin"
										/>
									) : (
										<SparkleIcon
											aria-hidden
											weight="fill"
											className="text-spark"
										/>
									)}
									{design.isPending
										? t("appBuilder.theme.design.generating")
										: t("appBuilder.theme.design.generate")}
								</Button>
							</div>
						</details>
						{/* The error stays visible even if the user closes the brief during generation. */}
						{designError !== null ? (
							<p
								role="alert"
								className="font-sans text-destructive text-xs leading-snug"
							>
								{designError}
							</p>
						) : null}
						<div className="flex flex-col gap-2">
							<div className="flex items-center justify-between gap-2">
								<h3 className="font-bold font-grotesk text-[15px]">
									{t("appBuilder.theme.fields.look")}
								</h3>
								<Select
									value={industry}
									// The fieldset does not lock a Radix Select. Radix opens it on pointerdown, and its list is a portal.
									disabled={isLocked}
									onValueChange={(value) =>
										setIndustry(
											INDUSTRY_FILTERS.find((category) => category === value) ??
												"all",
										)
									}
								>
									<SelectTrigger
										aria-label={t("appBuilder.theme.industry")}
										className={cn(
											SELECT_TRIGGER_CLASS,
											"w-auto max-w-[75%] data-[size=default]:h-8",
										)}
									>
										<SelectValue />
									</SelectTrigger>
									<SelectContent position="popper">
										<SelectItem value="all">
											{t("appBuilder.theme.allIndustries")}
										</SelectItem>
										{INDUSTRY_FILTERS.map((category) => (
											<SelectItem key={category} value={category}>
												{t(`appBuilder.theme.categories.${category}`)}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</div>
							<Select
								// A world or a seeds theme has no look: the empty value shows the placeholder.
								value={selectedLook ?? ""}
								disabled={isLocked}
								onValueChange={(value) => {
									const lookId = APP_LOOK_IDS.find((id) => id === value);
									if (lookId !== undefined) pickLook(lookId);
								}}
							>
								<SelectTrigger
									aria-label={t("appBuilder.theme.fields.look")}
									className={cn(
										SELECT_TRIGGER_CLASS,
										"@container/look rounded-2xl p-2 data-[size=default]:h-auto *:data-[slot=select-value]:min-w-0 *:data-[slot=select-value]:flex-1 *:data-[slot=select-value]:gap-3",
									)}
								>
									{/* The trigger draws the theme on screen itself: its look can be outside the industry filter, */}
									{/* and a world or a seeds theme has no item. */}
									<SelectValue placeholder={currentTheme}>
										{currentTheme}
									</SelectValue>
								</SelectTrigger>
								<SelectContent
									position="popper"
									className="max-h-[min(28rem,var(--radix-select-content-available-height))]"
								>
									{shownFamilies.map(({ family, lookIds }) => (
										<SelectGroup key={family}>
											<SelectLabel>
												{t(`appBuilder.theme.families.${family}`)}
											</SelectLabel>
											{lookIds.map((lookId) => (
												<SelectItem key={lookId} value={lookId}>
													<LookPreview
														palette={
															APP_LOOKS[lookId].palette[
																APP_LOOKS[lookId].defaults.mode
															]
														}
													/>
													{APP_LOOKS[lookId].name}
												</SelectItem>
											))}
										</SelectGroup>
									))}
								</SelectContent>
							</Select>
						</div>
						<Row label={t("appBuilder.theme.fields.mode")}>
							<SegmentedControl
								ariaLabel={t("appBuilder.theme.fields.mode")}
								value={selection.mode}
								options={APP_THEME_OPTIONS.mode.map((mode) => ({
									value: mode,
									label: t(`appBuilder.theme.options.mode.${mode}`),
									icon: mode === "light" ? SunIcon : MoonStarsIcon,
								}))}
								onChange={(mode) => change({ mode })}
								className="w-full *:h-8 *:flex-1"
							/>
						</Row>
						<Row label={t("appBuilder.theme.fields.primary")}>
							{/* The look color and the 17 hues fill two equal rows. */}
							<div className="grid grid-cols-9 justify-items-center gap-1">
								<ColorDot
									color={lookPrimaryOf(selection, saved.world, palette.primary)}
									label={t("appBuilder.theme.fromLook")}
									isSelected={selection.primary === "look"}
									onClick={() => change({ primary: "look" })}
								/>
								{APP_THEME_OPTIONS.hue.map((hue) => (
									<ColorDot
										key={hue}
										color={APP_HUES[hue][selection.mode]}
										label={t(`appBuilder.theme.hues.${hue}`)}
										isSelected={selection.primary === hue}
										onClick={() => change({ primary: hue })}
									/>
								))}
							</div>
							<BrandColorField
								primary={selection.primary}
								pickerHex={brandHexOf(selection.primary) ?? resolvedPrimaryHex}
								onChange={(primary) => change({ primary })}
							/>
						</Row>
						<hr />
						<Row label={t("appBuilder.theme.fields.font")}>
							<Select
								value={selection.font}
								// The fieldset does not lock a Radix Select. Radix opens it on pointerdown, and its list is a portal.
								disabled={isLocked}
								onValueChange={(value) => {
									const font = FONT_CHOICES.find((choice) => choice === value);
									if (font !== undefined) change({ font });
								}}
							>
								<SelectTrigger
									aria-label={t("appBuilder.theme.fields.font")}
									className={SELECT_TRIGGER_CLASS}
								>
									<SelectValue />
								</SelectTrigger>
								<SelectContent position="popper">
									<SelectItem value="look">
										{t("appBuilder.theme.fromLook")}
									</SelectItem>
									{APP_BODY_FONT_IDS.map((id) => (
										<SelectItem key={id} value={id}>
											{APP_FONTS[id].family}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</Row>
						<Row label={t("appBuilder.theme.fields.displayFont")}>
							<Select
								value={selection.displayFont}
								disabled={isLocked}
								onValueChange={(value) => {
									const displayFont = DISPLAY_FONT_CHOICES.find(
										(choice) => choice === value,
									);
									if (displayFont !== undefined) change({ displayFont });
								}}
							>
								<SelectTrigger
									aria-label={t("appBuilder.theme.fields.displayFont")}
									className={SELECT_TRIGGER_CLASS}
								>
									<SelectValue />
								</SelectTrigger>
								<SelectContent position="popper">
									<SelectItem value="look">
										{t("appBuilder.theme.fromLook")}
									</SelectItem>
									{DISPLAY_FONT_GROUPS.map((ids, index) => (
										<SelectGroup key={ids[0] ?? index}>
											<SelectLabel>
												{t(
													index === 0
														? "appBuilder.theme.fontGroups.display"
														: "appBuilder.theme.fontGroups.body",
												)}
											</SelectLabel>
											{ids.map((id) => (
												<SelectItem key={id} value={id}>
													{APP_FONTS[id].family}
												</SelectItem>
											))}
										</SelectGroup>
									))}
								</SelectContent>
							</Select>
						</Row>
						<SegmentRow
							label={t("appBuilder.theme.fields.scale")}
							value={selection.scale}
							values={APP_THEME_OPTIONS.scale}
							labelOf={(scale) => t(`appBuilder.theme.options.scale.${scale}`)}
							onChange={(scale) => change({ scale })}
						/>
						<hr />
						<SegmentRow
							label={t("appBuilder.theme.fields.radius")}
							value={selection.radius}
							values={APP_THEME_OPTIONS.radius}
							labelOf={(radius) =>
								t(`appBuilder.theme.options.radius.${radius}`)
							}
							onChange={(radius) => change({ radius })}
						/>
						<SegmentRow
							label={t("appBuilder.theme.fields.border")}
							value={selection.border}
							values={APP_THEME_OPTIONS.border}
							// The values are px widths. Intl writes the decimal mark of the locale, for example 1,5 in French.
							labelOf={(border) =>
								t("appBuilder.theme.borderValue", {
									value: formatNumber(Number(border), locale),
								})
							}
							onChange={(border) => change({ border })}
						/>
						<SegmentRow
							label={t("appBuilder.theme.fields.shadow")}
							value={selection.shadow}
							values={APP_THEME_OPTIONS.shadow}
							labelOf={(shadow) =>
								t(`appBuilder.theme.options.shadow.${shadow}`)
							}
							onChange={(shadow) => change({ shadow })}
						/>
						<SegmentRow
							label={t("appBuilder.theme.fields.shadowStyle")}
							value={selection.shadowStyle}
							values={APP_THEME_OPTIONS.shadowStyle}
							labelOf={(shadowStyle) =>
								t(`appBuilder.theme.options.shadowStyle.${shadowStyle}`)
							}
							onChange={(shadowStyle) => change({ shadowStyle })}
						/>
						<hr />
						<SegmentRow
							label={t("appBuilder.theme.fields.content")}
							value={selection.content}
							values={APP_THEME_OPTIONS.content}
							labelOf={(content) =>
								t(`appBuilder.theme.options.content.${content}`)
							}
							onChange={(content) => change({ content })}
						/>
						<SegmentRow
							label={t("appBuilder.theme.fields.sidebarStyle")}
							value={selection.sidebarStyle}
							values={APP_THEME_OPTIONS.sidebarStyle}
							labelOf={(sidebarStyle) =>
								t(`appBuilder.theme.options.sidebarStyle.${sidebarStyle}`)
							}
							onChange={(sidebarStyle) => change({ sidebarStyle })}
						/>
						<SegmentRow
							label={t("appBuilder.theme.fields.sidebarCollapse")}
							value={selection.sidebarCollapse}
							values={APP_THEME_OPTIONS.sidebarCollapse}
							labelOf={(sidebarCollapse) =>
								t(`appBuilder.theme.options.sidebarCollapse.${sidebarCollapse}`)
							}
							onChange={(sidebarCollapse) => change({ sidebarCollapse })}
						/>
						<SegmentRow
							label={t("appBuilder.theme.fields.sidebarStart")}
							value={selection.sidebarStart}
							values={APP_THEME_OPTIONS.sidebarStart}
							labelOf={(sidebarStart) =>
								t(`appBuilder.theme.options.sidebarStart.${sidebarStart}`)
							}
							onChange={(sidebarStart) => change({ sidebarStart })}
						/>
						<SegmentRow
							label={t("appBuilder.theme.fields.sidebarTone")}
							value={selection.sidebarTone}
							values={APP_THEME_OPTIONS.sidebarTone}
							labelOf={(sidebarTone) =>
								t(`appBuilder.theme.options.sidebarTone.${sidebarTone}`)
							}
							onChange={(sidebarTone) => change({ sidebarTone })}
						/>
						<SegmentRow
							label={t("appBuilder.theme.fields.activeItem")}
							value={selection.activeItem}
							values={APP_THEME_OPTIONS.activeItem}
							labelOf={(activeItem) =>
								t(`appBuilder.theme.options.activeItem.${activeItem}`)
							}
							onChange={(activeItem) => change({ activeItem })}
						/>
						<SegmentRow
							label={t("appBuilder.theme.fields.header")}
							value={selection.header}
							values={APP_THEME_OPTIONS.header}
							labelOf={(header) =>
								t(`appBuilder.theme.options.header.${header}`)
							}
							onChange={(header) => change({ header })}
						/>
						<SegmentRow
							label={t("appBuilder.theme.fields.userMenu")}
							value={selection.userMenu}
							values={APP_THEME_OPTIONS.userMenu}
							labelOf={(userMenu) =>
								t(`appBuilder.theme.options.userMenu.${userMenu}`)
							}
							onChange={(userMenu) => change({ userMenu })}
						/>
						<SegmentRow
							label={t("appBuilder.theme.fields.frame")}
							value={selection.frame}
							values={APP_THEME_OPTIONS.frame}
							labelOf={(frame) => t(`appBuilder.theme.options.frame.${frame}`)}
							onChange={(frame) => change({ frame })}
						/>
						<hr />
						<Row label={t("appBuilder.theme.fields.icons")}>
							{/* Six translated labels do not fit a narrow sheet. The select shows each icon at its actual weight. */}
							<Select
								value={selection.icons}
								// The fieldset does not lock a Radix Select. Radix opens it on pointerdown, and its list is a portal.
								disabled={isLocked}
								onValueChange={(value) => {
									const icons = APP_THEME_OPTIONS.icons.find(
										(option) => option === value,
									);
									if (icons !== undefined) change({ icons });
								}}
							>
								<SelectTrigger
									aria-label={t("appBuilder.theme.fields.icons")}
									className={SELECT_TRIGGER_CLASS}
								>
									<SelectValue />
								</SelectTrigger>
								<SelectContent position="popper">
									{APP_THEME_OPTIONS.icons.map((icons) => (
										<SelectItem key={icons} value={icons}>
											<PaletteIcon
												aria-hidden
												weight={icons}
												className="size-4"
											/>
											{t(`appBuilder.theme.options.icons.${icons}`)}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</Row>
						<SegmentRow
							label={t("appBuilder.theme.fields.navIcon")}
							value={selection.navIcon}
							values={APP_THEME_OPTIONS.navIcon}
							labelOf={(navIcon) =>
								t(`appBuilder.theme.options.navIcon.${navIcon}`)
							}
							onChange={(navIcon) => change({ navIcon })}
						/>
					</fieldset>
				</div>
				<SheetFooter className="shrink-0 gap-2 border-t bg-background px-4 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))] sm:px-5">
					{saveError !== null ? (
						<p
							role="alert"
							className="max-h-[20dvh] overflow-y-auto font-sans text-destructive text-xs leading-snug [overflow-wrap:anywhere]"
						>
							{saveError}
						</p>
					) : null}
					<div className="flex flex-wrap items-center gap-2">
						<Button
							variant="outline"
							disabled={isLocked}
							onClick={() => applySelection(randomSelection(Math.random))}
							className={FOOTER_ACTION_CLASS}
						>
							<ShuffleIcon aria-hidden weight="bold" />
							{t("appBuilder.theme.random")}
						</Button>
						<Button
							variant="outline"
							disabled={isLocked || draft === null}
							onClick={() => {
								save.reset();
								design.reset();
								onDraftChange(null);
							}}
							className={FOOTER_ACTION_CLASS}
						>
							<ArrowCounterClockwiseIcon aria-hidden weight="bold" />
							{t("appBuilder.theme.reset")}
						</Button>
						<KeycapButton
							type="button"
							size="sm"
							disabled={isLocked || draft === null}
							onClick={saveDraft}
							className="min-w-24 flex-auto px-2 text-[13px] focus-visible:outline-night disabled:opacity-60 disabled:shadow-none dark:focus-visible:outline-white max-[380px]:[&_svg]:hidden"
						>
							{save.isPending ? (
								<CircleNotchIcon
									aria-hidden
									className="size-4 motion-safe:animate-spin"
								/>
							) : (
								<CheckIcon aria-hidden weight="bold" className="size-4" />
							)}
							{save.isPending
								? t("appBuilder.theme.saving")
								: t("appBuilder.theme.save")}
						</KeycapButton>
					</div>
				</SheetFooter>
			</SheetContent>
		</Sheet>
	);
}

// A long industry or font name must leave room for the dropdown arrow.
const SELECT_TRIGGER_CLASS = cn(
	PANEL_INPUT_CLASS,
	"w-full min-w-0 rounded-xl font-grotesk font-medium text-[13px] hover:border-foreground/30 focus-visible:ring-ring/30 *:data-[slot=select-value]:truncate dark:bg-background",
);

// Narrow phones keep all three action names. The icons return when the labels have room.
const FOOTER_ACTION_CLASS =
	"h-9 flex-1 border-input bg-card px-2 font-grotesk font-semibold text-[13px] shadow-raised has-[>svg]:px-2 dark:bg-card max-[380px]:[&_svg]:hidden";

/**
 * The clear message of a failed save, or null. The 409 codes of the theme PUT get the words of the sheet.
 * `hasDraft` is false when the draft is gone: a close, a turn, or a new saved theme dropped it.
 */
function saveErrorText(
	error: Error,
	hasDraft: boolean,
	t: ReturnType<typeof useTranslation>["t"],
): string | null {
	if (!hasDraft) {
		// The THEME_HEAD_MOVED refetch drops the draft when another place saved a different theme. The user must know.
		// Any other dropped draft has nothing to save again, so the error of its last save goes too.
		return isApiClientError(error) && error.code === "THEME_HEAD_MOVED"
			? t("appBuilder.theme.errors.changedElsewhere")
			: null;
	}
	if (isApiClientError(error)) {
		switch (error.code) {
			case "BUILDER_TURN_RUNNING":
				return t("appBuilder.theme.errors.turnRunning");
			case "BUILDER_TURN_WAITING":
				return t("appBuilder.theme.errors.turnWaiting");
			case "PREVIEW_NOT_RUNNING":
				return t("appBuilder.theme.errors.previewNotRunning");
			case "THEME_HEAD_MOVED":
				return t("appBuilder.theme.errors.headMoved");
		}
	}
	return getApiErrorMessage(error);
}

/**
 * The clear message of a failed design. The two codes of the design route get the words of the sheet.
 * Any other error gets the shared API message. A 402 also opens the billing modal in BaseService.
 */
function designErrorText(
	error: Error,
	t: ReturnType<typeof useTranslation>["t"],
): string {
	if (isApiClientError(error)) {
		switch (error.code) {
			case "THEME_DESIGN_FAILED":
				return t("appBuilder.theme.design.errors.failed");
			case "THEME_DESIGN_UNAVAILABLE":
				return t("appBuilder.theme.design.errors.unavailable");
		}
	}
	return getApiErrorMessage(error);
}

/**
 * The swatch of the "look" primary: the primary of the look, the accent of the world, or the
 * primary seed. `fallback` is the resolved primary, for a world source without its world card.
 */
function lookPrimaryOf(
	selection: AppThemeSelection,
	world: GetAppThemeResponse["world"],
	fallback: string,
): string {
	const { source } = selection;
	switch (source.kind) {
		case "look":
			return APP_LOOKS[source.look].palette[selection.mode].primary;
		case "world":
			return world?.preview.accent ?? fallback;
		case "seeds":
			return source.primary;
	}
}

/** One labeled row of the sheet. Each control carries the label as its accessible name too. */
function Row({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div className="flex flex-col gap-2">
			<p className="font-grotesk font-semibold text-foreground text-sm">
				{label}
			</p>
			{children}
		</div>
	);
}

/** A short row can hold up to five equal segments. */
function SegmentRow<Value extends string>({
	label,
	value,
	values,
	labelOf,
	onChange,
}: {
	label: string;
	value: Value;
	/** The options of the field, in APP_THEME_OPTIONS order. */
	values: readonly Value[];
	/** The shown text of one option. */
	labelOf: (value: Value) => string;
	onChange: (value: Value) => void;
}) {
	return (
		<Row label={label}>
			<SegmentedControl
				ariaLabel={label}
				value={value}
				onChange={onChange}
				options={values.map((option) => ({
					value: option,
					label: labelOf(option),
				}))}
				// A translated label can wrap on a small phone. The other buttons follow its height.
				className="w-full *:h-auto *:min-h-8 *:min-w-0 *:flex-1 *:self-stretch *:whitespace-normal *:px-1 *:py-1 *:text-xs *:leading-tight [&_span]:min-w-0 [&_span]:[overflow-wrap:anywhere]"
			/>
		</Row>
	);
}

/**
 * The icon of one look in the Look select: a small screen of the palette (canvas, a card, a text
 * line, and a primary bar). Spans only, because Radix puts it inside the item text span.
 */
function LookPreview({
	palette,
}: {
	/** Catalog colors for the default mode of this look. */
	palette: AppThemePalette;
}) {
	return (
		<span
			aria-hidden
			className="flex h-8 w-11 shrink-0 rounded-lg border border-foreground/15 p-[3px]"
			style={{ background: palette.canvas }}
		>
			<span
				className="flex flex-1 flex-col justify-between rounded-[4px] px-[3px] py-[3px]"
				style={{
					background: palette.card,
					border: `1px solid ${palette.border}`,
				}}
			>
				<span
					className="block h-[2px] w-3/5 rounded-full"
					style={{ background: palette.foreground }}
				/>
				<span
					className="block h-[4px] w-1/2 rounded-full"
					style={{ background: palette.primary }}
				/>
			</span>
		</span>
	);
}

/** One dot of the Primary row. The tooltip names the color. */
function ColorDot({
	color,
	label,
	isSelected,
	onClick,
}: {
	/** A CSS color: a hex or an oklch() of the catalog. */
	color: string;
	label: string;
	isSelected: boolean;
	onClick: () => void;
}) {
	return (
		<IconAction label={label}>
			<button
				type="button"
				aria-pressed={isSelected}
				onClick={onClick}
				className={cn(
					"grid aspect-square w-full max-w-9 place-items-center rounded-[11px] border-2 p-[2px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/60",
					isSelected
						? "border-foreground"
						: "border-transparent hover:border-foreground/30",
				)}
			>
				<span
					aria-hidden
					className="grid size-full place-items-center rounded-[7px] ring-1 ring-foreground/10 ring-inset"
					style={{ background: color }}
				>
					{isSelected ? (
						<CheckIcon
							aria-hidden
							weight="bold"
							className="size-3.5 rounded-full bg-white p-0.5 text-night"
						/>
					) : null}
				</span>
			</button>
		</IconAction>
	);
}

/**
 * The brand color of the Primary row: the native color picker and a hex field. A valid hex
 * applies at once; other text shows the error line and changes nothing.
 */
function BrandColorField({
	primary,
	pickerHex,
	onChange,
}: {
	/** The primary of the selection: "look", a hue id, or a brand hex. */
	primary: AppThemeSelection["primary"];
	/** The `#rrggbb` of the picker: the brand hex, or the resolved primary of the theme. */
	pickerHex: string;
	onChange: (primary: `#${string}`) => void;
}) {
	const { t } = useTranslation();
	const inputId = useId();
	const hintId = useId();
	const brandHex = brandHexOf(primary);
	const [text, setText] = useState(brandHex ?? "");
	const [shownPrimary, setShownPrimary] = useState(primary);
	// A dot, Random, Reset, or the picker changes the primary. The field then shows the new brand hex, or nothing.
	if (primary !== shownPrimary) {
		setShownPrimary(primary);
		setText(brandHex ?? "");
	}
	const isInvalid = text.trim() !== "" && brandHexOf(text) === null;

	function applyText(next: string) {
		setText(next);
		const hex = brandHexOf(next);
		if (hex !== null) onChange(hex);
	}

	return (
		<div className="mt-1.5">
			<label
				htmlFor={inputId}
				className="font-grotesk font-semibold text-foreground text-sm"
			>
				{t("appBuilder.theme.brandColor")}
			</label>
			<div className="mt-1.5 flex items-center gap-2">
				<span
					className="relative size-9 shrink-0 rounded-xl border border-foreground/15 shadow-raised focus-within:ring-2 focus-within:ring-ring/60"
					style={{ background: pickerHex }}
				>
					<input
						type="color"
						aria-label={t("appBuilder.theme.brandColorPicker")}
						value={pickerHex}
						onChange={(event) => applyText(event.target.value)}
						className="absolute inset-0 size-full cursor-pointer rounded-xl opacity-0"
					/>
				</span>
				<Input
					id={inputId}
					// A hex reads left to right in every locale.
					dir="ltr"
					value={text}
					placeholder={pickerHex}
					spellCheck={false}
					autoComplete="off"
					aria-invalid={isInvalid}
					aria-describedby={hintId}
					onChange={(event) => applyText(event.target.value)}
					className={cn(
						PANEL_INPUT_CLASS,
						"rounded-xl font-mono text-base tracking-normal md:text-[13px] dark:bg-background",
					)}
				/>
			</div>
			<p
				id={hintId}
				className={cn(
					"mt-1.5 text-xs leading-snug",
					isInvalid ? "text-destructive" : "text-muted-foreground",
				)}
			>
				{t(
					isInvalid
						? "appBuilder.theme.brandColorInvalid"
						: "appBuilder.theme.brandColorHint",
				)}
			</p>
		</div>
	);
}
