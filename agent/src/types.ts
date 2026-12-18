export type IssueState =
  | "DISCOVERED"
  | "TRIAGED"
  | "PATCHING"
  | "LOCAL_TESTS"
  | "CANDIDATE_COMMIT"
  | "SONAR_ANALYSIS"
  | "VERIFYING"
  | "UNVERIFIED"
  | "RETRYING"
  | "READY_FOR_APPROVAL"
  | "REJECTED"
  | "FAILED";

export type IssueSeverity = "BLOCKER" | "CRITICAL" | "MAJOR" | "MINOR" | "INFO";

export type VerificationOutcome =
  | "VERIFIED"
  | "QUALITY_GATE_FAILED"
  | "SHA_MISMATCH"
  | "API_ERROR"
  | "PENDING_ANALYSIS"
  | "MISSING_ANALYSIS";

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
  pullRequestNumber?: number;
  pullRequestUrl?: string;
  pullRequestHeadSha?: string;
  analysisDate?: string;
  qualityGateStatus?: string;
  verificationOutcome?: VerificationOutcome;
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
  valid: boolean;
  sessionId: string | null;
  status: "completed" | "failed";
  structuredStatus: string | null;
  exitClassification: string | null;
  exitCode: number;
  finalText: string;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  stopReason: string | null;
  startedAt: string;
  finishedAt: string;
  stderr: string;
  failureReason?: string;
}

export interface CheckpointState {
  schemaVersion: 1;
  runId: string;
  sonarOrg: string;
  sonarProjectKey: string;
  issues: Record<string, DebtIssue>;
  updatedAt: string;
}
