# NightGate

Autonomous AI-powered tech-debt remediation crew built for the **Night Shift** hackathon using **Omega**, **Tirion**, and **SonarQube Cloud**.

## Project overview

NightGate is a hackathon prototype for reducing the manual effort and risk involved in resolving SonarQube findings. It turns an eligible issue into a narrowly scoped candidate change, runs the target application's tests, and requires independent SonarQube Cloud evidence before asking a person to review it.

The project is built for the **WeMakeDevs Night Shift hackathon**. The first end-to-end live candidate has been independently verified, but the hackathon submission is not complete; outstanding requirements are listed below.

## The problem

Static-analysis findings compete with feature work, and routine fixes can still require careful scoping, testing, publication, and review. NightGate automates this path for selected issues while keeping changes isolated and making the candidate's tests, commit, pull request, and quality-gate evidence inspectable. It does not merge code or replace human review.

## Architecture and tool roles

- **Omega** orchestrates the issue workflow, persists workflow state and checkpoints in SQLite, and coordinates recovery and approval.
- **Tirion** receives one issue-specific remediation prompt and authors the verified one-line fix described below. It runs in an isolated issue worktree.
- **SonarQube Cloud** supplies unresolved issue data and independently checks a pull request against the exact candidate commit.
- **GitHub** stores the candidate branch and draft pull request when live publication is explicitly enabled.

The system has also used **GitHub Copilot** during development. Copilot authored the discovery filtering and persisted issue-eligibility changes committed as `1975b78`; Tirion did not author every source-code change in this repository.

## How a remediation runs

1. NightGate paginates SonarQube's unresolved-issue API results and deduplicates issue keys. It then keeps only safe component paths under `target-app/src/` and actionable severities (not `INFO`), preserving SonarQube order.
2. Before dispatch, NightGate checks persisted workflow state. Terminal issues and issues waiting for an approval decision are skipped; a failed run resumes only when Omega retained an interrupted-step checkpoint. `NIGHTGATE_MAX_ISSUES_PER_RUN` limits issues actually dispatched after these checks.
3. Omega runs the stages for discovery, triage, Tirion patching, independent target-app tests, candidate commit, publication, SonarQube analysis, verification, and human approval.
4. Tirion runs from an issue-specific Git worktree. NightGate validates both the Tirion receipt and the changed-file scope. Dirty, inconsistent, or unexpectedly committed existing worktrees are preserved and rejected for manual reconciliation rather than blindly patched again.
5. The local test stage runs `npm test` in `target-app` with a bounded timeout. A candidate commit is created only after the patch and tests pass, and its committed changes must match the validated issue component.
6. When live draft-PR submission is enabled, NightGate journals publication intent, verifies and pushes only the candidate branch (without force), and creates or reuses a **draft** PR targeting `main`. PR reuse requires the exact candidate head SHA.
7. NightGate polls SonarQube PR analysis for a bounded period. Verification requires a valid analysis date, a passing quality gate, and an analyzed commit SHA that exactly matches the candidate SHA. Stale, missing, failed, or unavailable evidence cannot pass.
8. Only a verified candidate reaches Omega's required human approval step. Approval does not merge the PR; merging remains a separate human action.

## Persistence, safety, and recovery

- Omega workflow state and checkpoints are stored in `.nightgate/nightgate.sqlite`; issue runs use stable per-issue workflow threads.
- Execution events and the generated `runs/morning-report.md` provide human-readable run history. The publication journal in `runs/` records push and draft-PR intent/status before external side effects.
- On recovery, NightGate checks the exact remote branch and candidate SHA or looks up the matching open PR. An ambiguous outcome, mismatched SHA, or prior uncertain operation fails closed and requires manual reconciliation; it is not automatically repeated.
- The current Omega configuration emits `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT`. Omega does not have a durable general tool journal here, so tool calls may replay on workflow resume. The publication journal is specific to Git push and PR creation; it does **not** resolve this general Omega limitation.
- Tirion's child process environment omits `GITHUB_TOKEN` and `SONAR_TOKEN`. Credentials belong in the local, gitignored `.env` file and must not be copied into logs or committed.
- New candidate branches are based on the current local repository `HEAD`. NightGate does not currently preflight that local `main` is synchronized with `origin/main`; see the operational lesson below.

