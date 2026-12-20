# NightGate

![Node.js](https://img.shields.io/badge/Node.js-24%2B-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)
![SQLite](https://img.shields.io/badge/SQLite-node%3Asqlite-003B57?logo=sqlite&logoColor=white)
![Omega](https://img.shields.io/badge/Omega-Orchestration-6E40C9)
![Tirion](https://img.shields.io/badge/Tirion-Code_Remediation-0A7EA4)
![SonarQube Cloud](https://img.shields.io/badge/SonarQube_Cloud-Verification-4E9BCD?logo=sonarcloud&logoColor=white)
![GitHub](https://img.shields.io/badge/GitHub-Draft_PRs-181717?logo=github&logoColor=white)

Autonomous AI-powered tech-debt remediation crew built for the **WeMakeDevs Night Shift** hackathon using **Omega**, **Tirion**, and **SonarQube Cloud**.

## Project overview

NightGate is an autonomous tech-debt remediation system that turns eligible SonarQube Cloud findings into narrowly scoped candidate fixes, validates them against the target application's test suite, and requires independent, exact-commit-SHA SonarQube Cloud verification before requesting human approval.

It keeps every remediation isolated in its own Git worktree and draft pull request, persists workflow state in SQLite for crash recovery, and never merges or approves code automatically.

## The problem

Static-analysis findings compete with feature work, yet even routine fixes require careful scoping, testing, publication, and review. NightGate automates the remediation pipeline for eligible issues while enforcing strict scope boundaries, independent test execution, exact-SHA quality-gate verification, and mandatory human sign-off.

## Architecture and tool roles

- **Omega** orchestrates the issue workflow, persists workflow state and checkpoints in SQLite, manages the single-instance lock, and coordinates crash recovery and human approval.
- **Tirion** receives an issue-specific remediation prompt and authors scoped source-code fixes inside an isolated Git worktree.
- **SonarQube Cloud** supplies unresolved issue data and independently evaluates each draft pull request against its exact candidate commit SHA.
- **GitHub** hosts candidate branches and draft pull requests when live publication is enabled.

**Development-tool attribution:** **GitHub Copilot** was also used during development; Copilot authored the discovery filtering and persisted issue-eligibility changes committed as `1975b78`. Tirion did not author every source-code change in this repository.

## How a remediation runs

1. **Discovery & filtering:** NightGate paginates SonarQube Cloud's unresolved-issue API and deduplicates issue keys, keeping only safe component paths under `target-app/src/` and actionable severities (not `INFO`).
2. **Eligibility & PR preflight:** Before dispatching, NightGate checks persisted SQLite workflow state (`evaluateIssueEligibility`) and skips terminal or `waiting` issues. For `fresh` issues with draft-PR submission enabled, NightGate also checks GitHub for an existing open PR on the issue's deterministic branch (`findExistingOpenPullRequestForIssue`) so existing PRs are never duplicated. `NIGHTGATE_MAX_ISSUES_PER_RUN` bounds issues dispatched per pass.
3. **Omega workflow:** Omega executes `discover`, `triage`, `triage_gate`, `patch_with_tirion`, `patch_gate`, `local_tests`, `test_gate`, `candidate_commit`, `candidate_gate`, `sonar_analysis`, `verify`, `verification_gate`, `ready_for_approval`, `approval_gate`, `report_result`, and `output`.
4. **Isolated Tirion worktree:** Tirion runs in an issue-specific Git worktree with `GITHUB_TOKEN` and `SONAR_TOKEN` omitted from its child environment. NightGate validates both the structured Tirion receipt and changed-file scope; dirty or inconsistent existing worktrees are rejected for manual reconciliation rather than overwritten.
5. **Independent local tests & commit:** `target-app` tests run with a bounded timeout. A candidate commit is created only after tests pass and all committed paths match the issue's component.
6. **Durable publication:** When `NIGHTGATE_SUBMIT_DRAFT_PR=true`, NightGate journals push and draft-PR intent in `runs/` before external side effects, pushes only the candidate branch (without force), and creates or reuses a **draft** PR targeting `main`.
7. **Exact-SHA SonarQube verification:** NightGate polls SonarQube Cloud PR analysis with a bounded timeout. Verification requires a valid `analysisDate`, `qualityGateStatus === "OK"`, and `analyzedCommitSha === candidateCommitSha`.
8. **Human approval boundary:** Only verified candidates reach Omega's `ready_for_approval` step. Approval does not merge the PR; merging remains an explicit human action.

## Persistence, safety, and recovery

- **SQLite checkpoints:** Workflow state and superstep checkpoints are persisted synchronously (`durability: "sync"`) in `.nightgate/nightgate.sqlite` using per-issue threads.
- **Single-instance locking:** `.nightgate/runner.lock` prevents concurrent NightGate instances and automatically recovers stale locks when a prior PID is no longer alive.
- **Publication journal:** Push and draft-PR intent/status records in `runs/publication-*.jsonl` reconcile interrupted external operations against exact remote SHAs and PR metadata without duplicating commits or PRs.
- **Omega tool-journal note:** The current Omega configuration emits `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT`. Omega does not maintain a general durable tool journal here, so non-publication tool calls may replay on workflow resume. The publication journal is specific to Git push and draft-PR creation and does not eliminate this general Omega limitation.

## Milestone status

| Milestone | Status |
|---|---|
| SonarQube issue discovery & safe-path filtering | Verified |
| Persisted issue eligibility & existing-PR preflight guard | Verified |
| Tirion remediation in isolated worktrees | Verified |
| Independent local `target-app` test execution | Verified |
| Candidate branch publication & draft PR creation | Verified |
| Exact-SHA SonarQube Cloud PR verification | Verified |
| Human-in-the-loop approval boundary | Preserved |
| Automatic merging | Disabled |
| Six-hour unattended endurance run | Completed (`71/71` cycles, `0` failures) |
| Crash-recovery rehearsal (disposable clone) | Completed (`PRAGMA integrity_check` = `ok`) |
| Final demo video | Pending |
| Tirion and Omega feedback forms | Pending |

## Six-hour endurance run results

NightGate completed a continuous 6-hour bounded endurance session (`npm run nightgate:endurance`) with zero cycle failures and zero automatic merges.

- **Session ID:** `37680546-e9c9-4526-8807-7a22b15f3552`
- **Start:** `2026-12-19T15:14:21.543Z`
- **Completion:** `2026-12-19T21:14:21.543Z`
- **Duration:** 6 hours
- **Exit reason:** `deadline_reached`
- **Cycles:** `71` total (`71` completed, `0` failed)
- **Aggregate counts:** `355` discovered, `3` processed, `344` skipped
- **Evidence files:** [runs/endurance-37680546-e9c9-4526-8807-7a22b15f3552.jsonl](runs/endurance-37680546-e9c9-4526-8807-7a22b15f3552.jsonl) and [runs/morning-report.md](runs/morning-report.md)

### Newly created & verified draft PRs (#5–#7)

For all three new candidates, the candidate commit SHA, PR head SHA, and SonarQube analyzed commit SHA matched exactly:

| PR | Issue Key | Candidate SHA | Local Tests | SonarQube Quality Gate | Verification |
|---|---|---|---|---|---|
| [#5](https://github.com/Rerishabh/NightGate/pull/5) | `AaKOyi3CuEQoGrBCR1xr` | `5bc6f5f675b9c7629188861961861c64a7f4bbac` | `6/6` passed | `OK` | `VERIFIED` |
| [#6](https://github.com/Rerishabh/NightGate/pull/6) | `AaKOyi3CuEQoGrBCR1xs` | `09d1e1741359aa22a529703e3212b4b17afe49e1` | `6/6` passed | `OK` | `VERIFIED` |
| [#7](https://github.com/Rerishabh/NightGate/pull/7) | `AaKJlNJNzAHrD9iM7Pwg` | `20e7fa3711324305edc9e4635bc502af4a5ce06b` | `6/6` passed | `OK` | `VERIFIED` |

### Protection of existing PRs (#3 and #4)

Existing draft PRs #3 and #4 were **not** recreated, modified, or duplicated during the endurance run:

- **PR #3 (`AaKJlNJNzAHrD9iM7Pwh`, SHA `fa6340041001580f574dfcd87b96b57b05b30adf`):** Open draft PR from the earlier prototype run; detected by NightGate's open-PR preflight guard and skipped before worktree creation or Tirion execution.
- **PR #4 (`AaKK87L3Pz3OZibHwEpG`, SHA `3b027138f770338dfe3c9a5b8d8629fd6bb49dcc`):** Open draft PR (`5/5` tests passed, SonarQube Quality Gate `OK`, `VERIFIED`) already persisted in SQLite as `waiting` for human approval; skipped on every cycle (`APPROVAL_PENDING`).

All five open draft PRs (**#3–#7**) remain unmerged and require human review. Note that [runs/morning-report.md](runs/morning-report.md) lists **4** independently verified candidates (`AaKK87L3Pz3OZibHwEpG` / PR #4 plus new PRs #5–#7) because those four are persisted in the active `.nightgate/nightgate.sqlite` database; PR #3 is excluded from that table because it was created prior to the current SQLite session and protected via preflight skip.

## Crash-recovery rehearsal (disposable clone)

To validate abrupt process termination without risking the primary repository or its SQLite state, a separate crash-recovery rehearsal was performed in an isolated disposable clone (`$env:TEMP\NightGate-recovery-rehearsal`) with `NIGHTGATE_SUBMIT_DRAFT_PR=false` (zero GitHub writes).

- **Forced termination:** Killed the NightGate process tree via `taskkill.exe /PID 11760 /T /F` immediately after `LOCAL_TESTS_STARTED` (`2026-12-19T15:05:11.647Z` → terminated `15:05:12.715Z`), leaving a stale `.nightgate/runner.lock` on disk.
- **Automatic recovery on restart:** The restarted NightGate process recovered the stale `runner.lock` and logged `WORKFLOW_INTERRUPTED` and `WORKFLOW_RESUMED`.
- **Resumption point:** Because `local_tests` (~280 ms) and `test_gate` completed and checkpointed immediately before termination, the workflow resumed cleanly at `candidate_commit` (`superstep: 8`) and skipped all 8 completed prior nodes (`input`, `discover`, `triage`, `triage_gate`, `patch_with_tirion`, `patch_gate`, `local_tests`, `test_gate`).
- **Database integrity:** `PRAGMA integrity_check;` on the rehearsal SQLite database returned `ok`.
- **Scope note:** This rehearsal demonstrates stale-lock recovery and SQLite checkpoint resumption; it does not eliminate the general `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT` limitation. Preserved rehearsal artifacts are stored outside the repository at `C:\Users\risha\.gemini\antigravity\brain\b74f79ef-372a-4943-baf4-1730b35c4784\scratch\rehearsal-evidence` (and earlier Attempt 4 recovery evidence is documented in [docs/recovery-evidence.md](docs/recovery-evidence.md)).

## Original PR #3 base-branch synchronization lesson

During the initial live run for PR #3 (`AaKJlNJNzAHrD9iM7Pwh`, candidate `fa6340041001580f574dfcd87b96b57b05b30adf`), NightGate's automated run initially recorded `UNVERIFIED` / `QUALITY_GATE_FAILED` (`ERROR`, 12.5% new-code duplication at `2026-12-18T19:59:35+0000`) because local `main` contained commit `1975b78` before it had been pushed to `origin/main`. After synchronizing `origin/main` to `1975b78`, a fresh independent SonarQube Cloud analysis passed (`OK`, `0.0%` new-code duplication, `2026-12-18T20:15:23+0000`, green GitHub check 1/1). That later passing result was verified independently outside the original automated run.

## Project structure

```text
NightGate/
├── agent/
│   ├── src/
│   │   ├── checkpoint.ts       # Checkpoint inspection helpers
│   │   ├── github.ts           # GitHub REST client for draft PR lookup/creation
│   │   ├── index.ts            # CLI entry point, config validation, endurance loop
│   │   ├── nightgate.ts        # Omega workflow definition, lock, JSONL event logger
│   │   ├── publication.ts      # Durable push and draft-PR intent/status journal
│   │   ├── report.ts           # Markdown morning-report generator
│   │   ├── sonar.ts            # SonarQube Cloud issue discovery & PR verification
│   │   ├── types.ts            # Shared domain types
│   │   └── worker.ts           # Isolated worktrees, Tirion runner, local tests, Git
│   ├── tests/
│   │   ├── config.test.ts      # Environment & CLI validation tests
│   │   ├── endurance.test.ts   # Endurance loop, lock, and signal-shutdown tests
│   │   ├── github.test.ts      # Draft PR creation/reuse & error redaction tests
│   │   ├── publication.test.ts # Push/PR journal recovery tests
│   │   ├── recovery.test.ts    # Omega SQLite checkpoint & approval recovery tests
│   │   ├── sonar.test.ts       # SonarQube pagination & exact-SHA verification tests
│   │   ├── worker.test.ts      # Worktree, scope, Tirion receipt, and Git tests
│   │   └── workflow.test.ts    # Workflow gating, PR preflight, and reporting tests
│   ├── package.json
│   ├── package-lock.json
│   └── tsconfig.json
├── target-app/
│   ├── src/
│   │   ├── orders.ts           # Sample order lifecycle & remediation fixtures
│   │   ├── pricing.ts          # Sample pricing logic & remediation fixtures
│   │   └── utils.ts            # Sample formatting/parsing helpers & fixtures
│   ├── tests/
│   │   └── orders.test.ts      # Target application unit tests
│   └── package.json
├── docs/
│   └── recovery-evidence.md    # Verified Attempt 4 pull-the-plug recovery evidence
├── .env.example                # Non-secret environment template
├── ARCHITECTURE.md             # System architecture notes
├── package.json                # Root scripts (nightgate, nightgate:endurance, test, check)
├── README.md
└── sonar-project.properties    # SonarQube Cloud project & source configuration
```

Note: `.nightgate/` (SQLite state, `runner.lock`, and isolated issue worktrees) and `runs/` (JSONL execution logs, publication journals, and `morning-report.md`) are local, gitignored runtime directories.

## Installation and configuration

Use a Node.js release that supports native TypeScript execution and `--env-file` usage (`v24.13.0` used here). Install the agent dependencies:

```powershell
npm install --prefix agent
```

Create a local environment file from `.env.example` and edit it privately:

```powershell
Copy-Item .env.example .env
```

Do not paste tokens into source files, command history, reports, or chat. `.env` is ignored by Git. NightGate requires `SONAR_HOST_URL`, `SONAR_ORG`, `SONAR_PROJECT_KEY`, `SONAR_TOKEN`, `TIRION_BIN` (an absolute executable path), and `TIRION_MODEL`. `NIGHTGATE_MAX_ISSUES_PER_RUN` defaults to `5`; `NIGHTGATE_SUBMIT_DRAFT_PR` defaults to `false` (when `true`, `GITHUB_TOKEN` and `GITHUB_REPOSITORY` are required in live mode).

### Running NightGate

- **Dry-run mode** (`NIGHTGATE_DRY_RUN=true`):
  ```powershell
  npm run nightgate
  ```
- **Single-pass live remediation** (`NIGHTGATE_DRY_RUN=false`, optionally `NIGHTGATE_SUBMIT_DRAFT_PR=true`):
  ```powershell
  npm run nightgate
  ```
- **Bounded endurance mode** (defaults to 6 hours / 5-minute interval, configurable via `NIGHTGATE_ENDURANCE_DURATION_MS`, `NIGHTGATE_ENDURANCE_INTERVAL_MS`, or `--duration-ms` / `--interval-ms`):
  ```powershell
  npm run nightgate:endurance
  ```
- **Human approval decision** (records the decision only; does not merge the PR):
  ```powershell
  npm run nightgate -- --approve ISSUE_KEY
  # or
  npm run nightgate -- --reject ISSUE_KEY
  ```

## Tests and checks

```powershell
npm test
npm run check
```

`npm test` runs both `target-app` tests and `agent` tests (with `--test-timeout=60000`). `npm run check` validates `agent/src/index.ts` syntax and runs `tsc --noEmit`.

## Known limitations

- **`OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT`:** General tool calls may replay if a crash occurs mid-step; the publication journal only reconciles Git push and draft-PR creation.
- **Local `HEAD` base-branch assumption:** Candidate branches are created from local `HEAD` without an automated `origin/main` synchronization preflight check.
- **Bounded SonarQube polling:** Automatic Analysis can lag behind PR publication; stale, missing, or failed analyses remain unverified and cannot reach human approval.
- **Manual worktree reconciliation:** Dirty, divergent, or inconsistent worktrees and terminal `FAILED` issues are preserved for manual inspection rather than automatically reset or retried.

## Project configuration

- **Repository:** [`Rerishabh/NightGate`](https://github.com/Rerishabh/NightGate)
- **SonarQube organization:** `rerishabh`
- **SonarQube project:** `Rerishabh_NightGate`
