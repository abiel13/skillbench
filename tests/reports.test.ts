import { describe, expect, it } from 'vitest';
import { compare, renderReports, type Experiment, type Attempt } from '../src/reports.js';

function attempt(pairId: number, arm: Attempt['arm'], score: boolean | null): Attempt {
  return {
    schemaVersion: 1, pairId, arm, order: 2 * pairId - (arm === 'baseline' ? 1 : 0),
    skillAvailable: arm === 'treatment', skillInvocationEvidence: null,
    relativeDirectory: `pairs/${pairId}/${arm}`, startedAt: '', finishedAt: '',
    runId: 'attempt', runDirectory: '', executionMode: 'test_adapter', simulated: true,
    scenario: null, status: score === null ? 'infrastructure_error' : score ? 'task_success' : 'task_failure',
    candidateScore: score, taskSuccess: score, message: '', startingTreeSha256: 'fixture',
    copiedTreeSha256: 'fixture', promptSha256: 'prompt', referenceSha256: 'reference',
    sourceTrees: {
      fixtureAfterSha256: 'fixture', fixtureBeforeSha256: 'fixture', fixtureUnchanged: true,
      referenceAfterSha256: 'reference', referenceBeforeSha256: 'reference', referenceUnchanged: true,
    },
    agentExecution: {
      status: 'completed', terminationReason: 'normal_exit', exitCode: 0, processSignal: null,
      completionObserved: true, liveAttemptStarted: false, wallMs: 10,
    },
    grader: { status: score === null ? 'fault' : 'completed', wallMs: 2, checks: [{
      checkId: 'zero', classification: score === null ? 'grader_fault' : score ? 'passed' : 'assertion_failure',
      candidateScore: score, assertionFailure: score === false, result: null, fault: null,
      exitCode: score ? 0 : 1, stderr: '', durationMs: 2,
    }] },
    changedPaths: [], candidateFilePaths: [], disallowedPaths: [], nonRegularPaths: [],
    patch: '', preflight: null, requestedModel: null,
    metrics: {
      agentWallMs: 10, graderWallMs: 2, inputTokens: null, outputTokens: null,
      cachedInputTokens: null, toolCallCount: null, missingReasons: {},
    },
    artifacts: {
      prompt: 'prompt.txt', trace: 'trace.jsonl', stderr: 'stderr.log',
      finalMessage: 'final-message.txt', changedPaths: 'changed-paths.json', patch: 'changes.patch',
      checks: 'checks.json', result: 'result.json', manifest: 'manifest.json',
      inputFixture: 'inputs/fixture', workspace: 'candidate',
    },
  };
}

function experiment(...scores: [boolean | null, boolean | null][]): Experiment {
  return {
    runId: 'trial-1', name: 'Sample', question: 'Does the skill help?', simulated: true,
    skillName: 'boundary-testing', skillHash: 'skill', model: 'test', status: 'complete',
    repetitions: scores.length,
    attempts: scores.flatMap(([a, b], index) => [
      attempt(index + 1, 'baseline', a), attempt(index + 1, 'treatment', b),
    ]),
  };
}

