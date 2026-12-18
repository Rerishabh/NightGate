import test from "node:test";
import assert from "node:assert/strict";
import {
  fetchOpenIssues,
  inspectCandidatePullRequest,
  pollPullRequestVerification,
} from "../src/sonar.ts";

const sonarConfig = {
  hostUrl: "https://sonarcloud.io",
  organization: "org",
  projectKey: "project",
  token: "placeholder",
};

test("Sonar issue discovery follows pagination and deduplicates issue keys", async () => {
  const originalFetch = globalThis.fetch;
  const requestedPages: number[] = [];
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    const page = Number(url.searchParams.get("p"));
    requestedPages.push(page);
    const baseIssue = {
      key: page === 1 ? "issue-a" : "issue-b",
      rule: "typescript:S123",
      severity: "MAJOR" as const,
      component: "project:target-app/src/example.ts",
      message: `Issue on page ${page}`,
    };
    const issues = page === 1
      ? Array.from({ length: 100 }, (_, index) => ({
          ...baseIssue,
          key: index === 0 ? "issue-a" : `issue-${index}`,
        }))
      : [{ ...baseIssue, key: "issue-a" }, { ...baseIssue, key: "issue-b" }];
    return new Response(JSON.stringify({
      issues,
      paging: { total: 102 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };

  try {
    const issues = await fetchOpenIssues({
      hostUrl: "https://sonarcloud.io",
      organization: "org",
      projectKey: "project",
      token: "placeholder",
    });
    assert.deepEqual(requestedPages, [1, 2]);
    assert.equal(issues.length, 101);
    assert.equal(issues.filter((issue) => issue.key === "issue-a").length, 1);
    assert.ok(issues.some((issue) => issue.key === "issue-b"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Sonar API errors do not include response bodies", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("sensitive-placeholder", { status: 401 });
  try {
    await assert.rejects(
      fetchOpenIssues({
        hostUrl: "https://sonarcloud.io",
        organization: "org",
        projectKey: "project",
        token: "placeholder",
      }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /401/);
        assert.doesNotMatch(error.message, /sensitive-placeholder/);
        return true;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("candidate PR evidence requires a matching SHA and passing PR quality gate", async () => {
  const originalFetch = globalThis.fetch;
  let requestedUrl: URL | undefined;
  globalThis.fetch = async (input, init) => {
    requestedUrl = new URL(String(input));
    assert.equal(new Headers(init?.headers).get("authorization"), `Basic ${Buffer.from("placeholder:").toString("base64")}`);
    return new Response(JSON.stringify({
      pullRequests: [{
        key: "42",
        analysisDate: "2026-12-18T10:15:00Z",
        commit: { sha: "candidate-sha-42" },
        status: { qualityGateStatus: "OK" },
      }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const evidence = await inspectCandidatePullRequest(sonarConfig, "42", "candidate-sha-42");
    assert.equal(requestedUrl?.pathname, "/api/project_pull_requests/list");
    assert.equal(requestedUrl?.searchParams.get("project"), "project");
    assert.equal(evidence.verified, true);
    assert.equal(evidence.analyzedCommitSha, "candidate-sha-42");
    assert.equal(evidence.qualityGateStatus, "OK");
    assert.equal(evidence.analysisDate, "2026-12-18T10:15:00Z");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("candidate PR evidence fails closed for mismatched SHA, failed gate, or missing PR", async () => {
  const originalFetch = globalThis.fetch;
  const responses = [
    { pullRequests: [{
      key: "42",
      analysisDate: "2026-12-18T10:15:00Z",
      commit: { sha: "different-sha" },
      status: { qualityGateStatus: "OK" },
    }] },
    { pullRequests: [{
      key: "42",
      analysisDate: "2026-12-18T10:15:00Z",
      commit: { sha: "candidate-sha-42" },
      status: { qualityGateStatus: "ERROR" },
    }] },
    { pullRequests: [] },
  ];
  globalThis.fetch = async () => new Response(JSON.stringify(responses.shift()), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
  try {
    for (let index = 0; index < 3; index += 1) {
      const evidence = await inspectCandidatePullRequest(sonarConfig, "42", "candidate-sha-42");
      assert.equal(evidence.verified, false);
      assert.equal(evidence.status, "unverified");
      assert.ok(evidence.reason.length > 0);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Sonar PR verification API errors do not expose response bodies", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("sensitive-placeholder", { status: 403 });
  try {
    await assert.rejects(
      inspectCandidatePullRequest(sonarConfig, "42", "candidate-sha-42"),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /403/);
        assert.doesNotMatch(error.message, /sensitive-placeholder/);
        return true;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Sonar PR polling verifies only an analysis with the exact candidate SHA", async () => {
  const originalFetch = globalThis.fetch;
  const candidateSha = "a".repeat(40);
  globalThis.fetch = async () => new Response(JSON.stringify({
    pullRequests: [{
      key: "42",
      analysisDate: "2026-12-18T10:15:00Z",
      commit: { sha: candidateSha },
      status: { qualityGateStatus: "OK" },
    }],
  }), { status: 200, headers: { "content-type": "application/json" } });
  try {
    const result = await pollPullRequestVerification(sonarConfig, "42", candidateSha, {
      timeoutMs: 100,
      intervalMs: 1,
    });
    assert.equal(result.verificationOutcome, "VERIFIED");
    assert.equal(result.analyzedCommitSha, candidateSha);
    assert.equal(result.qualityGateStatus, "OK");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Sonar PR polling reports a failed quality gate for the exact commit", async () => {
  const originalFetch = globalThis.fetch;
  const candidateSha = "b".repeat(40);
  globalThis.fetch = async () => new Response(JSON.stringify({
    pullRequests: [{
      key: "42",
      analysisDate: "2026-12-18T10:15:00Z",
      commit: { sha: candidateSha },
      status: { qualityGateStatus: "ERROR" },
    }],
  }), { status: 200, headers: { "content-type": "application/json" } });
  try {
    const result = await pollPullRequestVerification(sonarConfig, "42", candidateSha, {
      timeoutMs: 100,
      intervalMs: 1,
    });
    assert.equal(result.verificationOutcome, "QUALITY_GATE_FAILED");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Sonar PR polling fails closed on stale SHA and reports pending or missing analysis", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.searchParams.get("project") === "missing-analysis") {
      return new Response(JSON.stringify({
        pullRequests: [{ key: "42", commit: { sha: "candidate-sha" }, status: {} }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.searchParams.get("project") === "no-pr") {
      return new Response(JSON.stringify({ pullRequests: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({
      pullRequests: [{
        key: "42",
        analysisDate: "2026-12-18T10:15:00Z",
        commit: { sha: "older-candidate-sha" },
        status: { qualityGateStatus: "OK" },
      }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const stale = await pollPullRequestVerification(
      { ...sonarConfig, projectKey: "stale" },
      "42",
      "new-candidate-sha",
      { timeoutMs: 8, intervalMs: 1 },
    );
    assert.equal(stale.verificationOutcome, "SHA_MISMATCH");

    const pending = await pollPullRequestVerification(
      { ...sonarConfig, projectKey: "no-pr" },
      "42",
      "candidate-sha",
      { timeoutMs: 8, intervalMs: 1 },
    );
    assert.equal(pending.verificationOutcome, "PENDING_ANALYSIS");

    const missing = await pollPullRequestVerification(
      { ...sonarConfig, projectKey: "missing-analysis" },
      "42",
      "candidate-sha",
      { timeoutMs: 8, intervalMs: 1 },
    );
    assert.equal(missing.verificationOutcome, "MISSING_ANALYSIS");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Sonar PR polling reports API errors without exposing response bodies", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("private response body", { status: 403 });
  try {
    const result = await pollPullRequestVerification(sonarConfig, "42", "candidate-sha", {
      timeoutMs: 20,
      intervalMs: 1,
    });
    assert.equal(result.verificationOutcome, "API_ERROR");
    assert.doesNotMatch(result.reason, /private response body/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
