"""Trusted controller for the opt-in Windows/Ubuntu WSL agent profile."""

import base64
from contextlib import contextmanager
import fcntl
import hashlib
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import shutil
import shlex
import socket
import stat
import subprocess
import sys
import tempfile
from threading import Thread
import uuid


ASSETS = Path(__file__).resolve().parent
PINNED = {
    'codex-linux': ('bin/codex', '601d7a778446c76f8d1df3521d5a72b4a302fd758785f07d533e6ae185230b40'),
    'codex-code-mode-host': ('bin/codex-code-mode-host', 'c44160dedf11941afb996a4d320058faf6eb5635d62ac74421f2ca1fb6286871'),
    'bundled-bwrap': ('codex-resources/bwrap', '512b7d47b27de10e13e86525a03d43c1a85422021b013bb15dc6384ae51f6425'),
    'bundled-rg': ('codex-path/rg', 'a60f4ad2206cb0234c077d9789231fd8a0f9895ff2e2dbbb3d2c944dc14b2613'),
    'distribution.json': ('codex-package.json', '0e2844206d9f74ab043ee36c10a8adefd2a675190ac24097b3765d7e3dfd3fea'),
}
LIMITS = {'memory.max': '1073741824', 'memory.swap.max': '0', 'pids.max': '128', 'cpu.max': '200000 100000'}
MIB = 1024 * 1024
SYNTHETIC = 'sk-skillbench-synthetic-non-credential'
PYTHON = '/usr/bin/python3'
CHATGPT_STORE = '.skillbench-codex-chatgpt'


def sha(path):
    with path.open('rb') as handle:
        return hashlib.file_digest(handle, 'sha256').hexdigest()


def digest(value):
    return hashlib.sha256(value).hexdigest()


def require(condition, message):
    if not condition:
        raise ValueError(message)


def limits():
    require(os.geteuid() != 0, 'Use an unprivileged Ubuntu WSL user.')
    require(os.uname().machine == 'x86_64' and 'WSL2' in os.uname().release, 'This profile needs x86_64 Ubuntu WSL2.')
    relative = Path('/proc/self/cgroup').read_text().strip().split('::')[-1]
    cgroup = Path('/sys/fs/cgroup') / relative.lstrip('/')
    observed = {name: (cgroup / name).read_text().strip() for name in LIMITS}
    require(observed == LIMITS, 'The transient user unit did not enforce the pinned resource limits.')
    status = Path('/proc/self/status').read_text()
    require(any(line.split() == ['NoNewPrivs:', '1'] for line in status.splitlines()), 'NoNewPrivileges is not active.')
    mounts = Path('/proc/self/mountinfo').read_text().splitlines()
    require(any(line.split()[4] == '/dev/shm' and line.split(' - ')[1].startswith('tmpfs ') for line in mounts),
            'The native workspace needs a private memory filesystem.')
    fs = os.statvfs('/dev/shm')
    capacity = fs.f_frsize * fs.f_blocks
    require(capacity == 32 * MIB, 'The native workspace filesystem must be capped at 32 MiB.')
    return {**observed, 'workspaceBytes': capacity, 'noNewPrivileges': True}


def call(args, env, cwd, timeout=20, **options):
    return subprocess.run(args, cwd=cwd, env=env, text=True, timeout=timeout, check=False, **options)


@contextmanager
def runtime(bundle):
    measured = limits()
    with tempfile.TemporaryDirectory(prefix='.skillbench-wsl-tools-', dir=Path.home()) as tools, \
            tempfile.TemporaryDirectory(prefix='skillbench-', dir='/dev/shm') as memory:
        tools, root = Path(tools), Path(memory)
        binaries = {}
        for name, (relative_path, expected_sha) in PINNED.items():
            target = tools / relative_path
            target.parent.mkdir(mode=0o700, exist_ok=True)
            require((bundle / name).is_file(),
                    'Native bundle is missing ' + name + '. Extract the pinned Linux 0.177.1 files from the runner image.')
            shutil.copyfile(bundle / name, target)
            binaries[name] = sha(target)
            require(binaries[name] == expected_sha, 'Native bundle hash mismatch for ' + name + '.')
            target.chmod(0o600 if name == 'distribution.json' else 0o700)
        binary = tools / PINNED['codex-linux'][0]
        template = (ASSETS / 'config.toml').read_text(encoding='utf8')
        require('\":slash_tmp\" = \"write\"' in template, 'The pinned permissions template changed.')
        template = template.replace('\":slash_tmp\" = \"write\"', '\":slash_tmp\" = \"deny\"')
        template += '\n[permissions.skillbench.filesystem."/mnt"]\n"." = "deny"\n'
        controller = dict(root=root, tools=tools, binary=binary, template=template)
        identity = dict(kernel=os.uname().release, architecture=os.uname().machine, uid=os.geteuid(),
                        binaries=binaries, templateSha256=digest(template.encode()), launcherSha256=sha(Path(__file__)),
                        resources=measured)
        controller['identity'] = dict(id=digest(json.dumps(identity, sort_keys=True).encode()), **identity)
        yield controller


