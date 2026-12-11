# SkillBench MVP technical specification

**Status** • Proposed implementation contract for founder review. SkillBench is at concept stage. No benchmark has been run.

## 1. First release and first experiment

A developer with local Codex access can ask “Does making this skill available change how Codex handles this task?” and inspect the evidence behind the answer. Ship a free, open-source TypeScript CLI, one bundled offline fixture, editable JSON manifests and local Markdown and JSON reports. Local execution uses the developer’s configured model access and consumes its quota. An experiment can finish successfully even if the skill hurts performance or both variants fail the task.

Use one skill as the only configurable treatment in v1. Keep common repository instructions identical. Defer comparisons of instruction files, MCP servers, plugins and models, as well as hosted execution, dashboards and rankings.

**First task.** Repair a cart quantity update in a small dependency-free Node project. The prompt specifies that zero preserves the line and updates the total, positive integers update the quantity, and invalid input leaves the cart intact. Give both arms identical public examples. The candidate skill describes a general boundary-testing workflow without mentioning carts or supplying an answer. Keep independent grader checks for zero, positive quantities, negative and fractional values, and preservation of adjacent lines. Validate the grader against both the broken fixture and a maintainer’s reference fix before running Codex.

**Interpretation.** Use the exact same prompt bytes in both arms. Never name the skill in the treatment prompt. Record availability and observed invocation separately. An absent invocation event means unknown unless the pinned adapter can positively establish non-use. This design measures the effect of offering the skill, including the possibility it is ignored.

## 2. CLI workflow

1. Install the released package and run `skillbench init ./cart-bench`. Create the example task, fixture, grader, skill and experiment under a new directory. Refuse to overwrite existing files.
2. Inside that directory run `skillbench doctor experiment.json`. Check the local runtime, container backend, pinned runner image, Codex version and supported flags, authentication status and manifest validity. Show the planned model, two executions per repetition, limits and output location. A live model call belongs to the run.
3. Run `skillbench run experiment.json`. Display each arm’s lifecycle and the result directory as soon as it exists. Default to one pair for the first demonstration.
4. Open the generated report. Use `skillbench report RUN_ID` to regenerate it offline from recorded results. Use `skillbench replay RUN_ID` to verify the retained inputs and launch a fresh run with a new ID and a parent reference. Reproduction means repeating the setup. Model outputs can vary.

## 3. Versioned input contracts

Illustrative valid manifest shapes follow. Paths are relative to the containing manifest. Task paths and experiment paths must resolve inside the initialized project. The fixture is a local Git repository and revision is an immutable commit. The example commit and model below are placeholders that init must replace or doctor must flag before execution.

**task.json**
```json
{
  "schemaVersion": 1,
  "id": "cart-zero",
  "fixture": {"repo": "./fixture", "commit": "<full-commit-id>"},
  "promptFile": "./prompt.txt",
  "outputPaths": ["src/cart.js"],
  "checks": [
    {"id": "zero", "argv": ["node", "/grader/check.mjs", "zero"]},
    {"id": "positive", "argv": ["node", "/grader/check.mjs", "positive"]},
    {"id": "invalid", "argv": ["node", "/grader/check.mjs", "invalid"]},
    {"id": "neighbors", "argv": ["node", "/grader/check.mjs", "neighbors"]}
  ],
  "graderDir": "./grader"
}
```

**experiment.json**
```json
{
  "schemaVersion": 1,
  "id": "boundary-skill",
  "question": "Does offering the boundary-testing skill improve the cart fix?",
  "task": "./task.json",
  "agent": {"adapter": "codex", "model": "<explicit-supported-model>", "reasoningEffort": "medium"},
  "baseline": {"skills": []},
  "treatment": {"skills": ["./skills/boundary-testing"]},
  "repetitions": 1,
  "orderSeed": 42,
  "limits": {"agentSeconds": 300, "checkSeconds": 15, "artifactMiB": 32}
}
```

Reject unknown fields or schema versions, duplicate check IDs, empty prompts, missing skill metadata, ambiguous revisions, path escapes, nonregular input files, unsupported model settings and empty command arrays. Require a positive integral timeout, byte cap and repetition count. The baseline must be empty and treatment must resolve to one skill directory containing SKILL.md. Version the runtime and container defaults with the CLI. Resolve all inputs before the first call, recording hashes and effective settings in a lock manifest. All arms use that manifest.

## 4. Runner boundary and adapter

