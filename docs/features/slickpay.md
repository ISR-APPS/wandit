# SlickPay (CIB / Edahabia) payments

> **Pricing v8 (2026-11-12):** one SlickPay payment is a wallet top-up of an amount. It buys no plan.
> See [`pricing-v8-pay-as-you-go.md`](pricing-v8-pay-as-you-go.md) section 5.
> **Starter pass (2026-11-20):** SlickPay also sells the Starter pass: 1 USD, so 250 DZD at the default rate.
> See [`pricing-v8-pay-as-you-go.md`](pricing-v8-pay-as-you-go.md) section 14.

SlickPay is the card gateway for Algeria. The buyer pays with a CIB or Edahabia card (SATIM) on a SlickPay page, in DZD.
One payment adds credits to the wallet of the workspace: 10 credits for each USD of the amount. Credits never expire.
The Starter pass is the exception: it adds `STARTER_PASS_CREDITS` = 21 credits for 1 USD.

## Who sees it

- When the API has `SLICKPAY_PUBLIC_KEY`, every visitor gets the rate. The rate is the admin setting "USD → DZD rate" (default 250).
- The admin can save a rate from 100 to 1000 DZD per USD only (`DZD_PER_USD_RATE_INPUT_MIN` and `DZD_PER_USD_RATE_INPUT_MAX` in packages/contracts/src/v1/settings.ts). The read schemas keep the range 0.01 to 10000, so a stored value always renders.
- The web then shows each USD price with its DZD price next to it: `dzdPriceFor(amountUsd, rate)`. The "CIB / Edahabia" tab shows for every visitor too.
- The top-up dialog shows Card (Stripe, USD), then "CIB / Edahabia" (DZD), then Cash / transfer. Each tab shows only when its switch is on. The first available tab is the default.
- Without `SLICKPAY_PUBLIC_KEY`, all visitors see USD prices and no SlickPay tab.
- The checkout route does not read the country. Only `GET /billing/local-pricing` reads `cf-ipcountry`, for the old `slickpay` field.
- Three switches are independent: the card (admin setting "Card top-ups", `topups_enabled`), SlickPay (`SLICKPAY_PUBLIC_KEY`), and offline requests (admin setting "Offline payments", `manual_payments_enabled`). To turn SlickPay off, remove `SLICKPAY_PUBLIC_KEY`.

## Flow

1. The web calls `GET /api/v1/billing/local-pricing`. The answer is `{ dzdPerUsdRate, slickpay }`.
   - `dzdPerUsdRate` (decimal DZD for 1 USD) goes to every visitor, or is null without the key. A value that is not null turns on DZD and the SlickPay tab.
   - `slickpay` stays not null only when `cf-ipcountry` is `DZ`. An old cached web bundle reads it as "the visitor is in Algeria".
2. `POST /api/v1/billing/slickpay/checkout` writes a `slickpay_payments` row and creates a SlickPay invoice (`merchants/invoices`) with the item name "Wandit credits". The body is one of:
   - `{ amountUsd, fullName, phone, city }`: a top-up of whole USD, 10 to 1000.
   - `{ starterPass: true, fullName, phone, city }`: the Starter pass. The amount is `STARTER_PASS_USD` (1 USD, `STARTER_PASS_CREDITS` = 21 credits). The invoice is `dzdPriceFor(1, rate)`, so 250 DZD at the default rate.
     If the pool does not need the pass (the switch is off, or the pool has a live pass), the API answers 409 `STARTER_PASS_NOT_AVAILABLE`.
     A pool has one open Starter pass page. A second request of the same buyer within 30 min gets the same URL and no new invoice. See section 14 of `pricing-v8-pay-as-you-go.md`.
   The row stores `amount_usd_cents`, `credits` (centi-credits), the DZD amount, and the rate. It stores NULL in `plan`, `tier_credits`, and `interval`.
   One user can start 5 checkouts in 10 minutes. The 6th gets 429 `RATE_LIMITED`.
3. The web sends the buyer to the invoice URL. After the payment, SlickPay sends the buyer to `/billing/slickpay?payment=<id>`.
4. That page polls `/api/v1/billing/slickpay/payments/<id>/confirm` every 3 s, for a maximum of 3 min.
   The API then reads the invoice state from SlickPay with our own key. There is no webhook.
   The credits come from the row, not from SlickPay. A paid answer with `data.amount` below `amount_dzd` grants nothing (see the runbook below).
   An answer with no readable `data.amount` grants as before: the API then trusts SlickPay for the amount.
5. A paid invoice tops up the wallet. Under the owner lock, in one transaction: `CreditsService.topup` (bucket `topup`, key `slickpay-topup:{paymentId}`),
   one `billing_topup_receipts` row (provider `slickpay`, reference `slickpay:{paymentId}`), and the row set to `fulfilled`.
   The grant also enqueues the lifecycle event `payment_completed` with `interval: "topup"`. A SlickPay top-up earns no affiliate commission.
   In the same transaction, a new receipt gives the credit pool its Starter pass (source `slickpay`, `receipt_id` of the receipt), if the pool has no live pass.
   This is true for each SlickPay top-up, not only for the 1 USD pass. The pass goes to the credit pool, never to the buyer of a team payment.
