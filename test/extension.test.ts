import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPersistentModeExtension, parseStartCommandArgs, PERSISTENT_STATE_ENTRY_TYPE } from "../index.ts";
import type { PersistentConfig, VerifyRunner, WorkerRunner } from "../lib/types.ts";

/** Minimal in-memory mock of OMP's ExtensionAPI and ExtensionContext for end-to-end tests. */
function createMockOmpHarness(options?: {
	config?: PersistentConfig;
	workerRunner?: WorkerRunner;
	verifyRunner?: VerifyRunner;
	waitPollIntervalMs?: number;
	statusDir?: string | false;
}) {
	const statusDir = options?.statusDir ?? mkdtempSync(join(tmpdir(), "omp-persistent-test-"));
	const handlers = new Map<string, Array<(...args: any[]) => any>>();
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	const branch: any[] = [];
	const sentUserMessages: string[] = [];
	const notifications: Array<{ message: string; level?: string }> = [];
	const statusHistory: Array<string | undefined> = [];
	let activeTools = [
		"read",
		"edit",
		"write",
		"bash",
		"persistent_start",
		"persistent_team",
		"persistent_wait",
		"persistent_pause",
		"persistent_resume",
		"persistent_status",
		"persistent_finish",
		"persistent_stop",
	];
	let pendingMessages = false;
	let idle = true;
	let abortCalls = 0;
	let sessionId = "sess-1";
	let sessionModesState = {
		goal: { status: "inactive" as "inactive" | "active" | "paused" },
		loop: { status: "inactive" as "inactive" | "active" | "paused" },
	};

	const schemaNode = () => ({
		describe: () => schemaNode(),
		optional: () => schemaNode(),
	});

	const pi = {
		zod: {
			object: () => schemaNode(),
			string: () => schemaNode(),
			number: () => schemaNode(),
			array: () => schemaNode(),
		},
		setLabel: () => { },
		on(event: string, handler: (...args: any[]) => any) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerTool(def: any) {
			tools.set(def.name, def);
		},
		registerCommand(name: string, def: any) {
			commands.set(name, def);
		},
		appendEntry(customType: string, data?: unknown) {
			branch.push({ type: "custom", customType, data });
		},
		async sendUserMessage(content: string) {
			sentUserMessages.push(content);
		},
		getActiveTools() {
			return [...activeTools];
		},
		async setActiveTools(next: string[]) {
			activeTools = [...next];
		},
	};

	const mainCtx = {
		cwd: "/tmp/project",
		hasUI: true,
		agent: { kind: "main" as const, id: "main", name: "main", depth: 0 },
		isIdle: () => idle,
		abort: () => {
			abortCalls += 1;
		},
		hasPendingMessages: () => pendingMessages,
		sessionModes: {
			getState: () => structuredClone(sessionModesState),
		},
		ui: {
			notify: (message: string, level?: string) => notifications.push({ message, level }),
			setStatus: (_key: string, text: string | undefined) => statusHistory.push(text),
		},
		sessionManager: {
			getSessionId: () => sessionId,
			getBranch: () => branch,
		},
	};

	const ext = createPersistentModeExtension({
		config: options?.config ?? {
			defaultMaxRounds: 5,
			defaultMaxMinutes: 30,
			maxConsecutiveErrors: 3,
			maxParallelAgents: 2,
		},
		createWorkerRunner: options?.workerRunner ? () => options.workerRunner! : undefined,
		createVerifyRunner: options?.verifyRunner ? () => options.verifyRunner! : undefined,
		waitPollIntervalMs: options?.waitPollIntervalMs ?? 20,
		statusDir,
	});
	ext(pi as any);

	async function emit(event: string, payload: any, ctx: any = mainCtx) {
		let lastResult: any;
		for (const fn of handlers.get(event) ?? []) {
			lastResult = await fn(payload, ctx);
		}
		return lastResult;
	}

	async function callTool(name: string, params: Record<string, unknown> = {}, opts?: { signal?: AbortSignal; ctx?: any }) {
		const tool = tools.get(name);
		assert.ok(tool, `tool ${name} should be registered`);
		const result = await tool.execute("call-1", params, opts?.signal, undefined, opts?.ctx ?? mainCtx);
		return JSON.parse(result.content[0].text);
	}

	async function simulateHumanPrompt(text: string) {
		branch.push({ type: "message", message: { role: "user", content: text } });
		await emit("input", { type: "input", text, source: "interactive" });
		await emit("before_agent_start", { type: "before_agent_start", reason: "prompt", prompt: text, systemPrompt: [] });
	}

	async function simulateSessionStop(stopReason = "stop") {
		const res = await emit("session_stop", {
			type: "session_stop",
			last_assistant_message: { role: "assistant", stopReason, timestamp: Date.now() },
			signal: new AbortController().signal,
		});
		if (res?.decision === "block") {
			branch.push({
				type: "custom_message",
				customType: "session-stop-continuation",
				attribution: "agent",
				content: res.reason,
			});
		}
		return res;
	}

	return {
		pi,
		mainCtx,
		statusDir,
		branch,
		tools,
		commands,
		sentUserMessages,
		notifications,
		statusHistory,
		getActiveTools: () => activeTools,
		getAbortCalls: () => abortCalls,
		setIdle: (v: boolean) => {
			idle = v;
		},
		setSessionModes: (next: {
			goal?: "inactive" | "active" | "paused";
			loop?: "inactive" | "active" | "paused";
		}) => {
			if (next.goal !== undefined) sessionModesState.goal.status = next.goal;
			if (next.loop !== undefined) sessionModesState.loop.status = next.loop;
		},
		setPendingMessages: (v: boolean) => {
			pendingMessages = v;
		},
		setSessionId: (id: string) => {
			sessionId = id;
		},
		emit,
		callTool,
		simulateHumanPrompt,
		simulateSessionStop,
	};
}

