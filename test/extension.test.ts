import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { normalizeContext, type AssistantMessage } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import autoSessionTitles from "../index";

type EventHandler = (event: unknown, ctx: ExtensionContext) => unknown | Promise<unknown>;
type CommandHandler = (args: string, ctx: ExtensionContext) => unknown | Promise<unknown>;

type FakeAuth = { ok: true; apiKey?: string } | { ok: false; error: string };

const SETTINGS_FIXTURES = join(import.meta.dir, "fixtures", "settings");

/** Point readSettings at a committed fixture dir; returns a restore function. */
function useSettingsFixture(name: string): () => void {
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(SETTINGS_FIXTURES, name);
	return () => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	};
}

function createHarness(
	options: {
		title?: string;
		titles?: string[];
		deferTitle?: boolean;
		neverResolve?: boolean;
		branch?: unknown[];
		auth?: FakeAuth;
		registryMiss?: boolean;
		providerMiss?: boolean;
		providerStopReason?: "error" | "aborted";
		providerErrorMessage?: string;
		providerThrows?: string;
		authThrows?: string;
		sessionId?: string;
		/** A real registry model and provider, used instead of the fake title provider. */
		registry?: { model: unknown; provider: unknown };
	} = {},
) {
	const handlers = new Map<string, EventHandler[]>();
	const commands = new Map<string, CommandHandler>();
	const setNames: string[] = [];
	const providerPrompts: string[] = [];
	const providerSignals: Array<AbortSignal | undefined> = [];
	const providerSessionIds: Array<string | undefined> = [];
	const notifications: Array<{ message: string; level: string }> = [];
	/** Lines each widget key shows now; a cleared widget has no entry. */
	const widgets = new Map<string, string[]>();
	let widgetUpdates = 0;
	let sessionName: string | undefined;
	const entries: unknown[] = [];
	let releaseDeferredTitle: (() => void) | undefined;
	const deferredTitle = options.deferTitle
		? new Promise<void>((resolve) => {
			releaseDeferredTitle = resolve;
		})
		: Promise.resolve();

	const pi = {
		on(event: string, handler: EventHandler) {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		registerCommand(name: string, command: { handler: CommandHandler }) {
			commands.set(name, command.handler);
		},
		setSessionName(name: string) {
			sessionName = name;
			setNames.push(name);
		},
	} as unknown as ExtensionAPI;

	const ctx = {
		cwd: "/workspace/project",
		model: { provider: "test", id: "title-model" },
		sessionManager: {
			getBranch: () => options.branch ?? [],
			getEntries: () => entries,
			getSessionName: () => sessionName,
			getSessionFile: () => "/sessions/current.jsonl",
			getSessionId: () => options.sessionId ?? "session-abc",
			getLeafId: () => "leaf-1",
		},
		modelRegistry: {
			find: () => (options.registryMiss ? undefined : (options.registry?.model ?? { provider: "test", id: "title-model" })),
			getProvider: () =>
				options.registry?.provider ??
				(options.providerMiss
					? undefined
					: {
						streamSimple: (
							_model: unknown,
							request: { messages: Array<{ content: Array<{ text: string }> }> },
							streamOptions: { signal?: AbortSignal; sessionId?: string },
						) => {
							providerPrompts.push(request.messages[0]?.content[0]?.text ?? "");
							providerSignals.push(streamOptions.signal);
							providerSessionIds.push(streamOptions.sessionId);
							return {
								result: async () => {
									if (options.providerThrows) throw new Error(options.providerThrows);
									if (options.neverResolve) await new Promise<never>(() => {});
									await deferredTitle;
									const title = options.titles?.[providerPrompts.length - 1] ?? options.title ?? "Fix refresh token handling";
									const message: Record<string, unknown> = {
										content: [{ type: "text", text: JSON.stringify({ title }) }],
									};
									if (options.providerStopReason) message.stopReason = options.providerStopReason;
									if (options.providerErrorMessage !== undefined) message.errorMessage = options.providerErrorMessage;
									return message;
								},
							};
						},
					}),
			getApiKeyAndHeaders: async () => {
				if (options.authThrows) throw new Error(options.authThrows);
				return options.auth ?? { ok: true, apiKey: "test-key" };
			},
		},
		ui: {
			notify(message: string, level: string) {
				notifications.push({ message, level });
			},
			setWidget(key: string, content: string[] | undefined, widgetOptions?: { placement?: string }) {
				widgetUpdates++;
				if (content === undefined) {
					widgets.delete(key);
					return;
				}
				if (widgetOptions?.placement === "belowEditor") throw new Error("title warnings belong above the editor");
				widgets.set(key, content);
			},
		},
	} as unknown as ExtensionContext;

	autoSessionTitles(pi);

	return {
		providerPrompts,
		providerSignals,
		providerSessionIds,
		notifications,
		setNames,
		widgets,
		get widgetUpdates() {
			return widgetUpdates;
		},
		/** Change the fake provider's behavior for later requests. */
		setOptions(patch: Partial<typeof options>) {
			Object.assign(options, patch);
		},
		releaseTitle() {
			releaseDeferredTitle?.();
		},
		recordSessionInfo(id: string, name?: string) {
			sessionName = name;
			entries.push({ type: "session_info", id, name });
		},
		async emit(event: string, payload: unknown = {}) {
			for (const handler of handlers.get(event) ?? []) {
				await handler(payload, ctx);
			}
		},
		async invokeCommand(name: string, args = "") {
			const handler = commands.get(name);
			if (!handler) throw new Error(`Command not registered: ${name}`);
			await handler(args, ctx);
		},
	};
}

describe("automatic session naming", () => {
	test("names the first settled request from visible work evidence", async () => {
		const harness = createHarness();

		await harness.emit("session_start", { type: "session_start", reason: "startup" });
		await harness.emit("input", {
			type: "input",
			text: "Investigate the authentication failure",
			source: "interactive",
			streamingBehavior: undefined,
		});
		await harness.emit("agent_start", { type: "agent_start" });
		await harness.emit("tool_call", {
			type: "tool_call",
			toolName: "read",
			toolCallId: "tool-1",
			input: { path: "@src/auth/refresh-token.ts" },
		});
		await harness.emit("agent_end", {
			type: "agent_end",
			messages: [
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "The secret hypothesis must not be shared" },
						{ type: "text", text: "The refresh token is reused after rotation." },
					],
					stopReason: "stop",
				},
			],
		});
		await harness.emit("agent_settled", { type: "agent_settled" });
		await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });

		expect(harness.setNames).toEqual(["Fix refresh token handling"]);
		expect(harness.providerPrompts).toHaveLength(1);
		const prompt = harness.providerPrompts[0] ?? "";
		expect(prompt).toContain("Investigate the authentication failure");
		expect(prompt).toContain("The refresh token is reused after rotation.");
		expect(prompt).toContain("read");
		expect(prompt).toContain("src/auth/refresh-token.ts");
		expect(prompt).not.toContain("secret hypothesis");
		// Whole-session guidance belongs to /rename-session only.
		expect(prompt).not.toContain("overall arc");
	});

	test("bounds title context and only includes allowlisted built-in paths", async () => {
		const harness = createHarness();

		await harness.emit("session_start", { type: "session_start", reason: "startup" });
		await harness.emit("input", {
			type: "input",
			text: `Investigate refresh tokens ${"request ".repeat(200)}`,
			source: "interactive",
			streamingBehavior: undefined,
		});
		await harness.emit("agent_start", { type: "agent_start" });
		for (let index = 0; index < 25; index++) {
			await harness.emit("tool_call", {
				type: "tool_call",
				toolName: "read",
				toolCallId: `read-${index}`,
				input: { path: `./src/file-${index}.ts` },
			});
		}
		await harness.emit("tool_call", {
			type: "tool_call",
			toolName: "custom_secret_reader",
			toolCallId: "custom-1",
			input: { path: "/vault/private-token.txt" },
		});
		await harness.emit("agent_end", {
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: `Refresh token analysis ${"details ".repeat(400)}` }] }],
		});
		await harness.emit("agent_settled", { type: "agent_settled" });
		await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });

		const prompt = harness.providerPrompts[0] ?? "";
		expect(prompt.length).toBeLessThan(4000);
		expect(prompt).toContain("src/file-19.ts");
		expect(prompt).not.toContain("src/file-20.ts");
		expect(prompt).not.toContain("/vault/private-token.txt");
		expect(prompt).toContain("custom_secret_reader");
	});

	test("does not treat a bare skill command as the session goal", async () => {
		const harness = createHarness({ title: "Update database migration schema" });

		await harness.emit("session_start", { type: "session_start", reason: "startup" });
		await harness.emit("input", {
			type: "input",
			text: "/skill:migrate",
			source: "interactive",
			streamingBehavior: undefined,
		});
		await harness.emit("agent_start", { type: "agent_start" });
		await harness.emit("agent_end", {
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "Updated the database migration schema." }] }],
		});
		await harness.emit("agent_settled", { type: "agent_settled" });
		await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });

		expect(harness.setNames).toEqual(["Update database migration schema"]);
		expect(harness.providerPrompts[0]).not.toContain("/skill:migrate");
	});

	test("does not overwrite an explicit name clear while generation is pending", async () => {
		const harness = createHarness({ deferTitle: true });

		await harness.emit("session_start", { type: "session_start", reason: "startup" });
		await harness.emit("input", {
			type: "input",
			text: "Investigate refresh token reuse",
			source: "interactive",
			streamingBehavior: undefined,
		});
		await harness.emit("agent_start", { type: "agent_start" });
		await harness.emit("agent_end", {
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "Found refresh token reuse." }] }],
		});
		await harness.emit("agent_settled", { type: "agent_settled" });

		harness.recordSessionInfo("manual-clear", undefined);
		harness.releaseTitle();
		await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });

		expect(harness.setNames).toEqual([]);
	});

	test("manual rename excludes assistant thinking from the model prompt", async () => {
		const harness = createHarness({
			branch: [
				{ type: "message", message: { role: "user", content: "Fix authentication" } },
				{
					type: "message",
					message: {
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "Secret abandoned OAuth hypothesis" },
							{ type: "text", text: "Fixed refresh token rotation." },
						],
					},
				},
			],
		});

		await harness.invokeCommand("rename-session");

		const prompt = harness.providerPrompts[0] ?? "";
		expect(prompt).toContain("Fixed refresh token rotation.");
		expect(prompt).not.toContain("Secret abandoned OAuth hypothesis");
	});

	test("manual rename bounds the prompt for very large sessions", async () => {
		const branch: unknown[] = [];
		for (let index = 0; index < 300; index++) {
			branch.push({
				type: "message",
				message: {
					role: index % 2 === 0 ? "user" : "assistant",
					content:
						index % 2 === 0
							? `Investigate the refresh token rotation bug, message ${index} ${"detail ".repeat(400)}`
							: [
									{ type: "thinking", thinking: "private reasoning" },
									{ type: "text", text: `Refresh token analysis step ${index} ${"notes ".repeat(400)}` },
								],
				},
			});
		}
		const harness = createHarness({ branch });

		await harness.invokeCommand("rename-session");

		const prompt = harness.providerPrompts[0] ?? "";
		// A title needs a small, balanced sample, not a long transcript: the
		// evidence stays under 8,000 characters plus the fixed prompt scaffold.
		expect(prompt.length).toBeLessThan(9_000);
		expect(prompt).toContain("Investigate the refresh token rotation bug, message 0");
		expect(prompt).toContain("Investigate the refresh token rotation bug, message 298");
		expect(prompt).toContain("Refresh token analysis step 299");
		expect(prompt).not.toContain("Refresh token analysis step 297");
		expect(prompt).toContain("omitted");
		expect(harness.setNames).toEqual(["Fix refresh token handling"]);
	});

	test("manual rename samples user requests across the whole session, not only the tail", async () => {
		const branch: unknown[] = [];
		const topics = ["checkout flow", "invoice export", "search ranking"];
		for (let index = 0; index < 240; index++) {
			const topic = topics[Math.floor(index / 80)];
			branch.push({ type: "message", message: { role: "user", content: `Work on the ${topic}, request ${index}` } });
			branch.push({
				type: "message",
				message: { role: "assistant", content: [{ type: "text", text: `Progress on the ${topic} ${"notes ".repeat(300)}` }] },
			});
		}
		const harness = createHarness({ branch });

		await harness.invokeCommand("rename-session");

		const prompt = harness.providerPrompts[0] ?? "";
		// Opening goal, a middle-phase request, and the latest request all reach the model.
		expect(prompt).toContain("Work on the checkout flow, request 0");
		expect(prompt).toMatch(/Work on the invoice export, request \d+/);
		expect(prompt).toContain("Work on the search ranking, request 239");
		// Sampled requests keep session order.
		const middle = prompt.search(/Work on the invoice export, request \d+/);
		expect(prompt.indexOf("Work on the checkout flow, request 0")).toBeLessThan(middle);
		expect(middle).toBeLessThan(prompt.indexOf("Work on the search ranking, request 239"));
		// The model is told to name the whole session rather than the latest turn.
		expect(prompt).toContain("overall arc");
	});

	test("manual rename sends every request when the session is short", async () => {
		const harness = createHarness({
			branch: [
				{ type: "message", message: { role: "user", content: "Fix the login redirect" } },
				{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Fixed the redirect." }] } },
				{ type: "message", message: { role: "user", content: "Also add a regression test" } },
				{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Added the test." }] } },
				{ type: "message", message: { role: "user", content: "Now update the changelog" } },
				{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Updated the changelog." }] } },
			],
		});

		await harness.invokeCommand("rename-session");

		const prompt = harness.providerPrompts[0] ?? "";
		expect(prompt).toContain("Fix the login redirect");
		expect(prompt).toContain("Also add a regression test");
		expect(prompt).toContain("Now update the changelog");
		expect(prompt).toContain("Updated the changelog.");
		expect(prompt).not.toContain("Fixed the redirect.");
		expect(prompt).not.toContain("omitted");
	});

	test("manual rename replaces loaded skill and file bodies with short labels", async () => {
		const skillBody = `SKILL-BODY-SENTINEL ${"guidance ".repeat(400)}`;
		const fileBody = `FILE-BODY-SENTINEL ${"content ".repeat(400)}`;
		const harness = createHarness({
			branch: [
				{
					type: "message",
					message: {
						role: "user",
						content: `<skill name="pi-docs" location="/skills/pi-docs/SKILL.md">\n${skillBody}\n</skill>\n\nWork on the herdr prompt-state handoff`,
					},
				},
				{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Read the handoff." }] } },
				{
					type: "message",
					message: {
						role: "user",
						content: [{ type: "text", text: `<file name="/tmp/notes/handoff.md">\n${fileBody}\n</file>\nSummarize this file` }],
					},
				},
			],
		});

		await harness.invokeCommand("rename-session");

		const prompt = harness.providerPrompts[0] ?? "";
		expect(prompt).not.toContain("SKILL-BODY-SENTINEL");
		expect(prompt).not.toContain("FILE-BODY-SENTINEL");
		expect(prompt).toContain("[Original request]: [skill: pi-docs] Work on the herdr prompt-state handoff");
		expect(prompt).toContain("[file: handoff.md] Summarize this file");
	});

	test("manual rename removes the whole outer body of nested skill and file blocks", async () => {
		const harness = createHarness({
			branch: [
				{
					type: "message",
					message: {
						role: "user",
						content:
							'<skill name="outer" location="/skills/outer/SKILL.md">guide <skill name="inner" location="/skills/inner/SKILL.md">inner</skill> SKILL-OUTER-SENTINEL</skill>' +
							'\n<file name="/tmp/archive.md">heading <file name="/tmp/inner.txt">inner</file> FILE-OUTER-SENTINEL</file>\nFix the login redirect',
					},
				},
			],
			titles: ["", ""],
		});

		await harness.invokeCommand("rename-session");

		const prompt = harness.providerPrompts[0] ?? "";
		expect(prompt).not.toContain("SKILL-OUTER-SENTINEL");
		expect(prompt).not.toContain("FILE-OUTER-SENTINEL");
		expect(prompt).toContain("[Original request]: [skill: outer] [file: archive.md] Fix the login redirect");
		// The deterministic fallback uses only the user's own words.
		expect(harness.setNames).toEqual(["fix the login redirect"]);
	});

	test("manual rename skips a label-only opening message even when the file name has brackets", async () => {
		const harness = createHarness({
			branch: [
				{ type: "message", message: { role: "user", content: '<file name="/tmp/notes[1].md">\nbody\n</file>' } },
				{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Read the notes." }] } },
				{ type: "message", message: { role: "user", content: "Fix the login redirect" } },
			],
			titles: ["", ""],
		});

		await harness.invokeCommand("rename-session");

		expect(harness.providerPrompts[0] ?? "").toContain("[Original request]: Fix the login redirect");
		expect(harness.setNames).toEqual(["fix the login redirect"]);
	});

	test("manual rename ignores failed assistant replies as the latest reply", async () => {
		const harness = createHarness({
			branch: [
				{ type: "message", message: { role: "user", content: "Fix the refresh token rotation bug" } },
				{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Rotated tokens correctly." }], stopReason: "stop" } },
				{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Provider overloaded partial" }], stopReason: "error" } },
			],
		});

		await harness.invokeCommand("rename-session");

		const prompt = harness.providerPrompts[0] ?? "";
		expect(prompt).toContain("Rotated tokens correctly.");
		expect(prompt).not.toContain("Provider overloaded partial");
	});

	test("does not use an errored assistant response as the agent summary", async () => {
		const harness = createHarness();

		await harness.emit("session_start", { type: "session_start", reason: "startup" });
		await harness.emit("input", {
			type: "input",
			text: "Investigate refresh token handling",
			source: "interactive",
			streamingBehavior: undefined,
		});
		await harness.emit("agent_start", { type: "agent_start" });
		await harness.emit("agent_end", {
			type: "agent_end",
			messages: [
				{
					role: "assistant",
					content: [{ type: "text", text: "Unauthorized internal error details" }],
					stopReason: "error",
				},
			],
		});
		await harness.emit("agent_settled", { type: "agent_settled" });
		await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });

		expect(harness.setNames).toEqual(["Fix refresh token handling"]);
		expect(harness.providerPrompts[0]).not.toContain("Unauthorized internal error details");
	});

	test("gives the title provider an abort signal", async () => {
		const harness = createHarness();

		await harness.emit("session_start", { type: "session_start", reason: "startup" });
		await harness.emit("input", {
			type: "input",
			text: "Investigate refresh token handling",
			source: "interactive",
			streamingBehavior: undefined,
		});
		await harness.emit("agent_start", { type: "agent_start" });
		await harness.emit("agent_end", {
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "Found refresh token reuse." }] }],
		});
		await harness.emit("agent_settled", { type: "agent_settled" });
		await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });

		expect(harness.providerSignals[0]).toBeInstanceOf(AbortSignal);
	});

	test("sends the pi session id for manual renames", async () => {
		const harness = createHarness({
			branch: [
				{ type: "message", message: { role: "user", content: "Fix the refresh token rotation bug" } },
				{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Fixed the rotation." }] } },
			],
		});

		await harness.invokeCommand("rename-session");

		expect(harness.providerSessionIds).toEqual(["session-abc"]);
	});

	test("sends the pi session id for automatic naming too", async () => {
		const harness = createHarness({ sessionId: "0199abcd-session" });

		await harness.emit("session_start", { type: "session_start", reason: "startup" });
		await harness.emit("input", {
			type: "input",
			text: "Investigate refresh token handling",
			source: "interactive",
			streamingBehavior: undefined,
		});
		await harness.emit("agent_start", { type: "agent_start" });
		await harness.emit("agent_end", {
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "Found refresh token reuse." }] }],
		});
		await harness.emit("agent_settled", { type: "agent_settled" });
		await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });

		// opencode.ai rejects title requests without x-opencode-session (MissingSessionID).
		expect(harness.providerSessionIds).toEqual(["0199abcd-session"]);
		expect(harness.setNames).toEqual(["Fix refresh token handling"]);
	});

	test("commits the latest staged idle input when the agent actually starts", async () => {
		const harness = createHarness();

		await harness.emit("session_start", { type: "session_start", reason: "startup" });
		await harness.emit("input", {
			type: "input",
			text: "This input was handled before an agent run",
			source: "interactive",
			streamingBehavior: undefined,
		});
		await harness.emit("input", {
			type: "input",
			text: "Investigate refresh token handling",
			source: "interactive",
			streamingBehavior: undefined,
		});
		await harness.emit("agent_start", { type: "agent_start" });
		await harness.emit("agent_end", {
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "Found refresh token reuse." }] }],
		});
		await harness.emit("agent_settled", { type: "agent_settled" });
		await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });

		const prompt = harness.providerPrompts[0] ?? "";
		expect(prompt).toContain("Investigate refresh token handling");
		expect(prompt).not.toContain("This input was handled before an agent run");
	});

	test("waits for settlement and uses the final successful run after an error", async () => {
		const harness = createHarness();

		await harness.emit("session_start", { type: "session_start", reason: "startup" });
		await harness.emit("input", {
			type: "input",
			text: "Investigate refresh token handling",
			source: "interactive",
			streamingBehavior: undefined,
		});
		await harness.emit("agent_start", { type: "agent_start" });
		await harness.emit("agent_end", {
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "Temporary provider failure" }], stopReason: "error" }],
		});
		expect(harness.providerPrompts).toEqual([]);

		await harness.emit("agent_end", {
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "Found refresh token reuse." }], stopReason: "stop" }],
		});
		expect(harness.providerPrompts).toEqual([]);

		await harness.emit("agent_settled", { type: "agent_settled" });
		await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });

		expect(harness.providerPrompts[0]).toContain("Found refresh token reuse.");
		expect(harness.providerPrompts[0]).not.toContain("Temporary provider failure");
	});

	test("ignores extension and steering inputs when capturing the original request", async () => {
		const harness = createHarness();

		await harness.emit("session_start", { type: "session_start", reason: "startup" });
		await harness.emit("input", {
			type: "input",
			text: "Injected extension request",
			source: "extension",
			streamingBehavior: undefined,
		});
		await harness.emit("input", {
			type: "input",
			text: "Investigate refresh token handling",
			source: "interactive",
			streamingBehavior: undefined,
		});
		await harness.emit("agent_start", { type: "agent_start" });
		await harness.emit("input", {
			type: "input",
			text: "Focus on logging instead",
			source: "interactive",
			streamingBehavior: "steer",
		});
		await harness.emit("agent_end", {
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "Found refresh token reuse." }] }],
		});
		await harness.emit("agent_settled", { type: "agent_settled" });
		await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });

		const prompt = harness.providerPrompts[0] ?? "";
		expect(prompt).toContain("Investigate refresh token handling");
		expect(prompt).not.toContain("Injected extension request");
		expect(prompt).not.toContain("Focus on logging instead");
	});

	test("does not auto-name resumed or explicitly named sessions", async () => {
		const resumed = createHarness({
			branch: [{ type: "message", message: { role: "user", content: "Existing conversation" } }],
		});
		await resumed.emit("session_start", { type: "session_start", reason: "resume" });
		await resumed.emit("input", {
			type: "input",
			text: "Continue the work",
			source: "interactive",
			streamingBehavior: undefined,
		});
		await resumed.emit("agent_start", { type: "agent_start" });
		await resumed.emit("agent_settled", { type: "agent_settled" });

		const explicitlyCleared = createHarness();
		explicitlyCleared.recordSessionInfo("existing-session-info", undefined);
		await explicitlyCleared.emit("session_start", { type: "session_start", reason: "startup" });
		await explicitlyCleared.emit("input", {
			type: "input",
			text: "Investigate refresh token handling",
			source: "interactive",
			streamingBehavior: undefined,
		});
		await explicitlyCleared.emit("agent_start", { type: "agent_start" });
		await explicitlyCleared.emit("agent_settled", { type: "agent_settled" });

		expect(resumed.providerPrompts).toEqual([]);
		expect(explicitlyCleared.providerPrompts).toEqual([]);
	});

	test("bounds shutdown even when a provider ignores cancellation", async () => {
		const harness = createHarness({ neverResolve: true });
		const originalSetTimeout = globalThis.setTimeout;
		globalThis.setTimeout = ((callback: TimerHandler, delay?: number, ...args: unknown[]) => {
			if (delay === 60_000) {
				queueMicrotask(() => (callback as (...callbackArgs: unknown[]) => void)(...args));
				return 1 as unknown as ReturnType<typeof setTimeout>;
			}
			return originalSetTimeout(callback, delay, ...args);
		}) as typeof setTimeout;

		try {
			await harness.emit("session_start", { type: "session_start", reason: "startup" });
			await harness.emit("input", {
				type: "input",
				text: "Investigate refresh token handling",
				source: "interactive",
				streamingBehavior: undefined,
			});
			await harness.emit("agent_start", { type: "agent_start" });
			await harness.emit("agent_end", {
				type: "agent_end",
				messages: [{ role: "assistant", content: [{ type: "text", text: "Found refresh token reuse." }] }],
			});
			await harness.emit("agent_settled", { type: "agent_settled" });

			const outcome = await Promise.race([
				harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }).then(() => "completed"),
				new Promise<string>((resolve) => originalSetTimeout(() => resolve("timed-out"), 50)),
			]);
			expect(outcome).toBe("completed");
		} finally {
			globalThis.setTimeout = originalSetTimeout;
		}
	});

	test("preserves an explicit name clear before the naming attempt starts", async () => {
		const harness = createHarness();

		await harness.emit("session_start", { type: "session_start", reason: "startup" });
		await harness.emit("input", {
			type: "input",
			text: "Investigate refresh token handling",
			source: "interactive",
			streamingBehavior: undefined,
		});
		await harness.emit("agent_start", { type: "agent_start" });
		await harness.emit("agent_end", {
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "Found refresh token reuse." }] }],
		});
		harness.recordSessionInfo("manual-clear", undefined);
		await harness.emit("session_info_changed", { type: "session_info_changed", name: undefined });
		await harness.emit("agent_settled", { type: "agent_settled" });

		expect(harness.providerPrompts).toEqual([]);
		expect(harness.setNames).toEqual([]);
	});
});

