---
name: slides
description: Build a presentation as an open-format .odp (plus PDF), render every slide to an image, look at it and fix layout before sharing. Use for any deck or slides request.
---

# /slides: open-format presentations

Deliver `.odp` (it opens in LibreOffice Impress, Keynote and PowerPoint) and a `.pdf`. Never write `.pptx` unless the user asks for it by name.

If you can't run shell commands (a Chat session), don't hand the commands to the user: say that Cowork needs Code, and ask them to start it from **Cowork** in the sidebar, which opens a Code session in the Container. You can still draft the outline and text.

1. Needs the office pack (`clank_pack_request` id `office` if `soffice` is missing).
2. Work in `/workspace/cowork/<short-name>/`. Plan the outline first: one idea per slide and at most about 6 short bullets.
3. Write the outline as `deck.md`: `# Title` starts a slide, `- ` bullets (indent two spaces for a sub-bullet), plain lines are paragraphs, one `![caption](images/x.png)` per slide puts a PNG or JPEG on the right, and `> ` lines are speaker notes. A first slide with no bullets becomes the title slide.
4. Build it with the tested helper, never by writing ODF XML yourself (hand-made files often won't open, and pandoc can't write .odp):
   `office-python /etc/opencode/skills/slides/make_odp.py deck.md deck.odp`
   It prints a warning for slides likely to overflow; split those. Edit `deck.md` and run it again for every change.
5. Call `clank_render_preview` on the `.odp`. Check **each slide image** for text running off the slide or overflowing its box, overlapping shapes, tiny text and low contrast. Fix the problems and render again. Don't share until every slide is clean.
6. Export the PDF with `soffice --headless --convert-to pdf deck.odp`. Then call `clank_share_file` with both files.
