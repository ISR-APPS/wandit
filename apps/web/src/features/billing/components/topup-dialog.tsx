/**
 * BillingModalProvider opens this dialog for wallet top-ups and the fixed-price Starter pass.
 * The wallet and public settings control which payment methods can appear.
 * The selector stays above the scrollable amount, receipt and provider forms.
 * The card action starts Stripe checkout. The other panels handle their own submissions.
 */
import {
	type CreateBillingTopupBody,
	type ProductEventSurface,
	STARTER_PASS_CREDITS,
	STARTER_PASS_USD,
	smallestTopupCovering,
	topupQuoteForUsd,
} from "@wandit/contracts";
import { Button } from "@wandit/ui/components/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@wandit/ui/components/dialog";
import { Skeleton } from "@wandit/ui/components/skeleton";
import { cn } from "@wandit/ui/lib/utils";
import { Check, CreditCard, LockKeyhole } from "lucide-react";
import { useRef, useState } from "react";

import { useSession } from "@/features/auth";
import { useCreateBillingTopupCheckout } from "@/features/billing/api/billing.mutations";
import {
	useBillingWalletQuery,
	useDzdPerUsdRate,
} from "@/features/billing/api/billing.queries";
import { completeCardCheckoutStart } from "@/features/billing/lib/checkout-product-events";
import {
	formatLocalPrice,
	formatUsd,
} from "@/features/billing/lib/price-format";
import { usePurchasesEnabled } from "@/features/billing/lib/purchases";
import { TOPUP_DEFAULT_AMOUNT_USD } from "@/features/billing/lib/topup-amount";
import {
	CreditsElsewhereNotice,
	formatCreditAmount,
	formatCreditBalance,
} from "@/features/credits";
import { KeycapButton } from "@/features/landing";
import { usePublicSettingsQuery } from "@/features/settings";
import { useWorkspace } from "@/features/workspaces";
import { getApiErrorMessage } from "@/lib/api-client";
import { formatNumber, useDictionary, useTranslation } from "@/lib/i18n";
import { ManualPaymentRequestPanel } from "./manual-payment-request-panel";
import { SlickpayCheckoutPanel } from "./slickpay-checkout-panel";
import { StarterPassSummary } from "./starter-pass-card";
import { TopupAmountPicker } from "./topup-amount-picker";
import { TopupReceipt } from "./topup-receipt";

/** The checkout events use these method IDs in every language. */
type TopupPaymentMethod = "card" | "slickpay" | "offline";

// Card comes first: Stripe checkout works for every visitor.
const PAYMENT_METHOD_ORDER = ["card", "slickpay", "offline"] as const;

type TopupDialogProps = {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Screen that opened the dialog. It goes to the `upgrade_clicked` product event. */
	surface: ProductEventSurface;
	/** Whole USD to select at open. Undefined selects the amount that covers the 402 shortfall, else 20 USD. */
	initialAmountUsd?: number;
	/** Decimal credits that the refused action needs, from a 402 answer. Undefined when a button opened the dialog. */
	requiredCredits?: number;
	/** Decimal settled credits of the wallet, from the same 402 answer. */
	availableCredits?: number;
	/** Decimal credits that running generations hold, from the same 402 answer. */
	heldCredits?: number;
	/**
	 * True when a 402 said `starter_pass_required` for a pool that the viewer cannot pay for (canBuyForPayer is false).
	 * The dialog then only tells the viewer to ask the owner.
	 */
	askOwnerForStarterPass?: boolean;
};