describe("title rule enforcement", () => {
	const agentsmdBranch = [
		{ type: "message", message: { role: "user", content: "Improve the agentsmd skill using Dex Horthy's improve-claude-md principles" } },
		{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Improved the agentsmd skill and published it." }] } },
	];

	test("regenerates from the rejection instead of truncating mid-phrase", async () => {
		const overlong = "Improve agentsmd skill using Dex Horthy's improve-claude-md, then benchmark and publish it";
		const harness = createHarness({
			branch: agentsmdBranch,
			titles: [overlong, "Improve agentsmd skill from Dex Horthy's improve-claude-md"],
		});

		await harness.invokeCommand("rename-session");

		expect(harness.providerPrompts).toHaveLength(2);
		expect(harness.providerPrompts[0] ?? "").toContain("at most 72 characters");
		const retryPrompt = harness.providerPrompts[1] ?? "";
		expect(retryPrompt).toContain(overlong);
		expect(retryPrompt).toContain(`${overlong.length} characters, limit is 72`);
		expect(harness.setNames).toEqual(["Improve agentsmd skill from Dex Horthy's improve-claude-md"]);
	});

	test("falls back when the retry repeats the rejected overlong title", async () => {
		const overlong = "Improve agentsmd skill using Dex Horthy's improve-claude-md, then benchmark and publish it";
		const harness = createHarness({
			branch: agentsmdBranch,
			titles: [overlong, overlong],
		});

		await harness.invokeCommand("rename-session");

		expect(harness.providerPrompts).toHaveLength(2);
		expect(harness.setNames[0] ?? "").not.toBe("Improve agentsmd skill using Dex Horthy's improve-claude-md, then");
		expect(harness.setNames).toEqual(["improve the agentsmd skill using dex horthy's improve-claude-md"]);
	});

	test("bounds the rejected-title echo in the retry prompt", async () => {
		const huge = "X".repeat(5_000);
		const harness = createHarness({
			branch: agentsmdBranch,
			titles: [huge, "Improve agentsmd skill from Dex Horthy's improve-claude-md"],
		});

		await harness.invokeCommand("rename-session");

		expect(harness.providerPrompts).toHaveLength(2);
		const retryPrompt = harness.providerPrompts[1] ?? "";
		expect(retryPrompt).toContain("5000 characters, limit is 72");
		expect(retryPrompt.length).toBeLessThan((harness.providerPrompts[0] ?? "").length + 400);
		expect(harness.setNames).toEqual(["Improve agentsmd skill from Dex Horthy's improve-claude-md"]);
	});

	test("keeps the deterministic fallback for unusable first attempts", async () => {
		const harness = createHarness({
			branch: [{ type: "message", message: { role: "user", content: "Fix the refresh token rotation bug in the auth service" } }],
			titles: [""],
		});

		await harness.invokeCommand("rename-session");

		expect(harness.setNames).toEqual(["fix the refresh token rotation bug in the auth service"]);
	});
});

describe("rename-session failure diagnostics", () => {
	const renameBranch = [
		{ type: "message", message: { role: "user", content: "Fix the refresh token rotation bug" } },
		{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Fixed the rotation." }] } },
	];

	function warning(harness: { notifications: Array<{ message: string; level: string }> }): string {
		const message = harness.notifications.find((entry) => entry.level === "warning")?.message;
		expect(message).toBeDefined();
		return message ?? "";
	}

	const SENTINEL = "SECRET-TOKEN-DO-NOT-ECHO";

	test("classifies a provider error response and keeps the current title", async () => {
		const harness = createHarness({
			branch: renameBranch,
			providerStopReason: "error",
			providerErrorMessage: "429 rate limit exceeded, retry after 30s",
		});

		await harness.invokeCommand("rename-session");

		// A real provider failure must not become a deterministic fallback title.
		expect(harness.setNames).toEqual([]);
		const message = warning(harness);
		expect(message).toContain("Could not generate a session title");
		expect(message).toContain("title model request failed");
		expect(message).toContain("rate limited");
		// Raw provider payload text must not reach the user.
		expect(message).not.toContain("retry after 30s");
		expect(message).toContain("/name");
	});

	test("never echoes a returned provider error containing a sentinel secret", async () => {
		const harness = createHarness({
			branch: renameBranch,
			providerStopReason: "error",
			// Sentinel sits inside the first 200 chars, followed by raw payload.
			providerErrorMessage: `${SENTINEL} gateway trace\n${"payload ".repeat(100)}`,
		});

		await harness.invokeCommand("rename-session");

		const message = warning(harness);
		expect(message).not.toContain(SENTINEL);
		expect(message).not.toContain("gateway trace");
		expect(message).toContain("the title model request failed");
		expect(message.length).toBeLessThan(200);
	});

	test("classifies a thrown provider failure and never echoes its sentinel secret", async () => {
		const harness = createHarness({ branch: renameBranch, providerThrows: `${SENTINEL} fetch failed` });

		await harness.invokeCommand("rename-session");

		expect(harness.setNames).toEqual([]);
		const message = warning(harness);
		expect(message).toContain("title model request failed");
		expect(message).toContain("network request failed");
		expect(message).not.toContain(SENTINEL);
	});

	test("reports authentication failure without requesting a title", async () => {
		const restore = useSettingsFixture("empty");
		const harness = createHarness({ branch: renameBranch, auth: { ok: false, error: 'No API key found for "test"' } });

		try {
			await harness.invokeCommand("rename-session");
		} finally {
			restore();
		}

		expect(harness.providerPrompts).toEqual([]);
		expect(harness.setNames).toEqual([]);
		const message = warning(harness);
		expect(message).toContain("authentication failed");
		expect(message).toContain('no API key found for provider "test"');
	});

	test("never echoes a raw credential error containing a sentinel secret", async () => {
		const restore = useSettingsFixture("empty");
		const harness = createHarness({
			branch: renameBranch,
			auth: { ok: false, error: `${SENTINEL}: credential command failed with exit code 1` },
		});

		try {
			await harness.invokeCommand("rename-session");
		} finally {
			restore();
		}

		expect(harness.providerPrompts).toEqual([]);
		const message = warning(harness);
		expect(message).toContain("authentication failed");
		expect(message).toContain('credential resolution failed for provider "test"');
		expect(message).not.toContain(SENTINEL);
	});

	test("treats a rejected credential lookup as an authentication failure", async () => {
		const restore = useSettingsFixture("empty");
		const harness = createHarness({ branch: renameBranch, authThrows: "keychain unavailable" });

		try {
			await harness.invokeCommand("rename-session");
		} finally {
			restore();
		}

		expect(harness.providerPrompts).toEqual([]);
		expect(harness.setNames).toEqual([]);
		expect(warning(harness)).toContain("authentication failed");
	});

	test("reports an unregistered provider without requesting a title", async () => {
		const harness = createHarness({ branch: renameBranch, providerMiss: true });

		await harness.invokeCommand("rename-session");

		expect(harness.providerPrompts).toEqual([]);
		expect(warning(harness)).toContain('provider "test" is not registered');
	});

	test("reports a missing title model without requesting a title", async () => {
		const restore = useSettingsFixture("empty");
		const harness = createHarness({ branch: renameBranch, registryMiss: true });

		try {
			await harness.invokeCommand("rename-session");
		} finally {
			restore();
		}

		expect(harness.providerPrompts).toEqual([]);
		const message = warning(harness);
		expect(message).toContain("no title model is available");
		expect(message).toContain('"test/title-model"');
	});

	test("reports disabled configuration without requesting a title", async () => {
		const restore = useSettingsFixture("disabled");
		const harness = createHarness({ branch: renameBranch });

		try {
			await harness.invokeCommand("rename-session");
		} finally {
			restore();
		}

		expect(harness.providerPrompts).toEqual([]);
		expect(harness.setNames).toEqual([]);
		expect(warning(harness)).toContain("disabled");
	});

	test("reports a timeout and keeps the current title", async () => {
		const harness = createHarness({ branch: renameBranch, neverResolve: true });
		const originalSetTimeout = globalThis.setTimeout;
		globalThis.setTimeout = ((callback: TimerHandler, delay?: number, ...args: unknown[]) => {
			if (delay === 60_000) {
				queueMicrotask(() => (callback as (...callbackArgs: unknown[]) => void)(...args));
				return 1 as unknown as ReturnType<typeof setTimeout>;
			}
			return originalSetTimeout(callback, delay, ...args);
		}) as typeof setTimeout;

		try {
			await harness.invokeCommand("rename-session");
		} finally {
			globalThis.setTimeout = originalSetTimeout;
		}

		expect(harness.setNames).toEqual([]);
		expect(warning(harness)).toContain("timed out after 60 seconds");
	});

	test("reports a session with no conversation evidence", async () => {
		const harness = createHarness({ branch: [] });

		await harness.invokeCommand("rename-session");

		expect(harness.providerPrompts).toEqual([]);
		expect(harness.setNames).toEqual([]);
		expect(warning(harness)).toContain("no conversation messages");
	});

	test("reports an unusable title when validation and fallback both fail", async () => {
		const harness = createHarness({
			branch: [{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "I refuse to help." }] } }],
			titles: ["ok", "ok"],
		});

		await harness.invokeCommand("rename-session");

		expect(harness.providerPrompts).toHaveLength(2);
		expect(harness.setNames).toEqual([]);
		expect(warning(harness)).toContain("not a usable title");
	});

	test("declines to rename a Ralph-loop-managed title with a specific message", async () => {
		const harness = createHarness({ branch: renameBranch });
		harness.recordSessionInfo("ralph-iteration", "Ralph loop iteration 2/5");

		await harness.invokeCommand("rename-session");

		expect(harness.providerPrompts).toEqual([]);
		expect(harness.setNames).toEqual([]);
		expect(warning(harness)).toContain("Ralph loop");
	});
});

