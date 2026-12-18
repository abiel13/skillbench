#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { lifecycle } from './lifecycle.js';
import { packageRoot, version } from './config.js';
import { fileURLToPath } from 'node:url';
import { runCartZeroBaselineCommand, } from './cart-zero/command.js';
import { parseDockerAuth, probeLiveBackend } from './cart-zero/live-runtime.js';
import { verifyCartZeroRunner } from './cart-zero/verify.js';
import { serveUi } from './ui-server.js';
const helpText = `SkillBench — compare Codex performance on the same engineering task with and without an additional skill.

Implemented: the deterministic cart-zero test adapter, independent grading, the Codex process adapter, and Linux runtime preflight.

Usage:
  skillbench [--help]
  skillbench --version
  skillbench init [directory]             Create experiment.json and a sample skill
  skillbench tasks                        List bundled tasks
  skillbench ui [--port N] [--no-open]     Open the local experiment workspace
  skillbench demo                         Three scripted pairs with real grading
  skillbench doctor [--config file] [--auth METHOD]
                                         Check offline and live prerequisites
  skillbench doctor --compatibility [--backend docker|wsl-native]
                                         Check the selected runtime without credentials
  skillbench login --backend wsl-native --auth chatgpt
                                         Sign in to the isolated WSL Codex session
  skillbench run [--config file] [--skill directory] [--repeat N]
  skillbench run --live --model ID [--auth METHOD]
                                         Request live Codex. Add --backend wsl-native to opt in.
  skillbench results                      List paired runs
  skillbench report RUN_ID                Regenerate JSON, Markdown and HTML
  skillbench replay RUN_ID [--live]       Repeat locked inputs under a new ID
  skillbench replay RUN_ID --live --allow-image-drift
                                         Accept a changed or unknown original image

Paired commands support --json. Use --output .skillbench/runs/subdir to select a store.
Run defaults to experiment.json if present, otherwise a simulated pair.

Single-arm diagnostics:
  skillbench run cart-zero-baseline --adapter test --scenario <scenario>
  skillbench preflight cart-zero-baseline --model <model> [--auth METHOD]
  skillbench run cart-zero-baseline --adapter codex --model <model> [--auth METHOD]
  skillbench verify cart-zero-runner

Test adapter scenarios:
  no-edit, correct-edit, disallowed-edit, startup-failure, timeout, interrupted, incomplete-trace

Live runs use a pinned Linux Docker image for grading and start only after isolation and authentication preflight passes.
Choose api-key (default, SKILLBENCH_CODEX_API_KEY), access-token (SKILLBENCH_CODEX_ACCESS_TOKEN),
or chatgpt (wsl-native only, using the isolated Codex login).
`;
function parsePreflight(args) {
    if ((args.length !== 2 && args.length !== 4) || args[0] !== '--model' || !args[1] ||
        (args.length === 4 && args[2] !== '--auth')) {
        throw new Error('Usage: preflight cart-zero-baseline --model <model> [--auth METHOD]');
    }
    return { requestedModel: args[1], authMethod: parseDockerAuth(args[3]) };
}
export async function runCli(args, dependencies) {
    const stdout = dependencies.stdout ?? ((message) => process.stdout.write(message));
    const stderr = dependencies.stderr ?? ((message) => process.stderr.write(message));
    if (args.length === 0 || (args.length === 1 && (args[0] === '--help' || args[0] === '-h'))) {
        stdout(helpText);
        return 0;
    }
    try {
        if (args.length === 1 && args[0] === '--version') {
            stdout(version + '\n');
            return 0;
        }
        if (args[0] === 'ui')
            return await serveUi(args.slice(1), dependencies, stdout);
        if (args[0] === 'run' && args[1] === 'cart-zero-baseline') {
            const command = await runCartZeroBaselineCommand(args.slice(2), dependencies);
            stdout(`${command.terminalMessage}\n`);
            return command.exitCode;
        }
        if (args[0] === 'preflight' && args[1] === 'cart-zero-baseline') {
            const { requestedModel, authMethod } = parsePreflight(args.slice(2));
            const preflight = dependencies.backendProbe
                ? await dependencies.backendProbe()
                : probeLiveBackend(dependencies.projectRoot, undefined, authMethod);
            stdout(`${JSON.stringify({ requestedModel, ...preflight }, null, 2)}\n`);
            return preflight.verified ? 0 : 3;
        }
        if (args[0] === 'verify' && args[1] === 'cart-zero-runner' && args.length === 2) {
            const verification = await verifyCartZeroRunner(dependencies.projectRoot, {
                runsDirectory: dependencies.runsDirectory,
                backendProbe: dependencies.backendProbe,
                liveAdapter: dependencies.liveAdapter,
            });
            stdout(`${JSON.stringify(verification, null, 2)}\n`);
            return verification.verificationPassed ? 0 : 1;
        }
        if (['tasks', 'init', 'demo', 'doctor', 'login', 'run', 'results', 'report', 'replay'].includes(args[0])) {
            return await lifecycle(args, dependencies, stdout, stderr);
        }
        stderr(`Unknown command: ${args[0]}\nRun with --help for usage.\n`);
        return 2;
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (args.includes('--json'))
            stdout(JSON.stringify({ error: message }) + '\n');
        else
            stderr(message + '\nRun skillbench --help for usage.\n');
        return 2;
    }
}
async function main() {
    const controller = new AbortController();
    const onInterrupt = () => controller.abort(new Error('SIGINT'));
    process.once('SIGINT', onInterrupt);
    const single = process.argv[3] === 'cart-zero-baseline' || process.argv[2] === 'verify';
    const projectRoot = single ? packageRoot : resolve(process.cwd());
    const exitCode = await runCli(process.argv.slice(2), {
        projectRoot,
        runsDirectory: join(process.cwd(), '.skillbench', 'runs'),
        externalSignal: controller.signal,
    });
    process.removeListener('SIGINT', onInterrupt);
    process.exitCode = exitCode;
}
const invokedPath = process.argv[1] ? realpathSync(process.argv[1]) : null;
if (invokedPath && fileURLToPath(import.meta.url).toLowerCase() === invokedPath.toLowerCase()) {
    void main().catch((error) => {
        process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
        process.exitCode = 3;
    });
}
