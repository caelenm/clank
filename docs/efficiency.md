# Managing context

Open **Settings → Model endpoints** and choose the endpoint that runs your task.

- **Self-hosted** models always trim in batches to keep the prompt prefix stable. The local profile limits the working window. No summarizer runs for local requests.
- **Remote** models default to **Trim only**. Use **Request target** to set the working window. From 10–95%, the percentage applies to the smaller of 64,000 tokens and the model window. At 25% a million-token model targets 16,000 tokens per call. The default is 50%. Choose 100% to use the full window. Clank uses 24,000 tokens for unknown windows and a minimum target of 8,000 where supported. Protected instructions and tool definitions can exceed this target. Lowering the slider cannot eliminate fixed overhead.

The slider controls individual requests. Clank no longer pauses a task after 300,000 cumulative input tokens. Long runs can cost more. Check **Settings → Usage** for primary and helper calls.

## Optional summaries for remote endpoints

1. Configure a self-hosted model or refresh model metadata for a remote endpoint publishing zero rates. For OpenRouter use a specific model ending in `:free`. Clank requests zero-price routing without provider fallback. Stored metadata can go stale.
2. On the primary remote endpoint choose **Trim + summarize**. Picking a summarizer turns it on; for one on someone else's service Clank asks first. It receives task excerpts, earlier replies and tool results, potentially including private code. Masking cannot identify every secret.
3. Save and start a new remote session. If an address changes later, or after an upgrade, the setting says that it stopped and offers to turn it back on. A remote helper requires verifiable history on the same remote endpoint. Mixed, forked, incognito and unverifiable sessions fall back to trimming. Offline mode blocks remote helpers.

Near 80% of the target the gateway can submit one batch of up to four older results from one task. It skips diagnostic output and keeps the latest tool result. Summaries run in the background and become available on subsequent requests. Clank skips rejected batches for five minutes. At 16 tokens per second a 128-token summary takes about eight seconds plus prompt processing. Local helpers yield to primary work on the same device group.

Only outgoing requests change. Original history remains available through `context_recall`. The gateway keeps up to 256 notes in memory and can store notes with hashed keys for verified regular sessions in `summary-cache.json` for 24 hours. Notes may outlive a deleted conversation.

## Large-window regression test

Patch 0014 replays 71 synthetic coding steps with 7,700 fixed tokens on a one-million-token model at 25%. Estimated total input fell from 8,436,853 to 897,231 tokens. The test checks tool pairing and the latest result at every step. It does not measure live invoices, answer quality or helper performance.

## Historical replay benchmark for the previous savings modes

The fixture in patch 0012 uses the actual patched trimmer, a synthetic file-reading loop, 2,500 tokens of fixed overhead and a 24,000-token budget. The disabled column counts full history without simulating provider compaction. The v0.4.32 column uses the original budget policy. No helper calls, provider invoices, model answers or task quality are simulated by this table.

| Steps | Untrimmed | v0.4.32 | Background | High | Max |
|---:|---:|---:|---:|---:|---:|
| 1 | 6,456 | 6,456 | 6,456 | 6,456 | 6,456 |
| 40 | 3,393,376 | 572,556 | 572,556 | 470,390 | 344,980 |
| 80 | 13,291,484 | 1,227,044 | 1,227,044 | 1,018,836 | 712,905 |

### Local helper experiment

Run `node apps/clank/dev/bench-helper.mjs` for a simulated helper. For real inference, set `CLANK_BENCH_URL` to a local OpenAI-compatible base ending in `/v1`, set `CLANK_BENCH_MODEL`, then add `--local`. This sends only a synthetic file listing with one relevant constant to the specified server. The primary is simulated by default. Add `--local --answer` to evaluate a one-line edit on the same local server after the helper completes. The test requires an exact answer and never executes the generated text. This isolates helper quality from the normal same-device scheduling policy. The default rate is a hypothetical USD 1 per million input tokens with free output. Set `CLANK_BENCH_USD_PER_MILLION` to simulate another rate. Savings compare two primary requests to two uncompressed requests and assume no helper charge. A second request follows helper completion to measure reuse.

On 2026-12-13 the Ollama qwen4:latest test retained src/cache.ts:42, CACHE_LIMIT, 256 and the exact test failure in all modes. Local Qwen helpers on port 11434 use zero temperature and disabled reasoning. Earlier trials exhausted the 128-token limit with reasoning enabled.

| Mode | Estimated first / repeat primary tokens | Reported helper in / out | Helper duration | Intentional wait |
| --- | --- | --- | --- | --- |
| Disabled or 0.4.32 | 1978 / 1978 | 0 / 0 | 0 | 0 |
| Background | 1978 / 270 | 1861 / 86 | 8255 ms | 0 |
| High | 1978 / 270 | 1861 / 86 | 2800 ms | 0 |
| Max | 270 / 270 | 1861 / 86 | 2746 ms | 2746 ms |

A second run with `--local --answer` asked Qwen to double the constant. All five modes returned `src/cache.ts:42 CACHE_LIMIT = 512`. The local primary reported 1,808 input tokens without substitution and 164 with a cached note. At the hypothetical rate above, that is $0.001808 and $0.000164 respectively for the final answer. Each helper used 1,861 input and 86 output tokens. Total local computation increased for a single reuse. First-token latency ranged from 113 ms on a warm prompt to 22.65 seconds on the first request. These sequential runs share caches.

High and Max reused 1857 cached prompt tokens on the local server. The task fit below High's blocking threshold. These results isolate helper substitution and do not predict complete coding-task costs or accuracy.

Usage combines OpenCode's message-token difference with the gateway's estimated replacement savings for eligible efficiency requests. The gateway removes the internal estimate header before forwarding. Large requests that bypass buffering and older usage records can lack the OpenCode component. These estimates exclude changes to tool schemas and fixed instructions. Calls without provider usage data cannot contribute to reported totals.
