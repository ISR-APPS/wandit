/**
 * The CIB / Edahabia form takes a SlickPay payment in DZD for a top-up or the Starter pass.
 * Collects the name, phone, and city for the SlickPay invoice. The dialog gives the amount in USD.
 * Rendered by topup-dialog.tsx. Calls useStartSlickpayCheckout, then sends the browser to the SlickPay page.
 * SlickPay sends the buyer back to /billing/slickpay (pages/slickpay-return-page.tsx).
 */
import type { ProductEventSurface } from "@wandit/contracts";
import { startSlickpayCheckoutBodySchema } from "@wandit/contracts";
import { DialogFooter } from "@wandit/ui/components/dialog";
import {
	Field,
	FieldDescription,
	FieldError,
	FieldGroup,
	FieldLabel,
} from "@wandit/ui/components/field";
import { Input } from "@wandit/ui/components/input";
import { CreditCard } from "lucide-react";
import { type FormEvent, useState } from "react";

import { useStartSlickpayCheckout } from "@/features/billing/api/billing.mutations";
import { completeSlickpayCheckoutStart } from "@/features/billing/lib/checkout-product-events";
import { formatLocalPrice } from "@/features/billing/lib/price-format";
import { KeycapButton } from "@/features/landing";
import { getApiErrorMessage } from "@/lib/api-client";
import { useDictionary, useTranslation } from "@/lib/i18n";

type ContactValues = {
	fullName: string;
	phone: string;
	/** City or wilaya. The API writes "<city>, Algeria" as the invoice address. */
	city: string;
};

type ContactErrors = Partial<Record<keyof ContactValues, string>>;

/** Props from topup-dialog.tsx. The dialog owns the amount; this panel owns the contact fields. */
export type SlickpayCheckoutPanelProps = {
	/** Whole USD that the dialog parsed. Null while the typed amount is not valid: the pay button stays locked. */
	amountUsd: number | null;
	/** True in the Starter pass mode of the dialog. The body then sends `starterPass: true`, and the API sets the amount. */
	starterPass: boolean;
	/** Decimal DZD per 1 USD from useDzdPerUsdRate. */
	dzdPerUsdRate: number;
	/** Name of the signed-in user. It fills the full name field at first. */
	defaultFullName: string;
	/** Screen that opened the top-up dialog. It goes to the `upgrade_clicked` product event. */
	surface: ProductEventSurface;
};

