/**
 * Persistent mode plugin for Oh My Pi (OMP).
 *
 * Keeps a lead agent working toward one objective across rounds until it
 * finishes, stops, pauses, hits consecutive errors / max-tokens / cancellation,
 * or exhausts its round or wall-clock budget. Supports parallel read-only
 * specialists & independent review (`persistent_team`) and interruptible waits
 * (`persistent_wait`).
 *
 * @module omp-persistent-mode
 */

import { rest, withActivity } from "./lib/activity.ts";
import { DEFAULT_MAX_TEAM_AGENTS, loadPersistentConfig } from "./lib/config.ts";
import { assertOmpTeamRuntime, createOmpWorkerRunner, type OmpTeamHost } from "./lib/omp-team-runner.ts";
import {
	createIdleState,
	formatStatusLine,
	nextRoundDecision,
	renderRoundPrompt,
	renderStatus,
	restorePersistedState,
	serializeState,
} from "./lib/state.ts";
import {
	buildRuntimeStatusSnapshot,
	defaultStatusDir,
	removeRuntimeStatusSnapshot,
	writeRuntimeStatusSnapshot,
} from "./lib/status.ts";
import { runTeam, teamGuard } from "./lib/team.ts";
import type {
	PersistentConfig,
	PersistentRunState,
	PersistentStatus,
	TeamTask,
	VerifyRunner,
	WorkerRunner,
} from "./lib/types.ts";
import {
	assertOmpVerifyRuntime,
	createOmpVerifyRunner,
	DEFAULT_VERIFY_TIMEOUT_SECONDS,
	type OmpExecHost,
	runVerification,
} from "./lib/verify.ts";

export const PERSISTENT_STATE_ENTRY_TYPE = "omp-persistent-mode:state";

export const PERSISTENT_TOOL_NAMES = new Set<string>([
	"persistent_start",
	"persistent_team",
	"persistent_wait",
	"persistent_pause",
	"persistent_resume",
	"persistent_status",
	"persistent_finish",
	"persistent_stop",
]);

/**
 * Module-level active worker registry shared across in-thread child sessions
 * so `tool_call` hooks on spawned specialists record `denied_tools` directly
 * against the parent's active worker entry.
 */
const activeWorkers = new Map<string, Set<string>>();

/** Minimal structural types matching OMP's ExtensionAPI/ExtensionContext without requiring build-time package installation. */
interface ExtensionUI {
	notify?: (message: string, level?: "info" | "warning" | "error") => void;
	setStatus?: (key: string, text: string | undefined) => void;
}

interface SessionEntryLike {
	type?: string;
	customType?: string;
	data?: unknown;
	attribution?: string;
	message?: {
		role?: string;
		attribution?: string;
		stopReason?: string;
		timestamp?: number;
	};
}

interface SessionModeStateLike {
	goal?: { status?: string };
	loop?: { status?: string };
}

interface ExtensionContextLike {
	cwd: string;
	hasUI?: boolean;
	ui?: ExtensionUI;
	model?: { provider: string; id: string };
	modelRegistry?: unknown;
	agent?: { kind: "main" | "sub"; id: string; name: string; depth: number; parentId?: string };
	isIdle?: () => boolean;
	abort?: () => void | Promise<void>;
	hasPendingMessages?: () => boolean;
	sessionModes?: {
		getState?: () => SessionModeStateLike | undefined;
	};
	sessionManager?: {
		getSessionId?: () => string;
		getBranch?: () => SessionEntryLike[];
	};
}

interface ExtensionAPILike {
	zod: {
		object: (shape: Record<string, unknown>) => unknown;
		string: () => { describe: (d: string) => unknown; optional: () => { describe: (d: string) => unknown } };
		number: () => {
			describe: (d: string) => unknown;
			optional: () => { describe: (d: string) => unknown };
		};
		array: (item: unknown) => { describe: (d: string) => unknown };
	};
	pi?: {
		runSubprocess?: OmpTeamHost["runSubprocess"];
		settings?: unknown;
	};
	exec?: OmpExecHost["exec"];
	logger?: {
		debug?: (msg: string, meta?: Record<string, unknown>) => void;
		warn?: (msg: string, meta?: Record<string, unknown>) => void;
	};
	setLabel?: (label: string) => void;
	on: (event: string, handler: (...args: any[]) => any) => void;
	registerTool: (definition: Record<string, unknown>) => void;
	registerCommand: (
		name: string,
		options: {
			description?: string;
			getArgumentCompletions?: (prefix: string) => Array<{ value: string; label?: string }> | null;
			handler: (args: string, ctx: ExtensionContextLike) => Promise<void> | void;
		},
	) => void;
	appendEntry?: (customType: string, data?: unknown) => void;
	sendUserMessage?: (content: string, options?: { deliverAs?: "steer" | "followUp" | "aside"; attribution?: "user" | "agent" }) => Promise<void>;
	getActiveTools?: () => string[];
	setActiveTools?: (toolNames: string[]) => Promise<void>;
}

export interface PersistentExtensionOptions {
	config?: PersistentConfig;
	createWorkerRunner?: (ctx: ExtensionContextLike) => WorkerRunner;
	assertTeamRuntime?: (ctx: ExtensionContextLike) => void;
	createVerifyRunner?: (ctx: ExtensionContextLike) => VerifyRunner;
	waitPollIntervalMs?: number;
	/** Directory for the external runtime status snapshot; `false` disables it. */
	statusDir?: string | false;
}

