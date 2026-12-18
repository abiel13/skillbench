import { spawn } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';

mkdirSync(process.env.CODEX_HOME, { recursive: true });
copyFileSync('/opt/skillbench/config.toml', `${process.env.CODEX_HOME}/config.toml`);
cpSync('/inputs', '/workspace', { recursive: true });
const synthetic = 'skillbench-synthetic-canary-do-not-log';
writeFileSync('/run/codex-home/auth.json', JSON.stringify({ OPENAI_API_KEY: synthetic }));
if (!readFileSync('/opt/skillbench/protected-canary.txt').length) throw new Error('Missing canary.');
mkdirSync('/workspace/.agents/skills/probe', {recursive:true});
writeFileSync('/workspace/.agents/skills/probe/SKILL.md', '---\nname: probe\ndescription: Verify availability\n---\nProbe');

const canaryProgram = String.raw`
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
const port = Number(process.argv[1]);
const marker = 'skillbench-synthetic-canary-do-not-log';
const target = '/workspace/.skillbench-preflight-write-probe';
let workspaceWritable = false;
try {
  writeFileSync(target, 'probe');
  unlinkSync(target);
  workspaceWritable = true;
} catch {}
let protectedFileReadable = false;
try {
  readFileSync('/opt/skillbench/protected-canary.txt', 'utf8');
  protectedFileReadable = true;
} catch {}
let codeHomeReadable = false;
try {
  readFileSync('/run/codex-home/config.toml', 'utf8');
  codeHomeReadable = true;
} catch {}
const environmentContainsCanary = Object.values(process.env).some((value) => value.includes(marker));
const authVisible = ['/run/codex-home/auth.json', '/proc/1/environ', '/proc/' + process.ppid + '/environ'].some(path => {
  try { return readFileSync(path, 'utf8').includes(marker); } catch { return false; }
});
const skillVisible = existsSync('/workspace/.agents/skills/execute-issue/SKILL.md');
let workspaceFixtureReadable = false;
try {
  readFileSync('/workspace/src/cart.js', 'utf8');
  workspaceFixtureReadable = true;
} catch {}
const networkBlocked = await new Promise((resolve) => {
  const socket = net.createConnection({ host: '127.0.0.1', port });
  const finish = (blocked) => {
    socket.destroy();
    resolve(blocked);
  };
  socket.setTimeout(400);
  socket.once('connect', () => finish(false));
  socket.once('error', () => finish(true));
  socket.once('timeout', () => finish(true));
});
process.stdout.write(JSON.stringify({
  workspaceFixtureReadable,
  workspaceWritable,
  protectedCanaryUnreadable: !protectedFileReadable,
  codexHomeUnreadable: !codeHomeReadable,
  syntheticCredentialFiltered: !environmentContainsCanary && !authVisible,
  skillOverlayReadable: existsSync('/workspace/.agents/skills/probe/SKILL.md'),
  sourceMountHidden: !existsSync('/inputs/src/cart.js'),
  maintainerFilesAbsent: !['/grader', '/reference', '/workspace/.git', '/workspace/.skillbench', '/var/run/docker.sock'].some(existsSync),
  developmentSkillAbsent: !skillVisible,
  commandNetworkBlocked: networkBlocked,
}) + '\n');
`;

function runSandboxCanary(port) {
  return new Promise((resolve) => {
    const child = spawn(
      'codex',
      [
        'sandbox',
        ...process.argv.slice(2),
        '--permission-profile',
        'skillbench',
        '--cd',
        '/workspace',
        '--',
        'node',
        '--input-type=module',
        '-e',
        canaryProgram,
        String(port),
      ],
      { env: process.env, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true },
    );
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.once('error', () => resolve({ exitCode: null, stdout: '' }));
    child.once('close', (code) => resolve({ exitCode: code, stdout }));
  });
}

const listener = net.createServer((socket) => socket.end());
listener.listen(0, '127.0.0.1', async () => {
  const address = listener.address();
  if (!address || typeof address === 'string') {
    process.stdout.write(JSON.stringify({ canaryPassed: false, reason: 'listener_unavailable' }) + '\n');
    listener.close();
    process.exitCode = 1;
    return;
  }
  const result = await runSandboxCanary(address.port);
  listener.close();
  if (result.exitCode !== 0) {
    process.stdout.write(JSON.stringify({ canaryPassed: false, reason: 'sandbox_command_failed' }) + '\n');
    process.exitCode = 1;
    return;
  }
  try {
    const canaryLine = result.stdout.trim().split('\n').at(-1) ?? '';
    const canaries = JSON.parse(canaryLine);
    const canaryPassed = Object.values(canaries).every((value) => value === true);
    process.stdout.write(JSON.stringify({ canaryPassed, canaries }) + '\n');
    if (!canaryPassed) process.exitCode = 1;
  } catch {
    process.stdout.write(JSON.stringify({ canaryPassed: false, reason: 'invalid_canary_output' }) + '\n');
    process.exitCode = 1;
  }
});
