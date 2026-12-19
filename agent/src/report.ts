import { workflowRunApprovalRequests, type WorkflowRunRecord } from "@future-agi/omega-core";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { JsonObject, JsonValue } from "@future-agi/omega-core";
import { workflowData } from "./nightgate.ts";

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringField(value: unknown, key: string): string | undefined {
  return isObject(value) && typeof value[key] === "string" ? value[key] : undefined;
}

function numberField(value: unknown, key: string): number | undefined {
  if (!isObject(value)) return undefined;
  const field = value[key];
  return typeof field === "number" && Number.isSafeInteger(field) ? field : undefined;
}

function outputOf(record: WorkflowRunRecord): Record<string, unknown> {
  const output = workflowData(record.run.output);
  if (stringField(output, "finalState") !== undefined) return output;
  const verifyStep = record.run.steps.find((step) => step.nodeId === "verify");
  const verifyOutput = workflowData(verifyStep?.output);
  return Object.keys(verifyOutput).length > 0 ? { ...verifyOutput, ...output } : output;
}

function issueKeyOf(record: WorkflowRunRecord): string {
  return stringField(record.input.input, "issueKey") ?? record.id;
}

function tableRows(rows: readonly string[][]): string {
  return rows.map((row) => `| ${row.map((cell) => cell.replace(/\|/g, "\\|")).join(" | ")} |`).join("\n");
}

