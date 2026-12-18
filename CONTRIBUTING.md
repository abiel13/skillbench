# Contributing

Use Node.js 26 and run `npm ci` from the repository root.

```sh
npm run check
npm run verify:release
```

After changing source, UI or bundled assets, run `npm run build:plugin` and commit the generated files under `plugins/skillbench/runtime/`. The release check verifies the runtime is current and runs it from an unrelated workspace.

For grader changes, run `npm run verify:cart-zero` and inspect the per-check output. For runner changes, run `npm run verify:cart-zero-runner` and inspect the saved scenario artifacts. Live runs are opt-in and are never required for the standard checks.

Keep prompts and starting fixtures identical across arms. Keep the grader and reference outside candidate workspaces. Preserve distinct outcomes for assertion failures, grader faults and interrupted runs. Record unavailable telemetry as null. Include a reproducible verification command with each behavior change.

Use the engineering issue template to describe the outcome, scope and acceptance checks. Do not attach credentials or private run traces to public issues.
