import { createHash } from "node:crypto";
import { mkdir, open, readFile } from "node:fs/promises";
import path from "node:path";
import type {
  DraftPullRequestResult,
  GitHubPullRequest,
} from "./github.ts";
import { sanitizeDiagnosticText } from "./worker.ts";

export type PublicationOperation = "push" | "draft_pr";
export type PublicationStatus =
  | "intent"
  | "dispatching"
  | "completed"
  | "reconciled"
  | "blocked"
  | "uncertain";

export interface PublicationJournalEvent {
  readonly timestamp: string;
  readonly runId: string;
  readonly issueKey: string;
  readonly state: string;
  readonly operation: PublicationOperation;
  readonly operationId: string;
  readonly status: PublicationStatus;
  readonly branch: string;
  readonly candidateCommitSha: string;
  readonly reason?: string;
  readonly remoteSha?: string | null;
  readonly pullRequestNumber?: number | null;
  readonly pullRequestUrl?: string | null;
}

export interface PublicationJournal {
  latest(issueKey: string, operationId: string): Promise<PublicationJournalEvent | undefined>;
  append(event: Omit<PublicationJournalEvent, "timestamp">): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPublicationJournalEvent(value: unknown): value is PublicationJournalEvent {
  return isRecord(value) &&
    typeof value.timestamp === "string" &&
    typeof value.runId === "string" &&
    typeof value.issueKey === "string" &&
    typeof value.state === "string" &&
    (value.operation === "push" || value.operation === "draft_pr") &&
    typeof value.operationId === "string" &&
    ["intent", "dispatching", "completed", "reconciled", "blocked", "uncertain"]
      .includes(String(value.status)) &&
    typeof value.branch === "string" &&
    typeof value.candidateCommitSha === "string";
}

export function createFilePublicationJournal(directory: string): PublicationJournal {
  function journalPath(issueKey: string): string {
    const digest = createHash("sha256").update(issueKey, "utf8").digest("hex");
    return path.join(directory, `publication-${digest}.jsonl`);
  }

  return {
    async latest(issueKey, operationId) {
      let contents: string;
      try {
        contents = await readFile(journalPath(issueKey), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }

      let latest: PublicationJournalEvent | undefined;
      for (const line of contents.split(/\r?\n/).filter(Boolean)) {
        let value: unknown;
        try {
          value = JSON.parse(line);
        } catch {
          throw new Error("Publication journal contains malformed JSON; automatic recovery is blocked.");
        }
        if (!isPublicationJournalEvent(value)) {
          throw new Error("Publication journal contains an invalid record; automatic recovery is blocked.");
        }
        if (value.issueKey === issueKey && value.operationId === operationId) latest = value;
      }
      return latest;
    },
    async append(event) {
      await mkdir(directory, { recursive: true });
      const handle = await open(journalPath(event.issueKey), "a");
      try {
        await handle.writeFile(`${JSON.stringify({
          timestamp: new Date().toISOString(),
          ...event,
          ...(event.reason === undefined
            ? {}
            : { reason: sanitizeDiagnosticText(event.reason, 4_000) }),
        })}\n`, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
    },
  };
}

export function publicationOperationId(
  operation: PublicationOperation,
  branch: string,
  candidateCommitSha: string,
): string {
  return `${operation}:${branch}:${candidateCommitSha}`;
}

export interface PublicationContext {
  readonly journal: PublicationJournal;
  readonly issueKey: string;
  readonly runId: string;
  readonly branch: string;
  readonly candidateCommitSha: string;
}

export interface RemoteBranchInspection {
  readonly status: "matches" | "missing" | "mismatch" | "error";
  readonly remoteSha: string | null;
  readonly reason: string;
}

export interface PushReconciliationResult {
  readonly ready: boolean;
  readonly reason: string;
}

export async function reconcileCandidatePush(
  context: PublicationContext,
  operations: {
    inspectRemote(): Promise<RemoteBranchInspection>;
    pushOnce(): Promise<{ readonly pushed: boolean; readonly reason: string }>;
  },
): Promise<PushReconciliationResult> {
  const operation = "push";
  const operationId = publicationOperationId(operation, context.branch, context.candidateCommitSha);
  const previous = await context.journal.latest(context.issueKey, operationId);

  const record = async (
    status: PublicationStatus,
    reason: string,
    remoteSha?: string | null,
  ) => {
    await context.journal.append({
      runId: context.runId,
      issueKey: context.issueKey,
      state: `PUSH_${status.toUpperCase()}`,
      operation,
      operationId,
      status,
      branch: context.branch,
      candidateCommitSha: context.candidateCommitSha,
      reason,
      ...(remoteSha === undefined ? {} : { remoteSha }),
    });
  };

  const inspectRemote = async (): Promise<RemoteBranchInspection> => {
    try {
      return await operations.inspectRemote();
    } catch {
      return {
        status: "error",
        remoteSha: null,
        reason: "Unable to inspect the remote remediation branch.",
      };
    }
  };

  const before = await inspectRemote();
  if (before.status === "matches") {
    if (previous === undefined) {
      await record("intent", "Candidate branch already exists remotely at the expected SHA.", before.remoteSha);
    }
    await record("reconciled", "Remote remediation branch matches the candidate commit SHA.", before.remoteSha);
    return { ready: true, reason: "Remote candidate branch is already present at the expected SHA." };
  }
  if (before.status !== "missing") {
    const reason = before.status === "mismatch"
      ? "Remote remediation branch points to a different commit; refusing to overwrite it."
      : before.reason;
    await record("blocked", reason, before.remoteSha);
    return { ready: false, reason };
  }

  if (previous !== undefined && previous.status !== "intent") {
    const reason = "A prior push attempt has no matching remote SHA; refusing an automatic retry.";
    await record("uncertain", reason, before.remoteSha);
    return { ready: false, reason };
  }
  if (previous === undefined) {
    await record("intent", "Intent recorded before pushing the candidate branch.");
  }
  await record("dispatching", "Push attempt marked before invoking Git.");

  let pushResult: { readonly pushed: boolean; readonly reason: string };
  try {
    pushResult = await operations.pushOnce();
  } catch {
    const afterCrash = await inspectRemote();
    if (afterCrash.status === "matches") {
      await record(
        "reconciled",
        "Push outcome was uncertain, but the remote branch now matches the candidate SHA.",
        afterCrash.remoteSha,
      );
      return { ready: true, reason: "Reconciled the uncertain push using the exact remote SHA." };
    }
    const reason = "Push outcome is uncertain and remote SHA could not confirm the candidate; manual reconciliation is required.";
    await record("uncertain", reason, afterCrash.remoteSha);
    return { ready: false, reason };
  }

  const afterPush = await inspectRemote();
  if (afterPush.status === "matches") {
    const status = pushResult.pushed ? "completed" : "reconciled";
    await record(status, "Remote branch verification matches the candidate commit SHA.", afterPush.remoteSha);
    return {
      ready: true,
      reason: pushResult.pushed
        ? "Candidate branch push was confirmed by its exact remote SHA."
        : "Candidate branch was present remotely and reconciled by its exact SHA.",
    };
  }
  const reason = afterPush.status === "mismatch"
    ? "Remote branch does not match the candidate SHA after the push; refusing to continue."
    : "Push result could not be confirmed by an exact remote SHA; refusing to retry automatically.";
  await record("uncertain", reason, afterPush.remoteSha);
  return { ready: false, reason };
}

export interface DraftPullRequestReconciliationResult {
  readonly ready: boolean;
  readonly pullRequest: DraftPullRequestResult | null;
  readonly reason: string;
}

function classifyExistingPullRequest(
  pullRequest: GitHubPullRequest,
  branch: string,
  candidateCommitSha: string,
): DraftPullRequestResult {
  if (
    pullRequest.state !== "open" ||
    pullRequest.headRef !== branch ||
    pullRequest.baseRef !== "main"
  ) {
    return {
      status: "sha_mismatch",
      pullRequestNumber: pullRequest.number,
      pullRequestUrl: pullRequest.url,
      pullRequestHeadSha: pullRequest.headSha,
      pullRequestDraft: pullRequest.draft,
      reason: "Existing pull request branch or base does not match the candidate request.",
    };
  }
  if (pullRequest.headSha !== candidateCommitSha) {
    return {
      status: "sha_mismatch",
      pullRequestNumber: pullRequest.number,
      pullRequestUrl: pullRequest.url,
      pullRequestHeadSha: pullRequest.headSha,
      pullRequestDraft: pullRequest.draft,
      reason: "Existing pull request head SHA does not match the candidate commit SHA.",
    };
  }
  if (!pullRequest.draft) {
    return {
      status: "not_draft",
      pullRequestNumber: pullRequest.number,
      pullRequestUrl: pullRequest.url,
      pullRequestHeadSha: pullRequest.headSha,
      pullRequestDraft: false,
      reason: "Existing pull request is not a draft; refusing to reuse it.",
    };
  }
  return {
    status: "reused",
    pullRequestNumber: pullRequest.number,
    pullRequestUrl: pullRequest.url,
    pullRequestHeadSha: pullRequest.headSha,
    pullRequestDraft: true,
    reason: "Reconciled the exact open draft pull request and candidate SHA.",
  };
}

export async function reconcileDraftPullRequest(
  context: PublicationContext,
  operations: {
    findExisting(): Promise<GitHubPullRequest | null>;
    createOrReuse(): Promise<DraftPullRequestResult>;
  },
): Promise<DraftPullRequestReconciliationResult> {
  const operation = "draft_pr";
  const operationId = publicationOperationId(operation, context.branch, context.candidateCommitSha);
  const previous = await context.journal.latest(context.issueKey, operationId);
  const record = async (
    status: PublicationStatus,
    reason: string,
    pullRequest?: DraftPullRequestResult | null,
  ) => {
    await context.journal.append({
      runId: context.runId,
      issueKey: context.issueKey,
      state: `DRAFT_PR_${status.toUpperCase()}`,
      operation,
      operationId,
      status,
      branch: context.branch,
      candidateCommitSha: context.candidateCommitSha,
      reason,
      ...(pullRequest === undefined || pullRequest === null
        ? {}
        : {
            pullRequestNumber: pullRequest.pullRequestNumber,
            pullRequestUrl: pullRequest.pullRequestUrl,
          }),
    });
  };
  const fail = async (
    status: "blocked" | "uncertain",
    reason: string,
    pullRequest: DraftPullRequestResult | null = null,
  ): Promise<DraftPullRequestReconciliationResult> => {
    await record(status, reason, pullRequest);
    return { ready: false, pullRequest, reason };
  };

  const findExisting = async (): Promise<GitHubPullRequest | null> => {
    try {
      return await operations.findExisting();
    } catch {
      throw new Error("Unable to reconcile the open pull request state.");
    }
  };
  const existingResult = (pullRequest: GitHubPullRequest): DraftPullRequestResult =>
    classifyExistingPullRequest(pullRequest, context.branch, context.candidateCommitSha);
  const ready = (pullRequest: DraftPullRequestResult) =>
    (pullRequest.status === "created" || pullRequest.status === "reused") &&
    pullRequest.pullRequestHeadSha === context.candidateCommitSha &&
    pullRequest.pullRequestDraft === true;

  let existing: GitHubPullRequest | null;
  try {
    existing = await findExisting();
  } catch {
    return await fail("uncertain", "Could not safely query the existing pull request before creation.");
  }
  if (existing !== null) {
    const result = existingResult(existing);
    if (!ready(result)) return await fail("blocked", result.reason, result);
    if (previous === undefined) {
      await record("intent", "Intent recorded before adopting the matching open draft PR.", result);
    }
    await record("reconciled", result.reason, result);
    return { ready: true, pullRequest: result, reason: result.reason };
  }

  if (previous !== undefined && previous.status !== "intent") {
    return await fail(
      "uncertain",
      "A prior PR creation attempt has no matching open PR; refusing an automatic retry.",
    );
  }
  if (previous === undefined) {
    await record("intent", "Intent recorded before draft PR creation.");
  }
  await record("dispatching", "PR creation attempt marked before calling GitHub.");

  let created: DraftPullRequestResult;
  try {
    created = await operations.createOrReuse();
  } catch {
    let afterError: GitHubPullRequest | null;
    try {
      afterError = await findExisting();
    } catch {
      return await fail(
        "uncertain",
        "PR creation outcome is uncertain and GitHub state could not be reconciled.",
      );
    }
    if (afterError !== null) {
      const recovered = existingResult(afterError);
      if (ready(recovered)) {
        await record("reconciled", "Recovered the exact draft PR after an uncertain creation result.", recovered);
        return { ready: true, pullRequest: recovered, reason: recovered.reason };
      }
      return await fail("blocked", recovered.reason, recovered);
    }
    return await fail(
      "uncertain",
      "PR creation outcome is uncertain; no matching open PR was found and creation will not be retried automatically.",
    );
  }

  if (!ready(created)) return await fail("blocked", created.reason, created);
  await record("completed", created.reason, created);
  return { ready: true, pullRequest: created, reason: created.reason };
}
