import { existsSync, mkdirSync, mkdtempSync, rmdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { parseDockerAuth, probeLiveBackend, supportedCodexVersion } from './cart-zero/live-runtime.js';
import { authForBackend, parseLiveBackend, probeWslBackend, signInWsl } from './cart-zero/wsl-native.js';
import { cartZeroTask } from './cart-zero/task.js';
import { configAt, defaults, exampleSkill, initialize, inside, loadSkill, packageRoot, taskIdentity, validate } from './config.js';
import { experiment, listRuns, regenerate, replayInputs, runPath } from './experiment.js';
const flags = {
    init: [], tasks: [], demo: ['output'], doctor: ['config', 'skill', 'model', 'output', 'repeat', 'auth', 'compatibility', 'backend'],
    login: ['auth', 'backend'], run: ['config', 'skill', 'repeat', 'model', 'live', 'output', 'auth', 'backend'],
    results: ['output'], report: ['output'], replay: ['output', 'live', 'allow-image-drift'],
};
function parse([command, ...args]) {
    const values = new Map();
    let positional;
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (!arg.startsWith('-') && !positional && ['init', 'report', 'replay', 'run', 'doctor'].includes(command)) {
            positional = arg;
            continue;
        }
        const key = arg.slice(2);
        if (!arg.startsWith('--') || (key !== 'json' && !flags[command].includes(key)) || values.has(key)) {
            throw new Error('Unexpected or duplicate argument ' + arg + '.');
        }
        const value = ['json', 'live', 'allow-image-drift', 'compatibility'].includes(key) ? 'true' : args[++i];
        if (!value || value.startsWith('-'))
            throw new Error('Supply a value for ' + arg + '.');
        values.set(key, value);
    }
    if (['run', 'doctor'].includes(command) && positional) {
        if (values.has('config'))
            throw new Error('Supply one configuration file.');
        values.set('config', positional);
    }
    if (['report', 'replay'].includes(command) && !positional)
        throw new Error('Supply a run ID from skillbench results.');
    return { command, positional, values };
}
function prepare(cwd, values, demo) {
    const file = resolve(cwd, values.get('config') ?? 'experiment.json');
    const configured = !demo && (values.has('config') || existsSync(file));
    const config = configured ? configAt(file) : defaults();
    const root = configured ? dirname(file) : cwd;
    if (demo)
        config.repetitions = 3;
    if (values.has('repeat'))
        config.repetitions = Number(values.get('repeat'));
    if (values.has('live'))
        config.agent.adapter = 'codex';
    if (values.has('model'))
        config.agent.model = values.get('model');
    if (values.has('output'))
        config.output = values.get('output');
    if (values.has('skill'))
        config.treatment.skills = [values.get('skill')];
    validate(config);
    const path = configured || values.has('skill') ? inside(root, config.treatment.skills[0]) : exampleSkill;
    const skill = loadSkill(path);
    const output = inside(root, config.output);
    if (output.startsWith(path + '/') || output.startsWith(path + '\\') || path === output) {
        throw new Error('Keep the skill separate from the results directory.');
    }
    return { config, skill, output, demo };
}
export function diagnose(cwd, values) {
    const backend = parseLiveBackend(values.get('backend'));
    const authMethod = authForBackend(backend, values.get('auth'));
    const compatibilityOnly = values.has('compatibility');
    const issues = [];
    const node = process.version;
    if (!node.startsWith('v26.'))
        issues.push('Switch to Node 26 with nvm use 26.');
    let plan;
    try {
        const { config, skill, output } = prepare(cwd, values, false);
        plan = { task: config.task, skill: skill.name, skillHash: skill.hash, model: config.agent.model,
            executions: 2 * config.repetitions, limits: config.limits, output };
        mkdirSync(output, { recursive: true, mode: 0o700 });
        rmdirSync(mkdtempSync(join(output, 'doctor-')));
    }
    catch (error) {
        issues.push(String(error) + ' Check experiment.json, the selected skill and write permissions, or use init in a new directory.');
    }
    try {
        taskIdentity();
    }
    catch (error) {
        issues.push('Reinstall the package to restore the bundled task. ' + String(error));
    }
    const mode = compatibilityOnly ? 'compatibility' : 'live';
    const live = backend === 'wsl-native' ? probeWslBackend(plan?.output ?? resolve(cwd, defaults().output), authMethod, mode)
        : probeLiveBackend(packageRoot, undefined, parseDockerAuth(authMethod), mode);
    const host = live.hostCodexVersion;
    const hostInfo = !host ? 'Host Codex not found. The pinned container supplies Codex.'
        : host.endsWith(' ' + supportedCodexVersion) ? host : host + ' differs from the container target ' + supportedCodexVersion;
    const offlineReady = issues.length === 0;
    const compatibilityReady = offlineReady && live.namespace?.status === 'passed' && live.isolation?.status === 'verified';
    return { node, platform: process.platform, backend, hostInfo, plan, offlineReady, issues, compatibilityOnly, compatibilityReady,
        liveReady: offlineReady && live.verified, live };
}
export async function lifecycle(args, deps, stdout, stderr) {
    const { command, positional, values } = parse(args);
    const cwd = deps.projectRoot;
    const json = values.has('json');
    const print = (data, summary, code = 0) => {
        stdout((json ? JSON.stringify(data, null, 2) : stripVTControlCharacters(summary)) + '\n');
        return code;
    };
    if (command === 'tasks')
        return print([cartZeroTask], 'cart-zero · Repair cart quantity updates · zero, positive, invalid, neighbors');
    if (command === 'login') {
        if (json || values.get('backend') !== 'wsl-native' || values.get('auth') !== 'chatgpt') {
            throw new Error('Use skillbench login --backend wsl-native --auth chatgpt in an interactive terminal.');
        }
        return signInWsl(deps.externalSignal);
    }
    if (command === 'init') {
        const root = initialize(resolve(cwd, positional ?? '.'));
        return print({ root }, 'Initialized ' + root + '\nFrom that directory run skillbench run for a simulated pair, then skillbench doctor for live readiness.');
    }
    if (command === 'doctor') {
        const result = diagnose(cwd, values);
        const { plan, live, offlineReady, liveReady, compatibilityOnly, compatibilityReady } = result;
        const ready = compatibilityOnly ? compatibilityReady : liveReady;
        return print(result, [
            'Node ' + result.node + ' · ' + result.platform + ' · ' + result.hostInfo,
            'Offline ' + (offlineReady ? 'ready' : 'blocked') + ' · Compatibility ' + (compatibilityReady ? 'ready' : 'blocked') +
                (compatibilityOnly ? '' : ' · Live ' + (liveReady ? 'ready' : 'blocked')),
            ...result.issues,
            ...(plan ? [plan.task + ' · ' + plan.skill + ' · ' + plan.executions + ' executions · ' + plan.model +
                    ' · ' + plan.limits.agentSeconds + 's per arm · ' + plan.limits.artifactMiB + ' MiB', plan.output] : []),
            'Live prerequisites · Docker ' + live.dockerEngineStatus + ' · image ' + live.runnerImage?.status +
                ' · sandbox namespace ' + live.namespace?.status + ' · isolation ' + live.isolation?.status +
                ' · authentication ' + (live.authentication?.evaluated ? live.authentication.status : 'not evaluated'),
            ...(live.namespace?.status === 'failed' && live.namespace.stderr ? [live.namespace.stderr] : []),
            ...live.blockers, ...(live.checksNotRun?.length ? ['Skipped ' + live.checksNotRun.join(', ')] : []),
            ...(live.authentication?.method === 'chatgpt' && live.authentication.evaluated
                ? ['Local login status cannot confirm server access, token validity, model availability, or plan quota.'] : []),
            'No model calls. Add --json for probe details.',
        ].join('\n'), !offlineReady ? 2 : ready ? 0 : 3);
    }
    const store = values.get('output') ?? defaults().output;
    validate({ ...defaults(), output: store });
    const output = inside(cwd, store);
    if (command === 'results') {
        const rows = listRuns(output);
        return print(rows, rows.map(row => [row.runId, row.simulated === null ? '?' : row.simulated ? 'SIMULATED' : 'LIVE', row.status, row.name].join(' · ')).join('\n') || 'No paired runs yet. Try skillbench demo.');
    }
    if (command === 'report') {
        const report = regenerate(runPath(output, positional));
        return print(report, report.terminal + '\nReports in ' + report.directory);
    }
    const backend = parseLiveBackend(values.get('backend'));
    const authMethod = authForBackend(backend, values.get('auth'));
    if (command === 'run' && authMethod === 'chatgpt' && !values.has('model')) {
        throw new Error('Select your ChatGPT plan model explicitly with --model.');
    }
    const inputs = command === 'replay'
        ? { ...replayInputs(runPath(output, positional), values.has('live'), values.has('allow-image-drift')), output }
        : { ...prepare(cwd, values, command === 'demo'), authMethod, backend };
    if (inputs.config.agent.adapter === 'simulated' && (values.has('model') || values.has('auth') || values.has('backend'))) {
        throw new Error('Use --live to select a Codex model, authentication method, or backend.');
    }
    const { report, exitCode } = await experiment({
        ...inputs, signal: deps.externalSignal, probe: deps.backendProbe,
        progress: text => { if (!json)
            stderr(stripVTControlCharacters(text) + '\n'); },
    });
    return print(report, report.terminal + '\nReports in ' + report.directory + '\nOpen report.html or report.md, or inspect report.json.', exitCode);
}
