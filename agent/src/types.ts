export type IssueState =
  | "DISCOVERED"
  | "TRIAGED"
  | "PATCHING"
  | "LOCAL_TESTS"
  | "CANDIDATE_COMMIT"
  | "SONAR_ANALYSIS"
  | "VERIFYING"
  | "RETRYING"
  | "READY_FOR_APPROVAL"
  | "REJECTED"
  | "FAILED";

export type IssueSeverity = "BLOCKER" | "CRITICAL" | "MAJOR" | "MINOR" | "INFO";

export interface DebtIssue {
  key: string;
  rule: string;
  severity: IssueSeverity;
  component: string;
  line?: number;
  message: string;
  state: IssueState;
  attempts: number;
  branch?: string;
  startingCommitSha?: string;
  candidateCommitSha?: string;
  tirionRunId?: string;
  sonarAnalysisId?: string;
  failureReason?: string;
  updatedAt: string;
}

export interface VerificationResult {
  testsPassed: boolean;
  testSummary: string;
  sonarGatePassed: boolean;
  sonarSummary: string;
  verifiedAt: string;
}

export interface TirionRunReceipt {
  sessionId: string;
  status: "completed" | "failed";
  exitCode: number;
  finalText: string;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
}

export interface CheckpointState {
  schemaVersion: 1;
  runId: string;
  sonarOrg: string;
  sonarProjectKey: string;
  issues: Record<string, DebtIssue>;
  updatedAt: string;
}
