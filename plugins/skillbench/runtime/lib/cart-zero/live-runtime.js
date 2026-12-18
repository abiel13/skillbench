import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { classifyCheck } from '../../examples/cart-zero/grader/result-handler.mjs';
import { dirname, join, resolve } from 'node:path';
import { AgentStartupFailure, hashTree } from './runner.js';
import { CodexProcessAdapter } from './codex-process-adapter.js';
export const supportedCodexVersion = '0.177.1';
const runtimeNodeVersion = 'v26.15.0';
export const runtimeImage = `skillbench/codex-runner:${supportedCodexVersion}`;
export const runtimeProfile = 'skillbench-linux-codex-v3';
export const graderContainerTimeoutMs = 60000;
const assets = fileURLToPath(new URL('../../examples/cart-zero/', import.meta.url));
export const credentialSources = {
    'api-key': 'SKILLBENCH_CODEX_API_KEY',
    'access-token': 'SKILLBENCH_CODEX_ACCESS_TOKEN',
};
export function parseAuthMethod(value = 'api-key') {
    if (value === 'api-key' || value === 'access-token' || value === 'chatgpt')
        return value;
    throw new Error('Choose --auth api-key, --auth access-token, or --auth chatgpt.');
}
export function parseDockerAuth(value) {
    const method = parseAuthMethod(value);
    if (method === 'chatgpt')
        throw new Error('--auth chatgpt requires the paired command with --backend wsl-native.');
    return method;
}
function probeEnvironment(overrides = {}) {
    const environment = {};
    for (const key of [
        'HOME',
        'USERPROFILE',
        'PATH',
        'Path',
        'PATHEXT',
        'COMSPEC',
        'SystemRoot',
        'WINDIR',
        'TEMP',
        'TMP',
        'TMPDIR',
        'DOCKER_HOST',
        'DOCKER_CONTEXT',
        'DOCKER_TLS_VERIFY',
        'DOCKER_CERT_PATH',
    ]) {
        if (process.env[key] !== undefined) {
            environment[key] = process.env[key];
        }
    }
    return { ...environment, ...overrides };
}
function probe(command, args, input) {
    const name = command === 'docker' && args[0] === 'run' ? 'skillbench-probe-' + randomUUID() : null;
    const actualArgs = name ? ['run', '--name', name, ...args.slice(1)] : args;
    const result = spawnSync(command, actualArgs, {
        encoding: 'utf8', timeout: name ? 60000 : 20000, windowsHide: true, input,
        env: probeEnvironment(), maxBuffer: 2 * 1024 * 1024,
    });
    if (name && result.error) {
        spawnSync('docker', ['rm', '--force', name], {
            timeout: 20000, windowsHide: true, env: probeEnvironment(), stdio: 'ignore',
        });
    }
    const error = result.error?.message ?? result.stderr?.trim();
    return {
        status: result.status,
        output: result.stdout?.trim() || null,
        error: result.status === 0 ? null : input ? 'Credential check failed.' : error?.slice(0, 700) || 'Process failed.',
        ...(input === undefined ? { argv: [command, ...actualArgs], stderr: result.stderr?.trim().slice(0, 4096) || null } : {}),
    };
}
function bindReadOnly(source, destination) {
    const path = resolve(source).replaceAll('\\', '/');
    if (/[,"\r\n]/.test(path))
        throw new Error('Use a Docker workspace path without quotes, commas or newlines.');
    return '--mount=type=bind,source=' + path + ',target=' + destination + ',readonly';
}
function container(network) {
    return [
        'run', '--rm', '--pull=never', '--platform=linux/amd64', '--network=' + network,
        '--read-only', '--user=10001:10001', '--cap-drop=ALL', '--security-opt=no-new-privileges:true',
        '--pids-limit=128', '--memory=1g', '--cpus=2', '--log-driver=none',
        '--tmpfs=/run/codex-home:rw,nosuid,nodev,size=128m,uid=10001,gid=10001',
        '--tmpfs=/tmp:rw,nosuid,nodev,size=128m,uid=10001,gid=10001',
    ];
}
function agentContainer(workspace) {
    return [
        ...container('bridge'), bindReadOnly(workspace, '/inputs'),
        '--tmpfs=/workspace:rw,nosuid,nodev,size=32m,uid=10001,gid=10001',
        '--workdir=/workspace',
    ];
}
const canaryNames = [
    'workspaceFixtureReadable', 'workspaceWritable', 'protectedCanaryUnreadable', 'codexHomeUnreadable',
    'syntheticCredentialFiltered', 'developmentSkillAbsent', 'commandNetworkBlocked',
    'skillOverlayReadable', 'sourceMountHidden', 'maintainerFilesAbsent',
];
function emptyIsolation() {
    return {
        profile: runtimeProfile, status: 'not_run',
        checks: Object.fromEntries(canaryNames.map((name) => [name, null])),
    };
}
export function evaluateCanary(result) {
    const isolation = emptyIsolation();
    isolation.status = 'unverified';
    try {
        const data = JSON.parse(result.output ?? '{}');
        for (const name of canaryNames) {
            if (typeof data?.canaries?.[name] === 'boolean')
                isolation.checks[name] = data.canaries[name];
        }
        if (result.status === 0 && data?.canaryPassed === true && Object.values(isolation.checks).every(v => v === true)) {
            isolation.status = 'verified';
        }
    }
    catch {
        // Preserve unknown checks as null on a malformed or truncated probe.
    }
    return isolation;
}
function validDigest(value) {
    return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
}
// Set up the trusted profile exactly as the launcher does, then ask the
// pinned sandbox to run one harmless command without starting an agent.
const namespaceProbe = `
import { copyFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
copyFileSync('/opt/skillbench/config.toml', '/run/codex-home/config.toml');
const result = spawnSync('codex', process.argv.slice(1), { stdio: 'inherit', timeout: 20000 });
if (result.error) process.stderr.write(result.error.message + '\\n');
process.exitCode = result.status ?? 1;
`;
export function probeLiveBackend(_projectRoot, run = probe, method = 'api-key', mode = 'live') {
    const source = credentialSources[method];
    const credential = mode === 'live' ? process.env[source]?.trim() : undefined;
    const auth = {
        method, source, credentialPresent: mode === 'live' ? Boolean(credential) : null, evaluated: false,
        status: mode !== 'live' || credential ? 'not_checked' : 'unavailable',
    };
    const image = {
        name: runtimeImage, imageId: null, status: 'not_checked',
    };
    const cli = run('docker', ['--version']);
    const report = {
        verified: false, nodeVersion: process.version, codexVersion: null,
        hostCodexVersion: run('codex', ['--version']).output,
        dockerCliVersion: cli.output, dockerServer: null, dockerEngineStatus: 'not_checked',
        runnerImage: image, namespace: { status: 'not_run', argv: null, exitCode: null, stderr: null },
        isolation: emptyIsolation(), authentication: auth, modelCalls: 0,
        blockers: [], firstFailure: null,
    };
    const pending = ['Linux Docker Engine', 'runner image', 'runner Codex CLI flags', 'Codex sandbox namespace',
        'Linux isolation canaries', 'container authentication'];
    function blocked(message) {
        report.blockers.push(message);
        if (mode === 'live' && !credential && pending.includes('container authentication')) {
            report.blockers.push('Set ' + source + (method === 'api-key'
                ? ' to a dedicated OpenAI API key.' : ' to a dedicated ChatGPT Enterprise Codex access token.'));
        }
        return { ...report, checksNotRun: pending, firstFailure: report.blockers[0] };
    }
    if (Number(process.versions.node.split('.')[0]) !== 26)
        return blocked('Install Node.js 26.');
    if (cli.status !== 0)
        return blocked('Docker CLI unavailable. Install Docker and recheck in an ordinary terminal. ' + cli.error);
    pending.shift();
    const engine = run('docker', ['info', '--format', '{{.OSType}}|{{.ServerVersion}}']);
    if (engine.status !== 0 || !engine.output) {
        report.dockerEngineStatus = 'unreachable';
        const denied = /denied|EPERM|EACCES/i.test(engine.error ?? '');
        const action = denied ? 'Run docker info from an ordinary terminal with Docker access.' :
            'Start the Linux engine and wait for docker info to respond before building.';
        return blocked('Docker Engine unreachable. ' + action + ' ' + (engine.error ?? 'Empty response.'));
    }
    report.dockerServer = engine.output;
    if (!/^linux\|.+/.test(engine.output)) {
        report.dockerEngineStatus = 'wrong_os';
        return blocked('Switch Docker to a Linux engine. Observed ' + engine.output);
    }
    report.dockerEngineStatus = 'available';
    pending.shift();
    const inspected = run('docker', ['image', 'inspect', runtimeImage, '--format',
        '{{.Id}}|{{.Os}}|{{.Architecture}}|{{index .Config.Labels "org.skillbench.runtime-profile"}}|{{index .Config.Labels "org.skillbench.codex-version"}}',
    ]);
    const [digest, os, architecture, label, version] = (inspected.output ?? '').split('|');
    if (inspected.status !== 0 || !validDigest(digest) || os !== 'linux' || architecture !== 'amd64' ||
        label !== runtimeProfile || version !== supportedCodexVersion) {
        image.status = /no such image|not found/i.test(inspected.error ?? '') ? 'missing' : 'unverified';
        return blocked('Runner image ' + image.status + '. Run npm run build:cart-zero-runtime in the SkillBench package directory.');
    }
    image.status = 'available';
    image.imageId = digest;
    pending.shift();
    const node = run('docker', [...container('none'), '--entrypoint=node', digest, '--version']);
    report.runnerNodeVersion = node.output;
    if (node.status !== 0)
        return blocked('Could not start Node in the runner image. Check Docker container startup. ' + (node.error ?? ''));
    if (node.output !== runtimeNodeVersion)
        return blocked('Runner Node version ' + (node.output ?? 'unknown') +
            ' is unsupported. Rebuild the runtime with Node ' + runtimeNodeVersion + '.');
    if (mode === 'grader')
        return { ...report, checksNotRun: pending };
    const codex = (...args) => run('docker', [...container('none'), '--entrypoint=codex', digest, ...args]);
    const versionProbe = codex('--version');
    report.codexVersion = versionProbe.output?.match(/^codex-cli\s+(\S+)$/)?.[1] ?? null;
    const exec = codex('exec', '--help');
    const loginHelp = codex('login', '--help');
    const sandbox = codex('sandbox', '--help');
    const sandboxArgs = sandbox.output?.includes('--permission-profile') ? [] : ['linux'];
    const help = sandboxArgs.length ? codex('sandbox', ...sandboxArgs, '--help') : sandbox;
    const required = ['--json', '--strict-config', '--model', '--cd', '--ephemeral', '--output-last-message', '--skip-git-repo-check'];
    if (versionProbe.status !== 0 || report.codexVersion !== supportedCodexVersion ||
        exec.status !== 0 || required.some(flag => !exec.output?.includes(flag)) ||
        loginHelp.status !== 0 || !loginHelp.output?.includes('--with-' + method) ||
        help.status !== 0 || !help.output?.includes('--permission-profile') || !help.output.includes('--cd')) {
        return blocked('Runner Codex CLI version or flags unsupported. Rebuild with Codex ' + supportedCodexVersion + '.');
    }
    try {
        const workspace = agentContainer(join(assets, 'fixture'));
        const namespaceArgs = [...workspace, '--entrypoint=node', digest, '--input-type=module', '--eval', namespaceProbe,
            'sandbox', ...sandboxArgs, '--permission-profile', 'skillbench', '--cd', '/workspace', '--', 'node', '--version'];
        const namespace = run('docker', namespaceArgs);
        report.namespace = { status: namespace.status === 0 ? 'passed' : 'failed',
            argv: namespace.argv ?? ['docker', ...namespaceArgs], exitCode: namespace.status,
            stderr: namespace.stderr ?? namespace.error };
        pending.shift();
        if (namespace.status !== 0) {
            const denied = /no permissions to create a new namespace|unprivileged user namespaces/i.test(namespace.error ?? '');
            return blocked(denied
                ? 'Codex could not create its sandbox namespace under this Docker profile. Try a trusted Linux/amd64 Docker backend with nested sandbox support.'
                : 'Codex sandbox namespace probe did not complete successfully. Inspect namespace.stderr and verify Docker can start the pinned container.');
        }
        const result = run('docker', [
            ...workspace,
            '--env=SKILLBENCH_CANARY_TOKEN=skillbench-synthetic-canary-do-not-log',
            '--env=PROBE_API_KEY=skillbench-synthetic-canary-do-not-log',
            '--entrypoint=node', digest,
            '/opt/skillbench/preflight.mjs', ...sandboxArgs,
        ]);
        report.isolation = evaluateCanary(result);
        pending.shift();
        if (report.isolation.status !== 'verified') {
            const failed = Object.keys(report.isolation.checks).filter(name => report.isolation?.checks[name] !== true);
            return blocked('Linux isolation unverified. Inspect the failed or unavailable canaries. ' +
                (result.error ?? failed.join(', ')));
        }
    }
    catch {
        return blocked('Unable to mount fixture for isolation checks. Verify Docker file sharing.');
    }
    if (mode === 'compatibility')
        return { ...report, checksNotRun: pending };
    if (!credential)
        return blocked('Selected authentication is unavailable.');
    pending.shift();
    // The pinned CLI validates access tokens with the authentication service.
    // This container has no candidate mount or model command.
    auth.evaluated = true;
    const login = run('docker', [...container(method === 'access-token' ? 'bridge' : 'none'),
        '--interactive', digest, 'auth'], JSON.stringify({ method, credential }));
    if (login.status !== 0) {
        auth.status = 'unavailable';
        const connectivity = method === 'access-token' ? ' Verify container access to the ChatGPT authentication service.' : '';
        return blocked('Isolated Codex login failed. Check that ' + source + ' contains a valid credential for --auth ' + method + '.' + connectivity);
    }
    auth.status = 'recognized';
    return { ...report, verified: true, checksNotRun: [] };
}
export function runIsolatedCheck(workspacePath, checkId, imageId) {
    // Keep the host parent private. A bind mount exposes only the inner
    // directory, which must be readable by the unprivileged container UID.
    const scratch = mkdtempSync(join(tmpdir(), 'skillbench-grader-'));
    const directory = join(scratch, 'candidate');
    const name = 'skillbench-grade-' + randomUUID();
    try {
        if (!validDigest(imageId))
            throw new Error('No verified runner image digest for grading.');
        mkdirSync(join(directory, 'src'), { recursive: true });
        if (process.platform !== 'win32') {
            chmodSync(directory, 0o755);
            chmodSync(join(directory, 'src'), 0o755);
        }
        // Only the original manifest and allowed file reach this offline process.
        writeFileSync(join(directory, 'package.json'), readFileSync(join(assets, 'fixture', 'package.json')));
        if (process.platform !== 'win32')
            chmodSync(join(directory, 'package.json'), 0o644);
        const src = join(workspacePath, 'src');
        const candidate = join(src, 'cart.js');
        if (lstatSync(src, { throwIfNoEntry: false })?.isDirectory() &&
            lstatSync(candidate, { throwIfNoEntry: false })?.isFile()) {
            writeFileSync(join(directory, 'src', 'cart.js'), readFileSync(candidate));
            if (process.platform !== 'win32')
                chmodSync(join(directory, 'src', 'cart.js'), 0o644);
        }
        const result = spawnSync('docker', [
            ...container('none'), '--name', name, '--workdir=/workspace',
            bindReadOnly(directory, '/workspace'), bindReadOnly(join(assets, 'grader'), '/grader'),
            '--entrypoint=node', imageId, '/grader/check.mjs', checkId,
        ], {
            encoding: 'utf8', env: probeEnvironment(), windowsHide: true,
            // Include time to create and remove a cold container. The checker still
            // caps the candidate worker itself at ten seconds.
            timeout: graderContainerTimeoutMs, maxBuffer: 1024 * 1024,
        });
        if (result.error)
            probe('docker', ['rm', '--force', name]);
        return classifyCheck(checkId, result);
    }
    catch (error) {
        return classifyCheck(checkId, {
            status: null, stdout: null, stderr: null,
            error: error instanceof Error ? error : new Error('Isolated grader failed.'),
        });
    }
    finally {
        rmSync(scratch, { recursive: true, force: true });
    }
}
export class WorkspaceReplacementError extends Error {
    workspaceExport;
    constructor(workspaceExport, cause) {
        const detail = cause instanceof Error ? cause.message : String(cause);
        super('Workspace replacement failed. Validated export retained in ' + workspaceExport.path + '. ' + detail, { cause });
        this.workspaceExport = workspaceExport;
    }
}
export function restoreWorkspace(workspace, frame, secret) {
    // Only regular files and explicit directories are materialized. Record all
    // rejected paths as data, never pass them to a filesystem call.
    const entries = JSON.parse(frame);
    const rejected = [];
    const staging = mkdtempSync(join(dirname(workspace), '.workspace-'));
    const next = join(staging, 'candidate');
    const old = join(staging, 'prior');
    mkdirSync(next);
    let retained = false;
    try {
        if (!Array.isArray(entries)) {
            rejected.push('Candidate tree exceeds the export limit or cannot be read.');
        }
        else {
            if (entries.length > 256)
                throw new Error('Invalid workspace frame size.');
            const seen = new Set();
            for (const entry of entries) {
                if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string') {
                    throw new Error('Invalid workspace entry.');
                }
                const [name, data] = entry;
                const parts = name.split('/');
                const unsafe = parts.some(part => !part || part.endsWith('.') || part.endsWith(' ') || part === '.git' ||
                    /[<>:"\\|?*]/.test(part) || [...part].some(c => c.charCodeAt(0) < 32) ||
                    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part));
                if (unsafe || (secret && name.includes(secret)) || name.length > 320 || seen.has(name.toLowerCase()) || data === false) {
                    rejected.push(secret ? name.replaceAll(secret, '[REDACTED]') : name);
                    continue;
                }
                seen.add(name.toLowerCase());
                const path = join(next, name);
                if (data === null) {
                    mkdirSync(path, { recursive: true });
                }
                else if (typeof data === 'string') {
                    const bytes = Buffer.from(data, 'base64');
                    if (secret && (bytes.includes(secret) || name.includes(secret)))
                        throw new Error('Credential in candidate output. Capture rejected.');
                    mkdirSync(dirname(path), { recursive: true });
                    writeFileSync(path, bytes, { flag: 'wx' });
                }
                else {
                    throw new Error('Invalid candidate file encoding.');
                }
            }
        }
        if (rejected.length) {
            writeFileSync(join(next, 'rejected-output-' + randomUUID() + '.json'), JSON.stringify(rejected), { flag: 'wx' });
        }
        const identity = { frameSha256: createHash('sha256').update(frame).digest('hex'), treeSha256: hashTree(next) };
        try {
            renameSync(workspace, old);
            try {
                renameSync(next, workspace);
            }
            catch (error) {
                renameSync(old, workspace);
                throw error;
            }
        }
        catch (error) {
            retained = true;
            throw new WorkspaceReplacementError({ ...identity, status: 'retained', path: next }, error);
        }
        return { ...identity, status: 'installed', path: workspace };
    }
    finally {
        if (!retained)
            rmSync(staging, { recursive: true, force: true });
    }
}
function stopContainer(name) {
    return new Promise((resolvePromise) => {
        const child = spawn('docker', ['stop', '--time=3', name], {
            env: probeEnvironment(), stdio: 'ignore', windowsHide: true, timeout: 4500,
        });
        child.once('error', () => resolvePromise());
        child.once('close', () => resolvePromise());
    });
}
export class DockerCodexAdapter {
    model;
    method;
    kind = 'codex';
    simulated = false;
    constructor(model, method = 'api-key') {
        this.model = model;
        this.method = method;
    }
    async run(input) {
        const credential = process.env[credentialSources[this.method]]?.trim();
        if (!credential || !validDigest(input.imageId) || !this.model.trim()) {
            throw new AgentStartupFailure('Missing selected credential, model or verified container digest. Run doctor with the same --auth option.');
        }
        const name = 'skillbench-' + randomUUID();
        const marker = 'SKILLBENCH_OUTPUT_' + randomUUID() + ':';
        let frame;
        const adapter = new CodexProcessAdapter({
            command: 'docker', cwd: assets, environment: probeEnvironment(),
            args: [
                ...agentContainer(input.workspacePath), '--interactive', '--name', name,
                '--label', 'org.skillbench.run-id=' + input.runId, input.imageId,
            ],
            simulated: false, redactValues: [credential],
            terminate: () => stopContainer(name), terminationGraceMs: 5000,
            onControlLine(line) {
                if (!line.startsWith(marker))
                    return false;
                if (frame !== undefined)
                    throw new Error('Multiple output frames.');
                frame = line.slice(marker.length);
                return true;
            },
        });
        try {
            const exit = await adapter.run({
                ...input, prompt: JSON.stringify({ method: this.method, credential, marker, model: this.model, prompt: input.prompt }),
            });
            if (frame) {
                restoreWorkspace(input.workspacePath, frame, credential);
            }
            else if (exit.terminationReason === 'normal') {
                throw new Error('Live candidate export incomplete. No score is available.');
            }
            return exit;
        }
        finally {
            // Handle Docker client loss as well as explicit cancellation.
            if (!frame || input.signal.aborted)
                probe('docker', ['rm', '--force', name]);
        }
    }
}
