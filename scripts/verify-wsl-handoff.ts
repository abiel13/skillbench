import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { packageRoot } from '../src/config.js';
import { runIsolatedCheck } from '../src/cart-zero/live-runtime.js';
import { hashTree, runCartZeroBaseline, writeJsonAtomic, type AgentAdapter, type BaselineRunReport } from '../src/cart-zero/runner.js';
import { probeWslBackend, WslCodexAdapter } from '../src/cart-zero/wsl-native.js';

const runs = resolve('.skillbench/runs');
mkdirSync(runs, {recursive: true});
const output = mkdtempSync(join(runs, 'offline-wsl-handoff-'));
console.log('OFFLINE · ' + output);
const probe = probeWslBackend(output, 'chatgpt', 'compatibility');
writeJsonAtomic(join(output, 'preflight.json'), probe);
assert.deepEqual(probe.blockers, []);
assert.equal(probe.commandTool?.toolOutputVerified, true);
assert.equal(probe.isolation?.status, 'verified');
assert.equal(probe.modelCalls, 0);
const imageId = probe.runnerImage?.imageId;
assert.ok(imageId);

const wsl = new WslCodexAdapter('offline-handoff', probe);
async function exercise(name: string, run: AgentAdapter['run']): Promise<BaselineRunReport> {
  let candidateHash: string | undefined;
  return runCartZeroBaseline({
    projectRoot: packageRoot,
    destination: {runId: name, runDirectory: join(output, name)},
    mode: 'live',
    model: 'gpt-6-luna',
    backendProbe: () => ({...probe, verified: true}),
    isolatedGradingInSimulation: true,
    isolatedCheck(workspace, checkId, observedImage) {
      assert.equal(observedImage, imageId);
      assert.ok(candidateHash);
      assert.equal(hashTree(workspace), candidateHash, 'The checker must see the validated export');
      return runIsolatedCheck(workspace, checkId, observedImage);
    },
    adapter: {kind: 'codex', simulated: true, run: async input => {
      const exit = await run(input);
      candidateHash = exit.workspaceExport?.treeSha256;
      return exit;
    }},
  });
}

function assertGrade(result: BaselineRunReport) {
  assert.equal(result.simulated, true);
  assert.equal(result.agentExecution.completionObserved, true);
  assert.equal(result.agentExecution.liveAttemptStarted, false);
  assert.equal(result.candidateScore, true);
  assert.deepEqual(result.changedPaths, ['src/cart.js']);
  assert.equal(result.grader.status, 'completed');
  assert.equal(result.grader.checks.length, 4);
  assert.ok(result.grader.checks.every(check => check.classification === 'passed'));
}

const installed = await exercise('installed', input => wsl.run(input));
assertGrade(installed);
assert.equal(installed.workspaceExport?.status, 'installed');
console.log('Installed WSL export passed all four checks.');

const blocked = await exercise('locked', async input => {
  // Windows locks a directory while a process uses it as its working directory.
  const holder = spawn(process.execPath, ['-e', 'console.log("ready"); process.stdin.resume();'], {
    cwd: input.workspacePath, env: {}, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const closed = once(holder, 'close');
  try {
    assert.equal(String((await once(holder.stdout, 'data', {signal: AbortSignal.timeout(10_000)}))[0]), 'ready\n');
    return await wsl.run(input);
  } finally {
    holder.stdin.end();
    await closed;
  }
});
assert.equal(blocked.status, 'infrastructure_error');
assert.equal(blocked.agentExecution.completionObserved, true);
assert.equal(blocked.candidateScore, null);
assert.equal(blocked.grader.status, 'not_run');
assert.match(blocked.message, /EBUSY|EPERM|EACCES/);
const retained = blocked.workspaceExport;
assert.equal(retained?.status, 'retained');
assert.ok(retained);
assert.equal(dirname(dirname(retained.path)), blocked.runDirectory);
assert.match(relative(blocked.runDirectory, retained.path), /^\.workspace-[^\\/]+[\\/]candidate$/);
assert.equal(hashTree(retained.path), retained.treeSha256);
assert.equal(retained.treeSha256, installed.workspaceExport?.treeSha256);
console.log('A forced replacement failure retained the validated WSL export.');

const recovered = await exercise('recovered', async input => {
  assert.equal(hashTree(retained.path), retained.treeSha256);
  cpSync(retained.path, input.workspacePath, {recursive: true});
  assert.equal(hashTree(input.workspacePath), retained.treeSha256);
  input.onEvent({type: 'turn.completed'});
  return {exitCode: 0, terminationReason: 'normal',
    workspaceExport: {...retained, status: 'installed', path: input.workspacePath}};
});
assertGrade(recovered);
assert.deepEqual(recovered.grader.checks.map(check => check.result), installed.grader.checks.map(check => check.result));
writeJsonAtomic(join(output, 'summary.json'), {
  simulated: true, modelCalls: 0, imageId, installed: {runId: installed.runId, export: installed.workspaceExport, grader: installed.grader},
  failure: blocked.message, retained, recoveryParent: blocked.runId,
  recovered: {runId: recovered.runId, export: recovered.workspaceExport, grader: recovered.grader},
});
console.log('The retained export passed the same four checks after recovery. ' + join(output, 'summary.json'));