test("full multi-round loop continues via session_stop until persistent_finish", async () => {
	const h = createMockOmpHarness();
	await h.emit("session_start", { type: "session_start" });
	await h.simulateHumanPrompt("Fix all failing tests in persistent mode");

	const started = await h.callTool("persistent_start", {
		objective: "All tests pass",
		max_rounds: 3,
	});
	assert.equal(started.status, "active");
	assert.equal(started.round, 0);
	assert.equal(started.max_rounds, 3);

	// End of initial human turn -> schedules Round 1
	const r1 = await h.simulateSessionStop("stop");
	assert.equal(r1?.decision, "block");
	assert.match(r1?.reason, /Round: 1\/3/);

	// During automated round 1, calling persistent_start again fails (already active)
	await assert.rejects(() => h.callTool("persistent_start", { objective: "Another" }), /already active/);

	// End of Round 1 -> schedules Round 2
	const r2 = await h.simulateSessionStop("stop");
	assert.equal(r2?.decision, "block");
	assert.match(r2?.reason, /Round: 2\/3/);

	// Model finishes during Round 2
	const finished = await h.callTool("persistent_finish", { summary: "Fixed 2 bugs; npm test green" });
	assert.equal(finished.status, "done");
	assert.match(finished.reason, /Fixed 2 bugs/);

	// session_stop now settles cleanly without blocking
	const afterFinish = await h.simulateSessionStop("stop");
	assert.equal(afterFinish, undefined);
});

test("human-turn guard blocks persistent_start and persistent_resume on automated continuation turns and subagents", async () => {
	const h = createMockOmpHarness();
	await h.emit("session_start", { type: "session_start" });

	// Subagent cannot start persistent mode and has persistent_* hidden on session_start
	const subCtx = {
		...h.mainCtx,
		agent: { kind: "sub" as const, id: "sub-1", name: "scout", depth: 1, parentId: "main" },
	};
	await h.emit("session_start", { type: "session_start" }, subCtx);
	assert.equal(h.getActiveTools().includes("persistent_start"), false);
	await assert.rejects(
		() => h.callTool("persistent_start", { objective: "Sub run" }, { ctx: subCtx }),
		/Only the lead/,
	);

	// Start on a human turn, advance into continuation round 1, pause, then try to resume without human input
	await h.simulateHumanPrompt("Start persistent mode");
	await h.callTool("persistent_start", { objective: "Work", max_rounds: 5 });
	await h.simulateSessionStop("stop"); // now inside automated round 1

	await h.callTool("persistent_pause", { reason: "need user review" });
	await assert.rejects(() => h.callTool("persistent_resume"), /direct human message/);

	// Once user sends a new message, persistent_resume succeeds
	await h.simulateHumanPrompt("Please resume");
	const resumed = await h.callTool("persistent_resume");
	assert.equal(resumed.status, "active");
});

