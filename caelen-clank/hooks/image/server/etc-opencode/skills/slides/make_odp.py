#!/usr/bin/env python3
"""Markdown outline -> a valid 16:9 .odp (OpenDocument presentation), with odfpy.

    office-python /etc/opencode/skills/slides/make_odp.py deck.md deck.odp

The outline, one slide per `# ` heading:

    # Title of the slide          a slide; the first slide with no bullets is a title slide
    Subtitle or a short paragraph  plain lines are paragraphs
    - bullet                       "- " or "* " bullets; indent two spaces per level
      - sub-bullet
    ![caption](images/chart.png)  one image per slide (PNG or JPEG), placed on the right
    > speaker note                 lines starting "> " become the slide's notes

Writes nothing but the .odp, prints one line per slide with a warning when it is likely to
overflow, and exits non-zero on a bad outline. Render it with clank_render_preview to check.
"""
import os
import re
import struct
import sys

from odf.draw import Frame, Image, Page, TextBox
from odf.opendocument import OpenDocumentPresentation
from odf.presentation import Notes
from odf.style import (
    DrawingPageProperties,
    GraphicProperties,
    MasterPage,
    PageLayout,
    PageLayoutProperties,
    ParagraphProperties,
    Style,
    TextProperties,
)
from odf.text import P

W, H = 28.0, 15.75  # cm, 16:9
MARGIN = 1.2
MAX_BULLETS = 7
MAX_CHARS = 420


def image_size(path):
    """(width, height) in pixels for PNG and JPEG, else None."""
    with open(path, "rb") as f:
        head = f.read(26)
        if head.startswith(b"\x89PNG\r\n\x1a\n"):
            return struct.unpack(">II", head[16:24])
        if head[:2] == b"\xff\xd8":
            f.seek(2)
            while True:
                marker = f.read(2)
                if len(marker) < 2 or marker[0] != 0xFF:
                    return None
                if marker[1] in (0xC0, 0xC1, 0xC2):
                    f.read(3)
                    h, w = struct.unpack(">HH", f.read(4))
                    return w, h
                (length,) = struct.unpack(">H", f.read(2))
                f.seek(length - 2, 1)
    return None


