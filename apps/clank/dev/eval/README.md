# Eval gate

Runs the same tasks with two Clank builds, on the same model and settings, and accepts the change only if it improves pass rate or cost. See [CONTRIBUTING.md](../../../../CONTRIBUTING.md) for which changes need it.

```sh
uv tool install harbor==0.31.0
node apps/clank/dev/eval/run.mjs --endpoint https://host/v1 --model <id> --key-env MY_KEY \
  --context 128000 --rates 0.5,0.05,2 --max-usd 10
```

This compares your working tree with `origin/main` on the 12 tasks in `tasks.json`, three runs each: 72 runs. The options are at the top of `run.mjs`. It needs Docker, git and Node 22+. Task images come from Docker Hub.

**Spending.** `--max-usd` is required. Every model call goes through `meter.mjs`, which holds the key, pins the model and refuses calls that would pass the cap. If the cap cuts a run short there is no verdict. The task text and everything the agent reads goes to the endpoint you name.

**Tasks.** They come from [Terminal-Bench 2.0](https://github.com/laude-institute/terminal-bench-2), through [Harbor](https://github.com/harbor-framework/harbor). They were chosen before any run, for short time limits, 2 GB of memory or less, and a mix of coding, debugging, git and data work. Don't change the list to suit a result; if it has to change, compare again from `main`.

**Verdict.** A change is accepted if either holds:

- at least 3 more passes
- the median task costs at least 5% less, with at most 1 pass fewer

The result must also be one that two identical builds would rarely produce by chance (5% or less). Agent runs vary so much that without this check, a build compared with itself would often be accepted. The price is that 12 tasks only show large effects, so a small real gain is usually refused.

**What it covers.** The patched OpenCode server, with the settings Clank gives it. The gateway's background summaries, the web UI and Clank's own tools and skills are not part of it.

`compare.mjs <folder>` prints the report of an earlier run again. To check the runner itself without a real model:

```sh
node apps/clank/tests/mock-llm.mjs 11533 &
node apps/clank/dev/eval/run.mjs --base HEAD --endpoint http://127.0.0.1:11533/v1 --model mock-priced \
  --context 128000 --rates 1,0.1,4 --max-usd 5 --path apps/clank/tests/fixtures/eval --samples 1
```

`write-file` passes and `impossible` fails on both builds, and the change is refused.
