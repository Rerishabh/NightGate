# NightGate Architecture

NightGate is an autonomous overnight tech-debt remediation crew built with **Omega** (orchestrator), **Tirion** (code-editing worker), and **SonarQube Cloud** (independent verification gate).

## Implemented workflow

The production workflow is defined in `agent/src/nightgate.ts` and invoked by `agent/src/index.ts`. Omega executes the stages below and routes failed or ineligible candidates to a result rather than letting them proceed through later gates.

```text
DISCOVERED -> TRIAGED -> PATCHING -> LOCAL_TESTS -> CANDIDATE_COMMIT
  -> SONAR_ANALYSIS -> VERIFYING -> READY_FOR_APPROVAL
  -> HUMAN_APPROVED | REJECTED

TRIAGE rejection -------------------------------> REJECTED
Patch, scope, local-test, or candidate failure --> FAILED
Missing, stale, or failed candidate evidence ----> UNVERIFIED
Human rejection --------------------------------> REJECTED
```

`READY_FOR_APPROVAL` is a human-review boundary, not a merge state. Only passing local tests plus a draft PR whose head SHA matches the candidate and a passing SonarQube analysis for that same SHA can reach the required Omega `approvalStep`. A human decision records `HUMAN_APPROVED` or `REJECTED`; NightGate has no automatic merge step.

| Stage | Implemented behavior | Fail-closed behavior |
|---|---|---|
| Issue discovery | Calls SonarQube's unresolved issue search API, paginates results, and deduplicates issue keys. | SonarQube API failures stop discovery. |
| Safe component filtering | Accepts only relative component paths under `target-app/src/`; rejects absolute paths, traversal segments, out-of-scope paths, and `INFO` severity before issue limiting. | Rejected issues never reach Tirion. |
| Persisted issue eligibility | Checks the latest workflow record before dispatch. Skips terminal records and pending approvals without a decision; resumes a FAILED record only when Omega retained an interrupted-step checkpoint. | Terminal FAILED issues are not automatically retried. The issue quota counts actual dispatches after skip checks. |
| Omega orchestration | Defines deterministic workflow tool stages and gates for triage, patch, tests, candidate creation, verification, approval, and final result. | A failed gate takes a failure or unverified path; it cannot bypass verification. |
| Tirion delegation | Sends the issue-specific prompt to the configured Tirion executable with the selected model and structured result output. `GITHUB_TOKEN` and `SONAR_TOKEN` are omitted from Tirion's child environment. | Missing/invalid receipts, unsuccessful process exits, unsafe paths, or failed scope checks block progress. |
| Isolated remediation worktree | Uses a collision-resistant issue branch and worktree. Existing worktree metadata, working-tree changes, commits, branch, and starting `HEAD` are inspected before reuse. | Dirty, divergent, or inconsistent worktrees are preserved for manual reconciliation; NightGate does not rerun source edits blindly. |
| Independent local tests | Runs `npm test` in `target-app` within the isolated worktree, capturing exit status, duration, output, and a bounded timeout. | Nonzero exit, spawn failure, or timeout prevents candidate creation. |
| Candidate commit | Stages only the expected issue component and checks the resulting commit, parent, changed path, and clean worktree. | Unexpected staged/committed changes or inconsistent candidate metadata block publication. |
| Durable publication journal | Appends and syncs per-issue JSONL intent/status events for push and draft-PR operations before side effects. | Malformed journal data or uncertain outcomes block automatic continuation. |
| Candidate branch publication | Verifies the configured GitHub `origin`, isolated worktree, branch, clean state, and exact candidate SHA; pushes only the remediation branch with a non-force refspec. | A remote mismatch, unexpected repository, or uncertain push result is not overwritten or retried automatically. |
| Draft pull request | Uses GitHub's REST API to find or create an open draft PR with base `main`. Reuse requires matching branch, base, and `head.sha`; creation conflicts and uncertain responses are reconciled by re-fetching. | A stale SHA, non-draft PR, ambiguous result, or unconfirmed creation blocks verification. |
| Exact-SHA SonarQube verification | Polls the SonarQube PR-list API for the PR key and candidate SHA, a valid analysis date, and `qualityGateStatus: OK`. | Stale SHA, missing analysis, API failure, timeout, or any non-OK gate cannot verify the candidate. Project-wide or `main` quality-gate status is not a substitute. |
| Human approval | Requests a decision only after all candidate verification conditions pass. | No automatic approval or merge occurs. |

