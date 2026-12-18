import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate as yieldToSignals } from 'node:timers/promises';
import { replaceFileAtomic, runCartZeroBaseline, writeJsonAtomic, type LiveBackendProbe } from './cart-zero/runner.js';
import { CartZeroTestAdapter, type TestScenario } from './cart-zero/test-adapter.js';
import { DockerCodexAdapter, graderContainerTimeoutMs, parseDockerAuth, probeLiveBackend, runIsolatedCheck, type AuthMethod } from './cart-zero/live-runtime.js';
import { authForBackend, parseLiveBackend, probeWslBackend, WslCodexAdapter, type LiveBackend } from './cart-zero/wsl-native.js';
import { renderReports, type Attempt, type Experiment } from './reports.js';
import { checkTree, inside, loadSkill, packageRoot, readJson, sha, taskIdentity, taskRoot, validate, version, type Config } from './config.js';

type Arm = Attempt['arm'];
export function orderFor(pair: number, count: number, seed: number): Arm[] {
  return count === 1 || (pair - 1 + seed) % 2 === 0 ? ['baseline', 'treatment'] : ['treatment', 'baseline'];
}

function scenarioFor(pair: number, arm: Arm, demo: boolean): TestScenario {
  if (demo && pair === 2) return 'correct-edit';
  if (demo && pair === 3 && arm === 'treatment') return 'startup-failure';
  return arm === 'baseline' ? 'no-edit' : 'correct-edit';
}

function writeText(path: string, text: string) {
  const temp = path + '.' + randomUUID();
  writeFileSync(temp, text, { flag: 'wx', mode: 0o600 });
  replaceFileAtomic(temp, path);
}

export function generate(directory: string, experiment: Experiment) {
  const { html, terminal, comparison, markdown } = renderReports(experiment);
  writeJsonAtomic(join(directory, 'comparison.json'), comparison);
  writeJsonAtomic(join(directory, 'report.json'), { ...experiment, comparison });
  writeText(join(directory, 'report.md'), markdown);
  writeText(join(directory, 'report.html'), html);
  return { ...experiment, comparison, directory, terminal };
}

export function runPath(output: string, id: string) {
  if (!/^pair-[a-z0-9-]{1,80}$/.test(id)) throw new Error('Choose a paired run ID from skillbench results.');
  const path = inside(output, id);
  if (!existsSync(path)) throw new Error('Run not found. Check skillbench results and --output.');
  return path;
}

export function listRuns(output: string) {
  if (!existsSync(output)) return [];
  return readdirSync(output, { withFileTypes: true }).filter(entry => entry.isDirectory() && entry.name.startsWith('pair-'))
    .map(entry => {
      const path = join(output, entry.name, 'manifest.json');
      try {
        const { status, simulated, name, createdAt } = readJson(path) as Experiment & {createdAt: string};
        return { runId: entry.name, status, simulated, name, createdAt };
      } catch {
        return { runId: entry.name, status: 'unreadable', simulated: null, name: '', createdAt: '' };
      }
    }).sort((a,b) => b.createdAt.localeCompare(a.createdAt));
}

export function regenerate(directory: string) {
  const manifest = readJson(join(directory, 'manifest.json')) as Experiment & { completed: string[] };
  if (!Array.isArray(manifest.completed)) throw new Error('Expected a paired experiment manifest.');
  const attempts = manifest.completed.map(path => {
    if (!/^pairs\/[1-9]\d?\/(baseline|treatment)$/.test(path)) throw new Error('Invalid attempt path.');
    const file = inside(directory, path + '/result.json');
    const attempt = JSON.parse(readFileSync(file, 'utf8')) as Attempt;
    if (attempt.relativeDirectory !== path) throw new Error('Attempt path mismatch.');
    return attempt;
  });
  return generate(directory, { ...manifest, attempts });
}

