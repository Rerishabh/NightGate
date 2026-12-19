import {
  SqliteWorkflowRunStore,
  createWorkflowCheckpointer,
  workflowRunApprovalRequests,
  WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY,
  type JsonObject,
  type WorkflowRunRecord,
} from "@future-agi/omega-core";
import { findOpenPullRequest, type GitHubConfig, type GitHubPullRequest } from "./github.ts";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  acquireSingleInstanceLock,
  createDryRunServices,
  createJsonlEventLogger,
  createNightgateWorkflow,
  createProductionServices,
  isTerminalWorkflowRecord,
  issueThreadId,
  runNightgateWorkflow,
  workflowData,
  writeExecutionLog,
} from "./nightgate.ts";
import { writeMorningReport } from "./report.ts";
import type { SonarConfig } from "./sonar.ts";
import { issueWorktreeIdentity, sanitizeDiagnosticText } from "./worker.ts";

export interface NightgateConfiguration extends SonarConfig {
  readonly tirionBin: string;
  readonly tirionModel: string;
  readonly dryRun: boolean;
  readonly maxIssues: number;
  readonly submitDraftPr: boolean;
  readonly githubToken?: string;
  readonly githubRepository?: string;
  readonly sonarPollTimeoutMs: number;
  readonly sonarPollIntervalMs: number;
}

export interface HumanApprovalRequest {
  readonly issueKey: string;
  readonly approved: boolean;
}

export interface EnduranceOptions {
  readonly enabled: boolean;
  readonly durationMs: number;
  readonly intervalMs: number;
}

export interface ParsedCliArgs {
  readonly approval?: HumanApprovalRequest;
  readonly endurance?: EnduranceOptions;
}

export interface PassSummary {
  readonly summaryRunId: string;
  readonly discoveredCount: number;
  readonly eligibleIssueCount: number;
  readonly processedCount: number;
  readonly skippedCount: number;
}

export interface EnduranceSessionSummary {
  readonly sessionId: string;
  readonly logPath: string;
  readonly stopReason: "deadline_reached" | "SIGINT" | "SIGTERM";
  readonly totalCycles: number;
  readonly completedCycles: number;
  readonly failedCycles: number;
  readonly totalDiscoveredCount: number;
  readonly totalProcessedCount: number;
  readonly totalSkippedCount: number;
}

const DEFAULT_ENDURANCE_DURATION_MS = 6 * 60 * 60 * 1000;
const DEFAULT_ENDURANCE_INTERVAL_MS = 5 * 60 * 1000;

