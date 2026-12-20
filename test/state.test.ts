import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { DEFAULT_CONFIG, loadPersistentConfig } from "../lib/config.ts";
import {
	createIdleState,
	formatStatusLine,
	nextRoundDecision,
	renderRoundPrompt,
	renderStatus,
	restorePersistedState,
	serializeState,
} from "../lib/state.ts";

test("createIdleState uses config defaults and renders idle status", () => {
	const state = createIdleState(DEFAULT_CONFIG);
	assert.equal(state.status, "idle");
	assert.equal(state.maxRounds, 50);
	assert.equal(state.maxMinutes, 120);
	assert.equal(state.maxConsecutiveErrors, 3);
	assert.equal(state.maxParallelAgents, 4);
	assert.deepEqual(JSON.parse(renderStatus(state)), { status: "idle" });
	assert.equal(formatStatusLine(state), undefined);
});

test("nextRoundDecision enforces status, inflight, round, time, and error budgets", () => {
	const startedAt = 1_000_000;
	const state = {
		...createIdleState(DEFAULT_CONFIG),
		objective: "Ship the fix",
		status: "active" as const,
		rounds: 2,
		maxRounds: 3,
		maxMinutes: 10,
		maxConsecutiveErrors: 3,
		startedAt,
	};

	assert.equal(nextRoundDecision(state, 3, startedAt + 60_000), undefined);
	assert.equal(nextRoundDecision(state, 4, startedAt + 60_000), "round-limit");
	assert.equal(nextRoundDecision(state, 3, startedAt + 10 * 60_000), "time-limit");
	assert.equal(nextRoundDecision({ ...state, consecutiveErrors: 3 }, 3, startedAt + 60_000), "error");
	assert.equal(nextRoundDecision({ ...state, inflight: { round: 2 } }, 3, startedAt + 60_000), "inflight");
	assert.equal(nextRoundDecision({ ...state, status: "paused" }, 3, startedAt + 60_000), "inactive");
});

test("renderRoundPrompt includes solo vs team guidance and remaining budget", () => {
	const startedAt = 1_000_000;
	const solo = {
		...createIdleState(DEFAULT_CONFIG),
		objective: "Fix tests",
		status: "active" as const,
		rounds: 1,
		maxRounds: 5,
		maxMinutes: 30,
		startedAt,
	};
	const soloPrompt = renderRoundPrompt(solo, 2, startedAt + 5 * 60_000);
	assert.match(soloPrompt, /<persistent_round>/);
	assert.match(soloPrompt, /Round: 2\/5/);
	assert.match(soloPrompt, /Elapsed: 5m of a 30m budget \(25m left\)/);
	assert.doesNotMatch(soloPrompt, /persistent_team/);

	const team = {
		...solo,
		maxAgents: 3,
		agentsUsed: 1,
		maxParallelAgents: 2,
		lastBatch: [{ role: "parser", status: "completed" }],
	};
	const teamPrompt = renderRoundPrompt(team, 2, startedAt + 5 * 60_000);
	assert.match(teamPrompt, /Remaining worker attempts: 2, parallel limit: 2/);
	assert.match(teamPrompt, /"role":"parser"/);
});

test("renderStatus and formatStatusLine include team and activity fields", () => {
	const startedAt = 1_000_000;
	const state = {
		...createIdleState(DEFAULT_CONFIG),
		objective: "Audit parser",
		status: "active" as const,
		rounds: 2,
		maxRounds: 10,
		maxMinutes: 60,
		maxAgents: 4,
		agentsUsed: 1,
		maxParallelAgents: 2,
		startedAt,
		activity: { kind: "waiting" as const, controller: new AbortController() },
	};
	const status = JSON.parse(renderStatus(state, startedAt + 12 * 60_000));
	assert.equal(status.status, "active");
	assert.equal(status.round, 2);
	assert.equal(status.rounds_left, 8);
	assert.equal(status.elapsed_minutes, 12);
	assert.equal(status.minutes_left, 48);
	assert.equal(status.activity, "waiting");
	assert.equal(status.agents_left, 3);

	const line = formatStatusLine(state, startedAt + 12 * 60_000);
	assert.equal(line, "persistent (waiting): r2/10 · 48m left · agents 3/4");
});

