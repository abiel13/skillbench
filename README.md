# SkillBench

SkillBench is a free, open-source, local-first tool for comparing how Codex handles the same engineering task with and without an additional skill. It records the prompt, candidate changes, process evidence, and independent check results so a maintainer can review each attempt.

## Current status

SkillBench compares a baseline with a skill available on disk. The bundled cart-zero demo uses scripted edits and a real independent grader. It demonstrates the workflow; its scores say nothing about Codex performance. Live execution requires a verified Docker profile and authentication (see [live setup](docs/live-baseline.md)).

## Try the offline MVP

From the checkout on Node 26, run `npm ci` then `npm run demo`. Inspect the printed run directory under `.skillbench/runs/`. The third pair deliberately has an incomplete attempt: compare its null score with the first baseline’s failed zero check. Only pairs with both scores contribute to the difference.

To use outside the checkout, run `npm run build` then `npm pack --ignore-scripts`. In a new empty directory run `npm install --offline /absolute/path/to/the-generated.tgz` then:

```sh
npx --offline skillbench --help
npx --offline skillbench init
npx --offline skillbench tasks
npx --offline skillbench doctor --json
npx --offline skillbench demo
npx --offline skillbench results
```

Use `npx --offline skillbench run --skill ./my-skill --repeat 3` with a directory containing `SKILL.md`. Add `--live --model MODEL_ID` after live setup to measure Codex with that skill available. Offline runs simulate agent behavior even for custom skills. Availability does not prove invocation. Use `npx --offline skillbench report RUN_ID` to regenerate reports or `npx --offline skillbench replay RUN_ID` to repeat a recorded simulation. Replace `RUN_ID` with the ID from `results`. Start with `report.html` for a standalone overview, `report.md` for a review, and `report.json` for analysis. Open each arm’s `checks.json` and `changes.patch` for grading and edit evidence. Treat traces and patches as private until reviewed.

## Prerequisites

- Node.js 26 LTS and npm
- Git
- For live runs: Docker with a Linux engine, the pinned runtime image, and either a dedicated OpenAI API key or an Enterprise Codex access token. See [authentication setup](docs/live-baseline.md#select-authentication).

The Node version is recorded in `.nvmrc`, `package.json`, and GitHub Actions.

## Local quickstart

From the repository root:

```sh
npm ci
npm run dev -- --help
npm run check
```

To inspect the grader outcomes:

```sh
npm run verify:cart-zero
npm run verify:cart-zero-runner
npm run verify:codex-adapter
```

These checks are deterministic and make no model calls. Runner evidence is written to unique ignored directories under `.skillbench/runs/`.

## Run the live cart-zero baseline

The runtime is pinned to Node 26.15.0, Codex CLI 0.177.1, and `linux/amd64`. Build the image once after Docker Desktop is running in Linux-container mode:

```sh
npm run build:cart-zero-runtime
```

In PowerShell, set a dedicated API key without echoing it, then check the runtime. Use a model ID enabled for that key:

```powershell
$secureKey = Read-Host "Dedicated Codex API key" -AsSecureString
$pointer = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureKey)
try { $env:SKILLBENCH_CODEX_API_KEY = [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) } finally { [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer); $secureKey.Dispose() }
$model = Read-Host "Codex model ID"
npm run dev -- preflight cart-zero-baseline --model $model
```

Only when preflight reports `verified: true`, start the one baseline attempt:

```powershell
npm run dev -- run cart-zero-baseline --adapter codex --model $model
Remove-Item Env:SKILLBENCH_CODEX_API_KEY
```

To check a prospective Docker host before setting a credential, run `npm run dev -- doctor --compatibility --json`. The output separates namespace support, isolation canaries and authentication. If the image is missing, build it with `npm run build:cart-zero-runtime`. See the [live setup guide](docs/live-baseline.md) for interpreting a blocked host.

The candidate container receives the copied fixture at `/workspace` and the fixed task prompt on stdin. Only the treatment in a paired run receives the selected skill. Each container has a read-only root filesystem and a fresh temporary Codex home. The development repository, grader, reference fix, host home, host Codex configuration and sibling runs stay outside it. Codex shell commands run under the `skillbench` permission profile, which allows writes only in the workspace and temporary directories, filters credentials from command environments, and denies command network access. A harmless preflight canary must verify these boundaries before a live attempt.

Live execution is not part of `npm run check`. Do not treat deterministic process-double output as a live baseline.

## Project layout

- `docs/mvp.md` contains the supplied experiment specification.
- `docs/live-baseline.md` documents the runtime profile, preflight states, artifacts, and Windows recovery commands.
- `examples/cart-zero/fixture/` is the deliberately broken benchmark input.
- `examples/cart-zero/reference/` contains the maintainer's known-correct implementation.
- `examples/cart-zero/grader/` contains the independent checker and verification harness.
- `examples/cart-zero/runtime/` contains the pinned Linux Codex runtime image and canary.
- `src/cart-zero/` contains the runner, Codex process adapter, and deterministic test adapter.
- `.skillbench/runs/` stores ignored local run artifacts.

Future experiment work must preserve the rules in `AGENTS.md` and `docs/mvp.md`.

## Contributing a benchmark

Start with `npm ci` and `npm run verify:release`. The current release supports only the bundled cart-zero task. Adding a task requires a code change. For example, for an inventory task, keep the intentionally broken implementation in `examples/inventory/fixture/`, put a known-correct implementation in `reference/`, and implement independent checks in `grader/` using the result protocol in `docs/mvp.md`. Add a task definition modeled on `src/cart-zero/task.ts`, then connect it to configuration validation, input hashing, the runner’s allowed paths and checker dispatch, and the package file list. Verify the known failure, reference pass, and grader crash before enabling pairs for the new task. Check equivalent prompt bytes and fixture hashes across both arms and run the installed CLI smoke test with the new assets.
