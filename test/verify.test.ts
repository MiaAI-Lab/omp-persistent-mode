import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_CONFIG } from "../lib/config.ts";
import { createIdleState } from "../lib/state.ts";
import {
	assertOmpVerifyRuntime,
	createOmpVerifyRunner,
	MAX_VERIFY_OUTPUT_CHARS,
	runVerification,
} from "../lib/verify.ts";

function makeVerifyState(overrides?: Partial<ReturnType<typeof createIdleState>>) {
	return {
		...createIdleState(DEFAULT_CONFIG),
		objective: "Fix parser bug",
		status: "active" as const,
		maxMinutes: 10,
		startedAt: 1_000_000,
		verifyCommand: "npm test",
		...overrides,
	};
}

test("createOmpVerifyRunner validates host.exec and invokes platform shell", async () => {
	assert.throws(() => assertOmpVerifyRuntime({}), /host exec runtime/);

	const calls: Array<{ command: string; args: string[]; options?: Record<string, unknown> }> = [];
	const host = {
		async exec(command: string, args: string[], options?: { cwd?: string; signal?: AbortSignal; timeout?: number }) {
			calls.push({ command, args, options });
			return { code: 0, stdout: "ok", stderr: "", killed: false };
		},
	};

	const posixRunner = createOmpVerifyRunner(host, "darwin");
	const controller = new AbortController();
	const res = await posixRunner({
		command: "npm test",
		cwd: "/tmp/repo",
		timeoutMs: 15_000,
		signal: controller.signal,
	});
	assert.equal(res.code, 0);
	assert.equal(calls[0].command, "/bin/sh");
	assert.deepEqual(calls[0].args, ["-c", "npm test"]);
	assert.equal(calls[0].options?.cwd, "/tmp/repo");
	assert.equal(calls[0].options?.timeout, 15_000);

	const winRunner = createOmpVerifyRunner(host, "win32");
	await winRunner({
		command: "npm test",
		cwd: "C:\\repo",
		timeoutMs: 5_000,
		signal: controller.signal,
	});
	assert.deepEqual(calls[1].args, ["/d", "/s", "/c", "npm test"]);
});

test("runVerification handles pass, normal failure with tail truncation, and deadline clamping", async () => {
	const startedAt = 1_000_000;
	const state = makeVerifyState({ startedAt, maxMinutes: 1 }); // 60s total budget
	let capturedTimeout = 0;

	const pass = await runVerification(
		async req => {
			capturedTimeout = req.timeoutMs;
			return { code: 0, stdout: "all 12 tests passed", stderr: "" };
		},
		state,
		"/tmp/repo",
		30,
		new AbortController().signal,
		() => startedAt + 55_000, // only 5s left in run budget
	);
	assert.equal(capturedTimeout, 5_000);
	assert.equal(pass.blocked, false);
	assert.equal(pass.result.passed, true);
	assert.equal(pass.result.exitCode, 0);
	assert.equal(pass.result.output, "all 12 tests passed");

	const hugeOutput = `${"x".repeat(MAX_VERIFY_OUTPUT_CHARS + 200)}TAIL_MARKER`;
	const fail = await runVerification(
		async () => ({ code: 1, stdout: hugeOutput, stderr: "AssertionError" }),
		state,
		"/tmp/repo",
		30,
		new AbortController().signal,
		() => startedAt + 1_000,
	);
	assert.equal(fail.blocked, false);
	assert.equal(fail.result.passed, false);
	assert.equal(fail.result.exitCode, 1);
	assert.equal(fail.result.output.length, MAX_VERIFY_OUTPUT_CHARS);
	assert.match(fail.result.output, /TAIL_MARKER\nAssertionError$/);
});

test("runVerification blocks on timeout, unlaunchable exits, and spawn errors, but rethrows outer abort", async () => {
	const state = makeVerifyState();
	const now = () => state.startedAt + 1_000;

	const timedOut = await runVerification(
		async () => ({ code: -1, stdout: "partial", stderr: "", killed: true }),
		state,
		"/tmp/repo",
		10,
		new AbortController().signal,
		now,
	);
	assert.equal(timedOut.blocked, true);
	assert.equal(timedOut.result.timedOut, true);
	assert.match(timedOut.result.error ?? "", /timed out/i);

	const notFound = await runVerification(
		async () => ({ code: 127, stdout: "", stderr: "sh: missing-cmd: not found" }),
		state,
		"/tmp/repo",
		10,
		new AbortController().signal,
		now,
	);
	assert.equal(notFound.blocked, true);
	assert.equal(notFound.result.exitCode, 127);

	const spawnErr = await runVerification(
		async () => {
			throw new Error("ENOENT /bin/sh");
		},
		state,
		"/tmp/repo",
		10,
		new AbortController().signal,
		now,
	);
	assert.equal(spawnErr.blocked, true);
	assert.equal(spawnErr.result.error, "ENOENT /bin/sh");

	const aborted = new AbortController();
	aborted.abort(new Error("user cancelled"));
	await assert.rejects(
		() =>
			runVerification(
				async () => ({ code: 0, stdout: "", stderr: "" }),
				state,
				"/tmp/repo",
				10,
				aborted.signal,
				now,
			),
		/user cancelled/,
	);
});