## Milestone status

| Milestone | Status |
|---|---|
| SonarQube issue discovery | Implemented |
| Safe-path filtering | Verified |
| Persisted issue eligibility | Verified |
| Tirion remediation | Verified for one issue |
| Local target-app tests | Passed |
| Candidate branch publication | Verified |
| Draft PR creation | Verified |
| Exact-SHA SonarQube verification | Passed independently after the automated run |
| Human approval boundary | Preserved |
| Automatic merging | Disabled |
| Six-hour unattended run | Pending |
| Pull-the-plug recovery demonstration | Pending |
| Final demo video | Pending |
| Feedback forms | Pending |

## Installation and configuration

Use a Node.js release that supports the project's native TypeScript execution and `--env-file` usage. Install the agent dependencies:

```powershell
npm install --prefix agent
```

Create a local environment file from the template, then edit it privately:

```powershell
Copy-Item .env.example .env
```

Do not paste tokens into source files, command history, reports, or chat. `.env` is ignored by Git. NightGate requires `SONAR_HOST_URL`, `SONAR_ORG`, `SONAR_PROJECT_KEY`, `SONAR_TOKEN`, `TIRION_BIN` (an absolute executable path), and `TIRION_MODEL`. `NIGHTGATE_MAX_ISSUES_PER_RUN` defaults to 5; SonarQube polling timeout and interval are configurable. See `.env.example` for the variable names and non-secret defaults.

For **dry-run mode**, set `NIGHTGATE_DRY_RUN=true` in `.env` (or in the current shell) and run:

```powershell
npm run nightgate
```

Dry-run mode exercises the Omega workflow with a synthetic issue; it does not invoke Tirion, edit source files, publish a branch, or create a PR. The core SonarQube and Tirion configuration variables are still validated.

