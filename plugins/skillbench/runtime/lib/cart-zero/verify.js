import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCartZeroBaselineCommand, } from './command.js';
import { hashTree } from './runner.js';
function readReport(report) {
    return JSON.parse(readFileSync(join(report.runDirectory, report.artifacts.result), 'utf8'));
}
function summarize(report, exitCode) {
    const savedReport = readReport(report);
    const patchPath = join(savedReport.runDirectory, savedReport.artifacts.patch);
    const artifactPaths = [
        savedReport.artifacts.prompt,
        savedReport.artifacts.trace,
        savedReport.artifacts.stderr,
        savedReport.artifacts.finalMessage,
        savedReport.artifacts.changedPaths,
        savedReport.artifacts.patch,
        savedReport.artifacts.checks,
        savedReport.artifacts.result,
        savedReport.artifacts.manifest,
        savedReport.artifacts.workspace,
        'inputs/fixture',
    ];
    return {
        scenario: savedReport.scenario ?? 'blocked-live',
        exitCode,
        runId: savedReport.runId,
        runDirectory: savedReport.runDirectory,
        resultPath: join(savedReport.runDirectory, savedReport.artifacts.result),
        executionMode: savedReport.executionMode,
        status: savedReport.status,
        candidateScore: savedReport.candidateScore,
        startingTreeSha256: savedReport.startingTreeSha256,
        copiedTreeSha256: savedReport.copiedTreeSha256,
        promptSha256: savedReport.promptSha256,
        terminationReason: savedReport.agentExecution.terminationReason,
        agentStatus: savedReport.agentExecution.status,
        liveAttemptStarted: savedReport.agentExecution.liveAttemptStarted,
        graderStatus: savedReport.grader.status,
        graderChecks: savedReport.grader.checks.map((check) => ({
            checkId: check.checkId,
            classification: check.classification,
            failureCodes: check.result?.failures.flatMap((failure) => failure.failureCode ? [failure.failureCode] : []) ?? [],
        })),
        changedPaths: savedReport.changedPaths,
        disallowedPaths: savedReport.disallowedPaths,
        patchBytes: readFileSync(patchPath).byteLength,
        candidateFilePaths: savedReport.candidateFilePaths,
        artifactsPresent: artifactPaths.every((path) => existsSync(join(savedReport.runDirectory, path))),
    };
}
function checksMatch(summary, expected) {
    return (summary.graderChecks.length === Object.keys(expected).length &&
        summary.graderChecks.every((check) => expected[check.checkId] === check.classification));
}
export async function verifyCartZeroRunner(projectRoot, options = {}) {
    const fixtureRoot = join(projectRoot, 'examples', 'cart-zero', 'fixture');
    const referenceRoot = join(projectRoot, 'examples', 'cart-zero', 'reference');
    const fixtureBefore = hashTree(fixtureRoot);
    const referenceBefore = hashTree(referenceRoot);
    const commandDependencies = {
        projectRoot,
        runsDirectory: options.runsDirectory,
    };
    const cases = [
        { scenario: 'no-edit', args: ['--adapter', 'test', '--scenario', 'no-edit'] },
        { scenario: 'correct-edit', args: ['--adapter', 'test', '--scenario', 'correct-edit'] },
        { scenario: 'disallowed-edit', args: ['--adapter', 'test', '--scenario', 'disallowed-edit'] },
        {
            scenario: 'startup-failure',
            args: ['--adapter', 'test', '--scenario', 'startup-failure'],
        },
        { scenario: 'timeout', args: ['--adapter', 'test', '--scenario', 'timeout', '--timeout-ms', '40'] },
        { scenario: 'interrupted', args: ['--adapter', 'test', '--scenario', 'interrupted'] },
        {
            scenario: 'incomplete-trace',
            args: ['--adapter', 'test', '--scenario', 'incomplete-trace'],
        },
    ];
    const summaries = [];
    for (const testCase of cases) {
        const externalController = testCase.scenario === 'interrupted' ? new AbortController() : null;
        const interruptTimer = externalController
            ? setTimeout(() => externalController.abort(new Error('Deterministic interruption scenario.')), 250)
            : null;
        try {
            const command = await runCartZeroBaselineCommand(testCase.args, {
                ...commandDependencies,
                externalSignal: externalController?.signal,
            });
            summaries.push(summarize(command.report, command.exitCode));
        }
        finally {
            if (interruptTimer) {
                clearTimeout(interruptTimer);
            }
        }
    }
    let liveAdapterCalls = 0;
    const delegatedLiveAdapter = options.liveAdapter;
    const liveAdapter = {
        simulated: true,
        kind: delegatedLiveAdapter?.kind ?? 'codex',
        async run(input) {
            liveAdapterCalls += 1;
            if (delegatedLiveAdapter) {
                return delegatedLiveAdapter.run(input);
            }
            return { exitCode: 0, terminationReason: 'normal', finalMessage: 'Unexpected live adapter call.' };
        },
    };
    const blockedCommand = await runCartZeroBaselineCommand(['--adapter', 'codex', '--model', 'offline-verification-model'], {
        ...commandDependencies,
        backendProbe: options.backendProbe ??
            (() => ({
                verified: false,
                nodeVersion: process.version,
                codexVersion: null,
                dockerServer: null,
                blockers: ['No verified live backend is available for this offline check.'],
                modelCalls: 0,
                checksNotRun: ['runner image', 'Linux isolation canaries', 'container authentication'],
            })),
        liveAdapter,
    });
    const blockedLive = {
        ...summarize(blockedCommand.report, blockedCommand.exitCode),
        liveAdapterCalls,
    };
    const fixtureAfter = hashTree(fixtureRoot);
    const referenceAfter = hashTree(referenceRoot);
    const byScenario = Object.fromEntries(summaries.map((summary) => [summary.scenario, summary]));
    const noEdit = byScenario['no-edit'];
    const correctEdit = byScenario['correct-edit'];
    const disallowed = byScenario['disallowed-edit'];
    const startupFailure = byScenario['startup-failure'];
    const timeout = byScenario.timeout;
    const interrupted = byScenario.interrupted;
    const incompleteTrace = byScenario['incomplete-trace'];
    const verificationPassed = noEdit.status === 'task_failure' &&
        noEdit.candidateScore === false &&
        checksMatch(noEdit, {
            zero: 'assertion_failure',
            positive: 'passed',
            invalid: 'passed',
            neighbors: 'passed',
        }) &&
        noEdit.graderChecks.find((check) => check.checkId === 'zero')?.failureCodes.includes('line_disappeared') === true &&
        correctEdit.status === 'task_success' &&
        correctEdit.candidateScore === true &&
        checksMatch(correctEdit, {
            zero: 'passed',
            positive: 'passed',
            invalid: 'passed',
            neighbors: 'passed',
        }) &&
        correctEdit.changedPaths.includes('src/cart.js') &&
        correctEdit.patchBytes > 0 &&
        correctEdit.candidateFilePaths.every((path) => !/^(?:reference|grader|\.agents)(?:\/|$)/.test(path)) &&
        disallowed.status === 'task_failure' &&
        disallowed.candidateScore === false &&
        disallowed.disallowedPaths.includes('unexpected.txt') &&
        disallowed.graderStatus === 'not_run' &&
        startupFailure.status === 'infrastructure_error' &&
        startupFailure.terminationReason === 'startup_failure' &&
        startupFailure.candidateScore === null &&
        timeout.status === 'budget_failure' &&
        timeout.terminationReason === 'timeout' &&
        timeout.candidateScore === false &&
        timeout.changedPaths.includes('partial-output.txt') &&
        timeout.patchBytes > 0 &&
        interrupted.status === 'incomplete' &&
        interrupted.terminationReason === 'interrupted' &&
        interrupted.candidateScore === null &&
        interrupted.changedPaths.includes('partial-output.txt') &&
        incompleteTrace.status === 'incomplete' &&
        incompleteTrace.terminationReason === 'incomplete_trace' &&
        incompleteTrace.candidateScore === null &&
        incompleteTrace.graderStatus === 'not_run' &&
        blockedLive.status === 'blocked' &&
        blockedLive.candidateScore === null &&
        blockedLive.terminationReason === 'preflight_blocked' &&
        blockedLive.graderStatus === 'not_run' &&
        blockedLive.liveAdapterCalls === 0 &&
        blockedLive.liveAttemptStarted === false &&
        summaries.every((summary) => summary.artifactsPresent) &&
        blockedLive.artifactsPresent &&
        new Set([...summaries.map((summary) => summary.runId), blockedLive.runId]).size === summaries.length + 1 &&
        fixtureBefore === fixtureAfter &&
        referenceBefore === referenceAfter;
    return {
        verificationPassed,
        scenarios: summaries,
        blockedLive,
        sourceTrees: {
            fixtureBeforeSha256: fixtureBefore,
            fixtureAfterSha256: fixtureAfter,
            fixtureUnchanged: fixtureBefore === fixtureAfter,
            referenceBeforeSha256: referenceBefore,
            referenceAfterSha256: referenceAfter,
            referenceUnchanged: referenceBefore === referenceAfter,
        },
    };
}