test("pauses on round-limit, consecutive errors, max-tokens, and abort", async () => {
	const h = createMockOmpHarness();
	await h.emit("session_start", { type: "session_start" });
	await h.simulateHumanPrompt("Run");
	await h.callTool("persistent_start", { objective: "Test caps", max_rounds: 1 });

	assert.equal((await h.simulateSessionStop("stop"))?.decision, "block"); // round 1
	assert.equal(await h.simulateSessionStop("stop"), undefined); // round 2 > max_rounds 1
	assert.equal((await h.callTool("persistent_status")).reason, "round-limit");

	// Consecutive errors pause at threshold (3)
	await h.simulateHumanPrompt("New run for errors");
	await h.callTool("persistent_start", { objective: "Error test", max_rounds: 10 });
	assert.equal((await h.simulateSessionStop("error"))?.decision, "block"); // error 1 -> continue
	assert.equal((await h.simulateSessionStop("error"))?.decision, "block"); // error 2 -> continue
	assert.equal(await h.simulateSessionStop("error"), undefined); // error 3 -> pause
	assert.equal((await h.callTool("persistent_status")).reason, "error");

	// Max-tokens (length) pauses immediately
	await h.simulateHumanPrompt("Resume for max tokens");
	await h.callTool("persistent_resume");
	assert.equal(await h.simulateSessionStop("length"), undefined);
	assert.equal((await h.callTool("persistent_status")).reason, "max-tokens");

	// User abort caught even via agent_end when session_stop is skipped
	await h.simulateHumanPrompt("Resume for abort");
	await h.callTool("persistent_resume");
	await h.emit("agent_end", {
		type: "agent_end",
		messages: [{ role: "assistant", stopReason: "aborted", timestamp: 999 }],
	});
	const st = await h.callTool("persistent_status");
	assert.equal(st.status, "paused");
	assert.equal(st.reason, "cancelled");
});

test("persistent_wait wakes on input event and persistent_team enforces read-only tool guard", async () => {
	let capturedWorkerId = "";
	const h = createMockOmpHarness({
		workerRunner: async req => {
			capturedWorkerId = req.workerId;
			// Simulate the child attempting a blocked tool through the extension's tool_call hook
			const blockRes = await h.emit(
				"tool_call",
				{ type: "tool_call", toolName: "bash", input: { command: "rm -rf /" } },
				{
					...h.mainCtx,
					agent: { kind: "sub", id: req.workerId, name: "persistent-specialist", depth: 1, parentId: "main" },
				},
			);
			assert.equal(blockRes?.block, true);
			return { agent: req.workerId, status: "completed", output: "Checked files read-only" };
		},
	});
	await h.emit("session_start", { type: "session_start" });
	await h.simulateHumanPrompt("Run with team and wait");
	await h.callTool("persistent_start", { objective: "Team check", max_rounds: 5, max_agents: 2 });

	// persistent_team runs specialist and reports denied_tools
	const batch = await h.callTool("persistent_team", {
		tasks: [{ role: "reviewer", task: "Check src/ for issues" }],
	});
	assert.ok(capturedWorkerId);
	assert.equal(batch.agents_left, 1);
	assert.equal(batch.needs_attention, true);
	assert.deepEqual(batch.reports[0].denied_tools, ["bash"]);

	// persistent_wait wakes immediately when input arrives
	const waitPromise = h.callTool("persistent_wait", { seconds: 30, reason: "wait for CI" });
	setTimeout(() => {
		void h.emit("input", { type: "input", text: "status update", source: "interactive" });
	}, 25);
	const waitRes = await waitPromise;
	assert.deepEqual(waitRes, { woke: "inbox", check: "wait for CI" });
});