/** Each open resets the forms and selects the supplied amount or the amount that covers the shortfall. */
export function TopupDialog({
	open,
	onOpenChange,
	...bodyProps
}: TopupDialogProps) {
	const { t } = useTranslation();

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			{open ? (
				<DialogContent
					className={cn(
						"flex max-h-[calc(100dvh-1rem)] max-w-[calc(100%-1rem)] flex-col gap-3 overflow-y-auto overscroll-contain rounded-3xl p-4 shadow-menu sm:max-h-[min(860px,calc(100dvh-2rem))] sm:max-w-[520px] sm:gap-4 sm:p-6 [@media(max-height:45rem)]:gap-2",
						// Anchor the payment choices. A taller form must not move them under the buyer's finger.
						"[--payment-top:max(0.5rem,50dvh_-_22rem)] has-[>fieldset]:top-(--payment-top) has-[>fieldset]:max-h-[min(860px,100dvh_-_var(--payment-top)_-_0.5rem)] has-[>fieldset]:translate-y-0",
						"[&>[data-slot=dialog-close]]:end-3 [&>[data-slot=dialog-close]]:top-3 [&>[data-slot=dialog-close]]:grid [&>[data-slot=dialog-close]]:size-8 [&>[data-slot=dialog-close]]:place-items-center [&>[data-slot=dialog-close]]:rounded-full [&>[data-slot=dialog-close]]:hover:bg-muted",
					)}
					overlayClassName="bg-night/50"
					// Focus the dialog first. A focus ring on a payment option can look like a second selection.
					onOpenAutoFocus={(event) => {
						if (event.currentTarget instanceof HTMLElement) {
							event.preventDefault();
							event.currentTarget.focus();
						}
					}}
					closeLabel={t("common.close")}
				>
					<TopupDialogBody {...bodyProps} onClose={() => onOpenChange(false)} />
				</DialogContent>
			) : null}
		</Dialog>
	);
}

