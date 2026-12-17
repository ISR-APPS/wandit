import { type ExecutionContext, UnauthorizedException } from "@nestjs/common";
import { GUARDS_METADATA } from "@nestjs/common/constants";
import { Reflector } from "@nestjs/core";
import type { AdminAuth, Auth } from "@wandit/auth";
import { describe, expect, it, vi } from "vitest";

import type { Database } from "../../../../../infrastructure/database/database.constants";
import { AdminOnly } from "../../../../admin/presentation/http/decorators/admin-only.decorator";
import { AdminGuard } from "../../../../admin/presentation/http/guards/admin.guard";
import type { UserActivityService } from "../../../application/services/user-activity.service";
import { ADMIN_AUTH_SURFACE, AUTH_SURFACE_KEY } from "../../../auth.constants";
import { AuthGuard } from "./auth.guard";

const COEXISTING_COOKIES =
	"better-auth.session_token=web-session; wandit-admin.session_token=admin-session";

@AdminOnly()
class AdminController {}

class WebController {}

function contextFor(
	controller: new () => object,
	requestOverrides: {
		method?: string;
		routeOptions?: { url?: string };
		url?: string;
	} = {},
): ExecutionContext {
	return {
		getClass: () => controller,
		getHandler: () => contextFor,
		switchToHttp: () => ({
			getRequest: () => ({
				headers: { cookie: COEXISTING_COOKIES },
				method: requestOverrides.method ?? "GET",
				routeOptions: requestOverrides.routeOptions,
				url: requestOverrides.url,
			}),
		}),
	} as unknown as ExecutionContext;
}

function setup() {
	const webGetSession = vi.fn();
	const adminGetSession = vi.fn();
	const dbExecute = vi.fn().mockResolvedValue(undefined);
	const userActivityRecord = vi.fn();
	const guard = new AuthGuard(
		{ api: { getSession: webGetSession } } as unknown as Auth,
		{ api: { getSession: adminGetSession } } as unknown as AdminAuth,
		new Reflector(),
		{ execute: dbExecute } as unknown as Database,
		{ record: userActivityRecord } as unknown as UserActivityService,
	);

	return {
		adminGetSession,
		dbExecute,
		guard,
		userActivityRecord,
		webGetSession,
	};
}

describe("AuthGuard session surfaces", () => {
	it("couples AdminGuard to explicit admin-auth metadata", () => {
		expect(Reflect.getMetadata(AUTH_SURFACE_KEY, AdminController)).toBe(
			ADMIN_AUTH_SURFACE,
		);
		expect(Reflect.getMetadata(GUARDS_METADATA, AdminController)).toEqual([
			AdminGuard,
		]);
	});

	it("rejects a valid web session on an admin route", async () => {
		const { adminGetSession, guard, webGetSession } = setup();
		webGetSession.mockResolvedValue({ session: {}, user: { id: "web-user" } });
		adminGetSession.mockResolvedValue(null);

		await expect(
			guard.canActivate(contextFor(AdminController)),
		).rejects.toBeInstanceOf(UnauthorizedException);

		expect(adminGetSession).toHaveBeenCalledOnce();
		expect(webGetSession).not.toHaveBeenCalled();
	});

	it("rejects a valid admin session on a web route", async () => {
		const { adminGetSession, guard, webGetSession } = setup();
		webGetSession.mockResolvedValue(null);
		adminGetSession.mockResolvedValue({
			session: {},
			user: { id: "admin-user" },
		});

		await expect(
			guard.canActivate(contextFor(WebController)),
		).rejects.toBeInstanceOf(UnauthorizedException);

		expect(webGetSession).toHaveBeenCalledOnce();
		expect(adminGetSession).not.toHaveBeenCalled();
	});

	it("stamps last seen and daily activity for an authenticated web session", async () => {
		const { dbExecute, guard, userActivityRecord, webGetSession } = setup();
		webGetSession.mockResolvedValue({
			session: { id: "session_1" },
			user: { email: "user@example.com", id: "web-user" },
		});

		await expect(guard.canActivate(contextFor(WebController))).resolves.toBe(
			true,
		);

		expect(dbExecute).toHaveBeenCalledOnce();
		expect(userActivityRecord).toHaveBeenCalledWith(
			"web-user",
			expect.objectContaining({
				headers: { cookie: COEXISTING_COOKIES },
				method: "GET",
			}),
		);
		expect(dbExecute.mock.invocationCallOrder[0]).toBeLessThan(
			userActivityRecord.mock.invocationCallOrder[0] ??
				Number.POSITIVE_INFINITY,
		);
	});

	it("throttles repeat last_seen_at writes for the same user within 5 minutes", async () => {
		vi.useFakeTimers();
		try {
			const { dbExecute, guard, webGetSession } = setup();
			webGetSession.mockResolvedValue({
				session: { id: "session_1" },
				user: { email: "user@example.com", id: "web-user" },
			});

			await guard.canActivate(
				contextFor(WebController, { url: "/api/v2/projects/p1" }),
			);
			await guard.canActivate(
				contextFor(WebController, { url: "/api/v2/projects/p1" }),
			);
			expect(dbExecute).toHaveBeenCalledTimes(1);

			vi.advanceTimersByTime(5 * 60_000);
			await guard.canActivate(
				contextFor(WebController, { url: "/api/v2/projects/p1" }),
			);
			expect(dbExecute).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([
		"/api/v2/projects/p1/turns/active",
		"/api/v2/projects/p1/turns/active?chatId=c1",
		"/api/v2/projects/p1/preview-token",
		"/api/v2/projects/p1/preview-token?client=phone",
	])("skips last_seen_at updates on polling endpoint %s", async (url) => {
		const { dbExecute, guard, webGetSession } = setup();
		webGetSession.mockResolvedValue({
			session: { id: "session_1" },
			user: { email: "user@example.com", id: "web-user" },
		});

		await expect(
			guard.canActivate(contextFor(WebController, { method: "GET", url })),
		).resolves.toBe(true);

		expect(dbExecute).not.toHaveBeenCalled();
	});
});
