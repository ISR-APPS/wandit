import type { AddressInfo } from "node:net";
import type { HarnessHostStartTurn } from "@wandit/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
	createHarnessHostServer,
	HostTurnRunner,
	type HostTurns,
	MAX_LIVE_TURNS,
} from "./harness-host.server";

const SECRET = "s".repeat(32);
const TURN_ID = "22222222-2222-4222-8222-222222222222";
const BODY: HarnessHostStartTurn = {
	actorUserId: "user-1",
	apiCreateMs: 40,
	organizationId: null,
	projectId: "11111111-1111-4111-8111-111111111111",
	turnId: TURN_ID,
};
const logger = { error: vi.fn(), info: vi.fn(), warn: vi.fn() };

let close: (() => void) | null = null;
afterEach(() => {
	close?.();
	close = null;
});

/** Starts the server on a free port; answers its base URL, server, and fake turns. */
async function startServer(options: { isDraining?: () => boolean } = {}) {
	const turns = {
		cancel: vi.fn((_turnId: string) => undefined),
		start: vi.fn((_input: HarnessHostStartTurn) => true),
	} satisfies HostTurns;
	const server = createHarnessHostServer(SECRET, turns, logger, options);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	close = () => server.close();
	// SAFETY: a server that listens on a TCP port answers an AddressInfo.
	const { port } = server.address() as AddressInfo;
	return { base: `http://127.0.0.1:${port}`, server, turns };
}

function post(url: string, body: string, secret = SECRET) {
	return fetch(url, {
		body,
		headers: { authorization: `Bearer ${secret}` },
		method: "POST",
	});
}

describe("createHarnessHostServer", () => {
	it("starts a valid turn and answers 202", async () => {
		const { base, turns } = await startServer();

		const response = await post(
			`${base}/turns/${TURN_ID}/start`,
			JSON.stringify(BODY),
		);

		expect(response.status).toBe(202);
		expect(turns.start).toHaveBeenCalledWith(BODY);
	});

	it("refuses a call without the secret", async () => {
		const { base, turns } = await startServer();

		const response = await post(
			`${base}/turns/${TURN_ID}/start`,
			JSON.stringify(BODY),
			"x".repeat(32),
		);

		expect(response.status).toBe(401);
		expect(turns.start).not.toHaveBeenCalled();
	});

	it("refuses a body that does not parse or names another turn", async () => {
		const { base, turns } = await startServer();

		const broken = await post(`${base}/turns/${TURN_ID}/start`, "{");
		const otherTurn = await post(
			`${base}/turns/33333333-3333-4333-8333-333333333333/start`,
			JSON.stringify(BODY),
		);

		expect(broken.status).toBe(400);
		expect(otherTurn.status).toBe(400);
		expect(turns.start).not.toHaveBeenCalled();
	});

	it("cancels a turn and answers 202", async () => {
		const { base, turns } = await startServer();

		const response = await post(`${base}/turns/${TURN_ID}/cancel`, "");

		expect(response.status).toBe(202);
		expect(turns.cancel).toHaveBeenCalledWith(TURN_ID);
	});

	it("answers the health check without the secret", async () => {
		const { base, server } = await startServer();

		const response = await fetch(`${base}/health`);

		expect(response.status).toBe(204);
		expect(server.headersTimeout).toBe(10_000);
		expect(server.requestTimeout).toBe(30_000);
	});

	it("returns 503 on health and start while draining, but still allows cancel", async () => {
		let draining = false;
		const { base, turns } = await startServer({
			isDraining: () => draining,
		});

		expect((await fetch(`${base}/health`)).status).toBe(204);
		draining = true;

		const health = await fetch(`${base}/health`);
		const start = await post(
			`${base}/turns/${TURN_ID}/start`,
			JSON.stringify(BODY),
		);
		const cancel = await post(
			`${base}/turns/${TURN_ID}/cancel`,
			JSON.stringify({ reason: "shutdown" }),
		);

		expect(health.status).toBe(503);
		expect(start.status).toBe(503);
		expect(turns.start).not.toHaveBeenCalled();
		expect(cancel.status).toBe(202);
		expect(turns.cancel).toHaveBeenCalledWith(TURN_ID);
	});

	it("rejects an oversized cancel body with 413", async () => {
		const { base, turns } = await startServer();

		const response = await post(
			`${base}/turns/${TURN_ID}/cancel`,
			"x".repeat(20 * 1024),
		);

		expect(response.status).toBe(413);
		expect(turns.cancel).not.toHaveBeenCalled();
	});
});

describe("HostTurnRunner", () => {
	it("runs a turn once, aborts it on cancel, and forgets it at the end", async () => {
		let finish = () => {};
		const signals: AbortSignal[] = [];
		const run = vi.fn(
			(_input: HarnessHostStartTurn, signal: AbortSignal) =>
				new Promise<void>((resolve) => {
					signals.push(signal);
					finish = resolve;
				}),
		);
		const runner = new HostTurnRunner(run, logger);

		runner.start(BODY);
		runner.start(BODY);
		runner.cancel(TURN_ID);

		expect(run).toHaveBeenCalledTimes(1);
		expect(signals[0]?.aborted).toBe(true);
		expect(runner.liveTurnIds().has(TURN_ID)).toBe(true);
		finish();
		await vi.waitFor(() => expect(runner.liveTurnIds().size).toBe(0));
	});

	it("refuses a new project over the cap and accepts a live turn or the next turn of a live project", () => {
		const run = vi.fn(() => new Promise<void>(() => {}));
		const runner = new HostTurnRunner(run, logger);
		for (let index = 0; index < MAX_LIVE_TURNS; index++) {
			const turn = { projectId: `project-${index}`, turnId: `turn-${index}` };
			expect(runner.start({ ...BODY, ...turn })).toBe(true);
		}

		expect(runner.start(BODY)).toBe(false);
		expect(runner.start({ ...BODY, turnId: "turn-0" })).toBe(true);
		// The ending turn of project-0 promotes its next turn while it is still live.
		const next = { projectId: "project-0", turnId: "turn-0-next" };
		expect(runner.start({ ...BODY, ...next })).toBe(true);
		expect(run).toHaveBeenCalledTimes(MAX_LIVE_TURNS + 1);
	});

	it("aborts every active turn on cancelAll", () => {
		const signals: AbortSignal[] = [];
		const runner = new HostTurnRunner((_input, signal) => {
			signals.push(signal);
			return new Promise<void>(() => {});
		}, logger);

		runner.start({ ...BODY, projectId: "p-1", turnId: "t-1" });
		runner.start({ ...BODY, projectId: "p-2", turnId: "t-2" });
		runner.cancelAll();

		expect(signals).toHaveLength(2);
		expect(signals.every((signal) => signal.aborted)).toBe(true);
	});
});
