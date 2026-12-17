/**
 * The "Use this template" dialog: the cover, a name field, and the create
 * button. After the submit, the same dialog shows three steps until the
 * builder opens. pages/template-detail-page.tsx renders it and passes the
 * state of lib/hooks.ts. It calls the kit Dialog, Field, and Input.
 */
import { ArrowRightIcon } from "@phosphor-icons/react/ArrowRight";
import { CheckCircleIcon } from "@phosphor-icons/react/CheckCircle";
import { CircleNotchIcon } from "@phosphor-icons/react/CircleNotch";
import { WarningCircleIcon } from "@phosphor-icons/react/WarningCircle";
import { Button } from "@wandit/ui/components/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@wandit/ui/components/dialog";
import { Field, FieldError, FieldLabel } from "@wandit/ui/components/field";
import { Input } from "@wandit/ui/components/input";
import { cn } from "@wandit/ui/lib/utils";
import { useState } from "react";

import { KeycapButton } from "@/features/landing";
import { PROJECT_NAME_MAX_LENGTH } from "@/features/projects";
import { type TranslationKey, useTranslation } from "@/lib/i18n";
import type { StarterTemplate } from "../api/dto";
import {
	type StarterTemplateStartStage,
	starterTemplateCoverUrl,
} from "../lib/helpers";
import type { StarterTemplateStart } from "../lib/hooks";
import { StarterTemplateImage } from "./starter-template-image";

type StepStatus = "pending" | "active" | "done" | "failed";

// Each step gives its status for each stage after the submit. The list shows the steps in this order.
const STEPS = [
	{
		labelKey: "templates.start.steps.create",
		statusByStage: {
			creating: "active",
			copying: "done",
			copied: "done",
			failed: "done",
		},
	},
	{
		labelKey: "templates.start.steps.copy",
		statusByStage: {
			creating: "pending",
			copying: "active",
			copied: "done",
			failed: "failed",
		},
	},
	{
		labelKey: "templates.start.steps.open",
		statusByStage: {
			creating: "pending",
			copying: "pending",
			copied: "active",
			failed: "pending",
		},
	},
] as const satisfies readonly {
	labelKey: TranslationKey;
	statusByStage: Record<Exclude<StarterTemplateStartStage, "form">, StepStatus>;
}[];

// The one ember action of the dialog, as on the detail page. Night focus on the light sheet, white focus on the dark sheet.
const PRIMARY_KEYCAP_CLASS =
	"bg-ember text-white [--keycap-edge:var(--color-ember-deep)] focus-visible:outline-night dark:focus-visible:outline-white";

type UseTemplateDialogProps = {
	/** The catalog entry of the detail page. Its name fills the field at first. */
	starterTemplate: StarterTemplate;
	/** The flow state from `useStarterTemplateStart` of the page. */
	start: StarterTemplateStart;
};

/**
 * The form shows in the `form` stage. Every later stage shows the steps, and
 * the dialog then has no close button: the hook ignores Escape and a click outside.
 */
