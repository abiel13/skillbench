---
name: skillbench
description: Open the local SkillBench workspace, review saved paired Codex evaluations and patches, or help run the offline cart-zero demonstration. Use when the user asks to compare Codex with and without a skill using SkillBench.
---

# SkillBench

Use the runtime bundled with this installed plugin. Resolve `../../runtime/lib/cli.js` relative to the directory containing this SKILL.md. The source checkout is not required. Check `node --version` for Node.js 26 and run `node "<resolved-cli-path>" --version` to verify the runtime.

Use the user's current workspace as the working directory. Launch `node "<resolved-cli-path>" ui --port 4173` when asked to open SkillBench. Share the loopback URL printed by the process. If the port is occupied, use `--port 0` to select a free port.

Saved comparisons belong to the workspace containing `.skillbench/runs/`. For a saved comparison, use Run history or `node "<resolved-cli-path>" results`. If the current workspace has no saved runs, say so and ask for the workspace path. Do not create a run to fill an empty history. Inspect the saved arm outcomes, individual checks and actual patch. Explain missing grades and distinguish skill availability from observed invocation. Opening evidence makes no model call.

For a walkthrough requested by the user, use the UI's offline simulation or `node "<resolved-cli-path>" demo`. Clearly label simulated edits and grades. They do not measure Codex.

Live runs consume quota and require the verified runtime and authentication described in the bundled `../../runtime/docs/live-baseline.md` relative to this skill directory. Obtain explicit authorization for the model and number of attempts before starting. Follow the documented preflight and stop on a failed prerequisite. Never request secrets in chat or include credentials in logs. Report the saved run location, outcomes and any unverified evidence.

If the bundled runtime is missing, explain the installation problem and point to https://github.com/abiel13/skillbench for recovery. Request access to the plugin directory if the environment requires it.
