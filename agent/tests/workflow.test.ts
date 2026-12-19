import test from "node:test";
import assert from "node:assert/strict";
import {
  type JsonObject,
  WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY,
  type WorkflowRunRecord,
} from "@future-agi/omega-core";
import {
  buildWorkflowCompletedEvidence,
  dispatchWithinLimit,
  evaluateIssueEligibility,
  findExistingOpenPullRequestForIssue,
} from "../src/index.ts";
import {
  createDryRunServices,
  createNightgateWorkflow,
  createProductionServices,
  gateTirionPatchResult,
  isTerminalWorkflowRecord,
  issueThreadId,
  runNightgateWorkflow,
  workflowData,
} from "../src/nightgate.ts";
import { renderMorningReport } from "../src/report.ts";
import type { NightgateServices } from "../src/nightgate.ts";
import type { DebtIssue } from "../src/types.ts";
import { SqliteWorkflowRunStore, createWorkflowCheckpointer } from "@future-agi/omega-core";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

async function withWorkflowCheckpointer(
  prefix: string,
  fn: (context: {
    store: SqliteWorkflowRunStore;
    checkpointer: ReturnType<typeof createWorkflowCheckpointer>;
  }) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), prefix));
  const store = await SqliteWorkflowRunStore.open(path.join(directory, "state.sqlite"));
  try {
    const checkpointer = createWorkflowCheckpointer({
      store,
      durability: "sync",
      claimLeaseMs: 300_000,
      maxCheckpoints: 100,
    });
    await fn({ store, checkpointer });
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
}

function makeCompletedReceipt() {
  return {
    valid: true,
    status: "completed",
    structuredStatus: "completed",
    exitClassification: "success",
    exitCode: 0,
    sessionId: "fixture-session",
    model: "fixture-model",
    inputTokens: 1,
    outputTokens: 1,
    finalText: "OK",
    stopReason: "end_turn",
  } as const;
}