test("/persistent slash command and branch restore work end-to-end", async () => {
	assert.deepEqual(parseStartCommandArgs("--rounds 10 --minutes=45 -a 3 Fix all tests"), {
		objective: "Fix all tests",
		maxRounds: 10,
		maxMinutes: 45,
		maxAgents: 3,
	});

	const h = createMockOmpHarness({
		workerRunner: async req => ({ agent: req.workerId, status: "completed", output: "ok" }),
	});
	await h.emit("session_start", { type: "session_start" });

	const cmd = h.commands.get("persistent");
	await cmd.handler("start --rounds 4 --agents 2 Ship feature", h.mainCtx);
	assert.equal(h.sentUserMessages.length, 1);
	assert.match(h.sentUserMessages[0], /Ship feature/);

	// Branch now contains a persisted active entry; simulating a process restart restores it as paused (restarted)
	assert.ok(h.branch.some(e => e.type === "custom" && e.customType === PERSISTENT_STATE_ENTRY_TYPE));
	await h.emit("session_start", { type: "session_start" });
	const restored = await h.callTool("persistent_status");
	assert.equal(restored.status, "paused");
	assert.equal(restored.reason, "restarted");
	assert.equal(restored.objective, "Ship feature");

	// /persistent resume resumes and sends continuation prompt
	await cmd.handler("resume", h.mainCtx);
	assert.equal((await h.callTool("persistent_status")).status, "active");
	assert.equal(h.sentUserMessages.length, 2);

	// /persistent stop stops cleanly
	await cmd.handler("stop done for now", h.mainCtx);
	const stopped = await h.callTool("persistent_status");
	assert.equal(stopped.status, "stopped");
	assert.equal(stopped.reason, "done for now");
});

test("blocks conflicts with native OMP /goal and /loop modes on start, resume, and session_stop", async () => {
	const h = createMockOmpHarness();
	await h.emit("session_start", { type: "session_start" });
	await h.simulateHumanPrompt("Start persistent mode");

	// Active or paused /goal or /loop blocks persistent_start and /persistent start
	h.setSessionModes({ goal: "active" });
	await assert.rejects(
		() => h.callTool("persistent_start", { objective: "Fix bugs" }),
		/Exit native \/goal \(active\) mode before starting persistent mode/,
	);

	const cmd = h.commands.get("persistent");
	await cmd.handler("start Fix bugs", h.mainCtx);
	assert.equal((await h.callTool("persistent_status")).status, "idle");
	assert.match(h.notifications.at(-1)?.message ?? "", /Exit native \/goal \(active\)/);

	h.setSessionModes({ goal: "inactive", loop: "paused" });
	await assert.rejects(
		() => h.callTool("persistent_start", { objective: "Fix bugs" }),
		/Exit native \/loop \(paused\) mode before starting persistent mode/,
	);

	// Starts cleanly once native modes are inactive
	h.setSessionModes({ loop: "inactive" });
	await h.callTool("persistent_start", { objective: "Fix bugs", max_rounds: 5 });

	// If /goal becomes active mid-run, session_stop pauses persistent mode as mode-conflict
	h.setSessionModes({ goal: "active" });
	const stopDecision = await h.simulateSessionStop("stop");
	assert.equal(stopDecision, undefined);
	const paused = await h.callTool("persistent_status");
	assert.equal(paused.status, "paused");
	assert.equal(paused.reason, "mode-conflict");

	// Resuming while /goal is still active is rejected for both tool and slash command
	await h.simulateHumanPrompt("Resume now");
	await assert.rejects(
		() => h.callTool("persistent_resume"),
		/Exit native \/goal \(active\) mode before resuming persistent mode/,
	);
	await cmd.handler("resume", h.mainCtx);
	assert.equal((await h.callTool("persistent_status")).status, "paused");

	// Once /goal exits, resume succeeds
	h.setSessionModes({ goal: "inactive" });
	const resumed = await h.callTool("persistent_resume");
	assert.equal(resumed.status, "active");
});

