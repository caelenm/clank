# diagram-design in clank

Vendored from https://github.com/cathrynlavery/diagram-design (MIT, `LICENSE.txt`) at commit
8a6398c954b61fd98e0a7cfbd4f384ec10e1b7d6 (v2.6), `skills/diagram-design/`.

Left out:

- `assets/example-*.html` (about 4.9 MB of worked examples). The references describe each type in full;
  the four import references name an example file that isn't here.
- `scripts/report_issue.py`: it files GitHub issues with details from the user's machine.

Changed: section 13 of SKILL.md (no issue reporter), a new section 14 (fonts, PNG via
rsvg-convert, sharing files in clank), and a shorter `description` (the original lists every
diagram type, about 300 tokens that rode along in every model request). Everything else is as
published.

To update: copy `skills/diagram-design/` from a newer commit, drop the same files, re-apply sections
13 and 14, and update the commit above.
