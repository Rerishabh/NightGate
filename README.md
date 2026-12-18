# NightGate

Autonomous AI-powered tech-debt remediation crew built for the **Night Shift** hackathon using **Omega**, **Tirion**, and **SonarQube Cloud**.

## Workflow
1. **SonarQube Cloud** scans the repository and reports bugs, vulnerabilities, and code smells.
2. **Omega Orchestrator** triages issues and tracks state in atomic JSON checkpoints.
3. **Tirion Worker** (`gpt-4.1` headless, passed explicitly via `--build-base-model`) applies minimal, scoped patches on an isolated branch as the sole code editor.
4. **Verification Pipeline** runs local tests, creates a candidate commit, runs SonarQube Cloud analysis on that commit, and verifies the quality gate.
5. **Human Approval** reviews verified branches marked `READY_FOR_APPROVAL`—no automated merges.

## Status
- Repository: `Rerishabh/NightGate`
- SonarQube Org: `rerishabh`
- SonarQube Project: `Rerishabh_NightGate`