test("reset_boundary clears prior state on restore and blocks stale human-turn attribution", async () => {
	const h = createMockOmpHarness({
		verifyRunner: async () => ({ code: 0, stdout: "ok", stderr: "" }),
	});
	await h.emit("session_start", { type: "session_start" });

	const cmd = h.commands.get("persistent");
	await cmd.handler("verify npm test", h.mainCtx);
	await h.simulateHumanPrompt("Work on feature");
	await h.callTool("persistent_start", { objective: "Old objective", max_rounds: 5 });

	// A reset_boundary in the branch must prevent resurrecting pre-reset run state or verifier
	h.branch.push({ type: "reset_boundary" });
	await h.emit("session_start", { type: "session_start" });
	assert.deepEqual(await h.callTool("persistent_status"), { status: "idle" });

	// Pre-reset human message before reset_boundary cannot authorize persistent_start
	await assert.rejects(
		() => h.callTool("persistent_start", { objective: "Should fail without post-reset prompt" }),
		/direct human message/,
	);

	// A new human prompt after reset_boundary authorizes a fresh run
	await h.simulateHumanPrompt("Start fresh post-reset");
	const fresh = await h.callTool("persistent_start", { objective: "Fresh objective", max_rounds: 3 });
	assert.equal(fresh.status, "active");
	assert.equal(fresh.verify_command, undefined);
});

test("/persistent pause and /persistent stop abort an in-flight lead turn without clobbering reason", async () => {
	const h = createMockOmpHarness();
	await h.emit("session_start", { type: "session_start" });
	await h.simulateHumanPrompt("Start long task");
	await h.callTool("persistent_start", { objective: "Long refactor", max_rounds: 5 });

	const cmd = h.commands.get("persistent");

	// Busy lead turn: /persistent pause aborts the turn and keeps the user's reason
	h.setIdle(false);
	await cmd.handler("pause taking a look", h.mainCtx);
	assert.equal(h.getAbortCalls(), 1);
	await h.emit("agent_end", {
		type: "agent_end",
		messages: [{ role: "assistant", stopReason: "aborted", timestamp: 1234 }],
	});
	let st = await h.callTool("persistent_status");
	assert.equal(st.status, "paused");
	assert.equal(st.reason, "taking a look");

	// Already paused while busy on an unrelated turn: /persistent stop does NOT abort the unrelated turn
	await cmd.handler("stop done with old run", h.mainCtx);
	assert.equal(h.getAbortCalls(), 1);
	st = await h.callTool("persistent_status");
	assert.equal(st.status, "stopped");
	assert.equal(st.reason, "done with old run");

	// New active run while idle: /persistent pause does not call abort unnecessarily
	h.setIdle(true);
	await h.simulateHumanPrompt("Start second run");
	await h.callTool("persistent_start", { objective: "Second task", max_rounds: 5 });
	await cmd.handler("pause idle pause", h.mainCtx);
	assert.equal(h.getAbortCalls(), 1);

	// Active run while busy: /persistent stop DOES abort the active lead turn
	await h.simulateHumanPrompt("Resume second run");
	await h.callTool("persistent_resume");
	h.setIdle(false);
	await cmd.handler("stop abort active", h.mainCtx);
	assert.equal(h.getAbortCalls(), 2);

	// Model-initiated persistent_pause / persistent_stop tools never call ctx.abort()
	await h.simulateHumanPrompt("Start third run");
	await h.callTool("persistent_start", { objective: "Third task", max_rounds: 5 });
	await h.callTool("persistent_pause", { reason: "model pause" });
	await h.callTool("persistent_stop", { reason: "model stop" });
	assert.equal(h.getAbortCalls(), 2);
});

