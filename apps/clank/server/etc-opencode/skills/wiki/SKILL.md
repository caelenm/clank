---
name: wiki
description: The same offline Wikipedia lookup as the kiwix skill, under the shorter /wiki name: clank_kiwix_search in the English Wikipedia book on the user's own Kiwix server.
---

# /wiki: offline Wikipedia

/wiki is the short name for the same lookup as /kiwix: call clank_kiwix_search with query set to the subject's name only (a Wikipedia article title, no extra keywords) and question set to what the user wants to know. It reads the English Wikipedia book in Kiwix, returns the best article's intro and the sections that answer the question (or the top 3 articles when the first match is weak), and nothing from the web.

Answer only from the returned text, cite the article it names, and follow the kiwix skill's rules: one call per subject, again only if nothing was found or the result offers one follow-up.

If the tool says the library could not be reached or has no Wikipedia book, pass on what it says (it names the likely fix) and point the user at Settings → Internet & sandbox → Offline library. Don't call it again.
