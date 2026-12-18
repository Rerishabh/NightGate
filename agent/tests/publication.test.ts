import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createFilePublicationJournal,
  publicationOperationId,
  reconcileCandidatePush,
  reconcileDraftPullRequest,
  type PublicationContext,
} from "../src/publication.ts";
import type { GitHubPullRequest } from "../src/github.ts";

const issueKey = "RECONCILE-42";
const branch = `nightgate/fix-reconcile-${"c".repeat(64)}`;
const candidateCommitSha = "a".repeat(40);

function matchingPullRequest(): GitHubPullRequest {
  return {
    number: 42,
    url: "https://github.com/example/repo/pull/42",
    state: "open",
    draft: true,
    headRef: branch,
    headSha: candidateCommitSha,
    baseRef: "main",
  };
}

async function withContext(
  callback: (directory: string, context: PublicationContext) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "nightgate-publication-"));
  const context: PublicationContext = {
    journal: createFilePublicationJournal(directory),
    issueKey,
    runId: "test-run",
    branch,
    candidateCommitSha,
  };
  try {
    await callback(directory, context);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function recordState(
  context: PublicationContext,
  operation: "push" | "draft_pr",
  status: "intent" | "dispatching",
): Promise<void> {
  const operationId = publicationOperationId(operation, branch, candidateCommitSha);
  await context.journal.append({
    runId: context.runId,
    issueKey: context.issueKey,
    state: `${operation.toUpperCase()}_${status.toUpperCase()}`,
    operation,
    operationId,
    status,
    branch,
    candidateCommitSha,
    reason: "test interruption point",
  });
}

test("restart after persisted push intent performs the first push once", async () => {
  await withContext(async (_directory, context) => {
    await recordState(context, "push", "intent");
    let remoteSha: string | null = null;
    let pushCalls = 0;
    const result = await reconcileCandidatePush(context, {
      async inspectRemote() {
        return remoteSha === null
          ? { status: "missing", remoteSha: null, reason: "branch missing" }
          : { status: "matches", remoteSha, reason: "candidate present" };
      },
      async pushOnce() {
        pushCalls += 1;
        remoteSha = candidateCommitSha;
        return { pushed: true, reason: "pushed" };
      },
    });

    assert.equal(result.ready, true);
    assert.equal(pushCalls, 1);
    assert.equal(
      (await context.journal.latest(issueKey, publicationOperationId("push", branch, candidateCommitSha)))?.status,
      "completed",
    );
  });
});

test("restart after push but before completion reconciles the exact remote SHA without pushing again", async () => {
  await withContext(async (_directory, context) => {
    await recordState(context, "push", "dispatching");
    let pushCalls = 0;
    const result = await reconcileCandidatePush(context, {
      async inspectRemote() {
        return {
          status: "matches",
          remoteSha: candidateCommitSha,
          reason: "candidate present",
        };
      },
      async pushOnce() {
        pushCalls += 1;
        return { pushed: true, reason: "must not run" };
      },
    });

    assert.equal(result.ready, true);
    assert.equal(pushCalls, 0);
    assert.equal(
      (await context.journal.latest(issueKey, publicationOperationId("push", branch, candidateCommitSha)))?.status,
      "reconciled",
    );
  });
});

test("uncertain push without the exact remote SHA fails closed without retry", async () => {
  await withContext(async (_directory, context) => {
    await recordState(context, "push", "dispatching");
    let pushCalls = 0;
    const result = await reconcileCandidatePush(context, {
      async inspectRemote() {
        return { status: "missing", remoteSha: null, reason: "branch missing" };
      },
      async pushOnce() {
        pushCalls += 1;
        return { pushed: true, reason: "must not run" };
      },
    });

    assert.equal(result.ready, false);
    assert.equal(pushCalls, 0);
    assert.match(result.reason, /automatic retry/i);
  });
});

test("restart after PR creation reconciles the matching PR without creating a duplicate", async () => {
  await withContext(async (_directory, context) => {
    await recordState(context, "draft_pr", "dispatching");
    let createCalls = 0;
    const result = await reconcileDraftPullRequest(context, {
      async findExisting() {
        return matchingPullRequest();
      },
      async createOrReuse() {
        createCalls += 1;
        return {
          status: "created",
          pullRequestNumber: 42,
          pullRequestUrl: "https://github.com/example/repo/pull/42",
          pullRequestHeadSha: candidateCommitSha,
          pullRequestDraft: true,
          reason: "must not create",
        };
      },
    });

    assert.equal(result.ready, true);
    assert.equal(result.pullRequest?.status, "reused");
    assert.equal(createCalls, 0);
    assert.equal(
      (await context.journal.latest(
        issueKey,
        publicationOperationId("draft_pr", branch, candidateCommitSha),
      ))?.status,
      "reconciled",
    );
  });
});

test("restart from PR intent creates once, while an uncertain prior dispatch is never retried", async () => {
  await withContext(async (_directory, context) => {
    await recordState(context, "draft_pr", "intent");
    let createCalls = 0;
    const createResult = {
      status: "created" as const,
      pullRequestNumber: 42,
      pullRequestUrl: "https://github.com/example/repo/pull/42",
      pullRequestHeadSha: candidateCommitSha,
      pullRequestDraft: true,
      reason: "created",
    };
    const created = await reconcileDraftPullRequest(context, {
      async findExisting() { return null; },
      async createOrReuse() {
        createCalls += 1;
        return createResult;
      },
    });
    assert.equal(created.ready, true);
    assert.equal(createCalls, 1);

    const nextIssue = "RECONCILE-43";
    const nextContext: PublicationContext = {
      ...context,
      issueKey: nextIssue,
      journal: context.journal,
    };
    await recordState(nextContext, "draft_pr", "dispatching");
    const uncertain = await reconcileDraftPullRequest(nextContext, {
      async findExisting() { return null; },
      async createOrReuse() {
        createCalls += 1;
        return createResult;
      },
    });
    assert.equal(uncertain.ready, false);
    assert.equal(createCalls, 1);
    assert.match(uncertain.reason, /automatic retry/i);
  });
});

test("publication journal redacts token-shaped diagnostics", async () => {
  await withContext(async (directory, context) => {
    await context.journal.append({
      runId: context.runId,
      issueKey,
      state: "PUSH_BLOCKED",
      operation: "push",
      operationId: publicationOperationId("push", branch, candidateCommitSha),
      status: "blocked",
      branch,
      candidateCommitSha,
      reason: "Diagnostic contained ghp_abcdefghijklmnopqrstuvwxyz.",
    });
    const journalFile = path.join(directory, (await readdir(directory))[0]);
    const contents = await readFile(journalFile, "utf8");
    assert.doesNotMatch(contents, /ghp_abcdefghijklmnopqrstuvwxyz/);
    assert.match(contents, /\[REDACTED\]/);
  });
});