test("operator-only /persistent verify gate blocks premature finish, surfaces failure, and completes on exit 0", async () => {
	let verifyBehavior: "fail" | "pass" | "timeout" | "missing" = "fail";
	const seenCommands: string[] = [];

	const h = createMockOmpHarness({
		verifyRunner: async req => {
			seenCommands.push(req.command);
			if (verifyBehavior === "fail") {
				return { code: 1, stdout: "", stderr: "1 test failed: parser.test.ts" };
			}
			if (verifyBehavior === "timeout") {
				return { code: -1, stdout: "", stderr: "", killed: true };
			}
			if (verifyBehavior === "missing") {
				return { code: 127, stdout: "", stderr: "not found" };
			}
			return { code: 0, stdout: "all tests passed", stderr: "" };
		},
	});
	await h.emit("session_start", { type: "session_start" });

	const cmd = h.commands.get("persistent");
	const completions = cmd.getArgumentCompletions("v");
	assert.deepEqual(completions, [{ value: "verify", label: "verify" }]);

	// Subagents cannot invoke /persistent
	const subCtx = {
		...h.mainCtx,
		agent: { kind: "sub" as const, id: "sub-1", name: "worker", depth: 1, parentId: "main" },
	};
	await cmd.handler("verify off", subCtx);
	assert.match(h.notifications.at(-1)?.message ?? "", /Only the lead/);

	// Configure verification while idle and verify persistence across restart
	await cmd.handler("verify npm test", h.mainCtx);
	await h.emit("session_start", { type: "session_start" });
	assert.deepEqual(await h.callTool("persistent_status"), {
		status: "idle",
		verify_command: "npm test",
	});

	// Start run; cannot change verifier while active
	await h.simulateHumanPrompt("Fix parser tests");
	await h.callTool("persistent_start", { objective: "Make npm test pass", max_rounds: 5 });
	await cmd.handler("verify true", h.mainCtx);
	assert.match(h.notifications.at(-1)?.message ?? "", /Pause or stop the active run/);
	assert.equal((await h.callTool("persistent_status")).verify_command, "npm test");

	// Failing verification rejects persistent_finish and keeps run active
	const rejected = await h.callTool("persistent_finish", { summary: "Claimed done early" });
	assert.equal(rejected.accepted, false);
	assert.equal(rejected.status, "active");
	assert.equal(rejected.last_verification.exit_code, 1);
	assert.deepEqual(seenCommands, ["npm test"]);

	// Next session_stop round includes the failed verification output
	const nextRound = await h.simulateSessionStop("stop");
	assert.equal(nextRound?.decision, "block");
	assert.match(nextRound?.reason ?? "", /Operator verification gate: "npm test"/);
	assert.match(nextRound?.reason ?? "", /Last verification failed \(exit 1\)/);
	assert.match(nextRound?.reason ?? "", /parser\.test\.ts/);

	// Timeout/missing pauses as verify-failed instead of busy-looping
	verifyBehavior = "timeout";
	const blockedTimeout = await h.callTool("persistent_finish", { summary: "Retry" });
	assert.equal(blockedTimeout.accepted, false);
	assert.equal(blockedTimeout.status, "paused");
	assert.equal(blockedTimeout.reason, "verify-failed");
	assert.equal(blockedTimeout.last_verification.timed_out, true);

	// Resume and pass verification -> completes as done
	await h.simulateHumanPrompt("Fixed timeout, please resume");
	await h.callTool("persistent_resume");
	verifyBehavior = "pass";
	const accepted = await h.callTool("persistent_finish", { summary: "All parser tests green" });
	assert.equal(accepted.accepted, true);
	assert.equal(accepted.status, "done");
	assert.equal(accepted.reason, "finished (verified): All parser tests green");
	assert.equal(accepted.last_verification.passed, true);

	// /persistent verify off disables the gate cleanly
	await cmd.handler("verify off", h.mainCtx);
	assert.equal((await h.callTool("persistent_status")).verify_command, undefined);
});

