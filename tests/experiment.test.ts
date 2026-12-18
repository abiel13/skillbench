import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli.js';
import { defaults, initialize, inside, loadSkill, validate } from '../src/config.js';
import { orderFor, verifyReplayImage } from '../src/experiment.js';
import type { LiveBackendProbe } from '../src/cart-zero/runner.js';
import { classifyCheck, runCheck } from '../examples/cart-zero/grader/result-handler.mjs';
import * as wsl from '../src/cart-zero/wsl-native.js';

const temp: string[] = [];
function directory() {
  const path = mkdtempSync(join(tmpdir(), 'skillbench-test-'));
  temp.push(path);
  return path;
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const path of temp.splice(0)) rmSync(path, { recursive: true, force: true, maxRetries: 3 });
});

async function invoke(projectRoot: string, args: string[], code = 0, externalSignal?: AbortSignal, probe?: LiveBackendProbe) {
  let out = '';
  const status = await runCli([...args, '--json'], {
    projectRoot, stdout: text => out += text, stderr: message => { throw new Error(message); },
    backendProbe: () => probe ?? ({ verified: false, nodeVersion: process.version, dockerServer: null,
      codexVersion: null, blockers: ['Isolation missing'], modelCalls: 0 }),
    liveAdapter: { kind: 'codex', run: async () => { throw new Error('Unexpected inference'); } },
    externalSignal,
  });
  expect(status, out.slice(0, 500)).toBe(code);
  return JSON.parse(out);
}