/** On success the browser leaves the app for the SlickPay payment page. */
export function SlickpayCheckoutPanel({
	amountUsd,
	starterPass,
	dzdPerUsdRate,
	defaultFullName,
	surface,
}: SlickpayCheckoutPanelProps) {
	const { locale, t } = useTranslation();
	const topupCopy = useDictionary().billing.topup;
	const slickpay = topupCopy.slickpay;
	const offline = topupCopy.offline;
	const startCheckout = useStartSlickpayCheckout();
	const [contact, setContact] = useState<ContactValues>({
		city: "",
		fullName: defaultFullName,
		phone: "",
	});
	const [contactErrors, setContactErrors] = useState<ContactErrors>({});
	const [requestError, setRequestError] = useState<string | null>(null);

	// The browser leaves for SlickPay after a success, so the button stays locked.
	const isRedirecting = startCheckout.isPending || startCheckout.isSuccess;

	const updateContact = (field: keyof ContactValues, value: string) => {
		setContact((current) => ({ ...current, [field]: value }));
		setContactErrors((current) => ({ ...current, [field]: undefined }));
	};

	const submit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		// Enter in a field submits too. Each call creates a real SlickPay invoice, so one call at a time.
		if (isRedirecting || amountUsd === null) {
			return;
		}
		setRequestError(null);

		// The Starter pass is below the top-up minimum, so it has its own body. The API charges STARTER_PASS_USD.
		const parsed = startSlickpayCheckoutBodySchema.safeParse(
			starterPass
				? { ...contact, starterPass: true }
				: { ...contact, amountUsd },
		);

		if (!parsed.success) {
			const errors: ContactErrors = {};
			for (const issue of parsed.error.issues) {
				const field = issue.path[0];
				if (field === "fullName" || field === "phone") {
					errors[field] = offline.validation[field];
				} else if (field === "city") {
					errors.city = slickpay.cityError;
				}
			}
			setContactErrors(errors);
			// The amount comes from the dialog parser. A failure there is not a form error.
			if (Object.keys(errors).length === 0) {
				setRequestError(offline.validation.generic);
			}
			return;
		}

		setContactErrors({});
		void startCheckout
			.mutateAsync(parsed.data)
			.then(({ url }) => completeSlickpayCheckoutStart(url, surface))
			.catch((error) => setRequestError(getApiErrorMessage(error)));
	};

	return (
		<form className="flex flex-col gap-2.5" noValidate onSubmit={submit}>
			<div>
				<h3 className="font-grotesk font-semibold tracking-tight [@media(max-height:45rem)]:sr-only">
					{slickpay.formTitle}
				</h3>
				<p className="mt-1 text-muted-foreground text-xs [@media(max-height:45rem)]:mt-0">
					{slickpay.description} {slickpay.formDescription}
				</p>
			</div>

			<FieldGroup className="grid gap-2.5 min-[350px]:grid-cols-[1.2fr_1fr] [&>[data-slot=field]]:gap-1.5 [@media(max-height:45rem)]:gap-y-2">
				<Field
					className="min-[350px]:col-span-2"
					data-invalid={Boolean(contactErrors.fullName)}
				>
					<FieldLabel htmlFor="slickpay-full-name">
						{offline.form.fullNameLabel}
					</FieldLabel>
					<Input
						id="slickpay-full-name"
						value={contact.fullName}
						maxLength={120}
						required
						autoComplete="name"
						placeholder={offline.form.fullNamePlaceholder}
						aria-invalid={Boolean(contactErrors.fullName)}
						aria-describedby={
							contactErrors.fullName ? "slickpay-full-name-error" : undefined
						}
						onChange={(event) => updateContact("fullName", event.target.value)}
					/>
					<FieldError id="slickpay-full-name-error">
						{contactErrors.fullName}
					</FieldError>
				</Field>

				<Field className="min-w-0" data-invalid={Boolean(contactErrors.phone)}>
					<FieldLabel htmlFor="slickpay-phone">
						{offline.form.phoneLabel}
					</FieldLabel>
					<Input
						id="slickpay-phone"
						type="tel"
						dir="ltr"
						value={contact.phone}
						maxLength={32}
						required
						autoComplete="tel"
						className="text-start placeholder:text-sm"
						placeholder={offline.form.phonePlaceholder}
						aria-invalid={Boolean(contactErrors.phone)}
						aria-describedby={
							contactErrors.phone
								? "slickpay-phone-hint slickpay-phone-error"
								: "slickpay-phone-hint"
						}
						onChange={(event) => updateContact("phone", event.target.value)}
					/>
					<FieldDescription id="slickpay-phone-hint">
						{offline.form.phoneHint}
					</FieldDescription>
					<FieldError id="slickpay-phone-error">
						{contactErrors.phone}
					</FieldError>
				</Field>

				<Field className="min-w-0" data-invalid={Boolean(contactErrors.city)}>
					<FieldLabel htmlFor="slickpay-city">{slickpay.cityLabel}</FieldLabel>
					<Input
						id="slickpay-city"
						value={contact.city}
						maxLength={120}
						required
						autoComplete="address-level2"
						placeholder={slickpay.cityPlaceholder}
						aria-invalid={Boolean(contactErrors.city)}
						aria-describedby={
							contactErrors.city ? "slickpay-city-error" : undefined
						}
						onChange={(event) => updateContact("city", event.target.value)}
					/>
					<FieldError id="slickpay-city-error">{contactErrors.city}</FieldError>
				</Field>
			</FieldGroup>

			{requestError ? (
				<p
					role="alert"
					className="rounded-lg border border-destructive/25 bg-destructive/[0.045] px-3 py-2 text-destructive text-sm"
				>
					{requestError}
				</p>
			) : null}

			<DialogFooter>
				<KeycapButton
					type="submit"
					size="md"
					className="h-auto min-h-11 w-full whitespace-normal px-3 py-2 focus-visible:outline-ember"
					disabled={isRedirecting || amountUsd === null}
				>
					<CreditCard className="size-4 shrink-0" aria-hidden />
					{isRedirecting
						? slickpay.redirecting
						: amountUsd === null
							? t("billing.page.topup")
							: t("billing.topup.slickpay.pay", {
									amount: formatLocalPrice(amountUsd, locale, dzdPerUsdRate),
								})}
				</KeycapButton>
			</DialogFooter>
		</form>
	);
}
