import {
  approvalStep,
  createOmega,
  decisionStep,
  defineWorkflow,
  inputStep,
  outputStep,
  toolStep,
  workflowEdge,
  type JsonObject,
  type ToolDefinition,
  type WorkflowCheckpointer,
} from "@future-agi/omega-core";
import type { AgentWorkflowRunOutput, OmegaWorkflow } from "@future-agi/omega-core";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, open, readFile } from "node:fs/promises";
import path from "node:path";
import {
  createOrReuseDraftPullRequest,
  findOpenPullRequest,
  type GitHubConfig,
} from "./github.ts";
import {
  fetchOpenIssues,
  pollPullRequestVerification,
  type PullRequestVerificationResult,
  type SonarConfig,
} from "./sonar.ts";
import {
  createFilePublicationJournal,
  reconcileCandidatePush,
  reconcileDraftPullRequest,
} from "./publication.ts";
import type { PublicationContext } from "./publication.ts";
import {
  type ChangedFileScopeResult,
  type WorktreeRecoveryResult,
  createCandidateCommit,
  createIssueWorktree,
  inspectRemoteCandidateBranch,
  pushCandidateBranch,
  runIndependentLocalTests,
  runTirionInWorktree,
  tirionReceiptAllowsProgress,
  validateChangedFileScope,
} from "./worker.ts";
import type { DebtIssue, TirionRunReceipt } from "./types.ts";

const terminalStates = new Set([
  "READY_FOR_APPROVAL",
  "HUMAN_APPROVED",
  "FAILED",
  "REJECTED",
  "UNVERIFIED",
  "DRY_RUN",
]);
const toolInputSchema: JsonObject = {
  type: "object",
  properties: {},
  additionalProperties: true,
};

export interface NightgateServices {
  discover(input: JsonObject): Promise<JsonObject>;
  triage(input: JsonObject): Promise<JsonObject>;
  patch(input: JsonObject): Promise<JsonObject>;
  localTests(input: JsonObject): Promise<JsonObject>;
  candidateCommit(input: JsonObject): Promise<JsonObject>;
  sonarAnalysis(input: JsonObject): Promise<JsonObject>;
}

export interface NightgateRunOptions {
  readonly runId: string;
  readonly issueKey: string;
  readonly threadId: string;
  readonly checkpointer: WorkflowCheckpointer;
  readonly logPath?: string;
  readonly metadata?: JsonObject;
}

function withoutCallId(input: JsonObject): JsonObject {
  return workflowData(input);
}

export function workflowData(value: unknown): JsonObject {
  const layers: JsonObject[] = [];
  let current = value;
  while (isJsonObject(current)) {
    if (
      typeof current.name === "string" &&
      typeof current.ok === "boolean" &&
      isJsonObject(current.content)
    ) {
      const { id: _id, name: _name, ok: _ok, content, metadata: _metadata, error: _error, ...fields } = current;
      layers.push(fields);
      current = content;
      continue;
    }
    if (current.kind === "approval" && isJsonObject(current.input)) {
      const { input, ...decision } = current;
      layers.push(decision);
      current = input;
      continue;
    }
    const { callId: _callId, ...fields } = current;
    layers.push(fields);
    break;
  }
  const result: JsonObject = {};
  for (const layer of layers.reverse()) {
    for (const [key, item] of Object.entries(layer)) {
      if (key !== "id" && key !== "name" && key !== "ok" && key !== "content" && key !== "metadata") {
        result[key] = item;
      }
    }
  }
  return result;
}

function stageTool(
  name: string,
  handler: (input: JsonObject) => Promise<JsonObject>,
): ToolDefinition<JsonObject, JsonObject> {
  return {
    name,
    description: `NightGate deterministic ${name} workflow stage.`,
    inputSchema: toolInputSchema,
    async execute(input) {
      return { ...withoutCallId(input), ...(await handler(withoutCallId(input))) };
    },
  };
}

export function gateTirionPatchResult(result: JsonObject): JsonObject {
  if (result.patchStatus === "dry_run") return result;
  const receipt = isJsonObject(result.receipt) ? result.receipt : {};
  const scopeCheck = isJsonObject(result.scopeCheck) ? result.scopeCheck : {};
  const recovery = isJsonObject(result.worktreeRecovery) ? result.worktreeRecovery : {};
  const receiptAccepted =
    receipt.valid === true &&
    receipt.status === "completed" &&
    receipt.structuredStatus === "completed" &&
    receipt.exitCode === 0 &&
    receipt.exitClassification === "success" &&
    typeof receipt.sessionId === "string" &&
    receipt.sessionId.length > 0 &&
    typeof receipt.model === "string" &&
    receipt.model.length > 0 &&
    typeof receipt.finalText === "string" &&
    typeof receipt.stopReason === "string" &&
    Number.isSafeInteger(receipt.inputTokens) &&
    Number.isSafeInteger(receipt.outputTokens);
  const scopeAccepted = scopeCheck.passed === true;
  const recoveryAccepted =
    recovery.safeToContinue === true &&
    (recovery.status === "created" || recovery.status === "existing_clean");
  const accepted =
    result.patchCompleted === true &&
    receiptAccepted &&
    scopeAccepted &&
    recoveryAccepted;
  if (accepted) {
    return { ...result, patchCompleted: true, patchStatus: "completed", state: "LOCAL_TESTS" };
  }

  const diagnostics = [
    stringValue(result.failureReason),
    stringValue(receipt.failureReason),
    stringValue(scopeCheck.reason),
    stringValue(recovery.reason),
    !receiptAccepted ? "Tirion receipt did not prove a valid completed run with exit code zero." : undefined,
    !scopeAccepted ? "Changed-file scope validation did not pass." : undefined,
    !recoveryAccepted ? "Existing worktree state is unsafe to continue." : undefined,
  ].filter((reason, index, reasons): reason is string =>
    reason !== undefined && reasons.indexOf(reason) === index,
  );
  return {
    ...result,
    patchCompleted: false,
    patchStatus: "rejected",
    state: "FAILED",
    failureReason: diagnostics.join(" "),
  };
}

