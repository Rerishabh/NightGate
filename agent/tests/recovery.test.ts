import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const agentRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const integrationCode = String.raw`
import { appendFile, mkdir, open, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  SqliteWorkflowRunStore,
  createWorkflowCheckpointer,
} from "@future-agi/omega-core";
import {
  createNightgateWorkflow,
  isTerminalWorkflowRecord,
  issueThreadId,
  runNightgateWorkflow,
  workflowData,
} from "./src/nightgate.ts";

const dir = process.env.NG_TEST_DIR;
const phase = process.env.NG_PHASE;
const issue = {
  key: "RECOVERY-1",
  rule: "test:rule",
  severity: "MAJOR",
  component: "project:target-app/src/recovery.ts",
  message: "Recovery fixture",
  state: "DISCOVERED",
  attempts: 0,
  updatedAt: new Date().toISOString(),
};
const increment = async (name) => {
  const filename = path.join(dir, name);
  let count = 0;
  try { count = Number(await readFile(filename, "utf8")); } catch {}
  await writeFile(filename, String(count + 1));
};
const services = {
  async discover() {
    await increment("discover.count");
    return { issueKey: issue.key, issue, state: "DISCOVERED" };
  },
  async triage() {
    return { accepted: true, triageReason: "fixture", sourcePath: "target-app/src/recovery.ts" };
  },
  async patch() {
    if (phase === "interrupt-start") {
      await increment("patch.count");
      await writeFile(path.join(dir, "patch.started"), "started");
      await new Promise(() => {});
    }
    if (phase === "interrupt-resume") {
      await increment("patch.count");
      const effect = path.join(dir, "patch.effect");
      try {
        const handle = await open(effect, "wx");
        await handle.writeFile("applied once");
        await handle.close();
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
    }
    return {
      patchCompleted: true,
      patchStatus: "completed",
      worktreePath: dir,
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
        finalText: "fixture",
        stopReason: "end_turn",
      },
      scopeCheck: { passed: true, reason: "fixture scope passed" },
      worktreeRecovery: { status: "created", safeToContinue: true, reason: "fixture worktree" },
    };
  },
  async localTests() {
    return { testsPassed: true, testSummary: "test fixture passed" };
  },
  async candidateCommit() {
    return {
      candidateCreated: true,
      candidatePullRequestReady: true,
      candidateCommitSha: "candidate-sha",
      pullRequestNumber: 12,
      pullRequestUrl: "https://github.com/example/repo/pull/12",
      pullRequestHeadSha: "candidate-sha",
    };
  },
  async sonarAnalysis() {
    return {
      pullRequestNumber: 12,
      pullRequestUrl: "https://github.com/example/repo/pull/12",
      pullRequestHeadSha: "candidate-sha",
      candidateCommitSha: "candidate-sha",
      analysisDate: "2026-12-18T10:15:00Z",
      analyzedCommitSha: "candidate-sha",
      qualityGateStatus: "OK",
      verificationOutcome: "VERIFIED",
      candidateEvidence: {
        pullRequestKey: "12",
        candidateCommitSha: "candidate-sha",
        analysisDate: "2026-12-18T10:15:00Z",
        analyzedCommitSha: "candidate-sha",
        qualityGateStatus: "OK",
        verificationOutcome: "VERIFIED",
        verified: true,
        evidenceSource: "api/project_pull_requests/list",
      },
    };
  },
};

const store = await SqliteWorkflowRunStore.open(path.join(dir, "nightgate.sqlite"));
const checkpointer = createWorkflowCheckpointer({
  store,
  durability: "sync",
  claimLeaseMs: 300000,
  maxCheckpoints: 100,
});
const workflow = createNightgateWorkflow(services);
const threadId = issueThreadId(issue.key);
if (phase === "approval-start") {
  const run = await runNightgateWorkflow(workflow, { issueKey: issue.key }, {
    runId: "approval-start",
    issueKey: issue.key,
    threadId,
    checkpointer,
  });
  const record = (await store.listByThread(threadId, { limit: 1 }))[0];
  console.log(JSON.stringify({ status: run.status, recordStatus: record.status, steps: record.run.steps.map((step) => step.nodeId) }));
} else if (phase === "approval-resume") {
  const previous = (await store.listByThread(threadId, { limit: 1 }))[0];
  const run = await runNightgateWorkflow(workflow, { issueKey: issue.key }, {
    runId: "approval-resume",
    issueKey: issue.key,
    threadId,
    checkpointer,
    metadata: { workflowApprovals: {
      human_approval: { approved: true, approvedBy: "test-human" },
    } },
  });
  const record = (await store.listByThread(threadId, { limit: 1 }))[0];
  console.log(JSON.stringify({ status: run.status, recordStatus: record.status, finalState: workflowData(record.run.output).finalState }));
} else if (phase === "terminal-check") {
  const record = (await store.listByThread(threadId, { limit: 1 }))[0];
  console.log(JSON.stringify({ skipped: isTerminalWorkflowRecord(record) }));
} else if (phase === "interrupt-start" || phase === "interrupt-resume") {
  const run = await runNightgateWorkflow(workflow, { issueKey: issue.key }, {
    runId: phase,
    issueKey: issue.key,
    threadId,
    checkpointer,
  });
  const record = (await store.listByThread(threadId, { limit: 1 }))[0];
  console.log(JSON.stringify({
    status: run.status,
    recordStatus: record.status,
    completedSteps: record.run.steps.filter((step) => step.status === "succeeded").map((step) => step.nodeId),
  }));
}
store.close();
`;