test("persistent_start clamps model-supplied budgets to the configured limits", async () => {
	const h = createMockOmpHarness({
		config: {
			defaultMaxRounds: 5,
			defaultMaxMinutes: 30,
			maxConsecutiveErrors: 3,
			maxParallelAgents: 2,
			maxTeamAgents: 3,
		},
		workerRunner: async req => ({ agent: req.workerId, status: "completed", output: "ok" }),
	});
	await h.emit("session_start", { type: "session_start" });
	await h.simulateHumanPrompt("Work forever");

	const started = await h.callTool("persistent_start", {
		objective: "Huge budget",
		max_rounds: 1e9,
		max_minutes: 1e9,
		max_agents: 1e9,
	});
	assert.equal(started.status, "active");
	assert.equal(started.max_rounds, 5);
	assert.equal(started.max_minutes, 30);
	assert.equal(started.max_agents, 3);
	assert.deepEqual(started.budget_clamped, {
		max_rounds: { requested: 1e9, applied: 5 },
		max_minutes: { requested: 1e9, applied: 30 },
		max_agents: { requested: 1e9, applied: 3 },
	});
	assert.match(started.note, /configured limits/);

	const status = await h.callTool("persistent_status");
	assert.equal(status.max_rounds, 5);
	assert.equal(status.max_minutes, 30);
	assert.equal(status.max_agents, 3);
});

test("persistent_start does not report clamping for budgets equal to the limits", async () => {
	const h = createMockOmpHarness({
		config: {
			defaultMaxRounds: 5,
			defaultMaxMinutes: 30,
			maxConsecutiveErrors: 3,
			maxParallelAgents: 2,
			maxTeamAgents: 3,
		},
		workerRunner: async req => ({ agent: req.workerId, status: "completed", output: "ok" }),
	});
	await h.emit("session_start", { type: "session_start" });
	await h.simulateHumanPrompt("Use the full budget");

	const started = await h.callTool("persistent_start", {
		objective: "At the limit",
		max_rounds: 5,
		max_minutes: 30,
		max_agents: 3,
	});
	assert.equal(started.max_rounds, 5);
	assert.equal(started.max_minutes, 30);
	assert.equal(started.max_agents, 3);
	assert.equal(started.budget_clamped, undefined);
	assert.equal(started.note, undefined);
});

test("persistent_start falls back to the built-in team agent limit when maxTeamAgents is unset", async () => {
	const h = createMockOmpHarness({
		workerRunner: async req => ({ agent: req.workerId, status: "completed", output: "ok" }),
	});
	await h.emit("session_start", { type: "session_start" });
	await h.simulateHumanPrompt("Use a big team");

	const started = await h.callTool("persistent_start", { objective: "Team", max_agents: 1e9 });
	assert.equal(started.max_agents, 16);
	assert.deepEqual(started.budget_clamped, { max_agents: { requested: 1e9, applied: 16 } });
});

test("persistent_start still rejects invalid budgets and keeps in-limit budgets unchanged", async () => {
	const h = createMockOmpHarness({
		workerRunner: async req => ({ agent: req.workerId, status: "completed", output: "ok" }),
	});
	await h.emit("session_start", { type: "session_start" });
	await h.simulateHumanPrompt("Start persistent mode");

	for (const bad of [
		{ max_rounds: 0 },
		{ max_rounds: -1 },
		{ max_rounds: 1.5 },
		{ max_rounds: Number.NaN },
		{ max_rounds: 1e20 },
		{ max_minutes: 0 },
		{ max_minutes: -5 },
		{ max_minutes: Number.POSITIVE_INFINITY },
		{ max_agents: -1 },
		{ max_agents: 2.5 },
	]) {
		await assert.rejects(
			() => h.callTool("persistent_start", { objective: "Bad budget", ...bad }),
			/Invalid persistent budget/,
			JSON.stringify(bad),
		);
	}

	const defaults = await h.callTool("persistent_start", { objective: "Defaults" });
	assert.equal(defaults.max_rounds, 5);
	assert.equal(defaults.max_minutes, 30);
	assert.equal(defaults.max_agents, undefined);
	assert.equal(defaults.budget_clamped, undefined);
	assert.equal(defaults.note, undefined);
	await h.callTool("persistent_stop", { reason: "next" });

	const withinLimits = await h.callTool("persistent_start", {
		objective: "Within limits",
		max_rounds: 3,
		max_minutes: 10,
		max_agents: 2,
	});
	assert.equal(withinLimits.max_rounds, 3);
	assert.equal(withinLimits.max_minutes, 10);
	assert.equal(withinLimits.max_agents, 2);
	assert.equal(withinLimits.budget_clamped, undefined);
});

