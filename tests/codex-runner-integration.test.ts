import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runCartZeroBaselineCommand } from '../src/cart-zero/command.js';
import { CodexProcessAdapter } from '../src/cart-zero/codex-process-adapter.js';
import type { LiveBackendProbe } from '../src/cart-zero/runner.js';

const doublePath = fileURLToPath(new URL('./fixtures/codex-process-double.mjs', import.meta.url));

describe('[simulated Codex runner integration]', () => {
  it('keeps a completed agent separate from a failed workspace export', async () => {
    const runsDirectory = mkdtempSync(join(tmpdir(), 'skillbench-export-failure-'));
    try {
      const processAdapter = new CodexProcessAdapter({command: process.execPath, args: [doublePath, 'success'], simulated: true});
      const { report, exitCode } = await runCartZeroBaselineCommand(['--adapter', 'codex', '--model', 'test-model'], {
        projectRoot: process.cwd(), runsDirectory,
        backendProbe: () => ({verified: true, nodeVersion: process.version, codexVersion: '0.177.1',
          dockerServer: 'linux|simulated', blockers: [], modelCalls: 0}),
        liveAdapter: {kind: 'codex', simulated: true, run: async input => ({
          ...await processAdapter.run(input), workspaceExportError: 'Native candidate export failed.',
        })},
      });
      expect(exitCode).toBe(3);
      expect(report).toMatchObject({status: 'infrastructure_error', candidateScore: null, grader: {status: 'not_run'},
        agentExecution: {status: 'completed', exitCode: 0, completionObserved: true}});
      expect(readFileSync(join(report.runDirectory, 'final-message.txt'), 'utf8')).toContain('Final response captured');
    } finally {
      rmSync(runsDirectory, {recursive: true, force: true, maxRetries: 3});
    }
  });

  it.each([
    ['chatgpt-auth', /rejected the ChatGPT session/],
    ['chatgpt-quota', /exhausted quota/],
    ['chatgpt-model', /selected model/],
  ])('keeps %s infrastructure failures outside candidate grading', async (mode, diagnostic) => {
    const runsDirectory = mkdtempSync(join(tmpdir(), 'skillbench-chatgpt-simulated-'));
    try {
      const { report, exitCode } = await runCartZeroBaselineCommand(['--adapter', 'codex', '--model', 'test-model'], {
        projectRoot: process.cwd(), runsDirectory,
        backendProbe: () => ({verified: true, nodeVersion: process.version, codexVersion: '0.177.1',
          dockerServer: 'linux|simulated', blockers: [], modelCalls: 0}),
        liveAdapter: new CodexProcessAdapter({command: process.execPath, args: [doublePath, mode],
          chatgpt: true, simulated: true}),
      });
      expect(exitCode).toBe(3);
      expect(report).toMatchObject({status: 'infrastructure_error', candidateScore: null, grader: {status: 'not_run'},
        agentExecution: {status: 'process_failed', terminationReason: 'process_exit', completionObserved: false}});
      expect(report.message).toMatch(diagnostic);
      const trace = readFileSync(join(report.runDirectory, 'trace.jsonl'), 'utf8');
      const stderr = readFileSync(join(report.runDirectory, 'stderr.log'), 'utf8');
      expect(trace).toContain('turn.failed');
      expect(trace + stderr).not.toMatch(/synthetic-user|synthetic-account-id/);
    } finally {
      rmSync(runsDirectory, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it('grades the candidate workspace left by the process double through the shared runner', async () => {
    const runsDirectory = mkdtempSync(join(tmpdir(), 'skillbench-codex-runner-simulated-'));
    const liveAdapter = new CodexProcessAdapter({
      command: process.execPath,
      args: [doublePath, 'correct-edit'],
      simulated: true,
    });
    const backendProbe: LiveBackendProbe = {
      verified: true,
      nodeVersion: process.version,
      codexVersion: '0.177.1',
      dockerServer: 'linux|simulated',
      blockers: [],
      modelCalls: 0,
    };

    try {
      const command = await runCartZeroBaselineCommand(
        ['--adapter', 'codex', '--model', 'simulated-model'],
        {
          projectRoot: process.cwd(),
          runsDirectory,
          backendProbe: () => backendProbe,
          liveAdapter,
        },
      );

      expect(command.exitCode).toBe(0);
      expect(command.terminalMessage).toContain('Simulated Codex process');
      expect(command.report.executionMode).toBe('live');
      expect(command.report.simulated).toBe(true);
      expect(command.report.agentExecution.liveAttemptStarted).toBe(false);
      expect(command.report.agentExecution.completionObserved).toBe(true);
      expect(command.report.candidateScore).toBe(true);
      expect(command.report.changedPaths).toEqual(['src/cart.js']);
      expect(command.report.patch).toContain('diff --git a/src/cart.js b/src/cart.js');
      expect(command.report.grader.checks.every((check) => check.classification === 'passed')).toBe(true);
      expect(readFileSync(join(command.report.runDirectory, 'trace.jsonl'), 'utf8')).toContain('turn.completed');
      expect(readFileSync(join(command.report.runDirectory, 'final-message.txt'), 'utf8')).toContain(
        'The simulated cart fix is complete.',
      );
      const manifest = JSON.parse(
        readFileSync(join(command.report.runDirectory, 'manifest.json'), 'utf8'),
      ) as { simulated: boolean; requestedModel: string; adapter: { simulated: boolean } };
      expect(manifest).toMatchObject({
        simulated: true,
        requestedModel: 'simulated-model',
        adapter: { simulated: true },
      });
    } finally {
      const resolvedRuns = resolve(runsDirectory);
      const safeToRemove =
        dirname(resolvedRuns) === resolve(tmpdir()) &&
        basename(resolvedRuns).startsWith('skillbench-codex-runner-simulated-');
      if (safeToRemove) {
        rmSync(resolvedRuns, { recursive: true, force: true });
      }
    }
  }, 30000);
});
