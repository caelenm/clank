# Long conversations

Every step an agent takes (a read, a command, an edit) sends the whole conversation to the model again. Left alone, a long task costs more with each step and in the end no longer fits the model's window. **Settings → Model endpoints** decides what Clank does about it, for each endpoint.

| Setting | Choices | Default |
| --- | --- | --- |
| At the limit | Summarize the conversation, or trim old tool output | Summarize for remote endpoints, trim for self-hosted ones |
| Summarize with | The chat's own model, or any model you have set up | The chat's own model |
| Context limit | 16,000 to 1,000,000 tokens per request | 64,000 |

One more setting holds for every endpoint: **Pause after this many steps** (100). When a single message sets off that many, the agent stops, says where it is and waits for you to continue. 0 turns it off.

## Summarizing

At the limit the summarizer reads the whole conversation and records the goal, your requirements, decisions, the state of the work, the next step and the files that matter. The chat goes on from:

- that summary, up to about 4,000 tokens
- your own messages, word for word, up to about 6,000 tokens. The first and the newest stay when they don't all fit.
- the latest work, about 12,000 tokens, as the tool calls and results it was. A very long result is shortened, with a note that says so.

Those sizes are for a 64,000 limit and scale with it. The next summary updates the last one. The chat shows a line where it happened, with the model that did it; click it to read the summary. Your full history stays in the chat, and the agent can search it with `context_recall`. `/compact` summarizes right away.

If the summarizer fails, the chat's own model does it. If that fails too, older steps are cut to a list of what was done and the work goes on. The line in the chat says so.

**Privacy.** The summarizer sees whole conversations, code and command output included. Picking a model on someone else's service asks you first. On the way there Clank masks the passwords, keys and tokens it recognises and leaves out pictures, your saved memories and instruction files. Masking can miss a secret. A chat that has replies from another endpoint, such as one that began on your own hardware, stays with its own model. So does an incognito chat, and every chat while the service has a new address you haven't agreed to or fully offline mode is on.

**Size.** A summarizer that holds less than the context limit can't read a whole conversation, so the oldest parts are cut first. Settings warns about that and offers a limit that fits.

**Cost.** A summarizer is billed like any other model and shows under its own name in **Settings → Usage**. The chat's own model can read most of the conversation from the provider's prompt cache; another model reads it at full price, once per summary.

**Why real steps.** opencode puts the latest work into the summary as text. On 2026-12-23 the moment after a real summary was replayed on qwen4 (56B, Ollama), with one file of six still to read. This counts how often the model went straight to that file:

| What it was given | Right next step |
|---|---:|
| The whole conversation, no summary | 12 of 12 |
| Summary, latest work as text | 5 of 10 |
| Same summary, latest work as real steps | 12 of 12 |

With text it mostly read files again. Twice in about 20 tries, counting a variant with clearer notes, it made up the value it had not read yet. This is one model at one moment of one task.

## Trimming

Trimming calls no model. Old file contents and command output make way for one line each, the oldest steps are left out, and a short ledger lists the files touched and the last commands. It happens rarely and in big cuts, so the start of the prompt stays the same between them and the server's prompt cache is reused. The agent forgets more than with a summary.

## Choosing a limit

A lower limit costs less per step. A higher one lets the agent see more of its own work, so it repeats itself less. A model with a smaller window uses that window instead, and one whose window is unknown is treated as 32,000 tokens.

This table replays one request of 600 made-up steps (about 640,000 tokens of history, 8,000 fixed). *Whole results* is how many tool results the model still sees in full, on average.

| | Whole results | Uncached input | All input |
|---|---:|---:|---:|
| 0.4.36 default (trimmed every few steps, to 32k) | 7 | 2.1M | 16.2M |
| Trim at 64k (128k model) | 31 | 1.2M | 27.8M |
| Summarize at 64k | 29 | 0.8M | 25.0M |
| Summarize at 100k | 46 | 0.7M | 35.7M |

The trim rows run Clank's trimmer; the summarize rows model it and leave out the summaries' own cost (0.9M tokens read at 64k). Nothing here measures answer quality, a real provider's cache or a real bill. Where cached input is cheap, summarizing at 64k costs less than 0.4.36 did. On a plan that counts all input the same, it costs more per step and pays off only by needing fewer steps.

## Coming from 0.4.36

The percentage slider, savings levels, Trim + summarize, local context profiles and device groups are gone. Remote endpoints now summarize with the chat's own model. A slider you had moved keeps its size: 25% becomes 16,000 tokens (the least allowed), 75% becomes 48,000 and 100% the largest window among the endpoint's models. The old default of 50% becomes the new default, 64,000. A summarizer on your own hardware is kept; one on another service has to be picked again, because it now reads whole conversations. Self-hosted endpoints keep trimming: *Lightweight*, *Balanced* and *High throughput* became limits of 16,384, 32,768 and 131,072 tokens, and *Automatic* became 64,000.