function makeFixtureIssue(overrides: Partial<DebtIssue> & Pick<DebtIssue, "key" | "message">): DebtIssue {
  return {
    rule: "fixture:rule",
    severity: "MAJOR",
    component: "project:target-app/src/fixture.ts",
    state: "DISCOVERED",
    attempts: 0,
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeMockServices(
  issue: DebtIssue,
  overrides: Partial<NightgateServices> = {},
): NightgateServices {
  const base: NightgateServices = {
    async discover() {
      return { issueKey: issue.key, issue } as unknown as JsonObject;
    },
    async triage() {
      return { accepted: true };
    },
    async patch() {
      return {
        patchCompleted: true,
        receipt: makeCompletedReceipt(),
        scopeCheck: { passed: true },
        worktreeRecovery: { status: "created", safeToContinue: true },
      };
    },
    async localTests() {
      return { testsPassed: true };
    },
    async candidateCommit() {
      return { candidateCreated: false };
    },
    async sonarAnalysis() {
      return { candidateEvidence: {} };
    },
  };
  return { ...base, ...overrides };
}

test("NightGate workflow defines the required stages and human approval gate", () => {
  const workflow = createNightgateWorkflow(createDryRunServices());
  const nodes = new Map(workflow.workflow.nodes.map((node) => [node.id, node]));
  const required = [
    "discover",
    "triage",
    "patch_with_tirion",
    "local_tests",
    "candidate_commit",
    "sonar_analysis",
    "verify",
    "ready_for_approval",
  ];

  for (const id of required) assert.ok(nodes.has(id), `missing workflow stage: ${id}`);
  assert.equal(nodes.get("ready_for_approval")?.kind, "approval");
  assert.ok(workflow.workflow.edges.some((edge) =>
    edge.source === "verification_gate" &&
    edge.target === "ready_for_approval" &&
    edge.condition?.path === "output.content.candidateVerified",
  ));
  assert.ok(!workflow.workflow.nodes.some((node) => node.id.toLowerCase().includes("merge")));
});

test("terminal persisted issue runs are not eligible for processing again", () => {
  assert.equal(isTerminalWorkflowRecord({
    status: "succeeded",
    run: { status: "succeeded", output: { finalState: "FAILED" } },
  }), true);
  assert.equal(isTerminalWorkflowRecord({
    status: "waiting",
    run: { status: "waiting", output: { finalState: "READY_FOR_APPROVAL" } },
  }), false);
  assert.equal(isTerminalWorkflowRecord({
    status: "succeeded",
    run: { status: "succeeded", output: { finalState: "UNVERIFIED" } },
  }), true);
  assert.equal(isTerminalWorkflowRecord({
    status: "succeeded",
    run: { status: "succeeded", output: { finalState: "DRY_RUN" } },
  }), true);
});

test("discovery filters unsafe and informational issues before one-issue dispatch", async () => {
  const originalFetch = globalThis.fetch;
  const discovered = [
    {
      key: "outside-worker",
      rule: "typescript:S1",
      severity: "MAJOR",
      component: "project:agent/src/worker.ts",
      message: "Outside the remediation scope",
    },
    {
      key: "traversal",
      rule: "typescript:S2",
      severity: "MAJOR",
      component: "project:target-app/src/../agent/src/worker.ts",
      message: "Traversal component",
    },
    {
      key: "absolute",
      rule: "typescript:S3",
      severity: "MAJOR",
      component: "project:/target-app/src/absolute.ts",
      message: "Absolute component",
    },
    {
      key: "informational",
      rule: "typescript:S4",
      severity: "INFO",
      component: "project:target-app/src/info.ts",
      message: "Informational issue",
    },
    {
      key: "target-first",
      rule: "typescript:S5",
      severity: "MAJOR",
      component: "project:target-app/src/first.ts",
      message: "First eligible target issue",
    },
    {
      key: "target-second",
      rule: "typescript:S6",
      severity: "CRITICAL",
      component: "project:target-app/src/second.ts",
      message: "Second eligible target issue",
    },
  ];
  globalThis.fetch = async () => new Response(JSON.stringify({
    issues: discovered,
    paging: { total: discovered.length },
  }), { status: 200, headers: { "content-type": "application/json" } });

  try {
    const result = await createProductionServices({
      hostUrl: "https://sonarcloud.io",
      organization: "fixture-org",
      projectKey: "project",
      token: "fixture-token",
    }, {
      repoRoot: os.tmpdir(),
      dryRun: false,
    });

    assert.equal(result.discoveredCount, discovered.length);
    assert.deepEqual(result.issues.map((issue) => issue.key), ["target-first", "target-second"]);

    const dispatched: string[] = [];
    await dispatchWithinLimit(result.issues, 1, async (issue) => {
      dispatched.push(issue.key);
      return true;
    });
    assert.deepEqual(dispatched, ["target-first"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("issue eligibility skips persisted records and resumes interrupted checkpoints within dispatch limits", async () => {
  const timestamp = "2026-12-19T00:00:00.000Z";
  const workflow = createNightgateWorkflow(createDryRunServices()).workflow;
  const makeRecord = (
    id: string,
    status: WorkflowRunRecord["status"],
    output: JsonObject,
    details: {
      readonly metadata?: JsonObject;
      readonly checkpoint?: WorkflowRunRecord["run"]["checkpoints"][number];
    } = {},
  ): WorkflowRunRecord => ({
    id,
    workflowId: "fixture-workflow",
    traceId: `${id}-trace`,
    status,
    createdAt: timestamp,
    updatedAt: timestamp,
    startedAt: timestamp,
    endedAt: timestamp,
    workflow,
    input: { input: { issueKey: id } },
    run: {
      id,
      workflowId: "fixture-workflow",
      traceId: `${id}-trace`,
      status,
      startedAt: timestamp,
      endedAt: timestamp,
      supersteps: 1,
      output,
      steps: [],
      checkpoints: details.checkpoint === undefined ? [] : [details.checkpoint],
    },
    streamEvents: [],
    ...(details.metadata === undefined ? {} : { metadata: details.metadata }),
  });
  const terminalFailure = makeRecord(
    "terminal-failed",
    "succeeded",
    { finalState: "FAILED" },
  );
  const failedWithoutCheckpoint = makeRecord("failed-without-checkpoint", "failed", {});
  const pendingApprovalRecord = makeRecord("pending-approval", "waiting", {}, {
    checkpoint: {
      id: "approval-checkpoint",
      phase: "waiting",
      superstep: 1,
      createdAt: timestamp,
      completedNodeIds: [],
      scheduledNodeIds: [],
      matchedEdgeIds: [],
      nextNodeIds: ["ready_for_approval"],
      state: {
        steps: [{
          nodeId: "ready_for_approval",
          status: "waiting",
          superstep: 1,
          waiting: {
            kind: "approval",
            nodeId: "ready_for_approval",
            approvalId: "human_approval",
            reason: "Human review required.",
          },
        }],
      },
    },
  });
  const interruptedRecord = makeRecord(
    "interrupted",
    "failed",
    {},
    {
      metadata: { [WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY]: "patch_with_tirion" },
      checkpoint: {
        id: "saved-checkpoint",
        phase: "failed",
        superstep: 1,
        createdAt: timestamp,
        completedNodeIds: [],
        scheduledNodeIds: [],
        matchedEdgeIds: [],
        nextNodeIds: [],
        state: {},
      },
    },
  );
  const candidates: Array<{ key: string; previous: WorkflowRunRecord | undefined }> = [
    { key: "terminal-failed", previous: terminalFailure },
    { key: "failed-without-checkpoint", previous: failedWithoutCheckpoint },
    { key: "pending-approval", previous: pendingApprovalRecord },
    { key: "interrupted", previous: interruptedRecord },
    { key: "fresh", previous: undefined },
  ];
  const dispatched: string[] = [];
  let resumedRecord: WorkflowRunRecord | undefined;

  await dispatchWithinLimit(candidates, 1, async (candidate) => {
    const eligibility = evaluateIssueEligibility(candidate.key, candidate.previous);
    if (eligibility.kind === "skip") return false;
    if (eligibility.kind === "resume") resumedRecord = candidate.previous;
    dispatched.push(candidate.key);
    return true;
  });

  assert.equal(evaluateIssueEligibility("terminal-failed", terminalFailure).kind, "skip");
  const failedWithoutCheckpointDecision = evaluateIssueEligibility(
    "failed-without-checkpoint",
    failedWithoutCheckpoint,
  );
  assert.equal(failedWithoutCheckpointDecision.kind, "skip");
  if (failedWithoutCheckpointDecision.kind === "skip") {
    assert.equal(failedWithoutCheckpointDecision.reason, "failed_without_checkpoint");
  }
  const pending = evaluateIssueEligibility("pending-approval", pendingApprovalRecord);
  assert.equal(pending.kind, "skip");
  if (pending.kind === "skip") {
    assert.equal(pending.reason, "approval_pending");
    assert.deepEqual(pending.approvalIds, ["human_approval"]);
  }
  assert.equal(evaluateIssueEligibility("interrupted", interruptedRecord).kind, "resume");
  const approvalDecision = evaluateIssueEligibility(
    "pending-approval",
    pendingApprovalRecord,
    { issueKey: "pending-approval", approved: true },
  );
  assert.deepEqual(approvalDecision, {
    kind: "approval",
    metadata: {
      workflowApprovals: {
        human_approval: {
          approved: true,
          approvedBy: "human-operator",
        },
      },
    },
  });

  assert.deepEqual(dispatched, ["interrupted"]);
  assert.equal(resumedRecord, interruptedRecord);
  assert.equal(interruptedRecord.run.checkpoints[0]?.id, "saved-checkpoint");
  assert.equal(
    interruptedRecord.metadata?.[WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY],
    "patch_with_tirion",
  );

  const freshDispatched: string[] = [];
  await dispatchWithinLimit([{ key: "fresh", previous: undefined }], 1, async (candidate) => {
    const eligibility = evaluateIssueEligibility(candidate.key, candidate.previous);
    if (eligibility.kind === "skip") return false;
    freshDispatched.push(candidate.key);
    return true;
  });
  assert.deepEqual(freshDispatched, ["fresh"]);
});

test("workflow advances to LOCAL_TESTS only with a valid receipt, scoped changes, and safe worktree", async () => {
  await withWorkflowCheckpointer("nightgate-patch-gate-", async ({ checkpointer }) => {
    const completedReceipt = makeCompletedReceipt();
    const cases = [
      {
        name: "valid",
        receipt: completedReceipt,
        scopeCheck: { passed: true, reason: "scope passed" },
        worktreeRecovery: { status: "created", safeToContinue: true, reason: "worktree created" },
        expectLocalTests: true,
      },
      {
        name: "failed-receipt",
        receipt: { ...completedReceipt, status: "failed", structuredStatus: "failed" },
        scopeCheck: { passed: true, reason: "scope passed" },
        worktreeRecovery: { status: "created", safeToContinue: true, reason: "worktree created" },
        expectLocalTests: false,
      },
      {
        name: "incomplete-receipt",
        receipt: { ...completedReceipt, valid: false, status: "failed", structuredStatus: "incomplete" },
        scopeCheck: { passed: true, reason: "scope passed" },
        worktreeRecovery: { status: "created", safeToContinue: true, reason: "worktree created" },
        expectLocalTests: false,
      },
      {
        name: "out-of-scope",
        receipt: completedReceipt,
        scopeCheck: { passed: false, reason: "unexpected file" },
        worktreeRecovery: { status: "created", safeToContinue: true, reason: "worktree created" },
        expectLocalTests: false,
      },
      {
        name: "unsafe-worktree",
        receipt: completedReceipt,
        scopeCheck: { passed: true, reason: "scope passed" },
        worktreeRecovery: { status: "existing_dirty", safeToContinue: false, reason: "dirty worktree" },
        expectLocalTests: false,
      },
    ] as const;

    for (const scenario of cases) {
      let localTestsStarted = false;
      const issue = makeFixtureIssue({
        key: `PATCH-GATE-${scenario.name}`,
        message: "Patch gate fixture",
      });
      const services = makeMockServices(issue, {
        async triage() {
          return { accepted: true, triageReason: "fixture accepted" };
        },
        async patch() {
          return {
            patchCompleted: true,
            receipt: scenario.receipt,
            scopeCheck: scenario.scopeCheck,
            worktreeRecovery: scenario.worktreeRecovery,
          };
        },
        async localTests() {
          localTestsStarted = true;
          return { testsPassed: false, testSummary: "stop after checking the gate" };
        },
      });
      const run = await runNightgateWorkflow(
        createNightgateWorkflow(services),
        { issueKey: issue.key },
        {
          runId: `patch-gate-${scenario.name}`,
          issueKey: issue.key,
          threadId: issueThreadId(issue.key),
          checkpointer,
        },
      );
      assert.equal(localTestsStarted, scenario.expectLocalTests, scenario.name);
      assert.equal(
        run.steps.some((step) => step.nodeId === "local_tests"),
        scenario.expectLocalTests,
        scenario.name,
      );
      if (!scenario.expectLocalTests) {
        assert.equal(workflowData(run.output).finalState, "FAILED", scenario.name);
      }
    }

    assert.equal(gateTirionPatchResult({
      patchCompleted: true,
      receipt: completedReceipt,
      scopeCheck: { passed: true },
      worktreeRecovery: { status: "existing_clean", safeToContinue: true },
    }).patchCompleted, true);
  });
});

test("dry-run executes the real Omega workflow and stops short of candidate verification and approval", async () => {
  await withWorkflowCheckpointer("nightgate-dry-run-", async ({ store, checkpointer }) => {
    const workflow = createNightgateWorkflow(createDryRunServices());
    const run = await runNightgateWorkflow(workflow, { issueKey: "NIGHTGATE-DRY-RUN" }, {
      runId: "dry-run-test",
      issueKey: "NIGHTGATE-DRY-RUN",
      threadId: issueThreadId("NIGHTGATE-DRY-RUN"),
      checkpointer,
    });
    assert.equal(run.status, "succeeded");
    assert.equal(workflowData(run.output).finalState, "DRY_RUN");
    assert.equal(run.steps.some((step) => step.nodeId === "ready_for_approval" && step.status === "waiting"), false);
    const persisted = await store.list();
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].run.status, "succeeded");
  });
});

test("candidate without live SonarQube PR evidence remains unverified and cannot request approval", async () => {
  await withWorkflowCheckpointer("nightgate-unverified-candidate-", async ({ store, checkpointer }) => {
    const issue = makeFixtureIssue({
      key: "NO-PR-EVIDENCE-1",
      message: "Candidate must remain unverified.",
    });
    const services = makeMockServices(issue, {
      async localTests() {
        return {
          testsPassed: true,
          durationMs: 10,
          exitCode: 0,
          testSummary: "fixture test stdout",
        };
      },
      async candidateCommit() {
        return { candidateCreated: true, candidateCommitSha: "candidate-sha" };
      },
      async sonarAnalysis() {
        return {
          candidateEvidence: { verified: false, evidenceSource: "not-submitted" },
          sonarAnalysisReason: "No candidate PR was submitted for live analysis.",
        };
      },
    });

    const run = await runNightgateWorkflow(
      createNightgateWorkflow(services),
      { issueKey: issue.key },
      {
        runId: "no-pr-evidence",
        issueKey: issue.key,
        threadId: issueThreadId(issue.key),
        checkpointer,
      },
    );
    assert.equal(workflowData(run.output).finalState, "UNVERIFIED");
    assert.equal(run.steps.some((step) => step.nodeId === "ready_for_approval"), false);
    const report = renderMorningReport(await store.list());
    assert.match(report, /candidate-sha/);
    assert.match(report, /10ms/);
    assert.match(report, /fixture test stdout/);
  });
});

test("only passing tests and exact PR/Sonar commit evidence can request human approval", async () => {
  await withWorkflowCheckpointer("nightgate-pr-approval-gate-", async ({ checkpointer }) => {
    const candidateCommitSha = "a".repeat(40);
    const scenarios = [
      {
        name: "verified",
        testsPassed: true,
        pullRequestHeadSha: candidateCommitSha,
        analyzedCommitSha: candidateCommitSha,
        verificationOutcome: "VERIFIED",
        expectsApproval: true,
      },
      {
        name: "tests-failed",
        testsPassed: false,
        pullRequestHeadSha: candidateCommitSha,
        analyzedCommitSha: candidateCommitSha,
        verificationOutcome: "VERIFIED",
        expectsApproval: false,
      },
      {
        name: "pr-head-mismatch",
        testsPassed: true,
        pullRequestHeadSha: "b".repeat(40),
        analyzedCommitSha: candidateCommitSha,
        verificationOutcome: "VERIFIED",
        expectsApproval: false,
      },
      {
        name: "sonar-sha-mismatch",
        testsPassed: true,
        pullRequestHeadSha: candidateCommitSha,
        analyzedCommitSha: "b".repeat(40),
        verificationOutcome: "VERIFIED",
        expectsApproval: false,
      },
      {
        name: "non-verified-outcome",
        testsPassed: true,
        pullRequestHeadSha: candidateCommitSha,
        analyzedCommitSha: candidateCommitSha,
        verificationOutcome: "QUALITY_GATE_FAILED",
        expectsApproval: false,
      },
    ] as const;

    for (const scenario of scenarios) {
      const issue = makeFixtureIssue({
        key: `PR-APPROVAL-${scenario.name}`,
        message: "PR approval fixture.",
      });
      const services = makeMockServices(issue, {
        async localTests() {
          return { testsPassed: scenario.testsPassed };
        },
        async candidateCommit() {
          return {
            candidateCreated: true,
            candidatePullRequestReady: true,
            candidateCommitSha,
            pullRequestNumber: 42,
            pullRequestUrl: "https://github.com/Rerishabh/NightGate/pull/42",
            pullRequestHeadSha: scenario.pullRequestHeadSha,
          };
        },
        async sonarAnalysis() {
          return {
            pullRequestNumber: 42,
            pullRequestUrl: "https://github.com/Rerishabh/NightGate/pull/42",
            pullRequestHeadSha: scenario.pullRequestHeadSha,
            candidateCommitSha,
            analyzedCommitSha: scenario.analyzedCommitSha,
            analysisDate: "2026-12-18T10:15:00Z",
            qualityGateStatus: "OK",
            verificationOutcome: scenario.verificationOutcome,
            candidateEvidence: {
              verified: scenario.verificationOutcome === "VERIFIED",
              evidenceSource: "api/project_pull_requests/list",
              pullRequestKey: "42",
              candidateCommitSha,
              analyzedCommitSha: scenario.analyzedCommitSha,
              analysisDate: "2026-12-18T10:15:00Z",
              qualityGateStatus: "OK",
              verificationOutcome: scenario.verificationOutcome,
            },
          };
        },
      });
      const run = await runNightgateWorkflow(
        createNightgateWorkflow(services),
        { issueKey: issue.key },
        {
          runId: `pr-approval-${scenario.name}`,
          issueKey: issue.key,
          threadId: issueThreadId(issue.key),
          checkpointer,
        },
      );
      assert.equal(
        run.steps.some((step) => step.nodeId === "ready_for_approval" && step.status === "waiting"),
        scenario.expectsApproval,
        scenario.name,
      );
      if (!scenario.expectsApproval) {
        assert.equal(workflowData(run.output).candidateVerified, false, scenario.name);
      }
    }
  });
});

test("waiting approval preserves verified PR/Sonar evidence in WORKFLOW_COMPLETED and morning report", async () => {
  const candidateCommitSha = "c".repeat(40);
  const waitingEvidence = buildWorkflowCompletedEvidence("waiting", {}, {
    candidateVerified: true,
    verifiedCandidateSha: candidateCommitSha,
    pullRequestNumber: 4,
    pullRequestUrl: "https://github.com/Rerishabh/NightGate/pull/4",
    pullRequestHeadSha: candidateCommitSha,
    analysisDate: "2026-12-19T13:06:21+0000",
    qualityGateStatus: "OK",
    verificationOutcome: "VERIFIED",
  });
  assert.deepEqual(waitingEvidence, {
    runStatus: "waiting",
    candidateVerified: true,
    pullRequestNumber: 4,
    pullRequestUrl: "https://github.com/Rerishabh/NightGate/pull/4",
    pullRequestHeadSha: candidateCommitSha,
    candidateCommitSha,
    analysisDate: "2026-12-19T13:06:21+0000",
    qualityGateStatus: "OK",
    verificationOutcome: "VERIFIED",
  });

  const failedEvidence = buildWorkflowCompletedEvidence(
    "failed",
    { finalState: "FAILED", verificationOutcome: "MISSING_ANALYSIS" },
    {},
  );
  assert.equal(failedEvidence.candidateVerified, false);
  assert.equal(failedEvidence.finalState, "FAILED");
  assert.equal(failedEvidence.verificationOutcome, "MISSING_ANALYSIS");

  await withWorkflowCheckpointer("nightgate-waiting-report-", async ({ store, checkpointer }) => {
    const issue = makeFixtureIssue({
      key: "WAITING-VERIFIED-1",
      message: "Waiting approval fixture.",
    });
    const services = makeMockServices(issue, {
      async localTests() {
        return { testsPassed: true, durationMs: 12, exitCode: 0, testSummary: "5 passed" };
      },
      async candidateCommit() {
        return {
          candidateCreated: true,
          candidatePullRequestReady: true,
          candidateCommitSha,
          pullRequestNumber: 4,
          pullRequestUrl: "https://github.com/Rerishabh/NightGate/pull/4",
          pullRequestHeadSha: candidateCommitSha,
        };
      },
      async sonarAnalysis() {
        return {
          pullRequestNumber: 4,
          pullRequestUrl: "https://github.com/Rerishabh/NightGate/pull/4",
          pullRequestHeadSha: candidateCommitSha,
          candidateCommitSha,
          analyzedCommitSha: candidateCommitSha,
          analysisDate: "2026-12-19T13:06:21+0000",
          qualityGateStatus: "OK",
          verificationOutcome: "VERIFIED",
          candidateEvidence: {
            verified: true,
            evidenceSource: "api/project_pull_requests/list",
            pullRequestKey: "4",
            candidateCommitSha,
            analyzedCommitSha: candidateCommitSha,
            analysisDate: "2026-12-19T13:06:21+0000",
            qualityGateStatus: "OK",
            verificationOutcome: "VERIFIED",
          },
        };
      },
    });
    const run = await runNightgateWorkflow(
      createNightgateWorkflow(services),
      { issueKey: issue.key },
      {
        runId: "waiting-verified-run",
        issueKey: issue.key,
        threadId: issueThreadId(issue.key),
        checkpointer,
      },
    );
    assert.equal(run.status, "waiting");

    const report = renderMorningReport(await store.list());
    assert.match(report, /- Independently verified fixes: 1/);
    assert.match(report, /- Pending human approvals: 1/);
    assert.match(
      report,
      new RegExp(`\\| WAITING-VERIFIED-1 \\| WAITING \\| verified \\| ${candidateCommitSha} \\| 4 \\| ${candidateCommitSha} \\| VERIFIED \\|`),
    );
    assert.match(report, /\| WAITING-VERIFIED-1 \| Review the independently verified candidate before any merge\. \|/);
    assert.match(report, /No candidate is automatically merged\./);
  });
});

test("findExistingOpenPullRequestForIssue skips fresh issues with an open PR on their deterministic branch", async () => {
  const lookups: string[] = [];
  const skipInfo = await findExistingOpenPullRequestForIssue(
    "AaKJlNJNzAHrD9iM7Pwh",
    "C:\\repo",
    {
      dryRun: false,
      submitDraftPr: true,
      githubToken: "placeholder-token",
      githubRepository: "Rerishabh/NightGate",
    },
    async (_github, branch) => {
      lookups.push(branch);
      return {
        number: 3,
        url: "https://github.com/Rerishabh/NightGate/pull/3",
        state: "open",
        draft: true,
        headRef: branch,
        headSha: "fa6340041001580f574dfcd87b96b57b05b30adf",
        baseRef: "main",
      };
    },
  );
  assert.equal(lookups.length, 1);
  assert.ok(lookups[0].startsWith("nightgate/fix-aakjlnjnzahrd9im7pwh-"));
  assert.deepEqual(skipInfo, {
    branch: lookups[0],
    pullRequestNumber: 3,
    pullRequestUrl: "https://github.com/Rerishabh/NightGate/pull/3",
  });

  const dryRunResult = await findExistingOpenPullRequestForIssue(
    "AaKJlNJNzAHrD9iM7Pwh",
    "C:\\repo",
    {
      dryRun: true,
      submitDraftPr: true,
      githubToken: "placeholder-token",
      githubRepository: "Rerishabh/NightGate",
    },
    async () => {
      throw new Error("Should not look up PRs in dry-run mode");
    },
  );
  assert.equal(dryRunResult, null);
});
