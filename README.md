# omp-persistent-mode

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](#license)
[![OMP Plugin](https://img.shields.io/badge/OMP-plugin-orange.svg)](https://github.com/can1357/oh-my-pi)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](#development--testing)

Persistent mode plugin for **[Oh My Pi (OMP)](https://github.com/can1357/oh-my-pi)** — keep a lead agent working toward one concrete objective across rounds until it finishes with evidence, stops for your decision, pauses, or reaches its configured budget.

Ported from [`dsh-persistent-mode`](https://github.com/Matthew-Laplace/dsh-persistent-mode) and built natively on OMP's `ExtensionAPI`, `session_stop` continuation hook, `runSubprocess` subagent runner, and plugin settings system.

---

## Features

- **Autonomous multi-round execution** — Automatically queues `<persistent_round>` continuations via OMP's `session_stop` hook whenever the lead finishes a turn with no pending user messages.
- **Parallel read-only specialists & independent review** — Dispatch concurrent fresh-context specialists via `persistent_team`, strictly locked to `read`, `grep`, and `glob` (`restrictToolNames: true`, no MCP/IRC/LSP/extension tools, plus a defense-in-depth `tool_call` guard).
- **Interruptible waits** — Pause between checks of external jobs (CI builds, deployments, long commands) with `persistent_wait` without burning model turns; wakes immediately on new user input or when the timer expires.
- **Hard stop & pause guardrails** — Bounded by round cap, wall-clock deadline (enforced even mid-wait, mid-team, and mid-verify), consecutive error threshold, max-tokens stop, native `/goal`/`/loop` conflict checks, and `Esc`/abort cancellation.
- **Optional operator-only verification gate** — Configure `/persistent verify <command>` before starting (or while paused) so `persistent_finish` runs your fixed check and only accepts completion on exit `0`. No model tool can alter or bypass it.
- **Human-in-the-loop authority** — Only a direct human turn (or `/persistent` slash command) can start or resume a run. Automated rounds, subagents, and pre-`reset_boundary` turns cannot start or resume persistent mode.
- **Restart-safe session persistence** — Persists state snapshots into OMP's session branch history (respecting `reset_boundary` entries) and restores previously active runs as `paused (restarted)` on restart/resume so autonomous turns never silently resume without your confirmation.
- **Interactive controls** — Full `/persistent` slash command with tab completion and a live TUI status bar indicator.
- **Zero runtime dependencies** — Pure TypeScript/ESM, runs directly under OMP's embedded Bun runtime and passes unit tests on Node 22+ or Bun.

---

## How It Works

```mermaid
flowchart TD
    U["User prompt or /persistent start"] --> S["persistent_start(objective, budgets)"]
    S --> T["Lead executes a round (edits, tests, persistent_team, persistent_wait)"]
    T --> Q{"Turn ended"}
    Q -->|"persistent_finish"| DONE["Done (with verification summary)"]
    Q -->|"persistent_stop"| STOP["Stopped (handed back to user)"]
    Q -->|"persistent_pause / Esc / max-tokens / 3 errors / budget hit"| PAUSE["Paused (resumable on human turn)"]
    Q -->|"Pending user message"| YIELD["Yield to user input"]
    YIELD --> T
    Q -->|"Idle & within budget"| NEXT["session_stop injects <persistent_round>"]
    NEXT --> T
```

---

## Installation

### From GitHub (recommended)

```sh
omp plugin install github:MiaAI-Lab/omp-persistent-mode
```

### From a local clone

```sh
git clone https://github.com/MiaAI-Lab/omp-persistent-mode.git
cd omp-persistent-mode
omp plugin link .
```

Verify the installation:

```sh
omp plugin list
omp plugin doctor
```

### One-off session (without installing)

```sh
omp --extension ./index.ts
```

### Reloading & Uninstalling

- If you already have an open `omp` session, let any running task finish and run `/reload` (or restart with `omp -c`). New sessions pick up the plugin automatically.
- To uninstall:

```sh
omp plugin uninstall omp-persistent-mode
```

---

## Usage

### Natural Language

**Solo persistent run:**

> Keep going in persistent mode until the failing tests all pass: run `npm test`, fix each failure, and verify.

**Team run with parallel inspection and independent review:**

> Use persistent mode with 3 worker attempts. Run two specialists in parallel to inspect the parser and test fixtures. As lead, reproduce the bug, apply the fix, and run the test suite. Then ask a fresh reviewer to check the changed files for regressions before reporting your evidence and any remaining risks.

### Slash Command

Control persistent mode directly in interactive sessions:

```text
/persistent status
/persistent start [--rounds N] [--minutes M] [--agents K] <objective>
/persistent verify [<command> | off]
/persistent pause [reason]
/persistent resume
/persistent stop [reason]
```

Short flags are also supported: `-r` (`--rounds`), `-m` (`--minutes`), `-a` (`--agents`).

Budgets passed with `/persistent start` are your own and are used as given. Budgets the model passes to `persistent_start` are capped at the configured limits (see [Configuration](#configuration)).

To gate completion on an independent shell check (instead of model-reported `persistent_finish` alone), configure it while idle or paused:

```text
/persistent verify npm test
/persistent start --rounds 10 Fix the failing parser tests
```

The command runs via OMP's host `exec` with your permissions in the run's working directory (default `30s` timeout, clamped to remaining run budget). Non-zero exits keep the run active and surface the failure output on the next round; timeouts or unlaunchable commands (`126`/`127`/spawn error) pause the run as `verify-failed`. `/persistent verify off` disables the gate. Do not configure commands that print secrets, as truncated output is persisted in session state.

### Team Workflow Example

Between batches, the lead owns all edits, commands, and verification:

```js
persistent_start({
  objective: "Fix parser regressions and verify the test suite passes",
  max_rounds: 15,
  max_minutes: 45,
  max_agents: 3,
})

// 1. Parallel read-only investigation
persistent_team({
  tasks: [
    { role: "parser", task: "Trace token handling in src/parser.ts with exact file/line references" },
    { role: "fixtures", task: "Inspect test/ for missing malformed-input test cases" },
  ],
})

// 2. Lead verifies findings, edits code, and runs tests...

// 3. Fresh independent reviewer after edits (consumes the 3rd attempt)
persistent_team({
  tasks: [
    { role: "reviewer", task: "Independently review src/parser.ts and test/ for regressions or missing edge cases" },
  ],
})

// 4. Lead verifies any findings and finishes with evidence
persistent_finish({
  summary: "Fixed off-by-one token slice in src/parser.ts:42, added 4 regression tests, npm test passes (42/42).",
})
```

---

## Tools

All 8 tools are registered with `loadMode: "essential"` on the lead agent and automatically hidden from subagents.

| Tool | Parameters | Purpose |
|---|---|---|
| `persistent_start` | `objective`, `max_rounds?`, `max_minutes?`, `max_agents?` | Open a persistent run on a direct human turn. Omit `max_agents` (or pass `0`) for solo mode. Values above the configured limits are reduced and reported in `budget_clamped`. |
| `persistent_team` | `tasks: Array<{ role, task }>` | Run read-only specialists concurrently. Returns `{ needs_attention, agents_left, reports }` in assignment order, including `denied_tools` and failures. |
| `persistent_wait` | `seconds`, `reason` | Sleep inside the tool call until the timer expires or new input arrives (`woke: "timer" \| "inbox"`). |
| `persistent_pause` | `reason` | Pause automatic rounds without discarding the objective. The wall clock keeps running. |
| `persistent_resume` | *(none)* | Resume a paused run on a direct human turn if budget remains. |
| `persistent_status` | *(none)* | Return JSON status, objective, round progress, elapsed/remaining budgets, and last team batch. |
| `persistent_finish` | `summary` | Mark the run `done` with verification evidence and stop continuing after the current turn. If `/persistent verify` is configured, runs that command first and only completes on exit `0`. |
| `persistent_stop` | `reason` | End the run early (`stopped`) and hand the decision back to the user. |

---

## Stop & Pause Conditions

A persistent run automatically stops or pauses when any of the following occur:

| Condition | Resulting Status | Reason |
|---|---|---|
| Model calls `persistent_finish(summary)` (and passes `/persistent verify` if configured) | `done` | `finished: <summary>` / `finished (verified): <summary>` |
| Model calls `persistent_stop(reason)` or `/persistent stop` (aborts active lead turn) | `stopped` | `<reason>` |
| Model calls `persistent_pause(reason)` or `/persistent pause` (aborts active lead turn) | `paused` | `<reason>` |
| Round cap exceeded (`round > max_rounds`) | `paused` | `round-limit` |
| Wall-clock budget elapsed (checked between rounds and during `persistent_wait` / `persistent_team` / verification) | `paused` | `time-limit` |
| Consecutive failed rounds reach `maxConsecutiveErrors` (default `3`) | `paused` | `error` |
| Turn ends on max output tokens (`stopReason === "length"`) | `paused` | `max-tokens` |
| User cancels/aborts the turn (`Esc` / abort signal) | `paused` | `cancelled` |
| OMP process restarts or session is resumed while active | `paused` | `restarted` |
| Native OMP `/goal` or `/loop` becomes active during a run | `paused` | `mode-conflict` |
| Operator verification command times out or cannot execute (`126`/`127`/spawn error) | `paused` | `verify-failed` |
| Worker cleanup fails during `persistent_team` | `paused` | `worker-cleanup-failed` |

If you send a message while a run is active, `persistent_wait` wakes immediately and `session_stop` yields so your message is handled first.

---

## Configuration

Settings are resolved in ascending priority order: **defaults → user plugin config → project overrides → environment variables**.

Project overrides live in the repository you are working in, so they are treated as untrusted: they can only **lower** the numeric limits (`defaultMaxRounds`, `defaultMaxMinutes`, `maxConsecutiveErrors`, `maxParallelAgents`, `maxTeamAgents`, `verifyTimeoutSeconds`) and cannot set anything else (for example `teamModel`). Ignored entries are reported as a warning. Environment variables still take precedence over everything.

### Via OMP CLI

```sh
omp plugin config set omp-persistent-mode defaultMaxRounds 50
omp plugin config set omp-persistent-mode defaultMaxMinutes 120
omp plugin config set omp-persistent-mode maxConsecutiveErrors 3
omp plugin config set omp-persistent-mode maxParallelAgents 4
omp plugin config set omp-persistent-mode maxTeamAgents 16
omp plugin config set omp-persistent-mode teamModel inherit
```

### Via Project Overrides (`.omp/plugin-overrides.json`)

```json
{
  "settings": {
    "omp-persistent-mode": {
      "defaultMaxRounds": 25,
      "defaultMaxMinutes": 60,
      "maxConsecutiveErrors": 3,
      "maxParallelAgents": 4
    }
  }
}
```

### Reference

| Setting | Default | Environment Variable | Description |
|---|---|---|---|
| `defaultMaxRounds` | `50` | `OMP_PERSISTENT_MAX_ROUNDS` | Round cap when `persistent_start` omits `max_rounds`; also the upper limit for a model-supplied `max_rounds`. |
| `defaultMaxMinutes` | `120` | `OMP_PERSISTENT_MAX_MINUTES` | Wall-clock cap in minutes when `persistent_start` omits `max_minutes`; also the upper limit for a model-supplied `max_minutes`. |
| `maxConsecutiveErrors` | `3` | `OMP_PERSISTENT_MAX_CONSECUTIVE_ERRORS` | Consecutive errored rounds before auto-pausing. |
| `maxParallelAgents` | `4` | `OMP_PERSISTENT_MAX_PARALLEL_AGENTS` | Maximum simultaneous specialists per `persistent_team` batch. |
| `maxTeamAgents` | `16` | `OMP_PERSISTENT_MAX_TEAM_AGENTS` | Upper limit for a model-supplied `max_agents` (total `persistent_team` worker attempts per run). Must be a positive integer; invalid values such as `0` are ignored and the limit stays at `16`. |
| `teamModel` | *(unset)* | `OMP_PERSISTENT_TEAM_MODEL` | Optional model override for `persistent_team` specialists: omit to use OMP's default subagent model, `"inherit"` to match the lead model, or a `provider/model` selector. |
| `verifyTimeoutSeconds` | `30` | `OMP_PERSISTENT_VERIFY_TIMEOUT_SECONDS` | Timeout in seconds for an operator-configured `/persistent verify` command (also clamped to remaining run budget). |

---

## Runtime status snapshot (external surfaces)

Whenever the run state changes (and while a verification gate is armed on an
idle run), the plugin writes a small JSON snapshot to
`$XDG_RUNTIME_DIR/omp-persistent-mode/<sessionId>.json` (mode `0600`; falls
back to `os.tmpdir()` when `XDG_RUNTIME_DIR` is unset). It carries status,
objective, rounds, wall-clock budget, agent counts, activity, pause/stop
reason, verification command and the latest verification verdict (no
verification output), plus the last team batch summary. The snapshot is
removed when the session becomes idle or shuts down and is matched by
external surfaces (such as Tern's `persistent-mode` plugin) to a live process
by `pid` and `cwd`. Set the `statusDir` extension option to false to disable
it.

## Safety & Limits

- **Strict read-only specialists:** `persistent_team` spawns subagents via OMP's `runSubprocess` with `tools: ["read", "grep", "glob"]`, `restrictToolNames: true`, `allowRestrictedExtensionTools: false`, `enableMCP: false`, `enableIrc: false`, `enableLsp: false`, and `memory: false`, backed by a `tool_call` guard that blocks any non-read tool and reports it in `denied_tools`.
- **Attempt accounting:** `max_agents` counts every dispatched worker attempt across all batches, including failed starts. Always inspect `needs_attention`, individual reports, and `denied_tools`.
- **One run per session:** Starting a new run requires stopping or finishing the current active run first.
- **Completion verification:** By default, completion is model-reported — review the evidence in `persistent_finish`. For an independent gate, configure `/persistent verify <command>` (operator slash command only; never writable by model tools or project override files).
- **Mode isolation:** Persistent mode refuses to start or resume while native OMP `/goal` or `/loop` is active/paused, and pauses (`mode-conflict`) if one becomes active mid-run.
- **Model budgets are capped:** `max_rounds`, `max_minutes`, and `max_agents` passed by the model to `persistent_start` cannot exceed `defaultMaxRounds`, `defaultMaxMinutes`, and `maxTeamAgents`. Note that `defaultMaxRounds` and `defaultMaxMinutes` are therefore both the default and the upper limit for model requests; earlier versions let the model ask for more. Larger budgets require `/persistent start` flags or higher settings.
- **Not a billing cap:** Round and wall-clock budgets do not cap token usage or provider spend. Use small `max_rounds` / `max_minutes` values for exploratory tasks.

---

## Development & Testing

### Project Layout

```text
.
├── index.ts                 # OMP ExtensionFactory: tools, /persistent command, lifecycle hooks
├── lib/
│   ├── types.ts             # Shared state, config, and team types
│   ├── config.ts            # Lockfile + project overrides + env config loader
│   ├── state.ts             # Pure state machine, round prompts, status & serialization
│   ├── activity.ts          # Wall-clock activity guard & interruptible persistent_wait
│   ├── status.ts            # External runtime status snapshot (best-effort)
│   ├── team.ts              # Team validation, read-only guard, batch orchestrator
│   ├── omp-team-runner.ts   # OMP runSubprocess adapter for read-only specialists
│   └── verify.ts            # Operator-only verification command runner & result classifier
├── test/
│   ├── state.test.ts        # State machine, budgets, config & restart-restore tests
│   ├── team.test.ts         # Team guard, validation, parallel batch & failure tests
│   ├── activity.test.ts     # Wall-clock timeout, cancellation & inbox wake tests
│   ├── verify.test.ts       # Operator verification runner & exit/timeout classification tests
│   ├── extension.test.ts    # Full mocked-host OMP extension integration tests
│   └── host.mjs             # Live E2E test against installed `omp` binary + loopback model
└── package.json             # OMP plugin manifest & scripts
```

### Running Tests

```sh
# Dependency-free unit & integration tests (Node 22+ or Bun)
npm test

# Live end-to-end test against your installed `omp` CLI with a local scripted loopback model
npm run test:host
```

---

## Acknowledgements

Inspired by and ported from [`dsh-persistent-mode`](https://github.com/Matthew-Laplace/dsh-persistent-mode) by Matthew Laplace (originally built for DeepSeek Harness).

## License

MIT
