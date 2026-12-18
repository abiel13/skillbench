export interface GraderAssertion {
  id: string;
  passed: boolean;
  expected?: unknown;
  actual?: unknown;
  failureCode?: string;
}

export interface GraderStructuredResult {
  schemaVersion: 1;
  checkId: string;
  status: 'passed' | 'failed';
  message: string;
  evidence: unknown;
  assertions: GraderAssertion[];
  failures: GraderAssertion[];
}

export interface GraderCheckRun {
  checkId: string;
  classification: 'passed' | 'assertion_failure' | 'grader_fault';
  candidateScore: boolean | null;
  assertionFailure: boolean;
  result: GraderStructuredResult | null;
  fault: string | null;
  exitCode: number | null;
  stderr: string;
}

export function runCheck(
  checkId: string,
  candidateDirectory: string,
  options?: { injectGraderCrash?: boolean },
): GraderCheckRun;

export function classifyCheck(checkId: string, processResult: {
  status: number | null;
  stdout: string | null;
  stderr: string | null;
  error?: Error;
}): GraderCheckRun;