export function createNightgateWorkflow(services: NightgateServices): OmegaWorkflow {
  const discover = stageTool("nightgate_discover", services.discover);
  const triage = stageTool("nightgate_triage", services.triage);
  const patch = stageTool(
    "nightgate_patch_tirion",
    async (input) => gateTirionPatchResult(await services.patch(input)),
  );
  const localTests = stageTool("nightgate_local_tests", services.localTests);
  const candidateCommit = stageTool("nightgate_candidate_commit", services.candidateCommit);
  const sonarAnalysis = stageTool("nightgate_sonar_analysis", services.sonarAnalysis);
  const verify = stageTool("nightgate_verify", async (input) => {
    const candidate = isJsonObject(input.candidateEvidence) ? input.candidateEvidence : {};
    const candidateCommitSha = stringValue(input.candidateCommitSha);
    const pullRequestNumber = safeIntegerValue(input.pullRequestNumber) ?? null;
    const analyzedCommitSha = stringValue(input.analyzedCommitSha) ??
      stringValue(candidate.analyzedCommitSha);
    const pullRequestHeadSha = stringValue(input.pullRequestHeadSha);
    const analysisDate = stringValue(input.analysisDate) ?? stringValue(candidate.analysisDate);
    const qualityGateStatus = stringValue(input.qualityGateStatus) ??
      stringValue(candidate.qualityGateStatus);
    const verificationOutcome = stringValue(input.verificationOutcome) ??
      stringValue(candidate.verificationOutcome);
    const sameCommit =
      candidateCommitSha !== undefined &&
      analyzedCommitSha === candidateCommitSha &&
      pullRequestHeadSha === candidateCommitSha;
    const hasPr = pullRequestNumber !== null &&
      typeof input.pullRequestUrl === "string" &&
      input.pullRequestUrl.length > 0;
    const hasAnalysisDate =
      analysisDate !== undefined &&
      Number.isFinite(Date.parse(analysisDate));
    const verified =
      input.testsPassed === true &&
      input.candidateCreated === true &&
      input.candidatePullRequestReady === true &&
      sameCommit &&
      hasPr &&
      hasAnalysisDate &&
      qualityGateStatus === "OK" &&
      verificationOutcome === "VERIFIED" &&
      candidate.verificationOutcome === "VERIFIED" &&
      candidate.evidenceSource === "api/project_pull_requests/list";
    return {
      candidateVerified: verified,
      verifiedCandidateSha: verified ? analyzedCommitSha : null,
      pullRequestNumber,
      pullRequestUrl: stringValue(input.pullRequestUrl) ?? null,
      pullRequestHeadSha: pullRequestHeadSha ?? null,
      candidateCommitSha: candidateCommitSha ?? null,
      analysisDate: analysisDate ?? null,
      qualityGateStatus: qualityGateStatus ?? null,
      verificationOutcome: verificationOutcome ?? "MISSING_ANALYSIS",
      verificationReason: verified
        ? "Passing local tests, exact draft PR head SHA, and SonarQube analysis for the candidate commit are verified."
        : "Passing tests, exact draft PR head SHA, valid analysis date, passing quality gate, and VERIFIED candidate-SHA analysis are required.",
    };
  });
  const finalize = stageTool("nightgate_report_result", async (input) => {
    const pullRequestNumber = safeIntegerValue(input.pullRequestNumber) ?? null;
    let state: string;
    let reason: string | undefined;
    if (input.patchStatus === "dry_run") {
      state = "DRY_RUN";
      reason = "Dry-run validated Omega workflow wiring without invoking Tirion or changing source files.";
    } else if (input.accepted === false) {
      state = "REJECTED";
      reason = stringValue(input.triageReason) ?? "Issue rejected during deterministic triage.";
    } else if (input.patchCompleted === false) {
      state = "FAILED";
      reason = stringValue(input.failureReason) ?? "Tirion receipt, scope, or worktree validation failed.";
    } else if (input.testsPassed === false) {
      state = "FAILED";
      reason = "Independent local tests did not pass.";
    } else if (input.candidateVerified !== true) {
      state = "UNVERIFIED";
      reason = stringValue(input.verificationReason) ??
        "Candidate-specific verification evidence is unavailable.";
    } else if (input.approved === true) {
      state = "HUMAN_APPROVED";
    } else if (input.approved === false) {
      state = "REJECTED";
      reason = "Human reviewer rejected the verified candidate.";
    } else {
      state = "UNVERIFIED";
      reason = "Human approval was not recorded.";
    }

    return {
      finalState: state,
      ...(reason === undefined ? {} : { finalReason: reason }),
      issueKey: stringValue(input.issueKey) ?? "unknown",
      candidateCommitSha: stringValue(input.candidateCommitSha) ?? null,
      candidateVerified: input.candidateVerified === true,
      testsPassed: input.testsPassed === true,
      approvalGranted: input.approved === true,
      pullRequestNumber,
      pullRequestUrl: stringValue(input.pullRequestUrl) ?? null,
      pullRequestHeadSha: stringValue(input.pullRequestHeadSha) ?? null,
      analysisDate: stringValue(input.analysisDate) ?? null,
      qualityGateStatus: stringValue(input.qualityGateStatus) ?? null,
      verificationOutcome: stringValue(input.verificationOutcome) ?? "MISSING_ANALYSIS",
    };
  });

  const steps = [
    inputStep("input"),
    toolStep("discover", discover),
    toolStep("triage", triage),
    decisionStep("triage_gate"),
    toolStep("patch_with_tirion", patch),
    decisionStep("patch_gate"),
    toolStep("local_tests", localTests, {
      retry: { maxAttempts: 3, backoffMs: 250 },
    }),
    decisionStep("test_gate"),
    toolStep("candidate_commit", candidateCommit),
    decisionStep("candidate_gate"),
    toolStep("sonar_analysis", sonarAnalysis, {
      retry: { maxAttempts: 3, backoffMs: 500 },
    }),
    toolStep("verify", verify),
    decisionStep("verification_gate"),
    approvalStep("ready_for_approval", {
      approvalId: "human_approval",
      reason: "Review the independently verified candidate before any merge.",
      required: true,
      allowedDecisions: ["approve", "reject"],
    }),
    decisionStep("approval_gate"),
    toolStep("report_result", finalize),
    outputStep("output"),
  ];

  return defineWorkflow({
    id: "nightgate-issue-remediation",
    name: "NightGate issue remediation",
    description:
      "Orchestrates deterministic SonarQube discovery, Tirion remediation, independent verification, and human approval.",
    steps,
    entryNodeIds: ["input"],
    outputNodeId: "output",
    edges: [
      workflowEdge("input", "discover"),
      workflowEdge("discover", "triage"),
      workflowEdge("triage", "triage_gate"),
      workflowEdge("triage_gate", "patch_with_tirion", {
        kind: "branch",
        condition: { path: "output.content.accepted", equals: true },
      }),
      workflowEdge("triage_gate", "report_result", { kind: "fallback" }),
      workflowEdge("patch_with_tirion", "patch_gate"),
      workflowEdge("patch_gate", "local_tests", {
        kind: "branch",
        condition: { path: "output.content.patchCompleted", equals: true },
      }),
      workflowEdge("patch_gate", "report_result", { kind: "fallback" }),
      workflowEdge("local_tests", "test_gate"),
      workflowEdge("test_gate", "candidate_commit", {
        kind: "branch",
        condition: { path: "output.content.testsPassed", equals: true },
      }),
      workflowEdge("test_gate", "report_result", { kind: "fallback" }),
      workflowEdge("candidate_commit", "candidate_gate"),
      workflowEdge("candidate_gate", "sonar_analysis", {
        kind: "branch",
        condition: { path: "output.content.candidatePullRequestReady", equals: true },
      }),
      workflowEdge("candidate_gate", "report_result", { kind: "fallback" }),
      workflowEdge("sonar_analysis", "verify"),
      workflowEdge("verify", "verification_gate"),
      workflowEdge("verification_gate", "ready_for_approval", {
        kind: "branch",
        condition: { path: "output.content.candidateVerified", equals: true },
      }),
      workflowEdge("verification_gate", "report_result", { kind: "fallback" }),
      workflowEdge("ready_for_approval", "approval_gate"),
      workflowEdge("approval_gate", "report_result"),
      workflowEdge("report_result", "output"),
    ],
  });
}

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function safeIntegerValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}

