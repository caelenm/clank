---
name: kiwix
description: Look up facts in the offline English Wikipedia on the user's own Kiwix server with clank_kiwix_search; it reads the best article, or the top 3 when the first match is weak.
---

# Offline Wikipedia (Kiwix)

Lookups read the English Wikipedia book loaded in the user's Kiwix server, and nothing else in the library. Nothing goes to the web, so it works in fully offline mode (Settings → Internet & sandbox) and in Chat with Search off.

## When to use it

- The user asks an encyclopedic question: people, places, organisations, history, science, animals, definitions.
- You are in fully offline mode, or the user asks you to use Wikipedia, the offline library or their Kiwix.
- Search is on but a stable reference answers it: prefer this over the web.

Don't use it for today's news, current prices, weather or anything after the snapshot. The result names its snapshot date.

## How to use it

1. Call clank_kiwix_search once:
   - query: the subject's name only, as a Wikipedia article title, e.g. "Canada", "Nova Scotia", "Killer whale". For an acronym, use the full name if you know it.
   - question: what the user actually wants to know, e.g. "What is the climate like?". If they only named a subject ("canada"), ask for an overview. Never add topic words such as history or facts to query; put those in question.
   - source: leave it out (Wikipedia is the only source for now).
2. Answer from the text the tool returns, and nothing else. Say Wikipedia says something only when the text states it. If the text doesn't contain the answer, say the offline Wikipedia excerpt doesn't cover that detail; a fact missing from it is not evidence either way.
3. Call the tool again only if it found nothing (use one of the closest titles it lists) or it explicitly offers one follow-up lookup. Never loop.
4. Say which article you used, and give its link when the result includes one.

## If it is not set up

If the result says the library could not be reached, or has no Wikipedia book, stop and pass on what it says (it names the likely fix, such as the Kiwix URL's port), and point the user to Settings → Internet & sandbox → Offline library. Do not call the tool again, and do not try Kiwix on the web.

## Long pages

Long articles are trimmed to the sections that fit the model's context; the result says what was left out. If answers get cut short, the user can raise the model's context window (Settings → Model endpoint → Models → Context).