interface Inputs {
  config: Config;
  skill: ReturnType<typeof loadSkill>;
  demo: boolean;
  parent?: string;
  replayImage?: { expected: string | null; allowDrift: boolean; expectedNative?: string | null };
  authMethod?: AuthMethod;
  backend?: LiveBackend;
}

export function replayInputs(directory: string, live: boolean, allowDrift = false): Inputs {
  const lock = readJson(inside(directory, 'lock.json')) as {
    config: Config; skillHash: string; task: ReturnType<typeof taskIdentity>;
    demo: boolean; runId: string; inputHash: string; imageId: string | null; authMethod?: AuthMethod;
    backend?: LiveBackend; nativeRuntimeId?: string | null;
  };
  const config = validate(lock.config);
  const backend = parseLiveBackend(lock.backend);
  const savedAuth = lock.authMethod === undefined ? undefined : authForBackend(backend, lock.authMethod);
  if (config.agent.adapter === 'codex' && !live) throw new Error('This replay consumes model quota. Add --live to repeat it.');
  if (config.agent.adapter !== 'codex' && live) throw new Error('Omit --live for a simulated replay.');
  if (allowDrift && !live) throw new Error('--allow-image-drift requires a live replay.');
  if (live && lock.imageId != null && !/^sha256:[a-f0-9]{64}$/.test(lock.imageId)) {
    throw new Error('The saved runner image ID is invalid. Inspect lock.json.');
  }
  const skill = loadSkill(inside(directory, 'inputs/skill'));
  const task = taskIdentity();
  if (lock.inputHash !== inputHash(config, task, skill.hash, lock.demo, savedAuth, backend) ||
      skill.hash !== lock.skillHash || JSON.stringify(lock.task) !== JSON.stringify(task) ||
      checkTree(inside(directory, 'inputs/fixture')) !== task.fixtureSha256 ||
      readFileSync(inside(directory, 'inputs/prompt.txt'), 'utf8') !== task.prompt) {
    throw new Error('Retained inputs or installed task changed. Restore the original inputs before replay.');
  }
  return { config, skill, demo: lock.demo, parent: lock.runId, backend,
    replayImage: live ? { expected: lock.imageId ?? null, allowDrift,
      expectedNative: backend === 'wsl-native' ? lock.nativeRuntimeId ?? null : undefined } : undefined,
    authMethod: live ? savedAuth ?? 'api-key' : undefined };
}

export function verifyReplayImage(preflight: LiveBackendProbe, replay: Inputs['replayImage']) {
  const observed = preflight.runnerImage?.imageId ?? null;
  if (!replay || !preflight.verified || !observed) return { preflight, note: undefined };
  const native = preflight.nativeRuntime?.id;
  const imageMatches = replay.expected === observed;
  const runtimeMatches = replay.expectedNative === native;
  if (imageMatches && runtimeMatches) return { preflight, note: 'Replay matched the original image ' + observed +
    (native ? ' and native runtime ' + native : '') + '.' };
  const differences = [];
  if (!imageMatches) differences.push(replay.expected
    ? `Original image ${replay.expected} differs from the verified image ${observed}.`
    : `The original run has no recorded image ID. The current verified image is ${observed}.`);
  if (!runtimeMatches) differences.push(`Original native runtime ${replay.expectedNative ?? 'unknown'} differs from ${native ?? 'unavailable'}.`);
  const difference = differences.join(' ');
  if (replay.allowDrift) return { preflight, note: difference + ' Image drift was explicitly accepted for this replay.' };
  const firstFailure = difference + ' Restore the original image under the runner tag or use --allow-image-drift to accept this difference.';
  return { preflight: { ...preflight, verified: false, blockers: [firstFailure], firstFailure }, note: firstFailure };
}

function inputHash(config: Config, task: ReturnType<typeof taskIdentity>, skillHash: string, demo: boolean,
    authMethod?: AuthMethod, backend?: LiveBackend) {
  return sha(JSON.stringify({ config, task, skillHash, demo, version, authMethod,
    backend: backend === 'wsl-native' ? backend : undefined }));
}

