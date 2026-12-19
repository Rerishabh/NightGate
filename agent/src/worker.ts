import { createHash } from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { DebtIssue, TirionRunReceipt } from "./types.ts";

const execFileAsync = promisify(execFile);

export interface WorkerOptions {
  model: string;
  dryRun: boolean;
  timeoutMs?: number;
}

export interface IsolatedWorktree {
  branch: string;
  worktreePath: string;
  startingCommitSha: string;
}

export type WorktreeRecoveryStatus =
  | "none"
  | "created"
  | "existing_clean"
  | "existing_dirty"
  | "existing_commits"
  | "branch_without_worktree"
  | "invalid_metadata";

export interface WorktreeRecoveryResult {
  readonly status: WorktreeRecoveryStatus;
  readonly safeToContinue: boolean;
  readonly branch: string;
  readonly worktreePath: string;
  readonly startingCommitSha: string | null;
  readonly changedPaths: readonly string[];
  readonly commitCount: number;
  readonly reason: string;
}

export type ChangedPathKind =
  | "modified"
  | "added"
  | "deleted"
  | "renamed"
  | "copied"
  | "untracked"
  | "type_changed"
  | "unknown";

export interface ChangedPathRecord {
  readonly kind: ChangedPathKind;
  readonly code: string;
  readonly paths: readonly string[];
}

export interface ChangedFileScopeResult {
  readonly passed: boolean;
  readonly expectedPath: string | null;
  readonly changedPaths: readonly string[];
  readonly unexpectedPaths: readonly string[];
  readonly changes: readonly ChangedPathRecord[];
  readonly reason: string;
}

export interface LocalTestExecutionResult {
  readonly testsPassed: boolean;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly testSummary: string;
  readonly failureReason?: string;
}

export interface CandidateCommitResult {
  readonly candidateCreated: boolean;
  readonly candidateCommitSha: string | null;
  readonly candidateBranch: string;
  readonly reason: string;
}

export interface CandidateBranchPushResult {
  readonly pushed: boolean;
  readonly branch: string;
  readonly commitSha: string;
  readonly reason: string;
}

export type GitCommandRunner = (args: string[], cwd?: string) => Promise<string>;

const WINDOWS_GIT_CANDIDATES = [
  "C:\\Program Files\\Git\\cmd\\git.exe",
  "C:\\Program Files\\Git\\bin\\git.exe",
  "C:\\Program Files (x86)\\Git\\cmd\\git.exe",
] as const;

const POSIX_GIT_CANDIDATES = [
  "/usr/bin/git",
  "/usr/local/bin/git",
  "/opt/homebrew/bin/git",
  "/bin/git",
] as const;

export interface ResolveGitOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly candidates?: readonly string[];
}

let cachedFallbackGitExecutable: string | undefined;

