# Contributor guide

## Commands

- `npm ci` — install the locked development dependencies (Node.js 26 LTS).
- `npm run dev -- --help` — run the development CLI.
- `npm run build` — compile `src/` into `dist/`.
- `npm run typecheck` — type-check source and tests without emitting files.
- `npm run lint` — lint source, tests, and the cart-zero grader.
- `npm test` — run Vitest once.
- `npm run verify:cart-zero` — grade the broken cart fixture and maintainer reference, then exercise grader-fault handling.
- `npm run verify:cart-zero-runner` — exercise the baseline runner using deterministic test-adapter scenarios; this makes no live Codex calls.
- `npm run verify:codex-adapter` — exercise the Codex JSONL process boundary using a deterministic simulated executable; this makes no live Codex calls.
- `npm run build:cart-zero-runtime` — build the pinned Linux/amd64 Codex runtime image; this requires a running Linux Docker Engine.
- `npm run dev -- preflight cart-zero-baseline --model <model-id>` — inspect the live runtime prerequisites without a model call.
- `npm run dev -- run cart-zero-baseline --adapter codex --model <model-id>` — start one live baseline only after preflight passes.
- `npm run check` — run typecheck, lint, tests, and build.
- `npm run demo` — run three simulated pairs with the independent grader and inspect the reports under `.skillbench/runs/`.
- `npm run verify:release` — run the standard checks, pack the build and test the installed executable in a temporary directory. CI runs this after `npm ci`.
- `npm run dev -- doctor --json` — check both offline and live readiness without inference.
- `npm run dev -- doctor --compatibility --json` — check the pinned Docker runtime and all reachable isolation gates without evaluating credentials or running a model.
- `node dist/cli.js --help` — run the compiled CLI after building.

Before handing off a behavior change, run `npm run check` and include the exact command and outcome.
For cart-zero grader changes, also run `npm run verify:cart-zero` and inspect its per-check JSON output.
For baseline-runner changes, run `npm run verify:cart-zero-runner` and inspect the per-scenario run artifacts.

## Experiment constraints

- Both experiment variants receive identical prompt bytes and start from the same fixture revision.
- Keep the grader and maintainer reference fix outside the workspace given to the benchmark agent.
- Record a failed acceptance check, a grader fault, and an interrupted run as distinct outcomes.
- Record unavailable telemetry as `null`; record a measured zero as `0`.
- Every behavior change includes a reproducible verification command.

Treat skill availability and observed invocation separately. Preserve null scores and exclude unmeasured pairs from quality deltas. Live execution stays blocked until preflight verifies the pinned image, authentication, supported Codex invocation, and all isolation canaries on the current machine.