function issueToJson(issue: DebtIssue): JsonObject {
  return {
    key: issue.key,
    rule: issue.rule,
    severity: issue.severity,
    component: issue.component,
    ...(issue.line === undefined ? {} : { line: issue.line }),
    message: issue.message,
    state: issue.state,
    attempts: issue.attempts,
    ...(issue.branch === undefined ? {} : { branch: issue.branch }),
    ...(issue.startingCommitSha === undefined ? {} : { startingCommitSha: issue.startingCommitSha }),
    ...(issue.candidateCommitSha === undefined ? {} : { candidateCommitSha: issue.candidateCommitSha }),
    ...(issue.pullRequestNumber === undefined ? {} : { pullRequestNumber: issue.pullRequestNumber }),
    ...(issue.pullRequestUrl === undefined ? {} : { pullRequestUrl: issue.pullRequestUrl }),
    ...(issue.pullRequestHeadSha === undefined ? {} : { pullRequestHeadSha: issue.pullRequestHeadSha }),
    ...(issue.analysisDate === undefined ? {} : { analysisDate: issue.analysisDate }),
    ...(issue.qualityGateStatus === undefined ? {} : { qualityGateStatus: issue.qualityGateStatus }),
    ...(issue.verificationOutcome === undefined ? {} : { verificationOutcome: issue.verificationOutcome }),
    ...(issue.tirionRunId === undefined ? {} : { tirionRunId: issue.tirionRunId }),
    ...(issue.sonarAnalysisId === undefined ? {} : { sonarAnalysisId: issue.sonarAnalysisId }),
    ...(issue.failureReason === undefined ? {} : { failureReason: issue.failureReason }),
    updatedAt: issue.updatedAt,
  };
}
export function isTerminalWorkflowRecord(record: {
  readonly status?: string;
  readonly run?: unknown;
  readonly output?: unknown;
}): boolean {
  const run = isJsonObject(record.run) ? record.run : record;
  const output = workflowData(run.output);
  return run.status === "succeeded" &&
    typeof output.finalState === "string" &&
    terminalStates.has(output.finalState);
}

