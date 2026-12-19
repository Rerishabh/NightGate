import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { DebtIssue } from "../src/types.ts";
import {
  createCandidateCommit,
  createIssueWorktree,
  inspectRemoteCandidateBranch,
  inspectIssueWorktree,
  issueWorktreeIdentity,
  parsePorcelainStatus,
  parseTirionResultJson,
  pushCandidateBranch,
  resolveGitExecutable,
  runGit,
  runIndependentLocalTests,
  terminateProcessTree,
  tirionChildEnvironment,
  validateChangedFileScope,
} from "../src/worker.ts";

const execFileAsync = promisify(execFile);
const startedAt = "2026-12-18T00:00:00.000Z";
const finishedAt = "2026-12-18T00:00:02.000Z";

function capturedSuccessFixture(): Record<string, unknown> {
  return {
    schema_version: 1,
    session_id: "fixture-session-id",
    outcome: { status: "completed" },
    exit_code: 0,
    exit_classification: "success",
    turn_ids: ["fixture-turn-id"],
    final_text: "OK",
    stop_reason: "end_turn",
    tools: { calls: 0, successes: 0, errors: 0, denials: 0 },
    permissions: { mode: "test", auto_approved: 0, denied: 0 },
    usage: { turn: { input_tokens: 9144, output_tokens: 2 } },
    configured_model: "gpt-4.1",
    effective_model: "gpt-4.1-2025-04-14",
  };
}

function parseFixture(
  output: unknown,
  options: { exitCode?: number; stderr?: string } = {},
) {
  return parseTirionResultJson({
    stdout: JSON.stringify(output),
    exitCode: options.exitCode ?? 0,
    startedAt,
    finishedAt,
    stderr: options.stderr ?? "",
  });
}

function npmCliPath(): string {
  const configured = process.env.npm_execpath;
  const candidates = [
    ...(configured !== undefined && path.isAbsolute(configured) ? [configured] : []),
    path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
    path.resolve(path.dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  assert.ok(found, "an installed npm CLI script is required for local test execution tests");
  return found;
}

test("parses the captured Tirion result-json success schema", () => {
  const receipt = parseFixture(capturedSuccessFixture());
  assert.equal(receipt.valid, true);
  assert.equal(receipt.status, "completed");
  assert.equal(receipt.structuredStatus, "completed");
  assert.equal(receipt.sessionId, "fixture-session-id");
  assert.equal(receipt.model, "gpt-4.1-2025-04-14");
  assert.equal(receipt.inputTokens, 9144);
  assert.equal(receipt.outputTokens, 2);
  assert.equal(receipt.finalText, "OK");
  assert.equal(receipt.startedAt, startedAt);
  assert.equal(receipt.finishedAt, finishedAt);
});

test("zero exit with missing or malformed JSON is an explicit failed receipt", () => {
  for (const stdout of ["", "{not-json"]) {
    const receipt = parseTirionResultJson({
      stdout,
      exitCode: 0,
      startedAt,
      finishedAt,
      stderr: "",
    });
    assert.equal(receipt.valid, false);
    assert.equal(receipt.status, "failed");
    assert.ok(receipt.failureReason);
  }
});

test("structured failure and incomplete schemas cannot establish success", () => {
  const failed = capturedSuccessFixture();
  failed.outcome = { status: "failed" };
  failed.exit_code = 1;
  failed.exit_classification = "failure";
  const failedReceipt = parseFixture(failed);
  assert.equal(failedReceipt.valid, true);
  assert.equal(failedReceipt.status, "failed");
  assert.equal(failedReceipt.structuredStatus, "failed");

  const incomplete = capturedSuccessFixture();
  incomplete.usage = { turn: { input_tokens: 12 } };
  const incompleteReceipt = parseFixture(incomplete);
  assert.equal(incompleteReceipt.valid, false);
  assert.equal(incompleteReceipt.status, "failed");
});

test("non-zero process exit overrides structured completed status", () => {
  const receipt = parseFixture(capturedSuccessFixture(), { exitCode: 9 });
  assert.equal(receipt.valid, true);
  assert.equal(receipt.structuredStatus, "completed");
  assert.equal(receipt.status, "failed");
  assert.match(receipt.failureReason ?? "", /exited with code 9/);
});

test("stderr is retained separately and never used as final text", () => {
  const receipt = parseFixture(capturedSuccessFixture(), {
    stderr: "warning: separate diagnostic",
  });
  assert.equal(receipt.finalText, "OK");
  assert.equal(receipt.stderr, "warning: separate diagnostic");
});

interface FixtureRepo {
  readonly root: string;
  readonly baseCommit: string;
  readonly worktreesRoot: string;
  readonly issue: DebtIssue;
}

const issue = (key = "SCOPE-ISSUE-1", file = "target-app/src/issue.ts"): DebtIssue => ({
  key,
  rule: "test:rule",
  severity: "MAJOR",
  component: `sample-project:${file}`,
  message: "Fixture issue",
  state: "DISCOVERED",
  attempts: 0,
  updatedAt: new Date().toISOString(),
});

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "NightGate Tests",
      GIT_AUTHOR_EMAIL: "nightgate-tests@example.invalid",
      GIT_COMMITTER_NAME: "NightGate Tests",
      GIT_COMMITTER_EMAIL: "nightgate-tests@example.invalid",
    },
  });
  return stdout.trim();
}

