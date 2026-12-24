# Search and navigation performance report

The largest measured improvement was a **54× speedup for a common session search** in a controlled benchmark. Rare searches improved about 6×. The browser loaded a 500-chat sidebar 18% faster at the median. These measurements cover the gateway and web UI on the same Windows machine, using commit `3dca366` as the baseline.

## Measurements

| Workload | Baseline | Updated | Change |
| --- | ---: | ---: | ---: |
| Cold search, every session matches | 3,877.3 ms | 71.7 ms | 54.1× faster |
| Cold search, one match | 3,720.9 ms | 605.8 ms | 6.1× faster |
| Cold search, no match | 3,721.3 ms | 612.8 ms | 6.1× faster |
| Message reads for the common query | 500 | 54 | 89% fewer |
| Recents, first request through layout | 134 ms | 110 ms | 18% less time |
| Session rows mounted across five pages | 1,500 | 500 | 67% fewer |
| Main JavaScript bundle, gzip | 192.59 kB | 194.65 kB | +2.06 kB |

**Search methodology.** Five runs per query with a fresh cache, 500 synthetic sessions and one message each. A Node timer requested a 2 ms delay per message read. Windows timer scheduling made the actual waits longer. Each run checked the IDs and order returned. The benchmark isolates the gateway search function and excludes typing debounce, network transport, real database contention and rendering. Cold searches with few matches still read all 500 sessions. A busy server or very large messages could reduce the concurrency benefit.

**Browser methodology.** Nine new pages per production build in headless Chromium with Playwright intercepting requests. The fixture supplies five pages of 100 chats and 12 models. A mutation observer counts added session buttons. Timing starts at the first session-list fetch and ends with a layout read in the next animation frame after all 500 rows appear. Browser scheduling varied, with occasional first runs around 1.5 seconds on both builds. The table uses medians. This does not measure full cold startup or guarantee frame rates.

## Changes

- Search checks the complete session listing for incognito parents before reading messages, sorts newest first and reads up to six histories at a time per query. It stops at 50 hits. Concurrent searches share pending reads for the same revision. Errors allow a retry and missing sessions leave the cache.
- The search dialog cancels obsolete requests, clears old hits immediately and distinguishes pending, empty and failed searches. The gateway checks for disconnects between batches. Reads already in progress can finish. Down Arrow focuses the first result and Enter opens it.
- Recents keeps groups and rows keyed by directory and session ID. Adding a row no longer copies its group. Route changes update the affected selections. Session loading starts alongside settings and repository discovery. A failed delete leaves the session and its worktree alone.
- The model picker indexes endpoint metadata by provider and model ID. Lists over eight models can be filtered by model name, ID or endpoint. Menu triggers toggle closed. Keyboard navigation supports arrows, Home, End and Escape. Dialogs contain Tab focus, restore focus on dismissal and default destructive confirmations to Cancel.
- Session actions are available by touch, keyboard and right-click. Mobile Settings uses a section picker. Switching sections resets content scroll. Collapsed sidebars and content behind the phone drawer are inert. Desktop collapse avoids resizing the transcript every animation frame. Menus and dialogs animate briefly, the phone drawer uses a transform, and reduced-motion preferences disable these effects.

## Verification and reproduction

- Web typecheck, 41 Bun tests and Vite production build passed in the locally cached Clank upstream workspace. Both builds warned that the upstream base config `@tsconfig/bun/tsconfig.json` was missing.
- The gateway CI test list passed 201 tests in the local gateway container. The one skipped Chromium streaming test passed separately on the host. Added tests cover ordering, read limits, privacy across pages, cursor handling, overlapping queries, cache invalidation, retry and cancellation.
- The Playwright flow passed against the final production bundle at desktop and 390 × 780 viewport sizes. It exercises model filtering and selection, menu toggling, focus, destructive cancellation, search, Chat/Code switching, mobile actions, reduced motion, Settings and drawer dismissal.
- Compared the packaged web source and gateway files against the application sources by SHA-256. The full live Docker stack, physical phones, other browser engines and model inference were outside these tests. No tested regression was observed. The results do not establish an application-wide 10× speedup or a guarantee of zero regressions.

From the repository root, run the following with Playwright and Chromium available and the web package built in its upstream workspace. Substitute the path to the production bundle as needed.

```sh
node apps/clank/dev/bench-search.mjs
node --test --test-name-pattern="search " apps/clank/tests/gateway.test.mjs
node apps/clank/tests/navigation.cjs apps/clank/web/dist
node apps/clank/tests/navigation.cjs apps/clank/web/dist --bench
```

For the baseline, run the same browser benchmark against a build of `3dca366`. The search benchmark accepts an optional module path relative to the benchmark file. For the original implementation, wrap the block from `const searchCache` through `searchSessions` in that revision's `gateway.mjs` in an exported `createSearch(serverApi)` factory returning `searchSessions`, with the same `isIncognito` predicate in scope.
