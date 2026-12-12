/**
 * The HTTP errors of the domains module. Each one holds a `code`, a
 * `message`, and an HTTP status. The domain services, providers, and guards
 * and the orders service throw them. The global `ApiExceptionFilter` sends
 * them to the client as `{error: {code, message, statusCode, ...}}`.
 */
import { HttpException, HttpStatus } from "@nestjs/common";

export class DomainHttpError extends HttpException {
	constructor(code: string, message: string, status: HttpStatus) {
		super({ code, message }, status);
	}
}

export class DomainsNotConfiguredError extends DomainHttpError {
	constructor(_missingVar?: string) {
		super(
			"DOMAINS_NOT_CONFIGURED",
			"Custom domains are not configured",
			HttpStatus.SERVICE_UNAVAILABLE,
		);
	}
}

export class DomainsUnavailableError extends DomainHttpError {
	constructor(message = "Custom domains are temporarily unavailable") {
		super(
			"DOMAINS_TEMPORARILY_UNAVAILABLE",
			message,
			HttpStatus.SERVICE_UNAVAILABLE,
		);
	}
}

export class DomainNotAvailableError extends DomainHttpError {
	constructor(name: string) {
		super(
			"DOMAIN_NOT_AVAILABLE",
			`${name} is not available`,
			HttpStatus.CONFLICT,
		);
	}
}

export class PremiumDomainBlockedError extends DomainHttpError {
	constructor(name: string) {
		super(
			"PREMIUM_DOMAIN_BLOCKED",
			`${name} is premium or above the v1 price ceiling`,
			HttpStatus.UNPROCESSABLE_ENTITY,
		);
	}
}

export class DomainAlreadyExistsError extends DomainHttpError {
	constructor(name: string) {
		super(
			"DOMAIN_ALREADY_EXISTS",
			`${name} is already connected to Wandit`,
			HttpStatus.CONFLICT,
		);
	}
}

export class ExternalDomainUnregisteredError extends DomainHttpError {
	constructor(name: string) {
		super(
			"EXTERNAL_DOMAIN_UNREGISTERED",
			`${name} is not registered`,
			HttpStatus.UNPROCESSABLE_ENTITY,
		);
	}
}

export class DomainBlockedError extends DomainHttpError {
	constructor(message = "Domain name is blocked") {
		super("DOMAIN_BLOCKED", message, HttpStatus.BAD_REQUEST);
	}
}

/**
 * 422 when `findPhishingTerm` finds a login, bank, or wallet term in a custom
 * domain name (WANDIT-181). Thrown before any row, hostname, or payment.
 */
export class PhishingDomainBlockedError extends DomainHttpError {
	constructor() {
		super(
			"DOMAIN_BLOCKED",
			"This domain name looks like a login, bank, or wallet page. Choose another name. If this is a mistake, contact support.",
			HttpStatus.UNPROCESSABLE_ENTITY,
		);
	}
}

export class InvalidDomainStateError extends DomainHttpError {
	constructor(message = "Domain is not in a valid state for this action") {
		super("INVALID_DOMAIN_STATE", message, HttpStatus.CONFLICT);
	}
}

export class DomainVerificationPendingError extends DomainHttpError {
	constructor(message = "Domain verification is still pending") {
		super(
			"DOMAIN_VERIFICATION_PENDING",
			message,
			HttpStatus.UNPROCESSABLE_ENTITY,
		);
	}
}

export class DomainProviderError extends DomainHttpError {
	readonly retryable: boolean;
	readonly upstreamStatus?: number;

	constructor(
		message = "Domain provider request failed",
		options: { retryable?: boolean; upstreamStatus?: number } = {},
	) {
		super("DOMAIN_PROVIDER_ERROR", message, HttpStatus.BAD_GATEWAY);
		this.retryable = options.retryable ?? true;
		this.upstreamStatus = options.upstreamStatus;
	}
}

/**
 * Cloudflare answers 404 for a custom hostname id. Cloudflare deletes a hostname
 * that stays pending for 7 days. The verification step, ApexZoneStep, and
 * DomainsService.verify catch it and create the hostname again.
 */
export class CustomHostnameMissingError extends DomainProviderError {
	constructor() {
		super("Cloudflare custom hostname no longer exists", {
			upstreamStatus: 404,
		});
	}
}

/**
 * 403 on staging for search, purchase, attach, verify, and each Cloudflare
 * hostname create or refresh. `assertCustomDomainsEnabled` throws it.
 */
export class CustomDomainsProductionOnlyError extends DomainHttpError {
	/** The environment does not change between retries, so the purchase orchestrator fails the row at once. */
	readonly retryable = false;

	constructor() {
		super(
			"CUSTOM_DOMAINS_PRODUCTION_ONLY",
			"Custom domains work only in production.",
			HttpStatus.FORBIDDEN,
		);
	}
}

/**
 * 403 on an external attach when the pool is not a paid owner (`PaidOwnerRepository.isPaidOwner`).
 * Each Cloudflare hostname costs money each month. A re-link of an own purchase does not throw it.
 */
export class CustomDomainPaidOwnerRequiredError extends DomainHttpError {
	constructor() {
		super(
			"CUSTOM_DOMAIN_PAID_OWNER_REQUIRED",
			"A top-up of 10 USD or more is necessary to connect a domain",
			HttpStatus.FORBIDDEN,
		);
	}
}

/** 403 on an external attach when the user already holds `limit` connected external domains (MAX_EXTERNAL_DOMAINS_PER_USER). */
export class ExternalDomainLimitReachedError extends DomainHttpError {
	constructor(limit: number) {
		super(
			"EXTERNAL_DOMAIN_LIMIT_REACHED",
			`At most ${limit} connected domains per account`,
			HttpStatus.FORBIDDEN,
		);
	}
}

export class DomainRateLimitExceededError extends DomainHttpError {
	constructor(message = "Too many domain requests; try again later") {
		super("DOMAIN_RATE_LIMITED", message, HttpStatus.TOO_MANY_REQUESTS);
	}
}