describe("automatic naming failure warning above the editor", () => {
	const SENTINEL = "SECRET-TOKEN-DO-NOT-ECHO";
	const renameBranch = [
		{ type: "message", message: { role: "user", content: "Investigate refresh token handling" } },
		{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Found refresh token reuse." }] } },
	];

	type Harness = ReturnType<typeof createHarness>;

	async function runTurn(harness: Harness, text = "Investigate refresh token handling") {
		await harness.emit("input", { type: "input", text, source: "interactive", streamingBehavior: undefined });
		await harness.emit("agent_start", { type: "agent_start" });
		await harness.emit("agent_end", {
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "Found refresh token reuse." }], stopReason: "stop" }],
		});
		await harness.emit("agent_settled", { type: "agent_settled" });
	}

	/** Wait until the automatic attempt started by agent_settled has finished. */
	async function settle() {
		for (let tick = 0; tick < 20; tick++) await Promise.resolve();
		await new Promise((resolve) => setTimeout(resolve, 0));
	}

	/** Every line shown above the editor, across widget keys. */
	function shownLines(harness: Harness): string[] {
		return [...harness.widgets.values()].flat();
	}

	// Issue #4: a missing title model left the session unnamed without any warning.
	test("a missing title model shows one warning above the editor that a later turn does not repeat", async () => {
		const restore = useSettingsFixture("empty");
		const harness = createHarness({ registryMiss: true });

		try {
			await harness.emit("session_start", { type: "session_start", reason: "startup" });
			await runTurn(harness);
			await settle();
			const afterFirstTurn = shownLines(harness);
			const updatesAfterFirstTurn = harness.widgetUpdates;
			await runTurn(harness, "Also add a regression test");
			await settle();

			expect(harness.setNames).toEqual([]);
			expect(afterFirstTurn).toHaveLength(1);
			expect(afterFirstTurn[0]).toContain("no title model is available");
			expect(afterFirstTurn[0]).toContain("autoSessionTitles");
			expect(afterFirstTurn[0]).toContain("/rename-session");
			// The warning lives above the editor, not as chat lines that scroll away.
			expect(harness.notifications).toEqual([]);
			expect(shownLines(harness)).toEqual(afterFirstTurn);
			expect(harness.widgetUpdates).toBe(updatesAfterFirstTurn);
		} finally {
			restore();
		}
	});

	test("a provider error shows the safe classified reason and never the raw provider text", async () => {
		const harness = createHarness({
			providerStopReason: "error",
			providerErrorMessage: `${SENTINEL} 429 rate limit exceeded, retry after 30s`,
		});

		await harness.emit("session_start", { type: "session_start", reason: "startup" });
		await runTurn(harness);
		await settle();

		expect(harness.setNames).toEqual([]);
		const lines = shownLines(harness);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("rate limited");
		expect(lines[0]).toContain("/rename-session");
		expect(lines[0]).not.toContain(SENTINEL);
		expect(lines[0]).not.toContain("retry after 30s");
		expect(harness.notifications).toEqual([]);
	});

	test("disabled automatic titles show no warning", async () => {
		const restore = useSettingsFixture("disabled");
		const harness = createHarness();

		try {
			await harness.emit("session_start", { type: "session_start", reason: "startup" });
			await runTurn(harness);
			await settle();
		} finally {
			restore();
		}

		expect(harness.setNames).toEqual([]);
		expect(harness.widgetUpdates).toBe(0);
		expect(harness.notifications).toEqual([]);
	});

	test("a failure that arrives after the user named the session shows no warning", async () => {
		const harness = createHarness({ deferTitle: true, providerStopReason: "error", providerErrorMessage: "503 service unavailable" });

		await harness.emit("session_start", { type: "session_start", reason: "startup" });
		await runTurn(harness);
		harness.recordSessionInfo("manual-name", "Refresh token work");
		await harness.emit("session_info_changed", { type: "session_info_changed", name: "Refresh token work" });
		harness.releaseTitle();
		await settle();

		expect(harness.widgetUpdates).toBe(0);
		expect(harness.notifications).toEqual([]);
	});

	test("a failure that arrives while the session is being left shows no warning", async () => {
		const harness = createHarness({ deferTitle: true, providerStopReason: "error", providerErrorMessage: "503 service unavailable" });

		await harness.emit("session_start", { type: "session_start", reason: "startup" });
		await runTurn(harness);
		const shutdown = harness.emit("session_shutdown", { type: "session_shutdown", reason: "new" });
		harness.releaseTitle();
		await shutdown;

		expect(shownLines(harness)).toEqual([]);
		expect(harness.widgetUpdates).toBe(0);
	});

	test("the warning stays when the name is cleared and goes when the session is named", async () => {
		const harness = createHarness({ providerStopReason: "error", providerErrorMessage: "503 service unavailable" });

		await harness.emit("session_start", { type: "session_start", reason: "startup" });
		await runTurn(harness);
		await settle();
		expect(shownLines(harness)).toHaveLength(1);

		await harness.emit("session_info_changed", { type: "session_info_changed", name: undefined });
		expect(shownLines(harness)).toHaveLength(1);

		// /name <title> reaches the extension as session_info_changed.
		await harness.emit("session_info_changed", { type: "session_info_changed", name: "Refresh token work" });
		expect(shownLines(harness)).toEqual([]);
	});

	test("the warning goes when the session is left", async () => {
		const harness = createHarness({ providerStopReason: "error", providerErrorMessage: "503 service unavailable" });

		await harness.emit("session_start", { type: "session_start", reason: "startup" });
		await runTurn(harness);
		await settle();
		expect(shownLines(harness)).toHaveLength(1);

		await harness.emit("session_shutdown", { type: "session_shutdown", reason: "resume" });

		expect(shownLines(harness)).toEqual([]);
	});

	test("a failed /rename-session retry updates the same warning line instead of adding a chat warning", async () => {
		const harness = createHarness({ providerStopReason: "error", providerErrorMessage: "503 service unavailable" });

		await harness.emit("session_start", { type: "session_start", reason: "startup" });
		await runTurn(harness);
		// The branch holds the first turn once it has run.
		harness.setOptions({ branch: renameBranch });
		await settle();
		expect(shownLines(harness)[0]).toContain("server error");

		harness.setOptions({ providerStopReason: undefined, providerErrorMessage: undefined, providerThrows: `${SENTINEL} fetch failed` });
		await harness.invokeCommand("rename-session");

		const lines = shownLines(harness);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("network request failed");
		expect(lines[0]).not.toContain("server error");
		expect(lines[0]).not.toContain(SENTINEL);
		expect(harness.notifications).toEqual([]);
		expect(harness.setNames).toEqual([]);
	});

	// Review finding: a retry that failed for the same reason left the screen
	// unchanged, so the command looked like it never ran.
	test("a /rename-session retry that fails for the same reason still tells the user it ran", async () => {
		const harness = createHarness({ providerStopReason: "error", providerErrorMessage: "503 service unavailable" });

		await harness.emit("session_start", { type: "session_start", reason: "startup" });
		await runTurn(harness);
		// The branch holds the first turn once it has run.
		harness.setOptions({ branch: renameBranch });
		await settle();
		const before = shownLines(harness);
		expect(before).toHaveLength(1);

		await harness.invokeCommand("rename-session");

		expect(shownLines(harness)).toEqual(before);
		expect(harness.notifications).toHaveLength(1);
		expect(harness.notifications[0]?.level).toBe("warning");
		expect(harness.notifications[0]?.message).toContain("server error");
		expect(harness.setNames).toEqual([]);
	});

	test("a successful /rename-session retry names the session and removes the warning", async () => {
		const harness = createHarness({ providerStopReason: "error", providerErrorMessage: "503 service unavailable" });

		await harness.emit("session_start", { type: "session_start", reason: "startup" });
		await runTurn(harness);
		// The branch holds the first turn once it has run.
		harness.setOptions({ branch: renameBranch });
		await settle();
		expect(shownLines(harness)).toHaveLength(1);

		harness.setOptions({ providerStopReason: undefined, providerErrorMessage: undefined });
		await harness.invokeCommand("rename-session");

		expect(harness.setNames).toEqual(["Fix refresh token handling"]);
		expect(shownLines(harness)).toEqual([]);
		expect(harness.notifications).toEqual([{ message: "Session renamed: Fix refresh token handling", level: "info" }]);
	});

	test("a standalone /rename-session failure warns in the chat and leaves the editor area alone", async () => {
		const harness = createHarness({ providerStopReason: "error", providerErrorMessage: "503 service unavailable", branch: renameBranch });

		await harness.invokeCommand("rename-session");

		expect(harness.widgetUpdates).toBe(0);
		expect(harness.notifications).toHaveLength(1);
		expect(harness.notifications[0]?.level).toBe("warning");
		expect(harness.notifications[0]?.message).toContain("Could not generate a session title");
	});
});

