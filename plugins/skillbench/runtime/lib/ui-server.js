import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate as defer } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { defaults, exampleSkill, inside, loadSkill, packageRoot, readJson, validate } from './config.js';
const runIdPattern = /^pair-[a-z0-9-]{1,80}$/;
const safeId = (value) => typeof value === 'string' && runIdPattern.test(value);
const clean = (value) => value.replace(/\b(?:sk-|gh[pousr]_|github_pat_)[A-Za-z0-9_-]{16,}/g, '[redacted]')
    .replace(/(?:[A-Za-z]:[\\/]|\/(?:home|Users)\/)[^\s"'`]+/g, '[local path]');
function directories(root) {
    if (!existsSync(root) || !lstatSync(root).isDirectory())
        return [];
    const result = [];
    function visit(parent, depth) {
        for (const entry of readdirSync(parent, { withFileTypes: true })) {
            if (!entry.isDirectory() || !/^[a-zA-Z0-9_-]{1,120}$/.test(entry.name))
                continue;
            const directory = inside(root, join(parent, entry.name));
            if (safeId(entry.name)) {
                try {
                    const manifest = readJson(inside(directory, 'manifest.json'));
                    if (manifest.runId === entry.name && Array.isArray(manifest.completed))
                        result.push({ id: entry.name, directory, manifest });
                }
                catch { /* Ignore incomplete or unreadable manifests. */ }
            }
            else if (depth === 0)
                visit(directory, 1);
        }
    }
    visit(root, 0);
    return result;
}
function evidence(directory, manifest) {
    const attempts = manifest.completed.flatMap(path => {
        if (!/^pairs\/[1-9]\d?\/(baseline|treatment)$/.test(path))
            return [];
        try {
            const attempt = readJson(inside(directory, path + '/result.json'));
            if (attempt.relativeDirectory !== path)
                return [];
            const patchFile = inside(directory, path + '/changes.patch');
            const patch = existsSync(patchFile) ? readFileSync(patchFile, 'utf8') : '';
            return [{ arm: attempt.arm, pairId: attempt.pairId, status: attempt.status, score: attempt.candidateScore,
                    agent: attempt.agentExecution.status, termination: attempt.agentExecution.terminationReason,
                    grader: attempt.grader.status, skillAvailable: attempt.skillAvailable,
                    invocation: attempt.skillInvocationEvidence ? 'observed' : attempt.arm === 'baseline' ? 'not applicable' : 'unknown',
                    exportHash: attempt.workspaceExport?.treeSha256 ?? null,
                    frameHash: attempt.workspaceExport?.frameSha256 ?? null, promptHash: attempt.promptSha256,
                    sourceUnchanged: attempt.sourceTrees.fixtureUnchanged && attempt.sourceTrees.referenceUnchanged,
                    changedPaths: attempt.changedPaths.map(clean),
                    checks: attempt.grader.checks.map(check => ({ id: check.checkId, status: check.classification,
                        message: check.result?.message ? clean(check.result.message) : null,
                        evidence: Object.fromEntries(Object.entries(check.result?.evidence ?? {}).filter(([, v]) => v === null || typeof v === 'number' || typeof v === 'boolean')) })),
                    metrics: { agentWallMs: attempt.metrics.agentWallMs, inputTokens: attempt.metrics.inputTokens,
                        outputTokens: attempt.metrics.outputTokens },
                    patch: clean(patch.slice(0, 512_000)), patchTruncated: patch.length > 512_000 }];
        }
        catch {
            return [];
        }
    });
    const report = existsSync(inside(directory, 'report.json'))
        ? readJson(inside(directory, 'report.json')) : null;
    const comparison = report?.comparison;
    return { id: manifest.runId, name: clean(manifest.name), question: clean(manifest.question), simulated: manifest.simulated,
        model: clean(manifest.model), skill: clean(manifest.skillName), status: manifest.status, repetitions: manifest.repetitions,
        diagnostic: manifest.diagnostic ? clean(manifest.diagnostic) : null,
        comparison: comparison ? { eligiblePairs: comparison.eligiblePairs, excludedPairs: comparison.excludedPairs,
            differencePercentagePoints: comparison.differencePercentagePoints,
            exclusions: comparison.exclusions.map(e => ({ pairId: e.pairId, reasons: e.reasons.map(clean) })) } : null, attempts };
}
export function createUiServer(cwd, signal) {
    const root = join(cwd, '.skillbench', 'runs');
    const token = randomBytes(32).toString('hex');
    const requests = new Map();
    let readyModel = null;
    const workers = new Set();
    function worker(data) {
        const source = import.meta.url.endsWith('.ts');
        const instance = new Worker(new URL(source ? './ui-worker.ts' : './ui-worker.js', import.meta.url), {
            workerData: data, execArgv: source ? ['--import', 'tsx'] : [],
        });
        workers.add(instance);
        instance.once('exit', () => workers.delete(instance));
        return instance;
    }
    const abort = () => { for (const instance of workers)
        instance.postMessage('abort'); };
    signal?.addEventListener('abort', abort, { once: true });
    let active = null;
    const server = createServer((req, res) => {
        void handle(req, res).catch(() => {
            if (!res.headersSent)
                send(res, 400, { error: 'Request could not be completed.' });
            else
                res.end();
        });
    });
    function send(res, status, data) {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(data));
    }
    async function body(req) {
        let data = '';
        for await (const chunk of req) {
            data += String(chunk);
            if (data.length > 8192)
                throw new Error('Request too large');
        }
        const value = JSON.parse(data);
        if (!value || typeof value !== 'object' || Array.isArray(value))
            throw new Error('Invalid request');
        return value;
    }
    async function handle(req, res) {
        const address = server.address();
        if (!address || typeof address === 'string')
            return send(res, 503, {});
        const host = '127.0.0.1:' + address.port;
        const origin = 'http://' + host;
        if (req.headers.host !== host || req.headers['sec-fetch-site'] === 'cross-site')
            return send(res, 403, { error: 'Forbidden.' });
        res.setHeader('x-content-type-options', 'nosniff');
        res.setHeader('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
        res.setHeader('referrer-policy', 'no-referrer');
        const url = new URL(req.url ?? '/', origin);
        if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/ui.js' || url.pathname === '/ui.css' ||
            /^\/runs\/pair-[a-z0-9-]{1,80}$/.test(url.pathname))) {
            const file = url.pathname === '/ui.js' ? 'ui.js' : url.pathname === '/ui.css' ? 'ui.css' : 'index.html';
            const content = readFileSync(join(packageRoot, 'ui', file), 'utf8').replace('__CSRF_TOKEN__', token);
            res.writeHead(200, { 'content-type': file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html', 'cache-control': 'no-store' });
            return res.end(content);
        }
        if (req.method === 'GET' && url.pathname === '/api/runs') {
            const rows = directories(root).map(({ id, manifest }) => ({ id, name: clean(manifest.name), simulated: manifest.simulated,
                status: manifest.status, model: clean(manifest.model), createdAt: manifest.createdAt }))
                .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
            return send(res, 200, { rows, active });
        }
        if (req.method === 'GET' && url.pathname.startsWith('/api/runs/')) {
            const id = url.pathname.slice('/api/runs/'.length);
            if (!safeId(id))
                return send(res, 404, {});
            const matches = directories(root).filter(row => row.id === id);
            if (matches.length !== 1)
                return send(res, 404, {});
            const row = matches[0];
            return send(res, 200, { ...evidence(row.directory, row.manifest), progress: active?.id === id ? active : null });
        }
        if (req.method !== 'POST' || !['/api/doctor', '/api/start', '/api/skill'].includes(url.pathname))
            return send(res, 404, {});
        if (req.headers.origin !== origin || req.headers['x-skillbench-token'] !== token ||
            !req.headers['content-type']?.startsWith('application/json'))
            return send(res, 403, { error: 'Forbidden.' });
        const data = await body(req);
        const live = data.mode === 'live';
        if (data.mode !== 'live' && data.mode !== 'simulated')
            return send(res, 400, { error: 'Choose a run mode.' });
        if (live && url.pathname !== '/api/skill' &&
            (typeof data.model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(data.model))) {
            return send(res, 400, { error: 'Enter the model ID available to your account.' });
        }
        let skill;
        try {
            if (data.skill === 'bundled')
                skill = loadSkill(exampleSkill);
            else if (data.skill === 'local' && typeof data.path === 'string')
                skill = loadSkill(inside(cwd, data.path));
            else
                throw new Error();
        }
        catch {
            return send(res, 400, { error: 'Choose the bundled skill or a valid skill directory inside the current project.' });
        }
        if (url.pathname === '/api/skill') {
            return send(res, 200, { name: skill.name, content: clean(readFileSync(join(skill.path, 'SKILL.md'), 'utf8').slice(0, 65536)) });
        }
        if (url.pathname === '/api/doctor') {
            const result = await new Promise((resolve, reject) => {
                const instance = worker({ kind: 'doctor', cwd, model: data.model });
                instance.once('message', message => message.type === 'doctor' ? resolve(message.result) : reject(new Error('Doctor failed.')));
                instance.once('error', reject);
                instance.once('exit', code => { if (code !== 0)
                    reject(new Error('Doctor failed.')); });
            });
            readyModel = result.ready && typeof data.model === 'string' ? data.model : null;
            return send(res, 200, { ...result, blockers: result.blockers.map(clean) });
        }
        if (typeof data.requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(data.requestId))
            return send(res, 400, { error: 'Invalid request ID.' });
        if (requests.has(data.requestId))
            return send(res, 200, { requestId: data.requestId, duplicate: true });
        if (active && !active.done)
            return send(res, 409, { error: 'A run is already active.' });
        if (live && data.confirmLive !== true)
            return send(res, 400, { error: 'Confirm live usage before starting.' });
        if (live && readyModel !== data.model)
            return send(res, 409, { error: 'Run the live readiness check for this model before starting.' });
        const config = defaults();
        config.agent = { adapter: live ? 'codex' : 'simulated', model: live ? data.model : config.agent.model };
        if (data.skill === 'local')
            config.treatment.skills = [data.path];
        validate(config);
        active = { id: null, phase: 'preparing', arms: {}, done: false, error: false };
        if (live)
            readyModel = null;
        const state = active;
        requests.set(data.requestId, 'pending');
        send(res, 202, { requestId: data.requestId });
        void defer().then(() => {
            try {
                const instance = worker({ kind: 'run', cwd, output: root, config, skill });
                let finished = false;
                instance.on('message', message => {
                    if (message.type === 'finished')
                        finished = true;
                    if (message.type !== 'phase')
                        return;
                    const event = message.event;
                    state.id = event.runId;
                    requests.set(data.requestId, event.runId);
                    state.phase = event.phase;
                    if (event.arm)
                        state.arms[event.arm] = event.phase;
                });
                instance.once('error', error => { state.error = true; state.diagnostic = error instanceof Error ? clean(error.message) : 'Worker failed.'; });
                instance.once('exit', () => { state.done = true; if (!finished)
                    state.error = true; });
                if (signal?.aborted)
                    instance.postMessage('abort');
            }
            catch {
                state.error = true;
                state.done = true;
            }
        });
    }
    return server;
}
export async function serveUi(args, deps, stdout) {
    let port = 0;
    let open = true;
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--no-open')
            open = false;
        else if (args[i] === '--port' && /^\d+$/.test(args[i + 1] ?? '')) {
            port = Number(args[++i]);
            if (port > 65535)
                throw new Error('Port must be between 0 and 65535.');
        }
        else
            throw new Error('Use skillbench ui [--port N] [--no-open].');
    }
    const server = createUiServer(deps.projectRoot, deps.externalSignal);
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string')
        throw new Error('Could not bind local UI.');
    const url = 'http://127.0.0.1:' + address.port + '/';
    stdout('SkillBench UI ' + url + '\nPress Ctrl+C to stop.\n');
    if (open) {
        const command = process.platform === 'win32' ? ['rundll32.exe', 'url.dll,FileProtocolHandler', url]
            : process.platform === 'darwin' ? ['open', url] : ['xdg-open', url];
        execFile(command[0], command.slice(1), { windowsHide: true }, () => { });
    }
    await new Promise(resolve => {
        const stop = () => { server.close(() => resolve()); };
        if (deps.externalSignal?.aborted)
            stop();
        else
            deps.externalSignal?.addEventListener('abort', stop, { once: true });
    });
    return 0;
}