export function issueThreadId(issueKey: string): string {
  return `nightgate-issue-${Buffer.from(issueKey).toString("base64url")}`;
}

export async function runNightgateWorkflow(
  workflow: OmegaWorkflow,
  input: JsonObject,
  options: NightgateRunOptions,
): Promise<AgentWorkflowRunOutput> {
  const app = createOmega();
  const onEvent = options.logPath === undefined
    ? undefined
    : await createJsonlEventLogger(options.logPath, options.runId, options.issueKey);
  return app.runWorkflow(workflow, input, {
    threadId: options.threadId,
    checkpointer: options.checkpointer,
    ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
    ...(onEvent === undefined ? {} : { onEvent }),
    maxSupersteps: 64,
  });
}

export async function createJsonlEventLogger(
  logPath: string,
  runId: string,
  issueKey: string,
): Promise<(event: {
  readonly kind: string;
  readonly timestamp: string;
  readonly workflowRunId: string;
  readonly nodeId?: string;
  readonly nodeKind?: string;
  readonly superstep?: number;
  readonly step?: {
    readonly status?: string;
    readonly attempt?: number;
    readonly output?: unknown;
  };
}) => Promise<void>> {
  await mkdir(path.dirname(logPath), { recursive: true });
  return async (event) => {
    const stepStates: Record<string, { started: string; finished: string }> = {
      discover: { started: "DISCOVERY_STARTED", finished: "ISSUES_DISCOVERED" },
      triage: { started: "TRIAGE_STARTED", finished: "ISSUES_TRIAGED" },
      patch_with_tirion: { started: "TIRION_DELEGATED", finished: "TIRION_RESULT_RECEIVED" },
      local_tests: { started: "LOCAL_TESTS_STARTED", finished: "LOCAL_TESTS_COMPLETED" },
      candidate_commit: { started: "CANDIDATE_COMMIT_STARTED", finished: "CANDIDATE_COMMIT_CREATED" },
      sonar_analysis: { started: "SONAR_ANALYSIS_STARTED", finished: "SONAR_ANALYSIS_COMPLETED" },
      verify: { started: "VERIFICATION_STARTED", finished: "VERIFICATION_COMPLETED" },
    };
    const stepState = event.nodeId === undefined ? undefined : stepStates[event.nodeId];
    const patchOutput = event.nodeId === "patch_with_tirion" &&
      event.kind === "workflow.step.finished"
      ? workflowData(event.step?.output)
      : undefined;
    const evidenceOutput = event.kind === "workflow.step.finished" &&
      (event.nodeId === "candidate_commit" ||
        event.nodeId === "sonar_analysis" ||
        event.nodeId === "verify")
      ? workflowData(event.step?.output)
      : undefined;
    const candidateEvidence = evidenceOutput !== undefined &&
      isJsonObject(evidenceOutput.candidateEvidence)
      ? evidenceOutput.candidateEvidence
      : {};
    const evidenceFields = [
      "pullRequestNumber",
      "pullRequestUrl",
      "pullRequestHeadSha",
      "candidateCommitSha",
      "analysisDate",
      "qualityGateStatus",
      "verificationOutcome",
      "analyzedCommitSha",
      "candidateVerified",
      "candidatePullRequestReady",
      "candidateReason",
      "sonarAnalysisReason",
    ] as const;
    const transitionEvidence: JsonObject = {};
    for (const field of evidenceFields) {
      const value = evidenceOutput?.[field] ?? candidateEvidence[field];
      if (
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean" ||
        value === null
      ) {
        transitionEvidence[field] = value;
      }
    }
    const eventEvidence = patchOutput === undefined
      ? Object.keys(transitionEvidence).length === 0
        ? undefined
        : transitionEvidence
      : {
          receiptValid: isJsonObject(patchOutput.receipt) && patchOutput.receipt.valid === true,
          receiptStatus: isJsonObject(patchOutput.receipt)
            ? patchOutput.receipt.structuredStatus ?? null
            : null,
          scopePassed: isJsonObject(patchOutput.scopeCheck) && patchOutput.scopeCheck.passed === true,
          worktreeStatus: isJsonObject(patchOutput.worktreeRecovery)
            ? patchOutput.worktreeRecovery.status ?? null
            : null,
          failureReason: stringValue(patchOutput.failureReason) ?? null,
        };
    const state = patchOutput !== undefined
      ? patchOutput.patchCompleted === true
        ? "TIRION_RESULT_ACCEPTED"
        : "TIRION_RESULT_REJECTED"
      : event.nodeId === "candidate_commit" && event.kind === "workflow.step.finished"
        ? evidenceOutput?.candidatePullRequestReady === true
          ? "DRAFT_PULL_REQUEST_READY"
          : "DRAFT_PULL_REQUEST_REJECTED"
      : event.nodeId === "sonar_analysis" && event.kind === "workflow.step.finished"
        ? "SONAR_ANALYSIS_COMPLETED"
      : event.kind === "workflow.step.started" && stepState !== undefined
      ? stepState.started
      : event.kind === "workflow.step.finished" && stepState !== undefined
        ? stepState.finished
        : event.kind === "workflow.started"
      ? "RUN_STARTED"
      : event.kind === "workflow.finished"
        ? "RUN_FINISHED"
        : event.kind === "workflow.failed"
          ? "WORKFLOW_FAILED"
          : event.kind === "workflow.step.started"
            ? "STEP_STARTED"
            : event.kind === "workflow.step.finished"
              ? "STEP_FINISHED"
              : event.kind === "workflow.step.retrying"
                ? "STEP_RETRYING"
                : event.kind === "workflow.step.failed"
                  ? "STEP_FAILED"
                  : event.kind === "workflow.waiting"
                    ? "APPROVAL_REQUESTED"
                    : "CHECKPOINT";
    await appendFile(logPath, `${JSON.stringify({
      timestamp: event.timestamp,
      runId,
      workflowRunId: event.workflowRunId,
      issueKey,
      state,
      event: event.kind,
      ...(event.nodeId === undefined ? {} : { nodeId: event.nodeId }),
      ...(event.nodeKind === undefined ? {} : { nodeKind: event.nodeKind }),
      ...(event.superstep === undefined ? {} : { superstep: event.superstep }),
      ...(event.step?.status === undefined ? {} : { stepStatus: event.step.status }),
      ...(event.step?.attempt === undefined ? {} : { attempt: event.step.attempt }),
      ...(eventEvidence === undefined ? {} : { evidence: eventEvidence }),
    })}\n`, "utf8");
  };
}

