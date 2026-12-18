import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const temp = mkdtempSync(join(tmpdir(), 'skillbench-plugin-'));
let server;
try {
  const plugin = join(temp, 'installed-plugin');
  const workspace = join(temp, 'unrelated-workspace');
  cpSync(resolve('plugins/skillbench'), plugin, { recursive: true });
  mkdirSync(workspace);
  const cli = join(plugin, 'runtime/lib/cli.js');
  const version = spawnSync(process.execPath, [cli, '--version'], { cwd: workspace, encoding: 'utf8' });
  assert.equal(version.status, 0, version.stderr);
  assert.match(version.stdout, /^\d+\.\d+\.\d+/);
  server = spawn(process.execPath, [cli, 'ui', '--no-open', '--port', '0'], { cwd: workspace, windowsHide: true });
  const url = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Plugin UI startup timed out')), 15000);
    server.stdout.on('data', chunk => {
      const match = /http:\/\/127\.0\.0\.1:\d+\//.exec(String(chunk));
      if (match) { clearTimeout(timeout); resolve(match[0]); }
    });
    server.once('error', error => { clearTimeout(timeout); reject(error); });
    server.once('exit', () => { clearTimeout(timeout); reject(new Error('Plugin UI exited early')); });
  });
  const page = await (await fetch(url)).text();
  const token = /name="skillbench-token" content="([a-f0-9]+)"/.exec(page)?.[1];
  assert(token);
  const start = await fetch(url + 'api/start', {
    method: 'POST', headers: { origin: new URL(url).origin, 'content-type': 'application/json', 'x-skillbench-token': token },
    body: JSON.stringify({ mode: 'simulated', skill: 'bundled', requestId: 'a0000000-0000-4000-8000-000000000001' }),
  });
  assert.equal(start.status, 202);
  let active;
  for (let i = 0; i < 300; i++) {
    active = (await (await fetch(url + 'api/runs')).json()).active;
    if (active?.done) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert(active?.done && !active.error && active.id, JSON.stringify(active));
  const result = await (await fetch(url + 'api/runs/' + active.id)).json();
  assert.equal(result.simulated, true);
  assert.deepEqual(result.attempts.map(a => a.score), [false, true]);
  console.log('Standalone plugin UI and simulated grading passed in an unrelated workspace.');
} finally {
  if (server && server.exitCode === null) {
    const closed = new Promise(resolve => server.once('close', resolve));
    server.kill();
    await closed;
  }
  rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
}
