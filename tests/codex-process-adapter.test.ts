import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { CodexProcessAdapter } from '../src/cart-zero/codex-process-adapter.js';
import type { AgentEvent, AgentRunInput } from '../src/cart-zero/runner.js';

const doublePath = fileURLToPath(new URL('./fixtures/codex-process-double.mjs', import.meta.url));
const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'skillbench-codex-simulated-'));
  temporaryDirectories.push(directory);
  return directory;
}

function createInput(signal: AbortSignal, onEvent: AgentRunInput['onEvent'], onTraceChunk: AgentRunInput['onTraceChunk'], onStderrChunk: AgentRunInput['onStderrChunk']): AgentRunInput {
  return {
    runId: 'simulated-codex-run',
    workspacePath: temporaryDirectory(),
    prompt: 'Simulated fixed prompt.\n',
    model: 'simulated-model',
    signal,
    onEvent,
    onTraceChunk,
    onStderrChunk,
  };
}

function adapter(
  mode: string,
  environment: NodeJS.ProcessEnv = {},
  redactValues: string[] = [],
): CodexProcessAdapter {
  return new CodexProcessAdapter({
    command: process.execPath,
    args: [doublePath, mode],
    environment,
    simulated: true,
    redactValues,
    terminationGraceMs: 200,
  });
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('[simulated Codex process boundary]', { timeout: 30_000 }, () => {
  const ignore = () => undefined;

  it('identifies failure to start a missing executable', async () => {
    const input = createInput(new AbortController().signal, ignore, ignore, ignore);
    const codex = new CodexProcessAdapter({
      command: join(input.workspacePath, 'absent-binary'), args: [], simulated: true,
    });
    await expect(codex.run(input)).rejects.toMatchObject({ name: 'AgentStartupFailure' });
  });

  it('keeps the private workspace transfer out of stderr and the log budget', async () => {
    let frame = '';
    const codex = new CodexProcessAdapter({
      command: process.execPath,
      args: [doublePath, 'frame'],
      simulated: true,
      onControlLine(line) {
        if (!line.startsWith('PRIVATE_TEST_FRAME:')) return false;
        frame = line.slice('PRIVATE_TEST_FRAME:'.length);
        return true;
      },
    });
    const input = createInput(new AbortController().signal, ignore, ignore, ignore);
    const result = await codex.run({ ...input, artifactBytes: 512 });
    expect(result.terminationReason).toBe('normal');
    expect(result.stderr).toBe('simulated Codex CLI stderr\n');
    expect(frame).toBe('x'.repeat(4096));
  });

  it('requires a well-formed stream even when a completion follows malformed output', async () => {
    const input = createInput(new AbortController().signal, ignore, ignore, ignore);
    const result = await adapter('malformed').run(input);
    expect(result.terminationReason).toBe('incomplete_trace');
    expect(result.usage).toBeNull();
    expect(result.diagnostic).toMatch(/malformed/i);
  });

  it('counts distinct starts and preserves missing usage and the reported model', async () => {
    const input = createInput(new AbortController().signal, ignore, ignore, ignore);
    const result = await adapter('tools').run(input);
    expect(result.toolCallCount).toBe(2);
    expect(result.reportedModel).toBe('simulated-reported');
    expect(result.usage).toBeNull();
  });

  it.each([
    ['stream-error-recovered', 'normal', 15],
    ['stream-error-after-completion', 'process_exit', null],
  ] as const)('interprets completion ordering for %s', async (mode, reason, tokens) => {
    const result = await adapter(mode).run(createInput(AbortSignal.timeout(10_000), ignore, ignore, ignore));
    expect(result.terminationReason).toBe(reason);
    expect(result.usage?.inputTokens ?? null).toBe(tokens);
  });

  it.each([['auth', /authentication/i], ['rate-limit', /rate limit/i]] as const)(
    'recognizes %s diagnostics without trusting the exit code alone', async (mode, message) => {
      const input = createInput(new AbortController().signal, ignore, ignore, ignore);
      const result = await adapter(mode).run(input);
      expect(result.terminationReason).toBe('process_exit');
      expect(result.diagnostic).toMatch(message);
    },
  );

  it('stops an unbounded writer and invalidates incomplete telemetry', async () => {
    let bytes = 0;
    const input = createInput(AbortSignal.timeout(20_000), ignore,
      chunk => { bytes += chunk.byteLength; }, chunk => { bytes += Buffer.byteLength(chunk); });
    const result = await adapter('overflow').run({ ...input, artifactBytes: 512 });
    expect(bytes).toBeGreaterThan(0);
    expect(bytes).toBeLessThanOrEqual(512);
    expect(result.terminationReason).toBe('incomplete_trace');
    expect(result.truncated).toBe(true);
    expect(result.usage).toBeNull();
    expect(result.toolCallCount).toBeNull();
  });

  it('redacts secrets split across writes while retaining an unterminated stderr tail', async () => {
    const secret = 'simulated-secret-value';
    let trace = '';
    let stderr = '';
    const input = createInput(new AbortController().signal, ignore,
      chunk => { trace += Buffer.from(chunk).toString(); }, chunk => { stderr += chunk; });
    await adapter('split', { SIMULATED_SECRET: secret }, [secret]).run(input);
    expect(trace).toContain('[REDACTED]');
    expect(trace).not.toContain(secret);
    expect(stderr).toBe('simulated Codex CLI stderr\n[REDACTED]');
  });

  it('captures JSONL events, unknown events, stderr, the final message, and reported usage', async () => {
    const events: AgentEvent[] = [];
    const traceChunks: Buffer[] = [];
    const stderrChunks: string[] = [];
    const codex = adapter('success');
    const input = createInput(
      new AbortController().signal,
      (event) => events.push(event),
      (chunk) => traceChunks.push(Buffer.from(chunk)),
      (chunk) => stderrChunks.push(chunk),
    );

    const result = await codex.run(input);
    const trace = Buffer.concat(traceChunks).toString('utf8');
    const stderr = stderrChunks.join('');

    expect(codex.simulated).toBe(true);
    expect(result.terminationReason).toBe('normal');
    expect(result.exitCode).toBe(0);
    expect(events.some((event) => event.type === 'turn.completed')).toBe(true);
    expect(trace).toContain('future.codex.event');
    expect(trace).toContain('"preserved":true');
    expect(stderr).toContain('simulated Codex CLI stderr');
    expect(stderr).not.toContain('SKILLBENCH_FINAL_MESSAGE_BASE64');
    expect(result.finalMessage).toBe('Final response captured from the output file.');
    expect(result.toolCallCount).toBe(1);
    expect(result.usage).toEqual({ inputTokens: 120, cachedInputTokens: 12, outputTokens: 34 });
  });

  it('retains a truncated JSONL tail and does not treat process exit as completion', async () => {
    const events: AgentEvent[] = [];
    const traceChunks: Buffer[] = [];
    const codex = adapter('truncated');
    const input = createInput(
      new AbortController().signal,
      (event) => events.push(event),
      (chunk) => traceChunks.push(Buffer.from(chunk)),
      () => undefined,
    );

    const result = await codex.run(input);

    expect(result.exitCode).toBe(0);
    expect(result.terminationReason).toBe('incomplete_trace');
    expect(events.some((event) => event.type === 'turn.completed')).toBe(false);
    expect(Buffer.concat(traceChunks).toString('utf8')).toContain('{"type":"turn.comple');
    expect(result.usage).toBeNull();
  });

  it('records a nonzero process exit separately from a completed turn', async () => {
    const events: AgentEvent[] = [];
    const stderrChunks: string[] = [];
    const codex = adapter('nonzero');
    const input = createInput(
      new AbortController().signal,
      (event) => events.push(event),
      () => undefined,
      (chunk) => stderrChunks.push(chunk),
    );

    const result = await codex.run(input);

    expect(result.exitCode).toBe(7);
    expect(result.terminationReason).toBe('process_exit');
    expect(events.some((event) => event.type === 'turn.completed')).toBe(true);
    expect(stderrChunks.join('')).toContain('simulated nonzero exit');
    expect(result.usage).toEqual({ inputTokens: 2, cachedInputTokens: null, outputTokens: 1 });
  });

  it('redacts a configured synthetic credential from trace, stderr, and final message', async () => {
    const secret = 'simulated-secret-value';
    const traceChunks: Buffer[] = [];
    const stderrChunks: string[] = [];
    const codex = adapter('redact', { SIMULATED_SECRET: secret }, [secret]);
    const input = createInput(
      new AbortController().signal,
      () => undefined,
      (chunk) => traceChunks.push(Buffer.from(chunk)),
      (chunk) => stderrChunks.push(chunk),
    );

    const result = await codex.run(input);
    const trace = Buffer.concat(traceChunks).toString('utf8');
    const stderr = stderrChunks.join('');

    expect(trace).not.toContain(secret);
    expect(stderr).not.toContain(secret);
    expect(trace).not.toContain('private-value');
    expect(trace).not.toContain('another-value');
    expect(result.finalMessage).not.toContain(secret);
    expect(trace).toContain('[REDACTED]');
    expect(stderr).toContain('[REDACTED]');
    expect(result.finalMessage).toContain('[REDACTED]');
  });

  it('kills the launched process on cancellation and retains partial trace and stderr', async () => {
    const directory = temporaryDirectory();
    const pidFile = join(directory, 'child.pid');
    const controller = new AbortController();
    const traceChunks: Buffer[] = [];
    const stderrChunks: string[] = [];
    const codex = adapter('cancel', { SKILLBENCH_SIMULATED_PID_FILE: pidFile });
    const input = createInput(
      controller.signal,
      () => undefined,
      (chunk) => traceChunks.push(Buffer.from(chunk)),
      (chunk) => stderrChunks.push(chunk),
    );
    const running = codex.run(input);
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      try {
        readFileSync(pidFile, 'utf8');
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    const childPid = Number(readFileSync(pidFile, 'utf8'));
    controller.abort(new Error('Simulated user cancellation.'));
    const result = await running;
    let childStillRunning = true;
    try {
      process.kill(childPid, 0);
    } catch {
      childStillRunning = false;
    }

    expect(result.terminationReason).toBe('interrupted');
    expect(childStillRunning).toBe(false);
    expect(Buffer.concat(traceChunks).toString('utf8')).toContain('item.delta');
    expect(stderrChunks.join('')).toContain('partial simulated stderr');
    expect(result.exitCode === null || result.exitCode !== 0).toBe(true);
  });
});
