import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodexProcessAdapter } from './codex-process-adapter.js';
import { credentialSources, parseAuthMethod, parseDockerAuth, probeLiveBackend, restoreWorkspace, runIsolatedCheck, supportedCodexVersion, WorkspaceReplacementError } from './live-runtime.js';
import { AgentStartupFailure } from './runner.js';
import { cartZeroTask } from './task.js';
const assets = fileURLToPath(new URL('../../examples/cart-zero/', import.meta.url));
const runtimeScript = join(assets, 'runtime/wsl-native.py');
const profile = 'skillbench-wsl-native-v1';
const wsl = ['--distribution', 'Ubuntu', '--exec'];
const signInCommand = 'npm run dev -- login --backend wsl-native --auth chatgpt';
const chatgptSessions = new WeakMap();
export function parseLiveBackend(value = 'docker') {
    if (value === 'docker' || value === 'wsl-native')
        return value;
    throw new Error('Choose --backend docker or --backend wsl-native.');
}
export function authForBackend(backend, value) {
    return backend === 'wsl-native' ? parseAuthMethod(value) : parseDockerAuth(value);
}
function authInput(method) {
    return method === 'chatgpt' ? { method } : { method, credential: process.env[credentialSources[method]]?.trim() };
}
function wslPath(input) {
    const path = resolve(input).replaceAll('\\', '/');
    if (!/^[a-z]:\//i.test(path))
        throw new Error('Native WSL inputs must be on a local Windows drive.');
    return '/mnt/' + path[0].toLowerCase() + path.slice(2);
}
export function validateWslBundle(directory) {
    const missing = ['codex-linux', 'codex-code-mode-host', 'bundled-bwrap', 'bundled-rg', 'distribution.json']
        .filter(name => !existsSync(join(directory, name)));
    if (missing.length) {
        throw new Error('SKILLBENCH_WSL_CODEX_DIR is missing ' + missing.join(', ') +
            '. Extract the pinned Linux 0.177.1 bundle from the runner image as documented in docs/live-baseline.md.');
    }
}
function bundlePath() {
    if (process.platform !== 'win32')
        throw new Error('The wsl-native backend requires Windows and the Ubuntu WSL2 distribution.');
    const bundle = process.env.SKILLBENCH_WSL_CODEX_DIR;
    if (!bundle)
        throw new Error('Set SKILLBENCH_WSL_CODEX_DIR to the pinned Linux 0.177.1 bundle directory. See docs/live-baseline.md.');
    validateWslBundle(bundle);
    return wslPath(bundle);
}
function wslEnvironment() {
    const allowed = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'WINDIR', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP'];
    return Object.fromEntries(allowed.map(name => [name, process.env[name]]).filter(([, value]) => value !== undefined));
}
function unitName() {
    return 'skillbench-wsl-' + randomUUID() + '.service';
}
function command(unit, bundle, verb) {
    return [
        ...wsl, '/usr/bin/systemd-run', '--user', '--quiet', '--wait', '--pipe', '--collect', '--unit=' + unit,
        '-p', 'MemoryMax=1G', '-p', 'MemorySwapMax=0', '-p', 'TasksMax=128', '-p', 'CPUQuota=200%',
        '-p', 'NoNewPrivileges=yes', '-p', 'PrivateUsers=yes', '-p', 'KillMode=control-group',
        '-p', 'TemporaryFileSystem=/dev/shm:rw,nosuid,nodev,size=32M,mode=1777',
        '-p', 'TimeoutStopSec=3', '-p', 'RuntimeMaxSec=' + (verb === 'run' ? 3660 : verb === 'sign-in' ? 900 : 210),
        '/usr/bin/env', '-i', 'PATH=/usr/bin:/bin', '/usr/bin/python3', '-I', wslPath(runtimeScript), verb, bundle,
    ];
}
export async function signInWsl(signal) {
    const unit = unitName();
    const args = command(unit, bundlePath(), 'sign-in');
    if (signal?.aborted)
        return 130;
    const child = spawn('wsl.exe', args, { env: wslEnvironment(), stdio: 'inherit' });
    const stop = () => { void terminate(unit); };
    signal?.addEventListener('abort', stop, { once: true });
    try {
        return await new Promise((resolve, reject) => {
            child.once('error', reject);
            child.once('close', code => resolve(signal?.aborted ? 130 : code === 0 ? 0 : 3));
        });
    }
    finally {
        signal?.removeEventListener('abort', stop);
    }
}
function terminate(unit) {
    return new Promise(resolve => {
        const child = spawn('wsl.exe', [...wsl, '/usr/bin/timeout', '6s', '/usr/bin/systemctl', '--user', 'stop', unit], { env: wslEnvironment(), windowsHide: true, stdio: 'ignore', timeout: 7000 });
        child.once('error', () => resolve());
        child.once('close', () => resolve());
    });
}
function inspect(bundle, verb, payload) {
    const id = unitName();
    const args = command(id, bundle, verb);
    const result = spawnSync('wsl.exe', args, {
        env: wslEnvironment(), input: JSON.stringify(payload) + '\n', encoding: 'utf8', windowsHide: true,
        timeout: 240000, maxBuffer: 1024 * 1024,
    });
    if (result.error) {
        spawnSync('wsl.exe', [...wsl, '/usr/bin/timeout', '6s', '/usr/bin/systemctl', '--user', 'stop', id], { env: wslEnvironment(), windowsHide: true, stdio: 'ignore', timeout: 7000 });
    }
    return { ...result, argv: ['wsl.exe', ...args] };
}
export function probeWslBackend(output, method, mode) {
    const result = probeLiveBackend(assets, undefined, undefined, 'grader');
    const source = method === 'chatgpt' ? 'wsl-codex-session' : credentialSources[method];
    const auth = {
        method, source, credentialPresent: null, evaluated: false, status: 'not_checked',
        ...(method === 'chatgpt' ? { loginDetected: null, serverValidation: 'not_checked' } : {}),
    };
    result.authentication = auth;
    if (result.blockers.length)
        return result;
    result.checksNotRun = ['native sandbox and paired canaries', 'native authentication'];
    const blocked = (message) => ({ ...result, firstFailure: message, blockers: [message] });
    try {
        const bundle = bundlePath();
        mkdirSync(output, { recursive: true, mode: 0o700 });
        const probe = inspect(bundle, 'probe', {
            fixture: wslPath(join(assets, 'fixture')),
            skill: wslPath(resolve(assets, '../skills/boundary-testing')),
            grader: wslPath(join(assets, 'grader/check.mjs')),
            reference: wslPath(join(assets, 'reference/src/cart.js')),
            personal: wslPath(resolve(assets, '../../.agents/skills/execute-issue/SKILL.md')),
            output: wslPath(output), prompt: cartZeroTask.prompt, graderSmoke: mode === 'compatibility',
        });
        result.namespace = { status: probe.status === 0 ? 'passed' : 'failed',
            argv: probe.argv,
            exitCode: probe.status, stderr: probe.status === 0 ? null
                : [probe.error?.message, probe.stderr?.trim().slice(-1100)].filter(Boolean).join('\n') || null };
        result.checksNotRun = ['native authentication'];
        if (probe.status !== 0)
            return blocked('Native WSL isolation failed. ' + (result.namespace.stderr ?? 'No successful canary result.'));
        const native = JSON.parse(probe.stdout);
        if (native.version !== 'codex-cli ' + supportedCodexVersion || !/^[a-f0-9]{64}$/.test(native.identity?.id ?? '') ||
            native.arms?.length !== 2 || native.arms[0].arm !== 'baseline' || native.arms[1].arm !== 'treatment' ||
            native.arms.some(arm => Object.keys(arm.checks).length < 15 || Object.values(arm.checks).some(v => v !== true)) ||
            native.arms[0].fixtureSha256 !== native.arms[1].fixtureSha256 || native.arms[0].promptSha256 !== native.arms[1].promptSha256 ||
            native.arms[0].skillFiles.length !== 0 || native.arms[1].skillFiles.length !== 1) {
            return blocked('The native probe did not attest both isolated arms and their shared inputs.');
        }
        if (native.commandTool?.transport !== 'loopback-responses' || native.commandTool.workspaceMarkerVerified !== true ||
            native.commandTool.toolOutputVerified !== true || native.commandTool.modelCalls !== 0) {
            return blocked('The native probe did not verify the sandboxed Codex command tool.');
        }
        result.commandTool = native.commandTool;
        result.codexVersion = supportedCodexVersion;
        result.nativeRuntime = native.identity;
        const arms = native.arms.map(({ snapshot, ...arm }) => {
            if (mode === 'live')
                return arm;
            if (!Array.isArray(snapshot))
                throw new Error('The native smoke test did not export a candidate.');
            const directory = mkdtempSync(join(tmpdir(), 'skillbench-wsl-smoke-'));
            try {
                const workspace = join(directory, 'candidate');
                mkdirSync(workspace);
                restoreWorkspace(workspace, JSON.stringify(snapshot), 'sk-skillbench-synthetic-non-credential');
                const gradingSmoke = Object.fromEntries(cartZeroTask.checkIds.map(checkId => {
                    const check = runIsolatedCheck(workspace, checkId, result.runnerImage.imageId);
                    return [checkId, { classification: check.classification,
                            failureCodes: check.result?.failures.flatMap(failure => failure.failureCode ? [failure.failureCode] : []) ?? [] }];
                }));
                return { ...arm, gradingSmoke };
            }
            finally {
                rmSync(directory, { recursive: true, force: true });
            }
        });
        result.nativeArms = arms;
        if (mode === 'compatibility' && arms.some(({ gradingSmoke }) => cartZeroTask.checkIds.some(id => id === 'zero'
            ? gradingSmoke?.[id]?.classification !== 'assertion_failure' || !gradingSmoke[id].failureCodes.includes('line_disappeared')
            : gradingSmoke?.[id]?.classification !== 'passed'))) {
            return blocked('The independent Docker grader did not reproduce the known broken-fixture outcomes for both native canaries.');
        }
        result.isolation = { profile, status: 'verified', checks: native.arms[0].checks };
        if (mode === 'compatibility')
            return result;
        const selected = authInput(method);
        if (method !== 'chatgpt' && !selected.credential) {
            auth.credentialPresent = false;
            auth.status = 'unavailable';
            return blocked('Set ' + source + ' to an explicitly authorized dedicated credential.');
        }
        auth.evaluated = true;
        result.checksNotRun = [];
        const login = inspect(bundle, 'auth', { ...selected, runtimeId: native.identity.id });
        if (method === 'chatgpt') {
            auth.status = 'unavailable';
            if (login.status !== 0)
                return blocked('Could not check the WSL ChatGPT login. Close other SkillBench login or run commands and rerun doctor.');
            const state = JSON.parse(login.stdout);
            auth.loginDetected = state.detected === true;
            auth.credentialPresent = auth.loginDetected;
            if (!auth.loginDetected || !/^[a-f0-9]{32}$/.test(state.session ?? '')) {
                return blocked('No compatible ChatGPT login in the SkillBench WSL store. Sign in with `' + signInCommand +
                    '`. Recheck with `npm run dev -- doctor --backend wsl-native --auth chatgpt --model $model --json`.' +
                    ' Set $model to your plan model, then resume with `npm run dev -- run --live --backend wsl-native --auth chatgpt' +
                    ' --repeat 1 --model $model --skill examples/skills/boundary-testing`.');
            }
            auth.status = 'recognized';
            const ready = { ...result, verified: true };
            chatgptSessions.set(ready, state.session);
            return ready;
        }
        auth.credentialPresent = true;
        auth.status = login.status === 0 ? 'recognized' : 'unavailable';
        if (login.status !== 0)
            return blocked('Isolated WSL Codex login failed. Verify the selected credential and authentication service access.');
        return { ...result, verified: true };
    }
    catch (error) {
        return blocked(error instanceof Error ? error.message : 'Native WSL preflight could not run.');
    }
}
export class WslCodexAdapter {
    method;
    preflight;
    kind = 'codex';
    constructor(method, preflight) {
        this.method = method;
        this.preflight = preflight;
    }
    get simulated() { return this.method === 'offline-handoff'; }
    async run(input) {
        const selected = this.method === 'offline-handoff' ? { method: this.method, credential: undefined } : authInput(this.method);
        const runtimeId = this.preflight?.nativeRuntime?.id;
        const session = this.preflight && chatgptSessions.get(this.preflight);
        if ((!this.simulated && !(this.method === 'chatgpt' ? session : selected.credential)) || !input.model || !runtimeId) {
            throw new AgentStartupFailure('Native WSL preflight has not verified the selected authentication.');
        }
        const unit = unitName();
        const marker = 'SKILLBENCH_OUTPUT_' + randomUUID() + ':';
        let frame;
        const processAdapter = new CodexProcessAdapter({
            command: 'wsl.exe', args: command(unit, bundlePath(), 'run'), environment: wslEnvironment(),
            // The Windows launcher must not hold the directory that the export replaces.
            // Python assigns Codex its disposable workspace inside WSL.
            cwd: assets,
            chatgpt: this.method === 'chatgpt', simulated: this.simulated, redactValues: selected.credential ? [selected.credential] : [],
            terminate: () => terminate(unit), terminationGraceMs: 7500,
            onControlLine(line) {
                if (!line.startsWith(marker))
                    return false;
                if (frame !== undefined)
                    throw new Error('Multiple native candidate export frames.');
                frame = line.slice(marker.length);
                return true;
            },
        });
        try {
            const exit = await processAdapter.run({ ...input, prompt: JSON.stringify({
                    ...selected, session, runtimeId, model: input.model,
                    prompt: input.prompt, workspace: wslPath(input.workspacePath), marker,
                }) + '\n' });
            if (frame) {
                input.onExport?.();
                try {
                    return { ...exit, workspaceExport: restoreWorkspace(input.workspacePath, frame, selected.credential) };
                }
                catch (error) {
                    const detail = error instanceof Error ? error.message : 'Unknown workspace handoff failure.';
                    return { ...exit, workspaceExportError: 'Native candidate export failed. ' + detail,
                        workspaceExport: error instanceof WorkspaceReplacementError ? error.workspaceExport : undefined };
                }
            }
            else if (exit.terminationReason === 'normal') {
                return { ...exit, workspaceExportError: 'Native candidate export incomplete. No score is available.' };
            }
            return exit;
        }
        finally {
            if (!frame || input.signal.aborted)
                await terminate(unit);
        }
    }
}
