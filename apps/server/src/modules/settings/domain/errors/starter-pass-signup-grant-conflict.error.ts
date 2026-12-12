/**
 * The error of a settings PATCH that leaves the signup grant and the Starter pass gate both on.
 * ProductSettingsService.update throws it. The admin settings card shows its message.
 * The file calls nothing.
 */
import { BadRequestException } from "@nestjs/common";

export const STARTER_PASS_SIGNUP_GRANT_CONFLICT_ERROR_CODE =
	"STARTER_PASS_SIGNUP_GRANT_CONFLICT";

/**
 * 400, not 409: the admin card handles each 409 as a version conflict and locks itself.
 * A 400 shows this message in the card instead.
 */
export class StarterPassSignupGrantConflictError extends BadRequestException {
	constructor() {
		super({
			code: STARTER_PASS_SIGNUP_GRANT_CONFLICT_ERROR_CODE,
			message:
				"Turn off the signup grant before you turn on the Starter pass, or turn off the Starter pass first",
		});
	}
}
