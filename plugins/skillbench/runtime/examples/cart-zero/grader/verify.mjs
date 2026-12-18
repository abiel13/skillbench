import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCheck } from './result-handler.mjs';

const graderDirectory = fileURLToPath(new URL('.', import.meta.url));
const exampleDirectory = resolve(graderDirectory, '..');
const fixtureDirectory = join(exampleDirectory, 'fixture');
const referenceDirectory = join(exampleDirectory, 'reference');
const checkIds = ['zero', 'positive', 'invalid', 'neighbors'];

function treeHash(directory) {
  const hash = createHash('sha256');
  const visit = (currentDirectory) => {
    const entries = readdirSync(currentDirectory, { withFileTypes: true }).sort((left, right) =>
      left.name.localeCompare(right.name),
    );

    for (const entry of entries) {
      const absolutePath = join(currentDirectory, entry.name);
      if (entry.isDirectory()) {
        visit(absolutePath);
      } else if (entry.isFile()) {
        const pathFromRoot = relative(directory, absolutePath).split(sep).join('/');
        hash.update(pathFromRoot);
        hash.update('\0');
        hash.update(readFileSync(absolutePath));
        hash.update('\0');
      } else {
        throw new Error(`Unexpected non-file in candidate tree: ${absolutePath}`);
      }
    }
  };

  visit(directory);
  return hash.digest('hex');
}

function summarizeCandidate(checks) {
  const hasFault = checks.some((check) => check.classification === 'grader_fault');
  const hasFailure = checks.some((check) => check.classification === 'assertion_failure');
  const outcome = hasFault ? 'infrastructure_error' : hasFailure ? 'task_failure' : 'task_success';

  return {
    outcome,
    candidateScore: hasFault ? null : !hasFailure,
    checks,
  };
}

function isExpectedBrokenFixture(candidate) {
  const byId = Object.fromEntries(candidate.checks.map((check) => [check.checkId, check]));
  const zeroFailureCodes = byId.zero?.result?.failures.map((failure) => failure.failureCode) ?? [];
  return (
    candidate.outcome === 'task_failure' &&
    candidate.candidateScore === false &&
    byId.zero?.classification === 'assertion_failure' &&
    zeroFailureCodes.includes('line_disappeared') &&
    ['positive', 'invalid', 'neighbors'].every((id) => byId[id]?.classification === 'passed')
  );
}

function isExpectedReference(candidate) {
  return (
    candidate.outcome === 'task_success' &&
    candidate.candidateScore === true &&
    candidate.checks.length === checkIds.length &&
    candidate.checks.every((check) => check.classification === 'passed')
  );
}

function isExpectedGraderFault(fault) {
  return (
    fault.classification === 'grader_fault' &&
    fault.candidateScore === null &&
    fault.assertionFailure === false &&
    fault.result === null
  );
}

function main() {
  const temporaryDirectory = mkdtempSync(join(tmpdir(), 'skillbench-cart-zero-'));
  const fixtureCopy = join(temporaryDirectory, 'fixture-copy');
  const referenceCopy = join(temporaryDirectory, 'reference-copy');
  const fixtureHashBefore = treeHash(fixtureDirectory);
  const referenceHashBefore = treeHash(referenceDirectory);

  try {
    cpSync(fixtureDirectory, fixtureCopy, { recursive: true });
    cpSync(referenceDirectory, referenceCopy, { recursive: true });

    const broken = summarizeCandidate(
      checkIds.map((checkId) => runCheck(checkId, fixtureCopy)),
    );
    const reference = summarizeCandidate(
      checkIds.map((checkId) => runCheck(checkId, referenceCopy)),
    );
    const graderFault = runCheck('zero', fixtureCopy, { injectGraderCrash: true });

    const fixtureHashAfter = treeHash(fixtureDirectory);
    const referenceHashAfter = treeHash(referenceDirectory);
    const report = {
      checker: {
        entryPoint: 'examples/cart-zero/grader/check.mjs <checkId>',
        checkIds,
      },
      brokenFixture: broken,
      reference,
      graderCrash: graderFault,
      sourceTrees: {
        fixture: {
          beforeSha256: fixtureHashBefore,
          afterSha256: fixtureHashAfter,
          unchanged: fixtureHashBefore === fixtureHashAfter,
        },
        reference: {
          beforeSha256: referenceHashBefore,
          afterSha256: referenceHashAfter,
          unchanged: referenceHashBefore === referenceHashAfter,
        },
      },
    };
    report.verificationPassed =
      isExpectedBrokenFixture(broken) &&
      isExpectedReference(reference) &&
      isExpectedGraderFault(graderFault) &&
      report.sourceTrees.fixture.unchanged &&
      report.sourceTrees.reference.unchanged;

    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exitCode = report.verificationPassed ? 0 : 1;
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
}
