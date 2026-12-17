import type { BaselineRunReport } from './cart-zero/runner.js';

export type Attempt = BaselineRunReport & {
  pairId: number;
  arm: 'baseline' | 'treatment';
  order: number;
  skillAvailable: boolean;
  skillInvocationEvidence: string | null;
  relativeDirectory: string;
  startedAt: string;
  finishedAt: string;
};

export interface Experiment {
  runId: string;
  name: string;
  question: string;
  simulated: boolean;
  skillName: string;
  skillHash: string;
  model: string;
  status: string;
  diagnostic?: string;
  reproductionNote?: string;
  repetitions: number;
  attempts: Attempt[];
}

export const metrics = {
  agentWallMs: 'Agent time (ms)',
  graderWallMs: 'Grading time (ms)',
  inputTokens: 'Input tokens',
  cachedInputTokens: 'Cached input tokens',
  outputTokens: 'Output tokens',
  toolCallCount: 'Tool calls',
} as const;

function median(values: number[]) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

// The runner includes whole files in each hunk. Count the shortest line edit
// script instead of treating unchanged lines as deletions and insertions.
function lineChanges({ patch, nonRegularPaths, truncated }: Attempt) {
  const unavailable = { linesAdded: null, linesRemoved: null };
  if (truncated || nonRegularPaths.length || patch.includes('\0') || patch.length > 512_000) return unavailable;
  let linesAdded = 0;
  let linesRemoved = 0;
  let budget = 2_000_000;
  for (const file of patch.split(/^diff --git /m).slice(1)) {
    const hunks = file.split(/^@@ .* @@.*\n/m).slice(1);
    if (!hunks.length) return unavailable;
    for (const hunk of hunks) {
      const lines = hunk.split('\n');
      const old = lines.filter(line => line.startsWith('-')).map(line => line.slice(1));
      const added = lines.filter(line => line.startsWith('+')).map(line => line.slice(1));
      budget -= old.length * added.length;
      if (budget < 0) return unavailable;
      const lengths = new Uint32Array(added.length + 1);
      for (const removed of old) {
        let previous = 0;
        for (let j = 1; j <= added.length; j++) {
          const above = lengths[j];
          lengths[j] = removed === added[j - 1]
            ? previous + 1 : Math.max(above, lengths[j - 1]);
          previous = above;
        }
      }
      linesAdded += added.length - lengths[added.length];
      linesRemoved += old.length - lengths[added.length];
    }
  }
  return { linesAdded, linesRemoved };
}

function exclusion(attempt: Attempt, experiment: Experiment): string | null {
  if (attempt.grader.status === 'fault' || attempt.grader.checks.some(c => c.classification === 'grader_fault')) return 'grader fault';
  if (typeof attempt.candidateScore !== 'boolean' || ['blocked', 'incomplete', 'infrastructure_error'].includes(attempt.status)) {
    return `${attempt.status} (${attempt.agentExecution.terminationReason})`;
  }
  if (attempt.candidateScore !== attempt.taskSuccess || (attempt.status === 'task_success') !== attempt.candidateScore) {
    return 'inconsistent score';
  }
  if (attempt.candidateScore && (attempt.grader.status !== 'completed' || !attempt.grader.checks.length ||
      attempt.grader.checks.some(c => c.classification !== 'passed'))) return 'missing success evidence';
  if (attempt.simulated !== experiment.simulated) return 'mixed execution modes';
  if (!attempt.sourceTrees.fixtureUnchanged || !attempt.sourceTrees.referenceUnchanged ||
      attempt.startingTreeSha256 !== attempt.copiedTreeSha256) return 'source integrity failure';
  if (attempt.skillAvailable !== (attempt.arm === 'treatment')) return 'skill availability mismatch';
  return null;
}

type Pair = { baseline: Attempt; treatment: Attempt };

