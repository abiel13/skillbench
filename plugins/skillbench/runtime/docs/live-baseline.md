# Live cart-zero experiments

The supported target is a local Linux/amd64 Docker Engine, including Docker Desktop in Linux mode when its isolation checks pass. Docker must support non-root nested Codex sandboxing, local file sharing, read-only mounts and tmpfs. A managed shell can deny Docker socket access even when an ordinary terminal works. Use a trusted Docker daemon and build the image from the reviewed package. Never bypass the sandbox to make a probe pass.

## From the source repository

Use a terminal with access to the intended Docker backend. Build the pinned image if it is missing, then check the environment. For an installation under `node_modules`, run the build command in the installed `skillbench` directory and use the installed `skillbench` binary in place of `npm run dev --` in your experiment directory.

```sh
npm run dev -- doctor --compatibility --json
```

This command ignores configured credentials and makes zero model calls. Exit `0` and `compatibilityReady: true` mean the credential-free checks passed. `liveReady` remains false because authentication was not evaluated. Exit `3` means a runtime prerequisite failed. Exit `2` means local setup or inputs failed validation. Inspect `live.firstFailure` for the first runtime blocker and `live.checksNotRun` for gates it prevented. If the image is missing, run `npm run build:cart-zero-runtime` once and repeat the check.

- `live.namespace` records the actual pinned Codex sandbox running `node --version` under the live container profile, including its command arguments, process exit code and diagnostic stderr.
- `live.isolation` records the remaining filesystem, network and synthetic credential canaries. When the namespace probe fails, those canaries are `not_run` and their individual results are null.
- `live.authentication.evaluated` records whether the isolated login check ran. Use ordinary `doctor --auth METHOD --json` for that check after compatibility passes.

