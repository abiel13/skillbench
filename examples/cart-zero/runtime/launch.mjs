import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { once } from 'node:events';

// The controller passes secrets through stdin only. No secret in argv, Docker
// metadata or the environment of a generated command.
const request = JSON.parse(readFileSync(0, 'utf8'));
cpSync('/opt/skillbench/config.toml', '/run/codex-home/config.toml');
if (!['api-key', 'access-token'].includes(request.method) || typeof request.credential !== 'string' || !request.credential.trim()) {
  process.stderr.write('Missing or invalid SkillBench authentication request.\n');
  process.exit(3);
}
const login = spawnSync('codex', ['login', '--with-' + request.method], {
  input: request.credential, timeout: 20000,
  stdio: ['pipe', 'ignore', 'ignore'],
});
if (login.status !== 0) {
  process.stderr.write('Codex could not initialize the selected isolated authentication method.\n');
  process.exit(3);
}
if (process.argv[2] === 'auth') {
  // The new tmpfs starts empty and only the explicitly selected login ran.
  // Login status may contain a partial credential. Never capture its text.
  const result = spawnSync('codex', ['login', 'status'], {
    stdio: 'ignore', timeout: 15000,
  });
  if (result.status !== 0) {
    process.stderr.write(result.error?.code === 'ETIMEDOUT'
      ? 'Codex login status timed out in the isolated runtime.\n'
      : 'Codex did not recognize the isolated login.\n');
  }
  process.exit(result.status === 0 ? 0 : 3);
}

cpSync('/inputs', '/workspace', { recursive: true, errorOnExist: true, force: false });
const response = '/run/codex-home/final-message.txt';
const child = spawn('codex', [
  'exec', '--strict-config', '--model', request.model, '--cd', '/workspace',
  '--skip-git-repo-check', '--ephemeral', '--json', '--output-last-message', response, '-',
], { stdio: ['pipe', 'inherit', 'inherit'], detached: true });
const closed = once(child, 'close');
process.on('SIGTERM', () => {
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
});
child.stdin.on('error', (error) => { if (error.code !== 'EPIPE') throw error; });
child.stdin.end(request.prompt);
const [code] = await closed;
if (existsSync(response) && lstatSync(response).isFile() && lstatSync(response).size <= 1024 * 1024) {
  process.stderr.write('\nSKILLBENCH_FINAL_MESSAGE_BASE64:' + readFileSync(response).toString('base64') + '\n');
}

// Serialize only bounded regular files. The controller validates every path
// again. No tar extraction, links, devices or host-writable bind mounts.
const files = [];
let bytes = 0;
function collect(path) {
  for (const name of readdirSync(path || '.')) {
    const file = path ? path + '/' + name : name;
    const stat = lstatSync(file);
    if (files.length >= 256 || file.length > 320 || file.split('/').length > 20) {
      throw new Error('Candidate tree exceeds the path or entry limit.');
    }
    if (stat.isDirectory()) {
      files.push([file, null]);
      collect(file);
    } else if (stat.isFile() && stat.nlink === 1) {
      bytes += stat.size;
      if (bytes > 8 * 1024 * 1024) throw new Error('Candidate tree exceeds 8 MiB.');
      files.push([file, readFileSync(file).toString('base64')]);
    } else {
      files.push([file, false]);
    }
  }
}
try {
  collect('');
  process.stderr.write('\n' + request.marker + JSON.stringify(files) + '\n');
} catch (error) {
  process.stderr.write('\n' + request.marker + JSON.stringify({ error: error.message }) + '\n');
}
process.exitCode = code ?? 3;
