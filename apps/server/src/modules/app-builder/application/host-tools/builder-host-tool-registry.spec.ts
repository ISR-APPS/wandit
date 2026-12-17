import { backendToolNames } from "@wandit/contracts";
import { describe, expect, it } from "vitest";

import { createBackendToolFixture } from "./backend/fake-backend-tool-deps";
import { BuilderHostToolRegistry } from "./builder-host-tool-registry";
import type { HostToolMetering } from "./generate-image.host-tool";

// `build` only creates the tools; no metering call runs in this spec.
function unusedMetering(): HostToolMetering {
	const unused = async () => {
		throw new Error("metering is not called by build");
	};
	return {
		captureGeneration: unused,
		estimateMeasuredCost: unused,
		refund: unused,
		refundWithProviderCost: unused,
		reserve: unused,
		settle: unused,
		usdMicrosPerCredit: 32_000,
	};
}

/** The registry with the real backend tool deps and no metering. */
async function setup() {
	const fixture = await createBackendToolFixture();
	const unusedWebPages = async () => {
		throw new Error("webPages is not called by build");
	};
	const registry = new BuilderHostToolRegistry({
		...fixture.deps,
		desktopMigrations: { listFrozen: async () => [] },
		imageEditModel: "edit-model-1",
		imageModel: "image-model-1",
		metering: unusedMetering(),
		// `build` only creates the tools; no search runs in this spec.
		searchWeb: async () => {
			throw new Error("searchWeb is not called by build");
		},
		// `build` only creates the tools; no page read and no capture runs in this spec.
		webPages: {
			captureSitePage: unusedWebPages,
			fetchPublicFile: unusedWebPages,
			fetchWebPage: unusedWebPages,
			pageCache: { get: unusedWebPages, set: unusedWebPages },
		},
		networkHosts: {
			appendHost: async () => [],
			transaction: async () => undefined,
		},
		// `build` only creates the tools; `enable_ai` writes no key here.
		secrets: {
			...fixture.deps.secrets,
			readSystemValue: async () => {
				throw new Error("enable_ai is not called by build");
			},
			setSystemIfAbsent: async () => {
				throw new Error("enable_ai is not called by build");
			},
		},
	});
	return { fixture, registry };
}