function worktreeRecoveryToJson(result: WorktreeRecoveryResult): JsonObject {
  return {
    status: result.status,
    safeToContinue: result.safeToContinue,
    branch: result.branch,
    worktreePath: result.worktreePath,
    startingCommitSha: result.startingCommitSha,
    changedPaths: [...result.changedPaths],
    commitCount: result.commitCount,
    reason: result.reason,
  };
}

function changedFileScopeToJson(result: ChangedFileScopeResult): JsonObject {
  return {
    passed: result.passed,
    expectedPath: result.expectedPath,
    changedPaths: [...result.changedPaths],
    unexpectedPaths: [...result.unexpectedPaths],
    changes: result.changes.map((change) => ({
      kind: change.kind,
      code: change.code,
      paths: [...change.paths],
    })),
    reason: result.reason,
  };
}

function tirionReceiptToJson(receipt: TirionRunReceipt): JsonObject {
  return {
    valid: receipt.valid,
    sessionId: receipt.sessionId,
    status: receipt.status,
    structuredStatus: receipt.structuredStatus,
    exitClassification: receipt.exitClassification,
    exitCode: receipt.exitCode,
    finalText: receipt.finalText,
    model: receipt.model,
    inputTokens: receipt.inputTokens,
    outputTokens: receipt.outputTokens,
    stopReason: receipt.stopReason,
    startedAt: receipt.startedAt,
    finishedAt: receipt.finishedAt,
    stderr: receipt.stderr,
    ...(receipt.failureReason === undefined ? {} : { failureReason: receipt.failureReason }),
  };
}
function issueRelativePath(issue: DebtIssue): string | undefined {
  const componentPath = issue.component.includes(":")
    ? issue.component.split(":").slice(1).join(":")
    : issue.component;
  const normalized = componentPath.replace(/\\/g, "/");
  if (
    normalized.startsWith("target-app/src/") &&
    !normalized.startsWith("/") &&
    !/^[A-Za-z]:\//.test(normalized) &&
    !normalized.split("/").some((part) => part === "..")
  ) {
    return normalized;
  }
  return undefined;
}

export interface ProductionServiceOptions {
  readonly repoRoot: string;
  readonly dryRun: boolean;
  readonly github?: GitHubConfig;
  readonly submitDraftPr?: boolean;
  readonly sonarPollTimeoutMs?: number;
  readonly sonarPollIntervalMs?: number;
  readonly publicationJournalDirectory?: string;
}