describe("provider continuation state", () => {
	// Pi 1.5.1+ continues Anthropic conversations through server-side message
	// threads keyed by the session ID. A title request shares that ID, so it
	// must not replace the thread of the real conversation (pi-ai
	// StreamOptions.disableContinuation).
	test("a title request leaves the session's Anthropic message thread to the conversation", async () => {
		const sessionId = `thread-session-${crypto.randomUUID()}`;
		const threads: unknown[] = [];
		let replies = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const body = (await request.json()) as { model: string; thread?: unknown };
				threads.push(body.thread);
				replies++;
				const text = replies === 2 ? '{"title":"Fix refresh token rotation"}' : "Done.";
				const events = [
					{ type: "message_start", message: { id: `msg_${replies}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } },
					{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
					{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
					{ type: "content_block_stop", index: 0 },
					{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
					{ type: "message_stop" },
				];
				return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
					headers: { "Content-Type": "text/event-stream" },
				});
			},
		});
		const restore = useSettingsFixture("empty");

		try {
			const provider = anthropicProvider();
			const baseModel = provider.getModels()[0];
			if (!baseModel) throw new Error("anthropic provider has no models for this regression test");
			const model = { ...baseModel, baseUrl: server.url.toString().replace(/\/$/, ""), compat: { ...baseModel.compat, supportsMessageThreads: true } };
			const streamOptions = { apiKey: "local-test-key", sessionId, signal: AbortSignal.timeout(5_000) };
			const opening = { role: "user" as const, content: "Fix the refresh token rotation bug", timestamp: 0 };

			const reply: AssistantMessage = await provider.streamSimple(model, normalizeContext({ messages: [opening] }), streamOptions).result();
			expect(reply.stopReason).toBe("stop");

			const harness = createHarness({
				sessionId,
				registry: { model, provider },
				branch: [
					{ type: "message", message: opening },
					{ type: "message", message: reply },
				],
			});
			await harness.invokeCommand("rename-session");
			expect(harness.setNames).toEqual(["Fix refresh token rotation"]);

			const next = { role: "user" as const, content: "Also add a test", timestamp: 1 };
			const followUp = await provider.streamSimple(model, normalizeContext({ messages: [opening, reply, next] }), streamOptions).result();
			expect(followUp.stopReason).toBe("stop");

			// The conversation's next request continues its own reply, not the title reply.
			expect(threads[0]).toEqual({ type: "create" });
			expect(threads[2]).toEqual({ type: "continue", previous_message_id: "msg_1" });
		} finally {
			restore();
			await server.stop(true);
		}
	});
});