function runPhase(dir: string, phase: string) {
  return spawnSync(
    process.execPath,
    ["--input-type=module", "-e", integrationCode],
    {
      cwd: agentRoot,
      env: { ...process.env, NG_TEST_DIR: dir, NG_PHASE: phase },
      encoding: "utf8",
      timeout: 90_000,
    },
  );
}

async function waitForFile(filename: string, child: ReturnType<typeof spawn>): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`child exited before creating ${path.basename(filename)}`);
    }
    try {
      await stat(filename);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  child.kill();
  throw new Error(`timed out waiting for ${path.basename(filename)}`);
}

test("Omega SQLite approval state survives a new process and completed steps are not repeated", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "nightgate-approval-recovery-"));
  try {
    const started = runPhase(dir, "approval-start");
    assert.equal(started.status, 0, `${started.error?.message ?? ""}\n${started.stdout}\n${started.stderr}`);
    const first = JSON.parse(started.stdout.trim().split(/\r?\n/).at(-1) ?? "{}");
    assert.equal(first.status, "waiting");
    assert.equal(first.recordStatus, "waiting");
    assert.ok(first.steps.includes("discover"));
    assert.ok(first.steps.includes("ready_for_approval"));

    const resumed = runPhase(dir, "approval-resume");
    assert.equal(resumed.status, 0, resumed.stderr);
    const second = JSON.parse(resumed.stdout.trim().split(/\r?\n/).at(-1) ?? "{}");
    assert.equal(second.status, "succeeded");
    assert.equal(second.recordStatus, "succeeded");
    assert.equal(second.finalState, "HUMAN_APPROVED");
    assert.equal(await readFile(path.join(dir, "discover.count"), "utf8"), "1");

    const reopened = runPhase(dir, "terminal-check");
    assert.equal(reopened.status, 0, reopened.stderr);
    assert.equal(JSON.parse(reopened.stdout.trim().split(/\r?\n/).at(-1) ?? "{}").skipped, true);
    assert.equal(await readFile(path.join(dir, "discover.count"), "utf8"), "1");
    assert.ok((await readdir(dir)).includes("nightgate.sqlite"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Omega resumes an interrupted idempotent step without rerunning completed steps", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "nightgate-step-recovery-"));
  let child: ReturnType<typeof spawn> | undefined;
  try {
    child = spawn(
      process.execPath,
      ["--input-type=module", "-e", integrationCode],
      {
        cwd: agentRoot,
        env: { ...process.env, NG_TEST_DIR: dir, NG_PHASE: "interrupt-start" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stderr = "";
    const stderrStream = child.stderr;
    assert.ok(stderrStream);
    stderrStream.setEncoding("utf8");
    stderrStream.on("data", (chunk: string) => { stderr += chunk; });
    try {
      await waitForFile(path.join(dir, "patch.started"), child);
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : "Waiting for patch failed."}\n${stderr}`);
    }
    child.kill();
    await new Promise<void>((resolve, reject) => {
      child?.once("exit", () => resolve());
      child?.once("error", reject);
    });

    const resumed = runPhase(dir, "interrupt-resume");
    assert.equal(resumed.status, 0, `${resumed.stderr}\n${stderr}`);
    const resumedResult = JSON.parse(resumed.stdout.trim().split(/\r?\n/).at(-1) ?? "{}");
    assert.equal(resumedResult.status, "waiting");
    assert.equal(resumedResult.recordStatus, "waiting");
    assert.ok(resumedResult.completedSteps.includes("patch_with_tirion"));
    assert.equal((await readFile(path.join(dir, "discover.count"), "utf8")), "1");
    assert.equal((await readFile(path.join(dir, "patch.count"), "utf8")), "2");
    assert.equal((await readFile(path.join(dir, "patch.effect"), "utf8")), "applied once");
  } finally {
    if (child !== undefined && child.exitCode === null) child.kill();
    await rm(dir, { recursive: true, force: true });
  }
});