export async function createProductionServices(
  config: SonarConfig,
  options: ProductionServiceOptions,
): Promise<{ services: NightgateServices; issues: DebtIssue[]; discoveredCount: number }> {
  const discoveredIssues = options.dryRun
    ? [createDryRunIssue()]
    : await fetchOpenIssues(config);
  const issues = discoveredIssues.filter(
    (issue) => issueRelativePath(issue) !== undefined && issue.severity !== "INFO",
  );
  const issuesByKey = new Map(issues.map((issue) => [issue.key, issue]));
  const targetAppRoot = path.join(options.repoRoot, "target-app");

  const services: NightgateServices = {
    async discover(input): Promise<JsonObject> {
      const issueKey = stringValue(input.issueKey);
      const issue = issueKey === undefined ? undefined : issuesByKey.get(issueKey);
      if (issue === undefined) {
        throw new Error("The requested issue was not present in the SonarQube discovery snapshot.");
      }
      return { issueKey: issue.key, issue: issueToJson(issue), state: "DISCOVERED" };
    },
    async triage(input): Promise<JsonObject> {
      const issue = parseIssue(input.issue);
      const sourcePath = issueRelativePath(issue);
      const accepted = sourcePath !== undefined && issue.severity !== "INFO";
      return {
        accepted,
        triageReason: accepted
          ? "Issue is confined to target-app/src and has actionable severity."
          : sourcePath === undefined
            ? "Issue path is outside target-app/src or is not a safe relative path."
            : "Informational issue is not eligible for autonomous remediation.",
        sourcePath: sourcePath ?? null,
        state: accepted ? "TRIAGED" : "REJECTED",
      };
    },
    async patch(input): Promise<JsonObject> {
      if (!input.accepted) {
        return { patchCompleted: false, state: "REJECTED" };
      }
      if (options.dryRun) {
        return { patchCompleted: false, patchStatus: "dry_run", state: "PATCHING" };
      }
      const issue = parseIssue(input.issue);
      const relativePath = issueRelativePath(issue);
      if (relativePath === undefined) {
        throw new Error("Refusing Tirion execution for a path outside target-app/src.");
      }
      const worktreesRoot = path.join(options.repoRoot, ".nightgate", "worktrees");
      const worktreeRecovery = await createIssueWorktree(issue, options.repoRoot, worktreesRoot);
      if (!worktreeRecovery.safeToContinue || worktreeRecovery.startingCommitSha === null) {
        return {
          patchCompleted: false,
          patchStatus: "recovery_rejected",
          worktreeRecovery: worktreeRecoveryToJson(worktreeRecovery),
          state: "FAILED",
          failureReason: worktreeRecovery.reason,
        };
      }
      const receipt = await runTirionInWorktree(issue, worktreeRecovery.worktreePath, {
        model: process.env.TIRION_MODEL ?? "",
        dryRun: false,
      });
      const scopeCheck = await validateChangedFileScope(issue, worktreeRecovery.worktreePath);
      const patchCompleted = tirionReceiptAllowsProgress(receipt) &&
        scopeCheck.passed &&
        worktreeRecovery.safeToContinue;
      const failureReason = patchCompleted
        ? undefined
        : [
            receipt.failureReason,
            scopeCheck.passed ? undefined : scopeCheck.reason,
            worktreeRecovery.safeToContinue ? undefined : worktreeRecovery.reason,
          ].filter((reason): reason is string => reason !== undefined).join(" ");
      return {
        patchCompleted,
        patchStatus: patchCompleted ? "completed" : "failed",
        receipt: tirionReceiptToJson(receipt),
        scopeCheck: changedFileScopeToJson(scopeCheck),
        worktreeRecovery: worktreeRecoveryToJson(worktreeRecovery),
        patchSessionId: receipt.sessionId,
        branch: worktreeRecovery.branch,
        worktreePath: worktreeRecovery.worktreePath,
        startingCommitSha: worktreeRecovery.startingCommitSha,
        state: patchCompleted ? "LOCAL_TESTS" : "FAILED",
        ...(failureReason === undefined ? {} : { failureReason }),
      };
    },
    async localTests(input): Promise<JsonObject> {
      if (options.dryRun || typeof input.worktreePath !== "string") {
        return { testsPassed: false, testSummary: "Skipped: no live candidate worktree.", state: "FAILED" };
      }
      const testResult = await runIndependentLocalTests(input.worktreePath);
      return {
        ...testResult,
        state: testResult.testsPassed ? "CANDIDATE_COMMIT" : "FAILED",
      };
    },
    async candidateCommit(input): Promise<JsonObject> {
      if (options.dryRun || input.testsPassed !== true || input.patchCompleted !== true) {
        return { candidateCreated: false, candidateReason: "Tests or live Tirion patch are unavailable." };
      }
      const issue = parseIssue(input.issue);
      const relativePath = issueRelativePath(issue);
      const worktreePath = stringValue(input.worktreePath);
      const startingCommitSha = stringValue(input.startingCommitSha);
      if (relativePath === undefined || worktreePath === undefined || startingCommitSha === undefined) {
        throw new Error("Candidate commit requires the validated issue path and isolated worktree.");
      }
      const candidate = await createCandidateCommit(
        issue,
        options.repoRoot,
        worktreePath,
        startingCommitSha,
      );
      if (!candidate.candidateCreated || candidate.candidateCommitSha === null) {
        return {
          candidateCreated: false,
          candidatePullRequestReady: false,
          candidateCommitSha: candidate.candidateCommitSha,
          candidateBranch: candidate.candidateBranch,
          candidateReason: candidate.reason,
          state: "FAILED",
        };
      }
      const candidateCommitSha = candidate.candidateCommitSha;
      if (options.submitDraftPr !== true || options.github === undefined) {
        return {
          candidateCreated: true,
          candidatePullRequestReady: false,
          candidateCommitSha,
          candidateBranch: candidate.candidateBranch,
          candidateReason: "Draft PR submission is disabled; the isolated candidate remains unverified.",
          state: "UNVERIFIED",
        };
      }
      const github = options.github;

      const runId = stringValue(input.runId);
      if (runId === undefined) {
        return {
          candidateCreated: true,
          candidatePullRequestReady: false,
          candidateCommitSha,
          candidateBranch: candidate.candidateBranch,
          candidateReason: "Cannot publish a candidate without a persisted workflow run ID.",
          state: "FAILED",
        };
      }
      const publicationContext: PublicationContext = {
        journal: createFilePublicationJournal(
          options.publicationJournalDirectory ?? path.join(options.repoRoot, "runs"),
        ),
        issueKey: issue.key,
        runId,
        branch: candidate.candidateBranch,
        candidateCommitSha,
      };
      const pushResult = await reconcileCandidatePush(publicationContext, {
        inspectRemote: () => inspectRemoteCandidateBranch(
          issue,
          options.repoRoot,
          worktreePath,
          candidateCommitSha,
          github.repository,
        ),
        pushOnce: () => pushCandidateBranch(
          issue,
          options.repoRoot,
          worktreePath,
          candidateCommitSha,
          github.repository,
        ),
      });
      if (!pushResult.ready) {
        return {
          candidateCreated: true,
          candidatePullRequestReady: false,
          candidateCommitSha,
          candidateBranch: candidate.candidateBranch,
          candidateReason: pushResult.reason,
          state: "FAILED",
        };
      }

      const pullRequestResult = await reconcileDraftPullRequest(publicationContext, {
        findExisting: () => findOpenPullRequest(github, candidate.candidateBranch),
        createOrReuse: () => createOrReuseDraftPullRequest(github, {
          branch: candidate.candidateBranch,
          candidateCommitSha,
          issue,
          localTestSummary: stringValue(input.testSummary) ?? "Test summary unavailable.",
        }),
      });
      const pullRequest = pullRequestResult.pullRequest;
      const candidatePullRequestReady = pullRequestResult.ready;
      return {
        candidateCreated: candidate.candidateCreated,
        candidatePullRequestReady,
        candidateCommitSha,
        candidateBranch: candidate.candidateBranch,
        pullRequestNumber: pullRequest?.pullRequestNumber ?? null,
        pullRequestUrl: pullRequest?.pullRequestUrl ?? null,
        pullRequestHeadSha: pullRequest?.pullRequestHeadSha ?? null,
        candidateReason: candidatePullRequestReady
          ? candidate.reason
          : pullRequestResult.reason,
        state: candidatePullRequestReady ? "SONAR_ANALYSIS" : "FAILED",
      };
    },
    async sonarAnalysis(input): Promise<JsonObject> {
      if (
        options.dryRun ||
        options.github === undefined ||
        input.candidateCreated !== true ||
        input.candidatePullRequestReady !== true
      ) {
        return {
          candidateEvidence: { verified: false, evidenceSource: "not-submitted" },
          sonarAnalysisReason: "No candidate commit is available for analysis.",
          state: "UNVERIFIED",
        };
      }
      const pullRequestNumber = input.pullRequestNumber;
      const candidateCommitSha = stringValue(input.candidateCommitSha);
      if (!Number.isSafeInteger(pullRequestNumber) || candidateCommitSha === undefined) {
        return {
          candidateEvidence: { verified: false, evidenceSource: "api/project_pull_requests/list" },
          verificationOutcome: "MISSING_ANALYSIS",
          sonarAnalysisReason: "Pull request number or candidate commit SHA is missing.",
          state: "MISSING_ANALYSIS",
        };
      }
      const verification: PullRequestVerificationResult = await pollPullRequestVerification(
        config,
        String(pullRequestNumber),
        candidateCommitSha,
        {
          ...(options.sonarPollTimeoutMs === undefined
            ? {}
            : { timeoutMs: options.sonarPollTimeoutMs }),
          ...(options.sonarPollIntervalMs === undefined
            ? {}
            : { intervalMs: options.sonarPollIntervalMs }),
        },
      );
      const candidateEvidence = {
        verified: verification.verificationOutcome === "VERIFIED",
        evidenceSource: "api/project_pull_requests/list",
        pullRequestKey: verification.pullRequestKey,
        candidateCommitSha: verification.candidateCommitSha,
        analyzedCommitSha: verification.analyzedCommitSha,
        analysisDate: verification.analysisDate,
        qualityGateStatus: verification.qualityGateStatus,
        verificationOutcome: verification.verificationOutcome,
        reason: verification.reason,
      };
      return {
        pullRequestNumber,
        pullRequestUrl: input.pullRequestUrl,
        pullRequestHeadSha: input.pullRequestHeadSha,
        candidateCommitSha: verification.candidateCommitSha,
        analyzedCommitSha: verification.analyzedCommitSha,
        analysisDate: verification.analysisDate,
        qualityGateStatus: verification.qualityGateStatus,
        verificationOutcome: verification.verificationOutcome,
        candidateEvidence,
        sonarAnalysisReason: verification.reason,
        state: verification.verificationOutcome,
      };
    },
  };
  return { services, issues, discoveredCount: discoveredIssues.length };
}

