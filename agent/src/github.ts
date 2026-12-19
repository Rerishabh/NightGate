import { sanitizeDiagnosticText } from "./worker.ts";
import type { DebtIssue } from "./types.ts";

export type GitHubApiErrorKind = "authentication" | "network" | "api";

export class GitHubApiError extends Error {
  readonly kind: GitHubApiErrorKind;
  readonly statusCode?: number;

  constructor(
    kind: GitHubApiErrorKind,
    message: string,
    statusCode?: number,
  ) {
    super(message);
    this.name = "GitHubApiError";
    this.kind = kind;
    this.statusCode = statusCode;
  }
}

export interface GitHubConfig {
  readonly token: string;
  readonly repository: string;
}

export interface GitHubPullRequest {
  readonly number: number;
  readonly url: string;
  readonly state: string;
  readonly draft: boolean;
  readonly headRef: string;
  readonly headSha: string;
  readonly baseRef: string;
}

export interface DraftPullRequestInput {
  readonly branch: string;
  readonly candidateCommitSha: string;
  readonly issue: DebtIssue;
  readonly localTestSummary: string;
}

export interface DraftPullRequestResult {
  readonly status: "created" | "reused" | "sha_mismatch" | "not_draft";
  readonly pullRequestNumber: number | null;
  readonly pullRequestUrl: string | null;
  readonly pullRequestHeadSha: string | null;
  readonly pullRequestDraft: boolean | null;
  readonly reason: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function repositoryParts(repository: string): { owner: string; name: string } {
  const match = /^([A-Za-z0-9](?:[A-Za-z0-9-]*))\/([A-Za-z0-9_.-]+)$/.exec(repository);
  if (match === null) {
    throw new GitHubApiError("api", "GITHUB_REPOSITORY must use the owner/repository format.");
  }
  return { owner: match[1], name: match[2] };
}

function assertRemediationBranch(branch: string): void {
  if (
    branch === "main" ||
    branch === "master" ||
    !/^nightgate\/fix-.+-[a-f0-9]{64}$/i.test(branch)
  ) {
    throw new GitHubApiError("api", "Refusing GitHub PR operation for a non-remediation branch.");
  }
}

function pullRequestEndpoint(config: GitHubConfig): URL {
  const { owner, name } = repositoryParts(config.repository);
  return new URL(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls`,
  );
}

async function requestJson(
  config: GitHubConfig,
  url: URL,
  method: "GET" | "POST",
  body?: Record<string, unknown>,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${config.token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new GitHubApiError("network", "GitHub API network request failed.");
  }

  if (!response.ok) {
    const kind = response.status === 401 || response.status === 403
      ? "authentication"
      : "api";
    throw new GitHubApiError(kind, `GitHub API request failed (${response.status}).`, response.status);
  }

  try {
    return await response.json() as unknown;
  } catch {
    throw new GitHubApiError("api", "GitHub API returned malformed JSON.", response.status);
  }
}

function parsePullRequest(value: unknown): GitHubPullRequest {
  if (!isRecord(value) || !isRecord(value.head) || !isRecord(value.base)) {
    throw new GitHubApiError("api", "GitHub returned an incomplete pull request record.");
  }
  if (
    typeof value.number !== "number" ||
    !Number.isSafeInteger(value.number) ||
    typeof value.html_url !== "string" ||
    typeof value.state !== "string" ||
    typeof value.draft !== "boolean" ||
    typeof value.head.ref !== "string" ||
    typeof value.head.sha !== "string" ||
    typeof value.base.ref !== "string"
  ) {
    throw new GitHubApiError("api", "GitHub returned an invalid pull request record.");
  }
  return {
    number: value.number,
    url: value.html_url,
    state: value.state,
    draft: value.draft,
    headRef: value.head.ref,
    headSha: value.head.sha,
    baseRef: value.base.ref,
  };
}

export async function findOpenPullRequest(
  config: GitHubConfig,
  branch: string,
): Promise<GitHubPullRequest | null> {
  assertRemediationBranch(branch);
  const { owner } = repositoryParts(config.repository);
  const url = pullRequestEndpoint(config);
  url.searchParams.set("state", "open");
  url.searchParams.set("head", `${owner}:${branch}`);
  url.searchParams.set("base", "main");
  const data = await requestJson(config, url, "GET");
  if (!Array.isArray(data)) {
    throw new GitHubApiError("api", "GitHub returned an invalid pull request search response.");
  }
  if (data.length > 1) {
    throw new GitHubApiError("api", "GitHub returned multiple open pull requests for the candidate branch.");
  }
  if (data.length === 0) return null;

  const pullRequest = parsePullRequest(data[0]);
  if (
    pullRequest.state !== "open" ||
    pullRequest.headRef !== branch ||
    pullRequest.baseRef !== "main"
  ) {
    throw new GitHubApiError("api", "GitHub pull request did not match the requested open branch and main base.");
  }
  return pullRequest;
}

export function existingPullRequestResult(
  pullRequest: GitHubPullRequest,
  candidateCommitSha: string,
  reasons?: {
    readonly notDraftReason?: string;
    readonly reusedReason?: string;
  },
): DraftPullRequestResult {
  if (pullRequest.headSha !== candidateCommitSha) {
    return {
      status: "sha_mismatch",
      pullRequestNumber: pullRequest.number,
      pullRequestUrl: pullRequest.url,
      pullRequestHeadSha: pullRequest.headSha,
      pullRequestDraft: pullRequest.draft,
      reason: "Existing open pull request head SHA does not match the candidate commit SHA.",
    };
  }
  if (!pullRequest.draft) {
    return {
      status: "not_draft",
      pullRequestNumber: pullRequest.number,
      pullRequestUrl: pullRequest.url,
      pullRequestHeadSha: pullRequest.headSha,
      pullRequestDraft: false,
      reason:
        reasons?.notDraftReason ??
        "Existing pull request matches the candidate SHA but is not a draft; refusing to reuse it.",
    };
  }
  return {
    status: "reused",
    pullRequestNumber: pullRequest.number,
    pullRequestUrl: pullRequest.url,
    pullRequestHeadSha: pullRequest.headSha,
    pullRequestDraft: true,
    reason:
      reasons?.reusedReason ??
      "Reused the existing open draft pull request with the exact candidate SHA.",
  };
}

function pullRequestBody(input: DraftPullRequestInput): string {
  const issueKey = sanitizeDiagnosticText(input.issue.key, 256).replace(/[\r\n`]/g, "");
  const rule = sanitizeDiagnosticText(input.issue.rule, 512).replace(/[\r\n`]/g, "");
  const candidateSha = sanitizeDiagnosticText(input.candidateCommitSha, 128).replace(/[\r\n`]/g, "");
  const testSummary = sanitizeDiagnosticText(input.localTestSummary, 6_000);
  return [
    "NightGate candidate remediation (draft; human review required).",
    "",
    `- Issue: \`${issueKey}\``,
    `- SonarQube rule: \`${rule}\``,
    `- Candidate commit SHA: \`${candidateSha}\``,
    "",
    "## Independent local tests",
    "",
    "```text",
    testSummary,
    "```",
  ].join("\n");
}