def parse(text):
    slides = []
    for raw in text.splitlines():
        line = raw.rstrip()
        if line.startswith("# "):
            slides.append({"title": line[2:].strip(), "items": [], "image": None, "notes": []})
            continue
        if not line.strip() or line.strip() == "---":
            continue
        if not slides:
            raise SystemExit("make_odp: the outline must start with a '# ' slide title")
        s = slides[-1]
        m = re.match(r"^(\s*)[-*]\s+(.*)$", line)
        img = re.match(r"^\s*!\[([^\]]*)\]\(([^)]+)\)\s*$", line)
        if img:
            s["image"] = (img.group(1), img.group(2))
        elif line.lstrip().startswith("> "):
            s["notes"].append(line.lstrip()[2:])
        elif m:
            s["items"].append(("bullet", min(len(m.group(1).replace("\t", "  ")) // 2, 2), m.group(2).strip()))
        else:
            s["items"].append(("text", 0, line.strip()))
    if not slides:
        raise SystemExit("make_odp: no slides (start each one with '# Title')")
    return slides


def build(slides, base_dir, out):
    doc = OpenDocumentPresentation()

    layout = PageLayout(name="PM1")
    layout.addElement(PageLayoutProperties(pagewidth=f"{W}cm", pageheight=f"{H}cm", printorientation="landscape", margin="0cm"))
    doc.automaticstyles.addElement(layout)
    bg = Style(name="dp1", family="drawing-page")
    bg.addElement(DrawingPageProperties(fill="solid", fillcolor="#ffffff", backgroundsize="full"))
    doc.automaticstyles.addElement(bg)
    master = MasterPage(name="Default", pagelayoutname=layout)
    doc.masterstyles.addElement(master)

    def box_style(name, valign):
        s = Style(name=name, family="graphic")
        s.addElement(GraphicProperties(stroke="none", fill="none", textareaverticalalign=valign, autogrowheight="false", shrinktofit="true", padding="0cm"))
        doc.automaticstyles.addElement(s)
        return s

    def para_style(name, size, bold=False, color="#1d1d1f", indent=0.0, align="start", space=0.25):
        s = Style(name=name, family="paragraph")
        s.addElement(ParagraphProperties(marginleft=f"{indent}cm", textalign=align, marginbottom=f"{space}cm"))
        s.addElement(TextProperties(fontsize=f"{size}pt", fontweight="bold" if bold else "normal", color=color, fontfamily="DejaVu Sans"))
        doc.automaticstyles.addElement(s)
        return s

    title_box = box_style("gTitle", "bottom")
    body_box = box_style("gBody", "top")
    cover_box = box_style("gCover", "middle")
    plain_box = Style(name="gImage", family="graphic")
    plain_box.addElement(GraphicProperties(stroke="none", fill="none"))
    doc.automaticstyles.addElement(plain_box)
    p_title = para_style("pTitle", 30, bold=True)
    p_cover = para_style("pCover", 40, bold=True, align="center")
    p_sub = para_style("pSub", 22, color="#555555", align="center")
    p_text = para_style("pText", 20)
    p_bullets = [para_style(f"pB{i}", 20 - 2 * i, indent=0.9 * i) for i in range(3)]
    p_caption = para_style("pCap", 12, color="#666666", align="center")

    def text_frame(page, style, x, y, w, h, paras):
        frame = Frame(stylename=style, x=f"{x}cm", y=f"{y}cm", width=f"{w}cm", height=f"{h}cm")
        tb = TextBox()
        for pstyle, text in paras:
            tb.addElement(P(stylename=pstyle, text=text))
        frame.addElement(tb)
        page.addElement(frame)

    report = []
    for n, s in enumerate(slides, 1):
        page = Page(name=f"Slide {n}", stylename=bg, masterpagename=master)
        doc.presentation.addElement(page)
        bullets = [i for i in s["items"] if i[0] == "bullet"]
        cover = n == 1 and not bullets and not s["image"]
        if cover:
            text_frame(page, cover_box, MARGIN, H * 0.25, W - 2 * MARGIN, H * 0.3, [(p_cover, s["title"])])
            if s["items"]:
                text_frame(page, body_box, MARGIN * 2, H * 0.58, W - 4 * MARGIN, H * 0.3, [(p_sub, t) for _, _, t in s["items"]])
        else:
            text_frame(page, title_box, MARGIN, 0.6, W - 2 * MARGIN, 2.4, [(p_title, s["title"])])
            body_w = W - 2 * MARGIN
            if s["image"]:
                caption, rel = s["image"]
                path = rel if os.path.isabs(rel) else os.path.join(base_dir, rel)
                if not os.path.isfile(path):
                    raise SystemExit(f"make_odp: slide {n}: no image at {path}")
                body_w = (W - 2 * MARGIN) * 0.5
                box_w, box_h = (W - 2 * MARGIN) * 0.46, H - 3.6 - MARGIN - (0.9 if caption else 0)
                size = image_size(path)
                iw, ih = box_w, box_h
                if size:
                    scale = min(box_w / size[0], box_h / size[1])
                    iw, ih = size[0] * scale, size[1] * scale
                x = W - MARGIN - box_w + (box_w - iw) / 2
                frame = Frame(stylename=plain_box, x=f"{x}cm", y="3.4cm", width=f"{iw}cm", height=f"{ih}cm")
                frame.addElement(Image(href=doc.addPicture(path)))
                page.addElement(frame)
                if caption:
                    text_frame(page, body_box, W - MARGIN - box_w, 3.5 + ih, box_w, 0.9, [(p_caption, caption)])
            paras = [(p_bullets[level] if kind == "bullet" else p_text, ("• " if kind == "bullet" else "") + text) for kind, level, text in s["items"]]
            if paras:
                text_frame(page, body_box, MARGIN, 3.4, body_w, H - 3.4 - MARGIN, paras)
        if s["notes"]:
            notes = Notes()
            nf = Frame(stylename=body_box, x="2cm", y="14cm", width="17cm", height="10cm")
            tb = TextBox()
            for line in s["notes"]:
                tb.addElement(P(text=line))
            nf.addElement(tb)
            notes.addElement(nf)
            page.addElement(notes)
        chars = sum(len(t) for _, _, t in s["items"])
        warn = []
        if len(bullets) > MAX_BULLETS:
            warn.append(f"{len(bullets)} bullets (keep to {MAX_BULLETS} or split the slide)")
        if chars > MAX_CHARS * (0.5 if s["image"] else 1):
            warn.append(f"{chars} characters of text (likely to shrink or overflow)")
        report.append(f"slide {n}: {s['title'][:60]}" + (f"  WARNING: {'; '.join(warn)}" if warn else ""))

    doc.save(out)
    return report


def main(argv):
    if len(argv) != 3 or not argv[2].endswith(".odp"):
        raise SystemExit("usage: make_odp.py deck.md deck.odp")
    with open(argv[1], encoding="utf-8-sig") as f:
        slides = parse(f.read())
    for line in build(slides, os.path.dirname(os.path.abspath(argv[1])), argv[2]):
        print(line)
    print(f"wrote {argv[2]} ({len(slides)} slides). Next: clank_render_preview on it and look at every slide.")


if __name__ == "__main__":
    main(sys.argv)
