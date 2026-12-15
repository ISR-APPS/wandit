/**
 * Encrypted inline secret tray above the chat composer when the agent calls
 * `request_secret`. Saves entered values directly through `PUT /api/v2/projects/:id/secrets/:name`
 * (AES-256-GCM at rest), invalidates `cloudKeys.secrets` so the right-side
 * Cloud → Secrets panel updates immediately, clears local plaintext state, and
 * resumes the turn with secret names only. Rendered by chat-pane.tsx.
 */

import { ArrowUpRightIcon } from "@phosphor-icons/react/ArrowUpRight";
import { CircleNotchIcon } from "@phosphor-icons/react/CircleNotch";
import { EyeIcon } from "@phosphor-icons/react/Eye";
import { EyeSlashIcon } from "@phosphor-icons/react/EyeSlash";
import { KeyIcon } from "@phosphor-icons/react/Key";
import { QuestionIcon } from "@phosphor-icons/react/Question";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	setProjectSecretRequestSchema,
	type TurnSecretAnswer,
} from "@wandit/contracts";
import { Button } from "@wandit/ui/components/button";
import { Input } from "@wandit/ui/components/input";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@wandit/ui/components/tooltip";
import { cn } from "@wandit/ui/lib/utils";
import { useId, useState } from "react";
import { toast } from "sonner";

import { getApiErrorMessage } from "@/lib/api-client";
import { useTranslation } from "@/lib/i18n";
import { cloudKeys, cloudSecretsQuery } from "../../../api/cloud.queries";
import { setSecret } from "../../../api/cloud.services";
import type { BuilderDataParts } from "../../../api/dto";

/** Props of SecretRequestTray, as chat-pane.tsx passes them. */
export type SecretRequestTrayProps = {
	/** V2 project id whose encrypted secrets store receives the values. */
	projectId: string;
	/** Open `data-secret-request` payload from the last assistant reply. */
	request: BuilderDataParts["secret-request"];
	/** True while the composer cannot send (e.g. turn running or out of credits). */
	isDisabled: boolean;
	/** Opens the right-side Cloud → Secrets panel when available. */
	onOpenSecrets?: () => void;
	/** Resumes the paused turn with secret names only — never values. */
	onAnswer: (input: {
		message: string;
		secretAnswer: TurnSecretAnswer;
	}) => Promise<boolean>;
	/** Test seam for the encrypted secret PUT; production uses cloud.services.ts. */
	putSecret?: typeof setSecret;
};

/**
 * Inline encrypted secret prompt above the composer: masked fields with eye
 * toggles, AES-256-GCM help tooltip, right-panel Secrets shortcut, and Skip /
 * Submit actions.
 */