interface ExecutionOptions extends Inputs {
  output: string;
  progress: (text: string) => void;
  signal?: AbortSignal;
  probe?: () => LiveBackendProbe | Promise<LiveBackendProbe>;
  onLifecycle?: (event: { runId: string; pairId?: number; arm?: Arm; phase: string }) => void;
}

export async function experiment(options: ExecutionOptions) {
  const { config, skill, output, progress, demo, signal } = options;
  const task = taskIdentity();
  const simulated = config.agent.adapter === 'simulated';
  const backend = options.backend ?? 'docker';
  const authMethod = simulated ? undefined : authForBackend(backend, options.authMethod);
  const runId = 'pair-' + Date.now() + '-' + randomUUID().slice(0, 12);
  const directory = join(output, runId);
  mkdirSync(output, { recursive: true, mode: 0o700 });
  mkdirSync(directory, { mode: 0o700 });
  progress((simulated ? 'SIMULATED' : 'LIVE') + ' · ' + directory);
  const inputs = join(directory, 'inputs');
  mkdirSync(inputs);
  cpSync(skill.path, join(inputs, 'skill'), { recursive: true });
  cpSync(join(taskRoot, 'fixture'), join(inputs, 'fixture'), { recursive: true });
  writeFileSync(join(inputs, 'prompt.txt'), task.prompt);
  const retained = loadSkill(join(inputs, 'skill'));
  if (retained.hash !== skill.hash || checkTree(join(inputs, 'fixture')) !== task.fixtureSha256) {
    throw new Error('Input changed during capture. Check the skill and fixture before retrying.');
  }
  const attempts: Attempt[] = [];
  const manifest = {
    schemaVersion: 1, runId, name: config.id, question: config.question, simulated,
    skillName: skill.name, skillHash: skill.hash, model: simulated ? 'deterministic-test' : config.agent.model,
    authMethod,
    repetitions: config.repetitions, status: 'running', parent: options.parent ?? null,
    createdAt: new Date().toISOString(), finishedAt: null as string | null,
    completed: [] as string[], diagnostic: undefined as string | undefined,
    reproductionNote: undefined as string | undefined,
  };
  const save = () => writeJsonAtomic(join(directory, 'manifest.json'), manifest);
  save();
  options.onLifecycle?.({ runId, phase: 'preparing' });
  const lock = {
    schemaVersion: 1, version, runId, task, config, skillHash: skill.hash, demo,
    inputHash: inputHash(config, task, skill.hash, demo, authMethod, backend), node: process.version,
    checkSeconds: 15, graderContainerSeconds: simulated ? undefined : graderContainerTimeoutMs / 1000,
    imageId: null as string | null, replayImage: options.replayImage, authMethod,
    backend: simulated ? undefined : backend, nativeRuntimeId: undefined as string | undefined,
  };
  writeJsonAtomic(join(directory, 'lock.json'), lock);
  let preflight: LiveBackendProbe | undefined;
  try {
    if (!simulated) {
      progress('Checking Linux isolation and authentication before either attempt…');
      preflight = options.probe ? await options.probe() : backend === 'wsl-native'
        ? probeWslBackend(output, authMethod ?? 'api-key', 'live')
        : probeLiveBackend(packageRoot, undefined, parseDockerAuth(authMethod));
      const replay = verifyReplayImage(preflight, options.replayImage);
      preflight = replay.preflight;
      manifest.reproductionNote = replay.note;
      lock.imageId = preflight.verified ? preflight.runnerImage?.imageId ?? null : null;
      lock.nativeRuntimeId = preflight.verified ? preflight.nativeRuntime?.id : undefined;
      writeJsonAtomic(join(directory, 'lock.json'), lock);
      writeJsonAtomic(join(directory, 'preflight.json'), preflight);
      if (!preflight.verified) manifest.diagnostic = preflight.blockers.join(' ');
    }
    for (let pairId = 1; pairId <= config.repetitions; pairId++) {
      const pairDir = join(directory, 'pairs', String(pairId));
      mkdirSync(pairDir, { recursive: true });
      for (const arm of orderFor(pairId, config.repetitions, config.orderSeed)) {
        await yieldToSignals();
        if (signal?.aborted) break;
        if (JSON.stringify(taskIdentity()) !== JSON.stringify(task)) throw new Error('Locked task changed during execution.');
        const startedAt = new Date().toISOString();
        const scenario = simulated ? scenarioFor(pairId, arm, demo) : undefined;
        const relativeDirectory = 'pairs/' + pairId + '/' + arm;
        const runDirectory = join(directory, relativeDirectory);
        const treatment = arm === 'treatment';
        progress('Pair ' + pairId + '/' + config.repetitions + ' · ' + arm + (scenario ? ' · simulated ' + scenario : ''));
        const result = await runCartZeroBaseline({
          onPhase: phase => options.onLifecycle?.({ runId, pairId, arm, phase }),
          projectRoot: packageRoot,
          destination: { runId: runId + '-' + pairId + '-' + arm, runDirectory },
          mode: simulated ? 'test' : 'live', model: simulated ? undefined : config.agent.model,
          scenario, adapter: scenario ? new CartZeroTestAdapter(scenario) : backend === 'wsl-native'
            ? new WslCodexAdapter(authMethod ?? 'api-key', preflight)
            : new DockerCodexAdapter(config.agent.model, parseDockerAuth(authMethod)),
          skill: treatment ? retained : undefined, timeoutMs: config.limits.agentSeconds * 1000,
          artifactBytes: config.limits.artifactMiB * 1024 * 1024, externalSignal: signal,
          backendProbe: preflight ? () => preflight! : undefined, isolatedCheck: runIsolatedCheck,
        });
        const attempt = {
          ...result, pairId, arm, relativeDirectory, order: attempts.length + 1, startedAt,
          finishedAt: new Date().toISOString(), skillSupplied: treatment,
          skillAvailable: treatment && result.agentExecution.status !== 'not_started',
          skillInvocationEvidence: null, skillInvocation: treatment ? 'unknown' : 'not_applicable',
          skillHash: treatment ? skill.hash : null,
        };
        attempts.push(attempt);
        writeJsonAtomic(join(runDirectory, 'result.json'), attempt);
        writeJsonAtomic(join(runDirectory, 'metrics.json'), {
          ...attempt.metrics, pairId, arm, simulated, taskSuccess: result.taskSuccess,
          diffBytes: Buffer.byteLength(result.patch), changedPaths: result.changedPaths,
          skillAvailable: attempt.skillAvailable, skillInvocationEvidence: null,
        });
        manifest.completed.push(relativeDirectory);
        save();
        options.onLifecycle?.({ runId, pairId, arm, phase: 'finished' });
        progress(arm + ' · ' + result.status + ' · ' + result.message);
      }
      if (signal?.aborted || preflight?.verified === false) break;
    }
    await yieldToSignals();
    manifest.status = signal?.aborted ? 'interrupted'
      : attempts.some(a => a.status === 'blocked') ? 'blocked'
      : attempts.some(a => a.candidateScore === null) ? 'partial' : 'complete';
  } catch (error) {
    manifest.status = signal?.aborted ? 'interrupted' : 'incomplete';
    manifest.diagnostic = error instanceof Error ? error.message : String(error);
  }
  manifest.finishedAt = new Date().toISOString();
  const report = generate(directory, { ...manifest, attempts });
  save();
  options.onLifecycle?.({ runId, phase: manifest.status });
  const expectedDemo = demo && attempts.length === 6 && attempts.every(a =>
    a.scenario === 'startup-failure' ? a.agentExecution.status === 'startup_failed' :
      a.candidateScore === (a.scenario === 'correct-edit'));
  const exitCode = manifest.status === 'interrupted' ? 130 : manifest.status === 'complete' || expectedDemo ? 0 : 3;
  return { report, exitCode };
}