describe("BuilderHostToolRegistry.build", () => {
	it("builds every tool and asks the user only for the writes that need approval", async () => {
		const { fixture, registry } = await setup();

		const toolSet = await registry.build(fixture.context);

		expect(Object.keys(toolSet.tools).sort()).toEqual(
			[
				...backendToolNames.filter(
					(name) => name !== "apply_destructive_migration",
				),
				"ask_user",
				"capture_site",
				"compare_clone",
				"generate_image",
				"request_network_host",
				"request_secret",
				"suggest_follow_ups",
				"web_fetch",
				"web_search",
			].sort(),
		);
		expect(toolSet.tools).not.toHaveProperty("apply_destructive_migration");
		expect(toolSet.toolApproval).toEqual({
			ask_user: "not-applicable",
			apply_migration: "not-applicable",
			capture_site: "not-applicable",
			compare_clone: "not-applicable",
			deploy_function: "not-applicable",
			enable_ai: "user-approval",
			generate_image: "not-applicable",
			get_advisors: "not-applicable",
			request_network_host: "user-approval",
			request_secret: "not-applicable",
			run_sql: "not-applicable",
			run_sql_write: "user-approval",
			set_secret: "not-applicable",
			suggest_follow_ups: "not-applicable",
			web_fetch: "not-applicable",
			web_search: "not-applicable",
		});
	});

	it("rejects malformed input at the central Zod boundary before tool logic runs", async () => {
		const { fixture, registry } = await setup();
		const toolSet = await registry.build({
			...fixture.context,
			templateVersion: "web-app@1.1.0",
		});
		const execOptions = { context: {}, messages: [], toolCallId: "tc-bad" };

		for (const [name, definition] of Object.entries(toolSet.tools)) {
			if (definition.execute === undefined) {
				continue;
			}
			// Null fails every tool's z.object(...) schema; if tool logic ran,
			// the unused metering/search/webPages fakes above would throw.
			const output = await definition.execute(null, execOptions);
			expect(output, `tool ${name} should fail validation`).toMatchObject({
				reason: expect.stringContaining(`The input for ${name} is not valid`),
				status: "failed",
			});
		}
		expect(fixture.requests).toEqual([]);
	});

	it("adds set_theme only to a build turn of a web-app@1.1.0 project", async () => {
		const { fixture, registry } = await setup();
		// The fixture project is web-app@1.0.0: the case above proves it has no set_theme.
		const themed = { ...fixture.context, templateVersion: "web-app@1.1.0" };

		const build = await registry.build(themed);
		const plan = await registry.build({ ...themed, mode: "plan" });

		expect(Object.keys(build.tools)).toContain("set_theme");
		expect(Object.keys(plan.tools)).not.toContain("set_theme");
	});

	it("gives a desktop project add_local_migration and no backend or network tool", async () => {
		const { fixture, registry } = await setup();

		const toolSet = await registry.build({
			...fixture.context,
			framework: "desktop-app",
			templateVersion: "desktop-app@1.0.0",
		});

		// A desktop app has no cloud backend and no remote network: no Supabase
		// tool may reach a backend, and the agent may not open an egress host.
		// The clone tools are for a web app only.
		expect(toolSet.toolApproval).toEqual({
			add_local_migration: "not-applicable",
			ask_user: "not-applicable",
			generate_image: "not-applicable",
			set_theme: "not-applicable",
			suggest_follow_ups: "not-applicable",
			web_fetch: "not-applicable",
			web_search: "not-applicable",
		});
		expect(Object.keys(toolSet.tools).sort()).toEqual(
			Object.keys(toolSet.toolApproval).sort(),
		);
	});

	it("gives a plan turn only the tools that ask the user or read the web", async () => {
		const { fixture, registry } = await setup();

		const toolSet = await registry.build({ ...fixture.context, mode: "plan" });

		// No tool that writes to the project, the backend, or the network.
		expect(Object.keys(toolSet.tools).sort()).toEqual([
			"ask_user",
			"present_plan",
			"web_fetch",
			"web_search",
		]);
		expect(toolSet.toolApproval).toEqual({
			ask_user: "not-applicable",
			present_plan: "not-applicable",
			web_fetch: "not-applicable",
			web_search: "not-applicable",
		});
	});

	it.each([
		{
			framework: "web-app",
			templateVersion: "web-app@1.1.0",
			tools: ["get_advisors", "run_sql"],
		},
		{
			framework: "desktop-app",
			templateVersion: "desktop-app@1.0.0",
			tools: [],
		},
	])("gives a $framework security scan only the backend reads", async ({
		framework,
		templateVersion,
		tools,
	}) => {
		const { fixture, registry } = await setup();

		const toolSet = await registry.build({
			...fixture.context,
			framework,
			mode: "security_scan",
			templateVersion,
		});

		// No write, no approval card, and no question: the scan only reads.
		expect(Object.keys(toolSet.tools).sort()).toEqual(tools);
		expect(Object.keys(toolSet.toolApproval).sort()).toEqual(tools);
	});

	it.each([
		{ isPaidOwner: false, mode: "build" as const },
		{ isPaidOwner: true, mode: "build" as const },
		{ isPaidOwner: false, mode: "plan" as const },
		{ isPaidOwner: true, mode: "plan" as const },
	])("gates web_search, web_fetch, and capture_site in $mode mode when isPaidOwner is $isPaidOwner", async ({
		isPaidOwner,
		mode,
	}) => {
		const { fixture, registry } = await setup();

		const toolSet = await registry.build({
			...fixture.context,
			isPaidOwner,
			mode,
		});

		const paidOnlyTools =
			mode === "build"
				? ["web_search", "web_fetch", "capture_site", "compare_clone"]
				: ["web_search", "web_fetch"];
		for (const toolName of paidOnlyTools) {
			if (isPaidOwner) {
				expect(toolSet.tools).toHaveProperty(toolName);
				expect(toolSet.toolApproval).toHaveProperty(toolName);
			} else {
				expect(toolSet.tools).not.toHaveProperty(toolName);
				expect(toolSet.toolApproval).not.toHaveProperty(toolName);
			}
		}
		expect(Object.keys(toolSet.tools).sort()).toEqual(
			Object.keys(toolSet.toolApproval).sort(),
		);
	});
});
