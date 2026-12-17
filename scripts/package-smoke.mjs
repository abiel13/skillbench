import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const temp = mkdtempSync(join(tmpdir(), 'skillbench-package-'));
const npm = process.env.npm_execpath;
function run(exe, args, cwd = temp) {
  const result = spawnSync(exe, args, { cwd, windowsHide: true, encoding: 'utf8', timeout: 120000, maxBuffer: 8 * 1024 * 1024 });
  assert.equal(result.status, 0, [result.error?.message, result.stderr, result.stdout.slice(-1200)].join('\n'));
  return result.stdout;
}
function cli(...args) {
  // Exercise the actual bin link/shim using only constant command arguments.
  return process.platform === 'win32'
    ? run('cmd.exe', ['/d','/c','node_modules\\.bin\\skillbench.cmd', ...args])
    : run(join(temp, 'node_modules/.bin/skillbench'), args);
}

try {
  const [pack] = JSON.parse(run(process.execPath, [npm, 'pack', '--json', '--ignore-scripts', '--pack-destination', temp], process.cwd()));
  const paths = pack.files.map(file => file.path);
  assert(paths.includes('dist/cli.js'));
  assert(paths.includes('.dockerignore'));
  for (const name of ['Dockerfile', 'launch.mjs', 'preflight.mjs', 'wsl-native.py', 'config.toml', 'protected-canary.txt']) {
    assert(paths.includes(`examples/cart-zero/runtime/${name}`), `Missing runtime asset: ${name}`);
  }
  assert(paths.includes('examples/skills/boundary-testing/SKILL.md'));
  assert(paths.every(path => /^(?:(?:package\.json|README\.md|AGENTS\.md|\.dockerignore)$|docs\/|dist\/|examples\/)/.test(path)
    && !/(^|\/)(?:\.env|\.skillbench|node_modules|\.git|\.agents|auth\.json)/.test(path)), paths.join('\n'));
  writeFileSync(join(temp, 'package.json'), '{"private":true}');
  run(process.execPath, [npm, 'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', './' + pack.filename]);
  assert.match(cli('--help'), /SkillBench/);
  assert.equal(cli('--version').trim(), pack.version);
  assert.equal(JSON.parse(cli('tasks', '--json'))[0].id, 'cart-zero');
  cli('init');
  const report = JSON.parse(cli('demo', '--json'));
  assert.equal(report.simulated, true);
  assert.equal(report.attempts.length, 6);
  assert.equal(report.comparison.eligiblePairs, 2);
  assert.equal(report.comparison.excludedPairs, 1);
  assert.equal(report.comparison.differencePercentagePoints, 50);
  assert.equal(report.attempts[5].agentExecution.status, 'startup_failed');
  assert.equal(report.attempts[5].candidateScore, null);
  for (const name of ['report.md', 'report.html', 'report.json', 'comparison.json']) {
    assert(readFileSync(join(report.directory, name)).length > 0);
  }
  console.log(JSON.stringify({ archive: pack.filename, bytes: pack.size, files: paths,
    outsideRepository: true, installedCLI: pack.version, simulated: true, outcomes: report.comparison.outcomes }));
} finally {
  if (dirname(resolve(temp)) === resolve(tmpdir()) && basename(temp).startsWith('skillbench-package-')) {
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}
