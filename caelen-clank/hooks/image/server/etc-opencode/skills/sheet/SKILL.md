---
name: sheet
description: Build or edit a spreadsheet as an open-format .ods with real formulas, recalculate it, render it to check, then share. Use for any spreadsheet, budget, table or tracker.
---

# /sheet: open-format spreadsheets

Deliver `.ods` (plus a `.csv` of each sheet if the user wants raw data). Never write `.xlsx` unless the user asks for it by name. To read one they gave you, convert it first: `soffice --headless --convert-to ods file.xlsx`.

If you can't run shell commands (a Chat session), don't hand the commands to the user: say that Cowork needs Code, and ask them to start it from **Cowork** in the sidebar, which opens a Code session in the Container. You can still draft the outline and text.

1. Needs the office pack (`clank_pack_request` id `office`).
2. Work in `/workspace/cowork/<short-name>/`. Never write ODF XML yourself: hand-made files often won't open.
3. Write the data as `book.csv` (comma-separated, header row first) with **formulas, not computed numbers**, in the usual spreadsheet syntax: `=SUM(B2:B10)`, `=B2/B5`. Quote any text that contains a comma.
4. Turn it into a live spreadsheet. LibreOffice reads the formulas as formulas (the `true` at the end turns that on):
   `soffice --headless --infilter="CSV:44,34,76,1,,1033,false,true,false,false,false,-1,true" --convert-to ods book.csv`
5. Recalculate and check the values: `soffice --headless --convert-to "csv:Text - txt - csv (StarCalc):44,34,76,1,,0,false,true,false,false,false,-1" --outdir check book.ods`. Read `check/*.csv` back and look for `Err:`, `#NAME?`, `#REF!`, `#DIV/0!` and totals that look wrong; fix `book.csv` and repeat.
6. Optional polish (bold header, column widths, number formats): open `book.ods` with odfpy under `office-python`, change styles only, and save. Run step 5 again afterwards.
7. Call `clank_render_preview` to see the layout: columns cut off with `###`, unreadable widths.
8. Call `clank_share_file` with the `.ods`.
