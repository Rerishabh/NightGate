# NightGate morning report

Generated: 2026-12-19T21:10:34.541Z

## Summary

- Discovered issues: 4
- Independently verified fixes: 4
- Failed issues: 0
- Rejected issues: 0
- Pending human approvals: 4
- Skipped or unverified issues: 0

## Issue outcomes

| Issue | State | Independent verification | Candidate commit SHA | PR number | PR head SHA | Verification outcome | Reason |
| --- | --- | --- | --- | --- | --- | --- | --- |
| AaKK87L3Pz3OZibHwEpG | WAITING | verified | 3b027138f770338dfe3c9a5b8d8629fd6bb49dcc | 4 | 3b027138f770338dfe3c9a5b8d8629fd6bb49dcc | VERIFIED | Passing local tests, exact draft PR head SHA, and SonarQube analysis for the candidate commit are verified. |
| AaKOyi3CuEQoGrBCR1xr | WAITING | verified | 5bc6f5f675b9c7629188861961861c64a7f4bbac | 5 | 5bc6f5f675b9c7629188861961861c64a7f4bbac | VERIFIED | Passing local tests, exact draft PR head SHA, and SonarQube analysis for the candidate commit are verified. |
| AaKOyi3CuEQoGrBCR1xs | WAITING | verified | 09d1e1741359aa22a529703e3212b4b17afe49e1 | 6 | 09d1e1741359aa22a529703e3212b4b17afe49e1 | VERIFIED | Passing local tests, exact draft PR head SHA, and SonarQube analysis for the candidate commit are verified. |
| AaKJlNJNzAHrD9iM7Pwg | WAITING | verified | 20e7fa3711324305edc9e4635bc502af4a5ce06b | 7 | 20e7fa3711324305edc9e4635bc502af4a5ce06b | VERIFIED | Passing local tests, exact draft PR head SHA, and SonarQube analysis for the candidate commit are verified. |

## Human approvals pending

| Issue | Required decision |
| --- | --- |
| AaKK87L3Pz3OZibHwEpG | Review the independently verified candidate before any merge. |
| AaKOyi3CuEQoGrBCR1xr | Review the independently verified candidate before any merge. |
| AaKOyi3CuEQoGrBCR1xs | Review the independently verified candidate before any merge. |
| AaKJlNJNzAHrD9iM7Pwg | Review the independently verified candidate before any merge. |

## SonarQube verification

| Issue | Analysis state | Evidence / limitation |
| --- | --- | --- |
| AaKK87L3Pz3OZibHwEpG | VERIFIED | PR 4; https://github.com/Rerishabh/NightGate/pull/4; PR head SHA 3b027138f770338dfe3c9a5b8d8629fd6bb49dcc; candidate SHA 3b027138f770338dfe3c9a5b8d8629fd6bb49dcc; analyzed SHA 3b027138f770338dfe3c9a5b8d8629fd6bb49dcc; 2026-12-19T13:06:21+0000; OK; VERIFIED |
| AaKOyi3CuEQoGrBCR1xr | VERIFIED | PR 5; https://github.com/Rerishabh/NightGate/pull/5; PR head SHA 5bc6f5f675b9c7629188861961861c64a7f4bbac; candidate SHA 5bc6f5f675b9c7629188861961861c64a7f4bbac; analyzed SHA 5bc6f5f675b9c7629188861961861c64a7f4bbac; 2026-12-19T15:14:21+0000; OK; VERIFIED |
| AaKOyi3CuEQoGrBCR1xs | VERIFIED | PR 6; https://github.com/Rerishabh/NightGate/pull/6; PR head SHA 09d1e1741359aa22a529703e3212b4b17afe49e1; candidate SHA 09d1e1741359aa22a529703e3212b4b17afe49e1; analyzed SHA 09d1e1741359aa22a529703e3212b4b17afe49e1; 2026-12-19T15:20:37+0000; OK; VERIFIED |
| AaKJlNJNzAHrD9iM7Pwg | VERIFIED | PR 7; https://github.com/Rerishabh/NightGate/pull/7; PR head SHA 20e7fa3711324305edc9e4635bc502af4a5ce06b; candidate SHA 20e7fa3711324305edc9e4635bc502af4a5ce06b; analyzed SHA 20e7fa3711324305edc9e4635bc502af4a5ce06b; 2026-12-19T15:26:43+0000; OK; VERIFIED |

A project-wide quality-gate result is not treated as candidate verification. A verified result requires a SonarQube pull-request record whose analysis date, passing quality gate, and commit SHA match the isolated candidate.

## Local tests

