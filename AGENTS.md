# Contributor guide

## Commands

- `npm ci` — install the locked development dependencies (Node.js 26 LTS).
- `npm run dev -- --help` — run the development CLI.
- `npm run build` — compile `src/` into `dist/`.
- `npm run typecheck` — type-check source and tests without emitting files.
- `npm run lint` — lint source and tests.
- `npm test` — run Vitest once.
- `npm run check` — run typecheck, lint, tests, and build.
- `node dist/cli.js --help` — run the compiled CLI after building.

Before handing off a behavior change, run `npm run check` and include the exact command and outcome.

## Constraints for future experiment implementation

- Both experiment variants receive identical prompt bytes and start from the same fixture revision.
- Keep the grader and maintainer reference fix outside the workspace given to the benchmark agent.
- Record a failed acceptance check, a grader fault, and an interrupted run as distinct outcomes.
- Record unavailable telemetry as `null`; record a measured zero as `0`.
- Every behavior change includes a reproducible verification command.

These are constraints for future experiment implementation. The bootstrap does not implement experiment execution.