function summarizeMetric(pairs: Pair[], key: keyof typeof metrics) {
  const observations = pairs.flatMap(({baseline, treatment}) => {
    const a = baseline.metrics[key];
    const b = treatment.metrics[key];
    return a !== null && b !== null && Number.isFinite(a) && Number.isFinite(b)
      ? [{ a, b, delta: b - a }] : [];
  });
  return {
    metric: key,
    pairs: observations.length,
    baselineMedian: median(observations.map(row => row.a)),
    treatmentMedian: median(observations.map(row => row.b)),
    medianPairedDifference: median(observations.map(row => row.delta)),
  };
}

function summarizeArm(attempts: Attempt[]) {
  const checks = attempts.flatMap(a => a.grader.checks);
  const ids = [...new Set(checks.map(check => check.checkId))];
  return {
    attempts: attempts.length,
    timeouts: attempts.filter(a => a.status === 'budget_failure').length,
    infrastructureErrors: attempts.filter(a => a.status === 'infrastructure_error').length,
    checks: ids.map(checkId => {
      const observed = checks.filter(c => c.checkId === checkId);
      const passed = observed.filter(c => c.classification === 'passed').length;
      const failed = observed.filter(c => c.classification === 'assertion_failure').length;
      return { checkId, passed, failed, graded: passed + failed, faults: observed.length - passed - failed };
    }),
  };
}

export function compare(experiment: Experiment) {
  const { attempts } = experiment;
  const outcomes = { both: 0, baselineOnly: 0, treatmentOnly: 0, neither: 0 };
  const eligible: Pair[] = [];
  const exclusions: Array<{ pairId: number; reasons: string[] }> = [];
  const pairs = new Map<number, Attempt[]>();
  for (const attempt of attempts) {
    const group = pairs.get(attempt.pairId) ?? [];
    group.push(attempt);
    pairs.set(attempt.pairId, group);
  }
  for (const [pairId, arms] of pairs) {
    const baseline = arms.find(a => a.arm === 'baseline');
    const treatment = arms.find(a => a.arm === 'treatment');
    const reasons = arms.flatMap(a => {
      const reason = exclusion(a, experiment);
      return reason ? [`${a.arm} — ${reason}`] : [];
    });
    if (!baseline || !treatment || arms.length !== 2) {
      reasons.push('missing or duplicate attempt');
    } else if (baseline.startingTreeSha256 !== treatment.startingTreeSha256 ||
               baseline.promptSha256 !== treatment.promptSha256 ||
               baseline.requestedModel !== treatment.requestedModel ||
               baseline.referenceSha256 !== treatment.referenceSha256) {
      reasons.push('different starting inputs or model');
    }
    if (reasons.length || !baseline || !treatment) {
      exclusions.push({ pairId, reasons });
      continue;
    }
    eligible.push({ baseline, treatment });
    if (baseline.candidateScore && treatment.candidateScore) outcomes.both++;
    else if (baseline.candidateScore) outcomes.baselineOnly++;
    else if (treatment.candidateScore) outcomes.treatmentOnly++;
    else outcomes.neither++;
  }
  const n = eligible.length;
  return {
    schemaVersion: 1,
    runId: experiment.runId,
    simulated: experiment.simulated,
    eligiblePairs: n,
    excludedPairs: exclusions.length,
    unscheduledPairs: Math.max(0, experiment.repetitions - pairs.size),
    exclusions,
    outcomes,
    baselineSuccessRate: n ? (outcomes.both + outcomes.baselineOnly) / n : null,
    treatmentSuccessRate: n ? (outcomes.both + outcomes.treatmentOnly) / n : null,
    differencePercentagePoints: n ? 100 * (outcomes.treatmentOnly - outcomes.baselineOnly) / n : null,
    measurements: (Object.keys(metrics) as Array<keyof typeof metrics>).map(key => summarizeMetric(eligible, key)),
    baseline: summarizeArm(attempts.filter(a => a.arm === 'baseline')),
    treatment: summarizeArm(attempts.filter(a => a.arm === 'treatment')),
    edits: attempts.map(a => ({
      pairId: a.pairId, arm: a.arm, pathsChanged: a.truncated ? null : a.changedPaths.length,
      diffBytes: a.truncated ? null : Buffer.byteLength(a.patch), ...lineChanges(a),
    })),
  };
}
