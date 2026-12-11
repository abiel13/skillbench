# SkillBench

SkillBench is a free, open-source, local-first tool being built to compare how Codex handles the same engineering task with and without an additional skill. It is intended to measure task outcomes and retain evidence so a result can be reviewed.

## Current status

This repository is at bootstrap stage. The CLI currently prints help only. It does not run experiments or invoke Codex, and the cart fixture and grader are reserved empty directories. There is no reporting or telemetry collection yet.

## Prerequisites

- Node.js 26 LTS
- npm (included with Node.js)
- Git

The Node version is recorded in `.nvmrc`, `package.json`, and GitHub Actions.

## Quickstart

From the repository root:

```sh
npm ci
npm run dev -- --help
```

To compile and run the compiled CLI:

```sh
npm run build
node dist/cli.js --help
```

To run the full local verification:

```sh
npm run check
```

## Project layout

- `docs/mvp.md` contains the supplied MVP specification.
- `examples/cart-zero/fixture/` and `examples/cart-zero/grader/` reserve the future benchmark workspace and independent grader.
- `.skillbench/runs/` is reserved for local run artifacts and ignored by Git.

No cart logic, grader, Codex integration, containers, reports, or dashboards are implemented in this bootstrap.