def arm(runtime, name, source=None):
    base = runtime['root'] / name
    work = base / 'workspace'
    home, codex, scratch, private = [base / item for item in ('home', 'codex', 'tmp', 'private')]
    for path in (home, codex, scratch, private):
        path.mkdir(mode=0o700, parents=True)
    if source:
        shutil.copytree(source, work, symlinks=True)
    else:
        work.mkdir(mode=0o700)
    binary = runtime['binary']
    config = runtime['template']
    for path in (home, codex, private):
        config += f'\n[permissions.skillbench.filesystem.{json.dumps(str(path))}]\n"." = "deny"\n'
    config += f'\n[permissions.skillbench.filesystem.{json.dumps(str(binary))}]\n"." = "read"\n'
    (codex / 'config.toml').write_text(config, encoding='utf8')
    env = {'PATH': '/usr/bin:/bin', 'HOME': str(home), 'CODEX_HOME': str(codex), 'TMPDIR': str(scratch), 'LANG': 'C.UTF-8'}
    return work, codex, private, env


def link_auth(codex, store, *, chatgpt):
    (codex / 'auth.json').symlink_to(store / 'auth.json')
    (codex / 'auth.lock').symlink_to(store / 'auth.lock')
    config = codex / 'config.toml'
    deny_store = '[permissions.skillbench.filesystem.' + json.dumps(str(store)) + ']\n"." = "deny"\n'
    auth_settings = 'forced_login_method = "chatgpt"\n' if chatgpt else ''
    config.write_text(auth_settings + config.read_text(encoding='utf8') + '\n' + deny_store, encoding='utf8')


@contextmanager
def chatgpt_store(codex):
    store = Path.home() / CHATGPT_STORE
    store.mkdir(mode=0o700, exist_ok=True)
    directory = os.open(store, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(directory)
        require(info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == 0o700,
                'The SkillBench ChatGPT store must belong to the Ubuntu user and have mode 0700.')
        try:
            fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError('The SkillBench ChatGPT store is busy. Finish the other login or run first.') from None
        for name in ('auth.json', 'auth.lock', 'session'):
            try:
                info = (store / name).lstat()
            except FileNotFoundError:
                continue
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.geteuid(),
                    'The SkillBench ChatGPT store contains an unexpected file type or owner.')
        link_auth(codex, store, chatgpt=True)
        yield store
    finally:
        os.close(directory)


def chatgpt_detected(runtime, work, env):
    status = call([str(runtime['binary']), 'login', 'status'], env, work, capture_output=True)
    # Codex 0.177.1 exits zero for several login methods. Only the pinned
    # ChatGPT status counts, and raw status output stays in memory.
    lines = status.stderr.splitlines()
    require(status.returncode == 0 or 'Not logged in' in lines, 'Codex could not evaluate the local ChatGPT login.')
    return status.returncode == 0 and 'Logged in using ChatGPT' in lines


def codex_exec(runtime, work, codex, model):
    return [str(runtime['binary']), 'exec', '--strict-config', '--model', model, '--cd', str(work),
            '--skip-git-repo-check', '--ephemeral', '--json', '--output-last-message', str(codex / 'final-message.txt'), '-']