function parseIssue(value: unknown): DebtIssue {
  if (
    !isJsonObject(value) ||
    typeof value.key !== "string" ||
    typeof value.rule !== "string" ||
    typeof value.severity !== "string" ||
    typeof value.component !== "string" ||
    typeof value.message !== "string"
  ) {
    throw new TypeError("Workflow issue input is missing required SonarQube issue fields.");
  }
  return value as unknown as DebtIssue;
}

function createDryRunIssue(): DebtIssue {
  return {
    key: "NIGHTGATE-DRY-RUN",
    rule: "dry-run-rule",
    severity: "MAJOR",
    component: "Rerishabh_NightGate:target-app/src/dry-run.ts",
    message: "Synthetic issue used only to validate workflow wiring.",
    state: "DISCOVERED",
    attempts: 0,
    updatedAt: new Date().toISOString(),
  };
}

export function createDryRunServices(): NightgateServices {
  const issue = createDryRunIssue();
  return {
    async discover(): Promise<JsonObject> {
      return { issueKey: issue.key, issue: issueToJson(issue), state: "DISCOVERED" };
    },
    async triage(): Promise<JsonObject> {
      return {
        accepted: true,
        sourcePath: "target-app/src/dry-run.ts",
        triageReason: "Synthetic dry-run issue.",
        state: "TRIAGED",
      };
    },
    async patch(): Promise<JsonObject> {
      return { patchCompleted: false, patchStatus: "dry_run", state: "PATCHING" };
    },
    async localTests(): Promise<JsonObject> {
      return { testsPassed: false, testSummary: "Skipped in dry-run.", state: "LOCAL_TESTS" };
    },
    async candidateCommit(): Promise<JsonObject> {
      return { candidateCreated: false, candidateReason: "Dry-run never creates commits." };
    },
    async sonarAnalysis(): Promise<JsonObject> {
      return {
        candidateEvidence: {},
        sonarAnalysisReason: "Dry-run does not submit SonarQube analysis.",
      };
    },
  };
}