async function createFixtureRepo(): Promise<FixtureRepo> {
  const root = await mkdtemp(path.join(os.tmpdir(), "nightgate-worker-test-"));
  await mkdir(path.join(root, "target-app", "src"), { recursive: true });
  await writeFile(path.join(root, ".gitignore"), ".nightgate/\n", "utf8");
  await writeFile(path.join(root, "README.md"), "fixture\n", "utf8");
  await writeFile(path.join(root, "target-app", "src", "issue.ts"), "export const value = 1;\n", "utf8");
  await writeFile(path.join(root, "target-app", "outside.ts"), "export const outside = 1;\n", "utf8");
  await git(root, ["init", "--initial-branch=main"]);
  await git(root, ["add", "."]);
  const tree = await git(root, ["write-tree"]);
  const baseCommit = await git(root, ["commit-tree", tree, "-m", "fixture base"]);
  await git(root, ["update-ref", "refs/heads/main", baseCommit]);
  return {
    root,
    baseCommit,
    worktreesRoot: path.join(root, ".nightgate", "worktrees"),
    issue: issue(),
  };
}

async function withFixtureRepo(run: (fixture: FixtureRepo) => Promise<void>): Promise<void> {
  const fixture = await createFixtureRepo();
  try {
    await run(fixture);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
}

test("full issue keys produce collision-resistant worktree identities", () => {
  const root = path.join(os.tmpdir(), "nightgate-identities");
  const first = issueWorktreeIdentity("SONAR-1234567890-A", root);
  const second = issueWorktreeIdentity("SONAR-1234567890-B", root);
  assert.notEqual(first.branch, second.branch);
  assert.notEqual(first.worktreePath, second.worktreePath);
});

test("detects no worktree, then an existing clean worktree", async () => {
  await withFixtureRepo(async (fixture) => {
    const absent = await inspectIssueWorktree(fixture.issue, fixture.root, fixture.worktreesRoot);
    assert.equal(absent.status, "none");
    assert.equal(absent.safeToContinue, true);

    const created = await createIssueWorktree(fixture.issue, fixture.root, fixture.worktreesRoot);
    assert.equal(created.status, "created");
    const existing = await inspectIssueWorktree(fixture.issue, fixture.root, fixture.worktreesRoot);
    assert.equal(existing.status, "existing_clean");
    assert.equal(existing.safeToContinue, true);
  });
});

test("detects dirty worktrees and preserves existing changes", async () => {
  await withFixtureRepo(async (fixture) => {
    const created = await createIssueWorktree(fixture.issue, fixture.root, fixture.worktreesRoot);
    const sourcePath = path.join(created.worktreePath, "target-app", "src", "issue.ts");
    await writeFile(sourcePath, "export const value = 2;\n", "utf8");

    const result = await createIssueWorktree(fixture.issue, fixture.root, fixture.worktreesRoot);
    assert.equal(result.status, "existing_dirty");
    assert.equal(result.safeToContinue, false);
    assert.match(result.reason, /preserved for manual reconciliation/);
    assert.equal(await readFile(sourcePath, "utf8"), "export const value = 2;\n");
  });
});

test("detects a local branch that has no associated worktree", async () => {
  await withFixtureRepo(async (fixture) => {
    const identity = issueWorktreeIdentity(fixture.issue.key, fixture.worktreesRoot);
    await git(fixture.root, ["branch", identity.branch, "HEAD"]);
    const result = await inspectIssueWorktree(fixture.issue, fixture.root, fixture.worktreesRoot);
    assert.equal(result.status, "branch_without_worktree");
    assert.equal(result.safeToContinue, false);
  });
});

test("detects an existing worktree containing commits", async () => {
  await withFixtureRepo(async (fixture) => {
    const identity = issueWorktreeIdentity(fixture.issue.key, fixture.worktreesRoot);
    await writeFile(path.join(fixture.root, "target-app", "src", "issue.ts"), "export const value = 2;\n", "utf8");
    await git(fixture.root, ["add", "target-app/src/issue.ts"]);
    const tree = await git(fixture.root, ["write-tree"]);
    const candidateCommit = await git(fixture.root, [
      "commit-tree", tree, "-p", fixture.baseCommit, "-m", "fixture candidate",
    ]);
    await git(fixture.root, ["update-ref", `refs/heads/${identity.branch}`, candidateCommit]);
    await mkdir(fixture.worktreesRoot, { recursive: true });
    await git(fixture.root, ["worktree", "add", identity.worktreePath, identity.branch]);

    const result = await inspectIssueWorktree(fixture.issue, fixture.root, fixture.worktreesRoot);
    assert.equal(result.status, "existing_commits");
    assert.equal(result.commitCount, 1);
    assert.equal(result.safeToContinue, false);
  });
});

test("rejects inconsistent worktree metadata without overwriting the directory", async () => {
  await withFixtureRepo(async (fixture) => {
    const identity = issueWorktreeIdentity(fixture.issue.key, fixture.worktreesRoot);
    await mkdir(identity.worktreePath, { recursive: true });
    await writeFile(path.join(identity.worktreePath, "keep.txt"), "preserve\n", "utf8");
    const result = await createIssueWorktree(fixture.issue, fixture.root, fixture.worktreesRoot);
    assert.equal(result.status, "invalid_metadata");
    assert.equal(result.safeToContinue, false);
    assert.equal(await readFile(path.join(identity.worktreePath, "keep.txt"), "utf8"), "preserve\n");
  });
});

test("changed-file scope accepts in-scope modifications and untracked files", async () => {
  await withFixtureRepo(async (fixture) => {
    const created = await createIssueWorktree(fixture.issue, fixture.root, fixture.worktreesRoot);
    await writeFile(
      path.join(created.worktreePath, "target-app", "src", "issue.ts"),
      "export const value = 2;\n",
      "utf8",
    );
    const modified = await validateChangedFileScope(fixture.issue, created.worktreePath);
    assert.equal(modified.passed, true);
    assert.equal(modified.changes[0].kind, "modified");
  });

  await withFixtureRepo(async (fixture) => {
    const untrackedIssue = issue("SCOPE-UNTRACKED", "target-app/src/new-issue.ts");
    const created = await createIssueWorktree(untrackedIssue, fixture.root, fixture.worktreesRoot);
    await writeFile(
      path.join(created.worktreePath, "target-app", "src", "new-issue.ts"),
      "export const value = 1;\n",
      "utf8",
    );
    const result = await validateChangedFileScope(untrackedIssue, created.worktreePath);
    assert.equal(result.passed, true);
    assert.equal(result.changes[0].kind, "untracked");
  });
});

test("changed-file scope fails closed for out-of-scope, renamed, and empty changes", async () => {
  await withFixtureRepo(async (fixture) => {
    const created = await createIssueWorktree(fixture.issue, fixture.root, fixture.worktreesRoot);
    await writeFile(
      path.join(created.worktreePath, "target-app", "src", "issue.ts"),
      "export const value = 2;\n",
      "utf8",
    );
    await writeFile(
      path.join(created.worktreePath, "target-app", "outside.ts"),
      "export const outside = 2;\n",
      "utf8",
    );
    const result = await validateChangedFileScope(fixture.issue, created.worktreePath);
    assert.equal(result.passed, false);
    assert.deepEqual(result.unexpectedPaths, ["target-app/outside.ts"]);
  });

  await withFixtureRepo(async (fixture) => {
    const created = await createIssueWorktree(fixture.issue, fixture.root, fixture.worktreesRoot);
    const source = path.join(created.worktreePath, "target-app", "src", "issue.ts");
    const renamed = path.join(created.worktreePath, "target-app", "src", "renamed.ts");
    await rename(source, renamed);
    await git(created.worktreePath, ["add", "-A"]);
    const result = await validateChangedFileScope(fixture.issue, created.worktreePath);
    assert.equal(result.passed, false);
    assert.ok(result.changes.some((change) => change.kind === "renamed"));
    assert.deepEqual(new Set(result.changedPaths), new Set([
      "target-app/src/issue.ts",
      "target-app/src/renamed.ts",
    ]));
  });

  await withFixtureRepo(async (fixture) => {
    const created = await createIssueWorktree(fixture.issue, fixture.root, fixture.worktreesRoot);
    const result = await validateChangedFileScope(fixture.issue, created.worktreePath);
    assert.equal(result.passed, false);
    assert.match(result.reason, /without producing any worktree changes/);
  });
});

test("changed-file scope permits an in-scope deletion but rejects unsupported allowlist paths", async () => {
  await withFixtureRepo(async (fixture) => {
    const created = await createIssueWorktree(fixture.issue, fixture.root, fixture.worktreesRoot);
    await rm(path.join(created.worktreePath, "target-app", "src", "issue.ts"));
    const deleted = await validateChangedFileScope(fixture.issue, created.worktreePath);
    assert.equal(deleted.passed, true);
    assert.equal(deleted.changes[0].kind, "deleted");

    await writeFile(path.join(created.worktreePath, "target-app", "outside.ts"), "changed\n", "utf8");
    const outside = await validateChangedFileScope(fixture.issue, created.worktreePath);
    assert.equal(outside.passed, false);
    assert.ok(outside.unexpectedPaths.includes("target-app/outside.ts"));
  });
});

test("changed-file scope rejects absolute Sonar component paths", async () => {
  await withFixtureRepo(async (fixture) => {
    const created = await createIssueWorktree(fixture.issue, fixture.root, fixture.worktreesRoot);
    const absoluteIssue = {
      ...fixture.issue,
      component: "sample-project:/target-app/src/issue.ts",
    };
    const result = await validateChangedFileScope(absoluteIssue, created.worktreePath);
    assert.equal(result.passed, false);
    assert.equal(result.expectedPath, null);
  });
});

test("candidate commit is isolated to the expected issue worktree and is idempotent", async () => {
  await withFixtureRepo(async (fixture) => {
    const worktree = await createIssueWorktree(fixture.issue, fixture.root, fixture.worktreesRoot);
    await git(fixture.root, ["-C", worktree.worktreePath, "config", "user.name", "NightGate Tests"]);
    await git(fixture.root, ["-C", worktree.worktreePath, "config", "user.email", "nightgate-tests@example.invalid"]);
    await writeFile(
      path.join(worktree.worktreePath, "target-app", "src", "issue.ts"),
      "export const value = 2;\n",
      "utf8",
    );
    const mainHeadBefore = await git(fixture.root, ["rev-parse", "HEAD"]);
    const candidate = await createCandidateCommit(
      fixture.issue,
      fixture.root,
      worktree.worktreePath,
      fixture.baseCommit,
      fixture.worktreesRoot,
    );
    assert.equal(candidate.candidateCreated, true);
    assert.equal(candidate.candidateBranch, issueWorktreeIdentity(fixture.issue.key, fixture.worktreesRoot).branch);
    assert.ok(candidate.candidateCommitSha);
    assert.equal(await git(fixture.root, ["rev-parse", "HEAD"]), mainHeadBefore);
    assert.equal(await git(worktree.worktreePath, ["status", "--porcelain"]), "");

    const repeated = await createCandidateCommit(
      fixture.issue,
      fixture.root,
      worktree.worktreePath,
      fixture.baseCommit,
      fixture.worktreesRoot,
    );
    assert.equal(repeated.candidateCreated, true);
    assert.equal(repeated.candidateCommitSha, candidate.candidateCommitSha);
  });
});

test("candidate commit refuses out-of-scope files and preserves them", async () => {
  await withFixtureRepo(async (fixture) => {
    const worktree = await createIssueWorktree(fixture.issue, fixture.root, fixture.worktreesRoot);
    await writeFile(path.join(worktree.worktreePath, "target-app", "outside.ts"), "preserve\n", "utf8");
    const candidate = await createCandidateCommit(
      fixture.issue,
      fixture.root,
      worktree.worktreePath,
      fixture.baseCommit,
      fixture.worktreesRoot,
    );
    assert.equal(candidate.candidateCreated, false);
    assert.match(candidate.reason, /scope/i);
    assert.equal(
      await readFile(path.join(worktree.worktreePath, "target-app", "outside.ts"), "utf8"),
      "preserve\n",
    );
    assert.equal(await git(fixture.root, ["rev-parse", "HEAD"]), fixture.baseCommit);
  });
});

test("Tirion child environment explicitly omits GitHub and Sonar tokens", () => {
  const source = {
    PATH: "fixture-path",
    GITHUB_TOKEN: "github-secret",
    SONAR_TOKEN: "sonar-secret",
  };
  const childEnv = tirionChildEnvironment(source);
  assert.equal(childEnv.PATH, "fixture-path");
  assert.equal(childEnv.GITHUB_TOKEN, undefined);
  assert.equal(childEnv.SONAR_TOKEN, undefined);
  assert.equal(source.GITHUB_TOKEN, "github-secret");
  assert.equal(source.SONAR_TOKEN, "sonar-secret");
});

test("candidate branch push rejects main and detached checkouts without pushing", async () => {
  const repoRoot = path.join(os.tmpdir(), "nightgate-push-fixture");
  const worktreesRoot = path.join(repoRoot, ".nightgate", "worktrees");
  const testIssue = issue("PUSH-BOUNDARY-1");
  const identity = issueWorktreeIdentity(testIssue.key, worktreesRoot);
  const candidateSha = "a".repeat(40);

  for (const currentBranch of ["main", ""]) {
    const calls: string[][] = [];
    const fakeGit = async (args: string[]) => {
      calls.push(args);
      if (args[0] === "worktree") {
        return `worktree ${identity.worktreePath}\nHEAD ${candidateSha}\nbranch refs/heads/${identity.branch}`;
      }
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return identity.worktreePath;
      if (args[0] === "branch") return currentBranch;
      if (args[0] === "rev-parse") return candidateSha;
      if (args[0] === "status") return "";
      if (args[0] === "remote") return "git@github.com:Rerishabh/NightGate.git";
      if (args[0] === "ls-remote") return "";
      if (args[0] === "push") return "";
      throw new Error(`Unexpected fake Git command: ${args.join(" ")}`);
    };
    const result = await pushCandidateBranch(
      testIssue,
      repoRoot,
      identity.worktreePath,
      candidateSha,
      "Rerishabh/NightGate",
      fakeGit,
    );
    assert.equal(result.pushed, false);
    assert.ok(!calls.some((args) => args[0] === "push"));
  }
});

test("candidate branch push emits only a non-force remediation refspec", async () => {
  const repoRoot = path.join(os.tmpdir(), "nightgate-push-valid-fixture");
  const worktreesRoot = path.join(repoRoot, ".nightgate", "worktrees");
  const testIssue = issue("PUSH-VALID-1");
  const identity = issueWorktreeIdentity(testIssue.key, worktreesRoot);
  const candidateSha = "c".repeat(40);
  const calls: string[][] = [];
  const fakeGit = async (args: string[]) => {
    calls.push(args);
    if (args[0] === "worktree") {
      return `worktree ${identity.worktreePath}\nHEAD ${candidateSha}\nbranch refs/heads/${identity.branch}`;
    }
    if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return identity.worktreePath;
    if (args[0] === "branch") return identity.branch;
    if (args[0] === "rev-parse") return candidateSha;
    if (args[0] === "status") return "";
    if (args[0] === "remote") return "https://github.com/Rerishabh/NightGate.git";
    if (args[0] === "ls-remote") return "";
    if (args[0] === "push") return "";
    throw new Error(`Unexpected fake Git command: ${args.join(" ")}`);
  };
  const result = await pushCandidateBranch(
    testIssue,
    repoRoot,
    identity.worktreePath,
    candidateSha,
    "Rerishabh/NightGate",
    fakeGit,
  );
  assert.equal(result.pushed, true);
  const pushArgs = calls.find((args) => args[0] === "push");
  assert.ok(pushArgs);
  assert.deepEqual(pushArgs, [
    "push",
    "origin",
    `refs/heads/${identity.branch}:refs/heads/${identity.branch}`,
  ]);
  assert.ok(!pushArgs.some((arg) => arg.includes("--force") || arg.startsWith("+")));
});

test("remote branch reconciliation checks only the exact remediation ref and candidate SHA", async () => {
  const repoRoot = path.join(os.tmpdir(), "nightgate-remote-inspection-fixture");
  const worktreesRoot = path.join(repoRoot, ".nightgate", "worktrees");
  const testIssue = issue("REMOTE-INSPECTION-1");
  const identity = issueWorktreeIdentity(testIssue.key, worktreesRoot);
  const candidateSha = "d".repeat(40);
  const calls: string[][] = [];
  const fakeGit = (remoteSha: string) => async (args: string[]) => {
    calls.push(args);
    if (args[0] === "worktree") {
      return `worktree ${identity.worktreePath}\nHEAD ${candidateSha}\nbranch refs/heads/${identity.branch}`;
    }
    if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return identity.worktreePath;
    if (args[0] === "branch") return identity.branch;
    if (args[0] === "rev-parse") return candidateSha;
    if (args[0] === "status") return "";
    if (args[0] === "remote") return "https://github.com/Rerishabh/NightGate.git";
    if (args[0] === "ls-remote") return `${remoteSha}\trefs/heads/${identity.branch}`;
    throw new Error(`Unexpected fake Git command: ${args.join(" ")}`);
  };

  const result = await inspectRemoteCandidateBranch(
    testIssue, repoRoot, identity.worktreePath, candidateSha, "Rerishabh/NightGate",
    fakeGit(candidateSha),
  );
  const stale = await inspectRemoteCandidateBranch(
    testIssue, repoRoot, identity.worktreePath, candidateSha, "Rerishabh/NightGate",
    fakeGit("e".repeat(40)),
  );
  assert.equal(result.status, "matches");
  assert.equal(result.remoteSha, candidateSha);
  assert.equal(stale.status, "mismatch");
  assert.ok(calls.some((args) =>
    args[0] === "ls-remote" &&
    args[3] === "refs/heads/" + identity.branch,
  ));
});

test("independent local tests capture result, timing, stdout, and stderr", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "nightgate-local-tests-"));
  const targetAppPath = path.join(directory, "target-app");
  await mkdir(targetAppPath, { recursive: true });
  await writeFile(path.join(targetAppPath, "package.json"), JSON.stringify({
    name: "nightgate-local-test-fixture",
    private: true,
    scripts: {
      test: "node -e \"console.log('test stdout'); console.error('test stderr')\"",
    },
  }), "utf8");
  try {
    const npmCli = npmCliPath();
    assert.ok(path.isAbsolute(npmCli), "npm CLI path must be absolute");
    const result = await runIndependentLocalTests(directory, { npmCli });
    assert.equal(result.testsPassed, true);
    assert.equal(result.exitCode, 0);
    assert.ok(result.durationMs >= 0);
    assert.match(result.stdout, /test stdout/);
    assert.match(result.stderr, /test stderr/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("independent local tests fail on non-zero exit and terminate timed-out processes", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "nightgate-test-timeout-"));
  const targetAppPath = path.join(directory, "target-app");
  await mkdir(targetAppPath, { recursive: true });
  const npmCli = npmCliPath();
  assert.ok(path.isAbsolute(npmCli), "npm CLI path must be absolute");
  try {
    await writeFile(path.join(targetAppPath, "package.json"), JSON.stringify({
      name: "nightgate-local-test-failure",
      private: true,
      scripts: { test: "node -e \"process.exit(7)\"" },
    }), "utf8");
    const failed = await runIndependentLocalTests(directory, { npmCli });
    assert.equal(failed.testsPassed, false);
    assert.equal(failed.exitCode, 7);

    await writeFile(path.join(targetAppPath, "package.json"), JSON.stringify({
      name: "nightgate-local-test-timeout",
      private: true,
      scripts: { test: "node -e \"setInterval(() => {}, 1000)\"" },
    }), "utf8");
    const timedOut = await runIndependentLocalTests(directory, { npmCli, timeoutMs: 250 });
    assert.equal(timedOut.testsPassed, false);
    assert.match(timedOut.failureReason ?? "", /timeout/i);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("porcelain parser retains both sides of a rename", () => {
  const changes = parsePorcelainStatus("R  target-app/src/new.ts\0target-app/src/old.ts\0");
  assert.deepEqual(changes, [{
    kind: "renamed",
    code: "R ",
    paths: ["target-app/src/new.ts", "target-app/src/old.ts"],
  }]);
});

test("process-tree termination awaits a child exit", async () => {
  const child = spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000)"],
    {
      detached: process.platform !== "win32",
      shell: false,
      stdio: "ignore",
      windowsHide: true,
    },
  );
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", () => resolve());
      child.once("error", reject);
    });
    await terminateProcessTree(child, 250);
    assert.ok(child.exitCode !== null || child.signalCode !== null);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      await terminateProcessTree(child, 250).catch(() => {
        child.kill("SIGKILL");
      });
    }
  }
});

test("resolveGitExecutable accepts a valid absolute GIT_BIN override and rejects invalid ones", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "nightgate-git-bin-"));
  const fakeGit = path.join(directory, process.platform === "win32" ? "git.exe" : "git");
  await writeFile(fakeGit, "", { mode: 0o755 });
  try {
    assert.equal(resolveGitExecutable({ env: { GIT_BIN: fakeGit } }), fakeGit);
    assert.throws(
      () => resolveGitExecutable({ env: { GIT_BIN: "git" } }),
      /GIT_BIN must be set to an absolute path/,
    );
    assert.throws(
      () => resolveGitExecutable({ env: { GIT_BIN: path.join(directory, "missing-git") } }),
      /GIT_BIN must be set to an absolute path/,
    );
    assert.throws(
      () => resolveGitExecutable({ env: { GIT_BIN: directory } }),
      /GIT_BIN must be set to an absolute path/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("resolveGitExecutable fails closed when no standard Git installation is found", () => {
  assert.throws(
    () => resolveGitExecutable({ env: {}, candidates: [] }),
    /Unable to locate Git in standard installation directories/,
  );
});
