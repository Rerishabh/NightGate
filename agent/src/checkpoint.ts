import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CheckpointState, DebtIssue, IssueState } from "./types.ts";

const DEFAULT_STATE_PATH = path.join(".nightgate", "state.json");

export function createEmptyState(
  runId: string,
  sonarOrg: string,
  sonarProjectKey: string
): CheckpointState {
  return {
    schemaVersion: 1,
    runId,
    sonarOrg,
    sonarProjectKey,
    issues: {},
    updatedAt: new Date().toISOString(),
  };
}

export async function loadCheckpoint(
  statePath: string = DEFAULT_STATE_PATH
): Promise<CheckpointState | null> {
  try {
    const raw = await readFile(statePath, "utf8");
    return JSON.parse(raw) as CheckpointState;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

export async function saveCheckpointAtomic(
  state: CheckpointState,
  statePath: string = DEFAULT_STATE_PATH
): Promise<void> {
  const dir = path.dirname(statePath);
  await mkdir(dir, { recursive: true });
  state.updatedAt = new Date().toISOString();

  const tmpPath = `${statePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmpPath, JSON.stringify(state, null, 2) + "\n", "utf8");
  await rename(tmpPath, statePath);
}

export function transitionIssueState(
  issue: DebtIssue,
  nextState: IssueState,
  patch: Partial<DebtIssue> = {}
): DebtIssue {
  Object.assign(issue, patch, {
    state: nextState,
    updatedAt: new Date().toISOString(),
  });
  return issue;
}
