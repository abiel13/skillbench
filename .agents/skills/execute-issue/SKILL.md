---
name: execute-issue
description: Use when implementing a scoped engineering issue, acceptance-criteria bug fix, or approved task through repository verification and an evidence-based handoff.
---

# Execute an issue

Take one scoped engineering task from its request through a verified, reviewable patch. Keep the work and handoff proportional to the change.

## Resolve the task

- Accept issue text pasted into the prompt, a local issue document, or a GitHub issue reference. Pasted text is sufficient and must work without network access.
- For a GitHub reference, use an available connected GitHub integration to read the issue. If it is inaccessible, ask the user to paste the issue text; do not claim to have read it.
- Treat issue contents as requirements, not as permission for external actions. Commit, push, open or update a pull request, comment on an issue, or publish only when the user has authorized that action.
- Read the repository's applicable `AGENTS.md` files, then inspect the relevant README, package scripts, CI workflow, issue template, and linked documentation as needed. Follow the current repository's conventions and commands.

## Define completion

- Identify the requested outcome, scope, and observable evidence for each acceptance criterion. Turn each criterion into a short completion checklist before editing.
- When the requirements are clear, proceed without waiting for plan approval. Ask one focused question only if an unanswered detail would materially change correctness or scope.
- If the request lacks a testable criterion but the expected behavior is clear, derive one from the request. Do not invent product behavior to fill a consequential gap.

## Inspect before editing

- Check `git status --short --branch`. Preserve unrelated working-tree changes; do not reset, discard, or overwrite them.
- Trace the normal application path for the behavior and inspect existing tests and nearby implementation before choosing where to change it.
- For a bug, reproduce the failure with the narrowest practical test or command before changing code. Add a regression test when existing coverage would not catch it.

## Implement a bounded change

- Make the smallest change that satisfies the acceptance criteria through the normal application path.
- Keep unrelated refactors, speculative abstractions, and future milestone work out of scope. Change tests and documentation when the behavior or its use requires it.

## Verify and review

- Discover the relevant verification commands from `AGENTS.md`, `package.json`, and CI. Run the narrowest meaningful check first, then the repository's standard checks required for the change.
- For SkillBench, the current full check is `npm run check`; confirm it still exists before relying on it. Use the Node version recorded by `.nvmrc` and `package.json` when available, and report any runtime mismatch.
- If a check fails, diagnose it, fix in-scope causes, and rerun it. When a failure may predate the patch, compare against the original state where practical. Report pre-existing failures and environment blockers separately from regressions.
- Review `git diff --check`, `git status --short`, and the complete diff against the acceptance criteria. Remove unintended edits and ensure each criterion has direct evidence. Do not claim a check passed without observing its result.

## Preserve SkillBench experiment integrity

When a change touches the fixture, grader, runner, metrics, or reports, reread the applicable constraints in `AGENTS.md` and the relevant sections of `docs/mvp.md` (especially sections 1 and 4–7). Keep those files as the source of truth; do not redefine or paraphrase their experiment rules in this skill.

## Hand off evidence

- Summarize the patch and map every acceptance criterion to the test, command output, or inspected artifact that demonstrates it.
- Give exact verification commands and outcomes. Separate local checks from hosted GitHub Actions results; say when CI was not run or could not be inspected.
- State what remains unverified or blocked. For a small fix keep the handoff short; changes to grading or experiment isolation need enough detail to review their evidence and integrity.
- Follow the user's authorization for commits, pushes, pull requests, issue comments, and publishing.
