---
name: skillbench
description: Open the local SkillBench workspace, review saved paired Codex evaluations and patches, or help run the offline cart-zero demonstration. Use when the user asks to compare Codex with and without a skill using SkillBench.
---

# SkillBench

Locate the SkillBench checkout. Confirm its package name is `@abiel13/skillbench` and its CLI and cart-zero example are present. Use the checkout as the working directory. If it is unavailable, point the user to https://github.com/abiel13/skillbench and its README for setup.

For a first visit, check that Node.js 26 is active and run `npm ci` if dependencies are missing. Launch the local workspace with `npm run dev -- ui --port 4173` when asked to open it. Share the loopback URL printed by the process. If that port is occupied, check whether an existing SkillBench instance is available or choose another port.

For a saved comparison, use Run history or the existing CLI results command. Inspect the saved arm outcomes, individual checks and actual patch. Explain missing grades and distinguish skill availability from observed invocation. Opening evidence makes no model call.

For a walkthrough, use the UI's offline simulation or `npm run demo`. Clearly label simulated edits and grades. They do not measure Codex.

Live runs consume quota and require the verified runtime and authentication described in `docs/live-baseline.md`. Obtain explicit authorization for the model and number of attempts before starting. Follow the documented preflight and stop on a failed prerequisite. Never request secrets in chat or include credentials in logs. Report the saved run location, outcomes and any unverified evidence.
