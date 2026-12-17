import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgentStartupFailure, type AgentAdapter, type AgentExit } from './runner.js';

export const testScenarios = [
  'no-edit',
  'correct-edit',
  'disallowed-edit',
  'startup-failure',
  'timeout',
  'interrupted',
  'incomplete-trace',
] as const;

export type TestScenario = (typeof testScenarios)[number];

const brokenZeroBranch = `  if (quantity === 0) {
    cart.items.splice(index, 1);
    return true;
  }

`;

const completionEvent = {
  type: 'turn.completed',
  usage: null,
  source: 'deterministic-test-adapter',
};

function waitForAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const rejectOnAbort = (): void => reject(new Error('Test adapter stopped after runner cancellation.'));
    if (signal.aborted) {
      rejectOnAbort();
      return;
    }
    signal.addEventListener('abort', rejectOnAbort, { once: true });
  });
}

export class CartZeroTestAdapter implements AgentAdapter {
  readonly kind = 'test' as const;

  constructor(readonly scenario: TestScenario) {}

  async run(input: Parameters<AgentAdapter['run']>[0]): Promise<AgentExit> {
    if (this.scenario === 'startup-failure') {
      throw new AgentStartupFailure('Deterministic test adapter startup failure.');
    }

    input.onEvent({ type: 'thread.started', thread_id: 'test-adapter-run' });

    if (this.scenario === 'correct-edit' || this.scenario === 'incomplete-trace') {
      const cartPath = join(input.workspacePath, 'src', 'cart.js');
      const original = readFileSync(cartPath, 'utf8');
      const source = original.replaceAll('\r\n', '\n');
      if (!source.includes(brokenZeroBranch)) {
        throw new Error('Test adapter could not locate the fixture zero-quantity defect.');
      }
      const edited = source.replace(brokenZeroBranch, '');
      writeFileSync(cartPath, original.includes('\r\n') ? edited.replaceAll('\n', '\r\n') : edited, 'utf8');
    }

    if (this.scenario === 'disallowed-edit') {
      writeFileSync(
        join(input.workspacePath, 'unexpected.txt'),
        'This path is outside the task output contract.\n',
        'utf8',
      );
    }

    if (this.scenario === 'timeout' || this.scenario === 'interrupted') {
      writeFileSync(
        join(input.workspacePath, 'partial-output.txt'),
        'Partial output retained when execution stops.\n',
        'utf8',
      );
      await waitForAbort(input.signal);
    }

    if (this.scenario !== 'incomplete-trace') {
      input.onEvent(completionEvent);
    }

    return {
      exitCode: 0,
      terminationReason: 'normal',
      finalMessage:
        this.scenario === 'incomplete-trace'
          ? 'Partial response before completion evidence was lost.'
          : `Deterministic adapter scenario: ${this.scenario}.`,
    };
  }
}

export function isTestScenario(value: string): value is TestScenario {
  return (testScenarios as readonly string[]).includes(value);
}