export function parseIssueKeyFromRun(run: AgentWorkflowRunOutput): string | undefined {
  const input = run.steps.find((step) => step.nodeId === "discover")?.output;
  return isJsonObject(input) ? stringValue(input.issueKey) : undefined;
}

export function issueIsTerminalState(state: unknown): boolean {
  return typeof state === "string" && terminalStates.has(state);
}

export function newRunId(): string {
  return randomUUID();
}

export async function readJsonl(pathname: string): Promise<JsonObject[]> {
  try {
    const contents = await readFile(pathname, "utf8");
    return contents.split(/\r?\n/).filter(Boolean).map((line) => {
      const value: unknown = JSON.parse(line);
      return isJsonObject(value) ? value : {};
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export async function writeExecutionLog(
  pathname: string,
  entry: {
    readonly runId: string;
    readonly issueKey: string;
    readonly state: string;
    readonly evidence?: JsonObject;
  },
): Promise<void> {
  await mkdir(path.dirname(pathname), { recursive: true });
  await appendFile(pathname, `${JSON.stringify({
    timestamp: new Date().toISOString(),
    ...entry,
  })}\n`, "utf8");
}

export async function acquireSingleInstanceLock(lockPath: string): Promise<() => Promise<void>> {
  await mkdir(path.dirname(lockPath), { recursive: true });
  const pid = process.pid;
  try {
    const handle = await open(lockPath, "wx");
    await handle.writeFile(JSON.stringify({ pid, startedAt: new Date().toISOString() }));
    await handle.close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const recoveryPath = `${lockPath}.recovery`;
    let recoveryHandle;
    try {
      recoveryHandle = await open(recoveryPath, "wx");
    } catch (lockError) {
      if ((lockError as NodeJS.ErrnoException).code === "EEXIST") {
        throw new Error("Another NightGate process is recovering its execution lock.");
      }
      throw lockError;
    }
    const raw = await readFile(lockPath, "utf8");
    let existingPid: number | undefined;
    try {
      const lock: unknown = JSON.parse(raw);
      if (isJsonObject(lock) && typeof lock.pid === "number") existingPid = lock.pid;
    } catch {
      await recoveryHandle.close();
      const { unlink } = await import("node:fs/promises");
      await unlink(recoveryPath);
      throw new Error("NightGate lock exists but is invalid; refusing a second instance.");
    }
    if (existingPid === undefined || isProcessAlive(existingPid)) {
      await recoveryHandle.close();
      const { unlink } = await import("node:fs/promises");
      await unlink(recoveryPath);
      throw new Error("Another NightGate process is active.");
    }
    try {
      const current: unknown = JSON.parse(await readFile(lockPath, "utf8"));
      if (!isJsonObject(current) || current.pid !== existingPid || isProcessAlive(existingPid)) {
        throw new Error("NightGate lock ownership changed during recovery.");
      }
      const { unlink } = await import("node:fs/promises");
      await unlink(lockPath);
      const handle = await open(lockPath, "wx");
      await handle.writeFile(JSON.stringify({ pid, startedAt: new Date().toISOString() }));
      await handle.close();
    } finally {
      await recoveryHandle.close();
      const { unlink } = await import("node:fs/promises");
      await unlink(recoveryPath).catch(() => undefined);
    }
  }
  return async () => {
    const raw = await readFile(lockPath, "utf8");
    const lock: unknown = JSON.parse(raw);
    if (isJsonObject(lock) && lock.pid === pid) {
      const { unlink } = await import("node:fs/promises");
      await unlink(lockPath);
    }
  };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
