# Pull-the-Plug Crash & Recovery Evidence (Attempt 4)

Verified on **2026-12-19** inside an isolated disposable clone (`C:\Users\risha\AppData\Local\Temp\NightGate-crash-demo-5c8ceaf0e60c421c82e213cccccfa9c3`, branch `nightgate/demo-crash-recovery`, local pause commit `edf990d`). The primary repository, its existing worktrees, PR #3, and `.env` remained untouched.

## Summary

| Check | Result |
|---|---|
| Target issue | `AaKK87L3Pz3OZibHwEpG` |
| Pre-crash checkpoint | `workflow_checkpoint_e6a630af-4a0d-45a1-ac8d-9f04844cec1c` (`superstep: 5`) |
| Termination | `taskkill.exe /PID 15564 /T /F` at `2026-12-19T06:42:19.9778116Z` |
| Restart | `2026-12-19T06:42:30.6259733Z` against the same `.nightgate/nightgate.sqlite` |
| Recovery | `WORKFLOW_INTERRUPTED` → `WORKFLOW_RESUMED` straight at `superstep: 6` (`local_tests`) |
| Completed steps skipped | `input`, `discover`, `triage`, `triage_gate`, `patch_with_tirion`, `patch_gate` |
| Final status | `succeeded` (`12` supersteps, `13` checkpoints, ended `2026-12-19T06:42:46.590Z`) |
| Candidate commit | `b5f8d87d06ad04ac3defdf1f2d39382d481fed8e` (no duplicate commit created) |

## Timeline & Identifiers

- **Pre-crash outer discovery run:** `2352a003-4558-46a2-84ea-e949c46712fb`
- **Pre-crash issue run:** `262ef3a5-9bee-4e2b-9508-d465653e5bfd`
- **Persisted SQLite workflow run ID:** `workflow_run_4a7d1f10-bb0d-413c-9ada-16246bbc92f4`
- **Pre-crash checkpoint (`06:42:02.840Z`):** `completedNodeIds` = `["input", "discover", "triage", "triage_gate", "patch_with_tirion", "patch_gate"]`, `nextNodeIds` = `["local_tests"]`
- **Pause trigger (`06:42:02.850Z`):** `LOCAL_TESTS_STARTED` logged with `NIGHTGATE_DEMO_PAUSE_LOCAL_TESTS=1` (300-second demo-only hold)
- **Kill (`2026-12-19T06:42:19.9778116Z`):** Terminated `node.exe` PID `15564` (parent chain: `powershell.exe` `22920` → `node.exe` `4484` → `cmd.exe` `6884` → `node.exe` `15564`)
- **Post-restart outer discovery run:** `b5d61c30-6ae6-4a2a-ac30-5647f1ce52bf`
- **Post-restart issue run:** `fd274fe3-c365-4a46-b63c-3af335664a9c`
- **Recovery events:**
  - `2026-12-19T06:42:43.225Z` — `WORKFLOW_INTERRUPTED` (`previousRunId: workflow_run_4a7d1f10-bb0d-413c-9ada-16246bbc92f4`)
  - `2026-12-19T06:42:43.228Z` — `WORKFLOW_RESUMED` (`fromCheckpoint: workflow_checkpoint_e6a630af-4a0d-45a1-ac8d-9f04844cec1c`)
  - `2026-12-19T06:42:43.296Z` — `workflow.superstep.started` (`superstep: 6`)
  - `2026-12-19T06:42:43.302Z` → `06:42:44.456Z` — `LOCAL_TESTS_STARTED` → `LOCAL_TESTS_COMPLETED` (`succeeded`)
- **Final checkpoint:** `workflow_checkpoint_162fcfc1-74d1-499b-aedc-d75831c1eb12` (`superstep: 11`, all 12 nodes completed, `nextNodeIds: []`)

## Known Limitations & Scope Notes

- **Demo-only pause gate:** The 300-second pause existed strictly inside the disposable demo clone behind `NIGHTGATE_DEMO_PAUSE_LOCAL_TESTS=1` and is not committed to `main`.
- **No durable tool journal:** Because Omega does not maintain a durable tool journal, this test proves checkpoint-based recovery and skipping of already-completed nodes, not exactly-once execution if a crash occurs midway through an external tool call.
- **Transient vs. persisted workflow ID:** During recovery, the JSONL event stream emitted `workflowRunId: "workflow_run_bd207545-7113-4890-9992-2162f2017731"` while updating the persisted SQLite row `workflow_run_4a7d1f10-bb0d-413c-9ada-16246bbc92f4` in place.

## Evidence Artifacts

The following JSONL files and SQLite database are retained exclusively in the disposable demo clone (`C:\Users\risha\AppData\Local\Temp\NightGate-crash-demo-5c8ceaf0e60c421c82e213cccccfa9c3`) as provenance and are **not** committed to the original repository (`C:\Users\risha\OneDrive\Documents\NightGate`):

- `C:\Users\risha\AppData\Local\Temp\NightGate-crash-demo-5c8ceaf0e60c421c82e213cccccfa9c3\runs\2352a003-4558-46a2-84ea-e949c46712fb.jsonl`
- `C:\Users\risha\AppData\Local\Temp\NightGate-crash-demo-5c8ceaf0e60c421c82e213cccccfa9c3\runs\262ef3a5-9bee-4e2b-9508-d465653e5bfd.jsonl`
- `C:\Users\risha\AppData\Local\Temp\NightGate-crash-demo-5c8ceaf0e60c421c82e213cccccfa9c3\runs\b5d61c30-6ae6-4a2a-ac30-5647f1ce52bf.jsonl`
- `C:\Users\risha\AppData\Local\Temp\NightGate-crash-demo-5c8ceaf0e60c421c82e213cccccfa9c3\runs\fd274fe3-c365-4a46-b63c-3af335664a9c.jsonl`
- `C:\Users\risha\AppData\Local\Temp\NightGate-crash-demo-5c8ceaf0e60c421c82e213cccccfa9c3\.nightgate\nightgate.sqlite`