export async function createOrReuseDraftPullRequest(
  config: GitHubConfig,
  input: DraftPullRequestInput,
): Promise<DraftPullRequestResult> {
  assertRemediationBranch(input.branch);
  const existing = await findOpenPullRequest(config, input.branch);
  if (existing !== null) {
    return existingPullRequestResult(existing, input.candidateCommitSha);
  }

  const { owner } = repositoryParts(config.repository);
  const title = sanitizeDiagnosticText(`NightGate: remediate ${input.issue.key}`, 240)
    .replace(/[\r\n]/g, " ");
  let createdData: unknown;
  try {
    createdData = await requestJson(
      config,
      pullRequestEndpoint(config),
      "POST",
      {
        title,
        head: input.branch,
        base: "main",
        draft: true,
        body: pullRequestBody(input),
      },
    );
  } catch (error) {
    const statusCode = error instanceof GitHubApiError ? error.statusCode : undefined;
    const reconcile =
      error instanceof GitHubApiError &&
      (
        error.kind === "network" ||
        statusCode === 409 ||
        statusCode === 422 ||
        (statusCode !== undefined && statusCode >= 500) ||
        (statusCode !== undefined && statusCode >= 200 && statusCode < 300)
      );
    if (!reconcile) throw error;

    let existingAfterFailure: GitHubPullRequest | null;
    try {
      existingAfterFailure = await findOpenPullRequest(config, input.branch);
    } catch {
      throw new GitHubApiError(
        "network",
        "Draft PR creation outcome is uncertain; GitHub state could not be reconciled.",
        statusCode,
      );
    }
    if (existingAfterFailure !== null) {
      return existingPullRequestResult(existingAfterFailure, input.candidateCommitSha);
    }
    if (statusCode === 409 || statusCode === 422) throw error;
    throw new GitHubApiError(
      "network",
      "Draft PR creation outcome is uncertain; no matching PR was found and creation will not be retried automatically.",
      statusCode,
    );
  }
  const created = parsePullRequest(createdData);
  if (
    created.state !== "open" ||
    created.headRef !== input.branch ||
    created.baseRef !== "main"
  ) {
    throw new GitHubApiError("api", "Created pull request does not match the requested branch and main base.");
  }
  if (created.headSha !== input.candidateCommitSha) {
    return {
      status: "sha_mismatch",
      pullRequestNumber: created.number,
      pullRequestUrl: created.url,
      pullRequestHeadSha: created.headSha,
      pullRequestDraft: created.draft,
      reason: "Created pull request head SHA does not match the candidate commit SHA.",
    };
  }
  if (!created.draft) {
    return {
      status: "not_draft",
      pullRequestNumber: created.number,
      pullRequestUrl: created.url,
      pullRequestHeadSha: created.headSha,
      pullRequestDraft: false,
      reason: "GitHub did not create the requested pull request as a draft.",
    };
  }

  return {
    status: "created",
    pullRequestNumber: created.number,
    pullRequestUrl: created.url,
    pullRequestHeadSha: created.headSha,
    pullRequestDraft: true,
    reason: `Created draft pull request for ${owner}/${input.branch}.`,
  };
}
