// Curated preset palettes (contract §4) as one-click swatch cards. Applying
// records ONE set-tokens patch over all 11 token names + live-previews it;
// Save persists (spec §8). Active detection compares the panel's effective
// values (fonts normalized to curated ids, CSS colors converted to hex) to
// the preset.

import {
	type PageTokenName,
	PRESET_PALETTES,
	type PresetPalette,
} from "@wandit/contracts";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@wandit/ui/components/tooltip";
import { cn } from "@wandit/ui/lib/utils";
import { Moon, Sun } from "lucide-react";

import { useTranslation } from "@/lib/i18n";
import {
	type PageColorScheme,
	tokensEqual,
} from "../../lib/preview-editor/parse-tokens";
import { usePageEditor } from "../../lib/use-page-editor";

const CHIP_TOKENS: readonly PageTokenName[] = [
	"background",
	"primary",
	"accent",
	"secondary",
	"foreground",
];

function presetMatches(
	preset: PresetPalette,
	effective: Partial<Record<PageTokenName, string>>,
): boolean {
	return tokensEqual(effective, preset.values);
}

/** The active swatch follows the effective colors and fonts, including unsaved changes. */
export function PresetGrid({
	effective,
	colorScheme = null,
	disabled = false,
}: {
	effective: Partial<Record<PageTokenName, string>>;
	colorScheme?: PageColorScheme;
	disabled?: boolean;
}) {
	const { t } = useTranslation();
	const editor = usePageEditor();

	return (
		<div className="grid grid-cols-2 gap-2">
			{PRESET_PALETTES.map((preset) => {
				const active = presetMatches(preset, effective);
				const modeMismatch =
					colorScheme !== null && preset.mode !== colorScheme;
				const mismatchWarning = modeMismatch
					? t(
							preset.mode === "dark"
								? "workspace.page.editor.presetModeMismatchDark"
								: "workspace.page.editor.presetModeMismatchLight",
						)
					: null;
				const card = (
					<button
						key={preset.id}
						type="button"
						aria-pressed={active}
						aria-label={
							mismatchWarning
								? `${preset.name} — ${mismatchWarning}`
								: undefined
						}
						title={mismatchWarning ?? undefined}
						disabled={disabled}
						onClick={() => {
							if (disabled || active) return;
							editor.applyTokens({ ...preset.values }, { ...preset.values });
						}}
						className={cn(
							"flex min-w-0 flex-col gap-2 rounded-xl border bg-card p-2.5 text-start outline-none transition-[border-color,opacity,filter] hover:border-ember/40 focus-visible:ring-2 focus-visible:ring-ring/60 disabled:cursor-not-allowed disabled:opacity-50",
							modeMismatch &&
								"opacity-45 saturate-50 hover:opacity-80 focus-visible:opacity-100",
							active &&
								"border-ember bg-spark/10 ring-1 ring-ember/30 dark:border-spark dark:ring-spark/30",
						)}
					>
						<span className="flex items-center gap-1">
							<span
								className="min-w-0 flex-1 truncate font-grotesk font-semibold text-[13px]"
								title={preset.name}
							>
								{preset.name}
							</span>
							{preset.rtlFriendly ? (
								<span
									role="img"
									aria-label={t("workspace.page.editor.presetRtl")}
									title={t("workspace.page.editor.presetRtl")}
									className="grid size-4 shrink-0 place-items-center rounded-full bg-muted font-medium text-[10px] text-muted-foreground"
								>
									ع
								</span>
							) : null}
							{preset.mode === "dark" ? (
								<Moon
									aria-label={t("workspace.page.editor.presetDark")}
									className="size-3 shrink-0 text-muted-foreground"
								/>
							) : (
								<Sun
									aria-label={t("workspace.page.editor.presetLight")}
									className="size-3 shrink-0 text-muted-foreground"
								/>
							)}
						</span>
						<span className="flex h-6 overflow-hidden rounded-[7px] ring-1 ring-foreground/10">
							{CHIP_TOKENS.map((token) => (
								<span
									key={token}
									aria-hidden
									className="min-w-0 flex-1"
									style={{ backgroundColor: preset.values[token] }}
								/>
							))}
						</span>
					</button>
				);

				return modeMismatch ? (
					<Tooltip key={preset.id}>
						<TooltipTrigger asChild>{card}</TooltipTrigger>
						<TooltipContent>{mismatchWarning}</TooltipContent>
					</Tooltip>
				) : (
					card
				);
			})}
		</div>
	);
}