export function validateEnvironment(
  env: Readonly<Record<string, string | undefined>>,
): NightgateConfiguration {
  const required = [
    "SONAR_HOST_URL",
    "SONAR_ORG",
    "SONAR_PROJECT_KEY",
    "SONAR_TOKEN",
    "TIRION_BIN",
    "TIRION_MODEL",
  ] as const;
  const missing = required.filter((name) => env[name] === undefined || env[name]?.trim() === "");
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
  }

  const hostUrl = env.SONAR_HOST_URL!.trim();
  let parsedHost: URL;
  try {
    parsedHost = new URL(hostUrl);
  } catch {
    throw new Error("SONAR_HOST_URL must be a valid absolute URL.");
  }
  if (parsedHost.protocol !== "https:" && parsedHost.protocol !== "http:") {
    throw new Error("SONAR_HOST_URL must use HTTP or HTTPS.");
  }

  const tirionBin = env.TIRION_BIN!.trim();
  if (!path.isAbsolute(tirionBin)) {
    throw new Error("TIRION_BIN must be an absolute path.");
  }

  const dryRunText = (env.NIGHTGATE_DRY_RUN ?? "false").trim().toLowerCase();
  if (dryRunText !== "true" && dryRunText !== "false") {
    throw new Error("NIGHTGATE_DRY_RUN must be either true or false.");
  }
  const maxIssuesText = env.NIGHTGATE_MAX_ISSUES_PER_RUN ?? "5";
  const maxIssues = Number(maxIssuesText);
  if (!Number.isSafeInteger(maxIssues) || maxIssues < 1) {
    throw new Error("NIGHTGATE_MAX_ISSUES_PER_RUN must be a positive integer.");
  }

  const submitDraftPrText = (env.NIGHTGATE_SUBMIT_DRAFT_PR ?? "false").trim().toLowerCase();
  if (submitDraftPrText !== "true" && submitDraftPrText !== "false") {
    throw new Error("NIGHTGATE_SUBMIT_DRAFT_PR must be either true or false.");
  }
  const submitDraftPr = submitDraftPrText === "true";
  const githubToken = env.GITHUB_TOKEN?.trim();
  const githubRepository = env.GITHUB_REPOSITORY?.trim();
  if (submitDraftPr && dryRunText !== "true") {
    const githubMissing = [
      ...(githubToken === undefined || githubToken.length === 0 ? ["GITHUB_TOKEN"] : []),
      ...(githubRepository === undefined || githubRepository.length === 0 ? ["GITHUB_REPOSITORY"] : []),
    ];
    if (githubMissing.length > 0) {
      throw new Error(`Missing required environment variables: ${githubMissing.join(", ")}`);
    }
  }
  if (
    githubRepository !== undefined &&
    githubRepository.length > 0 &&
    !/^[A-Za-z0-9](?:[A-Za-z0-9-]*)\/[A-Za-z0-9_.-]+$/.test(githubRepository)
  ) {
    throw new Error("GITHUB_REPOSITORY must use the owner/repository format.");
  }
  const sonarPollTimeoutMs = Number(env.NIGHTGATE_SONAR_PR_POLL_TIMEOUT_MS ?? "300000");
  if (!Number.isSafeInteger(sonarPollTimeoutMs) || sonarPollTimeoutMs < 1) {
    throw new Error("NIGHTGATE_SONAR_PR_POLL_TIMEOUT_MS must be a positive integer.");
  }
  const sonarPollIntervalMs = Number(env.NIGHTGATE_SONAR_PR_POLL_INTERVAL_MS ?? "10000");
  if (!Number.isSafeInteger(sonarPollIntervalMs) || sonarPollIntervalMs < 0) {
    throw new Error("NIGHTGATE_SONAR_PR_POLL_INTERVAL_MS must be a non-negative integer.");
  }

  return {
    hostUrl,
    organization: env.SONAR_ORG!.trim(),
    projectKey: env.SONAR_PROJECT_KEY!.trim(),
    token: env.SONAR_TOKEN!.trim(),
    tirionBin,
    tirionModel: env.TIRION_MODEL!.trim(),
    dryRun: dryRunText === "true",
    maxIssues,
    submitDraftPr,
    ...(githubToken === undefined || githubToken.length === 0 ? {} : { githubToken }),
    ...(githubRepository === undefined || githubRepository.length === 0 ? {} : { githubRepository }),
    sonarPollTimeoutMs,
    sonarPollIntervalMs,
  };
}

export function parseCliArgs(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): ParsedCliArgs {
  if (args.length === 0) return {};
  if (args[0] === "--approve" || args[0] === "--reject") {
    if (args.length !== 2 || args[1].trim().length === 0) {
      throw new Error("Usage: nightgate [--approve ISSUE_KEY | --reject ISSUE_KEY]");
    }
    return { approval: { issueKey: args[1].trim(), approved: args[0] === "--approve" } };
  }
  if (args[0] === "--endurance") {
    let durationMs = Number(env.NIGHTGATE_ENDURANCE_DURATION_MS ?? String(DEFAULT_ENDURANCE_DURATION_MS));
    let intervalMs = Number(env.NIGHTGATE_ENDURANCE_INTERVAL_MS ?? String(DEFAULT_ENDURANCE_INTERVAL_MS));
    for (let index = 1; index < args.length; index += 1) {
      const flag = args[index];
      const value = args[index + 1];
      if (flag === "--duration-ms" && value !== undefined) {
        durationMs = Number(value);
        index += 1;
      } else if (flag === "--interval-ms" && value !== undefined) {
        intervalMs = Number(value);
        index += 1;
      } else {
        throw new Error("Usage: nightgate --endurance [--duration-ms MS] [--interval-ms MS]");
      }
    }
    if (!Number.isSafeInteger(durationMs) || durationMs < 1) {
      throw new Error("Endurance durationMs must be a positive integer.");
    }
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 0) {
      throw new Error("Endurance intervalMs must be a non-negative integer.");
    }
    return { endurance: { enabled: true, durationMs, intervalMs } };
  }
  throw new Error("Usage: nightgate [--approve ISSUE_KEY | --reject ISSUE_KEY | --endurance [--duration-ms MS] [--interval-ms MS]]");
}

function repositoryRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
}