function TopupDialogBody({
	surface,
	initialAmountUsd,
	requiredCredits,
	availableCredits,
	heldCredits,
	askOwnerForStarterPass = false,
	onClose,
}: Omit<TopupDialogProps, "open" | "onOpenChange"> & { onClose: () => void }) {
	const { locale, t } = useTranslation();
	const dictionary = useDictionary();
	const copy = dictionary.billing.topup;
	const starterCopy = dictionary.billing.starterPass;
	const { activeWorkspace, actorCanManageBilling, isPersonal } = useWorkspace();
	const { data: session } = useSession();
	const walletQuery = useBillingWalletQuery();
	const settingsQuery = usePublicSettingsQuery();
	const dzdPerUsdRate = useDzdPerUsdRate();
	const purchasesEnabled = usePurchasesEnabled();
	const topup = useCreateBillingTopupCheckout();
	// Decimal credits that the refused action misses: running generations hold part of the settled balance.
	// A negative balance (accepted overage) adds to the shortfall. The default amount covers it.
	const shortfallCredits =
		requiredCredits !== undefined && availableCredits !== undefined
			? requiredCredits - (availableCredits - (heldCredits ?? 0))
			: null;
	// Null while the typed text is not a valid amount. The picker then shows the error.
	const [amountUsd, setAmountUsd] = useState<number | null>(
		initialAmountUsd ??
			(shortfallCredits === null
				? TOPUP_DEFAULT_AMOUNT_USD
				: smallestTopupCovering(shortfallCredits)),
	);
	const [selectedMethod, setSelectedMethod] =
		useState<TopupPaymentMethod | null>(null);
	const [cardError, setCardError] = useState<string | null>(null);
	const detailsRef = useRef<HTMLDivElement>(null);

	// A purchase credits the active workspace, so the dialog names it. A member cannot fund a team wallet.
	const walletText = isPersonal
		? copy.personalWallet
		: t("billing.topup.teamWallet", { name: activeWorkspace?.name ?? "" });

	// The pool must buy the Starter pass first. A wallet from an older API has no flag: the normal top-up shows.
	const starterMode = walletQuery.data?.starterPassRequired === true;

	const elsewhere = <CreditsElsewhereNotice onSwitched={onClose} />;
	const header = (
		<DialogHeader className="shrink-0 gap-1 pe-9 text-start">
			<DialogTitle className="font-bold font-grotesk text-xl tracking-[-0.03em]">
				{starterMode ? starterCopy.dialogTitle : copy.title}
			</DialogTitle>
			<DialogDescription className="text-[13px] [overflow-wrap:anywhere]">
				{walletText}
			</DialogDescription>
		</DialogHeader>
	);

	// Only the owner of the pool can buy its pass. The viewer must ask the owner.
	if (askOwnerForStarterPass || (!actorCanManageBilling && starterMode)) {
		return (
			<>
				<DialogHeader className="pe-9 text-start">
					<DialogTitle className="font-bold font-grotesk text-xl tracking-[-0.03em]">
						{starterCopy.dialogTitle}
					</DialogTitle>
					<DialogDescription>{starterCopy.askOwner}</DialogDescription>
				</DialogHeader>
				{elsewhere}
			</>
		);
	}

	if (!actorCanManageBilling) {
		return (
			<>
				{header}
				{elsewhere}
				<p className="text-muted-foreground text-sm">
					{t("workspaces.billing.ownerOnlyBody")}
				</p>
			</>
		);
	}

	const loading = (
		<>
			{header}
			{elsewhere}
			<div className="grid gap-3" aria-hidden>
				<Skeleton className="h-24 w-full rounded-2xl" />
				<Skeleton className="h-48 w-full rounded-2xl" />
			</div>
		</>
	);

	if (walletQuery.isPending || settingsQuery.isPending) {
		return loading;
	}

	if (walletQuery.isError || settingsQuery.isError) {
		return (
			<>
				{header}
				{elsewhere}
				<DialogNotice title={copy.loadErrorTitle} body={copy.loadErrorBody}>
					<Button type="button" variant="outline" onClick={onClose}>
						{copy.close}
					</Button>
				</DialogNotice>
			</>
		);
	}

	const limits = walletQuery.data.topup;
	const available: Record<TopupPaymentMethod, boolean> = {
		card: limits.enabled,
		// The API sends a DZD rate only when it has a SlickPay key, so the rate means "SlickPay is on".
		slickpay: dzdPerUsdRate !== null,
		// Cash on delivery never buys the Starter pass (founder rule). The API offline body also needs 10 USD or more.
		offline: !starterMode && settingsQuery.data.manualPaymentsEnabled,
	};
	const methods = PAYMENT_METHOD_ORDER.filter((item) => available[item]);
	const method =
		selectedMethod && available[selectedMethod]
			? selectedMethod
			: (methods[0] ?? null);

	const picker = (
		<TopupAmountPicker
			amountUsd={amountUsd}
			onAmountUsdChange={setAmountUsd}
			minAmountUsd={limits.minAmountUsd}
			maxAmountUsd={limits.maxAmountUsd}
			presetAmountsUsd={limits.presetAmountsUsd}
			tone="paper"
			layout="compact"
			disabled={method === null}
		/>
	);
	const receipt = (
		<TopupReceipt
			amountUsd={amountUsd}
			tone="paper"
			size={method === null ? "compact" : "dialog"}
			localPriceLabel={
				amountUsd !== null && dzdPerUsdRate !== null
					? formatLocalPrice(amountUsd, locale, dzdPerUsdRate)
					: undefined
			}
			onAmountUsdChange={setAmountUsd}
		/>
	);

	// SlickPay can still turn on while the local pricing loads. Do not say "open soon" before it settles.
	if (method === null && purchasesEnabled === undefined) {
		return loading;
	}

	// No method sells the pass: the API refuses cash for it, so the dialog shows only the price.
	if (starterMode && method === null) {
		return (
			<>
				{header}
				{elsewhere}
				<StarterPassSummary
					promoCredits={walletQuery.data.balance.settledPromo}
				/>
				<DialogNotice
					title={starterCopy.unavailableTitle}
					body={starterCopy.unavailableBody}
				>
					<Button type="button" variant="outline" onClick={onClose}>
						{copy.close}
					</Button>
				</DialogNotice>
			</>
		);
	}

	// No method is on: the user still sees the prices, but cannot pay yet.
	if (method === null) {
		return (
			<>
				{header}
				{elsewhere}
				{picker}
				{receipt}
				<DialogNotice title={copy.openSoon} body={copy.pausedBody}>
					<Button type="button" variant="outline" onClick={onClose}>
						{copy.close}
					</Button>
				</DialogNotice>
			</>
		);
	}

	// The browser leaves for Stripe after a success, so the button stays locked until navigation.
	const isRedirecting = topup.isPending || topup.isSuccess;
	const defaultFullName = session?.user.name ?? "";

	// The Starter pass has a fixed price. The picker and the receipt do not show in that mode.
	const payAmountUsd = starterMode ? STARTER_PASS_USD : amountUsd;

	const payByCard = () => {
		if (payAmountUsd === null || isRedirecting) {
			return;
		}
		setCardError(null);
		// The Starter pass is below the top-up minimum, so it has its own body. The API charges STARTER_PASS_USD.
		const body: CreateBillingTopupBody = starterMode
			? { starterPass: true }
			: { amountUsd: payAmountUsd };
		void topup
			.mutateAsync(body)
			.then(({ url }) => completeCardCheckoutStart(url, surface))
			.catch((error) => setCardError(getApiErrorMessage(error)));
	};

	const creditsText = (credits: number) =>
		t("credits.creditUnit", {
			count: credits,
			countDisplay: formatNumber(credits, locale),
		});

	return (
		<>
			{header}
			<fieldset className="@container/methods flex min-w-0 shrink-0 flex-wrap gap-2">
				<legend className="sr-only">{copy.methodsLabel}</legend>
				{methods.map((item) => {
					const selected = item === method;
					// Stripe charges USD. The other methods use the same local price as their forms.
					const price =
						payAmountUsd === null
							? "—"
							: item === "card"
								? formatUsd(payAmountUsd, locale)
								: formatLocalPrice(payAmountUsd, locale, dzdPerUsdRate);
					return (
						<label
							key={item}
							className={cn(
								"relative flex min-w-0 flex-1 basis-30 cursor-pointer flex-col justify-center gap-0.5 rounded-2xl border px-2.5 py-2 font-grotesk outline-offset-2 transition-colors has-focus-visible:outline-2 has-focus-visible:outline-ember motion-reduce:transition-none sm:px-3 sm:py-2.5",
								selected
									? "border-night bg-night text-paper shadow-key dark:border-spark"
									: "border-border bg-card text-foreground hover:border-ember/60",
							)}
						>
							<input
								type="radio"
								name="topup-method"
								aria-label={`${copy.methods[item]} · ${price}`}
								value={item}
								checked={selected}
								className="sr-only"
								onChange={() => {
									setSelectedMethod(item);
									// A long contact form can leave the next method scrolled past the amount.
									if (detailsRef.current) detailsRef.current.scrollTop = 0;
								}}
							/>
							<span className="flex items-center justify-between gap-1 font-semibold @min-[310px]/methods:text-[13px] text-xs leading-tight">
								<bdi>{copy.methods[item]}</bdi>
								<span
									aria-hidden
									className={cn(
										"grid size-4 shrink-0 place-items-center rounded-full",
										selected
											? "bg-spark text-night"
											: "border border-foreground/25",
									)}
								>
									{selected ? (
										<Check className="size-3" strokeWidth={3} />
									) : null}
								</span>
							</span>
							<bdi
								className={cn(
									"font-bold @min-[310px]/methods:text-lg text-base tabular-nums leading-tight",
									selected && "text-spark",
								)}
							>
								{price}
							</bdi>
						</label>
					);
				})}
			</fieldset>
			{/* On very short screens the minimum form height lets the whole dialog scroll. */}
			<div
				ref={detailsRef}
				className="-mx-4 -mb-4 flex min-h-32 flex-col gap-3 overflow-y-auto px-4 pt-1 pb-5 sm:-mx-6 sm:-mb-6 sm:gap-4 sm:px-6 sm:pb-6 [@media(max-height:45rem)]:gap-2 [@media(max-height:45rem)]:pb-4"
			>
				{elsewhere}
				{/* In the Starter pass mode the pool can have credits. The shortfall numbers would not explain the refusal. */}
				{!starterMode &&
				requiredCredits !== undefined &&
				availableCredits !== undefined ? (
					<div className="grid grid-cols-2 gap-3 rounded-2xl bg-ember/[0.06] p-3.5 ring-1 ring-ember/25">
						{/* An old server or a cached 402 can give no shortfall. The metrics below then stand alone. */}
						{shortfallCredits !== null && shortfallCredits > 0 ? (
							<p className="col-span-2 font-grotesk font-semibold text-sm">
								{t("billing.topup.shortfall", {
									credits: t("credits.creditUnit", {
										count: shortfallCredits,
										countDisplay: formatCreditAmount(shortfallCredits, locale),
									}),
									amount: formatUsd(
										smallestTopupCovering(shortfallCredits),
										locale,
									),
								})}
							</p>
						) : null}
						<RequirementMetric
							label={copy.requiredCredits}
							value={formatCreditAmount(requiredCredits, locale)}
						/>
						{/* An old server or a cached 402 can send a value below zero. The dialog never prints it. */}
						<RequirementMetric
							label={copy.availableCredits}
							value={formatCreditBalance(Math.max(0, availableCredits), locale)}
						/>
						{heldCredits !== undefined && heldCredits > 0 ? (
							<RequirementMetric
								className="col-span-2"
								label={copy.heldCredits}
								value={formatCreditAmount(heldCredits, locale)}
							/>
						) : null}
					</div>
				) : null}

				{starterMode ? (
					<StarterPassSummary
						promoCredits={walletQuery.data.balance.settledPromo}
					/>
				) : (
					<>
						{picker}
						{receipt}
					</>
				)}

				{method === "card" ? (
					<div className="flex flex-col gap-3">
						<p className="flex items-center justify-center gap-1.5 text-muted-foreground text-xs">
							<LockKeyhole aria-hidden className="size-3.5 shrink-0" />
							{copy.card.description}
						</p>
						{cardError ? (
							<p
								role="alert"
								className="rounded-lg border border-destructive/25 bg-destructive/[0.045] px-3 py-2 text-destructive text-sm"
							>
								{cardError}
							</p>
						) : null}
						<DialogFooter>
							{/* Stripe charges US dollars, so the card button names only the USD price. */}
							<KeycapButton
								type="button"
								size="md"
								className="h-auto min-h-11 w-full whitespace-normal px-3 py-2 focus-visible:outline-ember"
								disabled={payAmountUsd === null || isRedirecting}
								onClick={payByCard}
							>
								<CreditCard aria-hidden className="size-4" />
								{isRedirecting
									? copy.card.redirecting
									: payAmountUsd === null
										? t("billing.page.topup")
										: t("billing.topup.payAction", {
												amount: formatUsd(payAmountUsd, locale),
												// The pass has its own credit count, not the top-up rate per USD.
												credits: creditsText(
													starterMode
														? STARTER_PASS_CREDITS
														: topupQuoteForUsd(payAmountUsd).credits,
												),
											})}
							</KeycapButton>
						</DialogFooter>
						{/* The DZD price is an estimate at the live rate. The line says that Stripe charges USD. */}
						{payAmountUsd !== null && dzdPerUsdRate !== null ? (
							<p className="text-center text-muted-foreground text-xs">
								<bdi>
									{t("billing.topup.card.dzdEstimate", {
										amount: formatLocalPrice(
											payAmountUsd,
											locale,
											dzdPerUsdRate,
										),
									})}
								</bdi>
							</p>
						) : null}
					</div>
				) : null}
				{/* Keep the contact forms mounted so a payment change preserves their fields. */}
				{dzdPerUsdRate !== null ? (
					<div hidden={method !== "slickpay"}>
						<SlickpayCheckoutPanel
							amountUsd={payAmountUsd}
							starterPass={starterMode}
							dzdPerUsdRate={dzdPerUsdRate}
							defaultFullName={defaultFullName}
							surface={surface}
						/>
					</div>
				) : null}
				{available.offline ? (
					<div hidden={method !== "offline"}>
						<ManualPaymentRequestPanel
							amountUsd={amountUsd}
							defaultFullName={defaultFullName}
							dzdPerUsdRate={dzdPerUsdRate}
							onClose={onClose}
							surface={surface}
						/>
					</div>
				) : null}
			</div>
		</>
	);
}

function DialogNotice({
	title,
	body,
	children,
}: {
	title: string;
	body: string;
	children: React.ReactNode;
}) {
	return (
		<div className="flex flex-col gap-4 rounded-2xl border bg-card/70 p-5">
			<div>
				<h3 className="font-bold font-grotesk text-lg tracking-[-0.02em]">
					{title}
				</h3>
				<p className="mt-2 text-muted-foreground text-sm">{body}</p>
			</div>
			<DialogFooter>{children}</DialogFooter>
		</div>
	);
}

function RequirementMetric({
	label,
	value,
	className,
}: {
	label: string;
	value: string;
	className?: string;
}) {
	return (
		<div className={className}>
			<p className="text-[10px] text-muted-foreground uppercase tracking-wider">
				{label}
			</p>
			<p className="mt-1 font-medium font-mono text-lg tabular-nums">{value}</p>
		</div>
	);
}
