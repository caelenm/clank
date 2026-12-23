# Local-first roadmap

Version 0.4.33 introduced [input savings](efficiency.md), endpoint presets, context profiles and independent compactor, Explore and reviewer choices. The gateway owns helper approvals. Clank still uses OpenAI-compatible endpoints and the pinned OpenCode engine.

## Coding workflow

In a Code session with a Plan task list, edit the tasks and completion criteria, then choose **Approve plan and build**. Clank stores the approved plan in session metadata and sends the checklist to Build. The gateway can also capture a checkpoint after a background response. The idle session records a checkpoint with the objective, next task, recent reply, changed file names and branch. Resume checks the directory and branch and flags changed file counts. It cannot detect every external edit. Check the diff first.

Enter `/instructions` to inspect local file markers from the most recent observed system prompt and additional paths recorded in loaded history. The view applies subsequent OpenCode add, update and removal notices from loaded history. The gateway keeps the last set of paths for up to 128 sessions in memory. This view cannot verify that an instruction is still active after updates or compaction. It grants no repository permissions.

Use **Fork** on a user message to branch the conversation before that message. Both sessions use the same files. **Keep files** rewinds the conversation only. The existing rewind action also restores agent edits. For independent review choose a reviewer under Settings → Agents and enter `/review`. Confirm the model and directory before it opens a Plan session. Without a reviewer the command drafts a prompt.

## Remaining work in delivery order

Each row describes a separately testable change. Keep current Docker launchers and session formats usable during rollout. Run M2 and M3 independently once the measurement fixtures are ready.

| Milestone | Next changes | Release evidence |
| --- | --- | --- |
| M1 · Baseline | Extend the trimmer replay with timed chat, 40-step, 80-step and 500-message fixtures. Record startup, prompt latency, tool overhead, browser CPU and memory, container resources and installation bytes. | Commit raw local measurements, hardware and versions alongside the runner. Run each OpenCode patch against the pinned upstream source in CI. |
| M2 · Installation | Validate the new per-version registry pins, automatic startup recovery, optional LaTeX and speech images and [portable backups](recovery.md) on native hosts. | Anonymous AMD64 and ARM64 installs, interrupted pulls, failed upgrades and backup restores retain settings, files and sessions. No default source builds. |
| M3 · Efficiency | Compare the five modes in [the replay](efficiency.md) with simulated 16 tok/s, real local and explicitly capped OpenRouter runs. Extend the Qwen fixture to multiple real repositories. Check first-token timing, device contention, rewind cancellation, fidelity and combined OpenCode and gateway estimates against live usage. | Max reduces paid inputs by at least 30% over 0.4.32 with at most five percentage points of completion loss. Check 0/3/15 second wait limits, exact diagnostic recall and zero unauthorized or paid helper calls during pricing changes, rate limits and offline transitions. |
| M4 · Local models | Verify profile-guided tool selection, task sizing, instruction updates, model unload warnings and connectivity fixes across providers. | Test all six connection presets, a chat-only model, failed authentication, small windows and an interrupted model switch. |
| M5 · Coding | Extend the existing tracked-file discard to conflict-aware file-only rewind, per-file acceptance and test-result links. Revalidate file contents at resume. | Restart during a build, redirect work, edit files externally, then exercise fork and each rewind mode. Preserve unrelated edits and original history. |
| M6 · Performance | Profile paged history and implement viewport rendering, incremental streaming and shared activity events where traces show remaining costs. | With 500 messages, halve initial rendering time and cut idle polling by 75% from M1. Preserve the scroll anchor and test hidden-tab reconnects. |
| M7 · Runtime (on hold) | On hold: the container stays the single isolation backend, and extra runners would be a second runtime to maintain. Was: prototype isolated WSL2, Lima and rootless Linux runners alongside existing Docker and remote connections. Implement lifecycle, limits, logs, migration and removal. | Test startup under 15 seconds warm, isolation, local inference, shared folders with Unicode and spaces, backup and rollback on each desktop before changing defaults. |
| M8 · Stabilization | Run one release candidate on Windows, macOS, Linux, Docker and Umbrel. Publish the compatibility matrix, migration notes and redacted Doctor samples. | Complete install → local model → plan → edit → review → recover → reconcile usage. Also smoke-test Chat, Cowork, voice, knowledge and MCP. Record failures by platform before promotion. |

The [synthetic input estimates](efficiency.md) cover trimming only. Live charges, completed task quality and desktop timing targets still need measurements.

See [Contributing](../CONTRIBUTING.md) for build and verification instructions.
