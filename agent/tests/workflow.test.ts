import test from "node:test";
import assert from "node:assert/strict";
import {
  createDryRunServices,
  createNightgateWorkflow,
  gateTirionPatchResult,
  isTerminalWorkflowRecord,
  issueThreadId,
  runNightgateWorkflow,
  workflowData,
} from "../src/nightgate.ts";
import { renderMorningReport } from "../src/report.ts";
import type { NightgateServices } from "../src/nightgate.ts";
import { SqliteWorkflowRunStore, createWorkflowCheckpointer } from "@future-agi/omega-core";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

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

test("workflow advances to LOCAL_TESTS only with a valid receipt, scoped changes, and safe worktree", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "nightgate-patch-gate-"));
  const store = await SqliteWorkflowRunStore.open(path.join(directory, "state.sqlite"));
  try {
    const checkpointer = createWorkflowCheckpointer({
      store,
      durability: "sync",
      claimLeaseMs: 300_000,
      maxCheckpoints: 100,
    });
    const completedReceipt = {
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
      const issue = {
        key: `PATCH-GATE-${scenario.name}`,
        rule: "fixture:rule",
        severity: "MAJOR" as const,
        component: "project:target-app/src/fixture.ts",
        message: "Patch gate fixture",
        state: "DISCOVERED" as const,
        attempts: 0,
        updatedAt: new Date().toISOString(),
      };
      const services: NightgateServices = {
        async discover() {
          return { issueKey: issue.key, issue };
        },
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
        async candidateCommit() {
          return { candidateCreated: false };
        },
        async sonarAnalysis() {
          return { candidateEvidence: {} };
        },
      };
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
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("dry-run executes the real Omega workflow and stops short of candidate verification and approval", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "nightgate-dry-run-"));
  const store = await SqliteWorkflowRunStore.open(path.join(directory, "state.sqlite"));
  try {
    const checkpointer = createWorkflowCheckpointer({
      store,
      durability: "sync",
      claimLeaseMs: 300_000,
      maxCheckpoints: 100,
    });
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
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("candidate without live SonarQube PR evidence remains unverified and cannot request approval", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "nightgate-unverified-candidate-"));
  const store = await SqliteWorkflowRunStore.open(path.join(directory, "state.sqlite"));
  try {
    const checkpointer = createWorkflowCheckpointer({
      store,
      durability: "sync",
      claimLeaseMs: 300_000,
      maxCheckpoints: 100,
    });
    const issue = {
      key: "NO-PR-EVIDENCE-1",
      rule: "fixture:rule",
      severity: "MAJOR" as const,
      component: "project:target-app/src/fixture.ts",
      message: "Candidate must remain unverified.",
      state: "DISCOVERED" as const,
      attempts: 0,
      updatedAt: new Date().toISOString(),
    };
    const services: NightgateServices = {
      async discover() {
        return { issueKey: issue.key, issue };
      },
      async triage() {
        return { accepted: true };
      },
      async patch() {
        return {
          patchCompleted: true,
          receipt: {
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
          },
          scopeCheck: { passed: true },
          worktreeRecovery: { status: "created", safeToContinue: true },
        };
      },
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
    };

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
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("only passing tests and exact PR/Sonar commit evidence can request human approval", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "nightgate-pr-approval-gate-"));
  const store = await SqliteWorkflowRunStore.open(path.join(directory, "state.sqlite"));
  try {
    const checkpointer = createWorkflowCheckpointer({
      store,
      durability: "sync",
      claimLeaseMs: 300_000,
      maxCheckpoints: 100,
    });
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
      const issue = {
        key: `PR-APPROVAL-${scenario.name}`,
        rule: "fixture:rule",
        severity: "MAJOR" as const,
        component: "project:target-app/src/fixture.ts",
        message: "PR approval fixture.",
        state: "DISCOVERED" as const,
        attempts: 0,
        updatedAt: new Date().toISOString(),
      };
      const services: NightgateServices = {
        async discover() {
          return { issueKey: issue.key, issue };
        },
        async triage() {
          return { accepted: true };
        },
        async patch() {
          return {
            patchCompleted: true,
            receipt: {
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
            },
            scopeCheck: { passed: true },
            worktreeRecovery: { status: "created", safeToContinue: true },
          };
        },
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
      };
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
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
