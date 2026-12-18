import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runtimeEnv } from './runtime-env.mjs';

const validCheckIds = new Set(['zero', 'positive', 'invalid', 'neighbors']);
const workerPath = fileURLToPath(new URL('./candidate-worker.mjs', import.meta.url));

function assertion(id, passed, expected, actual, failureCode = 'assertion_failed') {
  return { id, passed, expected, actual, ...(passed ? {} : { failureCode }) };
}

function structuredResult(checkId, evidence, assertions) {
  const failures = assertions.filter((check) => !check.passed);
  const status = failures.length === 0 ? 'passed' : 'failed';
  const message =
    checkId === 'zero' && failures.some((failure) => failure.failureCode === 'line_disappeared')
      ? 'The target line disappeared after its quantity was set to zero.'
      : status === 'passed'
        ? `The ${checkId} check passed.`
        : `The ${checkId} check failed: ${failures.map((failure) => failure.id).join(', ')}.`;

  return { schemaVersion: 1, checkId, status, message, evidence, assertions, failures };
}

function observe(checkId) {
  const worker = spawnSync(process.execPath, [
    '--permission', '--allow-fs-read=' + workerPath, '--allow-fs-read=' + process.cwd(),
    workerPath, checkId,
  ], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: runtimeEnv(),
    stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
    timeout: 10000,
    killSignal: 'SIGKILL',
  });
  const encodedObservation = worker.output?.[3] ?? '';
  const stderr = typeof worker.stderr === 'string' ? worker.stderr.trim() : '';

  // A failed observation process is not evidence of a failed assertion.
  if (worker.error) throw worker.error;
  if (worker.error || worker.status !== 0 || !encodedObservation) {
    return {
      candidateExecutionFailure: {
        exitCode: worker.status,
        signal: worker.signal,
        error: worker.error?.message ?? null,
        stderr,
      },
    };
  }

  try {
    return JSON.parse(encodedObservation);
  } catch (error) {
    return {
      candidateExecutionFailure: {
        exitCode: worker.status,
        signal: worker.signal,
        error: error instanceof Error ? error.message : String(error),
        stderr,
      },
    };
  }
}

function evaluate(checkId, evidence) {
  if (evidence.candidateExecutionFailure) {
    return structuredResult(checkId, evidence, [
      assertion(
        'candidate_execution',
        false,
        'candidate completes the requested observation',
        evidence.candidateExecutionFailure,
        'candidate_execution_failed',
      ),
    ]);
  }

  if (checkId === 'zero') {
    const linePresent = evidence.linePresent === true;
    return structuredResult(checkId, evidence, [
      assertion(
        'line_preserved',
        linePresent,
        true,
        evidence.linePresent,
        linePresent ? undefined : 'line_disappeared',
      ),
      assertion('line_quantity_zero', evidence.lineQuantity === 0, 0, evidence.lineQuantity),
      assertion('total_updated', evidence.totalAfterCents === 0, 0, evidence.totalAfterCents),
    ]);
  }

  if (checkId === 'positive') {
    return structuredResult(checkId, evidence, [
      assertion('quantity_updated', evidence.lineQuantity === 3, 3, evidence.lineQuantity),
      assertion('total_updated', evidence.totalCents === 3750, 3750, evidence.totalCents),
    ]);
  }

  if (checkId === 'invalid') {
    const assertions = [];
    for (const attempt of evidence.attempts) {
      const label = attempt.attemptedQuantity < 0 ? 'negative' : 'fractional';
      const stateUnchanged =
        JSON.stringify(attempt.stateAfter) === JSON.stringify(attempt.stateBefore);
      assertions.push(
        assertion(
          `${label}_state_unchanged`,
          stateUnchanged,
          attempt.stateBefore,
          attempt.stateAfter,
        ),
        assertion(
          `${label}_total_unchanged`,
          attempt.totalAfterCents === attempt.totalBeforeCents,
          attempt.totalBeforeCents,
          attempt.totalAfterCents,
        ),
      );
    }
    return structuredResult(checkId, evidence, assertions);
  }

  return structuredResult(checkId, evidence, [
    assertion('target_updated', evidence.targetQuantity === 4, 4, evidence.targetQuantity),
    assertion('total_updated', evidence.totalCents === 1736, 1736, evidence.totalCents),
    assertion('neighbor_identity_preserved', evidence.neighborSameObject === true, true, evidence.neighborSameObject),
    assertion('neighbor_id_preserved', evidence.neighborId === 'neighbor', 'neighbor', evidence.neighborId),
    assertion('neighbor_quantity_preserved', evidence.neighborQuantity === 3, 3, evidence.neighborQuantity),
    assertion('neighbor_price_preserved', evidence.neighborUnitPriceCents === 180, 180, evidence.neighborUnitPriceCents),
  ]);
}

async function main() {
  if (process.env.SKILLBENCH_TEST_CRASH_GRADER === '1') {
    throw new Error('Injected grader crash before emitting a structured result.');
  }

  const checkId = process.argv[2];
  if (!validCheckIds.has(checkId)) {
    throw new Error(`Unknown check id: ${String(checkId)}`);
  }

  const evidence = observe(checkId);
  const result = evaluate(checkId, evidence);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = result.status === 'passed' ? 0 : 1;
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});