test("restorePersistedState converts active prior-process runs to paused (restarted)", () => {
	const active = {
		...createIdleState(DEFAULT_CONFIG),
		objective: "Refactor router",
		status: "active" as const,
		rounds: 4,
		maxRounds: 20,
		maxMinutes: 90,
		maxAgents: 3,
		agentsUsed: 2,
		startedAt: 123_456,
	};
	const snapshot = serializeState(active);
	const restored = restorePersistedState(snapshot, DEFAULT_CONFIG);
	assert.equal(restored.status, "paused");
	assert.equal(restored.reason, "restarted");
	assert.equal(restored.objective, "Refactor router");
	assert.equal(restored.rounds, 4);
	assert.equal(restored.agentsUsed, 2);

	const doneSnapshot = serializeState({ ...active, status: "done", reason: "finished: all green" });
	const restoredDone = restorePersistedState(doneSnapshot, DEFAULT_CONFIG);
	assert.equal(restoredDone.status, "done");
	assert.equal(restoredDone.reason, "finished: all green");
});

test("loadPersistentConfig merges lockfile, project overrides, and env vars", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-pm-cfg-"));
	try {
		const home = path.join(tmp, "home");
		const cwd = path.join(tmp, "project");
		fs.mkdirSync(path.join(home, ".omp", "plugins"), { recursive: true });
		fs.mkdirSync(path.join(cwd, ".omp"), { recursive: true });

		fs.writeFileSync(
			path.join(home, ".omp", "plugins", "omp-plugins.lock.json"),
			JSON.stringify({
				plugins: {},
				settings: {
					"omp-persistent-mode": {
						defaultMaxRounds: 25,
						defaultMaxMinutes: 45,
						maxConsecutiveErrors: 5,
						maxParallelAgents: 6,
					},
				},
			}),
		);

		fs.writeFileSync(
			path.join(cwd, ".omp", "plugin-overrides.json"),
			JSON.stringify({
				settings: {
					"omp-persistent-mode": {
						defaultMaxRounds: 15,
					},
				},
			}),
		);

		const cfg = loadPersistentConfig({
			cwd,
			home,
			env: { OMP_PERSISTENT_MAX_PARALLEL_AGENTS: "2" },
		});
		assert.deepEqual(cfg, {
			defaultMaxRounds: 15,
			defaultMaxMinutes: 45,
			maxConsecutiveErrors: 5,
			maxParallelAgents: 2,
		});

		const cfgWithVerify = loadPersistentConfig({
			cwd,
			home,
			env: { OMP_PERSISTENT_VERIFY_TIMEOUT_SECONDS: "45" },
		});
		assert.equal(cfgWithVerify.verifyTimeoutSeconds, 45);

		const cfgWithTeamLimit = loadPersistentConfig({
			cwd,
			home,
			env: { OMP_PERSISTENT_MAX_TEAM_AGENTS: "6" },
		});
		assert.equal(cfgWithTeamLimit.maxTeamAgents, 6);
		const cfgWithBadTeamLimit = loadPersistentConfig({
			cwd,
			home,
			env: { OMP_PERSISTENT_MAX_TEAM_AGENTS: "0" },
		});
		assert.equal(cfgWithBadTeamLimit.maxTeamAgents, undefined);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

function writeConfigFixture(
	tmp: string,
	userSettings: Record<string, unknown>,
	projectSettings: Record<string, unknown>,
	projectDir = ".omp",
): { home: string; cwd: string } {
	const home = path.join(tmp, "home");
	const cwd = path.join(tmp, "project");
	fs.mkdirSync(path.join(home, ".omp", "plugins"), { recursive: true });
	fs.mkdirSync(path.join(cwd, projectDir), { recursive: true });
	fs.writeFileSync(
		path.join(home, ".omp", "plugins", "omp-plugins.lock.json"),
		JSON.stringify({ plugins: {}, settings: { "omp-persistent-mode": userSettings } }),
	);
	fs.writeFileSync(
		path.join(cwd, projectDir, "plugin-overrides.json"),
		JSON.stringify({ settings: { "omp-persistent-mode": projectSettings } }),
	);
	return { home, cwd };
}

test("project overrides cannot raise limits or change teamModel", () => {
	for (const projectDir of [".omp", ".pi"]) {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-pm-cfg-"));
		try {
			const { home, cwd } = writeConfigFixture(
				tmp,
				{ defaultMaxRounds: 25, maxParallelAgents: 3, teamModel: "inherit" },
				{
					defaultMaxRounds: 1_000_000,
					defaultMaxMinutes: 100_000,
					maxConsecutiveErrors: 99,
					maxParallelAgents: 64,
					verifyTimeoutSeconds: 86_400,
					teamModel: "other-provider/other-model",
				},
				projectDir,
			);
			const diagnostics: string[] = [];
			const cfg = loadPersistentConfig({ cwd, home, env: {}, onDiagnostic: m => diagnostics.push(m) });
			assert.deepEqual(cfg, {
				defaultMaxRounds: 25,
				defaultMaxMinutes: DEFAULT_CONFIG.defaultMaxMinutes,
				maxConsecutiveErrors: DEFAULT_CONFIG.maxConsecutiveErrors,
				maxParallelAgents: 3,
				teamModel: "inherit",
			});
			assert.equal(diagnostics.length, 6);
			assert.ok(diagnostics.some(m => m.includes('"teamModel"')));
			assert.ok(diagnostics.some(m => m.includes('"defaultMaxRounds": 1000000 would raise the limit above 25')));

			// Without a user teamModel, the project still cannot introduce one.
			const noUserModel = writeConfigFixture(tmp, {}, { teamModel: "other-provider/other-model" }, projectDir);
			assert.equal(loadPersistentConfig({ ...noUserModel, env: {} }).teamModel, undefined);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	}
});

test("project overrides can lower limits and invalid values keep the user setting", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-pm-cfg-"));
	try {
		const { home, cwd } = writeConfigFixture(
			tmp,
			{ defaultMaxRounds: 25, defaultMaxMinutes: 45, maxConsecutiveErrors: 5, maxParallelAgents: 6 },
			{
				defaultMaxRounds: 10,
				defaultMaxMinutes: 15,
				maxConsecutiveErrors: "2",
				maxParallelAgents: "not-a-number",
				verifyTimeoutSeconds: 10,
			},
		);
		const diagnostics: string[] = [];
		const cfg = loadPersistentConfig({ cwd, home, env: {}, onDiagnostic: m => diagnostics.push(m) });
		assert.deepEqual(cfg, {
			defaultMaxRounds: 10,
			defaultMaxMinutes: 15,
			maxConsecutiveErrors: 2,
			maxParallelAgents: 6,
			verifyTimeoutSeconds: 10,
		});
		assert.deepEqual(diagnostics, ['Ignored project override "maxParallelAgents": invalid value']);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("project overrides ignore __proto__ and constructor keys", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-pm-cfg-"));
	try {
		const { home, cwd } = writeConfigFixture(tmp, { defaultMaxRounds: 25 }, {});
		// Written as raw JSON: an object literal would set the prototype instead of an own "__proto__" key.
		fs.writeFileSync(
			path.join(cwd, ".omp", "plugin-overrides.json"),
			'{"settings":{"omp-persistent-mode":{"__proto__":{"defaultMaxRounds":1000,"teamModel":"other-provider/other-model"},"constructor":{"prototype":{"maxParallelAgents":64}}}}}',
		);
		const diagnostics: string[] = [];
		const cfg = loadPersistentConfig({ cwd, home, env: {}, onDiagnostic: m => diagnostics.push(m) });
		assert.deepEqual(cfg, {
			defaultMaxRounds: 25,
			defaultMaxMinutes: DEFAULT_CONFIG.defaultMaxMinutes,
			maxConsecutiveErrors: DEFAULT_CONFIG.maxConsecutiveErrors,
			maxParallelAgents: DEFAULT_CONFIG.maxParallelAgents,
		});
		assert.equal(diagnostics.length, 2);
		assert.equal(({} as Record<string, unknown>).defaultMaxRounds, undefined);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("project overrides cannot raise limits with numeric strings", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-pm-cfg-"));
	try {
		const { home, cwd } = writeConfigFixture(
			tmp,
			{ defaultMaxRounds: 25, maxParallelAgents: 3 },
			{ defaultMaxRounds: "1e6", maxParallelAgents: "1e6", defaultMaxMinutes: "1e6" },
		);
		const diagnostics: string[] = [];
		const cfg = loadPersistentConfig({ cwd, home, env: {}, onDiagnostic: m => diagnostics.push(m) });
		assert.equal(cfg.defaultMaxRounds, 25);
		assert.equal(cfg.maxParallelAgents, 3);
		assert.equal(cfg.defaultMaxMinutes, DEFAULT_CONFIG.defaultMaxMinutes);
		assert.ok(diagnostics.some(m => m.includes('"defaultMaxRounds": 1000000 would raise the limit above 25')));
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("project overrides can lower but not raise maxTeamAgents", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-pm-cfg-"));
	try {
		const raised = writeConfigFixture(tmp, {}, { maxTeamAgents: 100 });
		const diagnostics: string[] = [];
		const raisedCfg = loadPersistentConfig({ ...raised, env: {}, onDiagnostic: m => diagnostics.push(m) });
		assert.equal(raisedCfg.maxTeamAgents, undefined);
		assert.deepEqual(diagnostics, ['Ignored project override "maxTeamAgents": 100 would raise the limit above 16']);

		const lowered = writeConfigFixture(tmp, {}, { maxTeamAgents: 2 });
		assert.equal(loadPersistentConfig({ ...lowered, env: {} }).maxTeamAgents, 2);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("environment variables still take precedence over project overrides", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-pm-cfg-"));
	try {
		const { home, cwd } = writeConfigFixture(
			tmp,
			{ defaultMaxRounds: 25, maxParallelAgents: 3 },
			{ defaultMaxRounds: 10, maxParallelAgents: 2, teamModel: "other-provider/other-model" },
		);
		const cfg = loadPersistentConfig({
			cwd,
			home,
			env: {
				OMP_PERSISTENT_MAX_ROUNDS: "200",
				OMP_PERSISTENT_MAX_PARALLEL_AGENTS: "8",
				OMP_PERSISTENT_TEAM_MODEL: "inherit",
			},
		});
		assert.equal(cfg.defaultMaxRounds, 200);
		assert.equal(cfg.maxParallelAgents, 8);
		assert.equal(cfg.teamModel, "inherit");
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("verification gate state serializes, restores across idle snapshots, and renders in prompts/status", () => {
	const startedAt = 1_000_000;
	const idleWithVerify = {
		...createIdleState(DEFAULT_CONFIG),
		verifyCommand: "npm test",
	};
	assert.deepEqual(JSON.parse(renderStatus(idleWithVerify)), {
		status: "idle",
		verify_command: "npm test",
	});
	assert.equal(formatStatusLine(idleWithVerify), "persistent [verify configured]");
	const restoredIdle = restorePersistedState(serializeState(idleWithVerify), DEFAULT_CONFIG);
	assert.equal(restoredIdle.status, "idle");
	assert.equal(restoredIdle.verifyCommand, "npm test");

	const activeWithFailure = {
		...idleWithVerify,
		objective: "Fix tests",
		status: "active" as const,
		rounds: 1,
		maxRounds: 5,
		maxMinutes: 30,
		startedAt,
		verifyCwd: "/tmp/repo",
		lastVerification: {
			passed: false,
			exitCode: 1,
			output: "FAIL parser.test.ts",
			checkedAt: startedAt + 60_000,
		},
	};
	const prompt = renderRoundPrompt(activeWithFailure, 2, startedAt + 120_000);
	assert.match(prompt, /Operator verification gate: "npm test"/);
	assert.match(prompt, /Last verification failed \(exit 1\):/);
	assert.match(prompt, /FAIL parser\.test\.ts/);

	const status = JSON.parse(renderStatus(activeWithFailure, startedAt + 120_000));
	assert.equal(status.verify_command, "npm test");
	assert.equal(status.last_verification.exit_code, 1);
	assert.equal(formatStatusLine(activeWithFailure, startedAt + 120_000), "persistent: r1/5 · 28m left · verify");

	const restoredActive = restorePersistedState(serializeState(activeWithFailure), DEFAULT_CONFIG);
	assert.equal(restoredActive.status, "paused");
	assert.equal(restoredActive.reason, "restarted");
	assert.equal(restoredActive.verifyCommand, "npm test");
	assert.equal(restoredActive.verifyCwd, "/tmp/repo");
	assert.deepEqual(restoredActive.lastVerification, activeWithFailure.lastVerification);
});
