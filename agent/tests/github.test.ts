import test from "node:test";
import assert from "node:assert/strict";
import {
  createOrReuseDraftPullRequest,
  GitHubApiError,
} from "../src/github.ts";

const config = {
  token: "ghp_test_token_must_not_leak",
  repository: "Rerishabh/NightGate",
};

const input = {
  branch: `nightgate/fix-example-${"c".repeat(64)}`,
  candidateCommitSha: "a".repeat(40),
  issue: {
    key: "SONAR-42",
    rule: "typescript:S123",
    severity: "MAJOR" as const,
    component: "project:target-app/src/example.ts",
    message: "Example issue",
    state: "DISCOVERED" as const,
    attempts: 0,
    updatedAt: "2026-12-18T00:00:00.000Z",
  },
  localTestSummary: "5 tests passed",
};

function pullRequest(headSha: string, draft = true) {
  return {
    number: 42,
    html_url: "https://github.com/Rerishabh/NightGate/pull/42",
    state: "open",
    draft,
    head: { ref: input.branch, sha: headSha },
    base: { ref: "main" },
  };
}

test("reuses an open draft PR only when its head SHA matches the candidate", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: URL; method: string }> = [];
  globalThis.fetch = async (request, init) => {
    requests.push({
      url: new URL(String(request)),
      method: init?.method ?? "GET",
    });
    return new Response(JSON.stringify([pullRequest(input.candidateCommitSha)]), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const result = await createOrReuseDraftPullRequest(config, input);
    assert.equal(result.status, "reused");
    assert.equal(result.pullRequestHeadSha, input.candidateCommitSha);
    assert.equal(result.pullRequestNumber, 42);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url.searchParams.get("head"), `Rerishabh:${input.branch}`);
    assert.equal(requests[0].url.searchParams.get("base"), "main");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("refuses an existing PR when its head SHA is stale and does not create another", async () => {
  const originalFetch = globalThis.fetch;
  const methods: string[] = [];
  globalThis.fetch = async (_request, init) => {
    methods.push(init?.method ?? "GET");
    return new Response(JSON.stringify([pullRequest("b".repeat(40))]), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const result = await createOrReuseDraftPullRequest(config, input);
    assert.equal(result.status, "sha_mismatch");
    assert.notEqual(result.pullRequestHeadSha, input.candidateCommitSha);
    assert.deepEqual(methods, ["GET"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("draft PR creation sets draft and main base and includes candidate evidence", async () => {
  const originalFetch = globalThis.fetch;
  let postBody: Record<string, unknown> | undefined;
  globalThis.fetch = async (_request, init) => {
    if (init?.method === "POST") {
      postBody = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(JSON.stringify(pullRequest(input.candidateCommitSha)), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("[]", {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const result = await createOrReuseDraftPullRequest(config, input);
    assert.equal(result.status, "created");
    assert.equal(postBody?.draft, true);
    assert.equal(postBody?.base, "main");
    assert.equal(postBody?.head, input.branch);
    assert.match(String(postBody?.body), /SONAR-42/);
    assert.match(String(postBody?.body), /typescript:S123/);
    assert.match(String(postBody?.body), new RegExp(input.candidateCommitSha));
    assert.match(String(postBody?.body), /5 tests passed/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("PR creation conflict re-fetches and reuses only the exact matching draft", async () => {
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = async (_request, init) => {
    const method = init?.method ?? "GET";
    requests.push(method);
    if (method === "POST") return new Response("conflict", { status: 422 });
    const gets = requests.filter((item) => item === "GET").length;
    return new Response(JSON.stringify(
      gets === 1 ? [] : [pullRequest(input.candidateCommitSha)],
    ), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const result = await createOrReuseDraftPullRequest(config, input);
    assert.equal(result.status, "reused");
    assert.equal(result.pullRequestHeadSha, input.candidateCommitSha);
    assert.deepEqual(requests, ["GET", "POST", "GET"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("PR creation conflict rejects a re-fetched SHA mismatch", async () => {
  const originalFetch = globalThis.fetch;
  let postCount = 0;
  let getCount = 0;
  globalThis.fetch = async (_request, init) => {
    if (init?.method === "POST") {
      postCount += 1;
      return new Response("conflict", { status: 422 });
    }
    getCount += 1;
    return new Response(JSON.stringify(
      getCount === 1 ? [] : [pullRequest("b".repeat(40))],
    ), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const result = await createOrReuseDraftPullRequest(config, input);
    assert.equal(result.status, "sha_mismatch");
    assert.equal(postCount, 1);
    assert.equal(getCount, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("uncertain PR creation re-fetches the existing PR instead of posting again", async () => {
  const originalFetch = globalThis.fetch;
  let getCount = 0;
  let postCount = 0;
  globalThis.fetch = async (_request, init) => {
    if (init?.method === "POST") {
      postCount += 1;
      throw new TypeError("simulated lost response");
    }
    getCount += 1;
    return new Response(JSON.stringify(
      getCount === 1 ? [] : [pullRequest(input.candidateCommitSha)],
    ), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const result = await createOrReuseDraftPullRequest(config, input);
    assert.equal(result.status, "reused");
    assert.equal(postCount, 1);
    assert.equal(getCount, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("GitHub API errors classify authentication and never include tokens or bodies", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(
    "ghp_test_token_must_not_leak sensitive private response",
    { status: 401 },
  );
  try {
    await assert.rejects(
      createOrReuseDraftPullRequest(config, input),
      (error: unknown) => {
        assert.ok(error instanceof GitHubApiError);
        assert.equal(error.kind, "authentication");
        assert.match(error.message, /401/);
        assert.doesNotMatch(error.message, /ghp_test_token|sensitive private response/);
        return true;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
