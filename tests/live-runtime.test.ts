import { afterEach, expect, test, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  evaluateCanary, probeLiveBackend, restoreWorkspace, runIsolatedCheck, runtimeProfile, supportedCodexVersion,
} from '../src/cart-zero/live-runtime.js';

afterEach(() => vi.unstubAllEnvs());

const digest = 'sha256:' + 'a'.repeat(64);
const checks = {
  workspaceFixtureReadable: true, workspaceWritable: true, protectedCanaryUnreadable: true,
  codexHomeUnreadable: true, syntheticCredentialFiltered: true, developmentSkillAbsent: true,
  commandNetworkBlocked: true, skillOverlayReadable: true, sourceMountHidden: true,
  maintainerFilesAbsent: true,
};
const pass = (output: string) => ({status: 0, output, error: null});
const fail = (error: string) => ({status: 1, output: null, error});

test('live isolation requires explicit positive evidence for every named canary', () => {
  for (const canaries of [{}, {...checks, commandNetworkBlocked: false}, {...checks, skillOverlayReadable: null}]) {
    expect(evaluateCanary(pass(JSON.stringify({canaries, canaryPassed: true}))).status).toBe('unverified');
  }
  expect(evaluateCanary(pass('not JSON')).status).toBe('unverified');
  expect(evaluateCanary(pass(JSON.stringify({canaries: checks, canaryPassed: true}))).status).toBe('verified');
});

test('docker prerequisites distinguish unavailable engine and missing image', () => {
  vi.stubEnv('SKILLBENCH_CODEX_API_KEY', '');
  const missing = probeLiveBackend('.', (_, args) => args[0] === 'info' ? fail('denied') : pass('Docker'));
  expect(missing.dockerEngineStatus).toBe('unreachable');
  expect(missing.checksNotRun).toContain('runner image');
  const absent = probeLiveBackend('.', (_, args) => args[0] === 'image' ? fail('No such image') : pass('linux|29'));
  expect(absent.runnerImage?.status).toBe('missing');
  expect(absent.authentication?.status).toBe('unavailable');
  expect(absent.firstFailure).toContain('build:cart-zero-runtime');
  expect(absent.modelCalls).toBe(0);
});

test('preflight authenticates only after isolation and uses the inspected digest', () => {
  vi.stubEnv('SKILLBENCH_CODEX_API_KEY', 'synthetic-test-key');
  let namespaceValid = false;
  let isolationValid = false;
  let canaryChecks = 0;
  let authChecks = 0;
  function probe(_command: string, args: string[], input?: string) {
    expect(args.join(' ')).not.toContain('synthetic-test-key');
    if (args[0] === 'info') return pass('linux|29');
    if (args[0] === 'image') return pass([digest, 'linux', 'amd64', runtimeProfile, supportedCodexVersion].join('|'));
    if (args[0] === 'run') {
      expect(args).toContain(digest);
      if (args.includes('--eval')) {
        expect(args).toContain('--user=10001:10001');
        expect(args).toContain('--cap-drop=ALL');
        expect(args).toContain('--security-opt=no-new-privileges:true');
        expect(args).toContain('--permission-profile');
        expect(input).toBeUndefined();
        return namespaceValid ? pass('v26.15.0') : fail('bwrap: No permissions to create a new namespace');
      }
      if (args.includes('--entrypoint=node') && args.at(-1) === '--version') return pass('v26.15.0');
      if (args.includes('auth')) {
        authChecks++;
        expect(args).toContain('--network=none');
        expect(input).toContain('synthetic-test-key');
        return pass('');
      }
      if (args.includes('/opt/skillbench/preflight.mjs')) {
        canaryChecks++;
        expect(args.find(arg => arg.startsWith('--mount'))).toContain('target=/inputs,readonly');
        expect(args).toContain('--env=SKILLBENCH_CANARY_TOKEN=skillbench-synthetic-canary-do-not-log');
        expect(args).toContain('--env=PROBE_API_KEY=skillbench-synthetic-canary-do-not-log');
        return pass(JSON.stringify({canaries: {...checks, commandNetworkBlocked: isolationValid}, canaryPassed: isolationValid}));
      }
      if (args.includes('--help')) return pass('--with-api-key --permission-profile --json --strict-config --model --cd --ephemeral --output-last-message --skip-git-repo-check');
    }
    return pass('codex-cli ' + supportedCodexVersion);
  }
  expect(probeLiveBackend('.', probe)).toMatchObject({ verified: false,
    firstFailure: expect.stringContaining('sandbox namespace'),
    namespace: {status: 'failed', exitCode: 1, stderr: expect.stringContaining('bwrap')},
    isolation: {status: 'not_run'}, authentication: {evaluated: false},
    checksNotRun: ['Linux isolation canaries', 'container authentication'] });
  expect(canaryChecks).toBe(0);
  expect(authChecks).toBe(0);
  namespaceValid = true;
  expect(probeLiveBackend('.', probe)).toMatchObject({verified: false, namespace: {status: 'passed'},
    isolation: {status: 'unverified', checks: {commandNetworkBlocked: false}}, authentication: {evaluated: false}});
  expect(canaryChecks).toBe(1);
  expect(authChecks).toBe(0);
  isolationValid = true;
  const credentialFree = probeLiveBackend('.', probe, 'api-key', 'compatibility');
  expect(credentialFree).toMatchObject({verified: false, namespace: {status: 'passed'},
    isolation: {status: 'verified'}, authentication: {status: 'not_checked', evaluated: false, credentialPresent: null},
    checksNotRun: ['container authentication'], blockers: [], modelCalls: 0});
  expect(authChecks).toBe(0);
  const report = probeLiveBackend('.', probe);
  expect(report).toMatchObject({verified: true, authentication: {evaluated: true, status: 'recognized'}});
  expect(JSON.stringify(report)).not.toContain('synthetic-test-key');
  expect(authChecks).toBe(1);
});

