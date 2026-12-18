import { execFile, spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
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

export async function runGit(args: string[], cwd?: string): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    windowsHide: true,
  });
  return stdout.trim();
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
): Promise<IsolatedWorktree> {
  await assertCleanWorkingTree(repoRoot);
  await mkdir(worktreesRoot, { recursive: true });

  const startingCommitSha = await runGit(["rev-parse", "HEAD"], repoRoot);
  const shortKey = issue.key.slice(0, 10).toLowerCase();
  const branch = `nightgate/fix-${shortKey}`;
  const worktreePath = path.join(worktreesRoot, shortKey);

  // Use `git worktree add -b` so existing branches are never silently reset
  await runGit(
    ["worktree", "add", "-b", branch, worktreePath, startingCommitSha],
    repoRoot
  );

  return { branch, worktreePath, startingCommitSha };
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

function killProcessTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot || "C:\\Windows";
    const taskkillBin = path.join(systemRoot, "System32", "taskkill.exe");

    execFile(taskkillBin, ["/pid", String(pid), "/T", "/F"], {
      windowsHide: true,
    });
  } else {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Process may have already exited
    }
  }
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
    return {
      sessionId: `dry-run-${Date.now()}`,
      status: "completed",
      exitCode: 0,
      finalText: `[DRY RUN] Would run: tirion ${args.join(" ")} (cwd: ${worktreePath}, timeout: ${timeoutMs}ms)`,
      model: options.model,
      inputTokens: null,
      outputTokens: null,
    };
  }

  return await new Promise<TirionRunReceipt>((resolve) => {
    let settled = false;
    let timedOut = false;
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
    });

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killProcessTree(child.pid);
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk.toString("utf8")));

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        sessionId: `tirion-error-${Date.now()}`,
        status: "failed",
        exitCode: 1,
        finalText: err.message,
        model: options.model,
        inputTokens: null,
        outputTokens: null,
      });
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = stdoutChunks.join("").trim();
      const stderr = stderrChunks.join("").trim();
      if (timedOut) {
        resolve({
          sessionId: `tirion-timeout-${Date.now()}`,
          status: "failed",
          exitCode: 124,
          finalText: `Tirion timed out after ${timeoutMs}ms`,
          model: options.model,
          inputTokens: null,
          outputTokens: null,
        });
        return;
      }
      const exitCode = typeof code === "number" ? code : 1;
      resolve({
        sessionId: `tirion-${Date.now()}`,
        status: exitCode === 0 ? "completed" : "failed",
        exitCode,
        finalText: (stdout || stderr).trim(),
        model: options.model,
        inputTokens: null,
        outputTokens: null,
      });
    });

    child.stdin.write(prompt);
    child.stdin.end();
  });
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