test("/persistent start honours explicit operator budgets above the model limits", async () => {
	const h = createMockOmpHarness({
		workerRunner: async req => ({ agent: req.workerId, status: "completed", output: "ok" }),
	});
	await h.emit("session_start", { type: "session_start" });

	const cmd = h.commands.get("persistent");
	await cmd.handler("start --rounds 100 --minutes 500 --agents 40 Long migration", h.mainCtx);
	const status = await h.callTool("persistent_status");
	assert.equal(status.status, "active");
	assert.equal(status.max_rounds, 100);
	assert.equal(status.max_minutes, 500);
	assert.equal(status.max_agents, 40);
	assert.ok(h.notifications.some(n => n.message.includes("100 rounds, 500m, 40 agents")));
	});

test("publishes a runtime status snapshot for external surfaces and cleans it up", async () => {
	const statusDir = mkdtempSync(join(tmpdir(), "omp-persistent-snapshot-"));
	const h = createMockOmpHarness({
		statusDir,
		verifyRunner: async () => ({ code: 0, stdout: "", stderr: "" }),
		workerRunner: async req => ({ agent: req.workerId, status: "completed", output: "ok" }),
	});
	const file = join(statusDir, "sess-1.json");
	try {
		await h.emit("session_start", { type: "session_start" });
		assert.equal(existsSync(file), false);

		// Arming the operator verification gate while idle exposes idle+verify.
		const cmd = h.commands.get("persistent");
		await cmd.handler("verify npm test", h.mainCtx);
		let snapshot = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(snapshot.status, "idle");
		assert.equal(snapshot.verifyCommand, "npm test");
		assert.equal(snapshot.cwd, "/tmp/project");

		await h.simulateHumanPrompt("Run");
		await h.callTool("persistent_start", { objective: "Ship feature", max_rounds: 4, max_agents: 2 });
		snapshot = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(snapshot.status, "active");
		assert.equal(snapshot.objective, "Ship feature");
		assert.equal(snapshot.rounds, 0);
		assert.equal(snapshot.maxRounds, 4);
		assert.equal(snapshot.maxAgents, 2);
		assert.equal(snapshot.sessionId, "sess-1");

		await h.callTool("persistent_pause", { reason: "waiting on review" });
		snapshot = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(snapshot.status, "paused");
		assert.equal(snapshot.reason, "waiting on review");

		await cmd.handler("stop done for now", h.mainCtx);
		snapshot = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(snapshot.status, "stopped");

		await h.emit("session_shutdown", { type: "session_shutdown" });
		assert.equal(existsSync(file), false);
	} finally {
		rmSync(statusDir, { recursive: true, force: true });
	}
});

test("switching sessions removes the previous session's snapshot", async () => {
	const statusDir = mkdtempSync(join(tmpdir(), "omp-persistent-snapshot-"));
	const h = createMockOmpHarness({ statusDir });
	const first = join(statusDir, "sess-1.json");
	const second = join(statusDir, "sess-2.json");
	try {
		await h.emit("session_start", { type: "session_start" });
		await h.simulateHumanPrompt("Run");
		await h.callTool("persistent_start", { objective: "First session", max_rounds: 2 });
		assert.equal(existsSync(first), true);

		h.setSessionId("sess-2");
		await h.emit("session_switch", { type: "session_switch", reason: "new" });
		assert.equal(existsSync(first), false);
		assert.equal(existsSync(second), false);
	} finally {
		rmSync(statusDir, { recursive: true, force: true });
	}
});
