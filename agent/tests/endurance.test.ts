import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  defaultCancellableSleep,
  parseCliArgs,
  runEndurance,
  validateEnvironment,
  type NightgateConfiguration,
  type PassSummary,
} from "../src/index.ts";
import { acquireSingleInstanceLock } from "../src/nightgate.ts";

function makeTestConfig(): NightgateConfiguration {
  return validateEnvironment({
    SONAR_HOST_URL: "https://sonarcloud.io",
    SONAR_ORG: "example",
    SONAR_PROJECT_KEY: "Example_project",
    SONAR_TOKEN: "placeholder-token",
    TIRION_BIN: path.resolve("tirion.exe"),
    TIRION_MODEL: "gpt-4.1",
    NIGHTGATE_DRY_RUN: "true",
    NIGHTGATE_MAX_ISSUES_PER_RUN: "2",
  });
}

async function readEnduranceEvents(logPath: string): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(logPath, "utf8");
  return raw
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("parseCliArgs supports endurance defaults, overrides, and rejects invalid flags", () => {
  const defaults = parseCliArgs(["--endurance"], {});
  assert.deepEqual(defaults.endurance, {
    enabled: true,
    durationMs: 6 * 60 * 60 * 1000,
    intervalMs: 5 * 60 * 1000,
  });

  const fromEnv = parseCliArgs(["--endurance"], {
    NIGHTGATE_ENDURANCE_DURATION_MS: "120000",
    NIGHTGATE_ENDURANCE_INTERVAL_MS: "30000",
  });
  assert.deepEqual(fromEnv.endurance, {
    enabled: true,
    durationMs: 120_000,
    intervalMs: 30_000,
  });

  const fromFlags = parseCliArgs(["--endurance", "--duration-ms", "5000", "--interval-ms", "1000"], {
    NIGHTGATE_ENDURANCE_DURATION_MS: "120000",
    NIGHTGATE_ENDURANCE_INTERVAL_MS: "30000",
  });
  assert.deepEqual(fromFlags.endurance, {
    enabled: true,
    durationMs: 5000,
    intervalMs: 1000,
  });

  assert.throws(() => parseCliArgs(["--endurance", "--duration-ms", "0"]), /durationMs/);
  assert.throws(() => parseCliArgs(["--endurance", "--interval-ms", "-1"]), /intervalMs/);
  assert.throws(() => parseCliArgs(["--endurance", "--approve", "ISSUE-1"]), /Usage/);
});