export interface OpenPullRequestSkipInfo {
  readonly branch: string;
  readonly pullRequestNumber: number;
  readonly pullRequestUrl: string;
}

export async function findExistingOpenPullRequestForIssue(
  issueKey: string,
  repoRoot: string,
  config: Pick<NightgateConfiguration, "dryRun" | "submitDraftPr" | "githubToken" | "githubRepository">,
  lookupOpenPullRequest: (
    github: GitHubConfig,
    branch: string,
  ) => Promise<GitHubPullRequest | null> = findOpenPullRequest,
): Promise<OpenPullRequestSkipInfo | null> {
  if (
    config.dryRun ||
    !config.submitDraftPr ||
    config.githubToken === undefined ||
    config.githubRepository === undefined
  ) {
    return null;
  }
  const { branch } = issueWorktreeIdentity(
    issueKey,
    path.join(repoRoot, ".nightgate", "worktrees"),
  );
  const existingPr = await lookupOpenPullRequest(
    { token: config.githubToken, repository: config.githubRepository },
    branch,
  );
  if (existingPr === null) {
    return null;
  }
  return {
    branch,
    pullRequestNumber: existingPr.number,
    pullRequestUrl: existingPr.url,
  };
}

export function buildWorkflowCompletedEvidence(
  runStatus: string,
  result: JsonObject,
  verification: JsonObject,
): JsonObject {
  const summary = runStatus === "waiting" ? verification : result;
  return {
    runStatus,
    candidateVerified: summary.candidateVerified === true,
    ...(typeof result.finalState === "string"
      ? { finalState: result.finalState }
      : {}),
    pullRequestNumber: typeof summary.pullRequestNumber === "number"
      ? summary.pullRequestNumber
      : null,
    pullRequestUrl: typeof summary.pullRequestUrl === "string"
      ? summary.pullRequestUrl
      : null,
    pullRequestHeadSha: typeof summary.pullRequestHeadSha === "string"
      ? summary.pullRequestHeadSha
      : null,
    candidateCommitSha: typeof summary.candidateCommitSha === "string"
      ? summary.candidateCommitSha
      : typeof summary.verifiedCandidateSha === "string"
        ? summary.verifiedCandidateSha
        : null,
    analysisDate: typeof summary.analysisDate === "string"
      ? summary.analysisDate
      : null,
    qualityGateStatus: typeof summary.qualityGateStatus === "string"
      ? summary.qualityGateStatus
      : null,
    verificationOutcome: typeof summary.verificationOutcome === "string"
      ? summary.verificationOutcome
      : "MISSING_ANALYSIS",
  };
}
function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function dispatchWithinLimit<T>(
  candidates: readonly T[],
  maxIssues: number,
  dispatch: (candidate: T) => Promise<boolean>,
): Promise<void> {
  let dispatched = 0;
  for (const candidate of candidates) {
    if (dispatched >= maxIssues) break;
    if (await dispatch(candidate)) dispatched += 1;
  }
}

export type IssueEligibilityDecision =
  | {
      readonly kind: "skip";
      readonly reason: "terminal" | "approval_pending" | "failed_without_checkpoint";
      readonly approvalIds: readonly string[];
    }
  | { readonly kind: "approval"; readonly metadata: JsonObject }
  | { readonly kind: "resume" | "fresh" | "continue" };

export function evaluateIssueEligibility(
  issueKey: string,
  previous: WorkflowRunRecord | undefined,
  approval?: HumanApprovalRequest,
): IssueEligibilityDecision {
  if (previous !== undefined && isTerminalWorkflowRecord(previous)) {
    return { kind: "skip", reason: "terminal", approvalIds: [] };
  }

  if (previous?.status === "waiting") {
    const requests = workflowRunApprovalRequests(previous);
    const decision = approval?.issueKey === issueKey ? approval : undefined;
    if (decision === undefined || requests.length === 0) {
      return {
        kind: "skip",
        reason: "approval_pending",
        approvalIds: requests.map((request) => request.approvalId),
      };
    }
    return {
      kind: "approval",
      metadata: {
        workflowApprovals: {
          human_approval: {
            approved: decision.approved,
            approvedBy: "human-operator",
            ...(decision.approved ? {} : { reason: "Rejected by human operator." }),
          },
        },
      },
    };
  }

  if (previous?.status === "failed") {
    const hasRunningMarker = object(previous.metadata) &&
      typeof previous.metadata[WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY] === "string";
    return hasRunningMarker
      ? { kind: "resume" }
      : { kind: "skip", reason: "failed_without_checkpoint", approvalIds: [] };
  }

  return previous === undefined ? { kind: "fresh" } : { kind: "continue" };
}

