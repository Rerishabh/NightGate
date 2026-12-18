# NightGate Architecture

NightGate is an autonomous overnight tech-debt remediation crew built with **Omega** (orchestrator), **Tirion** (code-editing worker), and **SonarQube Cloud** (independent verification gate).

## State Machine

`DISCOVERED -> TRIAGED -> PATCHING -> LOCAL_TESTS -> CANDIDATE_COMMIT -> SONAR_ANALYSIS -> VERIFYING -> READY_FOR_APPROVAL`

Failure paths:
- `LOCAL_TESTS -> RETRYING -> PATCHING`
- `SONAR_ANALYSIS -> RETRYING -> PATCHING`
- `VERIFYING -> REJECTED` (revert/isolate branch & record evidence)
- `PATCHING -> FAILED` (max attempts exhausted)

## Non-Negotiable Rules
1. **Tirion-only code edits:** Omega orchestrates; only `tirion --prompt` (invoked with explicit `--build-base-model`) modifies source files.
2. **Atomic JSON checkpoints:** Every state transition is written atomically (`*.tmp` rename) to `.nightgate/state.json` with commit SHAs, Tirion run IDs, and SonarQube analysis IDs for crash recovery.
3. **Independent verification gate:** Local tests and SonarQube Cloud analysis on the actual candidate commit must pass before an issue can reach `READY_FOR_APPROVAL`.
4. **No automated merges:** Candidate commits remain on isolated remediation branches for human approval only.