The orchestrator owns the clock, isolation, scheduling, persistence and grader. The adapter translates an agent invocation and its events. Keep Codex-specific flags out of task definitions.

```ts
interface AgentAdapter {
  probe(runtime: Runner): Promise<Capabilities>
  run(input: AgentRunInput, signal: AbortSignal,
      onEvent: (event: AgentEvent) => Promise<void>): Promise<AgentExit>
}
```

Runner provides a disposable execution environment. Capabilities reports CLI version, authentication readiness, supported isolation settings, trace format and available telemetry. AgentRunInput carries the workspace, explicit model settings, exact prompt bytes and deadline. AgentEvent carries a monotonic timestamp, event type and payload. AgentExit carries the exit status, termination reason and reported usage or null. Process startup errors use the same normalized result contract. Unknown trace events remain inspectable. A parser mismatch that loses optional telemetry gives a warning. A mismatch that obscures completion marks the run indeterminate.

Use the documented noninteractive Codex JSON event stream. Pin and test one CLI version for the release. The integration spike must verify skill discovery, authentication in a fresh home, the final completion event, effective model settings and process cancellation on that version. OpenAI’s worked example demonstrates a repository-local skill and JSON trace capture. [OpenAI skill evaluation example](https://developers.openai.com/blog/eval-skills)

## 5. Isolation and trust boundaries

Use disposable repository copies from the committed snapshot. Each arm gets its own container, private writable filesystem, temporary home, Codex configuration and empty conversation state. Mount the workspace at the same internal path. Exclude host Git metadata, untracked files, inherited instructions, user skills, plugins, MCP servers, hooks and ambient environment variables. Start from the same pinned image with identical built-in skills. Inject the treatment skill into its repository discovery path only after hashing the common starting tree. Record the effective discovery inventory or an equivalent version-tested probe. Abort on unexplained differences.

Run as an unprivileged user with resource limits and without host sockets, privileged capabilities or host-directory write access. Keep the controller, sibling workspaces, result store and grader outside the agent container. Permit only model/auth traffic required by the supported Codex integration. Deny network access to generated-code subprocesses. Supply authentication to the agent runtime through a supported isolated mechanism. A release gate must demonstrate that agent shell commands cannot read a reusable host credential. If the selected platform cannot enforce this profile, doctor explains the unsupported prerequisite and blocks live execution. First supported target is a Linux container backend, including compatible Docker Desktop setups once tested.

Evaluate only declared regular output files in a fresh copy of the original fixture, in a separate offline, credential-free container with a read-only grader. Reject unexpected edits, deletions outside the allowed paths, symlinks, special files and oversized output. Preserve those reasons in results. Compare the entire final tree to the arm’s initial tree, including new files. The initial skill overlay is initialization and is excluded from agent-authored changes. Treat the grader as trusted maintainer code. A grader executing a candidate module must keep its assertions and result accounting in a separate process and treat candidate output as data. Limit runtime, memory, process count and disk. Local traces may contain prompts or code. Keep them private by default, redact credential fields and never auto-publish.

## 6. Lifecycle and failure semantics

Validate → lock inputs → prepare pair → execute each arm sequentially → capture changes → grade → seal arm → compare → report. Pair by task and repetition. For a single demonstration run baseline first. For repeated runs choose the first order using the seed and alternate order across pairs. Record actual order and timestamps. Each arm starts fresh, including after failure.

Write a run manifest before launching a child, append trace events as they arrive, and atomically replace normalized result files. Mark a run complete only after both arms reach a terminal state and reporting succeeds. Use unique run IDs and directories. On Ctrl-C stop scheduling, terminate the process tree, escalate after a five-second grace period, retain partial evidence and dispose of containers. On restart identify abandoned runs by owner/liveness checks. Clean only resources labeled for that run. Re-render a report from surviving evidence. Never silently replace a failed attempt with a retry.

| Condition | Recorded outcome and comparison |
|---|---|
| Invalid config, auth unavailable, isolation mismatch | Block before model calls wherever detectable. Record the specific failed prerequisite. |
| Agent exits normally and one or more valid checks fail | Task failure. Include individual checks and evidence. |
| Agent times out within agreed budget | Budget failure. Show elapsed time and any partial patch. Score task success as false. |
| Disallowed changes | Task failure under the declared output contract. Preserve offending paths. |
| Quota, transport, runner or grader fault | Infrastructure error. Exclude affected pair from quality deltas and count it explicitly. |
| Interrupted or incomplete evidence | Incomplete. Preserve completed checks and omit pair delta. |
| Missing token or tool telemetry | Keep valid quality outcomes. Store null with a reason. |

The checker protocol reserves exit 0 for pass and 1 for assertion failure with a valid structured result naming the check. Missing or malformed results and unexpected exits are grader faults. A candidate crash detected by an intact grader is an assertion failure. CLI exits 0 for a fully measured experiment even when the candidate fails, 2 for invalid inputs, 3 for infrastructure/incomplete runs and 130 for user interruption.

## 7. Metrics, evidence and reporting

Per-arm JSON contains schemaVersion, runId, pairId, arm, terminalStatus, taskSuccess (boolean or null), checks (ID, status, durationMs, evidence path), agentWallMs, graderWallMs, toolCallCount, inputTokens, cachedInputTokens, outputTokens, changedPaths, diffBytes, skillAvailable, skillInvocationEvidence and missingReasons by metric. Measure wall time with a monotonic clock. Agent time runs from launch to exit. Count distinct tool starts by event ID for supported events and identify the parser version. Preserve provider token semantics and never sum cached input twice. Diff size is descriptive. It has no quality weight.

Primary endpoint is whether every required check passed within budget and within allowed edits. Compare paired outcomes first. Show both-pass, baseline-only, treatment-only and neither-pass counts. For complete pairs, success-rate difference in percentage points is 100 × (treatment-only minus baseline-only) / eligible pairs. Show raw counts and the denominator. For runtime, show each arm and the median paired difference on pairs with both durations. Label timeout-capped values. Apply separate availability denominators to token and tool metrics. Zero eligible pairs yields unavailable. One pair yields a case observation. Repeated runs on one fixture describe variability on that fixture. Neither case warrants a general skill ranking.

Store under .skillbench/runs/<unique-id>/: lock.json, inputs/ (credential-free snapshots or immutable bundles), manifest.json, pairs/<index>/<arm>/ (trace.jsonl, stderr.log, final-message.txt, changes.patch, changed-paths.json, checks.json and metrics.json), comparison.json and report.md. Preserve full source and skill hashes, prompt hash, grader hash, runner image digest, adapter/CLI/runtime versions, requested and reported model identifiers, scheduling seed and limits. Mark undisclosed provider model revision as unknown. Set restrictive local file permissions. Apply caps during capture, flag truncation and invalidate metrics that depend on discarded evidence.

The terminal prints completion status, checks passed per arm and report location. Markdown opens with the question, primary outcome, measured pair count and exclusions. Follow with the changed variable, per-pair results, metric denominators, artifact links, limitations and the replay command. JSON is the canonical comparison input. Markdown regeneration must work without Codex access.

## 8. Independently verifiable implementation milestones

| Milestone | Deliverable | Acceptance gate |
|---|---|---|
| 1. Real paired vertical slice | One bundled cart task, one real Codex pair, fixed configuration, minimal capture, independent grader and report | Verify broken and reference fixtures give expected check outcomes. Hash-identical prompts and common trees; verified skill present only in treatment; no shared writable paths. Run both arms with actual Codex. Retain two traces, complete file changes and check-level evidence. Independently recompute the displayed comparison from artifacts. Either arm may win or tie. Record actual auth/isolation prerequisites and reject an unsupported setup. |
| 2. User-defined inputs and replay | Init, doctor, manifests, schema validation and immutable input bundles | In a clean directory, edit a task and skill, run, remove the original inputs and replay from the bundle. Verify input hashes match and IDs differ. An escaping path or stale commit fails before model use. |
| 3. Reliable measurement | Repetition, ordering, normalized telemetry and durable failure states | Use deterministic adapter fixtures for both-pass, mixed results, missing usage, timeout, malformed grader output, interrupted process and quota failure. Verify denominators and exit codes. A second concurrent run cannot overwrite the first. |
| 4. Release candidate | Installable CLI, offline reports, documented setup and enforceable containment | From a clean supported machine, install and complete the example using only the quickstart. Verify original repo and host config unchanged, protected artifacts inaccessible, child processes gone after cancellation, and report regeneration identical. Document model-usage prerequisites and publish an actual demonstration only after inspecting its evidence. |

**Build decision.** Start with milestone 1. Its go/no-go question is whether the supported Codex CLI can expose a controlled skill difference, run with isolated authentication, and yield independently gradeable artifacts. Resolve those three questions before expanding the command surface.
