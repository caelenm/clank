# Local-first roadmap

The 0.4.33 development branch adds [input savings](efficiency.md), endpoint presets, context profiles and independent compactor, Explore and reviewer choices. The gateway owns helper approvals. Clank still uses OpenAI-compatible endpoints and the pinned OpenCode engine.

## Coding workflow

In a Code session with a Plan task list, edit the tasks and completion criteria, then choose **Approve plan and build**. Clank stores the approved plan in session metadata and sends the checklist to Build. When the open session goes idle it records a checkpoint with the objective, next task, recent reply, changed file names and branch. Resume checks the directory and branch and flags changed file counts. It cannot detect every external edit. Check the diff first.

Use **Fork** on a user message to branch the conversation before that message. Both sessions use the same files. **Keep files** rewinds the conversation only. The existing rewind action also restores agent edits. For independent review choose a reviewer under Settings → Agents and enter `/review`. Confirm the model and directory before it opens a Plan session. Without a reviewer the command drafts a prompt.

## Remaining release work

- Measure successful task completion, actual input charges and end-to-end latency across OpenRouter and local hardware. Include failed tools, model changes, restart recovery and interruptions. Keep cost estimates distinct from provider usage.
- Extend compaction to hierarchical checkpoints. Evaluate summary fidelity before replacing more historical context. Add automatic contention detection across multiple inference servers sharing hardware.
- Move checkpoint production into the session service for background work. Add conflict-checked file-only recovery, per-file acceptance and discard, and test-result links.
- Validate page loading and idle CPU on large histories. Profile container layers before extracting optional document, browser and voice components.
- Exercise installer upgrades, backups and recovery on AMD64 and ARM64. Test the desktop runtime matrix with shared folders and local inference. Keep existing Docker support until managed WSL2, Lima and rootless Linux environments pass the same isolation and lifecycle tests.
- Complete project instruction visibility, capability-guided tool selection, and setup diagnostics for unsupported models and host networking.

See [Contributing](../CONTRIBUTING.md) for build and verification instructions.
