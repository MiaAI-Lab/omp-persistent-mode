/**
 * Live host end-to-end test against the installed `omp` CLI.
 *
 * Runs the real `omp` binary with our real `index.ts` extension against a local
 * loopback OpenAI-compatible HTTP server, verifying:
 *   1. All 8 `persistent_*` tools are exposed top-level on the lead agent.
 *   2. `persistent_start` opens a run on the human turn.
 *   3. OMP's real `session_stop` hook drives Round 1 and Round 2 automatically.
 *   4. `persistent_team` spawns a real OMP read-only specialist subagent locked
 *      strictly to `read`, `grep`, `glob` (no write/bash/task/persistent_* tools),
 *      runs a real `glob` call, and returns the report in order.
 *   5. `persistent_wait` sleeps for 1s and wakes on `"timer"`.
 *   6. `persistent_finish` ends the run cleanly with exit code 0.
 *   7. Operator-only `/persistent verify` executes via real `pi.exec`, rejecting
 *      premature `persistent_finish` on non-zero exit, injecting failure output
 *      into the next `<persistent_round>`, and completing on exit 0.
 *
 * Run with: node test/host.mjs
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const extensionPath = path.join(repoRoot, "index.ts");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-pm-host-"));
const loopbackExtPath = path.join(tmpDir, "loopback-provider.ts");
fs.writeFileSync(
	loopbackExtPath,
	`export default function (pi: any) {
	const baseUrl = process.env.OMP_TEST_BASE_URL;
	if (!baseUrl) return;
	pi.registerProvider("test-loopback", {
		baseUrl,
		apiKey: "test-key",
		api: "openai-completions",
		models: [
			{
				id: "scripted",
				name: "Scripted Test Model",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 4096,
			},
		],
	});
}
`,
);

function sseToolCall(id, name, args) {
	const chunks = [
		{
			id: `chatcmpl-${id}`,
			object: "chat.completion.chunk",
			created: Math.floor(Date.now() / 1000),
			model: "scripted",
			choices: [
				{
					index: 0,
					delta: {
						role: "assistant",
						content: null,
						tool_calls: [
							{
								index: 0,
								id: `call_${id}`,
								type: "function",
								function: { name, arguments: JSON.stringify(args) },
							},
						],
					},
					finish_reason: null,
				},
			],
		},
		{
			id: `chatcmpl-${id}`,
			object: "chat.completion.chunk",
			created: Math.floor(Date.now() / 1000),
			model: "scripted",
			choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
			usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
		},
	];
	return chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
}

function sseText(id, text) {
	const chunks = [
		{
			id: `chatcmpl-${id}`,
			object: "chat.completion.chunk",
			created: Math.floor(Date.now() / 1000),
			model: "scripted",
			choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
		},
		{
			id: `chatcmpl-${id}`,
			object: "chat.completion.chunk",
			created: Math.floor(Date.now() / 1000),
			model: "scripted",
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
		},
	];
	return chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
}

function flattenContent(content) {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content.map(p => (typeof p?.text === "string" ? p.text : JSON.stringify(p))).join("\n");
	}
	return JSON.stringify(content ?? "");
}

const requests = [];
let leadStep = 0;

const server = http.createServer((req, res) => {
	let body = "";
	req.on("data", chunk => {
		body += chunk;
	});
	req.on("end", () => {
		if (req.method !== "POST" || !req.url?.includes("/chat/completions")) {
			res.writeHead(404, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "not found" }));
			return;
		}
		const payload = JSON.parse(body || "{}");
		const tools = (payload.tools || []).map(t => t.function?.name || t.name);
		const messages = payload.messages || [];
		const allText = messages.map(m => flattenContent(m.content)).join("\n");
		const isSpecialist = allText.includes("You are a read-only specialist in a persistent run.");
		const lastMsg = messages[messages.length - 1];
		const lastText = flattenContent(lastMsg?.content);
		requests.push({ isSpecialist, tools, lastRole: lastMsg?.role, lastText });

		res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });

		if (isSpecialist) {
			const hasToolResult = messages.some(m => m.role === "tool");
			if (!hasToolResult) {
				res.end(sseToolCall(`spec_${requests.length}`, "glob", { pattern: "*.json" }));
			} else {
				res.end(sseText(`spec_done_${requests.length}`, "Specialist verified package.json via glob."));
			}
			return;
		}

		leadStep += 1;
		if (leadStep === 1) {
			res.end(
				sseToolCall("1", "persistent_start", {
					objective: "Verify live OMP persistent loop with read-only team",
					max_rounds: 3,
					max_agents: 2,
				}),
			);
		} else if (leadStep === 2) {
			res.end(sseText("2", "Persistent run opened."));
		} else if (leadStep === 3) {
			// Driven by OMP session_stop -> Round 1
			res.end(
				sseToolCall("3", "persistent_team", {
					tasks: [{ role: "auditor", task: "Inspect *.json files in the workspace" }],
				}),
			);
		} else if (leadStep === 4) {
			res.end(sseToolCall("4", "persistent_wait", { seconds: 1, reason: "confirming check" }));
		} else if (leadStep === 5) {
			res.end(sseText("5", "Round 1 completed."));
		} else if (leadStep === 6) {
			// Driven by OMP session_stop -> Round 2
			res.end(
				sseToolCall("6", "persistent_finish", {
					summary: "Auditor verified package.json and wait completed cleanly.",
				}),
			);
		} else {
			res.end(sseText("7", "All verified and finished."));
		}
	});
});

try {
	await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
	const port = server.address().port;
	const baseUrl = `http://127.0.0.1:${port}/v1`;

	const child = spawn(
		"omp",
		[
			"--no-session",
			"--no-extensions",
			"--no-lsp",
			"--extension",
			loopbackExtPath,
			"--extension",
			extensionPath,
			"--model",
			"test-loopback/scripted",
			"-p",
			"Run persistent mode with a read-only specialist and wait.",
		],
		{
			cwd: repoRoot,
			env: {
				...process.env,
				OMP_TEST_BASE_URL: baseUrl,
				OMP_PERSISTENT_TEAM_MODEL: "inherit",
			},
			stdio: ["ignore", "pipe", "pipe"],
		},
	);

	let stdout = "";
	let stderr = "";
	child.stdout.on("data", d => {
		stdout += d;
	});
	child.stderr.on("data", d => {
		stderr += d;
	});

	const exitCode = await new Promise(resolve => child.on("close", resolve));
	assert.equal(exitCode, 0, `omp exited with ${exitCode}: ${stderr}`);

	const leadReqs = requests.filter(r => !r.isSpecialist);
	const specReqs = requests.filter(r => r.isSpecialist);

	assert.equal(leadReqs.length, 7, `expected 7 lead requests, got ${leadReqs.length}`);
	assert.ok(specReqs.length >= 2, `expected >= 2 specialist requests (tool call + final), got ${specReqs.length}`);

	// 1. All 8 persistent_* tools must be exposed top-level on the lead
	for (const toolName of [
		"persistent_start",
		"persistent_team",
		"persistent_wait",
		"persistent_pause",
		"persistent_resume",
		"persistent_status",
		"persistent_finish",
		"persistent_stop",
	]) {
		assert.ok(leadReqs[0].tools.includes(toolName), `lead missing top-level tool ${toolName}`);
	}

	// 2. Specialist must ONLY see read-only tools (read, grep, glob)
	assert.deepEqual([...specReqs[0].tools].sort(), ["glob", "grep", "read"]);

	// 3. Round 1 and Round 2 prompts injected by real OMP session_stop
	assert.match(leadReqs[2].lastText, /<persistent_round>[\s\S]*Round: 1\/3/);
	assert.match(leadReqs[5].lastText, /<persistent_round>[\s\S]*Round: 2\/3/);
	assert.match(leadReqs[5].lastText, /Remaining worker attempts: 1/);

	// 4. persistent_team result contains the specialist's report
	const teamResult = JSON.parse(leadReqs[3].lastText);
	assert.equal(teamResult.needs_attention, false);
	assert.equal(teamResult.agents_left, 1);
	assert.equal(teamResult.reports.length, 1);
	assert.equal(teamResult.reports[0].role, "auditor");
	assert.equal(teamResult.reports[0].status, "completed");
	assert.match(teamResult.reports[0].output, /package\.json/);

	// 5. persistent_wait result woke on timer
	const waitResult = JSON.parse(leadReqs[4].lastText);
	assert.deepEqual(waitResult, { woke: "timer", check: "confirming check" });

	// 6. persistent_finish settled run to done
	const finishResult = JSON.parse(leadReqs[6].lastText);
	assert.equal(finishResult.status, "done");
	assert.match(stdout, /All verified and finished\./);

	console.log(
		`PASS: live OMP host E2E verified (${leadReqs.length} lead turns, ${specReqs.length} specialist turns, strict read-only tools: ${JSON.stringify([...specReqs[0].tools].sort())})`,
	);

	// =========================================================================
	// Scenario 2: Live operator-only /persistent verify via real OMP pi.exec
	// =========================================================================
	const verifyWorkDir = path.join(tmpDir, "verify-workspace");
	fs.mkdirSync(verifyWorkDir, { recursive: true });

	const verifyHarnessExtPath = path.join(tmpDir, "verify-harness.ts");
	const extImportUrl = new URL("../index.ts", import.meta.url).href;
	fs.writeFileSync(
		verifyHarnessExtPath,
		`import persistentMode from ${JSON.stringify(extImportUrl)};
export default function (pi: any) {
	let persistentCmd: any;
	const wrapped = new Proxy(pi, {
		get(target, prop, receiver) {
			if (prop === "registerCommand") {
				return (name: string, def: any) => {
					if (name === "persistent") persistentCmd = def;
					return target.registerCommand(name, def);
				};
			}
			const value = Reflect.get(target, prop, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	persistentMode(wrapped);
	pi.on("session_start", async (_event: unknown, ctx: any) => {
		if (ctx.agent?.kind === "sub") return;
		const cmd = process.env.OMP_TEST_VERIFY_CMD;
		if (cmd && persistentCmd) {
			await persistentCmd.handler("verify " + cmd, ctx);
		}
	});
}
`,
	);

	const verifyReqs = [];
	let verifyStep = 0;
	const verifyServer = http.createServer((req, res) => {
		let body = "";
		req.on("data", chunk => {
			body += chunk;
		});
		req.on("end", () => {
			if (req.method !== "POST" || !req.url?.includes("/chat/completions")) {
				res.writeHead(404, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: "not found" }));
				return;
			}
			const payload = JSON.parse(body || "{}");
			const messages = payload.messages || [];
			const lastMsg = messages[messages.length - 1];
			const lastText = flattenContent(lastMsg?.content);
			verifyReqs.push({ lastRole: lastMsg?.role, lastText });

			res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
			verifyStep += 1;
			if (verifyStep === 1) {
				res.end(
					sseToolCall("v1", "persistent_start", {
						objective: "Create ready.txt and pass verification",
						max_rounds: 3,
					}),
				);
			} else if (verifyStep === 2) {
				res.end(sseToolCall("v2", "persistent_finish", { summary: "Premature claim before file exists" }));
			} else if (verifyStep === 3) {
				res.end(sseText("v3", "Verification rejected premature finish; continuing."));
			} else if (verifyStep === 4) {
				// Round 1 driven by real OMP session_stop after rejected persistent_finish
				res.end(sseToolCall("v4", "write", { path: "ready.txt", content: "ok\n" }));
			} else if (verifyStep === 5) {
				res.end(sseToolCall("v5", "persistent_finish", { summary: "Created ready.txt and verified." }));
			} else {
				res.end(sseText("v6", "Verified and done."));
			}
		});
	});

	try {
		await new Promise(resolve => verifyServer.listen(0, "127.0.0.1", resolve));
		const verifyPort = verifyServer.address().port;
		const verifyBaseUrl = `http://127.0.0.1:${verifyPort}/v1`;
		const verifyCmd =
			"node -e \"const fs=require('node:fs'); if(!fs.existsSync('ready.txt')){console.error('missing ready.txt'); process.exit(1);} console.log('ready.txt ok');\"";

		const verifyChild = spawn(
			"omp",
			[
				"--no-session",
				"--no-extensions",
				"--no-lsp",
				"--extension",
				loopbackExtPath,
				"--extension",
				verifyHarnessExtPath,
				"--model",
				"test-loopback/scripted",
				"-p",
				"Run persistent mode with the operator verification gate.",
			],
			{
				cwd: verifyWorkDir,
				env: {
					...process.env,
					OMP_TEST_BASE_URL: verifyBaseUrl,
					OMP_TEST_VERIFY_CMD: verifyCmd,
				},
				stdio: ["ignore", "pipe", "pipe"],
			},
		);

		let vStdout = "";
		let vStderr = "";
		verifyChild.stdout.on("data", d => {
			vStdout += d;
		});
		verifyChild.stderr.on("data", d => {
			vStderr += d;
		});

		const vExitCode = await new Promise(resolve => verifyChild.on("close", resolve));
		assert.equal(vExitCode, 0, `verify omp exited with ${vExitCode}: ${vStderr}`);
		assert.equal(verifyReqs.length, 6, `expected 6 verify lead requests, got ${verifyReqs.length}`);

		// Premature persistent_finish was rejected by real pi.exec (exit 1)
		const rejected = JSON.parse(verifyReqs[2].lastText);
		assert.equal(rejected.accepted, false);
		assert.equal(rejected.status, "active");
		assert.equal(rejected.last_verification.exit_code, 1);
		assert.match(rejected.last_verification.output, /missing ready\.txt/);

		// Round 1 prompt surfaced the verification failure
		assert.match(verifyReqs[3].lastText, /Operator verification gate:/);
		assert.match(verifyReqs[3].lastText, /Last verification failed \(exit 1\):/);
		assert.match(verifyReqs[3].lastText, /missing ready\.txt/);

		// Second persistent_finish after creating ready.txt succeeded via real pi.exec (exit 0)
		const accepted = JSON.parse(verifyReqs[5].lastText);
		assert.equal(accepted.accepted, true);
		assert.equal(accepted.status, "done");
		assert.equal(accepted.last_verification.passed, true);
		assert.match(accepted.last_verification.output, /ready\.txt ok/);
		assert.match(vStdout, /Verified and done\./);

		console.log(`PASS: live OMP /persistent verify E2E verified (${verifyReqs.length} lead turns via real pi.exec)`);
	} finally {
		verifyServer.close();
	}
} finally {
	server.close();
	fs.rmSync(tmpDir, { recursive: true, force: true });
}
