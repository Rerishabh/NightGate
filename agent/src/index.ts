import {
  SqliteWorkflowRunStore,
  createWorkflowCheckpointer,
  workflowRunApprovalRequests,
  WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY,
  type JsonObject,
  type WorkflowRunRecord,
} from "@future-agi/omega-core";
import type { GitHubConfig } from "./github.ts";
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

function parseApprovalArgs(args: readonly string[]): HumanApprovalRequest | undefined {
  if (args.length === 0) return undefined;
  if (args.length !== 2 || (args[0] !== "--approve" && args[0] !== "--reject")) {
    throw new Error("Usage: nightgate [--approve ISSUE_KEY | --reject ISSUE_KEY]");
  }
  if (args[1].trim().length === 0) {
    throw new Error("An issue key is required for a human approval decision.");
  }
  return { issueKey: args[1].trim(), approved: args[0] === "--approve" };
}

function repositoryRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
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

async function runNightgate(
  config: NightgateConfiguration,
  approval?: HumanApprovalRequest,
): Promise<void> {
  const root = repositoryRoot();
  const nightgateDirectory = path.join(root, ".nightgate");
  const runsDirectory = path.join(root, "runs");
  const releaseLock = await acquireSingleInstanceLock(path.join(nightgateDirectory, "runner.lock"));
  const store = await SqliteWorkflowRunStore.open(path.join(nightgateDirectory, "nightgate.sqlite"));
  const checkpointer = createWorkflowCheckpointer({
    store,
    durability: "sync",
    claimLeaseMs: 300_000,
    maxCheckpoints: 100,
  });

  try {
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
    await dispatchWithinLimit(issues, config.maxIssues, async (issue) => {
      const threadId = issueThreadId(issue.key);
      const previous = (await store.listByThread(threadId, { limit: 1 }))[0];
      const eligibility = evaluateIssueEligibility(issue.key, previous, approval);
      if (eligibility.kind === "skip") {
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
      await recordRunEvent(runLogPath, runId, issue.key, "WORKFLOW_COMPLETED", {
        runStatus: run.status,
        ...(typeof result.finalState === "string"
          ? { finalState: result.finalState }
          : {}),
        pullRequestNumber: typeof result.pullRequestNumber === "number"
          ? result.pullRequestNumber
          : null,
        pullRequestUrl: typeof result.pullRequestUrl === "string"
          ? result.pullRequestUrl
          : null,
        pullRequestHeadSha: typeof result.pullRequestHeadSha === "string"
          ? result.pullRequestHeadSha
          : null,
        candidateCommitSha: typeof result.candidateCommitSha === "string"
          ? result.candidateCommitSha
          : null,
        analysisDate: typeof result.analysisDate === "string"
          ? result.analysisDate
          : null,
        qualityGateStatus: typeof result.qualityGateStatus === "string"
          ? result.qualityGateStatus
          : null,
        verificationOutcome: typeof result.verificationOutcome === "string"
          ? result.verificationOutcome
          : "MISSING_ANALYSIS",
      });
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
  } finally {
    store.close();
    await releaseLock();
  }
}

export async function main(
  env: Readonly<Record<string, string | undefined>> = process.env,
  args: readonly string[] = process.argv.slice(2),
): Promise<void> {
  const config = validateEnvironment(env);
  const approval = parseApprovalArgs(args);
  await runNightgate(config, approval);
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
