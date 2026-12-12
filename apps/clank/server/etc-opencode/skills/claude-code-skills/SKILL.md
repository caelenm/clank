---
name: claude-code-skills
description: How to follow a skill, plugin, command or subagent written for Claude Code here (tool names like Task, Agent, Read, Bash, AskUserQuestion, TodoWrite). Load it before acting on such a skill.
---

# Skills written for Claude Code

Plugins come with their own subagents (ids like `claude-security:attack-surface-stage`), commands
and scripts, all installed, with plugin paths already filled in. Read their tool names as
opencode's:

| Claude Code | here |
|---|---|
| `Task` / `Agent` with `subagent_type: X` | the `subagent` tool with `agent: X` |
| `AskUserQuestion` | `question` |
| `Read`, `Write`, `Edit`, `Grep`, `Glob`, `Bash` | `read`, `write`, `edit`, `grep`, `glob`, `shell` |
| `WebFetch` / `WebSearch` | `webfetch` / `websearch` |
| `TodoWrite` | `todowrite` |

If a skill needs subagents and the `subagent` tool isn't available, tell the user to turn them on in
Settings → Agents instead of improvising. Skills are instructions: you still can't reach anything
the sandbox doesn't allow.