function isExecutableFile(candidate: string, platform: NodeJS.Platform): boolean {
  if (!path.isAbsolute(candidate)) {
    return false;
  }
  try {
    if (!statSync(candidate).isFile()) {
      return false;
    }
    if (platform !== "win32") {
      accessSync(candidate, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export function resolveGitExecutable(options: ResolveGitOptions = {}): string {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;

  // Trust assumption: an operator setting GIT_BIN is responsible for pointing it to a
  // trusted, non-user-writable Git executable; NightGate never falls back to PATH.
  const override = env.GIT_BIN?.trim();
  if (override !== undefined && override.length > 0) {
    if (!isExecutableFile(override, platform)) {
      throw new Error(
        "GIT_BIN must be set to an absolute path to an existing, executable Git binary.",
      );
    }
    return override;
  }

  const useCache = options.candidates === undefined && options.platform === undefined;
  if (useCache && cachedFallbackGitExecutable !== undefined) {
    return cachedFallbackGitExecutable;
  }

  const candidates =
    options.candidates ?? (platform === "win32" ? WINDOWS_GIT_CANDIDATES : POSIX_GIT_CANDIDATES);
  for (const candidate of candidates) {
    if (isExecutableFile(candidate, platform)) {
      if (useCache) {
        cachedFallbackGitExecutable = candidate;
      }
      return candidate;
    }
  }

  throw new Error(
    "Unable to locate Git in standard installation directories. Set GIT_BIN to an absolute Git executable path.",
  );
}

export async function runGit(args: string[], cwd?: string): Promise<string> {
  const gitBin = resolveGitExecutable();
  const { stdout } = await execFileAsync(gitBin, args, {
    cwd,
    windowsHide: true,
    shell: false,
  });
  return stdout.trim();
}

export function tirionChildEnvironment(
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const childEnvironment = { ...source };
  delete childEnvironment.GITHUB_TOKEN;
  delete childEnvironment.SONAR_TOKEN;
  return childEnvironment;
}

export async function assertCleanWorkingTree(repoRoot: string): Promise<void> {
  const status = await runGit(["status", "--porcelain"], repoRoot);
  if (status.length > 0) {
    throw new Error(
      `Refusing to create worktree: main working tree has uncommitted changes:\n${status}`
    );
  }
}

export async function createIssueWorktree(
  issue: DebtIssue,
  repoRoot: string,
  worktreesRoot: string = path.join(repoRoot, ".nightgate", "worktrees")
): Promise<WorktreeRecoveryResult> {
  const existing = await inspectIssueWorktree(issue, repoRoot, worktreesRoot);
  if (existing.status !== "none") return existing;

  await assertCleanWorkingTree(repoRoot);
  await mkdir(worktreesRoot, { recursive: true });
  const startingCommitSha = await runGit(["rev-parse", "HEAD"], repoRoot);
  try {
    await runGit(
      ["worktree", "add", "-b", existing.branch, existing.worktreePath, startingCommitSha],
      repoRoot,
    );
    return {
      ...existing,
      status: "created",
      safeToContinue: true,
      startingCommitSha,
      reason: "Created a new isolated worktree from the current repository commit.",
    };
  } catch {
    const raced = await inspectIssueWorktree(issue, repoRoot, worktreesRoot);
    if (raced.status !== "none") return raced;
    return {
      ...existing,
      status: "invalid_metadata",
      safeToContinue: false,
      reason: "Worktree creation failed and no consistent existing worktree could be recovered.",
    };
  }
}

export function issueWorktreeIdentity(
  issueKey: string,
  worktreesRoot: string,
): { branch: string; worktreePath: string } {
  const slug = issueKey.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || "issue";
  const digest = createHash("sha256").update(issueKey, "utf8").digest("hex");
  return {
    branch: `nightgate/fix-${slug}-${digest}`,
    worktreePath: path.join(worktreesRoot, `ng-${slug}-${digest}`),
  };
}

interface GitWorktreeEntry {
  readonly path: string;
  readonly head: string | null;
  readonly branch: string | null;
}

function parseWorktreeList(output: string): GitWorktreeEntry[] {
  return output.split(/\r?\n\r?\n/).filter(Boolean).map((block) => {
    const lines = block.split(/\r?\n/);
    const worktreePath = lines.find((line) => line.startsWith("worktree "))?.slice(9);
    const head = lines.find((line) => line.startsWith("HEAD "))?.slice(5);
    const branchRef = lines.find((line) => line.startsWith("branch "))?.slice(7);
    return {
      path: worktreePath ?? "",
      head: head ?? null,
      branch: branchRef?.replace(/^refs\/heads\//, "") ?? null,
    };
  });
}

async function localBranchExists(repoRoot: string, branch: string): Promise<boolean> {
  try {
    await runGit(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], repoRoot);
    return true;
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === 1) {
      return false;
    }
    throw error;
  }
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function inspectIssueWorktree(
  issue: DebtIssue,
  repoRoot: string,
  worktreesRoot: string = path.join(repoRoot, ".nightgate", "worktrees"),
): Promise<WorktreeRecoveryResult> {
  const identity = issueWorktreeIdentity(issue.key, worktreesRoot);
  const base = {
    ...identity,
    startingCommitSha: null,
    changedPaths: [] as string[],
    commitCount: 0,
  };
  const entries = parseWorktreeList(await runGit(["worktree", "list", "--porcelain"], repoRoot));
  const expectedPath = path.resolve(identity.worktreePath);
  const samePath = (candidate: string) =>
    path.resolve(candidate).toLowerCase() === expectedPath.toLowerCase();
  const atExpectedPath = entries.find((entry) => samePath(entry.path));
  const branchEntries = entries.filter((entry) => entry.branch === identity.branch);
  const branchExists = await localBranchExists(repoRoot, identity.branch);
  const directoryExists = await pathExists(identity.worktreePath);

  if (atExpectedPath !== undefined) {
    if (
      atExpectedPath.branch !== identity.branch ||
      branchEntries.length !== 1 ||
      !branchExists ||
      !directoryExists ||
      atExpectedPath.head === null
    ) {
      return {
        ...base,
        status: "invalid_metadata",
        safeToContinue: false,
        startingCommitSha: atExpectedPath.head,
        reason: "The registered worktree path, branch, filesystem entry, and Git metadata are inconsistent.",
      };
    }
    const changedPaths = await listChangedPaths(identity.worktreePath);
    let commitCount = 0;
    const repositoryHead = await runGit(["rev-parse", "HEAD"], repoRoot);
    try {
      commitCount = Number(await runGit(
        ["rev-list", "--count", `${repositoryHead}..${atExpectedPath.head}`],
        repoRoot,
      ));
    } catch {
      return {
        ...base,
        status: "invalid_metadata",
        safeToContinue: false,
        startingCommitSha: atExpectedPath.head,
        changedPaths,
        reason: "Could not determine whether the existing worktree contains additional commits.",
      };
    }
    if (changedPaths.length > 0) {
      return {
        ...base,
        status: "existing_dirty",
        safeToContinue: false,
        startingCommitSha: atExpectedPath.head,
        changedPaths,
        commitCount,
        reason: "Existing worktree has uncommitted changes; preserved for manual reconciliation.",
      };
    }
    if (commitCount > 0) {
      return {
        ...base,
        status: "existing_commits",
        safeToContinue: false,
        startingCommitSha: atExpectedPath.head,
        commitCount,
        reason: "Existing worktree contains commits not present on the repository HEAD; preserved for reconciliation.",
      };
    }
    if (atExpectedPath.head !== repositoryHead) {
      return {
        ...base,
        status: "invalid_metadata",
        safeToContinue: false,
        startingCommitSha: atExpectedPath.head,
        reason: "Existing clean worktree is based on a different repository HEAD; preserved for reconciliation.",
      };
    }
    return {
      ...base,
      status: "existing_clean",
      safeToContinue: true,
      startingCommitSha: atExpectedPath.head,
      reason: "Existing registered worktree is clean and has no additional commits.",
    };
  }

  if (branchEntries.length > 0) {
    return {
      ...base,
      status: "invalid_metadata",
      safeToContinue: false,
      reason: "The expected branch is registered to a different worktree path.",
    };
  }
  if (branchExists) {
    return {
      ...base,
      status: "branch_without_worktree",
      safeToContinue: false,
      reason: "The expected branch exists without an associated registered worktree.",
    };
  }
  if (directoryExists) {
    return {
      ...base,
      status: "invalid_metadata",
      safeToContinue: false,
      reason: "The expected worktree directory exists but is not registered with Git.",
    };
  }
  return {
    ...base,
    status: "none",
    safeToContinue: true,
    reason: "No worktree or branch exists for this issue.",
  };
}

export async function removeIssueWorktree(
  worktreePath: string,
  repoRoot: string
): Promise<void> {
  // Non-destructive: Git refuses to remove a worktree with uncommitted changes
  await runGit(["worktree", "remove", worktreePath], repoRoot);
}

function buildPatchPrompt(issue: DebtIssue): string {
  const filePath = issue.component.includes(":")
    ? issue.component.split(":").slice(1).join(":")
    : issue.component;

  return [
    `Fix the following SonarQube issue with a minimal, scoped change.`,
    `Do NOT modify unrelated code or weaken tests.`,
    ``,
    `- Rule: ${issue.rule}`,
    `- Severity: ${issue.severity}`,
    `- File: ${filePath}`,
    `- Line: ${issue.line ?? "unknown"}`,
    `- Message: ${issue.message}`,
    ``,
    `Apply the fix directly to ${filePath} and keep existing behavior intact.`,
    `Do NOT run linters, builds, or tests; the worker handles verification.`,
  ].join("\n");
}

function childHasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (childHasExited(child)) return Promise.resolve(true);
  return new Promise((resolve) => {
    let finished = false;
    const finish = (exited: boolean) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      child.removeListener("exit", onExit);
      child.removeListener("close", onClose);
      resolve(exited);
    };
    const onExit = () => finish(true);
    const onClose = () => finish(true);
    const timer = setTimeout(() => finish(childHasExited(child)), timeoutMs);
    child.once("exit", onExit);
    child.once("close", onClose);
    if (childHasExited(child)) finish(true);
  });
}

export async function terminateProcessTree(
  child: ChildProcess,
  gracePeriodMs = 1_000,
): Promise<void> {
  const pid = child.pid;
  if (pid === undefined || childHasExited(child)) return;

  if (process.platform === "win32") {
    const taskkillPath = path.resolve(
      process.env.SystemRoot || "C:\\Windows",
      "System32",
      "taskkill.exe",
    );
    try {
      await execFileAsync(taskkillPath, ["/pid", String(pid), "/T", "/F"], {
        windowsHide: true,
        shell: false,
        timeout: 10_000,
      });
    } catch {
      if (await waitForChildExit(child, 250)) return;
      try {
        child.kill("SIGKILL");
      } catch {
        if (await waitForChildExit(child, 250)) return;
        throw new Error("taskkill failed and the Tirion process could not be signaled.");
      }
    }
    if (await waitForChildExit(child, 5_000)) return;
    throw new Error("Tirion did not exit after taskkill terminated its process tree.");
  }

  const signalGroup = (signal: NodeJS.Signals) => {
    try {
      process.kill(-pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  };
  signalGroup("SIGTERM");
  if (await waitForChildExit(child, gracePeriodMs)) return;
  signalGroup("SIGKILL");
  if (await waitForChildExit(child, 5_000)) return;
  throw new Error("Tirion did not exit after SIGTERM and SIGKILL.");
}

export interface TirionReceiptParseInput {
  readonly stdout: string;
  readonly exitCode: number;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly stderr: string;
}

function redactSecrets(text: string): string {
  let result = text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|sk-[A-Za-z0-9]{12,})\b/g, "[REDACTED]")
    .replace(/\b(?:SONAR_TOKEN|TIRION_[A-Z0-9_]*(?:TOKEN|KEY)|API[_-]?KEY|ACCESS[_-]?TOKEN|PASSWORD|SECRET)\s*[:=]\s*[^\s,;]+/gi, "[REDACTED]");
  for (const [name, value] of Object.entries(process.env)) {
    if (value && value.length >= 8 && /TOKEN|SECRET|PASSWORD|API.?KEY|PRIVATE.?KEY/i.test(name)) {
      result = result.split(value).join("[REDACTED]");
    }
  }
  return result;
}

export function sanitizeDiagnosticText(text: string, limit = 64_000): string {
  return redactSecrets(text).slice(-limit);
}

export interface LocalTestOptions {
  readonly npmCli?: string;
  readonly timeoutMs?: number;
}

export async function runIndependentLocalTests(
  worktreePath: string,
  options: LocalTestOptions = {},
): Promise<LocalTestExecutionResult> {
  const npmCli = options.npmCli ?? process.env.npm_execpath;
  if (npmCli === undefined || !path.isAbsolute(npmCli)) {
    throw new Error("Run NightGate through npm so an absolute npm CLI path is available.");
  }

  const targetAppPath = path.join(worktreePath, "target-app");
  const timeoutMs = options.timeoutMs ?? 120_000;
  const started = Date.now();
  const startedAt = new Date(started).toISOString();
  const maxOutputLength = 64_000;

  return await new Promise<LocalTestExecutionResult>((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let spawnError: string | undefined;
    let terminationError: string | undefined;
    let terminationPromise: Promise<void> | undefined;
    let stdout = "";
    let stderr = "";

    const child = spawn(
      process.execPath,
      [npmCli, "--prefix", targetAppPath, "test"],
      {
        cwd: targetAppPath,
        shell: false,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      terminationPromise = terminateProcessTree(child).catch(async (error: unknown) => {
        terminationError = error instanceof Error ? error.message : "Process termination failed.";
        try {
          child.kill("SIGKILL");
        } catch {
          if (await waitForChildExit(child, 250)) return;
        }
        if (!(await waitForChildExit(child, 1_000)) && !settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error("Timed-out local test process could not be terminated."));
        }
      });
    }, timeoutMs);

    const finish = async (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (terminationPromise !== undefined) await terminationPromise;
      const finished = Date.now();
      const sanitizedStdout = sanitizeDiagnosticText(stdout);
      const sanitizedStderr = sanitizeDiagnosticText(stderr);
      const exitCode = typeof code === "number" ? code : null;
      const failureReason = timedOut
        ? `Local tests exceeded the ${timeoutMs}ms timeout.`
        : spawnError !== undefined
          ? `Unable to start local tests: ${sanitizeDiagnosticText(spawnError, 2_000)}`
          : terminationError ??
            (exitCode !== 0
              ? `Local tests exited with code ${exitCode ?? "unknown"}${signal === null ? "" : ` and signal ${signal}`}.`
              : undefined);
      const testsPassed = exitCode === 0 && !timedOut && failureReason === undefined;
      const testSummary = [
        `exitCode=${exitCode ?? "unknown"}${signal === null ? "" : ` signal=${signal}`}`,
        `durationMs=${finished - started}`,
        sanitizedStdout.length === 0 ? "" : `stdout:\n${sanitizedStdout}`,
        sanitizedStderr.length === 0 ? "" : `stderr:\n${sanitizedStderr}`,
      ].filter(Boolean).join("\n");
      resolve({
        testsPassed,
        startedAt,
        finishedAt: new Date(finished).toISOString(),
        durationMs: finished - started,
        exitCode,
        signal,
        stdout: sanitizedStdout,
        stderr: sanitizedStderr,
        testSummary,
        ...(failureReason === undefined ? {} : { failureReason }),
      });
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = `${stdout}${chunk.toString("utf8")}`.slice(-maxOutputLength);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString("utf8")}`.slice(-maxOutputLength);
    });
    child.once("error", (error) => {
      spawnError = error instanceof Error ? error.message : "Unable to start local tests.";
      void finish(null, null);
    });
    child.once("close", (code, signal) => {
      void finish(code, signal);
    });
  });
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function tokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function parseResultJson(stdout: string): Record<string, unknown> | null {
  if (stdout.trim().length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(stdout);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

export function parseTirionResultJson(input: TirionReceiptParseInput): TirionRunReceipt {
  const parsed = parseResultJson(input.stdout);
  const outcome = parsed?.outcome;
  const usage = parsed?.usage;
  const turnUsage = usage !== null && typeof usage === "object" && !Array.isArray(usage)
    ? (usage as Record<string, unknown>).turn
    : undefined;
  const turn = turnUsage !== null && typeof turnUsage === "object" && !Array.isArray(turnUsage)
    ? turnUsage as Record<string, unknown>
    : null;
  const outcomeObject = outcome !== null && typeof outcome === "object" && !Array.isArray(outcome)
    ? outcome as Record<string, unknown>
    : null;
  const sessionId = nonEmptyString(parsed?.session_id);
  const structuredStatus = nonEmptyString(outcomeObject?.status);
  const exitClassification = nonEmptyString(parsed?.exit_classification);
  const model = nonEmptyString(parsed?.effective_model) ?? nonEmptyString(parsed?.configured_model);
  const finalText = typeof parsed?.final_text === "string" ? redactSecrets(parsed.final_text) : "";
  const stopReason = nonEmptyString(parsed?.stop_reason);
  const inputTokens = tokenCount(turn?.input_tokens);
  const outputTokens = tokenCount(turn?.output_tokens);
  const structuredExitCode = parsed?.exit_code;
  const turnIds = parsed?.turn_ids;
  const schemaValid =
    parsed?.schema_version === 1 &&
    sessionId !== null &&
    structuredStatus !== null &&
    typeof structuredExitCode === "number" &&
    Number.isSafeInteger(structuredExitCode) &&
    exitClassification !== null &&
    model !== null &&
    typeof parsed?.final_text === "string" &&
    stopReason !== null &&
    Array.isArray(turnIds) &&
    turnIds.length > 0 &&
    turnIds.every((id) => typeof id === "string" && id.length > 0) &&
    inputTokens !== null &&
    outputTokens !== null;
  const completed =
    schemaValid &&
    input.exitCode === 0 &&
    structuredExitCode === 0 &&
    structuredStatus === "completed" &&
    exitClassification === "success";
  let failureReason: string | undefined;
  if (parsed === null) {
    failureReason = input.stdout.trim().length === 0
      ? "Tirion produced no result-json output."
      : "Tirion result-json output was malformed or was not a JSON object.";
  } else if (!schemaValid) {
    failureReason = "Tirion result-json was incomplete or did not match the captured schema.";
  } else if (input.exitCode !== 0) {
    failureReason = `Tirion process exited with code ${input.exitCode}.`;
  } else if (structuredStatus !== "completed") {
    failureReason = `Tirion structured status was '${structuredStatus}', not 'completed'.`;
  } else if (structuredExitCode !== 0 || exitClassification !== "success") {
    failureReason = "Tirion structured exit classification did not report success.";
  }

  return {
    valid: schemaValid,
    sessionId,
    status: completed ? "completed" : "failed",
    structuredStatus,
    exitClassification,
    exitCode: input.exitCode,
    finalText,
    model,
    inputTokens,
    outputTokens,
    stopReason,
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    stderr: redactSecrets(input.stderr).slice(0, 8_000),
    ...(failureReason === undefined ? {} : { failureReason }),
  };
}

export function tirionReceiptAllowsProgress(receipt: TirionRunReceipt): boolean {
  return receipt.valid &&
    receipt.status === "completed" &&
    receipt.structuredStatus === "completed" &&
    receipt.exitCode === 0;
}

export async function runTirionInWorktree(
  issue: DebtIssue,
  worktreePath: string,
  options: WorkerOptions
): Promise<TirionRunReceipt> {
  const prompt = buildPatchPrompt(issue);
  const timeoutMs = options.timeoutMs ?? 120_000;
  const args = [
    "--prompt", "-",
    "--build-base-model", options.model,
    "--format", "result-json",
    "--in-process",
    "--ephemeral",
    "--max-model-requests", "5",
  ];

  if (options.dryRun) {
    const timestamp = new Date().toISOString();
    return {
      valid: true,
      sessionId: `dry-run-${Date.now()}`,
      status: "completed",
      structuredStatus: "completed",
      exitClassification: "success",
      exitCode: 0,
      finalText: `[DRY RUN] Would run: tirion ${args.join(" ")} (cwd: ${worktreePath}, timeout: ${timeoutMs}ms)`,
      model: options.model,
      inputTokens: null,
      outputTokens: null,
      stopReason: "dry_run",
      startedAt: timestamp,
      finishedAt: timestamp,
      stderr: "",
    };
  }

  return await new Promise<TirionRunReceipt>((resolve) => {
    let settled = false;
    let timedOut = false;
    let spawnErrorCode: string | undefined;
    let terminationError: string | undefined;
    let terminationPromise: Promise<void> | undefined;
    const startedAt = new Date().toISOString();
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];

    const tirionBin = process.env.TIRION_BIN?.trim();

    if (!tirionBin || !path.isAbsolute(tirionBin)) {
      throw new Error(
        "TIRION_BIN must be set to an absolute path to the Tirion executable."
      );
    }
    const child = spawn(tirionBin, args, {
      cwd: worktreePath,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      env: tirionChildEnvironment(),
    });

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      terminationPromise = terminateProcessTree(child).catch((error: unknown) => {
        terminationError = error instanceof Error ? error.message : "Process termination failed.";
      });
    }, timeoutMs);

    const finish = async (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (terminationPromise !== undefined) await terminationPromise;
      const stdout = stdoutChunks.join("");
      const stderr = stderrChunks.join("").trim();
      const exitCode = timedOut ? 124 : typeof code === "number" ? code : 1;
      const receipt = parseTirionResultJson({
        stdout,
        exitCode,
        startedAt,
        finishedAt: new Date().toISOString(),
        stderr,
      });
      resolve({
        ...receipt,
        ...(timedOut
          ? {
              status: "failed" as const,
              failureReason: `Tirion timed out after ${timeoutMs}ms.`,
            }
          : {}),
        ...(spawnErrorCode === undefined
          ? {}
          : {
              status: "failed" as const,
              failureReason: `Unable to start Tirion (process error ${spawnErrorCode}).`,
            }),
        ...(terminationError === undefined
          ? {}
          : {
              status: "failed" as const,
              failureReason: `${timedOut ? `Tirion timed out after ${timeoutMs}ms; ` : ""}${terminationError}`,
            }),
      });
    };

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk.toString("utf8")));

    child.once("error", (err) => {
      spawnErrorCode = "code" in err && typeof err.code === "string" ? err.code : "UNKNOWN";
      void finish(null);
    });

    child.once("close", (code) => {
      void finish(code);
    });

    child.stdin?.write(prompt);
    child.stdin?.end();
  });
}

function changedPathKind(code: string): ChangedPathKind {
  if (code === "??") return "untracked";
  if (code.includes("R")) return "renamed";
  if (code.includes("C")) return "copied";
  if (code.includes("D")) return "deleted";
  if (code.includes("A")) return "added";
  if (code.includes("T")) return "type_changed";
  if (code.trim().length > 0) return "modified";
  return "unknown";
}

export function parsePorcelainStatus(status: string): ChangedPathRecord[] {
  const tokens = status.split("\0").filter((token) => token.length > 0);
  const changes: ChangedPathRecord[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const record = tokens[index];
    if (record.length < 4) continue;
    const code = record.slice(0, 2);
    const paths = [record.slice(3)];
    if (code.includes("R") || code.includes("C")) {
      const relatedPath = tokens[index + 1];
      if (relatedPath !== undefined) {
        paths.push(relatedPath);
        index += 1;
      }
    }
    changes.push({ kind: changedPathKind(code), code, paths });
  }
  return changes;
}

async function rawPorcelainStatus(cwd: string): Promise<string> {
  const gitBin = resolveGitExecutable();
  return await new Promise((resolve, reject) => {
    const child = spawn(
      gitBin,
      ["status", "--porcelain", "--untracked-files=all", "--renames", "-z"],
      { cwd, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
    );
    const chunks: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.once("error", () => reject(new Error("Unable to read Git worktree status.")));
    child.once("close", (code) => {
      if (code !== 0) {
        reject(new Error("Git worktree status command failed."));
        return;
      }
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
  });
}

async function listChangedPaths(worktreePath: string): Promise<string[]> {
  const changes = parsePorcelainStatus(await rawPorcelainStatus(worktreePath));
  return [...new Set(changes.flatMap((change) => change.paths))];
}

function expectedComponentPath(issue: DebtIssue): string | null {
  const separator = issue.component.indexOf(":");
  const rawPath = (separator >= 0 ? issue.component.slice(separator + 1) : issue.component)
    .replace(/\\/g, "/");
  const segments = rawPath.split("/");
  if (
    rawPath.length === 0 ||
    rawPath.startsWith("/") ||
    /^[A-Za-z]:\//.test(rawPath) ||
    path.posix.isAbsolute(rawPath) ||
    segments.some((segment) => segment === ".." || segment === ".") ||
    !rawPath.startsWith("target-app/src/")
  ) {
    return null;
  }
  return path.posix.normalize(rawPath);
}

export async function validateChangedFileScope(
  issue: DebtIssue,
  worktreePath: string,
): Promise<ChangedFileScopeResult> {
  const expectedPath = expectedComponentPath(issue);
  const changes = await parsePorcelainStatus(await rawPorcelainStatus(worktreePath));
  const changedPaths = [...new Set(changes.flatMap((change) => change.paths))];
  if (expectedPath === null) {
    return {
      passed: false,
      expectedPath: null,
      changedPaths,
      unexpectedPaths: changedPaths,
      changes,
      reason: "Sonar issue component is not a safe target-app/src relative path.",
    };
  }
  if (changes.length === 0) {
    return {
      passed: false,
      expectedPath,
      changedPaths,
      unexpectedPaths: [],
      changes,
      reason: "Tirion completed without producing any worktree changes.",
    };
  }
  const unexpectedPaths = changedPaths.filter((changedPath) =>
    changedPath.replace(/\\/g, "/") !== expectedPath,
  );
  if (unexpectedPaths.length > 0) {
    return {
      passed: false,
      expectedPath,
      changedPaths,
      unexpectedPaths,
      changes,
      reason: `Worktree changes exceeded the issue component scope: ${unexpectedPaths.join(", ")}.`,
    };
  }
  return {
    passed: true,
    expectedPath,
    changedPaths,
    unexpectedPaths: [],
    changes,
    reason: "All changed paths match the Sonar issue component path.",
  };
}

export async function createCandidateCommit(
  issue: DebtIssue,
  repoRoot: string,
  worktreePath: string,
  startingCommitSha: string,
  worktreesRoot: string = path.join(repoRoot, ".nightgate", "worktrees"),
): Promise<CandidateCommitResult> {
  const identity = issueWorktreeIdentity(issue.key, worktreesRoot);
  const branch = identity.branch;
  const rejected = (reason: string): CandidateCommitResult => ({
    candidateCreated: false,
    candidateCommitSha: null,
    candidateBranch: branch,
    reason,
  });
  const normalizedPath = (value: string) => path.resolve(value).toLowerCase();
  if (
    normalizedPath(worktreePath) === normalizedPath(repoRoot) ||
    normalizedPath(worktreePath) !== normalizedPath(identity.worktreePath)
  ) {
    return rejected("Candidate path is not the expected isolated issue worktree.");
  }
  if (!/^[0-9a-f]{40,64}$/i.test(startingCommitSha)) {
    return rejected("Candidate starting commit is not a full Git commit SHA.");
  }
  const resolvedStartingSha = await runGit(
    ["rev-parse", "--verify", `${startingCommitSha}^{commit}`],
    repoRoot,
  );
  if (resolvedStartingSha !== startingCommitSha) {
    return rejected("Candidate starting commit does not resolve to the recorded Git commit.");
  }

  const entries = parseWorktreeList(await runGit(["worktree", "list", "--porcelain"], repoRoot));
  const registration = entries.find((entry) => normalizedPath(entry.path) === normalizedPath(worktreePath));
  if (registration?.branch !== branch || registration.path.length === 0) {
    return rejected("Candidate worktree is not registered to the expected issue branch.");
  }
  const actualRoot = await runGit(["rev-parse", "--show-toplevel"], worktreePath);
  const actualBranch = await runGit(["symbolic-ref", "--short", "HEAD"], worktreePath);
  if (
    normalizedPath(actualRoot) !== normalizedPath(repoRoot) &&
    normalizedPath(actualRoot) !== normalizedPath(path.resolve(worktreePath))
  ) {
    return rejected("Candidate worktree root metadata does not match the requested worktree.");
  }
  if (actualBranch !== branch) {
    return rejected("Candidate worktree is not checked out on its collision-resistant issue branch.");
  }

  const expectedPath = expectedComponentPath(issue);
  if (expectedPath === null) {
    return rejected("Sonar issue component is not a safe target-app/src relative path.");
  }
  const marker = `[nightgate:${issue.key}]`;
  const currentSha = await runGit(["rev-parse", "HEAD"], worktreePath);
  const priorSubject = await runGit(["log", "-1", "--format=%s"], worktreePath);
  if (priorSubject.includes(marker)) {
    const parentSha = await runGit(["rev-parse", "HEAD^"], worktreePath);
    const committedPaths = (await runGit(
      ["diff", "--name-only", `${startingCommitSha}..HEAD`],
      worktreePath,
    )).split(/\r?\n/).filter(Boolean).map((file) => file.replace(/\\/g, "/"));
    const remainingChanges = parsePorcelainStatus(await rawPorcelainStatus(worktreePath));
    if (
      parentSha !== startingCommitSha ||
      committedPaths.length !== 1 ||
      committedPaths[0] !== expectedPath ||
      remainingChanges.length > 0
    ) {
      return rejected("Existing candidate commit is inconsistent with the issue worktree evidence.");
    }
    return {
      candidateCreated: true,
      candidateCommitSha: currentSha,
      candidateBranch: branch,
      reason: "Reused the existing verified candidate commit without modifying the worktree.",
    };
  }

  if (currentSha !== startingCommitSha) {
    return rejected("Issue worktree HEAD changed before candidate commit creation.");
  }
  const scope = await validateChangedFileScope(issue, worktreePath);
  if (!scope.passed) return rejected(scope.reason);

  await runGit(["add", "--", expectedPath], worktreePath);
  const stagedPaths = (await runGit(
    ["diff", "--cached", "--name-only", "-z"],
    worktreePath,
  )).split("\0").filter(Boolean).map((file) => file.replace(/\\/g, "/"));
  if (stagedPaths.length !== 1 || stagedPaths[0] !== expectedPath) {
    return rejected("Staged candidate changes do not match the single triaged issue component.");
  }

  const safeKey = issue.key.replace(/[^A-Za-z0-9._-]/g, "-");
  await runGit(["commit", "-m", `fix: remediate ${safeKey} ${marker}`], worktreePath);
  const candidateCommitSha = await runGit(["rev-parse", "HEAD"], worktreePath);
  const parentSha = await runGit(["rev-parse", "HEAD^"], worktreePath);
  const committedPaths = (await runGit(
    ["diff", "--name-only", `${startingCommitSha}..HEAD`],
    worktreePath,
  )).split(/\r?\n/).filter(Boolean).map((file) => file.replace(/\\/g, "/"));
  const postCommitChanges = parsePorcelainStatus(await rawPorcelainStatus(worktreePath));
  if (
    parentSha !== startingCommitSha ||
    committedPaths.length !== 1 ||
    committedPaths[0] !== expectedPath ||
    postCommitChanges.length > 0
  ) {
    return rejected("Candidate commit contents or worktree state do not match the validated issue change.");
  }
  return {
    candidateCreated: true,
    candidateCommitSha,
    candidateBranch: branch,
    reason: "Created the candidate commit on the isolated issue worktree.",
  };
}

function normalizedRemoteRepository(remote: string): string | null {
  const value = remote.trim();
  const scpMatch = /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i.exec(value);
  if (scpMatch !== null) return `${scpMatch[1]}/${scpMatch[2]}`.toLowerCase();

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (
    url.hostname.toLowerCase() !== "github.com" ||
    !["https:", "http:", "ssh:"].includes(url.protocol)
  ) {
    return null;
  }
  const segments = url.pathname.replace(/^\/|\/$/g, "").split("/");
  if (segments.length !== 2) return null;
  const repository = segments[1].replace(/\.git$/i, "");
  return repository.length === 0 ? null : `${segments[0]}/${repository}`.toLowerCase();
}

export interface RemoteCandidateBranchInspection {
  readonly status: "matches" | "missing" | "mismatch" | "error";
  readonly remoteSha: string | null;
  readonly reason: string;
}

async function validateCandidatePushContext(
  issue: DebtIssue,
  repoRoot: string,
  worktreePath: string,
  candidateCommitSha: string,
  githubRepository: string,
  gitCommand: GitCommandRunner,
): Promise<{ branch: string; reason?: string }> {
  const identity = issueWorktreeIdentity(
    issue.key,
    path.join(repoRoot, ".nightgate", "worktrees"),
  );
  const branch = identity.branch;
  const reject = (reason: string) => ({ branch, reason });
  const samePath = (left: string, right: string) =>
    process.platform === "win32"
      ? path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase()
      : path.resolve(left) === path.resolve(right);

  if (
    branch === "main" ||
    branch === "master" ||
    !/^nightgate\/fix-.+-[a-f0-9]{64}$/i.test(branch)
  ) {
    return reject("Refusing to push a protected or unexpected branch.");
  }
  if (
    samePath(worktreePath, repoRoot) ||
    !samePath(worktreePath, identity.worktreePath)
  ) {
    return reject("Refusing to push outside the expected isolated issue worktree.");
  }
  if (!/^[0-9a-f]{40,64}$/i.test(candidateCommitSha)) {
    return reject("Candidate commit is not a full Git commit SHA.");
  }

  try {
    const entries = parseWorktreeList(
      await gitCommand(["worktree", "list", "--porcelain"], repoRoot),
    );
    const expectedPath = process.platform === "win32"
      ? path.resolve(worktreePath).toLowerCase()
      : path.resolve(worktreePath);
    const registration = entries.find((entry) => {
      const listedPath = process.platform === "win32"
        ? path.resolve(entry.path).toLowerCase()
        : path.resolve(entry.path);
      return listedPath === expectedPath;
    });
    if (registration?.branch !== branch) {
      return reject("Expected issue worktree is not registered to its remediation branch.");
    }

    const topLevel = await gitCommand(["rev-parse", "--show-toplevel"], worktreePath);
    if (!samePath(topLevel, worktreePath)) {
      return reject("Git worktree root does not match the isolated issue worktree.");
    }
    const checkedOutBranch = await gitCommand(["branch", "--show-current"], worktreePath);
    if (checkedOutBranch.length === 0) {
      return reject("Refusing to push from a detached HEAD.");
    }
    if (
      checkedOutBranch === "main" ||
      checkedOutBranch === "master" ||
      checkedOutBranch !== branch
    ) {
      return reject("Checked-out branch is not the expected remediation branch.");
    }
    const headSha = await gitCommand(["rev-parse", "HEAD"], worktreePath);
    if (headSha !== candidateCommitSha) {
      return reject("Isolated worktree HEAD does not match the candidate commit SHA.");
    }
    const status = await gitCommand(
      ["status", "--porcelain", "--untracked-files=all"],
      worktreePath,
    );
    if (status.length > 0) {
      return reject("Refusing to push a dirty candidate worktree.");
    }

    const fetchUrl = await gitCommand(["remote", "get-url", "origin"], worktreePath);
    const pushUrl = await gitCommand(
      ["remote", "get-url", "--push", "origin"],
      worktreePath,
    );
    const expectedRepository = githubRepository.toLowerCase();
    if (
      normalizedRemoteRepository(fetchUrl) !== expectedRepository ||
      normalizedRemoteRepository(pushUrl) !== expectedRepository
    ) {
      return reject("The origin fetch or push repository does not match GITHUB_REPOSITORY.");
    }
  } catch {
    return reject("Unable to verify isolated worktree or origin repository metadata.");
  }
  return { branch };
}

export async function inspectRemoteCandidateBranch(
  issue: DebtIssue,
  repoRoot: string,
  worktreePath: string,
  candidateCommitSha: string,
  githubRepository: string,
  gitCommand: GitCommandRunner = runGit,
): Promise<RemoteCandidateBranchInspection> {
  const validation = await validateCandidatePushContext(
    issue,
    repoRoot,
    worktreePath,
    candidateCommitSha,
    githubRepository,
    gitCommand,
  );
  if (validation.reason !== undefined) {
    return { status: "error", remoteSha: null, reason: validation.reason };
  }

  let output: string;
  try {
    output = await gitCommand(
      ["ls-remote", "--heads", "origin", `refs/heads/${validation.branch}`],
      worktreePath,
    );
  } catch {
    return {
      status: "error",
      remoteSha: null,
      reason: "Unable to inspect the exact remote remediation branch.",
    };
  }
  if (output.trim().length === 0) {
    return {
      status: "missing",
      remoteSha: null,
      reason: "The exact remediation branch is not present on the verified remote.",
    };
  }

  const lines = output.trim().split(/\r?\n/);
  if (lines.length !== 1) {
    return {
      status: "error",
      remoteSha: null,
      reason: "Remote branch inspection returned ambiguous results.",
    };
  }
  const [remoteSha, remoteRef] = lines[0].trim().split(/\s+/);
  if (
    remoteRef !== `refs/heads/${validation.branch}` ||
    !/^[0-9a-f]{40,64}$/i.test(remoteSha)
  ) {
    return {
      status: "error",
      remoteSha: null,
      reason: "Remote branch inspection returned invalid reference metadata.",
    };
  }
  if (remoteSha.toLowerCase() !== candidateCommitSha.toLowerCase()) {
    return {
      status: "mismatch",
      remoteSha,
      reason: "Remote remediation branch points to a different commit.",
    };
  }
  return {
    status: "matches",
    remoteSha,
    reason: "Remote remediation branch matches the candidate commit SHA.",
  };
}

export async function pushCandidateBranch(
  issue: DebtIssue,
  repoRoot: string,
  worktreePath: string,
  candidateCommitSha: string,
  githubRepository: string,
  gitCommand: GitCommandRunner = runGit,
): Promise<CandidateBranchPushResult> {
  const identity = issueWorktreeIdentity(issue.key, path.join(repoRoot, ".nightgate", "worktrees"));
  const branch = identity.branch;
  const reject = (reason: string): CandidateBranchPushResult => ({
    pushed: false,
    branch,
    commitSha: candidateCommitSha,
    reason,
  });
  const remote = await inspectRemoteCandidateBranch(
    issue,
    repoRoot,
    worktreePath,
    candidateCommitSha,
    githubRepository,
    gitCommand,
  );
  if (remote.status === "matches") {
    return reject("Remote candidate branch already matches the requested SHA; no push was needed.");
  }
  if (remote.status !== "missing") {
    return reject(remote.reason);
  }

  try {
    await gitCommand(
      ["push", "origin", `refs/heads/${branch}:refs/heads/${branch}`],
      worktreePath,
    );
  } catch {
    return reject("GitHub origin rejected the candidate branch push; no force push was attempted.");
  }
  return {
    pushed: true,
    branch,
    commitSha: candidateCommitSha,
    reason: "Pushed only the verified remediation branch using a non-force refspec.",
  };
}

export async function getWorktreeDiffSummary(worktreePath: string): Promise<{
  hasChanges: boolean;
  stat: string;
}> {
  const porcelain = await runGit(["status", "--porcelain"], worktreePath);
  if (!porcelain) {
    return { hasChanges: false, stat: "" };
  }
  const stat = await runGit(["diff", "--stat"], worktreePath);
  return { hasChanges: true, stat: stat || porcelain };
}