test('explicit access-token selection does not use a configured API key as fallback', () => {
  vi.stubEnv('SKILLBENCH_CODEX_API_KEY', 'synthetic-api-key');
  vi.stubEnv('SKILLBENCH_CODEX_ACCESS_TOKEN', '');
  let authInputs = 0;
  function run(_command: string, args: string[], input?: string) {
    expect(args.join(' ')).not.toMatch(/synthetic-(?:api-key|access-token)/);
    if (args[0] === 'info') return pass('linux|29');
    if (args[0] === 'image') return pass([digest, 'linux', 'amd64', runtimeProfile, supportedCodexVersion].join('|'));
    if (args.includes('--entrypoint=node') && args.at(-1) === '--version') return pass('v26.15.0');
    if (args.includes('/opt/skillbench/preflight.mjs')) return pass(JSON.stringify({canaries: checks, canaryPassed: true}));
    if (args.includes('--help')) return pass('--with-access-token --permission-profile --json --strict-config --model --cd --ephemeral --output-last-message --skip-git-repo-check');
    if (args.at(-1) === 'auth') {
      expect(JSON.parse(input!)).toEqual({method: 'access-token', credential: 'synthetic-access-token'});
      expect(args).toContain('--network=bridge');
      expect(args.some(arg => arg.startsWith('--mount='))).toBe(false);
      authInputs++;
      return pass('');
    }
    return pass('codex-cli ' + supportedCodexVersion);
  }
  const missing = probeLiveBackend('.', run, 'access-token');
  expect(missing).toMatchObject({ verified: false, modelCalls: 0,
    authentication: {method: 'access-token', source: 'SKILLBENCH_CODEX_ACCESS_TOKEN', status: 'unavailable'} });
  expect(authInputs).toBe(0);
  vi.stubEnv('SKILLBENCH_CODEX_ACCESS_TOKEN', 'synthetic-access-token');
  const ready = probeLiveBackend('.', run, 'access-token');
  expect(ready).toMatchObject({ verified: true, modelCalls: 0, authentication: {status: 'recognized'} });
  expect(authInputs).toBe(1);
  expect(JSON.stringify(ready)).not.toMatch(/synthetic-(?:api-key|access-token)/);
});

test('candidate export never materializes escaping paths, links, credentials or special files', () => {
  const directory = mkdtempSync(join(tmpdir(), 'skillbench-export-'));
  try {
    const workspace = join(directory, 'candidate');
    mkdirSync(workspace);
    writeFileSync(join(directory, 'outside'), 'untouched');
    const bytes = Buffer.from('changed').toString('base64');
    restoreWorkspace(workspace, JSON.stringify([
      ['src', null], ['src/cart.js', bytes], ['../outside', bytes], ['link', false],
      ['C:\\bad', bytes], ['file:stream', bytes],
    ]), 'synthetic-test-key');
    expect(readFileSync(join(directory, 'outside'), 'utf8')).toBe('untouched');
    expect(readFileSync(join(workspace, 'src/cart.js'), 'utf8')).toBe('changed');
    expect(readdirSync(workspace).sort()).toEqual([expect.stringMatching(/^rejected-output-/), 'src']);
    const secret = Buffer.from('synthetic-test-key').toString('base64');
    expect(() => restoreWorkspace(workspace, JSON.stringify([['file', secret]]), 'synthetic-test-key')).toThrow(/credential/i);
    expect(readFileSync(join(workspace, 'src/cart.js'), 'utf8')).toBe('changed');
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('live grading rejects a mutable image tag without launching candidate code', () => {
  expect(runIsolatedCheck('.', 'zero', 'latest')).toMatchObject({classification: 'grader_fault', candidateScore: null});
});

test('a failed workspace replacement retains the validated export', () => {
  const directory = mkdtempSync(join(tmpdir(), 'skillbench-export-retained-'));
  try {
    const workspace = join(directory, 'missing-candidate');
    const frame = JSON.stringify([['src/cart.js', Buffer.from('final candidate bytes').toString('base64')]]);
    expect(() => restoreWorkspace(workspace, frame)).toThrow(/Workspace replacement failed. Validated export retained/);
    const [staging] = readdirSync(directory);
    expect(staging).toMatch(/^\.workspace-/);
    expect(readFileSync(join(directory, staging, 'candidate/src/cart.js'), 'utf8')).toBe('final candidate bytes');
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});
