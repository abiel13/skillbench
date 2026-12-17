import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repositoryRoot = fileURLToPath(new URL('../', import.meta.url));
const verificationScript = fileURLToPath(
  new URL('../examples/cart-zero/grader/verify.mjs', import.meta.url),
);

interface CheckRun {
  checkId: string;
  classification: 'passed' | 'assertion_failure' | 'grader_fault';
  candidateScore: boolean | null;
  assertionFailure: boolean;
  result: {
    message: string;
    failures: Array<{ failureCode?: string }>;
  } | null;
}

interface VerificationReport {
  checker: { entryPoint: string; checkIds: string[] };
  brokenFixture: {
    outcome: string;
    candidateScore: boolean | null;
    checks: CheckRun[];
  };
  reference: {
    outcome: string;
    candidateScore: boolean | null;
    checks: CheckRun[];
  };
  graderCrash: CheckRun;
  sourceTrees: {
    fixture: { beforeSha256: string; afterSha256: string; unchanged: boolean };
    reference: { beforeSha256: string; afterSha256: string; unchanged: boolean };
  };
  verificationPassed: boolean;
}

describe('cart-zero independent grader integration', () => {
  it('distinguishes the broken fixture, reference fix, and a real grader crash', () => {
    const command = spawnSync(process.execPath, [verificationScript], {
      cwd: repositoryRoot,
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
    });

    expect(command.status).toBe(0);
    expect(command.stderr).toBe('');

    const report = JSON.parse(command.stdout) as VerificationReport;
    expect(report.verificationPassed).toBe(true);
    expect(report.checker.entryPoint).toBe('examples/cart-zero/grader/check.mjs <checkId>');
    expect(report.checker.checkIds).toEqual(['zero', 'positive', 'invalid', 'neighbors']);

    expect(report.brokenFixture.outcome).toBe('task_failure');
    expect(report.brokenFixture.candidateScore).toBe(false);
    expect(
      Object.fromEntries(
        report.brokenFixture.checks.map((check) => [check.checkId, check.classification]),
      ),
    ).toEqual({
      zero: 'assertion_failure',
      positive: 'passed',
      invalid: 'passed',
      neighbors: 'passed',
    });
    const zeroResult = report.brokenFixture.checks.find((check) => check.checkId === 'zero');
    expect(zeroResult?.result?.message).toContain('line disappeared');
    expect(zeroResult?.result?.failures.map((failure) => failure.failureCode)).toContain(
      'line_disappeared',
    );

    expect(report.reference.outcome).toBe('task_success');
    expect(report.reference.candidateScore).toBe(true);
    expect(report.reference.checks.map((check) => check.classification)).toEqual([
      'passed',
      'passed',
      'passed',
      'passed',
    ]);

    expect(report.graderCrash.classification).toBe('grader_fault');
    expect(report.graderCrash.candidateScore).toBeNull();
    expect(report.graderCrash.assertionFailure).toBe(false);
    expect(report.graderCrash.result).toBeNull();

    expect(report.sourceTrees.fixture.unchanged).toBe(true);
    expect(report.sourceTrees.fixture.beforeSha256).toBe(report.sourceTrees.fixture.afterSha256);
    expect(report.sourceTrees.reference.unchanged).toBe(true);
    expect(report.sourceTrees.reference.beforeSha256).toBe(report.sourceTrees.reference.afterSha256);
  }, 30000);
});