async function loadLogEntries(runsDirectory: string): Promise<JsonObject[]> {
  const entries: JsonObject[] = [];
  let files: string[];
  try {
    files = (await readdir(runsDirectory)).filter((file) => file.endsWith(".jsonl"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return entries;
    throw error;
  }
  for (const file of files) {
    const raw = await import("node:fs/promises").then(({ readFile }) =>
      readFile(path.join(runsDirectory, file), "utf8"),
    );
    for (const line of raw.split(/\r?\n/).filter(Boolean)) {
      const value: unknown = JSON.parse(line);
      if (object(value)) entries.push(value);
    }
  }
  return entries;
}

async function recordRunEvent(
  logPath: string,
  runId: string,
  issueKey: string,
  state: string,
  evidence?: JsonObject,
): Promise<void> {
  await appendFile(logPath, `${JSON.stringify({
    timestamp: new Date().toISOString(),
    runId,
    issueKey,
    state,
    ...(evidence === undefined ? {} : { evidence }),
  })}\n`, "utf8");
}

interface NightgateExecutionContext {
  readonly root: string;
  readonly runsDirectory: string;
  readonly store: SqliteWorkflowRunStore;
  readonly checkpointer: ReturnType<typeof createWorkflowCheckpointer>;
}

async function executeSinglePass(
  config: NightgateConfiguration,
  context: NightgateExecutionContext,
  approval?: HumanApprovalRequest,
): Promise<PassSummary> {
  const { root, runsDirectory, store, checkpointer } = context;
  const { services, issues, discoveredCount } = config.dryRun
    ? {
        services: createDryRunServices(),
        issues: [{
          key: "NIGHTGATE-DRY-RUN",
          rule: "dry-run-rule",
          severity: "MAJOR" as const,
          component: "Rerishabh_NightGate:target-app/src/dry-run.ts",
          message: "Synthetic issue used only to validate workflow wiring.",
          state: "DISCOVERED" as const,
          attempts: 0,
          updatedAt: new Date().toISOString(),
        }],
        discoveredCount: 1,
      }
    : await createProductionServices(config, {
        repoRoot: root,
        dryRun: false,
        submitDraftPr: config.submitDraftPr,
        ...(config.submitDraftPr &&
          config.githubToken !== undefined &&
          config.githubRepository !== undefined
          ? {
              github: {
                token: config.githubToken,
                repository: config.githubRepository,
              } satisfies GitHubConfig,
            }
          : {}),
        sonarPollTimeoutMs: config.sonarPollTimeoutMs,
        sonarPollIntervalMs: config.sonarPollIntervalMs,
        publicationJournalDirectory: runsDirectory,
      });
  const workflow = createNightgateWorkflow(services);

  await mkdir(runsDirectory, { recursive: true });
  const summaryRunId = randomUUID();
  const summaryLogPath = path.join(runsDirectory, `${summaryRunId}.jsonl`);
  await writeExecutionLog(summaryLogPath, {
    runId: summaryRunId,
    issueKey: approval?.issueKey ?? "*",
    state: "RUN_STARTED",
    evidence: {
      dryRun: config.dryRun,
      discoveredCount,
      eligibleIssueCount: issues.length,
      issueKeys: issues.map((issue) => issue.key),
    },
  });

  let approvalHandled = false;
  let processedCount = 0;
  let skippedCount = 0;
  await dispatchWithinLimit(issues, config.maxIssues, async (issue) => {
    const threadId = issueThreadId(issue.key);
    const previous = (await store.listByThread(threadId, { limit: 1 }))[0];
    const eligibility = evaluateIssueEligibility(issue.key, previous, approval);
    if (eligibility.kind === "skip") {
      skippedCount += 1;
      if (eligibility.reason === "approval_pending") {
        await writeExecutionLog(summaryLogPath, {
          runId: summaryRunId,
          issueKey: issue.key,
          state: "APPROVAL_PENDING",
          evidence: { approvalIds: [...eligibility.approvalIds] },
        });
      } else {
        await writeExecutionLog(summaryLogPath, {
          runId: summaryRunId,
          issueKey: issue.key,
          state: "ISSUE_SKIPPED",
          evidence: {
            reason: eligibility.reason === "terminal"
              ? "Issue already has a terminal persisted result."
              : "Persisted workflow failed without an interrupted-step checkpoint.",
          },
        });
      }
      return false;
    }

    if (eligibility.kind === "fresh") {
      const existingPr = await findExistingOpenPullRequestForIssue(issue.key, root, config);
      if (existingPr !== null) {
        skippedCount += 1;
        await writeExecutionLog(summaryLogPath, {
          runId: summaryRunId,
          issueKey: issue.key,
          state: "ISSUE_SKIPPED",
          evidence: {
            reason: "An open pull request already exists for this issue branch.",
            pullRequestNumber: existingPr.pullRequestNumber,
            pullRequestUrl: existingPr.pullRequestUrl,
            branch: existingPr.branch,
          },
        });
        return false;
      }
    }

    const metadata = eligibility.kind === "approval" ? eligibility.metadata : undefined;
    if (eligibility.kind === "approval") {
      approvalHandled = true;
    } else if (eligibility.kind === "resume" && previous !== undefined) {
      await writeExecutionLog(summaryLogPath, {
        runId: summaryRunId,
        issueKey: issue.key,
        state: "WORKFLOW_INTERRUPTED",
        evidence: {
          previousRunId: previous.id,
          interruptedAt: previous.updatedAt,
          reason: "Persisted failed workflow retained an interrupted-step checkpoint.",
        },
      });
      await writeExecutionLog(summaryLogPath, {
        runId: summaryRunId,
        issueKey: issue.key,
        state: "WORKFLOW_RESUMED",
        evidence: {
          previousRunId: previous.id,
          fromCheckpoint: previous.run.checkpoints.at(-1)?.id ?? null,
          restartAt: new Date().toISOString(),
        },
      });
    }

    const runId = randomUUID();
    const runLogPath = path.join(runsDirectory, `${runId}.jsonl`);
    await recordRunEvent(runLogPath, runId, issue.key, "RUN_STARTED", {
      workflowThreadId: threadId,
      dryRun: config.dryRun,
    });
    const run = await runNightgateWorkflow(workflow, { issueKey: issue.key, runId }, {
      runId,
      issueKey: issue.key,
      threadId,
      checkpointer,
      logPath: runLogPath,
      ...(metadata === undefined ? {} : { metadata }),
    });
    const result = workflowData(run.output);
    const verificationStep = run.steps.find((step) => step.nodeId === "verify");
    const verification = workflowData(verificationStep?.output);
    await recordRunEvent(
      runLogPath,
      runId,
      issue.key,
      verificationStep === undefined
        ? "VERIFICATION_SKIPPED"
        : verification.candidateVerified === true
          ? "VERIFICATION_PASSED"
          : "VERIFICATION_FAILED",
      {
        candidateVerified: verification.candidateVerified === true,
        candidateCommitSha: typeof verification.verifiedCandidateSha === "string"
          ? verification.verifiedCandidateSha
          : null,
        pullRequestNumber: typeof verification.pullRequestNumber === "number"
          ? verification.pullRequestNumber
          : null,
        pullRequestUrl: typeof verification.pullRequestUrl === "string"
          ? verification.pullRequestUrl
          : null,
        pullRequestHeadSha: typeof verification.pullRequestHeadSha === "string"
          ? verification.pullRequestHeadSha
          : null,
        analysisDate: typeof verification.analysisDate === "string"
          ? verification.analysisDate
          : null,
        qualityGateStatus: typeof verification.qualityGateStatus === "string"
          ? verification.qualityGateStatus
          : null,
        verificationOutcome: typeof verification.verificationOutcome === "string"
          ? verification.verificationOutcome
          : "MISSING_ANALYSIS",
        reason: typeof verification.verificationReason === "string"
          ? verification.verificationReason
          : "Verification step did not produce candidate-specific evidence.",
      },
    );
    await recordRunEvent(
      runLogPath,
      runId,
      issue.key,
      "WORKFLOW_COMPLETED",
      buildWorkflowCompletedEvidence(run.status, result, verification),
    );
    processedCount += 1;
    return true;
  });

  if (approval !== undefined && !approvalHandled) {
    throw new Error(`No persisted approval request was found for issue ${approval.issueKey}.`);
  }
  const records: WorkflowRunRecord[] = await store.list();
  const logEntries = await loadLogEntries(runsDirectory);
  await writeMorningReport(records, path.join(runsDirectory, "morning-report.md"), logEntries);
  console.log(`NightGate ${config.dryRun ? "dry-run" : "run"} complete. Issues discovered: ${discoveredCount}.`);
  console.log(`Morning report: ${path.join(runsDirectory, "morning-report.md")}`);

  return {
    summaryRunId,
    discoveredCount,
    eligibleIssueCount: issues.length,
    processedCount,
    skippedCount,
  };
}

async function runNightgate(
  config: NightgateConfiguration,
  approval?: HumanApprovalRequest,
): Promise<void> {
  const root = repositoryRoot();
  const nightgateDirectory = path.join(root, ".nightgate");
  const runsDirectory = path.join(root, "runs");
  const releaseLock = await acquireSingleInstanceLock(path.join(nightgateDirectory, "runner.lock"));
  let store: SqliteWorkflowRunStore | undefined;

  try {
    store = await SqliteWorkflowRunStore.open(path.join(nightgateDirectory, "nightgate.sqlite"));
    const checkpointer = createWorkflowCheckpointer({
      store,
      durability: "sync",
      claimLeaseMs: 300_000,
      maxCheckpoints: 100,
    });
    await executeSinglePass(config, { root, runsDirectory, store, checkpointer }, approval);
  } finally {
    store?.close();
    await releaseLock();
  }
}

export interface EnduranceDependencies {
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly root?: string;
  readonly runsDirectory?: string;
  readonly lockPath?: string;
  readonly sqlitePath?: string;
  readonly registerSignals?: (handler: (signal: "SIGINT" | "SIGTERM") => void) => () => void;
  readonly runPass?: (
    config: NightgateConfiguration,
    context: NightgateExecutionContext,
  ) => Promise<PassSummary>;
}

export function defaultCancellableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function defaultRegisterSignals(handler: (signal: "SIGINT" | "SIGTERM") => void): () => void {
  const onSigint = () => handler("SIGINT");
  const onSigterm = () => handler("SIGTERM");
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  return () => {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
  };
}

export async function runEndurance(
  config: NightgateConfiguration,
  options: EnduranceOptions,
  deps: EnduranceDependencies = {},
): Promise<EnduranceSessionSummary> {
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? defaultCancellableSleep;
  const root = deps.root ?? repositoryRoot();
  const nightgateDirectory = path.join(root, ".nightgate");
  const runsDirectory = deps.runsDirectory ?? path.join(root, "runs");
  const lockPath = deps.lockPath ?? path.join(nightgateDirectory, "runner.lock");
  const sqlitePath = deps.sqlitePath ?? path.join(nightgateDirectory, "nightgate.sqlite");
  const registerSignals = deps.registerSignals ?? defaultRegisterSignals;
  const runPass = deps.runPass ?? ((cfg, ctx) => executeSinglePass(cfg, ctx));

  const releaseLock = await acquireSingleInstanceLock(lockPath);
  const sessionId = randomUUID();
  const logPath = path.join(runsDirectory, `endurance-${sessionId}.jsonl`);
  const sleepAbort = new AbortController();
  let shutdownSignal: "SIGINT" | "SIGTERM" | undefined;
  let shutdownRequestedAt: string | undefined;
  let store: SqliteWorkflowRunStore | undefined;

  const unregisterSignals = registerSignals((signal) => {
    if (shutdownSignal === undefined) {
      shutdownSignal = signal;
      shutdownRequestedAt = new Date(now()).toISOString();
      sleepAbort.abort();
    }
  });

  const startedAtMs = now();
  const deadlineMs = startedAtMs + options.durationMs;
  let totalCycles = 0;
  let completedCycles = 0;
  let failedCycles = 0;
  let totalDiscoveredCount = 0;
  let totalProcessedCount = 0;
  let totalSkippedCount = 0;

  try {
    store = await SqliteWorkflowRunStore.open(sqlitePath);
    const checkpointer = createWorkflowCheckpointer({
      store,
      durability: "sync",
      claimLeaseMs: 300_000,
      maxCheckpoints: 100,
    });
    await mkdir(runsDirectory, { recursive: true });
    await writeExecutionLog(logPath, {
      runId: sessionId,
      issueKey: "*",
      state: "ENDURANCE_SESSION_STARTED",
      evidence: {
        sessionId,
        durationMs: options.durationMs,
        intervalMs: options.intervalMs,
        deadlineAt: new Date(deadlineMs).toISOString(),
        maxIssuesPerPass: config.maxIssues,
        dryRun: config.dryRun,
        submitDraftPr: config.submitDraftPr,
      },
    });

    while (shutdownSignal === undefined && now() < deadlineMs) {
      totalCycles += 1;
      const cycle = totalCycles;
      const cycleStartMs = now();
      await writeExecutionLog(logPath, {
        runId: sessionId,
        issueKey: "*",
        state: "ENDURANCE_CYCLE_STARTED",
        evidence: { sessionId, cycle },
      });

      try {
        const summary = await runPass(config, { root, runsDirectory, store, checkpointer });
        completedCycles += 1;
        totalDiscoveredCount += summary.discoveredCount;
        totalProcessedCount += summary.processedCount;
        totalSkippedCount += summary.skippedCount;
        await writeExecutionLog(logPath, {
          runId: sessionId,
          issueKey: "*",
          state: "ENDURANCE_CYCLE_COMPLETED",
          evidence: {
            sessionId,
            cycle,
            summaryRunId: summary.summaryRunId,
            discoveredCount: summary.discoveredCount,
            eligibleIssueCount: summary.eligibleIssueCount,
            processedCount: summary.processedCount,
            skippedCount: summary.skippedCount,
            durationMs: Math.max(0, now() - cycleStartMs),
          },
        });
      } catch (error: unknown) {
        failedCycles += 1;
        const message = sanitizeDiagnosticText(
          error instanceof Error ? error.message : "Unknown endurance cycle failure.",
          1_000,
        );
        await writeExecutionLog(logPath, {
          runId: sessionId,
          issueKey: "*",
          state: "ENDURANCE_CYCLE_FAILED",
          evidence: {
            sessionId,
            cycle,
            error: message,
            durationMs: Math.max(0, now() - cycleStartMs),
          },
        });
      }

      if (shutdownSignal !== undefined || now() >= deadlineMs) {
        break;
      }

      const waitMs = Math.min(options.intervalMs, Math.max(0, deadlineMs - now()));
      if (waitMs > 0) {
        await writeExecutionLog(logPath, {
          runId: sessionId,
          issueKey: "*",
          state: "ENDURANCE_INTERVAL_WAIT",
          evidence: { sessionId, cycle, waitMs },
        });
        await sleep(waitMs, sleepAbort.signal);
      }
    }

    if (shutdownSignal !== undefined) {
      await writeExecutionLog(logPath, {
        runId: sessionId,
        issueKey: "*",
        state: "ENDURANCE_SHUTDOWN_REQUESTED",
        evidence: {
          sessionId,
          signal: shutdownSignal,
          requestedAt: shutdownRequestedAt ?? new Date(now()).toISOString(),
        },
      });
    }

    const stopReason: EnduranceSessionSummary["stopReason"] =
      shutdownSignal ?? "deadline_reached";
    await writeExecutionLog(logPath, {
      runId: sessionId,
      issueKey: "*",
      state: "ENDURANCE_SESSION_COMPLETED",
      evidence: {
        sessionId,
        stopReason,
        totalCycles,
        completedCycles,
        failedCycles,
        totalDiscoveredCount,
        totalProcessedCount,
        totalSkippedCount,
      },
    });

    console.log(
      `NightGate endurance complete (${stopReason}). Cycles: ${totalCycles} (completed: ${completedCycles}, failed: ${failedCycles}).`,
    );
    console.log(`Endurance log: ${logPath}`);

    return {
      sessionId,
      logPath,
      stopReason,
      totalCycles,
      completedCycles,
      failedCycles,
      totalDiscoveredCount,
      totalProcessedCount,
      totalSkippedCount,
    };
  } finally {
    unregisterSignals();
    store?.close();
    await releaseLock();
  }
}

export async function main(
  env: Readonly<Record<string, string | undefined>> = process.env,
  args: readonly string[] = process.argv.slice(2),
): Promise<void> {
  const config = validateEnvironment(env);
  const parsed = parseCliArgs(args, env);
  if (parsed.endurance !== undefined) {
    await runEndurance(config, parsed.endurance);
    return;
  }
  await runNightgate(config, parsed.approval);
}

const isDirectExecution = process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "Unknown NightGate failure.";
    console.error(`NightGate failed: ${message}`);
    process.exitCode = 1;
  });
}