export function renderMorningReport(
  records: readonly WorkflowRunRecord[],
  logEntries: readonly JsonObject[] = [],
): string {
  const issues = new Map<string, WorkflowRunRecord>();
  for (const record of records) {
    const key = issueKeyOf(record);
    const current = issues.get(key);
    if (current === undefined || current.updatedAt < record.updatedAt) {
      issues.set(key, record);
    }
  }

  const verified = [...issues.values()].filter((record) => {
    const output = outputOf(record);
    const candidateCommitSha = stringField(output, "candidateCommitSha");
    return output.candidateVerified === true &&
      output.testsPassed === true &&
      stringField(output, "verificationOutcome") === "VERIFIED" &&
      candidateCommitSha !== undefined &&
      stringField(output, "pullRequestHeadSha") === candidateCommitSha;
  });
  const failed = [...issues.values()].filter((record) => {
    const output = outputOf(record);
    return record.run.status === "failed" || output.finalState === "FAILED";
  });
  const rejected = [...issues.values()].filter((record) => outputOf(record).finalState === "REJECTED");
  const pending = [...issues.values()].filter((record) => {
    if (record.status !== "waiting") return false;
    return workflowRunApprovalRequests(record).length > 0;
  });
  const skipped = [...issues.values()].filter((record) => {
    const output = outputOf(record);
    return output.finalState === "UNVERIFIED" || output.finalState === "DRY_RUN";
  });

  const issueRows = [...issues.entries()].map(([key, record]) => {
    const output = outputOf(record);
    return [
      key,
      stringField(output, "finalState") ?? record.status.toUpperCase(),
      output.candidateVerified === true ? "verified" : "not verified",
      stringField(output, "candidateCommitSha") ?? "—",
      numberField(output, "pullRequestNumber")?.toString() ?? "—",
      stringField(output, "pullRequestHeadSha") ?? "—",
      stringField(output, "verificationOutcome") ?? "—",
      stringField(output, "finalReason") ?? stringField(output, "verificationReason") ?? "—",
    ];
  });
  const crashEvents = logEntries.filter((entry) =>
    entry.state === "WORKFLOW_INTERRUPTED" || entry.state === "WORKFLOW_RESUMED",
  );
  const crashRows = crashEvents.map((entry) => [
    stringField(entry.evidence, "interruptedAt") ??
      (typeof entry.timestamp === "string" ? entry.timestamp : "unknown"),
    typeof entry.state === "string" ? entry.state : "unknown",
    typeof entry.issueKey === "string" ? entry.issueKey : "unknown",
    stringField(entry.evidence, "reason") ??
      stringField(entry.evidence, "fromCheckpoint") ??
      "—",
  ]);
  const pendingRows = pending.map((record) => [
    issueKeyOf(record),
    workflowRunApprovalRequests(record).map((request) => request.reason).join("; ") || "Human decision required",
  ]);
  const sonarRows = [...issues.values()].map((record) => {
    const step = record.run.steps.find((item) => item.nodeId === "sonar_analysis");
    const stepOutput = workflowData(step?.output);
    const candidateEvidence = isObject(stepOutput.candidateEvidence)
      ? stepOutput.candidateEvidence
      : {};
    const pickString = (key: string) =>
      stringField(stepOutput, key) ?? stringField(candidateEvidence, key);
    const pullRequestNumber = numberField(stepOutput, "pullRequestNumber");
    const evidenceSummary = [
      pullRequestNumber === undefined && pickString("pullRequestKey") === undefined
        ? undefined
        : `PR ${pullRequestNumber?.toString() ?? pickString("pullRequestKey")}`,
      pickString("pullRequestUrl"),
      `PR head SHA ${pickString("pullRequestHeadSha") ?? "unknown"}`,
      `candidate SHA ${pickString("candidateCommitSha") ?? "unknown"}`,
      `analyzed SHA ${pickString("analyzedCommitSha") ?? "unknown"}`,
      pickString("analysisDate"),
      pickString("qualityGateStatus"),
      pickString("verificationOutcome"),
    ].filter((field): field is string => field !== undefined).join("; ");
    return [
      issueKeyOf(record),
      stringField(stepOutput, "state") ?? (record.status === "waiting" ? "pending" : "not run"),
      evidenceSummary || stringField(stepOutput, "sonarAnalysisReason") ||
        "No candidate-specific analysis evidence.",
    ];
  });
  const testRows = [...issues.values()].map((record) => {
    const step = record.run.steps.find((item) => item.nodeId === "local_tests");
    const stepOutput = workflowData(step?.output);
    const duration = typeof stepOutput.durationMs === "number"
      ? `${stepOutput.durationMs}ms`
      : "duration unknown";
    const exitCode = typeof stepOutput.exitCode === "number"
      ? `exit ${stepOutput.exitCode}`
      : "exit unknown";
    const summary = stringField(stepOutput, "testSummary")?.replace(/\s+/g, " ").slice(0, 1000);
    return [
      issueKeyOf(record),
      stepOutput.testsPassed === true ? `passed (${duration}; ${exitCode})` : `not passed / skipped (${duration}; ${exitCode})`,
      summary ?? "No independent test result.",
    ];
  });
  const recoveryOutcomes = logEntries.filter((entry) =>
    entry.state === "WORKFLOW_RESUMED" || entry.state === "WORKFLOW_INTERRUPTED",
  );
  const publicationEvents = logEntries.filter((entry) =>
    typeof entry.state === "string" &&
    (entry.state.startsWith("PUSH_") || entry.state.startsWith("DRAFT_PR_")),
  );
  const publicationRows = publicationEvents.map((entry) => [
    typeof entry.issueKey === "string" ? entry.issueKey : "unknown",
    stringField(entry, "operation") ?? "unknown",
    typeof entry.state === "string" ? entry.state : "unknown",
    stringField(entry, "candidateCommitSha") ?? "unknown",
    stringField(entry, "reason") ?? "—",
  ]);

  return [
    "# NightGate morning report",
    "",
    `Generated: ${new Date().toISOString()}`,
    "",
    "## Summary",
    "",
    `- Discovered issues: ${issues.size}`,
    `- Independently verified fixes: ${verified.length}`,
    `- Failed issues: ${failed.length}`,
    `- Rejected issues: ${rejected.length}`,
    `- Pending human approvals: ${pending.length}`,
    `- Skipped or unverified issues: ${skipped.length}`,
    "",
    "## Issue outcomes",
    "",
    "| Issue | State | Independent verification | Candidate commit SHA | PR number | PR head SHA | Verification outcome | Reason |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    tableRows(issueRows),
    "",
    "## Human approvals pending",
    "",
    "| Issue | Required decision |",
    "| --- | --- |",
    tableRows(pendingRows),
    "",
    "## SonarQube verification",
    "",
    "| Issue | Analysis state | Evidence / limitation |",
    "| --- | --- | --- |",
    tableRows(sonarRows),
    "",
    "A project-wide quality-gate result is not treated as candidate verification. A verified result requires a SonarQube pull-request record whose analysis date, passing quality gate, and commit SHA match the isolated candidate.",
    "",
    "## Local tests",
    "",
    "| Issue | Result | Summary |",
    "| --- | --- | --- |",
    tableRows(testRows),
    "",
    "## Crash and recovery",
    "",
    "| Timestamp | Event | Issue | Outcome |",
    "| --- | --- | --- | --- |",
    tableRows(crashRows),
    "",
    recoveryOutcomes.length === 0
      ? "No crash or restart evidence has been recorded."
      : `${recoveryOutcomes.length} crash/recovery event(s) recorded.`,
    "",
    "## Candidate publication recovery",
    "",
    "| Issue | Operation | State | Candidate SHA | Recovery detail |",
    "| --- | --- | --- | --- | --- |",
    tableRows(publicationRows),
    "",
    "## Remaining work and limitations",
    "",
    "- Draft PR submission is opt-in and requires GITHUB_TOKEN and GITHUB_REPOSITORY; this report does not imply a live push or PR operation occurred.",
    "- SonarQube verification is bounded and tied to the exact candidate SHA reported for the PR; missing, stale, or failed analysis cannot reach human approval.",
    "- Push and draft-PR operations write a durable intent/status journal and reconcile interrupted outcomes against exact remote SHA and PR metadata; ambiguous outcomes require manual recovery.",
    "- The PR-list API associates its quality-gate status and analysis date with a commit SHA, but does not expose a separate analysis ID.",
    "- An interrupted Tirion worktree is rejected for manual reconciliation rather than automatically re-running source edits.",
    "- No candidate is automatically merged.",
    "",
  ].join("\n");
}

export async function writeMorningReport(
  records: readonly WorkflowRunRecord[],
  reportPath: string,
  logEntries: readonly JsonObject[] = [],
): Promise<void> {
  await mkdir(path.dirname(reportPath), { recursive: true });
  await writeFile(reportPath, renderMorningReport(records, logEntries), "utf8");
}

export function issueStateFromJson(value: JsonValue): string | undefined {
  return stringField(value, "finalState");
}