describe('paired experiments', () => {
  it('rejects a WSL runtime bundle without the sibling Codex command host', () => {
    const bundle = directory();
    for (const name of ['codex-linux', 'bundled-bwrap', 'bundled-rg', 'distribution.json']) {
      writeFileSync(join(bundle, name), '');
    }
    expect(() => wsl.validateWslBundle(bundle)).toThrow(/missing codex-code-mode-host.*runner image/);
    writeFileSync(join(bundle, 'codex-code-mode-host'), '');
    expect(() => wsl.validateWslBundle(bundle)).not.toThrow();
  });

  it('validates the complete v1 shape, limits and paths', () => {
    const sample = defaults();
    expect(validate(sample)).toEqual(sample);
    for (const override of [{ schemaVersion: 2 }, { unknown: true }, { repetitions: 0 }, { orderSeed: 1.25 },
      { agent: { adapter: 'other', model: 'x' } }, { treatment: { skills: [] } }, { baseline: { skills: ['x'] } },
      { limits: { agentSeconds: 0, artifactMiB: 1 } }, { output: '.skillbench/runs/..' }]) {
      expect(() => validate({ ...sample, ...override })).toThrow();
    }
    expect(() => inside(directory(), '../escape')).toThrow();
    expect(orderFor(1, 1, 3)[0]).toBe('baseline');
    expect(orderFor(1, 3, 3)[0]).toBe('treatment');
    expect(orderFor(2, 3, 3)[0]).toBe('baseline');
  });

  it('rejects bad metadata, missing resources, private files and overwrites', async () => {
    const root = directory();
    expect(() => loadSkill(root)).toThrow(/SKILL.md/);
    writeFileSync(join(root, 'SKILL.md'), '---\nname: bad name\ndescription: test\n---\nTry');
    expect(() => loadSkill(root)).toThrow(/skill name/);
    writeFileSync(join(root, 'SKILL.md'), '---\nname: demo\ndescription: test\n---\n[resource](missing.md)');
    expect(() => loadSkill(root)).toThrow(/resource/);
    writeFileSync(join(root, '.env'), 'synthetic');
    expect(() => loadSkill(root)).toThrow(/private/);
    initialize(root);
    expect(() => initialize(root)).toThrow(/overwrite/);
    expect((await invoke(root, ['run','--skill','missing'], 2)).error).toMatch(/Skill directory/);
    expect((await invoke(root, ['run','--skill','../other'], 2)).error).toMatch(/inside/);
    writeFileSync(join(root, 'cart-zero/fixture/src/cart.js'), 'throw Error()');
    expect((await invoke(root, ['run'], 2)).error).toMatch(/Restore/);
  });

  it('preserves skill resources, common inputs, reports and replay independently of original skill', async () => {
    const root = directory();
    await invoke(root, ['init']);
    const custom = join(root, 'custom');
    mkdirSync(custom);
    writeFileSync(join(custom, 'SKILL.md'), '---\nname: review\ndescription: Check regressions\n---\nUse [guide](guide.md)');
    writeFileSync(join(custom, 'guide.md'), 'Test boundaries.');
    const report = await invoke(root, ['run','--skill','custom']);
    const [a,b] = report.attempts;
    expect(a.runDirectory).not.toBe(b.runDirectory);
    expect(a.startingTreeSha256).toBe(b.startingTreeSha256);
    expect(a.promptSha256).toBe(b.promptSha256);
    expect(a.sourceTrees.fixtureUnchanged && b.sourceTrees.referenceUnchanged).toBe(true);
    expect(existsSync(join(a.runDirectory,'candidate/.agents'))).toBe(false);
    expect(readFileSync(join(b.runDirectory,'candidate/.agents/skills/review/guide.md'),'utf8')).toBe('Test boundaries.');
    expect(b.skillInvocationEvidence).toBeNull();
    expect(b.changedPaths).toEqual(['src/cart.js']);
    expect(a.grader.checks[0].result.failures[0].failureCode).toBe('line_disappeared');
    expect(report.comparison.differencePercentagePoints).toBe(100);
    const saved = join(report.directory, 'report.md');
    const original = readFileSync(saved,'utf8');
    renameSync(custom, join(root, 'old'));
    writeFileSync(saved, 'overwritten');
    expect((await invoke(root,['report',report.runId])).comparison).toEqual(report.comparison);
    expect(readFileSync(saved,'utf8')).toBe(original);
    const replay = await invoke(root,['replay',report.runId]);
    expect(replay.parent).toBe(report.runId);
    expect(replay.runId).not.toBe(report.runId);
    expect(replay.skillHash).toBe(report.skillHash);
    expect(await invoke(root,['results'])).toHaveLength(2);
    writeFileSync(join(report.directory, 'inputs/skill/guide.md'), 'tampered');
    expect((await invoke(root,['replay',report.runId], 2)).error).toMatch(/changed/);
  }, 90000);

  it('records both blocked arms and preserves interruptions without scheduling another agent', async () => {
    const root = directory();
    const blocked = await invoke(root, ['run','--live','--model','test'], 3);
    expect(blocked.attempts).toHaveLength(2);
    for (const attempt of blocked.attempts) {
      expect(attempt).toMatchObject({ candidateScore: null, skillAvailable: false, preflight: { modelCalls: 0 },
        grader: { status: 'not_run' }, agentExecution: { status:'not_started' } });
    }
    expect(blocked.comparison.eligiblePairs).toBe(0);
    expect(blocked.comparison.differencePercentagePoints).toBeNull();
    const partial = await invoke(root, ['run'], 130, AbortSignal.abort());
    expect(partial.attempts).toHaveLength(0);
    expect(partial.status).toBe('interrupted');
    expect((await invoke(root,['report',partial.runId])).status).toBe('interrupted');
  });

  it('uses the WSL ChatGPT preflight for doctor, run and replay with a parent API key present', async () => {
    const projectRoot = directory();
    const secret = 'synthetic-parent-api-key';
    vi.stubEnv('SKILLBENCH_CODEX_API_KEY', secret);
    vi.stubEnv('OPENAI_API_KEY', secret);
    const probe = vi.spyOn(wsl, 'probeWslBackend').mockReturnValue({
      verified: false, nodeVersion: process.version, dockerServer: 'linux|test', codexVersion: '0.177.1',
      blockers: ['No compatible ChatGPT login'], modelCalls: 0,
      authentication: { method: 'chatgpt', source: 'wsl-codex-session', credentialPresent: false,
        evaluated: true, loginDetected: false, status: 'unavailable', serverValidation: 'not_checked' },
    });
    const execute = vi.spyOn(wsl.WslCodexAdapter.prototype, 'run').mockRejectedValue(new Error('Unexpected inference'));
    async function cli(args: string[], code: number) {
      let output = '';
      const actual = await runCli([...args, '--json'], { projectRoot, stdout: text => output += text });
      expect(actual, output.slice(0, 300)).toBe(code);
      expect(output).not.toContain(secret);
      return JSON.parse(output);
    }
    const options = ['--backend', 'wsl-native', '--auth', 'chatgpt', '--model', 'example-model'];
    expect((await cli(['doctor', ...options], 3)).live.authentication.loginDetected).toBe(false);
    const report = await cli(['run', '--live', ...options], 3);
    const replay = await cli(['replay', report.runId, '--live'], 3);
    expect(probe.mock.calls).toEqual(Array.from({length: 3}, () => [join(projectRoot, '.skillbench/runs'), 'chatgpt', 'live']));
    for (const run of [report, replay]) {
      expect(run).toMatchObject({status: 'blocked', authMethod: 'chatgpt', model: 'example-model'});
      const lock = readFileSync(join(run.directory, 'lock.json'), 'utf8');
      expect(JSON.parse(lock)).toMatchObject({authMethod: 'chatgpt', backend: 'wsl-native'});
      expect(lock).not.toContain(secret);
      expect(run.attempts).toHaveLength(2);
      for (const arm of run.attempts) {
        expect(arm).toMatchObject({candidateScore: null, preflight: {modelCalls: 0}, agentExecution: {status: 'not_started'},
          grader: {status: 'not_run'}});
      }
    }
    expect(execute).not.toHaveBeenCalled();
    expect((await cli(['doctor', '--auth', 'chatgpt'], 2)).error).toMatch(/wsl-native/);
    expect((await cli(['run', '--live', '--auth', 'chatgpt', '--model', 'example-model'], 2)).error).toMatch(/wsl-native/);
    expect(probe).toHaveBeenCalledTimes(3);
  });

  it('blocks live replay of an unknown image before either arm starts and retains the original', async () => {
    const root = directory();
    const original = await invoke(root, ['run', '--live', '--model', 'test', '--auth', 'access-token'], 3);
    const lockPath = join(original.directory, 'lock.json');
    const before = readFileSync(lockPath, 'utf8');
    expect(JSON.parse(before).authMethod).toBe('access-token');
    const digest = 'sha256:' + 'a'.repeat(64);
    const probe: LiveBackendProbe = {
      verified: true, nodeVersion: process.version, dockerServer: 'linux|29', codexVersion: '0.177.1',
      modelCalls: 0, blockers: [], runnerImage: {name: 'test', imageId: digest, status: 'available'},
    };
    const replay = await invoke(root, ['replay', original.runId, '--live'], 3, undefined, probe);
    expect(replay).toMatchObject({ status: 'blocked', parent: original.runId });
    expect(replay.diagnostic).toContain('--allow-image-drift');
    expect(replay.attempts).toHaveLength(2);
    for (const attempt of replay.attempts) {
      expect(attempt).toMatchObject({ candidateScore: null, preflight: { modelCalls: 0 },
        agentExecution: { status: 'not_started' }, grader: { status: 'not_run' } });
    }
    expect(readFileSync(lockPath, 'utf8')).toBe(before);
    expect(JSON.parse(readFileSync(join(replay.directory, 'lock.json'), 'utf8')).imageId).toBeNull();
    expect(await invoke(root, ['report', replay.runId])).toMatchObject({reproductionNote: replay.reproductionNote});
    expect(verifyReplayImage(probe, {expected: digest, allowDrift: false}).preflight.verified).toBe(true);
    const different = {expected: 'sha256:' + 'b'.repeat(64), allowDrift: false};
    expect(verifyReplayImage(probe, different).preflight.verified).toBe(false);
    expect(verifyReplayImage(probe, {...different, allowDrift: true})).toMatchObject({
      preflight: {verified: true}, note: expect.stringContaining('explicitly accepted'),
    });
  });

  it('requires explicit acceptance if a native runtime changes under the same grader image', () => {
    const digest = 'sha256:' + 'a'.repeat(64);
    const probe: LiveBackendProbe = {
      verified: true, nodeVersion: process.version, dockerServer: 'linux|29', codexVersion: '0.177.1',
      modelCalls: 0, blockers: [], runnerImage: {name: 'grader', imageId: digest, status: 'available'},
      nativeRuntime: {id: 'b'.repeat(64)},
    };
    const requested = {expected: digest, expectedNative: 'c'.repeat(64), allowDrift: false};
    expect(verifyReplayImage(probe, requested).preflight).toMatchObject({verified: false,
      firstFailure: expect.stringContaining('Original native runtime')});
    expect(verifyReplayImage(probe, {...requested, allowDrift: true}).note).toContain('explicitly accepted');
    expect(verifyReplayImage(probe, {...requested, expectedNative: 'b'.repeat(64)}).preflight.verified).toBe(true);
  });

  it('distinguishes a broken module from a checker returning meaningless JSON', () => {
    const path = directory();
    mkdirSync(join(path, 'src'));
    writeFileSync(join(path,'src/cart.js'), 'throw Error("candidate crashed")');
    expect(runCheck('zero', path).result?.failures[0].failureCode).toBe('candidate_execution_failed');
    const stdout = JSON.stringify({schemaVersion:1,checkId:'zero',status:'passed',message:'ok',assertions:[],failures:[],evidence:{}});
    expect(classifyCheck('zero', {status:0, stdout, stderr:''}).classification).toBe('grader_fault');
  }, 30000);
});