`NIGHTGATE_MAX_ISSUES_PER_RUN` defaults to 5. Safe-path/severity filtering happens during discovery; persisted eligibility checks happen separately during dispatch so skipped terminal records do not consume the limit.

## Persistence and recovery

- **Workflow state:** `SqliteWorkflowRunStore` stores Omega runs in `.nightgate/nightgate.sqlite`. `createWorkflowCheckpointer` is configured with synchronous durability, a claim lease, and bounded checkpoint history.
- **Thread identity:** Each issue has a stable workflow thread ID. A resumed run can continue from its existing checkpoints rather than starting the workflow from the beginning.
- **Execution evidence:** Per-run and summary events are written as JSONL under `runs/`; `runs/morning-report.md` summarizes issue outcomes and candidate-specific verification evidence.
- **Publication evidence:** `runs/publication-<issue-digest>.jsonl` records operation ID, branch, candidate SHA, intent, dispatch, completion, reconciliation, or uncertainty. Push recovery checks the exact remote ref and SHA. PR recovery checks existing open PR metadata and only reuses an exact branch/base/SHA match.
- **Worktree recovery:** An existing clean worktree is reusable only when its registration and `HEAD` agree with the expected issue branch and current repository `HEAD`. Dirty or divergent worktrees are not deleted or overwritten and require manual reconciliation.
- **Issue recovery:** A persisted terminal outcome is skipped. A failed workflow without an interrupted-step marker is not retried. An interrupted workflow retains its checkpoint and can resume through Omega.

### Known Omega tool-journal limitation

The current configuration retains the warning:

```text
OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT
```

Omega does not have a durable general tool journal configured. Tool calls may therefore replay when a workflow resumes. The publication journal narrows uncertainty for Git push and GitHub PR creation, but it does not provide a general exactly-once guarantee for every workflow tool. This limitation is **not resolved**.

## Base-branch synchronization lesson

The first live candidate was created from local `main` while it contained commit `1975b78`, which was not yet present in `origin/main`. SonarQube's initial PR new-code comparison included unrelated changes from that commit and reported 12.5% duplication. After `1975b78` was synchronized to `origin/main` and a fresh PR analysis was obtained, the reported new-code duplication was 0.0%.

The passing analysis was independently checked after NightGate's automated run; it was not an automatic retry. NightGate's run log still records the original `UNVERIFIED` result and failed quality gate. **Synchronizing the local base branch with its remote counterpart before creating a candidate is recommended, but no base-branch preflight check is implemented.**

## Verified live milestone

Issue `AaKJlNJNzAHrD9iM7Pwh` (`typescript:S7773`) produced candidate `fa6340041001580f574dfcd87b96b57b05b30adf` and [draft PR #3](https://github.com/Rerishabh/NightGate/pull/3). The initial automated analysis failed and withheld approval. A later independent SonarQube Cloud API check reported `OK`, 0.0% new-code duplication, and the same exact candidate SHA; the GitHub check was green (1/1). The full evidence and event sequence are documented in the [README's verified remediation section](README.md#verified-live-remediation-first-end-to-end-candidate).

## Tool authorship and responsibility

- **Omega** provides workflow orchestration, persistent execution, state, checkpoints, and coordination.
- **Tirion** authored the verified one-line remediation in `target-app/src/utils.ts` at candidate commit `fa634004`.
- **GitHub Copilot** was also used during development; it authored the discovery filtering and persisted eligibility changes committed as `1975b78`.
- **SonarQube Cloud** supplies findings and the independent PR-analysis verification signal; it does not author code.

Tirion is not credited with every source-code change in the repository.

## Implemented functionality and remaining limitations

**Implemented and exercised:** issue discovery and safe filtering, persisted eligibility, SQLite-backed Omega workflow/checkpoints, Tirion delegation, isolated worktrees, independent target-app tests, scoped candidate commits, durable GitHub publication reconciliation, draft PR creation, exact-SHA SonarQube verification, and a human approval boundary.

**Known limitations and pending work:**

- `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT` remains; general tool calls may replay after resume.
- The candidate base is the current local `HEAD`; synchronization with `origin/main` is not preflighted.
- SonarQube Automatic Analysis may not refresh immediately after a branch/base update; polling is bounded and does not accept stale analysis.
- Ambiguous push/PR outcomes and unsafe existing worktrees require manual reconciliation.
- A six-hour unattended run, pull-the-plug recovery demonstration, final demo video, and feedback forms are pending. The hackathon submission is not complete.
