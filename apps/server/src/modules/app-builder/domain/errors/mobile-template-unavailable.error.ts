/**
 * 503 for a mobile project create while mobile app creation is disabled.
 * `AppProjectsService.create` throws it before any write, and
 * `TemplateVersionService.versionFor("mobile")` throws it when the template is absent.
 * The API exception filter renders it as the `MOBILE_TEMPLATE_UNAVAILABLE` envelope.
 */
import { ServiceUnavailableException } from "@nestjs/common";

/** Thrown before any row exists, so a refused mobile create writes nothing. */
export class MobileTemplateUnavailableError extends ServiceUnavailableException {
	constructor() {
		super({
			code: "MOBILE_TEMPLATE_UNAVAILABLE",
			message: "Mobile apps are coming soon and cannot be created yet",
		});
	}
}
