import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, cpSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, writeFileSync, } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { runCheck } from '../../examples/cart-zero/grader/result-handler.mjs';
import { cartZeroTask } from './task.js';
const completionEventType = 'turn.completed';
const artifactNames = {
    prompt: 'prompt.txt',
    trace: 'trace.jsonl',
    stderr: 'stderr.log',
    finalMessage: 'final-message.txt',
    changedPaths: 'changed-paths.json',
    patch: 'changes.patch',
    checks: 'checks.json',
    result: 'result.json',
    manifest: 'manifest.json',
    inputFixture: 'inputs/fixture',
    workspace: 'candidate',
};
export class AgentStartupFailure extends Error {
    constructor(message) {
        super(message);
        this.name = 'AgentStartupFailure';
    }
}
function normalizedRelativePath(root, absolutePath) {
    return relative(root, absolutePath).split(sep).join('/');
}
function treeSnapshot(root, limit = 32 * 1024 * 1024) {
    if (!lstatSync(root).isDirectory())
        throw new Error('Expected a real directory: ' + root);
    let remaining = limit;
    const entries = new Map();
    const visit = (directory) => {
        const children = readdirSync(directory, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name));
        for (const child of children) {
            const absolutePath = join(directory, child.name);
            const path = normalizedRelativePath(root, absolutePath);
            if (entries.size >= 2048 || path.split('/').length > 24) {
                throw new Error('Tree exceeds the entry count or directory depth limit.');
            }
            const stats = lstatSync(absolutePath);
            if (stats.isDirectory()) {
                entries.set(path, { kind: 'directory' });
                visit(absolutePath);
            }
            else if (stats.isFile() && stats.nlink === 1) {
                remaining -= stats.size;
                if (remaining < 0)
                    throw new Error('Workspace exceeds the byte limit.');
                entries.set(path, {
                    kind: 'file',
                    sha256: createHash('sha256').update(readFileSync(absolutePath)).digest('hex'),
                });
            }
            else if (stats.isSymbolicLink()) {
                entries.set(path, {
                    kind: 'symlink',
                    target: readlinkSync(absolutePath),
                });
            }
            else {
                entries.set(path, { kind: 'special' });
            }
        }
    };
    visit(root);
    return entries;
}
function digestSnapshot(snapshot) {
    const hash = createHash('sha256');
    for (const [path, entry] of [...snapshot].sort(([left], [right]) => left.localeCompare(right))) {
        hash.update(path);
        hash.update('\0');
        hash.update(entry.kind);
        hash.update('\0');
        hash.update(entry.sha256 ?? entry.target ?? '');
        hash.update('\0');
    }
    return hash.digest('hex');
}
export function hashTree(root) {
    return digestSnapshot(treeSnapshot(root));
}
const renameDelay = new Int32Array(new SharedArrayBuffer(4));
export function replaceFileAtomic(temporaryPath, path) {
    for (let attempt = 0;; attempt++) {
        try {
            renameSync(temporaryPath, path);
            return;
        }
        catch (error) {
            const code = error.code;
            if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '') || attempt >= 20)
                throw error;
            Atomics.wait(renameDelay, 0, 0, 50);
        }
    }
}
export function writeJsonAtomic(path, value) {
    const temporaryPath = `${path}.${randomUUID()}.tmp`;
    writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    replaceFileAtomic(temporaryPath, path);
}
function createRunDirectory(projectRoot, configuredRunsDirectory) {
    const runsDirectory = resolve(configuredRunsDirectory ?? join(projectRoot, '.skillbench', 'runs'));
    mkdirSync(runsDirectory, { recursive: true });
    for (let attempt = 0; attempt < 5; attempt += 1) {
        const timestamp = new Date().toISOString().replaceAll(/[-:.]/g, '');
        const runId = `cart-zero-baseline-${timestamp}-${randomUUID().slice(0, 8)}`;
        const runDirectory = join(runsDirectory, runId);
        try {
            mkdirSync(runDirectory, { mode: 0o700 });
            return { runId, runDirectory };
        }
        catch (error) {
            if (error instanceof Error &&
                'code' in error &&
                error.code === 'EEXIST') {
                continue;
            }
            throw error;
        }
    }
    throw new Error('Could not allocate a unique run directory after five attempts.');
}
function lineList(contents) {
    const lines = contents.replaceAll('\r\n', '\n').split('\n');
    if (lines.at(-1) === '') {
        lines.pop();
    }
    return lines;
}
function unifiedFilePatch(path, before, after, beforeRoot, afterRoot) {
    const oldFile = before?.kind === 'file' ? join(beforeRoot, ...path.split('/')) : null;
    const newFile = after?.kind === 'file' ? join(afterRoot, ...path.split('/')) : null;
    if ((before && before.kind !== 'file') || (after && after.kind !== 'file')) {
        return `diff --git a/${path} b/${path}\nNon-regular filesystem change; inspect changed-paths.json.\n`;
    }
    const oldLines = oldFile ? lineList(readFileSync(oldFile, 'utf8')) : [];
    const newLines = newFile ? lineList(readFileSync(newFile, 'utf8')) : [];
    const oldPath = oldFile ? `a/${path}` : '/dev/null';
    const newPath = newFile ? `b/${path}` : '/dev/null';
    const oldStart = oldLines.length === 0 ? 0 : 1;
    const newStart = newLines.length === 0 ? 0 : 1;
    const hunk = `@@ -${oldStart},${oldLines.length} +${newStart},${newLines.length} @@`;
    const body = [
        ...oldLines.map((line) => `-${line}`),
        ...newLines.map((line) => `+${line}`),
    ];
    if (!oldFile && !newFile) {
        return '';
    }
    const headers = [`diff --git a/${path} b/${path}`];
    if (!oldFile && newFile) {
        headers.push('new file mode 100644');
    }
    else if (oldFile && !newFile) {
        headers.push('deleted file mode 100644');
    }
    return [
        ...headers,
        `--- ${oldPath}`,
        `+++ ${newPath}`,
        hunk,
        ...body,
        '',
    ].join('\n');
}
function changedPathsBetween(before, after) {
    const paths = new Set([...before.keys(), ...after.keys()]);
    return [...paths]
        .filter((path) => JSON.stringify(before.get(path)) !== JSON.stringify(after.get(path)))
        .sort();
}
function writePatch(changedPaths, before, after, initialWorkspace, candidateWorkspace) {
    return changedPaths
        .map((path) => unifiedFilePatch(path, before.get(path), after.get(path), initialWorkspace, candidateWorkspace))
        .join('');
}
function createBaseManifest(report, timeoutMs) {
    return {
        schemaVersion: 1,
        runId: report.runId,
        taskId: cartZeroTask.id,
        executionMode: report.executionMode,
        adapter: report.executionMode === 'test_adapter'
            ? { kind: 'test', scenario: report.scenario, simulated: true }
            : { kind: 'codex', simulated: report.simulated },
        status: 'running',
        createdAt: new Date().toISOString(),
        runtime: { node: process.version, platform: process.platform },
        requestedModel: report.requestedModel,
        effectiveSettings: null,
        simulated: report.simulated,
        timeoutMs,
        allowedOutputPaths: cartZeroTask.allowedOutputPaths,
        startingTreeSha256: report.startingTreeSha256,
        promptSha256: report.promptSha256,
        referenceSha256: report.referenceSha256,
        artifacts: report.artifacts,
    };
}
function writeArtifacts(report, manifest) {
    const artifactPath = (name) => join(report.runDirectory, artifactNames[name]);
    writeJsonAtomic(artifactPath('changedPaths'), {
        changedPaths: report.changedPaths,
        disallowedPaths: report.disallowedPaths,
        nonRegularPaths: report.nonRegularPaths,
        candidateFilePaths: report.candidateFilePaths,
    });
    writeFileSync(artifactPath('patch'), report.patch, 'utf8');
    writeJsonAtomic(artifactPath('checks'), report.grader.checks);
    writeJsonAtomic(artifactPath('result'), report);
    manifest.status = report.status;
    manifest.agentExecution = report.agentExecution;
    manifest.graderStatus = report.grader.status;
    manifest.candidateScore = report.candidateScore;
    manifest.taskSuccess = report.taskSuccess;
    manifest.finishedAt = new Date().toISOString();
    manifest.workspace = report.artifacts.workspace;
    writeJsonAtomic(artifactPath('manifest'), manifest);
}
function baseReport(runId, runDirectory, mode, scenario, startingTreeSha256, copiedTreeSha256, referenceSha256, promptSha256) {
    return {
        schemaVersion: 1,
        runId,
        runDirectory,
        executionMode: mode === 'test' ? 'test_adapter' : 'live',
        simulated: mode === 'test',
        scenario: scenario ?? null,
        status: 'incomplete',
        taskSuccess: null,
        candidateScore: null,
        message: 'Run did not reach a terminal result.',
        startingTreeSha256,
        copiedTreeSha256,
        promptSha256,
        referenceSha256,
        sourceTrees: {
            fixtureBeforeSha256: startingTreeSha256,
            fixtureAfterSha256: startingTreeSha256,
            fixtureUnchanged: true,
            referenceBeforeSha256: referenceSha256,
            referenceAfterSha256: referenceSha256,
            referenceUnchanged: true,
        },
        agentExecution: {
            status: 'not_started',
            terminationReason: 'runner_error',
            exitCode: null,
            processSignal: null,
            completionObserved: false,
            liveAttemptStarted: false,
            wallMs: null,
        },
        grader: { status: 'not_run', wallMs: null, checks: [] },
        changedPaths: [],
        candidateFilePaths: [],
        disallowedPaths: [],
        nonRegularPaths: [],
        patch: '',
        preflight: null,
        requestedModel: null,
        metrics: {
            agentWallMs: null,
            graderWallMs: null,
            toolCallCount: null,
            inputTokens: null,
            cachedInputTokens: null,
            outputTokens: null,
            missingReasons: {
                toolCallCount: mode === 'test'
                    ? 'The deterministic test adapter does not report tool telemetry.'
                    : 'Codex tool events were not observed.',
                inputTokens: 'Token telemetry is unavailable for this run.',
                cachedInputTokens: 'Cached token telemetry is unavailable for this run.',
                outputTokens: 'Token telemetry is unavailable for this run.',
            },
        },
        artifacts: artifactNames,
    };
}
function classifyNonRegularPaths(changedPaths, before, after) {
    return changedPaths.filter((path) => {
        const current = after.get(path);
        const initial = before.get(path);
        return (current !== undefined && current.kind !== 'file') || (initial !== undefined && initial.kind !== 'file');
    });
}
function disallowedPaths(changedPaths, nonRegularPaths) {
    const allowed = new Set(cartZeroTask.allowedOutputPaths);
    return changedPaths.filter((path) => !allowed.has(path) || nonRegularPaths.includes(path));
}
function candidateFilePaths(snapshot) {
    return [...snapshot]
        .filter(([, entry]) => entry.kind === 'file')
        .map(([path]) => path)
        .sort();
}
function ensureInitialArtifacts(report) {
    writeFileSync(join(report.runDirectory, artifactNames.prompt), cartZeroTask.prompt, 'utf8');
    writeFileSync(join(report.runDirectory, artifactNames.trace), '', 'utf8');
    writeFileSync(join(report.runDirectory, artifactNames.stderr), '', 'utf8');
    writeFileSync(join(report.runDirectory, artifactNames.finalMessage), '', 'utf8');
    writeFileSync(join(report.runDirectory, artifactNames.patch), '', 'utf8');
    writeFileSync(join(report.runDirectory, artifactNames.checks), '[]\n', 'utf8');
    writeJsonAtomic(join(report.runDirectory, artifactNames.changedPaths), {
        changedPaths: [],
        disallowedPaths: [],
        nonRegularPaths: [],
        candidateFilePaths: [],
    });
}
function appendEvent(tracePath, events, event, persistToTrace = true) {
    if (!event || typeof event.type !== 'string') {
        throw new Error('Agent adapter emitted an event without a string type.');
    }
    events.push(event);
    if (persistToTrace) {
        appendFileSync(tracePath, `${JSON.stringify(event)}\n`, 'utf8');
    }
}
function sourceIntegrity(fixtureRoot, referenceRoot, fixtureHash, referenceHash) {
    const fixtureAfter = hashTree(fixtureRoot);
    const referenceAfter = hashTree(referenceRoot);
    return {
        fixtureBeforeSha256: fixtureHash,
        fixtureAfterSha256: fixtureAfter,
        fixtureUnchanged: fixtureAfter === fixtureHash,
        referenceBeforeSha256: referenceHash,
        referenceAfterSha256: referenceAfter,
        referenceUnchanged: referenceAfter === referenceHash,
    };
}
function saveReport(report, manifest, before, initialWorkspace, workspace) {
    const after = treeSnapshot(workspace);
    report.changedPaths = changedPathsBetween(before, after);
    report.candidateFilePaths = candidateFilePaths(after);
    report.nonRegularPaths = classifyNonRegularPaths(report.changedPaths, before, after);
    report.disallowedPaths = disallowedPaths(report.changedPaths, report.nonRegularPaths);
    report.patch = writePatch(report.changedPaths, before, after, initialWorkspace, workspace);
    writeArtifacts(report, manifest);
    return report;
}
function setAgentFailure(report, terminationReason, message, startedAt, exitCode = null, processSignal = null, completionObserved = report.agentExecution.completionObserved) {
    const wallMs = Math.max(0, performance.now() - startedAt);
    report.agentExecution = {
        status: terminationReason === 'startup_failure'
            ? 'startup_failed'
            : terminationReason === 'timeout'
                ? 'timed_out'
                : terminationReason === 'interrupted'
                    ? 'interrupted'
                    : 'process_failed',
        terminationReason,
        exitCode,
        processSignal,
        completionObserved,
        liveAttemptStarted: report.agentExecution.liveAttemptStarted,
        wallMs,
    };
    report.metrics.agentWallMs = wallMs;
    report.message = message;
    if (terminationReason === 'timeout') {
        report.status = 'budget_failure';
        report.taskSuccess = false;
        report.candidateScore = false;
    }
    else if (terminationReason === 'interrupted') {
        report.status = 'incomplete';
    }
    else {
        report.status = 'infrastructure_error';
    }
}
async function executeAdapter(adapter, runId, workspacePath, tracePath, prompt, model, timeoutMs, externalSignal, imageId, artifactBytes, onExport) {
    const events = [];
    const startedAt = performance.now();
    const timeoutController = new AbortController();
    let requestedTermination = null;
    const onExternalAbort = () => {
        if (!requestedTermination) {
            requestedTermination = 'interrupted';
            timeoutController.abort(externalSignal?.reason);
        }
    };
    if (externalSignal?.aborted) {
        onExternalAbort();
    }
    else {
        externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
    }
    const timeout = setTimeout(() => {
        if (!requestedTermination) {
            requestedTermination = 'timeout';
            timeoutController.abort(new Error('Agent time limit exceeded.'));
        }
    }, timeoutMs);
    try {
        if (requestedTermination === 'interrupted') {
            return {
                exit: null,
                error: new Error('Run interrupted before adapter startup.'),
                terminationReason: 'interrupted',
                events,
                startedAt,
            };
        }
        const exit = await adapter.run({
            imageId,
            artifactBytes,
            runId,
            workspacePath,
            prompt,
            model,
            signal: timeoutController.signal,
            onExport,
            onEvent: (event, persistToTrace = true) => appendEvent(tracePath, events, event, persistToTrace),
            onTraceChunk: (chunk) => appendFileSync(tracePath, chunk),
            onStderrChunk: (chunk) => appendFileSync(join(dirname(tracePath), artifactNames.stderr), chunk, 'utf8'),
        });
        if (requestedTermination) {
            return {
                exit,
                error: timeoutController.signal.reason,
                terminationReason: requestedTermination,
                events,
                startedAt,
            };
        }
        return {
            exit,
            error: null,
            terminationReason: exit.terminationReason === 'normal'
                ? 'normal_exit'
                : exit.terminationReason,
            events,
            startedAt,
        };
    }
    catch (error) {
        if (requestedTermination) {
            return {
                exit: null,
                error,
                terminationReason: requestedTermination,
                events,
                startedAt,
            };
        }
        return {
            exit: null,
            error,
            terminationReason: error instanceof AgentStartupFailure ? 'startup_failure' : 'process_exit',
            events,
            startedAt,
        };
    }
    finally {
        clearTimeout(timeout);
        externalSignal?.removeEventListener('abort', onExternalAbort);
    }
}
export async function runCartZeroBaseline(options) {
    options.onPhase?.('preparing');
    const projectRoot = resolve(options.projectRoot);
    const fixtureRoot = join(projectRoot, 'examples', 'cart-zero', 'fixture');
    const referenceRoot = join(projectRoot, 'examples', 'cart-zero', 'reference');
    const { runId, runDirectory } = options.destination ?? createRunDirectory(projectRoot, options.runsDirectory);
    if (options.destination)
        mkdirSync(runDirectory, { mode: 0o700 });
    const workspace = join(runDirectory, artifactNames.workspace);
    const initialWorkspace = join(runDirectory, 'inputs', 'fixture');
    const timeoutMs = options.timeoutMs ?? cartZeroTask.timeoutMs;
    const isolatedGrading = options.mode === 'live' && (!options.adapter?.simulated || options.isolatedGradingInSimulation);
    const fixture = treeSnapshot(fixtureRoot);
    if ([...fixture.values()].some(entry => entry.kind !== 'file' && entry.kind !== 'directory')) {
        throw new Error('Fixture must contain only regular files and directories.');
    }
    const startingTreeSha256 = digestSnapshot(fixture);
    const referenceSha256 = hashTree(referenceRoot);
    const promptSha256 = createHash('sha256').update(cartZeroTask.prompt).digest('hex');
    mkdirSync(join(runDirectory, 'inputs'), { recursive: true });
    cpSync(fixtureRoot, initialWorkspace, { recursive: true, dereference: false });
    const copiedTreeSha256 = hashTree(initialWorkspace);
    if (options.skill) {
        const { name, path, hash } = options.skill;
        if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name))
            throw new Error('Invalid skill name.');
        const overlay = join(initialWorkspace, '.agents', 'skills', name);
        cpSync(path, overlay, { recursive: true, errorOnExist: true, force: false });
        if (hashTree(overlay) !== hash)
            throw new Error('Skill changed during preparation.');
    }
    // Compare edits against the complete arm input, excluding the initial skill overlay.
    const before = treeSnapshot(initialWorkspace);
    cpSync(initialWorkspace, workspace, { recursive: true, dereference: false });
    if (hashTree(workspace) !== digestSnapshot(before))
        throw new Error('Arm copy integrity check failed.');
    const report = baseReport(runId, runDirectory, options.mode, options.scenario, startingTreeSha256, copiedTreeSha256, referenceSha256, promptSha256);
    report.requestedModel = options.model ?? null;
    ensureInitialArtifacts(report);
    const manifest = createBaseManifest(report, timeoutMs);
    if (options.adapter?.simulated) {
        report.simulated = true;
        manifest.simulated = true;
        if (typeof manifest.adapter === 'object' && manifest.adapter !== null) {
            manifest.adapter.simulated = true;
        }
    }
    writeJsonAtomic(join(runDirectory, artifactNames.manifest), manifest);
    if (copiedTreeSha256 !== startingTreeSha256) {
        report.status = 'infrastructure_error';
        report.message = 'Disposable workspace hash did not match the fixture starting tree.';
        report.agentExecution.terminationReason = 'runner_error';
        report.sourceTrees = sourceIntegrity(fixtureRoot, referenceRoot, startingTreeSha256, referenceSha256);
        return saveReport(report, manifest, before, initialWorkspace, workspace);
    }
    if (options.mode === 'live') {
        let preflight;
        try {
            preflight = options.backendProbe
                ? await options.backendProbe()
                : {
                    verified: false,
                    nodeVersion: process.version,
                    codexVersion: null,
                    dockerServer: null,
                    blockers: ['No live backend preflight implementation was supplied.'],
                    checksNotRun: ['Docker engine', 'runner image', 'isolation canaries', 'container authentication'],
                };
        }
        catch (error) {
            preflight = {
                verified: false,
                nodeVersion: process.version,
                codexVersion: null,
                dockerServer: null,
                blockers: [
                    `Backend preflight failed: ${error instanceof Error ? error.message : String(error)}`,
                ],
            };
        }
        const blockers = [...preflight.blockers];
        report.preflight = preflight;
        manifest.preflight = preflight;
        writeJsonAtomic(join(runDirectory, 'preflight.json'), { verified: preflight.verified, probes: preflight });
        if (isolatedGrading && (!options.isolatedCheck || !preflight.runnerImage?.imageId)) {
            blockers.push('Live grading needs a verified image and isolated checker.');
        }
        if (!preflight.verified && blockers.length === 0) {
            blockers.push('Backend probe returned no verified isolation attestation.');
        }
        if (options.adapter?.kind !== 'codex') {
            blockers.push('The live run requires the Codex process adapter.');
        }
        if (!preflight.verified || blockers.length > 0) {
            report.status = 'blocked';
            report.message = blockers.join(' ');
            report.preflight = preflight;
            report.agentExecution = {
                status: 'not_started',
                terminationReason: 'preflight_blocked',
                exitCode: null,
                processSignal: null,
                completionObserved: false,
                liveAttemptStarted: false,
                wallMs: null,
            };
            report.sourceTrees = sourceIntegrity(fixtureRoot, referenceRoot, startingTreeSha256, referenceSha256);
            manifest.preflight = preflight;
            manifest.blockers = blockers;
            manifest.status = 'blocked';
            writeJsonAtomic(join(runDirectory, 'preflight.json'), { verified: false, blockers, probes: preflight });
            return saveReport(report, manifest, before, initialWorkspace, workspace);
        }
    }
    if (!options.adapter || (options.mode === 'test' && options.adapter.kind !== 'test')) {
        report.status = 'blocked';
        report.message =
            options.mode === 'test'
                ? 'Test adapter mode requires the deterministic test adapter; no agent was started.'
                : 'No agent adapter was supplied; no process was started.';
        report.agentExecution.terminationReason = 'preflight_blocked';
        report.sourceTrees = sourceIntegrity(fixtureRoot, referenceRoot, startingTreeSha256, referenceSha256);
        return saveReport(report, manifest, before, initialWorkspace, workspace);
    }
    report.simulated = options.adapter.simulated ?? report.executionMode === 'test_adapter';
    if (typeof manifest.adapter === 'object' && manifest.adapter !== null) {
        manifest.adapter.simulated = report.simulated;
    }
    report.agentExecution.liveAttemptStarted = options.mode === 'live' && !report.simulated;
    manifest.requestedModel = report.requestedModel;
    manifest.effectiveSettings = options.mode === 'live'
        ? {
            runtimeProfile: report.preflight?.isolation?.profile ?? null,
            imageId: report.preflight?.runnerImage?.imageId ?? null,
            nativeRuntime: report.preflight?.nativeRuntime,
            promptTransport: 'stdin',
            eventStream: 'jsonl',
            approvalPolicy: 'never',
            sandboxProfile: 'skillbench',
            model: report.requestedModel,
        }
        : { adapter: 'deterministic-test' };
    writeJsonAtomic(join(runDirectory, artifactNames.manifest), manifest);
    options.onPhase?.('executing');
    const execution = await executeAdapter(options.adapter, runId, workspace, join(runDirectory, artifactNames.trace), cartZeroTask.prompt, report.requestedModel, timeoutMs, options.externalSignal, report.preflight?.runnerImage?.imageId ?? undefined, options.artifactBytes, () => options.onPhase?.('exporting'));
    options.onPhase?.('exporting');
    report.reportedModel = execution.exit?.reportedModel ?? null;
    report.workspaceExport = execution.exit?.workspaceExport;
    report.truncated = execution.exit?.truncated ?? false;
    const agentWallMs = Math.max(0, performance.now() - execution.startedAt);
    report.metrics.agentWallMs = agentWallMs;
    report.agentExecution = {
        status: 'completed',
        terminationReason: execution.terminationReason,
        exitCode: execution.exit?.exitCode ?? null,
        processSignal: execution.exit?.processSignal ?? null,
        completionObserved: execution.events.some((event) => event.type === completionEventType),
        liveAttemptStarted: options.mode === 'live' && !report.simulated &&
            execution.terminationReason !== 'startup_failure' && execution.exit !== null,
        wallMs: agentWallMs,
    };
    if (execution.exit?.stderr &&
        execution.exit.stderr.length > 0 &&
        !execution.exit.stderrAlreadyStreamed) {
        appendFileSync(join(runDirectory, artifactNames.stderr), execution.exit.stderr, 'utf8');
    }
    if (execution.error) {
        const errorText = execution.error instanceof Error ? execution.error.message : String(execution.error);
        appendFileSync(join(runDirectory, artifactNames.stderr), `${errorText}\n`, 'utf8');
    }
    if (execution.exit?.finalMessage) {
        writeFileSync(join(runDirectory, artifactNames.finalMessage), execution.exit.finalMessage, 'utf8');
    }
    report.metrics.toolCallCount = execution.exit?.toolCallCount ?? null;
    report.metrics.inputTokens = execution.exit?.usage?.inputTokens ?? null;
    report.metrics.cachedInputTokens = execution.exit?.usage?.cachedInputTokens ?? null;
    report.metrics.outputTokens = execution.exit?.usage?.outputTokens ?? null;
    if (report.metrics.toolCallCount !== null) {
        delete report.metrics.missingReasons.toolCallCount;
    }
    if (report.metrics.inputTokens !== null) {
        delete report.metrics.missingReasons.inputTokens;
    }
    if (report.metrics.cachedInputTokens !== null) {
        delete report.metrics.missingReasons.cachedInputTokens;
    }
    if (report.metrics.outputTokens !== null) {
        delete report.metrics.missingReasons.outputTokens;
    }
    if (execution.terminationReason === 'incomplete_trace') {
        report.agentExecution.status = 'incomplete';
        report.agentExecution.terminationReason = 'incomplete_trace';
        report.status = 'incomplete';
        report.message = 'Agent output did not contain a complete recognized Codex turn; candidate was not graded.';
    }
    else if (execution.terminationReason !== 'normal_exit') {
        const terminationReason = execution.terminationReason;
        const detail = execution.error instanceof Error ? ` ${execution.error.message}` : '';
        setAgentFailure(report, terminationReason, terminationReason === 'timeout'
            ? `Agent exceeded the ${timeoutMs} ms limit.${detail}`
            : terminationReason === 'interrupted'
                ? `Agent run was interrupted.${detail}`
                : terminationReason === 'startup_failure'
                    ? `Agent process failed to start.${detail}`
                    : `Agent process exited unsuccessfully.${detail}`, execution.startedAt, execution.exit?.exitCode ?? null, execution.exit?.processSignal ?? null);
    }
    else if (execution.exit?.exitCode !== 0) {
        setAgentFailure(report, 'process_exit', `Agent exited with status ${String(execution.exit?.exitCode)}.`, execution.startedAt, execution.exit?.exitCode ?? null, execution.exit?.processSignal ?? null);
    }
    else if (!report.agentExecution.completionObserved) {
        report.agentExecution.status = 'incomplete';
        report.agentExecution.terminationReason = 'incomplete_trace';
        report.status = 'incomplete';
        report.message = 'Agent exited successfully without a recognized completion event; candidate was not graded.';
    }
    else {
        report.agentExecution.status = 'completed';
        report.agentExecution.terminationReason = 'normal_exit';
    }
    if (execution.exit?.diagnostic)
        report.message += ' ' + execution.exit.diagnostic;
    if (execution.exit?.workspaceExportError) {
        report.status = 'infrastructure_error';
        report.taskSuccess = report.candidateScore = null;
        report.message = execution.exit.workspaceExportError;
        report.sourceTrees = sourceIntegrity(fixtureRoot, referenceRoot, startingTreeSha256, referenceSha256);
        writeArtifacts(report, manifest);
        return report;
    }
    if (execution.terminationReason === 'timeout' && execution.exit?.providerFailure) {
        report.status = 'infrastructure_error';
        report.taskSuccess = null;
        report.candidateScore = null;
    }
    let afterAgent;
    try {
        afterAgent = treeSnapshot(workspace, options.artifactBytes);
    }
    catch (error) {
        report.truncated = true;
        if (report.agentExecution.status === 'completed') {
            report.status = 'task_failure';
            report.taskSuccess = report.candidateScore = false;
        }
        report.message += ' Output capture failed: ' + String(error);
        report.sourceTrees = sourceIntegrity(fixtureRoot, referenceRoot, startingTreeSha256, referenceSha256);
        writeArtifacts(report, manifest);
        return report;
    }
    if (report.workspaceExport && report.workspaceExport.treeSha256 !== digestSnapshot(afterAgent)) {
        report.status = 'infrastructure_error';
        report.taskSuccess = report.candidateScore = null;
        report.message = 'Installed workspace differs from the validated export. Candidate was not graded.';
        report.sourceTrees = sourceIntegrity(fixtureRoot, referenceRoot, startingTreeSha256, referenceSha256);
        writeArtifacts(report, manifest);
        return report;
    }
    report.changedPaths = changedPathsBetween(before, afterAgent);
    report.candidateFilePaths = candidateFilePaths(afterAgent);
    report.nonRegularPaths = classifyNonRegularPaths(report.changedPaths, before, afterAgent);
    report.disallowedPaths = disallowedPaths(report.changedPaths, report.nonRegularPaths);
    if (report.agentExecution.status === 'completed') {
        if (report.disallowedPaths.length > 0) {
            report.status = 'task_failure';
            report.taskSuccess = false;
            report.candidateScore = false;
            report.message = `Output contract failed before grading: ${report.disallowedPaths.join(', ')}.`;
        }
        else {
            options.onPhase?.('grading');
            await new Promise(resolve => setImmediate(resolve));
            const graderStartedAt = performance.now();
            report.grader.checks = cartZeroTask.checkIds.map((checkId) => {
                const checkStartedAt = performance.now();
                const check = isolatedGrading
                    ? options.isolatedCheck(workspace, checkId, report.preflight.runnerImage.imageId)
                    : runCheck(checkId, workspace);
                return { ...check, durationMs: performance.now() - checkStartedAt };
            });
            report.grader.wallMs = Math.max(0, performance.now() - graderStartedAt);
            report.metrics.graderWallMs = report.grader.wallMs;
            const graderFault = report.grader.checks.some((check) => check.classification === 'grader_fault');
            report.grader.status = graderFault ? 'fault' : 'completed';
            if (graderFault) {
                report.status = 'infrastructure_error';
                report.message = 'The independent grader did not produce valid results for every check.';
            }
            else {
                const allChecksPassed = report.grader.checks.every((check) => check.classification === 'passed');
                report.candidateScore = allChecksPassed;
                report.taskSuccess = allChecksPassed;
                report.status = allChecksPassed ? 'task_success' : 'task_failure';
                report.message = allChecksPassed
                    ? 'All required cart-zero checks passed.'
                    : 'One or more required cart-zero checks failed.';
            }
        }
    }
    report.sourceTrees = sourceIntegrity(fixtureRoot, referenceRoot, startingTreeSha256, referenceSha256);
    if (!report.sourceTrees.fixtureUnchanged || !report.sourceTrees.referenceUnchanged) {
        report.status = 'infrastructure_error';
        report.taskSuccess = null;
        report.candidateScore = null;
        report.message = 'The source fixture or reference tree changed during this run; score is unavailable.';
    }
    return saveReport(report, manifest, before, initialWorkspace, workspace);
}
