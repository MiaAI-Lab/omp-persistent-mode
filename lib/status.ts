/**
 * Runtime status snapshot for external surfaces (e.g. Tern's top bar).
 *
 * Written as a small JSON file under `$XDG_RUNTIME_DIR/omp-persistent-mode/`
 * whenever persistent-mode state changes and removed when idle (unless a
 * verification gate is armed) or on session shutdown. Best-effort only:
 * failures never affect a run.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BatchSummaryEntry, PersistentRunState } from "./types.ts";

export const STATUS_DIR_NAME = "omp-persistent-mode";

export interface RuntimeStatusSnapshot {
	version: 1;
	sessionId: string;
	pid: number;
	cwd: string;
	updatedAt: number;
	status: PersistentRunState["status"];
	objective: string;
	rounds: number;
	maxRounds: number;
	maxMinutes: number;
	startedAt: number;
	maxAgents: number;
	agentsUsed: number;
	reason?: string;
	activity?: string;
	verifyCommand?: string;
	lastVerification?: {
		passed: boolean;
		exitCode: number;
		checkedAt: number;
		timedOut?: boolean;
	};
	lastBatch?: BatchSummaryEntry[];
}

export function defaultStatusDir(): string {
	const base = process.env.XDG_RUNTIME_DIR?.trim() || tmpdir();
	return join(base, STATUS_DIR_NAME);
}

function sanitizeSessionId(sessionId: string): string {
	const safe = sessionId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128);
	return safe || "session";
}

export function statusFilePath(dir: string, sessionId: string): string {
	return join(dir, `${sanitizeSessionId(sessionId)}.json`);
}

/**
 * Snapshot to publish, or undefined when there is nothing to show (idle with
 * no configured verification gate).
 */
export function buildRuntimeStatusSnapshot(
	state: PersistentRunState,
	meta: { sessionId: string; cwd: string; pid?: number; now?: number },
): RuntimeStatusSnapshot | undefined {
	if (state.status === "idle" && !state.verifyCommand) return undefined;
	const snapshot: RuntimeStatusSnapshot = {
		version: 1,
		sessionId: meta.sessionId,
		pid: meta.pid ?? process.pid,
		cwd: meta.cwd,
		updatedAt: meta.now ?? Date.now(),
		status: state.status,
		objective: state.objective,
		rounds: state.rounds,
		maxRounds: state.maxRounds,
		maxMinutes: state.maxMinutes,
		startedAt: state.startedAt,
		maxAgents: state.maxAgents,
		agentsUsed: state.agentsUsed,
	};
	if (state.reason !== undefined) snapshot.reason = state.reason;
	if (state.activity) snapshot.activity = state.activity.kind;
	if (state.verifyCommand !== undefined) snapshot.verifyCommand = state.verifyCommand;
	if (state.lastVerification) {
		snapshot.lastVerification = {
			passed: state.lastVerification.passed,
			exitCode: state.lastVerification.exitCode,
			checkedAt: state.lastVerification.checkedAt,
			...(state.lastVerification.timedOut ? { timedOut: true } : {}),
		};
	}
	if (state.lastBatch !== undefined) snapshot.lastBatch = state.lastBatch;
	return snapshot;
}

export function writeRuntimeStatusSnapshot(dir: string, snapshot: RuntimeStatusSnapshot): void {
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		writeFileSync(statusFilePath(dir, snapshot.sessionId), `${JSON.stringify(snapshot)}\n`, { mode: 0o600 });
	} catch {
		// Best-effort: external status is optional and must never break a run.
	}
}

export function removeRuntimeStatusSnapshot(dir: string, sessionId: string): void {
	try {
		rmSync(statusFilePath(dir, sessionId), { force: true });
	} catch {
		// Ignore missing or read-only runtime state.
	}
}
