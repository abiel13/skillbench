import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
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
  for (const file of ['index.html', 'ui.js', 'ui.css']) assert(paths.includes('ui/' + file));
  assert(paths.includes('.dockerignore'));
  for (const name of ['Dockerfile', 'launch.mjs', 'preflight.mjs', 'wsl-native.py', 'config.toml', 'protected-canary.txt']) {
    assert(paths.includes(`examples/cart-zero/runtime/${name}`), `Missing runtime asset: ${name}`);
  }
  assert(paths.includes('examples/skills/boundary-testing/SKILL.md'));
  for (const file of ['.agents/plugins/marketplace.json', 'plugins/skillbench/plugin.json',
    'plugins/skillbench/skills/skillbench/SKILL.md', 'plugins/skillbench/assets/mark.png',
    'plugins/skillbench/runtime/lib/cli.js', 'plugins/skillbench/runtime/lib/ui-worker.js',
    'plugins/skillbench/runtime/ui/index.html', 'plugins/skillbench/runtime/examples/cart-zero/grader/check.mjs']) {
    assert(paths.includes(file), 'Missing plugin asset: ' + file);
  }
  assert(paths.every(path => /^(?:(?:package\.json|README\.md|LICENSE|CONTRIBUTING\.md|SECURITY\.md|AGENTS\.md|\.dockerignore|\.agents\/plugins\/marketplace\.json)$|docs\/|dist\/|examples\/|ui\/|plugins\/skillbench\/)/.test(path)
    && !/(^|\/)(?:\.env|\.skillbench|node_modules|\.git|auth\.json)/.test(path)), paths.join('\n'));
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
  const ui = spawn(process.execPath, [join(temp, 'node_modules', ...pack.name.split('/'), 'dist/cli.js'), 'ui', '--no-open', '--port', '0'], { cwd: temp, windowsHide: true });
  try {
    const url = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('UI startup timed out')), 15000);
      ui.stdout.on('data', chunk => {
        const match = /http:\/\/127\.0\.0\.1:\d+\//.exec(String(chunk));
        if (match) { clearTimeout(timer); resolve(match[0]); }
      });
      ui.once('error', error => { clearTimeout(timer); reject(error); });
      ui.once('exit', () => { clearTimeout(timer); reject(new Error('UI exited before startup')); });
    });
    const page = await (await fetch(url)).text();
    assert.match(page, /SkillBench workspace/);
    const token = /name="skillbench-token" content="([a-f0-9]+)"/.exec(page)?.[1];
    assert(token);
    const started = await fetch(url + 'api/start', { method: 'POST', headers: {
      origin: new URL(url).origin, 'content-type': 'application/json', 'x-skillbench-token': token,
    }, body: JSON.stringify({ mode: 'simulated', skill: 'bundled', requestId: 'a0000000-0000-4000-8000-000000000001' }) });
    assert.equal(started.status, 202);
    let active;
    for (let i = 0; i < 300; i++) {
      const result = await (await fetch(url + 'api/runs')).json();
      active = result.active;
      if (active?.done) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert(active?.done && !active.error && active.id, JSON.stringify(active));
    const saved = await (await fetch(url + 'api/runs/' + active.id)).json();
    assert.deepEqual(saved.attempts.map(a => a.score), [false, true]);
  } finally {
    const exited = new Promise(resolve => ui.once('exit', resolve));
    ui.kill();
    if (ui.exitCode === null) await exited;
  }
  console.log(JSON.stringify({ archive: pack.filename, bytes: pack.size, files: paths,
    outsideRepository: true, installedCLI: pack.version, simulated: true, outcomes: report.comparison.outcomes }));
} finally {
  if (dirname(resolve(temp)) === resolve(tmpdir()) && basename(temp).startsWith('skillbench-package-')) {
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}
