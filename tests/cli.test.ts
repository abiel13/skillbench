import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli.js';
import * as runtime from '../src/cart-zero/live-runtime.js';
import { packageRoot } from '../src/config.js';

const cliPath = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

describe('CLI help', () => {
  it('prints identifying help text and exits successfully', () => {
    const result = spawnSync(process.execPath, ['--import', 'tsx', cliPath, '--help'], {
      encoding: 'utf8',
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('SkillBench');
    expect(result.stdout).toContain('same engineering task with and without an additional skill');
    expect(result.stdout).toContain('--help');
    expect(result.stdout).toContain('deterministic cart-zero test adapter');
    expect(result.stdout).toContain('verify cart-zero-runner');
    expect(result.stdout).toContain('preflight cart-zero-baseline --model <model>');
    expect(result.stdout).toContain('doctor --compatibility');
    expect(result.stdout).toContain('--adapter codex --model <model>');
    expect(result.stdout).toContain('pinned Linux Docker image');
  });
});

it('doctor can return compatibility success without claiming live readiness', async () => {
  const probe = vi.spyOn(runtime, 'probeLiveBackend').mockReturnValue({
    verified: false, nodeVersion: process.version, dockerServer: 'linux|29.6.1', codexVersion: '0.177.1',
    namespace: {status: 'passed', argv: null, exitCode: 0, stderr: null},
    isolation: {profile: runtime.runtimeProfile, status: 'verified', checks: {}},
    authentication: {source: 'SKILLBENCH_CODEX_API_KEY', status: 'not_checked', evaluated: false, credentialPresent: null},
    blockers: [], checksNotRun: ['container authentication'], modelCalls: 0,
  });
  try {
    let stdout = '';
    const status = await runCli(['doctor', '--compatibility', '--json'], {
      projectRoot: packageRoot, stdout: text => { stdout += text; },
    });
    expect(status).toBe(0);
    expect(probe).toHaveBeenCalledWith(packageRoot, undefined, 'api-key', 'compatibility');
    expect(JSON.parse(stdout)).toMatchObject({compatibilityOnly: true, compatibilityReady: true, liveReady: false,
      live: {authentication: {evaluated: false}, modelCalls: 0}});
  } finally {
    probe.mockRestore();
  }
});

it('keeps native WSL opt-in separate from simulated runs', async () => {
  let stdout = '';
  const status = await runCli(['run', '--backend', 'wsl-native', '--json'], {
    projectRoot: packageRoot, stdout: text => { stdout += text; },
  });
  expect(status).toBe(2);
  expect(JSON.parse(stdout).error).toContain('Use --live');
});