test("endurance runs multiple consecutive non-overlapping passes until deadline and logs JSONL events", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "nightgate-endurance-multi-"));
  const runsDirectory = path.join(directory, "runs");
  const lockPath = path.join(directory, ".nightgate", "runner.lock");
  const sqlitePath = path.join(directory, ".nightgate", "nightgate.sqlite");
  let clock = 1_000_000;
  let activePasses = 0;
  let maxConcurrentPasses = 0;
  const waitedMs: number[] = [];

  try {
    const summary = await runEndurance(
      makeTestConfig(),
      { enabled: true, durationMs: 100, intervalMs: 35 },
      {
        root: directory,
        runsDirectory,
        lockPath,
        sqlitePath,
        now: () => clock,
        sleep: async (ms) => {
          waitedMs.push(ms);
          clock += ms;
        },
        registerSignals: () => () => undefined,
        runPass: async (): Promise<PassSummary> => {
          activePasses += 1;
          maxConcurrentPasses = Math.max(maxConcurrentPasses, activePasses);
          // While pass is active, single-instance lock must remain held.
          await assert.rejects(
            () => acquireSingleInstanceLock(lockPath),
            /Another NightGate process is active/,
          );
          clock += 10;
          activePasses -= 1;
          return {
            summaryRunId: `pass-${clock}`,
            discoveredCount: 3,
            eligibleIssueCount: 2,
            processedCount: 1,
            skippedCount: 1,
          };
        },
      },
    );

    assert.equal(maxConcurrentPasses, 1);
    assert.equal(summary.stopReason, "deadline_reached");
    assert.equal(summary.totalCycles, 3);
    assert.equal(summary.completedCycles, 3);
    assert.equal(summary.failedCycles, 0);
    assert.equal(summary.totalDiscoveredCount, 9);
    assert.equal(summary.totalProcessedCount, 3);
    assert.equal(summary.totalSkippedCount, 3);
    assert.deepEqual(waitedMs, [35, 35]);

    const events = await readEnduranceEvents(summary.logPath);
    const states = events.map((event) => event.state);
    assert.equal(states[0], "ENDURANCE_SESSION_STARTED");
    assert.equal(states.filter((s) => s === "ENDURANCE_CYCLE_STARTED").length, 3);
    assert.equal(states.filter((s) => s === "ENDURANCE_CYCLE_COMPLETED").length, 3);
    assert.equal(states.filter((s) => s === "ENDURANCE_INTERVAL_WAIT").length, 2);
    assert.equal(states.at(-1), "ENDURANCE_SESSION_COMPLETED");

    // Lock is released after session finishes.
    const releaseAfter = await acquireSingleInstanceLock(lockPath);
    await releaseAfter();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("endurance continues safely after a pass failure", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "nightgate-endurance-fail-"));
  let clock = 2_000_000;
  let cycle = 0;

  try {
    const summary = await runEndurance(
      makeTestConfig(),
      { enabled: true, durationMs: 60, intervalMs: 25 },
      {
        root: directory,
        runsDirectory: path.join(directory, "runs"),
        lockPath: path.join(directory, ".nightgate", "runner.lock"),
        sqlitePath: path.join(directory, ".nightgate", "nightgate.sqlite"),
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        registerSignals: () => () => undefined,
        runPass: async () => {
          cycle += 1;
          clock += 5;
          if (cycle === 1) {
            throw new Error("Transient SonarQube timeout");
          }
          return {
            summaryRunId: "pass-2",
            discoveredCount: 2,
            eligibleIssueCount: 1,
            processedCount: 1,
            skippedCount: 0,
          };
        },
      },
    );

    assert.equal(summary.totalCycles, 2);
    assert.equal(summary.completedCycles, 1);
    assert.equal(summary.failedCycles, 1);
    assert.equal(summary.stopReason, "deadline_reached");

    const events = await readEnduranceEvents(summary.logPath);
    assert.ok(events.some((event) => event.state === "ENDURANCE_CYCLE_FAILED"));
    assert.ok(events.some((event) => event.state === "ENDURANCE_CYCLE_COMPLETED"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("endurance aborts interval wait immediately on SIGINT and records shutdown", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "nightgate-endurance-sigint-"));
  let signalHandler: ((signal: "SIGINT" | "SIGTERM") => void) | undefined;
  let clock = 3_000_000;

  try {
    const summary = await runEndurance(
      makeTestConfig(),
      { enabled: true, durationMs: 60_000, intervalMs: 30_000 },
      {
        root: directory,
        runsDirectory: path.join(directory, "runs"),
        lockPath: path.join(directory, ".nightgate", "runner.lock"),
        sqlitePath: path.join(directory, ".nightgate", "nightgate.sqlite"),
        now: () => clock,
        registerSignals: (handler) => {
          signalHandler = handler;
          return () => undefined;
        },
        sleep: async (_ms, signal) => {
          await new Promise<void>((resolve) => {
            if (signal.aborted) {
              resolve();
              return;
            }
            signal.addEventListener("abort", () => resolve(), { once: true });
            signalHandler?.("SIGINT");
          });
        },
        runPass: async () => {
          clock += 10;
          return {
            summaryRunId: "pass-1",
            discoveredCount: 1,
            eligibleIssueCount: 1,
            processedCount: 1,
            skippedCount: 0,
          };
        },
      },
    );

    assert.equal(summary.stopReason, "SIGINT");
    assert.equal(summary.totalCycles, 1);
    assert.equal(summary.completedCycles, 1);

    const events = await readEnduranceEvents(summary.logPath);
    assert.ok(events.some((event) => event.state === "ENDURANCE_SHUTDOWN_REQUESTED"));
    assert.equal(events.at(-1)?.state, "ENDURANCE_SESSION_COMPLETED");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("endurance lets an in-flight pass complete safely on SIGTERM without starting another pass", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "nightgate-endurance-sigterm-"));
  let signalHandler: ((signal: "SIGINT" | "SIGTERM") => void) | undefined;
  let clock = 4_000_000;
  let inFlightFinished = false;

  try {
    const summary = await runEndurance(
      makeTestConfig(),
      { enabled: true, durationMs: 60_000, intervalMs: 1_000 },
      {
        root: directory,
        runsDirectory: path.join(directory, "runs"),
        lockPath: path.join(directory, ".nightgate", "runner.lock"),
        sqlitePath: path.join(directory, ".nightgate", "nightgate.sqlite"),
        now: () => clock,
        registerSignals: (handler) => {
          signalHandler = handler;
          return () => undefined;
        },
        runPass: async () => {
          signalHandler?.("SIGTERM");
          await new Promise((resolve) => setTimeout(resolve, 20));
          inFlightFinished = true;
          clock += 20;
          return {
            summaryRunId: "in-flight-pass",
            discoveredCount: 1,
            eligibleIssueCount: 1,
            processedCount: 1,
            skippedCount: 0,
          };
        },
      },
    );

    assert.equal(inFlightFinished, true);
    assert.equal(summary.stopReason, "SIGTERM");
    assert.equal(summary.totalCycles, 1);
    assert.equal(summary.completedCycles, 1);

    const events = await readEnduranceEvents(summary.logPath);
    const states = events.map((event) => event.state);
    assert.ok(states.includes("ENDURANCE_CYCLE_COMPLETED"));
    assert.ok(states.includes("ENDURANCE_SHUTDOWN_REQUESTED"));
    assert.equal(states.includes("ENDURANCE_INTERVAL_WAIT"), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("defaultCancellableSleep cancels promptly on abort without waiting for full timer", async () => {
  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  const immediateStart = Date.now();
  await defaultCancellableSleep(60_000, alreadyAborted.signal);
  assert.ok(Date.now() - immediateStart < 5_000);

  const controller = new AbortController();
  const start = Date.now();
  const cancelTimer = setTimeout(() => controller.abort(), 15);
  try {
    await defaultCancellableSleep(60_000, controller.signal);
  } finally {
    clearTimeout(cancelTimer);
  }
  assert.ok(Date.now() - start < 5_000);
});
