import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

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
    expect(result.stdout).toContain('help is the only implemented behavior');
    expect(result.stdout).not.toContain('Commands:');
  });
});