export function UseTemplateDialog({
	starterTemplate,
	start,
}: UseTemplateDialogProps) {
	const { t } = useTranslation();
	const [name, setName] = useState(starterTemplate.name);
	const trimmedName = name.trim();
	const { stage } = start;

	return (
		<Dialog open={start.isDialogOpen} onOpenChange={start.setDialogOpen}>
			<DialogContent
				showCloseButton={false}
				// The sheet is the white frame of the detail page images. A short screen scrolls it.
				className="max-h-[calc(100dvh-2rem)] gap-0 overflow-y-auto rounded-[1.75rem] border-0 bg-white p-1.5 shadow-[0_24px_60px_-24px_rgb(11_16_51/0.45)] ring-1 ring-night/[0.08] sm:max-w-md dark:bg-card dark:ring-white/10"
			>
				<StarterTemplateImage
					src={starterTemplateCoverUrl(starterTemplate.id)}
					// The title and the text name the template, so the image is decoration.
					alt=""
					mode={starterTemplate.mode}
					loading="eager"
				/>
				<div className="px-4 pt-5 pb-4 sm:px-5">
					<DialogHeader className="gap-1.5 text-start sm:text-start">
						<DialogTitle className="font-extrabold font-grotesk text-[1.375rem] text-night leading-tight tracking-[-0.03em] rtl:leading-snug rtl:tracking-normal dark:text-foreground">
							{t(
								stage === "form"
									? "templates.start.title"
									: "templates.start.progressTitle",
							)}
						</DialogTitle>
						<DialogDescription className="text-[14px] text-night/60 leading-relaxed dark:text-foreground/60">
							{stage === "form"
								? t("templates.start.body", { name: starterTemplate.name })
								: t("templates.start.progressBody")}
						</DialogDescription>
					</DialogHeader>

					{stage === "form" ? (
						<form
							className="mt-5 flex flex-col gap-5"
							onSubmit={(event) => {
								event.preventDefault();
								// Enter in the field submits too, so the empty check is here and not only on the button.
								if (trimmedName !== "") start.submit(trimmedName);
							}}
						>
							<Field>
								<FieldLabel
									htmlFor="use-template-name"
									className="font-grotesk font-semibold text-night dark:text-foreground"
								>
									{t("templates.start.nameLabel")}
								</FieldLabel>
								<Input
									id="use-template-name"
									value={name}
									onChange={(event) => setName(event.target.value)}
									// The rename fields of the dashboard take the same limit, so the name stays editable later.
									maxLength={PROJECT_NAME_MAX_LENGTH}
									required
									dir="auto"
									aria-invalid={start.createError !== null}
									className="h-11 rounded-xl bg-white px-3.5 text-[15px] dark:bg-white/[0.04]"
								/>
								<FieldError>{start.createError}</FieldError>
							</Field>
							<DialogFooter className="gap-2.5">
								<Button
									type="button"
									variant="ghost"
									onClick={() => start.setDialogOpen(false)}
									className="h-10 rounded-xl font-grotesk text-night/70 hover:bg-night/[0.06] hover:text-night dark:text-foreground/70 dark:hover:bg-white/[0.06]"
								>
									{t("templates.start.cancel")}
								</Button>
								<KeycapButton
									type="submit"
									size="md"
									disabled={trimmedName === ""}
									className={PRIMARY_KEYCAP_CLASS}
								>
									{t("templates.start.submit")}
								</KeycapButton>
							</DialogFooter>
						</form>
					) : (
						<>
							<ol className="mt-5 flex flex-col gap-3.5">
								{STEPS.map((step) => {
									const status = step.statusByStage[stage];
									return (
										<li
											key={step.labelKey}
											aria-current={status === "active" ? "step" : undefined}
											className={cn(
												"flex items-center gap-3 font-grotesk font-medium text-[15px]",
												status === "pending"
													? "text-night/40 dark:text-foreground/40"
													: "text-night dark:text-foreground",
											)}
										>
											<StepIcon status={status} />
											{t(step.labelKey)}
										</li>
									);
								})}
							</ol>
							{stage === "failed" ? (
								<>
									<p
										role="alert"
										className="mt-5 rounded-2xl bg-destructive/[0.07] px-3.5 py-3 text-[13.5px] text-destructive leading-snug dark:bg-destructive/[0.12]"
									>
										{t("templates.start.failed")}
									</p>
									<KeycapButton
										type="button"
										size="md"
										onClick={start.openProject}
										className={cn("mt-4 w-full", PRIMARY_KEYCAP_CLASS)}
									>
										{t("templates.start.openProject")}
									</KeycapButton>
								</>
							) : null}
							{/* A slow copy must not trap the user: the builder has its own wait screen. It also retries a failed navigation. */}
							{stage === "copying" || stage === "copied" ? (
								<button
									type="button"
									onClick={start.openProject}
									className="mt-5 inline-flex items-center gap-1.5 rounded-md font-grotesk font-medium text-[13px] text-night/60 underline-offset-2 outline-none transition-colors hover:text-night hover:underline focus-visible:ring-2 focus-visible:ring-ember/40 dark:text-foreground/60 dark:hover:text-foreground"
								>
									{t("templates.start.openNow")}
									<ArrowRightIcon
										aria-hidden
										weight="bold"
										className="size-3.5 rtl:-scale-x-100"
									/>
								</button>
							) : null}
						</>
					)}
				</div>
			</DialogContent>
		</Dialog>
	);
}

/** The icon of one step: an empty ring, an ember spinner, a green check, or a red warning. */
function StepIcon({ status }: { status: StepStatus }) {
	switch (status) {
		case "pending":
			return (
				<span
					aria-hidden
					className="size-5 shrink-0 rounded-full border-2 border-night/15 dark:border-white/15"
				/>
			);
		case "active":
			return (
				<CircleNotchIcon
					aria-hidden
					weight="bold"
					className="size-5 shrink-0 animate-spin text-ember motion-reduce:animate-none dark:text-spark"
				/>
			);
		case "done":
			return (
				<CheckCircleIcon
					aria-hidden
					weight="fill"
					className="size-5 shrink-0 text-success"
				/>
			);
		case "failed":
			return (
				<WarningCircleIcon
					aria-hidden
					weight="fill"
					className="size-5 shrink-0 text-destructive"
				/>
			);
	}
}
