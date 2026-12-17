import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import type { AgentAdapter, LiveBackendProbe } from '../src/cart-zero/runner.js';

interface ScenarioSummary {
  scenario: string;
  runId: string;
  runDirectory: string;
  resultPath: string;
  executionMode: 'test_adapter' | 'live';
  exitCode: number;
  status: string;
  candidateScore: boolean | null;
  startingTreeSha256: string;
  copiedTreeSha256: string;
  promptSha256: string;
  terminationReason: string;
  agentStatus: string;
  liveAttemptStarted: boolean;
  graderStatus: string;
  graderChecks: Array<{
    checkId: string;
    classification: string;
    failureCodes: string[];
  }>;
  changedPaths: string[];
  disallowedPaths: string[];
  patchBytes: number;
  candidateFilePaths: string[];
  artifactsPresent: boolean;
}

interface RunnerVerification {
  verificationPassed: boolean;
  scenarios: ScenarioSummary[];
  blockedLive: ScenarioSummary & { liveAdapterCalls: number };
  sourceTrees: {
    fixtureUnchanged: boolean;
    referenceUnchanged: boolean;
  };
}

describe('cart-zero baseline runner integration', () => {
  it('runs test-adapter and blocked-live scenarios through the CLI handler', async () => {
    const runsDirectory = mkdtempSync(join(tmpdir(), 'skillbench-runner-test-'));
    const stdout: string[] = [];
    const stderr: string[] = [];
    let liveAdapterCalls = 0;
    const liveAdapter: AgentAdapter = {
      kind: 'codex',
      async run() {
        liveAdapterCalls += 1;
        return { exitCode: 0, terminationReason: 'normal', finalMessage: 'Must not run.' };
      },
    };
    const backendProbe: LiveBackendProbe = {
      verified: false,
      nodeVersion: process.version,
      codexVersion: null,
      dockerServer: null,
      blockers: ['Test backend is intentionally unverified.'],
    };

    try {
      const exitCode = await runCli(['verify', 'cart-zero-runner'], {
        projectRoot: process.cwd(),
        runsDirectory,
        backendProbe: () => backendProbe,
        liveAdapter,
        stdout: (message) => stdout.push(message),
        stderr: (message) => stderr.push(message),
      });

      expect(exitCode).toBe(0);
      expect(stderr).toEqual([]);
      const verification = JSON.parse(stdout.join('')) as RunnerVerification;
      expect(verification.verificationPassed).toBe(true);
      expect(verification.scenarios.map((scenario) => scenario.scenario)).toEqual([
        'no-edit',
        'correct-edit',
        'disallowed-edit',
        'startup-failure',
        'timeout',
        'interrupted',
        'incomplete-trace',
      ]);
      expect(new Set(verification.scenarios.map((scenario) => scenario.runId)).size).toBe(7);
      expect(new Set(verification.scenarios.map((scenario) => scenario.startingTreeSha256)).size).toBe(1);
      expect(
        verification.scenarios.every(
          (scenario) => scenario.startingTreeSha256 === scenario.copiedTreeSha256,
        ),
      ).toBe(true);
      expect(verification.scenarios.every((scenario) => scenario.artifactsPresent)).toBe(true);
      expect(verification.sourceTrees).toMatchObject({
        fixtureUnchanged: true,
        referenceUnchanged: true,
      });

      const noEdit = verification.scenarios[0];
      expect(noEdit.executionMode).toBe('test_adapter');
      expect(noEdit.status).toBe('task_failure');
      expect(noEdit.candidateScore).toBe(false);
      expect(noEdit.startingTreeSha256).toBe(noEdit.copiedTreeSha256);
      const noEditPrompt = readFileSync(join(noEdit.runDirectory, 'prompt.txt'), 'utf8');
      expect(noEdit.promptSha256).toBe(createHash('sha256').update(noEditPrompt).digest('hex'));
      expect(noEditPrompt).toContain('Setting quantity to zero keeps the same item line');
      expect(noEditPrompt).not.toContain('line_disappeared');
      expect(noEditPrompt).not.toContain('grader');
      const noEditSavedResult = JSON.parse(readFileSync(noEdit.resultPath, 'utf8')) as {
        executionMode: string;
        candidateScore: boolean | null;
      };
      const noEditManifest = JSON.parse(
        readFileSync(join(noEdit.runDirectory, 'manifest.json'), 'utf8'),
      ) as { adapter: { kind: string; scenario: string; simulated: boolean } };
      expect(noEditSavedResult.executionMode).toBe('test_adapter');
      expect(noEditSavedResult.candidateScore).toBe(false);
      expect(noEditManifest.adapter).toEqual({ kind: 'test', scenario: 'no-edit', simulated: true });
      expect(noEdit.graderChecks.map((check) => [check.checkId, check.classification])).toEqual([
        ['zero', 'assertion_failure'],
        ['positive', 'passed'],
        ['invalid', 'passed'],
        ['neighbors', 'passed'],
      ]);
      expect(noEdit.graderChecks[0].failureCodes).toContain('line_disappeared');
      expect(noEdit.changedPaths).toEqual([]);

      const correct = verification.scenarios[1];
      expect(correct.status).toBe('task_success');
      expect(correct.candidateScore).toBe(true);
      expect(correct.graderChecks.every((check) => check.classification === 'passed')).toBe(true);
      expect(correct.changedPaths).toEqual(['src/cart.js']);
      expect(correct.patchBytes).toBeGreaterThan(0);
      expect(
        correct.candidateFilePaths.every((path) => !/^(?:reference|grader|\.agents)(?:\/|$)/.test(path)),
      ).toBe(true);
      expect(readFileSync(join(correct.runDirectory, 'changes.patch'), 'utf8')).toContain('src/cart.js');

      const disallowed = verification.scenarios[2];
      expect(disallowed.status).toBe('task_failure');
      expect(disallowed.candidateScore).toBe(false);
      expect(disallowed.disallowedPaths).toContain('unexpected.txt');
      expect(disallowed.graderStatus).toBe('not_run');
      expect(disallowed.graderChecks).toEqual([]);

      const startupFailure = verification.scenarios[3];
      expect(startupFailure.status).toBe('infrastructure_error');
      expect(startupFailure.terminationReason).toBe('startup_failure');
      expect(startupFailure.candidateScore).toBeNull();
      expect(readFileSync(join(startupFailure.runDirectory, 'stderr.log'), 'utf8')).toContain(
        'Deterministic test adapter startup failure',
      );

      const timeout = verification.scenarios[4];
      expect(timeout.status).toBe('budget_failure');
      expect(timeout.terminationReason).toBe('timeout');
      expect(timeout.candidateScore).toBe(false);
      expect(timeout.changedPaths).toContain('partial-output.txt');
      expect(timeout.patchBytes).toBeGreaterThan(0);
      expect(readFileSync(join(timeout.runDirectory, 'trace.jsonl'), 'utf8')).toContain(
        'thread.started',
      );

      const interrupted = verification.scenarios[5];
      expect(interrupted.status).toBe('incomplete');
      expect(interrupted.terminationReason).toBe('interrupted');
      expect(interrupted.candidateScore).toBeNull();
      expect(interrupted.changedPaths).toContain('partial-output.txt');

      const incompleteTrace = verification.scenarios[6];
      expect(incompleteTrace.status).toBe('incomplete');
      expect(incompleteTrace.terminationReason).toBe('incomplete_trace');
      expect(incompleteTrace.candidateScore).toBeNull();
      expect(incompleteTrace.graderStatus).toBe('not_run');
      expect(readFileSync(join(incompleteTrace.runDirectory, 'final-message.txt'), 'utf8')).toContain(
        'Partial response before completion evidence was lost',
      );

      expect(verification.blockedLive.executionMode).toBe('live');
      expect(verification.blockedLive.status).toBe('blocked');
      expect(verification.blockedLive.candidateScore).toBeNull();
      expect(verification.blockedLive.graderStatus).toBe('not_run');
      expect(verification.blockedLive.liveAdapterCalls).toBe(0);
      expect(verification.blockedLive.liveAttemptStarted).toBe(false);
      const blockedResult = JSON.parse(
        readFileSync(verification.blockedLive.resultPath, 'utf8'),
      ) as {
        status: string;
        candidateScore: boolean | null;
        message: string;
        agentExecution: { status: string; terminationReason: string };
      };
      expect(blockedResult.status).toBe('blocked');
      expect(blockedResult.candidateScore).toBeNull();
      expect(blockedResult.message).toContain('Test backend is intentionally unverified.');
      expect(blockedResult.agentExecution).toEqual({
        status: 'not_started',
        terminationReason: 'preflight_blocked',
        exitCode: null,
        processSignal: null,
        completionObserved: false,
        liveAttemptStarted: false,
        wallMs: null,
      });
      expect(verification.blockedLive.startingTreeSha256).toBe(verification.blockedLive.copiedTreeSha256);
      expect(liveAdapterCalls).toBe(0);
    } finally {
      const temporaryRoot = resolve(tmpdir());
      const resolvedRunsDirectory = resolve(runsDirectory);
      const unsafeToRemove =
        dirname(resolvedRunsDirectory) !== temporaryRoot ||
        !basename(resolvedRunsDirectory).startsWith('skillbench-runner-test-') ||
        resolvedRunsDirectory === `${temporaryRoot}${sep}`;
      expect(unsafeToRemove).toBe(false);
      if (!unsafeToRemove) {
        rmSync(resolvedRunsDirectory, { recursive: true, force: true });
      }
    }
  }, 30000);
});
