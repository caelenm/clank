# Choosing a savings level

If your API charges for input with little or no prompt caching, try **Settings → Model endpoints → Input token efficiency mode**. Leave it off for ordinary provider compaction. The current defaults are 24,000 input tokens per request and 300,000 across the steps of one prompt. A zero budget disables that limit.

| Savings | Remote trimming target | Maximum intentional wait per request | Minimum predicted saving |
|---|---:|---:|---:|
| Background only | 100% | None | 1,500 tokens |
| When input high | 75% | 3 seconds | 1,000 tokens |
| Max | 50% | 15 seconds | 400 tokens |

These targets respect OpenCode's 8,000-token minimum trimming budget and the model window. Actual inputs can exceed a target. Choose Automatic or Trim to use request trimming. Local endpoints keep batch trimming and can cap their working window with a context profile.

## Optional compactor

1. Add an OpenAI-compatible helper endpoint and select its model. For OpenRouter use a specific model ending in `:free`. A free-tier API can still have quotas. Clank requests zero-price routing without provider fallback.
2. Under the **primary** endpoint's efficiency settings, pick the compactor. Review its address and hosting status before approving. A remote helper receives task excerpts, previous replies and tool results, potentially including private code. Pattern-based masking cannot identify all sensitive data.
3. Choose 64 or 128 output tokens, or Auto. Auto starts with 16 tok/s locally and 32 tok/s remotely, then uses the last reported output divided by total response time. It selects 128 when that estimate fits 12 seconds in Max or 4 seconds otherwise, and 64 in other cases. At 16 tok/s these take up to about 4 or 8 seconds of generation, plus loading and prompt processing. Start with Background only. For unknown prices only use **Treat as free** if you have independently confirmed the rate. Stored pricing can go stale. Refresh metadata before use.
4. Save. **Settings → Usage** shows reported primary and compactor usage separately. **Doctor** checks configuration. The replay and tool tests are optional and can incur charges.

The gateway stores up to 256 helper notes in memory. For verified regular Code sessions it also saves notes and hashed lookup keys in `summary-cache.json` in private gateway state. Notes can contain project details and outlive a deleted chat. Disk entries expire after 24 hours and are pruned hourly while running and on restart. Incognito sessions skip disk caching. Groups of eight older notes from one task can be summarized together, keeping the two newest detailed notes.

Clank keeps the original transcript. It replaces eligible older long plain-text replies and tool results in the outgoing request with a cached summary. The latest tool result, instructions and user messages stay intact at this stage. Identical results may be referenced once on remote calls. Error-like output bypasses helper summarization. The existing reader and Explore settings are independent.

Compaction is opportunistic. The gateway processes up to two new results per request, under a 4 MiB request cap. It prefetches the last completed plain-text reply and skips fenced code in replies and large or unsupported inputs. Older turns can reuse cached notes. It avoids local helper inference during local primary calls. Late results remain usable within the same unchanged task. Timeouts, invalid output, cooldowns and revoked approval leave the original result available. Remote helper jobs expire after 30 seconds. Local ones get 120 seconds for loading and generation. Local servers on a host share one inference lane by default. Set an identical device group across host aliases or distinct names for separate GPUs. The shorter wait limit controls how long the primary request may wait. Disabling efficiency stops new work and revokes its approval.

## Replay benchmark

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
