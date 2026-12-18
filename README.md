# SkillBench

Compare how Codex handles the same engineering task with and without an additional skill. SkillBench runs locally, preserves each candidate’s changes, and grades them with an independent checker.

## Try it in two minutes

Install Node.js 26 and npm, then clone the repository:

```sh
git clone https://github.com/abiel13/skillbench.git
cd skillbench
npm ci
npm run dev -- ui --port 4173
```

Open http://127.0.0.1:4173/ if the browser does not open automatically. Choose **Run simulated pair**, then select the **zero** check to inspect the patch. Simulation uses scripted edits and the real grader. It makes no model calls and cannot establish whether a skill improves Codex.

For a terminal-only walkthrough, run `npm run demo`. Open a saved result without starting a new attempt using **Run history**. Evidence is stored in `.skillbench/runs/` on the machine running SkillBench.

![Simulated comparison with baseline and treatment outcomes and the candidate patch](docs/screenshots/overview.jpg)

The screenshot shows a simulated pair. [Selected check and patch](docs/screenshots/zero-check.jpg)

## Codex plugin

From the cloned repository, add the local marketplace.

~~~sh
codex plugin marketplace add .
codex plugin add skillbench@skillbench-repo
~~~

Alternatively, restart the ChatGPT desktop app and install **SkillBench** from the SkillBench marketplace in the Plugins Directory. In a fresh Codex session, ask “Open SkillBench and show my saved comparisons.” The plugin includes its runtime and uses the current workspace for saved runs. If history is empty, provide the path to the workspace containing `.skillbench/runs/`. Node.js 26 is required.

The plugin is distributed from this repository. It has no hosted service or automatic access to your runs. The marketplace command adds a local source to Codex settings.

## What the comparison measures

The baseline and treatment start with the same fixture and receive identical prompt bytes. Only the treatment receives the selected skill. The independent grader checks the resulting workspace. The cart-zero task covers zero quantities, positive updates, invalid quantities and neighboring lines.

A pair is eligible for a quality comparison only when both arms have valid grades. A single pair is an observation, and repeated trials are needed to assess variability. Skill availability and observed invocation are recorded separately. Missing telemetry stays unknown.

## Run with Codex

Live runs use model quota and require a supported, verified runtime. On Windows, the opt-in WSL native profile uses Ubuntu WSL for Codex and Docker for grading. Follow the [live setup guide](docs/live-baseline.md) to prepare the pinned runtime, sign in and verify isolation. Docker-based execution has its own compatibility requirements.

After setup, open **New experiment**, choose **Live Codex · WSL native**, enter a model available to your account, and check readiness. Starting a live pair requires confirmation. The CLI alternative is documented in the live setup guide.

## Development

```sh
npm ci
npm run check
npm run verify:release
```

The release check also packs and installs the CLI in a temporary directory and exercises the offline UI. No credentials or live model calls are required. See [CONTRIBUTING.md](CONTRIBUTING.md) for focused checks and experiment rules.

## Project map

- `src/` and `ui/` contain the CLI, runner and local browser workspace.
- `examples/cart-zero/` contains the broken fixture, reference, independent grader and pinned runtime.
- `examples/skills/boundary-testing/` contains the bundled treatment skill.
- [Experiment specification](docs/mvp.md) defines the evidence and outcome rules.
- [Live setup](docs/live-baseline.md) covers authentication, isolation and troubleshooting.

## License

[MIT](LICENSE)
