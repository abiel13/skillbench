import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runtimeEnv } from './runtime-env.mjs';

const checkerPath = fileURLToPath(new URL('./check.mjs', import.meta.url));

function parseStructuredResult(stdout, requestedCheckId) {
  try {
    const result = JSON.parse(stdout);
    const validShape =
      result !== null &&
      typeof result === 'object' &&
      result.schemaVersion === 1 &&
      result.checkId === requestedCheckId &&
      (result.status === 'passed' || result.status === 'failed') &&
      typeof result.message === 'string' &&
      result.evidence !== null &&
      typeof result.evidence === 'object' &&
      Array.isArray(result.assertions) &&
      result.assertions.length > 0 &&
      Array.isArray(result.failures) &&
      result.assertions.every(
        (assertion) =>
          assertion !== null &&
          typeof assertion === 'object' &&
          typeof assertion.id === 'string' &&
          typeof assertion.passed === 'boolean',
      ) &&
      result.failures.every((failure) => failure && failure.passed === false);

    if (!validShape) {
      return { result: null, fault: 'Checker output did not match the result protocol.' };
    }

    const failedAssertions = result.assertions.filter((assertion) => !assertion.passed);
    if (
      (result.status === 'passed' && failedAssertions.length !== 0) ||
      (result.status === 'failed' && failedAssertions.length === 0) ||
      result.failures.length !== failedAssertions.length
    ) {
      return { result: null, fault: 'Checker result status and assertions disagree.' };
    }

    return { result, fault: null };
  } catch (error) {
    return {
      result: null,
      fault: error instanceof Error ? `Checker emitted invalid JSON: ${error.message}` : 'Checker emitted invalid JSON.',
    };
  }
}

export function runCheck(checkId, candidateDirectory, { injectGraderCrash = false } = {}) {
  const environment = injectGraderCrash
    ? runtimeEnv({ SKILLBENCH_TEST_CRASH_GRADER: '1' })
    : runtimeEnv();
  const processResult = spawnSync(process.execPath, [checkerPath, checkId], {
    cwd: candidateDirectory,
    encoding: 'utf8',
    env: environment,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15000,
    maxBuffer: 1024 * 1024,
  });
  return classifyCheck(checkId, processResult);
}

export function classifyCheck(checkId, processResult) {
  const stdout = typeof processResult.stdout === 'string' ? processResult.stdout.trim() : '';
  const stderr = typeof processResult.stderr === 'string' ? processResult.stderr.trim() : '';
  const parsed = stdout
    ? parseStructuredResult(stdout, checkId)
    : { result: null, fault: 'Checker emitted no structured result.' };

  if (processResult.error || processResult.status === null) {
    return {
      checkId,
      classification: 'grader_fault',
      candidateScore: null,
      assertionFailure: false,
      result: null,
      fault: processResult.error?.message ?? 'Checker process did not exit normally.',
      exitCode: processResult.status,
      stderr,
    };
  }

  if (!parsed.result) {
    return {
      checkId,
      classification: 'grader_fault',
      candidateScore: null,
      assertionFailure: false,
      result: null,
      fault: parsed.fault,
      exitCode: processResult.status,
      stderr,
    };
  }

  const expectedExitCode = parsed.result.status === 'passed' ? 0 : 1;
  if (processResult.status !== expectedExitCode) {
    return {
      checkId,
      classification: 'grader_fault',
      candidateScore: null,
      assertionFailure: false,
      result: null,
      fault: `Checker exited ${processResult.status} for a ${parsed.result.status} result; expected ${expectedExitCode}.`,
      exitCode: processResult.status,
      stderr,
    };
  }

  const passed = parsed.result.status === 'passed';
  return {
    checkId,
    classification: passed ? 'passed' : 'assertion_failure',
    candidateScore: passed,
    assertionFailure: !passed,
    result: parsed.result,
    fault: null,
    exitCode: processResult.status,
    stderr,
  };
}