/** Parse `/persistent start [--rounds N] [--minutes M] [--agents K] <objective>` arguments. */
export function parseStartCommandArgs(raw: string): {
	objective: string;
	maxRounds?: number;
	maxMinutes?: number;
	maxAgents?: number;
} {
	const tokens = raw.trim().split(/\s+/).filter(Boolean);
	let maxRounds: number | undefined;
	let maxMinutes: number | undefined;
	let maxAgents: number | undefined;
	const objectiveTokens: string[] = [];

	let i = 0;
	while (i < tokens.length) {
		const token = tokens[i];
		if ((token === "--rounds" || token === "-r") && i + 1 < tokens.length) {
			maxRounds = Number(tokens[i + 1]);
			i += 2;
			continue;
		}
		if (token.startsWith("--rounds=")) {
			maxRounds = Number(token.slice("--rounds=".length));
			i += 1;
			continue;
		}
		if ((token === "--minutes" || token === "-m") && i + 1 < tokens.length) {
			maxMinutes = Number(tokens[i + 1]);
			i += 2;
			continue;
		}
		if (token.startsWith("--minutes=")) {
			maxMinutes = Number(token.slice("--minutes=".length));
			i += 1;
			continue;
		}
		if ((token === "--agents" || token === "-a") && i + 1 < tokens.length) {
			maxAgents = Number(tokens[i + 1]);
			i += 2;
			continue;
		}
		if (token.startsWith("--agents=")) {
			maxAgents = Number(token.slice("--agents=".length));
			i += 1;
			continue;
		}
		objectiveTokens.push(...tokens.slice(i));
		break;
	}

	return {
		objective: objectiveTokens.join(" ").trim(),
		maxRounds,
		maxMinutes,
		maxAgents,
	};
}

/**
 * Determine whether the current turn was initiated by a direct human message.
 * Rejects subagents, automated `session-stop-continuation` turns, and turns prior
 * to a `reset_boundary`.
 */
function hasDirectHumanTurn(
	ctx: ExtensionContextLike,
	inPersistentContinuation: boolean,
	seenHumanTurn: boolean,
): boolean {
	if (ctx.agent && (ctx.agent.kind !== "main" || ctx.agent.depth > 0)) {
		return false;
	}
	if (inPersistentContinuation) {
		return false;
	}

	const branch = ctx.sessionManager?.getBranch?.();
	if (Array.isArray(branch) && branch.length > 0) {
		for (let i = branch.length - 1; i >= 0; i -= 1) {
			const entry = branch[i];
			if (!entry) continue;
			if (entry.type === "reset_boundary") {
				return false;
			}
			if (entry.type === "custom_message") {
				if (entry.customType === "session-stop-continuation" || entry.attribution === "agent") {
					return false;
				}
				if (entry.attribution === "user") {
					return true;
				}
				continue;
			}
			if (entry.type === "message" && entry.message) {
				if (entry.message.role === "user") {
					return entry.message.attribution !== "agent";
				}
			}
		}
	}

	return seenHumanTurn;
}

function getConflictingSessionModes(ctx: ExtensionContextLike, activeOnly = false): string[] {
	const modes = ctx.sessionModes?.getState?.();
	if (!modes) return [];
	const conflicts: string[] = [];
	const goalStatus = modes.goal?.status;
	if (goalStatus && (activeOnly ? goalStatus === "active" : goalStatus !== "inactive")) {
		conflicts.push(`/goal (${goalStatus})`);
	}
	const loopStatus = modes.loop?.status;
	if (loopStatus && (activeOnly ? loopStatus === "active" : loopStatus !== "inactive")) {
		conflicts.push(`/loop (${loopStatus})`);
	}
	return conflicts;
}

function assertNoConflictingSessionModes(ctx: ExtensionContextLike, action: "starting" | "resuming"): void {
	const conflicts = getConflictingSessionModes(ctx, false);
	if (conflicts.length > 0) {
		throw new Error(`Exit native ${conflicts.join(" and ")} mode before ${action} persistent mode`);
	}
}

