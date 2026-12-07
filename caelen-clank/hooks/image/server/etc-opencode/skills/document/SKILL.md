---
name: document
description: Write a real document (report, letter, essay, handout) as an open-format .odt or PDF, render it, look at it, fix it, then share it. Use for any document deliverable.
---

# /document: open-format documents

Open formats only: deliver `.odt` (editable) and, if useful, a `.pdf`. Never write `.docx` unless the user asks for it by name.

If you can't run shell commands (a Chat session), don't hand the commands to the user: say that Cowork needs Code, and ask them to start it from **Cowork** in the sidebar, which opens a Code session in the Container. You can still draft the outline and text.

1. Needs the office pack. If `pandoc` or `soffice` is missing, call `clank_pack_request` with id `office`.
2. Work in `/workspace/cowork/<short-name>/`. Write the **source as text**:
   - For most documents, write Markdown, then run `pandoc doc.md -o doc.odt`. Use `--reference-doc=ref.odt` for styles when the user gives a template.
   - For precise layout (letterheads, columns, print), write Typst (`doc.typ`), then run `typst compile doc.typ doc.pdf`.
   - To edit an existing `.odt`, change it with `office-python` and odfpy. For an imported `.docx`, convert it first: `soffice --headless --convert-to odt file.docx`.
3. Call `clank_render_preview` on the output and **look at every page**. Fix headings stranded at the bottom of a page, tables that overflow, broken images, blank pages and wrong fonts. Render again until it is clean.
4. Call `clank_share_file` with the `.odt` (and the `.pdf` if you made one). Keep the source files in the folder so later edits are easy.