describe('paired comparisons', () => {
  it('pairs by repetition and arm, including ties and excluding grader faults', () => {
    const e = experiment([true, false], [true, true], [false, false], [false, true], [false, true], [null, true]);
    e.attempts.reverse();
    const result = compare(e);
    expect(result).toMatchObject({
      simulated: true, eligiblePairs: 5, excludedPairs: 1,
      outcomes: { both: 1, neither: 1, treatmentOnly: 2, baselineOnly: 1 },
      baselineSuccessRate: 0.4, treatmentSuccessRate: 0.6, differencePercentagePoints: 20,
      baseline: {
        attempts: 6, infrastructureErrors: 1,
        checks: [{ checkId: 'zero', passed: 2, failed: 3, graded: 5, faults: 1 }],
      },
      exclusions: [{ pairId: 6, reasons: ['baseline — grader fault'] }],
    });
    expect(compare(experiment([true, false])).differencePercentagePoints).toBe(-100);
    expect(compare(experiment([true, true])).differencePercentagePoints).toBe(0);
  });

  it('computes medians of paired differences on independent availability denominators', () => {
    const e = experiment([true, true], [true, false], [false, false], [true, null]);
    e.attempts.forEach((a, i) => {
      a.metrics.agentWallMs = [10, 20, 30, 100, 80, 90, 0, 0][i];
      a.metrics.inputTokens = [0, 10, null, 90, 20, 22, 99, 1][i];
    });
    const { measurements } = compare(e);
    expect(measurements.find(row => row.metric === 'agentWallMs')).toMatchObject({
      pairs: 3, baselineMedian: 30, treatmentMedian: 90, medianPairedDifference: 10,
    });
    expect(measurements.find(row => row.metric === 'inputTokens')).toMatchObject({
      pairs: 2, baselineMedian: 10, treatmentMedian: 16, medianPairedDifference: 6,
    });
    expect(measurements.find(row => row.metric === 'toolCallCount')).toMatchObject({
      pairs: 0, baselineMedian: null, treatmentMedian: null, medianPairedDifference: null,
    });
  });

  it('keeps budget failures in the denominator and distinguishes interrupted scheduling', () => {
    const e = experiment([true, false], [false, true]);
    e.attempts[1].status = 'budget_failure';
    e.attempts.pop();
    e.repetitions = 3;
    expect(compare(e)).toMatchObject({
      treatment: { timeouts: 1 }, eligiblePairs: 1, differencePercentagePoints: -100,
      excludedPairs: 1, unscheduledPairs: 1,
    });
  });

  it('does not report a tie for missing, contaminated, or unmeasured pairs', () => {
    const e = experiment([true, true], [false, true], [null, null], [false, true]);
    e.attempts[1].promptSha256 = 'another prompt';
    e.attempts[2].skillAvailable = true;
    e.attempts.pop();
    const { markdown, comparison } = renderReports(e);
    expect(comparison).toMatchObject({
      eligiblePairs: 0, excludedPairs: 4,
      baselineSuccessRate: null, treatmentSuccessRate: null, differencePercentagePoints: null,
    });
    expect(markdown).toContain('Inconclusive');
    expect(markdown).not.toMatch(/NaN|Infinity|Tie|undefined/);
  });

  it('rejects a contradictory successful score when regenerating from saved evidence', () => {
    const e = experiment([true, true]);
    e.attempts[0].grader.checks = [];
    expect(compare(e).exclusions[0].reasons).toContain('baseline — missing success evidence');
    e.attempts[0].taskSuccess = false;
    expect(compare(e).exclusions[0].reasons).toContain('baseline — inconsistent score');
  });
});

describe('local reports', () => {
  it('regenerates identical reports from JSON with real patch sizes and measured zeroes', () => {
    const e = experiment([false, true]);
    const a = e.attempts[1];
    a.patch = 'diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -1,2 +1,3 @@\n-a\n-b\n+a\n+new\n+🌿\n';
    a.changedPaths = ['file'];
    const rendered = renderReports(e);
    expect(renderReports(JSON.parse(JSON.stringify(e)))).toEqual(rendered);
    expect(rendered.comparison.edits[1]).toMatchObject({
      linesAdded: 2, linesRemoved: 1, pathsChanged: 1, diffBytes: Buffer.byteLength(a.patch),
    });
    expect(rendered.comparison.edits[0]).toMatchObject({ linesAdded: 0, linesRemoved: 0 });
    for (const output of [rendered.terminal, rendered.html, rendered.markdown]) {
      expect(output).toContain('SIMULATED');
      expect(output).toContain('+100 pp');
      expect(output).toContain('single paired observation');
    }
    expect(rendered.markdown).toContain('pairs/1/treatment/checks.json');
    expect(rendered.html).toContain('invocation unknown');
    expect(rendered.html).toContain('skillbench replay trial-1');
  });

  it('escapes untrusted names, patches, terminal controls and links', () => {
    const e = experiment([true, false]);
    e.name = '</title><script>alert(1)</script>';
    const a = e.attempts[1];
    a.message = '[link](javascript:alert)\n# hijacked';
    a.patch = '</pre><img src=x>';
    a.changedPaths = ['<svg onload=alert()>'];
    a.relativeDirectory = 'https://example.org';
    e.question = '\u001b[31mQuestion';
    const report = renderReports(e);
    expect(report.html).not.toMatch(/<script|<svg|<img|https:\/\/example/);
    expect(report.html).toContain('&lt;/pre&gt;');
    expect(report.terminal).not.toContain('\u001b');
    expect(report.markdown).not.toMatch(/<script|<svg|\[link\]\(|\n# hijacked|https:\/\/example/);
  });

  it('does not present lost edits as measured zero and labels live replay explicitly', () => {
    const e = experiment([false, false]);
    e.simulated = false;
    e.attempts.forEach(a => { a.simulated = false; });
    e.attempts[0].truncated = true;
    const { comparison, markdown, html } = renderReports(e);
    expect(comparison.edits[0]).toMatchObject({
      linesAdded: null, linesRemoved: null, pathsChanged: null, diffBytes: null,
    });
    expect(markdown).toContain('Capture was truncated');
    expect(html).toContain('skillbench replay trial-1 --live');
  });
});