export function SecretRequestTray({
	projectId,
	request,
	isDisabled,
	onOpenSecrets,
	onAnswer,
	putSecret = setSecret,
}: SecretRequestTrayProps) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const idPrefix = useId();
	// Check stored secret names so the tray says "Update secret" when already saved.
	const existingSecrets = useQuery(cloudSecretsQuery(projectId, true));
	const existingNames = new Set(
		(existingSecrets.data ?? []).map((secret) => secret.name),
	);

	// Plaintext values live only in local state while typing and clear on submit/skip.
	const [values, setValues] = useState<Record<string, string>>({});
	const [revealed, setRevealed] = useState<Record<string, boolean>>({});
	const [isSubmitting, setIsSubmitting] = useState(false);
	const [errorMessage, setErrorMessage] = useState<string | null>(null);

	const allExist =
		request.secrets.length > 0 &&
		request.secrets.every((item) => existingNames.has(item.name));
	const isPlural = request.secrets.length > 1;
	const heading = allExist
		? t(
				isPlural
					? "appBuilder.chat.secretTray.updateTitlePlural"
					: "appBuilder.chat.secretTray.updateTitle",
			)
		: t(
				isPlural
					? "appBuilder.chat.secretTray.addTitlePlural"
					: "appBuilder.chat.secretTray.addTitle",
			);

	const enteredItems = request.secrets.filter(
		(item) => (values[item.name] ?? "").trim().length > 0,
	);
	const invalidName =
		enteredItems.find(
			(item) =>
				!setProjectSecretRequestSchema.safeParse({
					value: values[item.name] ?? "",
				}).success,
		)?.name ?? null;
	const canSubmit =
		!isDisabled &&
		!isSubmitting &&
		enteredItems.length > 0 &&
		invalidName === null;

	function clearSensitiveState() {
		setValues({});
		setRevealed({});
	}

	async function handleSubmit() {
		if (!canSubmit) return;
		setIsSubmitting(true);
		setErrorMessage(null);
		const saved: string[] = [];
		const skipped: string[] = [];
		try {
			for (const item of request.secrets) {
				const rawValue = values[item.name] ?? "";
				if (rawValue.trim().length === 0) {
					skipped.push(item.name);
					continue;
				}
				await putSecret(projectId, item.name, { value: rawValue });
				saved.push(item.name);
			}
			// Refresh the right-side Cloud → Secrets list immediately.
			void queryClient.invalidateQueries({
				queryKey: cloudKeys.secrets(projectId),
			});
			// Security: drop plaintext from component state right after encryption completes.
			clearSensitiveState();
			toast.success(
				t("appBuilder.chat.secretTray.savedToast", {
					names: saved.join(", "),
				}),
			);
			const summary = t("appBuilder.chat.secretTray.savedMessage", {
				names: saved.join(", "),
			});
			await onAnswer({
				message: summary,
				secretAnswer: {
					saved,
					skipped,
					toolCallId: request.toolCallId,
				},
			});
		} catch (error) {
			if (saved.length > 0) {
				void queryClient.invalidateQueries({
					queryKey: cloudKeys.secrets(projectId),
				});
			}
			const message = getApiErrorMessage(error);
			setErrorMessage(message);
			toast.error(message);
		} finally {
			setIsSubmitting(false);
		}
	}

	async function handleSkip() {
		if (isDisabled || isSubmitting) return;
		setIsSubmitting(true);
		setErrorMessage(null);
		clearSensitiveState();
		try {
			await onAnswer({
				message: t("appBuilder.chat.secretTray.skippedMessage", {
					names: request.secrets.map((item) => item.name).join(", "),
				}),
				secretAnswer: {
					saved: [],
					skipped: request.secrets.map((item) => item.name),
					toolCallId: request.toolCallId,
				},
			});
		} finally {
			setIsSubmitting(false);
		}
	}

	return (
		<form
			onSubmit={(event) => {
				event.preventDefault();
				void handleSubmit();
			}}
			className="border-b bg-card px-3.5 py-3"
		>
			<div className="flex items-center gap-2">
				<span
					aria-hidden
					className="grid size-6 shrink-0 place-items-center rounded-md bg-ember/10 text-ember-text"
				>
					<KeyIcon weight="duotone" className="size-3.5" />
				</span>
				<span className="font-grotesk font-semibold text-[14px] text-night dark:text-foreground">
					{heading}
				</span>
				<Tooltip>
					<TooltipTrigger asChild>
						<button
							type="button"
							aria-label={t("appBuilder.chat.secretTray.securityHelpLabel")}
							className="grid size-5 shrink-0 place-items-center rounded-full text-night/45 outline-none transition-colors hover:bg-muted hover:text-night focus-visible:ring-2 focus-visible:ring-ring/50 dark:text-foreground/45 dark:hover:text-foreground"
						>
							<QuestionIcon weight="bold" className="size-3.5" aria-hidden />
						</button>
					</TooltipTrigger>
					<TooltipContent side="top" className="max-w-xs text-xs leading-snug">
						{t("appBuilder.chat.secretTray.securityHelp")}
					</TooltipContent>
				</Tooltip>
				{onOpenSecrets ? (
					<button
						type="button"
						onClick={onOpenSecrets}
						className="ms-auto inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 font-grotesk font-medium text-[12px] text-night/55 outline-none transition-colors hover:bg-muted hover:text-night focus-visible:ring-2 focus-visible:ring-ring/50 dark:text-foreground/55 dark:hover:text-foreground"
					>
						<span>{t("appBuilder.chat.secretTray.viewSecrets")}</span>
						<ArrowUpRightIcon weight="bold" className="size-3" aria-hidden />
					</button>
				) : null}
			</div>

			{request.title !== undefined ? (
				<p
					dir="auto"
					className="mt-1.5 font-sans text-[13px] text-night/65 leading-snug dark:text-foreground/65"
				>
					{request.title}
				</p>
			) : null}

			<div className="mt-3 flex flex-col gap-3">
				{request.secrets.map((item) => {
					const inputId = `${idPrefix}-${item.name}`;
					const value = values[item.name] ?? "";
					const isVisible = revealed[item.name] === true;
					const alreadySaved = existingNames.has(item.name);
					const isInvalid =
						value.trim().length > 0 &&
						!setProjectSecretRequestSchema.safeParse({ value }).success;
					return (
						<div key={item.name} className="flex flex-col gap-1.5">
							<div className="flex flex-wrap items-center gap-2">
								<label
									htmlFor={inputId}
									dir="ltr"
									className="font-mono font-semibold text-[12.5px] text-night tracking-tight dark:text-foreground"
								>
									{item.name}
								</label>
								{item.label !== undefined ? (
									<span
										dir="auto"
										className="font-sans text-[12px] text-night/55 dark:text-foreground/55"
									>
										{item.label}
									</span>
								) : null}
								{alreadySaved ? (
									<span className="rounded-full bg-ember/10 px-2 py-0.5 font-grotesk font-medium text-[11px] text-ember-text">
										{t("appBuilder.chat.secretTray.alreadySaved")}
									</span>
								) : null}
							</div>
							{item.helper !== undefined ? (
								<p
									dir="auto"
									className="font-sans text-[12.5px] text-night/55 leading-snug dark:text-foreground/55"
								>
									{item.helper}
								</p>
							) : null}
							<div className="relative flex items-center">
								{/* Chrome ignores "off" on password fields; "new-password" and the
								    two ignore flags keep password managers from storing app keys. */}
								<Input
									id={inputId}
									dir="ltr"
									type={isVisible ? "text" : "password"}
									value={value}
									onChange={(event) => {
										const next = event.target.value;
										setValues((current) => ({ ...current, [item.name]: next }));
									}}
									placeholder={t("appBuilder.chat.secretTray.placeholder")}
									disabled={isDisabled || isSubmitting}
									aria-invalid={isInvalid}
									autoComplete="new-password"
									data-1p-ignore
									data-lpignore="true"
									spellCheck={false}
									className="h-9 rounded-xl border-night/[0.12] bg-background pe-9 font-mono text-[13px] dark:border-white/[0.12]"
								/>
								<button
									type="button"
									aria-label={t(
										isVisible
											? "appBuilder.chat.secretTray.hideValue"
											: "appBuilder.chat.secretTray.showValue",
									)}
									onClick={() =>
										setRevealed((current) => ({
											...current,
											[item.name]: !isVisible,
										}))
									}
									disabled={isDisabled || isSubmitting}
									className="absolute end-1.5 grid size-7 place-items-center rounded-lg text-night/45 outline-none transition-colors hover:bg-muted hover:text-night focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-40 dark:text-foreground/45 dark:hover:text-foreground"
								>
									{isVisible ? (
										<EyeIcon weight="bold" className="size-3.5" aria-hidden />
									) : (
										<EyeSlashIcon
											weight="bold"
											className="size-3.5"
											aria-hidden
										/>
									)}
								</button>
							</div>
							{isInvalid ? (
								<p className="px-1 text-destructive text-xs">
									{t("workspace.cloud.secrets.form.valueInvalid")}
								</p>
							) : null}
						</div>
					);
				})}
			</div>

			{errorMessage !== null ? (
				<p role="alert" className="mt-2 text-destructive text-xs">
					{errorMessage}
				</p>
			) : null}

			<div className="mt-3 flex items-center justify-end gap-2">
				<Button
					type="button"
					variant="ghost"
					size="sm"
					disabled={isDisabled || isSubmitting}
					onClick={() => void handleSkip()}
					className="h-8 rounded-full px-3 font-grotesk font-medium text-[13px] text-night/70 hover:bg-muted hover:text-night dark:text-foreground/70 dark:hover:text-foreground"
				>
					{t("appBuilder.chat.secretTray.skip")}
				</Button>
				<Button
					type="submit"
					size="sm"
					disabled={!canSubmit}
					className={cn(
						"h-8 rounded-full bg-ember px-4 font-grotesk font-medium text-[13px] text-white hover:bg-ember/90",
						"disabled:opacity-45",
					)}
				>
					{isSubmitting ? (
						<CircleNotchIcon
							aria-hidden
							weight="bold"
							className="size-3.5 animate-spin"
						/>
					) : null}
					{t("appBuilder.chat.secretTray.submit")}
				</Button>
			</div>
		</form>
	);
}