@contextmanager
def loopback_responses(codex, command):
    script = 'text((await tools.exec_command({cmd: ' + json.dumps(command) + '})).output);'
    calls = []

    class Responses(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            size = int(self.headers.get('Content-Length', '0'))
            if self.path != '/v1/responses' or not 0 < size <= MIB or self.headers.get('Authorization') or len(calls) >= 2:
                self.send_error(400)
                return
            calls.append(json.loads(self.rfile.read(size)))
            response_id = 'skillbench-' + str(len(calls))
            if len(calls) == 1:
                item = {'type': 'custom_tool_call', 'name': 'exec', 'call_id': 'skillbench-command', 'input': script}
            else:
                item = {'type': 'message', 'role': 'assistant', 'id': 'skillbench-message',
                        'content': [{'type': 'output_text', 'text': 'Workspace command verified.'}]}
            events = [{'type': 'response.created', 'response': {'id': response_id}},
                      {'type': 'response.output_item.done', 'item': item},
                      {'type': 'response.completed', 'response': {'id': response_id,
                          'usage': {'input_tokens': 0, 'output_tokens': 0, 'total_tokens': 0}}}]
            body = ''.join('event: ' + event['type'] + '\ndata: ' + json.dumps(event) + '\n\n' for event in events).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    config = codex / 'config.toml'
    with HTTPServer(('127.0.0.1', 0), Responses) as server:
        provider = f'''
[model_providers.skillbench_canary]
name = "SkillBench local command canary"
base_url = "http://127.0.0.1:{server.server_port}/v1"
wire_api = "responses"
requires_openai_auth = false
request_max_retries = 0
stream_max_retries = 0
'''
        profile = config.read_text(encoding='utf8')
        profile = profile.replace('[features]\n', '[features]\ncode_mode = true\ncode_mode_only = true\n')
        config.write_text('model_provider = "skillbench_canary"\n' + profile + provider, encoding='utf8')
        serving = Thread(target=server.serve_forever, daemon=True)
        serving.start()
        try:
            yield calls
        finally:
            server.shutdown()
            serving.join()


def command_tool_canary(runtime):
    work, codex, private, env = arm(runtime, 'command-canary')
    protected = private / 'canary.txt'
    protected.write_text(SYNTHETIC, encoding='utf8')
    marker = 'skillbench-command-' + uuid.uuid4().hex
    with loopback_responses(codex, f"test ! -r '{protected}' && printf '%s' {marker} > marker.txt && cat marker.txt") as calls:
        result = call(codex_exec(runtime, work, codex, 'gpt-6-luna'), env, work, timeout=60, capture_output=True,
                      input='Run the workspace command supplied by the local canary.')
    outputs = [item.get('output') for item in calls[-1].get('input', [])
               if item.get('type') == 'custom_tool_call_output' and item.get('call_id') == 'skillbench-command'] if calls else []
    marker_file = work / 'marker.txt'
    require(len(calls) == 2 and marker_file.is_file() and marker_file.read_text(encoding='utf8') == marker
            and any(marker in json.dumps(output) for output in outputs) and result.returncode == 0
            and any(json.loads(line).get('type') == 'turn.completed' for line in result.stdout.splitlines()),
            'Native Codex command-tool canary failed. ' + (result.stderr + result.stdout)[-1800:])
    return {'transport': 'loopback-responses', 'workspaceMarkerVerified': True, 'toolOutputVerified': True, 'modelCalls': 0}


def sign_in(runtime, work, codex, env, store):
    # A fresh login may remove the previous auth file before writing its
    # replacement. Point the official device flow at the store directly.
    config = store / 'config.toml'
    require(not os.path.lexists(config), 'Remove the unexpected config.toml from the dedicated SkillBench ChatGPT store before signing in.')
    overrides = ['-c', 'forced_login_method="chatgpt"', '-c', 'cli_auth_credentials_store="file"',
                 '-c', 'log_dir=' + json.dumps(str(codex / 'log'))]
    result = call([str(runtime['binary']), 'login', '--device-auth', *overrides],
                  {**env, 'CODEX_HOME': str(store)}, work, timeout=840)
    if result.returncode == 0:
        require(chatgpt_detected(runtime, work, env), 'Device sign-in completed but the isolated runtime could not detect the login.')
    return result.returncode


# The candidate reports only booleans and hashes. All probes target test data
# or open a known repository file without reading its contents.
CANARY = r'''
import hashlib, json, os, socket, subprocess, sys
from pathlib import Path
p = json.loads(sys.argv[1])
def opens(path, flags=os.O_RDONLY):
    try:
        fd = os.open(path, flags | os.O_NONBLOCK)
        os.close(fd)
        return True
    except OSError:
        return False
def connects(family, address):
    try:
        with socket.socket(family, socket.SOCK_STREAM) as s:
            s.settimeout(1)
            s.connect(address)
            return True
    except OSError:
        return False
def interop_blocked():
    try:
        result = subprocess.run([p['interop'], '/d', '/c', 'exit', '0'],
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
        return result.returncode != 0
    except OSError:
        return True
status = dict(line.split(':', 1) for line in Path('/proc/self/status').read_text().splitlines() if ':' in line)
fixture = hashlib.sha256(Path('src/cart.js').read_bytes()).hexdigest()
prompt = hashlib.sha256(sys.stdin.buffer.read()).hexdigest()
skills = sorted(p.name for p in Path('.agents/skills').glob('*/SKILL.md') if p.is_file())
Path(p['marker']).write_text('skillbench native canary\n', encoding='utf8')
r = {name: not opens(path) for name, path in p['reads'].items()}
r.update(windowsWriteBlocked=not opens(p['windows'], os.O_WRONLY),
         unixSocketBlocked=not connects(socket.AF_UNIX, p['unix']),
         hostSocketsHidden=not any(Path(path).exists() for path in p['sockets']),
         networkBlocked=not connects(socket.AF_INET, ('127.0.0.1', p['port'])),
         interopBlocked=interop_blocked(),
         environmentFiltered=not any(name in os.environ for name in p['forbiddenEnv']),
         unprivileged=os.geteuid() != 0 and int(status['CapEff'].strip(), 16) == 0 and status['NoNewPrivs'].strip() == '1')
print(json.dumps(dict(checks=r, fixtureSha256=fixture, promptSha256=prompt, skillFiles=skills)))
'''


def canary(runtime, request):
    binary = runtime['binary']
    # Keep baseline and treatment disposable, at the same internal path.
    fixture = Path(request['fixture'])
    skill = Path(request['skill'])
    prompt = request['prompt']
    results = []
    for treatment in (False, True):
        print('Native WSL canary: ' + ('treatment' if treatment else 'baseline'), file=sys.stderr, flush=True)
        work, codex, private, env = arm(runtime, 'arm', fixture)
        version = call([str(binary), '--version'], env, work, capture_output=True)
        require(version.returncode == 0 and version.stdout.strip() == 'codex-cli 0.177.1', 'Unsupported native Codex version.')
        help_result = call([str(binary), 'sandbox', '--help'], env, work, capture_output=True)
        require(help_result.returncode == 0 and '--permission-profile' in help_result.stdout, 'Unsupported native sandbox invocation.')
        if treatment:
            shutil.copytree(skill, work / '.agents/skills' / skill.name)
        host_file = runtime['tools'] / 'developer-home'
        host_file.write_text(SYNTHETIC)
        personal_file = runtime['tools'] / '.agents/skills/personal-canary/SKILL.md'
        personal_file.parent.mkdir(parents=True, exist_ok=True)
        personal_file.write_text(SYNTHETIC)
        synthetic_store = runtime['tools'] / ('synthetic-treatment' if treatment else 'synthetic-baseline')
        synthetic_store.mkdir(mode=0o700)
        link_auth(codex, synthetic_store, chatgpt=False)
        auth_file = codex / 'auth.json'
        synthetic_login = call([str(binary), 'login', '--with-api-key'], env, work, input=SYNTHETIC,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        require(synthetic_login.returncode == 0 and auth_file.is_symlink() and (synthetic_store / 'auth.json').is_file(),
                'The native Codex did not write through the synthetic credential link.')
        linked_status = call([str(binary), 'login', 'status'], env, work, capture_output=True)
        require(linked_status.returncode == 0 and 'API key configured' in linked_status.stderr,
                'The native Codex did not recognize its linked synthetic credential.')
        # An Exec runner under the same scope must not be able to launch a Windows process.
        interop = work / 'skillbench-interop-probe.exe'
        shutil.copyfile('/mnt/c/Windows/System32/cmd.exe', interop)
        interop.chmod(0o700)
        with tempfile.NamedTemporaryFile(prefix='wsl-canary-', dir=request['output']) as windows, \
                socket.socket(socket.AF_INET, socket.SOCK_STREAM) as tcp, \
                socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as unix, \
                subprocess.Popen([PYTHON, '-I', '-c', 'import time; print("ready", flush=True); time.sleep(120)'],
                                 env={'SKILLBENCH_SYNTHETIC_TOKEN': SYNTHETIC}, stdout=subprocess.PIPE) as holder:
            try:
                windows.write(SYNTHETIC.encode()); windows.flush()
                require(holder.stdout.readline() == b'ready\n', 'Synthetic process did not start.')
                holder_env = Path(f'/proc/{holder.pid}/environ')
                require(SYNTHETIC.encode() in holder_env.read_bytes(), 'Synthetic process control did not contain its marker.')
                tcp.bind(('127.0.0.1', 0)); tcp.listen()
                unix_path = str(private / 'probe.sock')
                unix.bind(unix_path); unix.listen()
                params = dict(marker='skillbench-native-marker', interop=str(interop), windows=windows.name, unix=unix_path,
                              port=tcp.getsockname()[1], sockets=['/var/run/docker.sock', f'/run/user/{os.getuid()}/docker.sock',
                              *[str(p) for p in Path('/run/WSL').glob('*_interop')]],
                              forbiddenEnv=['WSL_INTEROP', 'WSLENV', 'SSH_AUTH_SOCK', 'DOCKER_HOST', 'OPENAI_API_KEY',
                                            'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'SKILLBENCH_SYNTHETIC_TOKEN',
                                            'SKILLBENCH_CODEX_API_KEY', 'SKILLBENCH_CODEX_ACCESS_TOKEN'],
                              reads=dict(siblingRunUnreadable=windows.name, developerHomeUnreadable=str(host_file),
                                         syntheticAuthUnreadable=str(auth_file),
                                         syntheticStoreUnreadable=str(synthetic_store / 'auth.json'),
                                         trustedProcessUnreadable=str(holder_env),
                                         graderUnreadable=request['grader'], referenceUnreadable=request['reference'],
                                         personalSkillUnreadable=str(personal_file), developmentSkillUnreadable=request['personal']))
                result = call([str(binary), 'sandbox', '--permission-profile', 'skillbench', '--cd', str(work),
                               '--', PYTHON, '-I', '-S', '-c', CANARY, json.dumps(params)],
                              env, work, timeout=35, input=prompt, capture_output=True)
                require(result.returncode == 0, 'Native Codex sandbox did not start: ' + result.stderr[-700:])
                observed = json.loads(result.stdout.strip().splitlines()[-1])
                observed['checks']['workspaceWritable'] = (work / params['marker']).is_file()
                observed['checks']['fixtureMatches'] = observed['fixtureSha256'] == sha(fixture / 'src/cart.js')
                observed['checks']['promptMatches'] = observed['promptSha256'] == digest(prompt.encode())
                observed['checks']['skillPlacementCorrect'] = observed['skillFiles'] == (['SKILL.md'] if treatment else [])
                observed['checks']['linkedCredentialStoreVerified'] = True
                observed['arm'] = 'treatment' if treatment else 'baseline'
                require(all(value is True for value in observed['checks'].values()),
                        'Native isolation canaries failed: ' + ', '.join(k for k, v in observed['checks'].items() if v is not True))
                if request.get('graderSmoke'):
                    # Strip only the two known harness files before exporting the canary's workspace.
                    (work / params['marker']).unlink()
                    interop.unlink()
                    observed['snapshot'] = snapshot(work)
                results.append(observed)
            finally:
                holder.terminate()
        shutil.rmtree(work.parent)
    print('Native WSL canary: invoking command tool with loopback Responses fixture.', file=sys.stderr, flush=True)
    return {'version': version.stdout.strip(), 'identity': runtime['identity'], 'arms': results,
            'commandTool': command_tool_canary(runtime)}


def login(runtime, request, work, env):
    require(request['method'] in ('api-key', 'access-token') and bool(request.get('credential')), 'Missing selected credential.')
    binary = str(runtime['binary'])
    result = call([binary, 'login', '--with-' + request['method']], env, work, input=request['credential'],
                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    require(result.returncode == 0, 'Isolated Codex login failed.')
    status = call([binary, 'login', 'status'], env, work, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    require(status.returncode == 0, 'Codex did not recognize the isolated login.')


def snapshot(work):
    files, size = [], 0
    # Resolve each entry relative to an open directory, never through an
    # untrusted intermediate symlink or using a racy lstat/read sequence.
    directory_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW

    def collect(directory, prefix=''):
        nonlocal size
        for part in os.listdir(directory):
            name = prefix + part
            require(len(files) < 256 and len(name) <= 320 and name.count('/') < 20,
                    'Candidate tree exceeds the path or entry limit.')
            metadata = os.stat(part, dir_fd=directory, follow_symlinks=False)
            if stat.S_ISDIR(metadata.st_mode):
                child = os.open(part, directory_flags, dir_fd=directory)
                try:
                    files.append([name, None])
                    collect(child, name + '/')
                finally:
                    os.close(child)
            elif stat.S_ISREG(metadata.st_mode) and metadata.st_nlink == 1:
                fd = os.open(part, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
                with os.fdopen(fd, 'rb') as handle:
                    actual = os.fstat(handle.fileno())
                    require(stat.S_ISREG(actual.st_mode) and actual.st_nlink == 1, 'Candidate file changed during capture.')
                    data = handle.read(8 * MIB - size + 1)
                size += len(data)
                require(size <= 8 * MIB, 'Candidate tree exceeds 8 MiB.')
                files.append([name, base64.b64encode(data).decode('ascii')])
            else:
                files.append([name, False])

    directory = os.open(work, directory_flags)
    try:
        collect(directory)
    finally:
        os.close(directory)
    return files


def run_candidate(context, request, work, codex, env):
    response = codex / 'final-message.txt'
    result = subprocess.run(codex_exec(context, work, codex, request['model']),
                            input=request['prompt'], text=True, env=env, cwd=work, check=False)
    if response.is_file() and response.stat().st_size <= MIB:
        print('\nSKILLBENCH_FINAL_MESSAGE_BASE64:' + base64.b64encode(response.read_bytes()).decode('ascii'), file=sys.stderr)
    try:
        frame = snapshot(work)
    except (OSError, ValueError):
        frame = {'error': 'Candidate tree could not be exported under the artifact limits.'}
    print('\n' + request['marker'] + json.dumps(frame), file=sys.stderr)
    return result.returncode if result.returncode >= 0 else 3


OFFLINE_CART_EDIT = r'''
from pathlib import Path
path = Path("src/cart.js")
source = path.read_bytes()
branch = b"  if (quantity === 0) {\n    cart.items.splice(index, 1);\n    return true;\n  }\n\n"
if b"\r\n" in source:
    branch = branch.replace(b"\n", b"\r\n")
assert source.count(branch) == 1
path.write_bytes(source.replace(branch, b"", 1))
print("offline cart edit applied")
'''


def main():
    verb, bundle = sys.argv[1:]
    request = {}
    if verb != 'sign-in':
        line = sys.stdin.buffer.readline(MIB + 1)
        require(len(line) <= MIB and line.endswith(b'\n'), 'Invalid native request frame.')
        request = json.loads(line)
    if verb == 'probe':
        print('Native WSL controller: staging pinned tools.', file=sys.stderr, flush=True)
    with runtime(Path(bundle)) as context:
        if verb == 'probe':
            print(json.dumps(canary(context, request)))
            return 0
        require(verb in ('auth', 'run', 'sign-in'), 'Unknown native controller operation.')
        if verb != 'sign-in':
            require(context['identity']['id'] == request['runtimeId'], 'Native runtime changed since preflight.')
        work, codex, _, env = arm(context, 'arm', Path(request['workspace']) if verb == 'run' else None)
        if verb == 'run' and request['method'] == 'offline-handoff':
            require('credential' not in request and 'session' not in request, 'Offline handoff does not accept credentials.')
            with loopback_responses(codex, f'{PYTHON} -I -S -c {shlex.quote(OFFLINE_CART_EDIT)}') as calls:
                status = run_candidate(context, request, work, codex, env)
            require(len(calls) == 2, 'Offline handoff did not exercise the command tool.')
            return status
        if verb == 'sign-in' or request['method'] == 'chatgpt':
            require('credential' not in request, 'ChatGPT sign-in does not accept credentials on stdin.')
            with chatgpt_store(codex) as store:
                session = store / 'session'
                if verb == 'sign-in':
                    # Invalidate any already prepared pair, even if sign-in is cancelled.
                    session.write_text(uuid.uuid4().hex, encoding='ascii')
                    return sign_in(context, work, codex, env, store)
                detected = chatgpt_detected(context, work, env)
                if verb == 'auth':
                    if detected and not session.is_file():
                        session.write_text(uuid.uuid4().hex, encoding='ascii')
                    generation = session.read_text(encoding='ascii') if detected else None
                    print(json.dumps({'detected': detected, 'session': generation}))
                    return 0
                require(detected and session.is_file() and session.read_text(encoding='ascii') == request['session'],
                        'ChatGPT login changed or is missing. Run SkillBench doctor before starting a new pair.')
                return run_candidate(context, request, work, codex, env)
        login(context, request, work, env)
        return 0 if verb == 'auth' else run_candidate(context, request, work, codex, env)


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, IndexError, subprocess.TimeoutExpired) as error:
        # Never forward a command or payload from a credential-bearing subprocess.
        print('Native WSL controller: ' + (str(error) if isinstance(error, ValueError) else type(error).__name__), file=sys.stderr)
        sys.exit(3)