6. The Trigger.dev task `slickpay-payment-sweep` does steps 4 and 5 every 5 min, for buyers who closed the tab.
   It reads 40 open rows per run, least recently checked first. It also asks SlickPay about up to 10 `expired` rows per run.
   Each expired row gets at most one check per hour, for 7 days from the checkout. A buyer can pay after the 24 h expiry and never open the return page.
   A failed check writes `last_error` and keeps the status.

## Statuses (`slickpay_payment_status`)

| Status | Meaning |
| --- | --- |
| `created` | The row exists, but the invoice does not exist yet. After 1 h, the row becomes `failed`. |
| `pending` | The invoice exists and the buyer did not pay. After 24 h unpaid, the row becomes `expired`. |
| `paid` | SlickPay says "paid". The credits are not granted yet. |
| `fulfilled` | The credits are granted. Final. |
| `failed` | SlickPay did not create the invoice, or an admin closed the row after a refund. Final. |
| `expired` | The invoice was still unpaid 24 h after creation. The sweep asks SlickPay again once an hour, for 7 days from the checkout. Confirm on the return page also asks SlickPay. A late payment becomes `paid`. |

## Environment variables

Set these variables in Railway (staging and production) and in the Trigger.dev dashboard (staging and prod). The sweep calls SlickPay too.
- `SLICKPAY_PUBLIC_KEY`: the merchant API key from the SlickPay dashboard. Without it, all visitors see USD and Stripe.
- `SLICKPAY_ENVIRONMENT`: `sandbox` (default, `devapi.slick-pay.com`) or `production` (`prodapi.slick-pay.com`).
- `SLICKPAY_ACCOUNT_TYPE`: `merchant` (default, `merchants/invoices`) or `user` (`users/invoices`). The key must match it.

Production: the Wandit production key, `SLICKPAY_ENVIRONMENT=production`, and `SLICKPAY_ACCOUNT_TYPE` matching that account (`user` or `merchant`).
Staging: the shared test key from developers.slick-pay.com (Authentication page), `SLICKPAY_ENVIRONMENT=sandbox`, `SLICKPAY_ACCOUNT_TYPE=user`. No real money moves.

Production guard (`slickpayProductionConfigIssue` in packages/env/src/server.ts). The sandbox host accepts test cards, so a paid test invoice grants real credits.
- With `SLICKPAY_PUBLIC_KEY` set, the API does not boot on Railway production (`RAILWAY_ENVIRONMENT_NAME=production`) unless `SLICKPAY_ENVIRONMENT=production`. Both `user` and `merchant` account types are allowed.
- With the key set, the `slickpay-payment-sweep` task fails on the Trigger.dev PRODUCTION environment unless `SLICKPAY_ENVIRONMENT=production`. Sentry gets the failure.
- Staging also runs `NODE_ENV=production`, so the guard reads the Railway environment name, not `NODE_ENV`.

Deploy note: set both variables in Railway production and in the Trigger.dev prod environment before you deploy this guard.

## Rows from before pricing v8

An old row has a plan and no `credits`. The fulfil step first looks for a payment that old code recorded
in `manual_subscription_payments` (by the idempotency key or the invoice reference). On a hit, it sets the row to `fulfilled` and grants nothing.
Else it grants the larger of `tier_credits` (times 12 for a yearly row) and 10 credits for each USD of `amount_dzd * 100 / dzd_per_usd_rate`.
A row never fulfils with zero credits.

## Resolve a "paid" row with `last_error`

When the grant fails, the row stays `paid` with `last_error`. Sentry gets each new error once, and the sweep tries the row again every 5 min.

1. Find the row: `select * from slickpay_payments where status = 'paid' and last_error is not null;`
2. Read `last_error` and fix the cause. The sweep then grants within 5 min.
3. Do not record the same money with "Record top-up" in admin Offline billing. The sweep can then grant a second time. If you must record it, first set the row to `failed`, also when it is `pending` or `expired`.

## Resolve a row with an amount mismatch

A paid SlickPay answer whose `data.amount` is below `amount_dzd` grants nothing. The row keeps its status, gets `last_error`, and Sentry gets one message.
The row follows the normal expiry, so the checks stop after the 7-day re-check window.

1. Find the row: `select * from slickpay_payments where last_error like 'SlickPay invoice amount%';`
2. Compare the row with the invoice in the SlickPay dashboard.
3. Set the row to `failed`, so that the sweep does not grant later.
4. Then refund the buyer in the SlickPay dashboard, or record the real amount with "Record top-up" in admin Offline billing.

## Refund a SlickPay payment

SlickPay sends no refund event.

1. Refund the buyer in the SlickPay dashboard.
2. If the row is `fulfilled`: in admin Offline billing, open the top-up receipts, find the receipt `slickpay:{paymentId}`, and click "Reverse top-up".
   The API takes back all credits of the receipt (key `topup-reverse:{receiptId}`) and sets `reversed_at`. The balance can go below zero.
   If this receipt gave the Starter pass, the pass moves to the newest other live receipt of the pool. If the pool has no such receipt, the API revokes the pass.
3. If the row is `paid`, `pending`, or `expired`: set the row to `failed`. The sweep re-checks `pending` and young `expired` rows and grants when SlickPay answers paid.