If the engine is unreachable on Windows, run `docker desktop start`, then `docker info --format '{{.OSType}}'` from an ordinary terminal. Wait for `linux` before building. If Bubblewrap cannot create a namespace, the container reached Codex but could not start its sandbox. A bare WSL namespace probe passing does not verify Docker. Docker syscall restrictions and kernel or other runtime policy can all produce a permission denial, so the error alone does not identify which layer enforced it. Run the compatibility command on a trusted Linux/amd64 Docker backend that can host the nested Codex sandbox with the existing restrictions. [Codex sandbox documentation](https://learn.chatgpt.com/docs/sandboxing?surface=cli) · [Docker seccomp documentation](https://docs.docker.com/engine/security/seccomp/)

## Select authentication

| Method | When to use it | Billing and setup |
| --- | --- | --- |
| `--auth api-key` (default) | Dedicated OpenAI Platform API key for the selected model | Platform usage charges. Set `SKILLBENCH_CODEX_API_KEY` in the current terminal. |
| `--auth access-token` | Explicitly provisioned ChatGPT Enterprise Codex access token with Codex Local access | ChatGPT workspace entitlements and limits apply. Requires workspace permission to create a token. Set `SKILLBENCH_CODEX_ACCESS_TOKEN` in the current terminal. |

Both use supported [Codex login commands](https://learn.chatgpt.com/docs/auth) and a fresh credential store in container memory. There is no fallback between methods. Preflight recognizes local credential setup without running a model. Model access, quota and server-side authorization are tested only by a real attempt.

For a ChatGPT plan, use the Ubuntu WSL backend and the isolated sign-in below. The Docker agent backend uses short-lived credential stores and accepts the two methods in the table.

Prompt for the selected credential without echoing it. Replace the model ID with one available to that credential. For Enterprise access tokens, change `$authMethod` to `access-token` in both the diagnostic and the run.

```powershell
$authMethod = 'api-key'
$credentialSource = if ($authMethod -eq 'access-token') { 'SKILLBENCH_CODEX_ACCESS_TOKEN' } else { 'SKILLBENCH_CODEX_API_KEY' }
$credential = Read-Host "Codex credential for $authMethod" -AsSecureString
try {
  [Environment]::SetEnvironmentVariable($credentialSource, [System.Net.NetworkCredential]::new('', $credential).Password, 'Process')
  npm run dev -- doctor --auth $authMethod --json
  if ($LASTEXITCODE -eq 0) {
    npm run dev -- run --live --repeat 1 --model gpt-5-codex --auth $authMethod
  }
} finally {
  [Environment]::SetEnvironmentVariable($credentialSource, $null, 'Process')
  $credential.Dispose()
}
```

Choose a model ID available to your account. The run itself rechecks prerequisites before model use. For the original single-arm diagnostic, use `npm run dev -- preflight cart-zero-baseline --model gpt-5-codex`. To run a single baseline, use `npm run dev -- run cart-zero-baseline --adapter codex --model gpt-5-codex`.

## Native Ubuntu WSL agent with the Docker grader

Windows users can opt in with `--backend wsl-native`. Run SkillBench in PowerShell on Node 26. The `Ubuntu` WSL2 distribution must have Python 3 and a working user systemd instance. The pinned Docker image still supplies the grader. The WSL backend checks the native sandbox and uses Docker only for grading.

Set `SKILLBENCH_WSL_CODEX_DIR` to a directory on a local Windows drive containing the pinned Linux 0.177.1 bundle. Extract it from the pinned image without starting the container:

```powershell
$bundle = Join-Path (Get-Location) '.skillbench/runs/wsl-codex-0.177.1'
New-Item -ItemType Directory -Force -Path $bundle | Out-Null
$image = docker image inspect skillbench/codex-runner:0.177.1 --format '{{.Id}}'
if ($LASTEXITCODE -ne 0) { throw 'Build the pinned image with npm run build:cart-zero-runtime first.' }
$container = docker create --network none $image
if ($LASTEXITCODE -ne 0) { throw 'Could not open the pinned image.' }
$vendor = '/usr/local/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl'
$files = @{
  'bin/codex' = 'codex-linux'
  'bin/codex-code-mode-host' = 'codex-code-mode-host'
  'codex-resources/bwrap' = 'bundled-bwrap'
  'codex-path/rg' = 'bundled-rg'
  'codex-package.json' = 'distribution.json'
}
try {
  foreach ($file in $files.GetEnumerator()) {
    docker cp "${container}:$vendor/$($file.Key)" (Join-Path $bundle $file.Value)
    if ($LASTEXITCODE -ne 0) { throw "Could not extract $($file.Key)." }
  }
} finally {
  docker rm $container | Out-Null
}
$env:SKILLBENCH_WSL_CODEX_DIR = $bundle
```

The launcher verifies every SHA-256 and restores the official executable layout. Codex launches its Code Mode host from beside its own executable.

```powershell
npm run dev -- doctor --backend wsl-native --compatibility --json
```

This compares prompt and fixture hashes for two sandbox canaries, checks treatment-only skill presence, and runs all four independent Docker grader checks against both exported carts. The carts are unchanged, so zero must fail with `line_disappeared` and the other three checks must pass. A loopback Responses fixture also drives a real Codex `exec` tool call through the Code Mode host. It checks that a protected file is unreadable, a marker can be written inside the disposable workspace, and the marker returns through the tool response. These credential-free canaries run no model. The native session uses a private 32 MiB memory filesystem and a per-attempt user service with a 1 GiB memory cap, no swap, 128 tasks, two CPUs, and no new privileges. Replay checks the native runtime fingerprint as well as the grader image ID.

For API keys or Enterprise access tokens, use the credential setup above and pass the selected method to both WSL commands.

### ChatGPT plan sign-in

From the checkout root, keep `SKILLBENCH_WSL_CODEX_DIR` set and enter the exact model ID available to your ChatGPT account. Doctor reuses an existing SkillBench WSL login. If it reports a missing login, run the sign-in command in your own PowerShell terminal and complete the browser step using the account you want both arms to use.

```powershell
$model = Read-Host 'Model ID available to your ChatGPT plan'
npm run dev -- doctor --backend wsl-native --auth chatgpt --model $model --json
```

If doctor reports a missing login, run:

```powershell
npm run dev -- login --backend wsl-native --auth chatgpt
```

Recheck the login and start one pair:

```powershell
npm run dev -- doctor --backend wsl-native --auth chatgpt --model $model --json
if ($LASTEXITCODE -eq 0) {
  npm run dev -- run --live --backend wsl-native --repeat 1 --auth chatgpt --model $model --skill examples/skills/boundary-testing
}
```

If the device-code page requires it, enable device code login in your ChatGPT security settings or ask your workspace administrator to enable it. [Codex sign-in documentation](https://learn.chatgpt.com/docs/auth?surface=cli)

Codex owns and refreshes the credential file in the default Ubuntu user's private `~/.skillbench-codex-chatgpt` directory. Each arm gets a disposable workspace, home, Codex settings and ephemeral conversation. The trusted client accesses the shared auth file through a link outside the candidate workspace. Candidate commands are denied access to both that link and the protected store. Selecting `chatgpt` ignores API keys and Enterprise tokens set in PowerShell. Replay keeps the saved authentication method and uses the current compatible login.

The Windows launcher runs outside the host candidate directory so it cannot lock the directory during export. If Windows rejects the workspace replacement, the validated export is retained in the arm's `.workspace-*` staging directory and the grading result stays unavailable.

Run `npm run verify:cart-zero-wsl-handoff` from the repository with the pinned bundle selected before a live acceptance run. It drives a disposable cart edit through the WSL Codex launcher with a loopback Responses fixture, checks the installed tree hash, and runs the pinned Docker grader. It then forces a Windows replacement failure and verifies that the retained export produces the same four grades after recovery. The command records zero model calls. Each live attempt also saves its export-frame SHA-256 and validated tree SHA-256 in `result.json`.

Doctor uses the pinned CLI's local `login status` in the same launcher context as the pair. A detected login cannot establish server-side token validity, model access, or remaining plan quota. A server rejection is an infrastructure outcome with a null score. Reports retain the authentication method and sanitized diagnostics.

## What the runtime enforces

- The Docker context contains only the reviewed runtime files. The image pins Node 26.15.0 and Codex CLI 0.177.1. Preflight inspects the platform, profile label and required flags. It uses the resulting immutable image ID for later probes, attempts and grading. Labels identify the profile, not image provenance.
- The only host mount in the agent container is a read-only copy of that arm’s inputs. The launcher copies it to a fresh 32 MiB in-memory workspace. Only the treatment includes the selected [repository skill](https://developers.openai.com/codex/skills/) under `.agents/skills/`. File presence provides availability evidence. The CLI might ignore it.
- The agent runs as UID 10001 with a read-only root, separate temporary home, dropped capabilities, no new privileges, 128 processes, two CPUs and 1 GiB memory. Its [Codex permission profile](https://developers.openai.com/codex/permissions/) denies command network access and reads of the source mount, Codex home and launcher files. Before authentication, a synthetic credential and a local TCP listener test these boundaries. Missing, malformed or negative results block live execution. These are targeted probes. They do not establish protection against a compromised Docker daemon, Codex binary or kernel.
- The trusted launcher receives only the explicitly selected credential via stdin and signs in using `codex login --with-api-key` or `codex login --with-access-token`. Preflight checks credentials in a separate container with no candidate files. The API key check has no network. Access token validation requires access to the ChatGPT authentication service, so that container uses bridge networking. Login status is checked by exit code so its credential display is not captured. The trusted Codex client also uses bridge networking for inference. External destination allowlisting at the Docker network level is not implemented.
- Codex receives the exact benchmark prompt on stdin. The launcher exports a bounded snapshot of the workspace over a private control channel. A normal exit without a snapshot cannot yield a score. A forced kill before export can leave only partial trace and stderr evidence. The transfer supports at most 256 entries, 20 path components, 320 characters per path and 8 MiB of file data. Links, special files and unsafe paths produce a rejected-output record, never a host link.
- Each real check uses a separate network-disabled, credential-free container. Its read-only mounts contain the trusted grader and a clean candidate consisting of the fixture package manifest and the allowed output file. The candidate worker has a ten-second limit. The Docker operation has a separate one-minute limit that includes container startup and removal. The controller validates the same checker protocol as the offline demo. Offline simulation is intended only for trusted bundled edits.

## Evidence

Inspect `lock.json`, `manifest.json`, `report.json` and `report.md` in the paired experiment directory. Each arm records `prompt.txt`, `trace.jsonl`, `stderr.log`, `final-message.txt`, `changes.patch`, `changed-paths.json`, `preflight.json`, `checks.json` and `result.json`. Keep traces private because they can include source and model responses. A blocked run records zero model calls, an unstarted agent, no grade and a null score. A process exit alone does not confirm agent completion. Missing telemetry stays null.

Live replay uses the original authentication method and checks `lock.json` against the currently verified immutable image ID. If the ID is different or the original run has no effective ID, restore the original image under the runner tag or pass `--allow-image-drift` with `--live` to accept a fresh verification on the current image. The report records that decision. Each replay receives a new ID and a new model response.