| Issue | Result | Summary |
| --- | --- | --- |
| AaKK87L3Pz3OZibHwEpG | passed (1164ms; exit 0) | exitCode=0 durationMs=1164 stdout: > nightgate-target-app@1.0.0 test > node --test tests/*.test.ts ✔ calculateDiscountRate caps combined discount at 0.35 (1.8111ms) ✔ calculateOrderTotal computes subtotal, discount, tax, and total (0.5443ms) ✔ canTransitionStatus allows valid lifecycle transitions (0.2951ms) ✔ summarizeOrder formats order summary cleanly (0.4523ms) ✔ utility helpers normalize and format values (0.3232ms) ℹ tests 5 ℹ suites 0 ℹ pass 5 ℹ fail 0 ℹ cancelled 0 ℹ skipped 0 ℹ todo 0 ℹ duration_ms 279.0071  |
| AaKOyi3CuEQoGrBCR1xr | passed (1163ms; exit 0) | exitCode=0 durationMs=1163 stdout: > nightgate-target-app@1.0.0 test > node --test tests/*.test.ts ✔ calculateDiscountRate caps combined discount at 0.35 (1.8239ms) ✔ calculateOrderTotal computes subtotal, discount, tax, and total (0.5408ms) ✔ canTransitionStatus allows valid lifecycle transitions (0.3218ms) ✔ summarizeOrder formats order summary cleanly (0.382ms) ✔ utility helpers normalize and format values (0.3419ms) ✔ remediation fixture helpers behave consistently (2.0527ms) ℹ tests 6 ℹ suites 0 ℹ pass 6 ℹ fail 0 ℹ cancelled 0 ℹ skipped 0 ℹ todo 0 ℹ duration_ms 267.4569  |
| AaKOyi3CuEQoGrBCR1xs | passed (1043ms; exit 0) | exitCode=0 durationMs=1043 stdout: > nightgate-target-app@1.0.0 test > node --test tests/*.test.ts ✔ calculateDiscountRate caps combined discount at 0.35 (1.7178ms) ✔ calculateOrderTotal computes subtotal, discount, tax, and total (0.5317ms) ✔ canTransitionStatus allows valid lifecycle transitions (0.2577ms) ✔ summarizeOrder formats order summary cleanly (0.3633ms) ✔ utility helpers normalize and format values (0.3298ms) ✔ remediation fixture helpers behave consistently (1.9646ms) ℹ tests 6 ℹ suites 0 ℹ pass 6 ℹ fail 0 ℹ cancelled 0 ℹ skipped 0 ℹ todo 0 ℹ duration_ms 258.0583  |
| AaKJlNJNzAHrD9iM7Pwg | passed (2381ms; exit 0) | exitCode=0 durationMs=2381 stdout: > nightgate-target-app@1.0.0 test > node --test tests/*.test.ts ✔ calculateDiscountRate caps combined discount at 0.35 (1.8615ms) ✔ calculateOrderTotal computes subtotal, discount, tax, and total (0.5936ms) ✔ canTransitionStatus allows valid lifecycle transitions (0.3209ms) ✔ summarizeOrder formats order summary cleanly (0.4296ms) ✔ utility helpers normalize and format values (0.3738ms) ✔ remediation fixture helpers behave consistently (1.9835ms) ℹ tests 6 ℹ suites 0 ℹ pass 6 ℹ fail 0 ℹ cancelled 0 ℹ skipped 0 ℹ todo 0 ℹ duration_ms 275.99  |

## Crash and recovery

| Timestamp | Event | Issue | Outcome |
| --- | --- | --- | --- |


No crash or restart evidence has been recorded.

## Candidate publication recovery

| Issue | Operation | State | Candidate SHA | Recovery detail |
| --- | --- | --- | --- | --- |
| AaKK87L3Pz3OZibHwEpG | push | PUSH_INTENT | 3b027138f770338dfe3c9a5b8d8629fd6bb49dcc | Intent recorded before pushing the candidate branch. |
| AaKK87L3Pz3OZibHwEpG | push | PUSH_DISPATCHING | 3b027138f770338dfe3c9a5b8d8629fd6bb49dcc | Push attempt marked before invoking Git. |
| AaKK87L3Pz3OZibHwEpG | push | PUSH_COMPLETED | 3b027138f770338dfe3c9a5b8d8629fd6bb49dcc | Remote branch verification matches the candidate commit SHA. |
| AaKK87L3Pz3OZibHwEpG | draft_pr | DRAFT_PR_INTENT | 3b027138f770338dfe3c9a5b8d8629fd6bb49dcc | Intent recorded before draft PR creation. |
| AaKK87L3Pz3OZibHwEpG | draft_pr | DRAFT_PR_DISPATCHING | 3b027138f770338dfe3c9a5b8d8629fd6bb49dcc | PR creation attempt marked before calling GitHub. |
| AaKK87L3Pz3OZibHwEpG | draft_pr | DRAFT_PR_COMPLETED | 3b027138f770338dfe3c9a5b8d8629fd6bb49dcc | Created draft pull request for Rerishabh/nightgate/fix-aakk87l3pz3ozibhwepg-0a09b5388df314c32dd6d10ce89c89d1d2ae56cb79d5deacf188cfe551c70f10. |
| AaKJlNJNzAHrD9iM7Pwg | push | PUSH_INTENT | 20e7fa3711324305edc9e4635bc502af4a5ce06b | Intent recorded before pushing the candidate branch. |
| AaKJlNJNzAHrD9iM7Pwg | push | PUSH_DISPATCHING | 20e7fa3711324305edc9e4635bc502af4a5ce06b | Push attempt marked before invoking Git. |
| AaKJlNJNzAHrD9iM7Pwg | push | PUSH_COMPLETED | 20e7fa3711324305edc9e4635bc502af4a5ce06b | Remote branch verification matches the candidate commit SHA. |
| AaKJlNJNzAHrD9iM7Pwg | draft_pr | DRAFT_PR_INTENT | 20e7fa3711324305edc9e4635bc502af4a5ce06b | Intent recorded before draft PR creation. |
| AaKJlNJNzAHrD9iM7Pwg | draft_pr | DRAFT_PR_DISPATCHING | 20e7fa3711324305edc9e4635bc502af4a5ce06b | PR creation attempt marked before calling GitHub. |
| AaKJlNJNzAHrD9iM7Pwg | draft_pr | DRAFT_PR_COMPLETED | 20e7fa3711324305edc9e4635bc502af4a5ce06b | Created draft pull request for Rerishabh/nightgate/fix-aakjlnjnzahrd9im7pwg-4e75ab2cbf60984f781f1ab3c49405a088c3fefd56f0b5d801601deb657cce11. |
| AaKOyi3CuEQoGrBCR1xr | push | PUSH_INTENT | 5bc6f5f675b9c7629188861961861c64a7f4bbac | Intent recorded before pushing the candidate branch. |
| AaKOyi3CuEQoGrBCR1xr | push | PUSH_DISPATCHING | 5bc6f5f675b9c7629188861961861c64a7f4bbac | Push attempt marked before invoking Git. |
| AaKOyi3CuEQoGrBCR1xr | push | PUSH_COMPLETED | 5bc6f5f675b9c7629188861961861c64a7f4bbac | Remote branch verification matches the candidate commit SHA. |
| AaKOyi3CuEQoGrBCR1xr | draft_pr | DRAFT_PR_INTENT | 5bc6f5f675b9c7629188861961861c64a7f4bbac | Intent recorded before draft PR creation. |
| AaKOyi3CuEQoGrBCR1xr | draft_pr | DRAFT_PR_DISPATCHING | 5bc6f5f675b9c7629188861961861c64a7f4bbac | PR creation attempt marked before calling GitHub. |
| AaKOyi3CuEQoGrBCR1xr | draft_pr | DRAFT_PR_COMPLETED | 5bc6f5f675b9c7629188861961861c64a7f4bbac | Created draft pull request for Rerishabh/nightgate/fix-aakoyi3cueqogrbcr1xr-7e5bd98efb8347bc1e6b7d09058b7f49eac6d83792c5b3c27d7700acd9ae8526. |
| AaKOyi3CuEQoGrBCR1xs | push | PUSH_INTENT | 09d1e1741359aa22a529703e3212b4b17afe49e1 | Intent recorded before pushing the candidate branch. |
| AaKOyi3CuEQoGrBCR1xs | push | PUSH_DISPATCHING | 09d1e1741359aa22a529703e3212b4b17afe49e1 | Push attempt marked before invoking Git. |
| AaKOyi3CuEQoGrBCR1xs | push | PUSH_COMPLETED | 09d1e1741359aa22a529703e3212b4b17afe49e1 | Remote branch verification matches the candidate commit SHA. |
| AaKOyi3CuEQoGrBCR1xs | draft_pr | DRAFT_PR_INTENT | 09d1e1741359aa22a529703e3212b4b17afe49e1 | Intent recorded before draft PR creation. |
| AaKOyi3CuEQoGrBCR1xs | draft_pr | DRAFT_PR_DISPATCHING | 09d1e1741359aa22a529703e3212b4b17afe49e1 | PR creation attempt marked before calling GitHub. |
| AaKOyi3CuEQoGrBCR1xs | draft_pr | DRAFT_PR_COMPLETED | 09d1e1741359aa22a529703e3212b4b17afe49e1 | Created draft pull request for Rerishabh/nightgate/fix-aakoyi3cueqogrbcr1xs-ca146ca35eedec938915870a4d5029903ad233454b22f130bbee5550d8a5cf3b. |

## Remaining work and limitations

- Draft PR submission is opt-in and requires GITHUB_TOKEN and GITHUB_REPOSITORY; this report does not imply a live push or PR operation occurred.
- SonarQube verification is bounded and tied to the exact candidate SHA reported for the PR; missing, stale, or failed analysis cannot reach human approval.
- Push and draft-PR operations write a durable intent/status journal and reconcile interrupted outcomes against exact remote SHA and PR metadata; ambiguous outcomes require manual recovery.
- The PR-list API associates its quality-gate status and analysis date with a commit SHA, but does not expose a separate analysis ID.
- An interrupted Tirion worktree is rejected for manual reconciliation rather than automatically re-running source edits.
- No candidate is automatically merged.
