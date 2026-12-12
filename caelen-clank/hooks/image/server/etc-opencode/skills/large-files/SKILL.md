---
name: large-files
description: How to build or change a file bigger than your context (a long single-file app, a big module, a long document) and how to keep long builds on track when older steps get trimmed.
---

# Large files and long builds

Your context holds the conversation, not the files. A file only takes room when you read it or
write it whole, and every whole read or write of a big file stays in your context until it is
trimmed. On a model with a small window, that is what makes long builds lose track. Work so the
file on disk is the source of truth and your context holds only the part you are changing.

## Reading a big file

1. Call `clank_file_outline` first: it lists functions, classes and headings with their line
   ranges, plus the line count and a fingerprint. A `read` of a whole file too big for your input
   budget returns this outline instead of the file.
2. Read only the part you need with `read` and `offset`/`limit` (around 150 lines at a time; a
   read longer than your budget allows stops early and says where to continue).
   Use `grep` to find a name before reading around it.
3. Don't read the whole file again to check one change: read the lines you changed.

## Building a big file

1. Write a skeleton first: imports, the main types, and every function as a stub with a one-line
   comment of what it will do. Keep that first `write` short.
2. Fill it in one function or section at a time with `edit`, not by writing the whole file again.
   An `edit` costs only the lines it changes; a full `write` costs the whole file every time.
3. Run the tests or the build after each section, not only at the end, so errors stay small.
4. If the file passes a few thousand lines, split it into modules unless the user asked for a
   single file.

## Keeping track over many steps

- Keep `todowrite` current: one task per section, one in progress at a time. When older steps are
  trimmed, the todo list is carried over in full, so it is your plan when the details are gone.
- When the context is trimmed, a ledger at the start lists the original request, the files you
  touched (with line counts and fingerprints), the last commands and how they ended, your todo
  list and notes from the steps left out. Trust it, and the files on disk, over your memory of
  older output.
- After a read or a command, write a line or two of what you learned (names, line numbers, the
  error). On a remote endpoint with an input budget, only the newest step's raw output stays;
  older steps keep what you wrote about them.
- Earlier output that was cut can be found again: `context_recall` with words to search, or with a
  `messageID` (named in the trimmed step) to read that message whole, a page at a time.
- Before you say the work is done, run the tests or the build once more on the file as it is on
  disk.
