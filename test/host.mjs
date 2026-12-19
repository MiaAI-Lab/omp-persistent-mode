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
} finally {
	server.close();
	fs.rmSync(tmpDir, { recursive: true, force: true });
}
