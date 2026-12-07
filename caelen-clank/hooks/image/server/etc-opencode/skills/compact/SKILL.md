---
name: compact
description: When to suggest /compact, and how to write a summary that the next model turn can carry on from.
---

# Compact

A long conversation eventually fills the model's context window. opencode then writes a summary,
keeps the last part of the conversation as it is, and continues from there; until then, the whole
transcript is still in the chat, so compacting loses nothing you can see, only what the model has
loaded.

## When to suggest it

- The user's next task needs room: a large file, a long log, several repositories at once.
- A conversation has wandered through many attempts and only the latest decisions matter.
- The user says the model is forgetting earlier instructions, or that replies are getting slower.

Type `/compact` in the message box to do it now. Clank also does it by itself, before a turn, once
the conversation is about 90% of the model's window (Settings → Model endpoint → Compaction).
Don't claim to have compacted anything yourself: only `/compact` or the automatic pass does it,
and both leave a "Context compacted" line in the chat.

## How to write the summary

When asked to summarize a conversation for a resumed turn, write it for the model that continues,
not for a person reading it later. Keep it terse and factual, in this order:

1. **Goal**: what the user is trying to achieve, in one or two sentences.
2. **Decisions**: what was chosen and why (libraries, approaches, naming), including options that
   were ruled out, so they aren't proposed again.
3. **Files**: the paths that matter, what each holds now, and anything changed or left dirty. Give
   exact paths and function names rather than descriptions of them.
4. **Done**: what already works, and how it was checked (tests, builds, commands).
5. **Open tasks**: what is still to do, in order, with any error messages verbatim.
6. **Constraints**: preferences, conventions and instructions the user gave that must survive.

Leave out: small talk, restatements of the request, tool output that has already been applied, and
speculation that was dropped. Quote error text only where it is still being fixed.

Keep it short: what is left after compaction (summary plus the latest messages) should stay under a quarter of the model's context, or 16k tokens when its size is unknown. A summary of a few hundred to a couple of thousand words is plenty for a long session.
Shorter is better as long as the five parts above are all there.
