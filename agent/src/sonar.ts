import type { DebtIssue, IssueSeverity, VerificationOutcome } from "./types.ts";

export interface SonarConfig {
  hostUrl: string;
  organization: string;
  projectKey: string;
  token: string;
}

export interface CandidatePullRequestEvidence {
  readonly verified: boolean;
  readonly status: "verified" | "unverified";
  readonly pullRequestFound: boolean;
  readonly pullRequestKey: string;
  readonly candidateCommitSha: string;
  readonly analyzedCommitSha: string | null;
  readonly analysisDate: string | null;
  readonly qualityGateStatus: string | null;
  readonly evidenceSource: "api/project_pull_requests/list";
  readonly reason: string;
}

export interface PullRequestVerificationResult {
  readonly verificationOutcome: VerificationOutcome;
  readonly pullRequestKey: string;
  readonly candidateCommitSha: string;
  readonly analyzedCommitSha: string | null;
  readonly analysisDate: string | null;
  readonly qualityGateStatus: string | null;
  readonly reason: string;
}

export interface PullRequestPollingOptions {
  readonly timeoutMs?: number;
  readonly intervalMs?: number;
}

interface SonarApiIssue {
  key: string;
  rule: string;
  severity: IssueSeverity;
  component: string;
  line?: number;
  message: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function fetchOpenIssues(config: SonarConfig): Promise<DebtIssue[]> {
  const auth = Buffer.from(`${config.token}:`).toString("base64");
  const pageSize = 100;
  const allIssues: SonarApiIssue[] = [];
  const seen = new Set<string>();
  let page = 1;
  let total: number | undefined;

  while (total === undefined || allIssues.length < total) {
    const url = new URL("/api/issues/search", config.hostUrl);
    url.searchParams.set("componentKeys", config.projectKey);
    url.searchParams.set("organization", config.organization);
    url.searchParams.set("resolved", "false");
    url.searchParams.set("ps", String(pageSize));
    url.searchParams.set("p", String(page));

    const response = await fetch(url, {
      headers: {
        Authorization: `Basic ${auth}`,
        Accept: "application/json",
      },
    });

    if (!response.ok) {
      throw new Error(`SonarQube API error (${response.status}).`);
    }

    const data = (await response.json()) as {
      issues?: SonarApiIssue[];
      paging?: { total?: number };
    };
    const batch = data.issues ?? [];
    for (const item of batch) {
      if (!seen.has(item.key)) {
        seen.add(item.key);
        allIssues.push(item);
      }
    }
    total = typeof data.paging?.total === "number" ? data.paging.total : undefined;
    if (batch.length < pageSize || (total !== undefined && page * pageSize >= total)) {
      break;
    }
    page += 1;
  }

  const now = new Date().toISOString();

  return allIssues.map((item) => ({
    key: item.key,
    rule: item.rule,
    severity: item.severity,
    component: item.component,
    line: item.line,
    message: item.message,
    state: "DISCOVERED",
    attempts: 0,
    updatedAt: now,
  }));
}

export async function fetchQualityGateStatus(
  config: SonarConfig,
  branch?: string
): Promise<{ status: string; passed: boolean }> {
  const url = new URL("/api/qualitygates/project_status", config.hostUrl);
  url.searchParams.set("projectKey", config.projectKey);
  if (branch) {
    url.searchParams.set("branch", branch);
  }

  const auth = Buffer.from(`${config.token}:`).toString("base64");
  const response = await fetch(url, {
    headers: {
      Authorization: `Basic ${auth}`,
      Accept: "application/json",
    },
  });

  if (!response.ok) {
    throw new Error(`SonarQube Quality Gate error (${response.status}).`);
  }

  const data = (await response.json()) as {
    projectStatus?: { status?: string };
  };
  const status = data.projectStatus?.status ?? "UNKNOWN";
  return { status, passed: status === "OK" };
}

export async function inspectCandidatePullRequest(
  config: SonarConfig,
  pullRequestKey: string,
  candidateCommitSha: string,
  signal?: AbortSignal,
): Promise<CandidatePullRequestEvidence> {
  const unverified = (
    reason: string,
    details: {
      pullRequestFound?: boolean;
      analyzedCommitSha?: string | null;
      analysisDate?: string | null;
      qualityGateStatus?: string | null;
    } = {},
  ): CandidatePullRequestEvidence => ({
    verified: false,
    status: "unverified",
    pullRequestFound: details.pullRequestFound ?? false,
    pullRequestKey,
    candidateCommitSha,
    analyzedCommitSha: details.analyzedCommitSha ?? null,
    analysisDate: details.analysisDate ?? null,
    qualityGateStatus: details.qualityGateStatus ?? null,
    evidenceSource: "api/project_pull_requests/list",
    reason,
  });

  if (pullRequestKey.trim().length === 0 || candidateCommitSha.trim().length === 0) {
    return unverified("A pull request key and candidate commit SHA are required.");
  }

  const url = new URL("/api/project_pull_requests/list", config.hostUrl);
  url.searchParams.set("project", config.projectKey);
  const auth = Buffer.from(`${config.token}:`).toString("base64");
  const response = await fetch(url, {
    headers: {
      Authorization: `Basic ${auth}`,
      Accept: "application/json",
    },
    ...(signal === undefined ? {} : { signal }),
  });
  if (!response.ok) {
    throw new Error(`SonarQube pull request verification error (${response.status}).`);
  }

  const data: unknown = await response.json();
  if (!isRecord(data)) {
    return unverified("SonarQube returned an invalid pull request list response.");
  }
  const pullRequests = data.pullRequests;
  if (!Array.isArray(pullRequests)) {
    return unverified("SonarQube pull request list response did not contain pullRequests.");
  }
  const matching = pullRequests.filter((item): item is Record<string, unknown> =>
    isRecord(item) && item.key === pullRequestKey,
  );
  if (matching.length !== 1) {
    return unverified(matching.length === 0
      ? "The requested pull request was not present in the SonarQube project response."
      : "SonarQube returned an ambiguous duplicate pull request key.");
  }

  const pullRequest = matching[0];
  const commit = pullRequest.commit;
  const analyzedCommitSha =
    isRecord(commit) && typeof commit.sha === "string"
      ? commit.sha
      : null;
  const analysisDate = typeof pullRequest.analysisDate === "string"
    ? pullRequest.analysisDate
    : null;
  const status = pullRequest.status;
  const qualityGateStatus =
    isRecord(status) && typeof status.qualityGateStatus === "string"
      ? status.qualityGateStatus
      : null;
  const evidence = { pullRequestFound: true, analyzedCommitSha, analysisDate, qualityGateStatus };

  if (analyzedCommitSha !== candidateCommitSha) {
    return unverified("SonarQube PR analysis commit SHA does not match the candidate commit SHA.", evidence);
  }
  if (analysisDate === null || !Number.isFinite(Date.parse(analysisDate))) {
    return unverified("SonarQube PR analysis did not provide a valid analysis date.", evidence);
  }
  if (qualityGateStatus !== "OK") {
    return unverified("Candidate PR quality gate did not pass.", evidence);
  }

  return {
    verified: true,
    status: "verified",
    pullRequestKey,
    candidateCommitSha,
    ...evidence,
    evidenceSource: "api/project_pull_requests/list",
    reason: "SonarQube PR analysis commit SHA and passing quality gate match the candidate.",
  };
}

function verificationResult(
  evidence: CandidatePullRequestEvidence,
  verificationOutcome: VerificationOutcome,
  reason: string,
): PullRequestVerificationResult {
  return {
    verificationOutcome,
    pullRequestKey: evidence.pullRequestKey,
    candidateCommitSha: evidence.candidateCommitSha,
    analyzedCommitSha: evidence.analyzedCommitSha,
    analysisDate: evidence.analysisDate,
    qualityGateStatus: evidence.qualityGateStatus,
    reason,
  };
}

export async function pollPullRequestVerification(
  config: SonarConfig,
  pullRequestKey: string,
  candidateCommitSha: string,
  options: PullRequestPollingOptions = {},
): Promise<PullRequestVerificationResult> {
  const timeoutMs = options.timeoutMs ?? 300_000;
  const intervalMs = options.intervalMs ?? 10_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new RangeError("Sonar PR polling timeout must be a positive integer.");
  }
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 0) {
    throw new RangeError("Sonar PR polling interval must be a non-negative integer.");
  }

  const deadline = Date.now() + timeoutMs;
  let latestEvidence: CandidatePullRequestEvidence | undefined;
  let sawPullRequest = false;
  let sawStaleSha = false;
  let sawIncompleteAnalysis = false;

  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    const controller = new AbortController();
    const requestTimer = setTimeout(() => controller.abort(), remaining);
    try {
      const evidence = await inspectCandidatePullRequest(
        config,
        pullRequestKey,
        candidateCommitSha,
        controller.signal,
      );
      latestEvidence = evidence;
      sawPullRequest ||= evidence.pullRequestFound;

      if (evidence.pullRequestFound) {
        if (
          evidence.analyzedCommitSha !== null &&
          evidence.analyzedCommitSha !== candidateCommitSha
        ) {
          sawStaleSha = true;
        } else if (evidence.analyzedCommitSha === candidateCommitSha) {
          if (
            evidence.analysisDate === null ||
            !Number.isFinite(Date.parse(evidence.analysisDate)) ||
            evidence.qualityGateStatus === null
          ) {
            sawIncompleteAnalysis = true;
          } else if (evidence.qualityGateStatus === "OK") {
            return verificationResult(
              evidence,
              "VERIFIED",
              "SonarQube PR analysis SHA and passing quality gate match the candidate commit.",
            );
          } else {
            return verificationResult(
              evidence,
              "QUALITY_GATE_FAILED",
              `SonarQube candidate PR quality gate status was ${evidence.qualityGateStatus}.`,
            );
          }
        } else {
          sawIncompleteAnalysis = true;
        }
      }
    } catch (error) {
      if (controller.signal.aborted && Date.now() >= deadline) break;
      const reason = error instanceof Error && /\(\d{3}\)/.test(error.message)
        ? `SonarQube PR analysis API request failed ${error.message.match(/\(\d{3}\)/)?.[0]}.`
        : "SonarQube PR analysis API request failed.";
      const evidence = latestEvidence ?? {
        verified: false,
        status: "unverified" as const,
        pullRequestFound: false,
        pullRequestKey,
        candidateCommitSha,
        analyzedCommitSha: null,
        analysisDate: null,
        qualityGateStatus: null,
        evidenceSource: "api/project_pull_requests/list" as const,
        reason,
      };
      return verificationResult(evidence, "API_ERROR", reason);
    } finally {
      clearTimeout(requestTimer);
    }

    const waitMs = Math.min(intervalMs, deadline - Date.now());
    if (waitMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
    }
  }

  const evidence = latestEvidence ?? {
    verified: false,
    status: "unverified" as const,
    pullRequestFound: false,
    pullRequestKey,
    candidateCommitSha,
    analyzedCommitSha: null,
    analysisDate: null,
    qualityGateStatus: null,
    evidenceSource: "api/project_pull_requests/list" as const,
    reason: "No SonarQube PR analysis was returned before the polling deadline.",
  };
  if (sawStaleSha) {
    return verificationResult(
      evidence,
      "SHA_MISMATCH",
      "SonarQube PR analysis remained associated with a different commit SHA at timeout.",
    );
  }
  if (sawPullRequest && sawIncompleteAnalysis) {
    return verificationResult(
      evidence,
      "MISSING_ANALYSIS",
      "The pull request was found, but a complete matching analysis was not available before timeout.",
    );
  }
  return verificationResult(
    evidence,
    "PENDING_ANALYSIS",
    "No matching SonarQube PR analysis appeared before timeout.",
  );
}
