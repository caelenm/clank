# Contributing to Clank

Start from `main`. The [architecture and test guide](apps/clank/README.md) describes the gateway, OpenCode server, web UI, egress, MCP and speech services. Change canonical sources under `apps/clank`. Review the [roadmap](docs/roadmap.md) and [model guidance](docs/efficiency.md).

## Local checks

Run from the repository root on Linux or WSL with Node 22+ and Bun 1.4.4.

```sh
node --test apps/clank/tests/*.test.mjs
bash apps/clank/tests/test-installer.sh
(cd apps/clank/web && bun test src)
sh apps/clank/dev/sync-store.sh
git diff --check
```

The full frontend build uses the OpenCode workspace dependencies. Follow the pinned checkout and filtered install in the Dockerfile. Apply patches in lexical order. Run `bun run typecheck` and `bun run build` in the resulting `packages/clank-web`. From `packages/core`, set `CLANK_OUTLINE_MODULE` to the absolute path of Clank's `server/outline.mjs` and run `bun test clank-` to check the patch stack and benchmark.

## Releases

The Umbrel app manifest is the version source. Regenerate the store and desktop packages together. Include generated diffs with the change. Verify all desktop image manifests against the same commit, test anonymous pulls and run the platform install checks before promoting a release. Keep the previous release available for rollback.

For a model compatibility report, include provider software, model ID, context window, hosting type and observed tool behavior. For performance changes report input and output separately, fixture length, hardware and elapsed time. Omit credentials, private prompts and repository contents. Use mock inference in CI. Live tests need a spending limit and approval for every provider receiving task data.
