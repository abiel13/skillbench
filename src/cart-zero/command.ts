import { CartZeroTestAdapter, isTestScenario, type TestScenario } from './test-adapter.js';
import {
  runCartZeroBaseline,
  type AgentAdapter,
  type BaselineRunReport,
  type LiveBackendProbe,
} from './runner.js';
import { DockerCodexAdapter, parseDockerAuth, probeLiveBackend, runIsolatedCheck } from './live-runtime.js';

export interface CartZeroCommandDependencies {
  projectRoot: string;
  runsDirectory?: string;
  externalSignal?: AbortSignal;
  backendProbe?: () => Promise<LiveBackendProbe> | LiveBackendProbe;
  liveAdapter?: AgentAdapter;
}

export interface CartZeroCommandResult {
  report: BaselineRunReport;
  exitCode: 0 | 3 | 130;
  terminalMessage: string;
}

function parseArguments(args: string[]): {
  adapter: 'test' | 'codex';
  scenario?: TestScenario;
  timeoutMs?: number;
  model?: string;
  authMethod?: ReturnType<typeof parseDockerAuth>;
} {
  let adapter: 'test' | 'codex' | undefined;
  let scenario: string | undefined;
  let timeoutMs: number | undefined;
  let model: string | undefined;
  let authMethod: ReturnType<typeof parseDockerAuth> | undefined;

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    const value = args[index + 1];
    if (argument === '--adapter' && (value === 'test' || value === 'live' || value === 'codex')) {
      adapter = value === 'test' ? 'test' : 'codex';
      index += 1;
    } else if (argument === '--model' && value && !value.startsWith('--')) {
      model = value;
      index += 1;
    } else if (argument === '--auth' && value && authMethod === undefined) {
      authMethod = parseDockerAuth(value);
      index += 1;
    } else if (argument === '--scenario' && value) {
      scenario = value as TestScenario;
      index += 1;
    } else if (argument === '--timeout-ms' && value) {
      timeoutMs = Number(value);
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
        throw new Error('--timeout-ms must be a positive safe integer.');
      }
      index += 1;
    } else {
      throw new Error(`Unknown or incomplete option: ${argument}`);
    }
  }

  if (!adapter) {
    throw new Error('Specify --adapter test or --adapter codex.');
  }
  if (adapter === 'test' && (!scenario || !isTestScenario(scenario))) {
    throw new Error(`Test adapter requires --scenario with one of: ${['no-edit', 'correct-edit', 'disallowed-edit', 'startup-failure', 'timeout', 'interrupted', 'incomplete-trace'].join(', ')}.`);
  }
  if (adapter === 'codex' && !model) {
    throw new Error('--adapter codex requires an explicit --model value.');
  }
  if (adapter === 'test' && model) {
    throw new Error('--model is available only with --adapter codex.');
  }
  if (adapter === 'test' && authMethod) throw new Error('--auth is available only with --adapter codex.');
  if (adapter === 'codex' && scenario) {
    throw new Error('--scenario is available only with --adapter test.');
  }
  if (adapter === 'codex' && timeoutMs !== undefined) {
    throw new Error('The Codex timeout is fixed by the cart task and cannot be overridden.');
  }

  return {
    adapter,
    scenario: scenario !== undefined && isTestScenario(scenario) ? scenario : undefined,
    timeoutMs,
    model,
    authMethod,
  };
}

function cliStatus(report: BaselineRunReport): 0 | 3 | 130 {
  if (report.agentExecution.terminationReason === 'interrupted') {
    return 130;
  }
  if (report.status === 'blocked' || report.status === 'infrastructure_error' || report.status === 'incomplete') {
    return 3;
  }
  return 0;
}

export async function runCartZeroBaselineCommand(
  args: string[],
  dependencies: CartZeroCommandDependencies,
): Promise<CartZeroCommandResult> {
  const parsed = parseArguments(args);
  const mode = parsed.adapter === 'test' ? 'test' : 'live';
  const agentAdapter =
    mode === 'test' && parsed.scenario
      ? new CartZeroTestAdapter(parsed.scenario)
      : dependencies.liveAdapter ?? new DockerCodexAdapter(parsed.model ?? '', parsed.authMethod);
  const report = await runCartZeroBaseline({
    projectRoot: dependencies.projectRoot,
    runsDirectory: dependencies.runsDirectory,
    mode,
    adapter: agentAdapter,
    isolatedCheck: runIsolatedCheck,
    scenario: parsed.scenario,
    timeoutMs: parsed.timeoutMs,
    model: parsed.model,
    externalSignal: dependencies.externalSignal,
    backendProbe: dependencies.backendProbe ?? (() => probeLiveBackend(dependencies.projectRoot, undefined, parsed.authMethod)),
  });
  const adapterLabel =
    mode === 'test'
      ? `Test adapter (${parsed.scenario})`
      : report.simulated
        ? `Simulated Codex process (${parsed.model})`
        : `Codex ${parsed.model}`;
  const terminalMessage =
    report.status === 'blocked'
      ? `Blocked live run ${report.runId}: ${report.message}\nCandidate score: null\nModel calls: ${report.preflight?.modelCalls ?? 0}\nArtifacts: ${report.runDirectory}`
      : `${adapterLabel} run ${report.runId}: ${report.status}, candidateScore=${String(report.candidateScore)}.\nArtifacts: ${report.runDirectory}`;

  return { report, exitCode: cliStatus(report), terminalMessage };
}