For a **live remediation**, configure the required SonarQube and Tirion variables and set `NIGHTGATE_DRY_RUN=false`. To enable branch publication and draft PR submission, also set `NIGHTGATE_SUBMIT_DRAFT_PR=true` and provide `GITHUB_TOKEN` and `GITHUB_REPOSITORY` (for example, the repository's `owner/name`). Those GitHub variables are required only when live draft-PR submission is enabled. Then run:

```powershell
npm run nightgate
```

Live mode can invoke Tirion and, when opted in, push the isolated candidate branch and create a draft PR. Review the configuration and run evidence before enabling it. NightGate does not merge or approve PRs.

For **bounded endurance mode** (defaulting to a 6-hour duration and 5-minute interval between passes):

```powershell
npm run nightgate:endurance
```

Duration and interval can be configured via `NIGHTGATE_ENDURANCE_DURATION_MS` and `NIGHTGATE_ENDURANCE_INTERVAL_MS` or CLI flags (`npm run nightgate:endurance -- --duration-ms 120000 --interval-ms 30000`). Endurance mode holds the single-instance lock for the entire session, skips already-completed issues via SQLite persistence, writes session/cycle JSONL events to `runs/endurance-<sessionId>.jsonl`, and handles `SIGINT`/`SIGTERM` gracefully by finishing any in-flight pass without starting a new one.

After a verified candidate reaches the approval boundary, a human can record a decision for its issue:

```powershell
npm run nightgate -- --approve ISSUE_KEY
# or
npm run nightgate -- --reject ISSUE_KEY
```

These commands record the human decision; they do not merge the PR.

## Tests and checks

```powershell
npm test
npm run check
```

`npm test` runs the target-app tests and the agent's tests. `npm run check` checks the agent entry point and runs the TypeScript compiler in no-emit mode.

## Verified Live Remediation: First End-to-End Candidate

### Issue details

- **Issue key:** `AaKJlNJNzAHrD9iM7Pwh`
- **SonarQube rule:** `typescript:S7773`
- **File and line:** `target-app/src/utils.ts:29`
- **Finding:** Prefer `Number.isNaN` over `isNaN`.

### Tirion remediation

```diff
- if (isNaN(value) || value <= 0) {
+ if (Number.isNaN(value) || value <= 0) {
```

### Candidate and local validation

- **Candidate SHA:** `fa6340041001580f574dfcd87b96b57b05b30adf`
- **Candidate branch:** `nightgate/fix-aakjlnjnzahrd9im7pwh-9443beef7b12fe1c61a591329b1585fc30e25c920ee30f2bcacec4d96b62acb5`
- **GitHub draft PR:** [Rerishabh/NightGate#3](https://github.com/Rerishabh/NightGate/pull/3)
- **Target-app tests:** 5/5 passed
- **Test exit code:** 0
- **Recorded test duration:** 1124 ms

### SonarQube Cloud verification

The later independent verification reported:

| Evidence | Result |
|---|---|
| Candidate SHA | `fa6340041001580f574dfcd87b96b57b05b30adf` |
| PR head SHA | `fa6340041001580f574dfcd87b96b57b05b30adf` |
| Analyzed SHA | `fa6340041001580f574dfcd87b96b57b05b30adf` |
| Quality Gate | `OK` |
| New-code duplication | `0.0%` |
| Analysis timestamp | `2026-12-18T20:15:23+0000` |
| GitHub check | Green, 1/1 |

### Verification sequence and base-branch lesson

1. NightGate created candidate `fa634004`, passed the local tests, pushed its isolated branch, and created draft PR #3.
2. The initial SonarQube PR analysis returned `ERROR`; its new-code duplication was 12.5%.
3. NightGate correctly recorded the candidate as `UNVERIFIED` and withheld human approval. The automated run did not pass verification.
4. Investigation found that local `main` contained commit `1975b78`, which was not yet present in `origin/main`. NightGate had based the candidate on local `main`, so SonarQube initially included unrelated changes from `1975b78` in the PR's new-code comparison.
5. `origin/main` was synchronized to `1975b78`. Because Automatic Analysis had not refreshed the existing PR analysis, a fresh PR analysis was obtained afterward.
6. The candidate was then independently checked using a fresh SonarQube Cloud API query and the GitHub check. The new analysis returned `OK`, showed 0.0% new-code duplication, and analyzed the exact candidate SHA shown above.

**This successful analysis was not an automatic NightGate retry.** The checked-in `runs/morning-report.md` and the run's JSONL log record the original `UNVERIFIED` / `QUALITY_GATE_FAILED` result (`ERROR`, analysis timestamp `2026-12-18T19:59:35+0000`). The later passing API result and green GitHub check were independently verified afterward and are not represented as the result of that automated run.

**Operational recommendation:** synchronize the local base branch with its remote counterpart before creating candidate branches. NightGate does not yet implement this base-branch preflight check.

## Known limitations and remaining hackathon work

- The Omega warning `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT` remains. General tool calls may replay on workflow resume; the publication journal only reconciles push and draft-PR operations.
- Candidate creation uses the current local `HEAD`; there is no implemented check that it equals or contains the latest `origin/main`.
- Automatic Analysis can lag behind publication. SonarQube polling is bounded, and stale or missing analysis remains unverified rather than being accepted.
- A dirty, divergent, or inconsistent worktree is preserved for manual recovery. A FAILED terminal issue is not automatically retried.
- The six-hour unattended run, pull-the-plug recovery demonstration, final demo video, and feedback forms are still pending. NightGate is not yet a completed hackathon submission.

## Project configuration

- **Repository:** [`Rerishabh/NightGate`](https://github.com/Rerishabh/NightGate)
- **SonarQube organization:** `rerishabh`
- **SonarQube project:** `Rerishabh_NightGate`