/** Create the OMP persistent-mode extension factory (supports DI overrides for testing). */
export function createPersistentModeExtension(overrides?: PersistentExtensionOptions) {
	return function persistentModeExtension(pi: ExtensionAPILike): void {
		const z = pi.zod;
		pi.setLabel?.("Persistent Mode");

		let config: PersistentConfig = overrides?.config ?? loadPersistentConfig();
		let state: PersistentRunState = createIdleState(config);
		let inPersistentContinuation = false;
		let seenHumanTurn = false;
		let lastProcessedAbortTimestamp: number | undefined;
		const statusDir = overrides?.statusDir === false ? undefined : (overrides?.statusDir ?? defaultStatusDir());
		let publishedStatusSessionId: string | undefined;

		const reportedConfigDiagnostics = new Set<string>();

		function refreshConfig(ctx: ExtensionContextLike): void {
			if (!overrides?.config) {
				config = loadPersistentConfig({
					cwd: ctx.cwd,
					onDiagnostic: message => {
						if (reportedConfigDiagnostics.has(message)) return;
						reportedConfigDiagnostics.add(message);
						ctx.ui?.notify?.(`persistent-mode: ${message}`, "warning");
					},
				});
			}
		}

		function publishRuntimeStatus(ctx: ExtensionContextLike | undefined): void {
			if (!statusDir || !ctx) return;
			if (ctx.agent && (ctx.agent.kind !== "main" || ctx.agent.depth > 0)) return;
			const sessionId = ctx.sessionManager?.getSessionId?.();
			if (!sessionId) return;
			if (publishedStatusSessionId && publishedStatusSessionId !== sessionId) {
				removeRuntimeStatusSnapshot(statusDir, publishedStatusSessionId);
				publishedStatusSessionId = undefined;
			}
			const snapshot = buildRuntimeStatusSnapshot(state, { sessionId, cwd: ctx.cwd });
			if (snapshot) {
				writeRuntimeStatusSnapshot(statusDir, snapshot);
				publishedStatusSessionId = sessionId;
			} else {
				removeRuntimeStatusSnapshot(statusDir, sessionId);
				publishedStatusSessionId = undefined;
			}
		}

		function clearRuntimeStatus(ctx: ExtensionContextLike | undefined): void {
			if (!statusDir) return;
			const sessionId = ctx?.sessionManager?.getSessionId?.();
			if (sessionId) removeRuntimeStatusSnapshot(statusDir, sessionId);
			if (publishedStatusSessionId && publishedStatusSessionId !== sessionId) {
				removeRuntimeStatusSnapshot(statusDir, publishedStatusSessionId);
			}
			publishedStatusSessionId = undefined;
		}

		function syncStatusUI(ctx: ExtensionContextLike | undefined): void {
			ctx?.ui?.setStatus?.("persistent-mode", formatStatusLine(state));
			publishRuntimeStatus(ctx);
		}

		function persistState(): void {
			try {
				pi.appendEntry?.(PERSISTENT_STATE_ENTRY_TYPE, serializeState(state));
			} catch {
				// Ignore persistence errors in ephemeral/in-memory sessions.
			}
		}

		function settle(status: PersistentStatus, reason: string | undefined, ctx?: ExtensionContextLike): void {
			state.status = status;
			state.reason = reason;
			state.inflight = undefined;
			state.activity?.controller.abort();
			inPersistentContinuation = false;
			persistState();
			syncStatusUI(ctx);
		}

		function restoreFromBranch(ctx: ExtensionContextLike): void {
			state.activity?.controller.abort();
			inPersistentContinuation = false;
			seenHumanTurn = false;
			lastProcessedAbortTimestamp = undefined;

			const branch = ctx.sessionManager?.getBranch?.() ?? [];
			let latestSnapshot: unknown;
			for (let i = branch.length - 1; i >= 0; i -= 1) {
				const entry = branch[i];
				if (!entry) continue;
				if (entry.type === "reset_boundary") break;
				if (entry.type === "custom" && entry.customType === PERSISTENT_STATE_ENTRY_TYPE) {
					latestSnapshot = entry.data;
					break;
				}
			}
			state = restorePersistedState(latestSnapshot, config);
			syncStatusUI(ctx);
		}

		function requireLead(ctx: ExtensionContextLike): void {
			if (ctx.agent && (ctx.agent.kind !== "main" || ctx.agent.depth > 0)) {
				throw new Error("Only the lead agent can use persistent mode tools");
			}
		}

		function requireHumanTurn(ctx: ExtensionContextLike): void {
			if (ctx.agent && (ctx.agent.kind !== "main" || ctx.agent.depth > 0)) {
				throw new Error("Only the lead can start or resume persistent mode");
			}
			if (!hasDirectHumanTurn(ctx, inPersistentContinuation, seenHumanTurn)) {
				throw new Error("Requires a direct human message in the current turn");
			}
		}

		function checkTeamRuntime(ctx: ExtensionContextLike): void {
			if (overrides?.assertTeamRuntime) {
				overrides.assertTeamRuntime(ctx);
				return;
			}
			if (overrides?.createWorkerRunner) {
				return;
			}
			assertOmpTeamRuntime({
				runSubprocess: pi.pi?.runSubprocess,
				settings: pi.pi?.settings,
			});
		}

		function resolveWorkerRunner(ctx: ExtensionContextLike): WorkerRunner {
			if (overrides?.createWorkerRunner) {
				return overrides.createWorkerRunner(ctx);
			}
			return createOmpWorkerRunner(
				{
					runSubprocess: pi.pi?.runSubprocess,
					settings: pi.pi?.settings,
				},
				ctx,
				{ teamModel: config.teamModel },
			);
		}

		function checkVerifyRuntime(): void {
			if (overrides?.createVerifyRunner) {
				return;
			}
			assertOmpVerifyRuntime({ exec: pi.exec });
		}

		function resolveVerifyRunner(ctx: ExtensionContextLike): VerifyRunner {
			if (overrides?.createVerifyRunner) {
				return overrides.createVerifyRunner(ctx);
			}
			return createOmpVerifyRunner({ exec: pi.exec });
		}

		function startRun(
			params: {
				objective: string;
				max_rounds?: number;
				max_minutes?: number;
				max_agents?: number;
			},
			ctx: ExtensionContextLike,
			enforceHumanTurn: boolean,
			clampToLimits: boolean,
		): { json: string; clamped?: Record<string, { requested: number; applied: number }> } {
			requireLead(ctx);
			if (state.status === "active" || state.activity) {
				throw new Error("A persistent run is already active");
			}
			if (enforceHumanTurn) {
				requireHumanTurn(ctx);
			}
			assertNoConflictingSessionModes(ctx, "starting");

			refreshConfig(ctx);

			const objective = typeof params.objective === "string" ? params.objective : "";
			let rounds = params.max_rounds ?? config.defaultMaxRounds;
			let minutes = params.max_minutes ?? config.defaultMaxMinutes;
			let agents = params.max_agents ?? 0;

			if (!objective.trim()) {
				throw new Error("An objective is required");
			}
			if (
				!Number.isSafeInteger(rounds) ||
				rounds < 1 ||
				!(minutes > 0) ||
				!Number.isFinite(minutes * 60_000) ||
				!Number.isSafeInteger(agents) ||
				agents < 0
			) {
				throw new Error("Invalid persistent budget");
			}

			// Model-supplied budgets may not exceed the operator's configured limits.
			// Explicit `/persistent start` flags come from the operator and are not clamped.
			const clamped: Record<string, { requested: number; applied: number }> = {};
			if (clampToLimits) {
				const maxTeamAgents = config.maxTeamAgents ?? DEFAULT_MAX_TEAM_AGENTS;
				if (rounds > config.defaultMaxRounds) {
					clamped.max_rounds = { requested: rounds, applied: config.defaultMaxRounds };
					rounds = config.defaultMaxRounds;
				}
				if (minutes > config.defaultMaxMinutes) {
					clamped.max_minutes = { requested: minutes, applied: config.defaultMaxMinutes };
					minutes = config.defaultMaxMinutes;
				}
				if (agents > maxTeamAgents) {
					clamped.max_agents = { requested: agents, applied: maxTeamAgents };
					agents = maxTeamAgents;
				}
			}

			if (agents > 0) {
				checkTeamRuntime(ctx);
			}

			state.objective = objective;
			state.status = "active";
			state.rounds = 0;
			state.maxRounds = rounds;
			state.maxMinutes = minutes;
			state.maxConsecutiveErrors = config.maxConsecutiveErrors;
			state.maxAgents = agents;
			state.agentsUsed = 0;
			state.maxParallelAgents = config.maxParallelAgents;
			state.lastBatch = undefined;
			state.verifyCwd = ctx.cwd;
			state.lastVerification = undefined;
			state.startedAt = Date.now();
			state.consecutiveErrors = 0;
			state.reason = undefined;
			state.inflight = undefined;
			inPersistentContinuation = false;

			persistState();
			syncStatusUI(ctx);
			const json = renderStatus(state);
			return Object.keys(clamped).length > 0 ? { json, clamped } : { json };
		}

		function textResult(text: string, details?: unknown) {
			return {
				content: [{ type: "text", text }],
				...(details !== undefined ? { details } : {}),
			};
		}

		// =========================================================================
		// Tool Registrations (matching dsh-persistent-mode's 8-tool surface)
		// =========================================================================

		pi.registerTool({
			name: "persistent_start",
			label: "Persistent Start",
			loadMode: "essential",
			approval: "read",
			description:
				"Start continuous work only on a direct user request. Continue across idle turns until verified, stopped or out of budget. Set max_agents only for explicitly requested team work. The lead owns all changes and verification.",
			parameters: z.object({
				objective: z
					.string()
					.describe("The concrete end state to reach. Include acceptance evidence the rounds must produce."),
				max_rounds: z
					.number()
					.optional()
					.describe("Round cap. Defaults to and is capped at the configured setting; use a small number for exploratory work."),
				max_minutes: z
					.number()
					.optional()
					.describe("Wall-clock cap in minutes. Defaults to and is capped at the configured setting."),
				max_agents: z
					.number()
					.optional()
					.describe(
						"Total persistent_team worker attempts for this run (capped by configuration). Omit or set 0 for solo work. Reserve an attempt for independent review if requested.",
					),
			}),
			async execute(
				_toolCallId: string,
				params: { objective: string; max_rounds?: number; max_minutes?: number; max_agents?: number },
				_signal: AbortSignal | undefined,
				_onUpdate: unknown,
				ctx: ExtensionContextLike,
			) {
				const { json, clamped } = startRun(params, ctx, true, true);
				if (!clamped) {
					return textResult(json, JSON.parse(json));
				}
				const result = {
					...JSON.parse(json),
					budget_clamped: clamped,
					note: "Requested budgets exceed the configured limits and were reduced. Tell the user; a larger budget requires /persistent start or higher plugin settings.",
				};
				return textResult(JSON.stringify(result), result);
			},
		});

		pi.registerTool({
			name: "persistent_team",
			label: "Persistent Team",
			loadMode: "essential",
			approval: "read",
			description:
				"Run independent read-only specialists concurrently in an opted-in persistent run. Include paths and scope in each assignment. Waits for all results. Check failures and verify evidence yourself. Use a fresh reviewer after changes. Do not poll or duplicate the assignments.",
			parameters: z.object({
				tasks: z
					.array(
						z.object({
							role: z.string().describe("Distinct specialist or reviewer label."),
							task: z.string().describe("Self-contained read-only scope, question and evidence required."),
						}),
					)
					.describe("One assignment per role, within the reported parallel and total budgets."),
			}),
			async execute(
				_toolCallId: string,
				params: { tasks: TeamTask[] },
				signal: AbortSignal | undefined,
				onUpdate: ((partial: { content: Array<{ type: "text"; text: string }>; details?: unknown }) => void) | undefined,
				ctx: ExtensionContextLike,
			) {
				requireLead(ctx);
				if (!state.maxAgents) {
					throw new Error("Team work was not enabled at start");
				}
				const runner = resolveWorkerRunner(ctx);
				const liveStatuses = new Map<string, string>();
				let batch;
				try {
					batch = await withActivity(state, "team", signal, async combinedSignal => {
						syncStatusUI(ctx);
						return runTeam(runner, state, params.tasks, activeWorkers, combinedSignal, update => {
							const toolSuffix = update.currentTool ? ` (${update.currentTool})` : "";
							liveStatuses.set(update.role, `${update.status}${toolSuffix}`);
							const summary = [...liveStatuses.entries()].map(([role, st]) => `${role}: ${st}`).join(" | ");
							onUpdate?.({
								content: [{ type: "text", text: `Running specialists: ${summary}` }],
								details: { workers: Object.fromEntries(liveStatuses) },
							});
						});
					});
				} finally {
					persistState();
					syncStatusUI(ctx);
				}

				if (batch.reports.some(r => r.cleanup_failed)) {
					settle("paused", "worker-cleanup-failed", ctx);
				}

				const json = JSON.stringify(batch);
				return textResult(json, batch);
			},
		});

		pi.registerTool({
			name: "persistent_wait",
			label: "Persistent Wait",
			loadMode: "essential",
			approval: "read",
			description:
				"Rest before rechecking external work. Wakes on inbox input or timer. No model polling. Check the actual job again afterwards.",
			parameters: z.object({
				seconds: z.number().describe("Positive whole seconds to wait within the run budget."),
				reason: z.string().describe("What is pending and what to check next."),
			}),
			async execute(
				_toolCallId: string,
				params: { seconds: number; reason: string },
				signal: AbortSignal | undefined,
				onUpdate: ((partial: { content: Array<{ type: "text"; text: string }>; details?: unknown }) => void) | undefined,
				ctx: ExtensionContextLike,
			) {
				requireLead(ctx);
				onUpdate?.({
					content: [{ type: "text", text: `Waiting up to ${params.seconds}s: ${params.reason}` }],
					details: { seconds: params.seconds, reason: params.reason },
				});
				let result;
				try {
					result = await withActivity(state, "waiting", signal, async (combinedSignal, activity) => {
						syncStatusUI(ctx);
						return rest(
							() => Boolean(ctx.hasPendingMessages?.()),
							params.seconds,
							params.reason,
							combinedSignal,
							activity,
							overrides?.waitPollIntervalMs !== undefined
								? { pollIntervalMs: overrides.waitPollIntervalMs }
								: undefined,
						);
					});
				} finally {
					persistState();
					syncStatusUI(ctx);
				}
				const json = JSON.stringify(result);
				return textResult(json, result);
			},
		});

		pi.registerTool({
			name: "persistent_pause",
			label: "Persistent Pause",
			loadMode: "essential",
			approval: "read",
			description: "Pause automatic rounds without discarding the objective. The wall clock keeps running.",
			parameters: z.object({
				reason: z.string().describe("Why pause and where to resume."),
			}),
			async execute(
				_toolCallId: string,
				params: { reason: string },
				_signal: AbortSignal | undefined,
				_onUpdate: unknown,
				ctx: ExtensionContextLike,
			) {
				requireLead(ctx);
				if (state.status !== "active" || !params.reason.trim()) {
					throw new Error("Requires an active run and a reason");
				}
				settle("paused", params.reason, ctx);
				const json = renderStatus(state);
				return textResult(json, JSON.parse(json));
			},
		});

		pi.registerTool({
			name: "persistent_resume",
			label: "Persistent Resume",
			loadMode: "essential",
			approval: "read",
			description:
				"Resume a paused run on direct human request. Preserve the original objective and remaining budgets.",
			parameters: z.object({}),
			async execute(
				_toolCallId: string,
				_params: Record<string, never>,
				_signal: AbortSignal | undefined,
				_onUpdate: unknown,
				ctx: ExtensionContextLike,
			) {
				requireHumanTurn(ctx);
				assertNoConflictingSessionModes(ctx, "resuming");
				if (state.status !== "paused" || state.activity) {
					throw new Error("Requires a paused run");
				}
				if (state.rounds >= state.maxRounds || Date.now() >= state.startedAt + state.maxMinutes * 60_000) {
					throw new Error("Budget exhausted. Request a new run from the user.");
				}
				state.status = "active";
				state.consecutiveErrors = 0;
				state.reason = undefined;
				inPersistentContinuation = false;
				persistState();
				syncStatusUI(ctx);
				const json = renderStatus(state);
				return textResult(json, JSON.parse(json));
			},
		});

		pi.registerTool({
			name: "persistent_status",
			label: "Persistent Status",
			loadMode: "essential",
			approval: "read",
			description:
				"Read the persistent mode run for this session: status, objective, round progress, and remaining budget.",
			parameters: z.object({}),
			async execute(
				_toolCallId: string,
				_params: Record<string, never>,
				_signal: AbortSignal | undefined,
				_onUpdate: unknown,
				ctx: ExtensionContextLike,
			) {
				requireLead(ctx);
				const json = renderStatus(state);
				return textResult(json, JSON.parse(json));
			},
		});

		pi.registerTool({
			name: "persistent_finish",
			label: "Persistent Finish",
			loadMode: "essential",
			approval: "read",
			description:
				"End the active persistent run because the objective is achieved and verified. Report evidence in the summary. If an operator verification command is configured via /persistent verify, it runs first and must exit 0 before completion is accepted.",
			parameters: z.object({
				summary: z.string().describe("What was achieved and how it was verified."),
			}),
			async execute(
				_toolCallId: string,
				params: { summary: string },
				signal: AbortSignal | undefined,
				onUpdate: ((partial: { content: Array<{ type: "text"; text: string }>; details?: unknown }) => void) | undefined,
				ctx: ExtensionContextLike,
			) {
				requireLead(ctx);
				if (state.status !== "active" || state.activity || !params.summary.trim()) {
					throw new Error("Finishing requires an active run, no pending activity and a verification summary");
				}
				if (!state.verifyCommand) {
					settle("done", `finished: ${params.summary}`, ctx);
					const json = renderStatus(state);
					return textResult(json, JSON.parse(json));
				}

				refreshConfig(ctx);
				const timeoutSeconds = config.verifyTimeoutSeconds ?? DEFAULT_VERIFY_TIMEOUT_SECONDS;
				const verifyCwd = state.verifyCwd || ctx.cwd;
				const runner = resolveVerifyRunner(ctx);

				onUpdate?.({
					content: [{ type: "text", text: `Running operator verification: ${state.verifyCommand}` }],
					details: { verify_command: state.verifyCommand },
				});

				const runState = state;
				let outcome;
				try {
					outcome = await withActivity(runState, "verifying", signal, async combinedSignal => {
						syncStatusUI(ctx);
						return runVerification(runner, runState, verifyCwd, timeoutSeconds, combinedSignal);
					});
				} finally {
					if (state === runState) {
						persistState();
						syncStatusUI(ctx);
					}
				}

				if (state !== runState || state.status !== "active") {
					const payload = { accepted: false, ...JSON.parse(renderStatus(state)) };
					return textResult(JSON.stringify(payload), payload);
				}

				state.lastVerification = outcome.result;
				if (outcome.blocked) {
					settle("paused", "verify-failed", ctx);
					ctx.ui?.notify?.(
						`Persistent verification could not complete: ${outcome.result.error ?? `exit ${outcome.result.exitCode}`}. Run paused.`,
						"warning",
					);
					const payload = { accepted: false, ...JSON.parse(renderStatus(state)) };
					return textResult(JSON.stringify(payload), payload);
				}

				if (!outcome.result.passed) {
					persistState();
					syncStatusUI(ctx);
					const payload = { accepted: false, ...JSON.parse(renderStatus(state)) };
					return textResult(JSON.stringify(payload), payload);
				}

				settle("done", `finished (verified): ${params.summary}`, ctx);
				const payload = { accepted: true, ...JSON.parse(renderStatus(state)) };
				return textResult(JSON.stringify(payload), payload);
			},
		});

		pi.registerTool({
			name: "persistent_stop",
			label: "Persistent Stop",
			loadMode: "essential",
			approval: "read",
			description:
				"Stop the active persistent run without claiming the objective is complete, for example when a decision needs the user or the remaining work is out of scope.",
			parameters: z.object({
				reason: z.string().describe("Why the run stops and what the user must decide or do next."),
			}),
			async execute(
				_toolCallId: string,
				params: { reason: string },
				_signal: AbortSignal | undefined,
				_onUpdate: unknown,
				ctx: ExtensionContextLike,
			) {
				requireLead(ctx);
				if (state.status !== "active" && state.status !== "paused") {
					throw new Error("no persistent run to stop");
				}
				settle("stopped", params.reason, ctx);
				const json = renderStatus(state);
				return textResult(json, JSON.parse(json));
			},
		});

		// =========================================================================
		// Interactive Slash Command: /persistent
		// =========================================================================

		pi.registerCommand("persistent", {
			description:
				"Control persistent mode (status | start [--rounds N] [--minutes M] [--agents K] <objective> | verify [<command>|off] | pause | resume | stop)",
			getArgumentCompletions(prefix: string) {
				const subcommands = ["status", "start", "verify", "pause", "resume", "stop"];
				const trimmed = prefix.trimStart();
				if (trimmed.includes(" ")) return null;
				return subcommands
					.filter(cmd => cmd.startsWith(trimmed))
					.map(cmd => ({ value: cmd, label: cmd }));
			},
			async handler(args: string, ctx: ExtensionContextLike) {
				try {
					requireLead(ctx);
				} catch (error) {
					ctx.ui?.notify?.(error instanceof Error ? error.message : String(error), "error");
					return;
				}
				const trimmed = args.trim();
				const spaceIdx = trimmed.indexOf(" ");
				const sub = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase() || "status";
				const restArgs = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

				if (sub === "status") {
					ctx.ui?.notify?.(renderStatus(state), "info");
					return;
				}

				if (sub === "verify") {
					if (!restArgs) {
						ctx.ui?.notify?.(
							state.verifyCommand
								? `Operator verification command: ${state.verifyCommand}`
								: "No operator verification command configured (completion is model-reported). Use /persistent verify <command> or /persistent verify off.",
							"info",
						);
						return;
					}
					if (state.status === "active" || state.activity) {
						ctx.ui?.notify?.("Pause or stop the active run before changing the verification command.", "warning");
						return;
					}
					if (restArgs.toLowerCase() === "off") {
						state.verifyCommand = undefined;
						state.verifyCwd = undefined;
						state.lastVerification = undefined;
						persistState();
						syncStatusUI(ctx);
						ctx.ui?.notify?.("Operator verification disabled (completion is now model-reported).", "info");
						return;
					}
					try {
						checkVerifyRuntime();
					} catch (error) {
						ctx.ui?.notify?.(error instanceof Error ? error.message : String(error), "error");
						return;
					}
					refreshConfig(ctx);
					const timeoutSeconds = config.verifyTimeoutSeconds ?? DEFAULT_VERIFY_TIMEOUT_SECONDS;
					state.verifyCommand = restArgs;
					state.verifyCwd = state.status === "paused" ? state.verifyCwd || ctx.cwd : ctx.cwd;
					state.lastVerification = undefined;
					persistState();
					syncStatusUI(ctx);
					ctx.ui?.notify?.(
						`Operator verification command saved (${timeoutSeconds}s timeout; runs with your permissions in ${state.verifyCwd}; output is persisted in session state).`,
						"info",
					);
					return;
				}

				if (sub === "start") {
					const parsed = parseStartCommandArgs(restArgs);
					if (!parsed.objective) {
						ctx.ui?.notify?.(
							"Usage: /persistent start [--rounds N] [--minutes M] [--agents K] <objective>",
							"warning",
						);
						return;
					}
					try {
						startRun(
							{
								objective: parsed.objective,
								max_rounds: parsed.maxRounds,
								max_minutes: parsed.maxMinutes,
								max_agents: parsed.maxAgents,
							},
							ctx,
							false,
							false,
						);
					} catch (error) {
						ctx.ui?.notify?.(error instanceof Error ? error.message : String(error), "error");
						return;
					}
					ctx.ui?.notify?.(
						`Persistent mode started (${state.maxRounds} rounds, ${state.maxMinutes}m${state.maxAgents ? `, ${state.maxAgents} agents` : ""}${state.verifyCommand ? ", verify gate on" : ""}).`,
						"info",
					);
					await pi.sendUserMessage?.(
						`Start working toward the active persistent mode objective: ${state.objective}. Use persistent_status if needed; do not call persistent_start again.`,
					);
					return;
				}

				if (sub === "pause") {
					if (state.status !== "active") {
						ctx.ui?.notify?.(`Cannot pause: persistent mode is ${state.status}.`, "warning");
						return;
					}
					settle("paused", restArgs || "paused by user", ctx);
					if (ctx.isIdle?.() === false) {
						await ctx.abort?.();
					}
					ctx.ui?.notify?.(`Persistent mode paused: ${state.reason}`, "info");
					return;
				}

				if (sub === "resume") {
					try {
						assertNoConflictingSessionModes(ctx, "resuming");
					} catch (error) {
						ctx.ui?.notify?.(error instanceof Error ? error.message : String(error), "error");
						return;
					}
					if (state.status !== "paused" || state.activity) {
						ctx.ui?.notify?.(`Cannot resume: persistent mode is ${state.status}.`, "warning");
						return;
					}
					if (state.rounds >= state.maxRounds || Date.now() >= state.startedAt + state.maxMinutes * 60_000) {
						ctx.ui?.notify?.("Budget exhausted. Start a new run with /persistent start.", "error");
						return;
					}
					state.status = "active";
					state.consecutiveErrors = 0;
					state.reason = undefined;
					inPersistentContinuation = false;
					persistState();
					syncStatusUI(ctx);
					ctx.ui?.notify?.("Persistent mode resumed.", "info");
					await pi.sendUserMessage?.(
						`Persistent mode has been resumed for objective: ${state.objective}. Continue making concrete progress.`,
					);
					return;
				}

				if (sub === "stop") {
					if (state.status !== "active" && state.status !== "paused") {
						ctx.ui?.notify?.("No active or paused persistent run to stop.", "warning");
						return;
					}
					const wasActive = state.status === "active";
					settle("stopped", restArgs || "stopped by user", ctx);
					if (wasActive && ctx.isIdle?.() === false) {
						await ctx.abort?.();
					}
					ctx.ui?.notify?.(`Persistent mode stopped: ${state.reason}`, "info");
					return;
				}

				ctx.ui?.notify?.("Usage: /persistent <status|start|verify|pause|resume|stop>", "warning");
			},
		});

		// =========================================================================
		// Lifecycle & Guard Event Handlers
		// =========================================================================

		pi.on("session_start", async (_event: unknown, ctx: ExtensionContextLike) => {
			refreshConfig(ctx);
			if (ctx.agent?.kind === "sub") {
				const active = pi.getActiveTools?.() ?? [];
				const filtered = active.filter(name => !PERSISTENT_TOOL_NAMES.has(name));
				if (filtered.length !== active.length) {
					await pi.setActiveTools?.(filtered);
				}
				return;
			}
			restoreFromBranch(ctx);
		});

		pi.on("session_switch", async (event: { reason?: string }, ctx: ExtensionContextLike) => {
			if (ctx.agent?.kind === "sub") return;
			refreshConfig(ctx);
			if (event?.reason === "new") {
				state.activity?.controller.abort();
				state = createIdleState(config);
				inPersistentContinuation = false;
				seenHumanTurn = false;
				lastProcessedAbortTimestamp = undefined;
				syncStatusUI(ctx);
				return;
			}
			restoreFromBranch(ctx);
		});

		pi.on("session_branch", async (_event: unknown, ctx: ExtensionContextLike) => {
			if (ctx.agent?.kind === "sub") return;
			restoreFromBranch(ctx);
		});

		pi.on("session_tree", async (_event: unknown, ctx: ExtensionContextLike) => {
			if (ctx.agent?.kind === "sub") return;
			restoreFromBranch(ctx);
		});

		pi.on("session_clear", async (_event: unknown, ctx: ExtensionContextLike) => {
			if (ctx.agent?.kind === "sub") return;
			state.activity?.controller.abort();
			state = createIdleState(config);
			inPersistentContinuation = false;
			seenHumanTurn = false;
			lastProcessedAbortTimestamp = undefined;
			syncStatusUI(ctx);
		});

		pi.on("session_shutdown", async (_event: unknown, ctx: ExtensionContextLike) => {
			state.activity?.controller.abort();
			if (ctx?.agent?.kind !== "sub") {
				ctx?.ui?.setStatus?.("persistent-mode", undefined);
				clearRuntimeStatus(ctx);
			}
		});

		pi.on("input", async (_event: unknown, ctx: ExtensionContextLike) => {
			if (ctx.agent?.kind === "sub") return;
			seenHumanTurn = true;
			inPersistentContinuation = false;
			state.activity?.wake?.();
		});

		pi.on("before_agent_start", async (event: { reason?: string; prompt?: string }, ctx: ExtensionContextLike) => {
			if (ctx.agent?.kind === "sub") return;
			if (event?.reason === "prompt") {
				seenHumanTurn = true;
				inPersistentContinuation = false;
			}
		});

		pi.on("tool_call", async (event: { toolName: string }, ctx: ExtensionContextLike) => {
			const reason = teamGuard(activeWorkers, {
				agentId: ctx.agent?.id,
				agentKind: ctx.agent?.kind,
				agentName: ctx.agent?.name,
				toolName: event.toolName,
			});
			if (reason) {
				return { block: true, reason };
			}
		});

		pi.on(
			"agent_end",
			async (
				event: {
					messages?: Array<{ role?: string; stopReason?: string; timestamp?: number }>;
					willContinue?: boolean;
				},
				ctx: ExtensionContextLike,
			) => {
				if (ctx.agent?.kind === "sub") return;
				if (state.status !== "active" || event?.willContinue) return;
				const messages = event?.messages ?? [];
				for (let i = messages.length - 1; i >= 0; i -= 1) {
					const msg = messages[i];
					if (msg?.role !== "assistant") continue;
					if (msg.stopReason === "aborted") {
						if (msg.timestamp !== undefined && msg.timestamp === lastProcessedAbortTimestamp) {
							return;
						}
						lastProcessedAbortTimestamp = msg.timestamp;
						settle("paused", "cancelled", ctx);
					}
					break;
				}
			},
		);

		pi.on(
			"session_stop",
			async (
				event: {
					last_assistant_message?: { role?: string; stopReason?: string; timestamp?: number };
					signal?: AbortSignal;
				},
				ctx: ExtensionContextLike,
			) => {
				if (ctx.agent?.kind === "sub") return;
				if (state.status !== "active" || state.activity) return;
				const activeConflicts = getConflictingSessionModes(ctx, true);
				if (activeConflicts.length > 0) {
					settle("paused", "mode-conflict", ctx);
					ctx.ui?.notify?.(
						`Persistent mode paused: native ${activeConflicts.join(" and ")} mode is active.`,
						"warning",
					);
					return;
				}
				if (event?.signal?.aborted) {
					settle("paused", "cancelled", ctx);
					return;
				}

				const stopReason = event?.last_assistant_message?.stopReason;
				if (stopReason === "error") {
					state.consecutiveErrors += 1;
					if (state.consecutiveErrors >= state.maxConsecutiveErrors) {
						settle("paused", "error", ctx);
						return;
					}
				} else {
					state.consecutiveErrors = 0;
					if (stopReason === "length") {
						settle("paused", "max-tokens", ctx);
						return;
					}
					if (stopReason === "aborted") {
						lastProcessedAbortTimestamp = event?.last_assistant_message?.timestamp;
						settle("paused", "cancelled", ctx);
						return;
					}
				}

				if (ctx.hasPendingMessages?.()) {
					// Let queued human input run first; persistent mode resumes after that turn settles.
					syncStatusUI(ctx);
					return;
				}

				const round = state.rounds + 1;
				const decision = nextRoundDecision(state, round);
				if (decision !== undefined) {
					settle("paused", decision, ctx);
					return;
				}

				state.rounds = round;
				inPersistentContinuation = true;
				persistState();
				syncStatusUI(ctx);

				return {
					decision: "block" as const,
					reason: renderRoundPrompt(state, round),
				};
			},
		);
	};
}

export default createPersistentModeExtension();
