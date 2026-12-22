#!/usr/bin/env python3
"""
POO-449 U0 one-shot fixture generator (tools/, run once; the produced
binaries are COMMITTED under e2e/poo449-pane-view/fixtures/).

Produces, for POO-449's 万能编辑器(view) card, synthetic fixtures only
(星野科技 style content — no real user data):

  guide-60p.pdf        60 pages, every page carries a readable "Page N",
                       NO outline/bookmarks            (reportlab)
  guide-toc.pdf        10 pages, >=3-level bookmarks pointing at
                       different pages                  (reportlab)
  deck-budget-12.pptx  12 slides, 「预算」 appears on at least slides 3
                       and 7 (hand-crafted minimal OOXML zip — this machine
                       has NO usable LibreOffice; see docs/make-fixtures
                       header note and EVIDENCE.md)
  outline-notes.md     H1/H2/H3 sample outline          (handwritten)
  sample-code.ts       >50 lines of sample TypeScript   (handwritten)
  legacy-report.doc    real Word .doc via /usr/bin/textutil -convert doc
  legacy-sheet.xls     real BIFF8 .xls via the repo's SheetJS (xlsx@0.18.5)
                       through tools/make-xls.mjs (bun)
  legacy-deck.ppt      real .ppt via soffice reverse-converting the
                       generated deck-budget-12.pptx — AUTO-GATED: only
                       produced when a WORKING soffice exists (review P1-4;
                       the U0 machine's wrapper was dangling, so the file
                       is absent there and main.ts records the absence)

The 101MB pdf / 26MiB xlsx render-gate files are NOT produced here — the
harness generates those as runtime SPARSE files (see main.ts) and they are
never committed.

DEVIATION vs plan (recorded in the U0 report): the plan assumed
`/opt/homebrew/bin/soffice` usable — the wrapper exists but its target
(/Applications/LibreOffice.app) is missing, and the caskroom app bundle is
a dangling symlink to the same path. All soffice routes were replaced by
the routes above; legacy-deck.ppt is the one casualty.

Usage: python3 tools/make-fixtures.py <output-dir>
"""
import os
import shutil
import subprocess
import sys
import tempfile
import zipfile
from xml.sax.saxutils import escape

OUT = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else ".")
HERE = os.path.dirname(os.path.abspath(__file__))
TEXTUTIL = "/usr/bin/textutil"
SLIDES = 12


def sh(cmd, **kw):
    print(f"$ {' '.join(cmd)}")
    subprocess.run(cmd, check=True, **kw)


# ── PDFs (reportlab) ───────────────────────────────────────────────────────

def make_guide_60p(path):
    from reportlab.lib.pagesizes import A4
    from reportlab.pdfgen import canvas
    c = canvas.Canvas(path, pagesize=A4)
    width, height = A4
    for n in range(1, 61):
        c.setFont("Helvetica", 10)
        c.drawString(72, height - 54, "Hoshino Tech - Reading Guide (synthetic fixture)")
        c.setFont("Helvetica-Bold", 36)
        c.drawCentredString(width / 2, height / 2, f"Page {n}")
        c.setFont("Helvetica", 12)
        c.drawCentredString(width / 2, height / 2 - 40, f"This is page {n} of 60 - no table of contents by design.")
        c.showPage()
    # Deliberately NO addOutlineEntry: guide-60p.pdf has no outline.
    c.save()


def make_guide_toc(path):
    from reportlab.lib.pagesizes import A4
    from reportlab.pdfgen import canvas
    c = canvas.Canvas(path, pagesize=A4)
    width, height = A4
    # (title, level, page) — 3 levels, targets on different pages, 10 pages.
    outline = [
        ("Hoshino Tech Field Guide", 0, 1),
        ("1. Getting started", 0, 2),
        ("1.1 Installation", 1, 2),
        ("1.1.1 System requirements", 2, 3),
        ("1.2 First run", 1, 4),
        ("2. Daily operation", 0, 5),
        ("2.1 Projects", 1, 5),
        ("2.1.1 File naming", 2, 6),
        ("2.2 Reviews", 1, 7),
        ("3. Appendix", 0, 8),
        ("3.1 Shortcuts", 1, 9),
        ("3.2 Glossary", 1, 10),
    ]
    for page in range(1, 11):
        c.setFont("Helvetica", 10)
        c.drawString(72, height - 54, "Hoshino Tech - Field Guide (synthetic fixture, has bookmarks)")
        c.setFont("Helvetica-Bold", 28)
        c.drawCentredString(width / 2, height / 2, f"Page {page}")
        # Register this page's outline entries while the page is current
        # (bookmark destinations must resolve at save time).
        for i, (title, level, target) in enumerate(outline):
            if target != page:
                continue
            key = f"toc{i}"
            c.bookmarkPage(key)
            c.addOutlineEntry(title, key, level=level, closed=False)
        c.showPage()
    c.save()


# ── pptx: hand-crafted minimal OOXML zip (no python-pptx / LibreOffice) ────

NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main"
NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main"
NS_REL = "http://schemas.openxmlformats.org/package/2006/relationships"
NS_CT = "http://schemas.openxmlformats.org/package/2006/content-types"
RT_OFFICE_DOC = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument"
RT_SLIDE_MASTER = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster"
RT_SLIDE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide"
RT_SLIDE_LAYOUT = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout"
RT_THEME = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme"


def slide_titles():
    titles = []
    for n in range(1, SLIDES + 1):
        if n == 3:
            titles.append(f"第 {n} 页：预算总览")
        elif n == 7:
            titles.append(f"第 {n} 页：预算执行与偏差")
        else:
            titles.append(f"第 {n} 页：星野科技季度汇报")
    return titles


def slide_body_lines(index):
    if index in (3, 7):
        return [
            f"星野科技（合成夹具，非真实数据）——第 {index} 页要点。",
            "本页含「预算」关键词，供 PPT 搜索场景使用。",
        ]
    return [
        f"星野科技（合成夹具，非真实数据）——第 {index} 页要点。",
        "常规内容占位，用于翻页与缩略图场景。",
    ]


def xml_text_box(shape_id, name, x, y, cx, cy, paragraphs, size, bold):
    bold_attr = ' b="1"' if bold else ''
    runs = "".join(
        f'<a:p><a:r><a:rPr lang="zh-CN" sz="{size}"{bold_attr} dirty="0"/><a:t>{escape(text)}</a:t></a:r></a:p>'
        for text in paragraphs
    )
    return f'''<p:sp><p:nvSpPr><p:cNvPr id="{shape_id}" name="{escape(name)}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="{x}" y="{y}"/><a:ext cx="{cx}" cy="{cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr wrap="square" anchor="t"/><a:lstStyle/>{runs}</p:txBody></p:sp>'''


def sp_tree_open():
    return ('<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>'
            '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>')


def make_pptx(path):
    EMU_W, EMU_H = 12192000, 6858000  # 16:9 (13.33in x 7.5in)

    content_types_items = [
        f'<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
        '<Default Extension="xml" ContentType="application/xml"/>',
        '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>',
        '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>',
        '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>',
        '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>',
        '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>',
        '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>',
    ]
    content_types_items += [
        f'<Override PartName="/ppt/slides/slide{n}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>'
        for n in range(1, SLIDES + 1)
    ]
    content_types = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                     f'<Types xmlns="{NS_CT}">{"".join(content_types_items)}</Types>')

    root_rels = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                 f'<Relationships xmlns="{NS_REL}">'
                 f'<Relationship Id="rId1" Type="{RT_OFFICE_DOC}" Target="ppt/presentation.xml"/>'
                 '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>'
                 '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>'
                 '</Relationships>')

    doc_app = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
               '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"'
               ' xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">'
               '<Application>Microsoft Office PowerPoint</Application><PresentationFormat>16:9</PresentationFormat>'
               f'<Slides>{SLIDES}</Slides><Paragraphs>24</Paragraphs><Words>120</Words>'
               '<Company>星野科技（合成夹具）</Company><AppVersion>16.0000</AppVersion></Properties>')
    doc_core = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"'
                ' xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/"'
                ' xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
                '<dc:title>预算汇报（合成夹具）</dc:title><dc:subject>POO-449 fixture deck</dc:subject>'
                '<dc:creator>星野科技夹具</dc:creator><cp:lastModifiedBy>星野科技夹具</cp:lastModifiedBy>'
                '<dcterms:created xsi:type="dcterms:W3CDTF">2026-12-20T09:00:00Z</dcterms:created>'
                '<dcterms:modified xsi:type="dcterms:W3CDTF">2026-12-20T09:00:00Z</dcterms:modified></cp:coreProperties>')

    slide_ids = "".join(
        f'<p:sldId id="{255 + n}" r:id="rId{n + 1}"/>' for n in range(1, SLIDES + 1))
    presentation = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                    f'<p:presentation xmlns:a="{NS_A}" xmlns:r="{NS_R}" xmlns:p="{NS_P}" saveSubsetFonts="1">'
                    '<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>'
                    f'<p:sldIdLst>{slide_ids}</p:sldIdLst>'
                    f'<p:sldSz cx="{EMU_W}" cy="{EMU_H}"/>'
                    '<p:notesSz cx="6858000" cy="9144000"/>'
                    '<p:defaultTextStyle><a:defPPr><a:defRPr lang="zh-CN"/></a:defPPr></p:defaultTextStyle>'
                    '</p:presentation>')

    pres_rel_items = [f'<Relationship Id="rId1" Type="{RT_SLIDE_MASTER}" Target="slideMasters/slideMaster1.xml"/>']
    pres_rel_items += [
        f'<Relationship Id="rId{n + 1}" Type="{RT_SLIDE}" Target="slides/slide{n}.xml"/>'
        for n in range(1, SLIDES + 1)
    ]
    pres_rels = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                 f'<Relationships xmlns="{NS_REL}">{"".join(pres_rel_items)}</Relationships>')

    slide_master = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                    f'<p:sldMaster xmlns:a="{NS_A}" xmlns:r="{NS_R}" xmlns:p="{NS_P}">'
                    '<p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>'
                    f'<p:spTree>{sp_tree_open()}</p:spTree></p:cSld>'
                    '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>'
                    '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>'
                    '<p:txStyles>'
                    '<p:titleStyle><a:lvl1pPr><a:defRPr sz="3200" b="1" kern="1200"/></a:lvl1pPr></p:titleStyle>'
                    '<p:bodyStyle><a:lvl1pPr><a:defRPr sz="1600"/></a:lvl1pPr></p:bodyStyle>'
                    '<p:otherStyle><a:lvl1pPr><a:defRPr sz="1600"/></a:lvl1pPr></p:otherStyle>'
                    '</p:txStyles></p:sldMaster>')
    master_rels = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                   f'<Relationships xmlns="{NS_REL}">'
                   f'<Relationship Id="rId1" Type="{RT_SLIDE_LAYOUT}" Target="../slideLayouts/slideLayout1.xml"/>'
                   f'<Relationship Id="rId2" Type="{RT_THEME}" Target="../theme/theme1.xml"/>'
                   '</Relationships>')

    slide_layout = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                    f'<p:sldLayout xmlns:a="{NS_A}" xmlns:r="{NS_R}" xmlns:p="{NS_P}" type="blank">'
                    '<p:cSld name="Blank">'
                    f'<p:spTree>{sp_tree_open()}</p:spTree></p:cSld>'
                    '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>')
    layout_rels = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                   f'<Relationships xmlns="{NS_REL}">'
                   f'<Relationship Id="rId1" Type="{RT_SLIDE_MASTER}" Target="../slideMasters/slideMaster1.xml"/>'
                   '</Relationships>')

    theme = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
             f'<a:theme xmlns:a="{NS_A}" name="Poo449"><a:themeElements>'
             '<a:clrScheme name="Poo449">'
             '<a:dk1><a:srgbClr val="1A1A2E"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>'
             '<a:dk2><a:srgbClr val="16213E"/></a:dk2><a:lt2><a:srgbClr val="F1F1F1"/></a:lt2>'
             '<a:accent1><a:srgbClr val="0F3460"/></a:accent1><a:accent2><a:srgbClr val="E94560"/></a:accent2>'
             '<a:accent3><a:srgbClr val="16C79A"/></a:accent3><a:accent4><a:srgbClr val="F4A261"/></a:accent4>'
             '<a:accent5><a:srgbClr val="6C63FF"/></a:accent5><a:accent6><a:srgbClr val="2D4059"/></a:accent6>'
             '<a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink>'
             '</a:clrScheme>'
             '<a:fontScheme name="Poo449"><a:majorFont><a:latin typeface="Calibri Light"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>'
             '<a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>'
             '<a:fmtScheme name="Poo449">'
             '<a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>'
             '<a:lnStyleLst><a:ln><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>'
             '<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>'
             '<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>'
             '</a:fmtScheme></a:themeElements></a:theme>')

    slide_xmls = {}
    slide_rels_xmls = {}
    for n in range(1, SLIDES + 1):
        title = slide_titles()[n - 1]
        body = slide_body_lines(n)
        shapes = (
            xml_text_box(2, f"Title {n}", 838200, 628650, 10515600, 1325560, [title], 3200, True)
            + xml_text_box(3, f"Body {n}", 838200, 2286000, 10515600, 3352800, body, 1600, False)
        )
        slide_xmls[f"ppt/slides/slide{n}.xml"] = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            f'<p:sld xmlns:a="{NS_A}" xmlns:r="{NS_R}" xmlns:p="{NS_P}">'
            f'<p:cSld><p:spTree>{sp_tree_open()}{shapes}</p:spTree></p:cSld>'
            '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>')
        slide_rels_xmls[f"ppt/slides/_rels/slide{n}.xml.rels"] = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            f'<Relationships xmlns="{NS_REL}">'
            f'<Relationship Id="rId1" Type="{RT_SLIDE_LAYOUT}" Target="../slideLayouts/slideLayout1.xml"/>'
            '</Relationships>')

    parts = {
        "[Content_Types].xml": content_types,
        "_rels/.rels": root_rels,
        "docProps/app.xml": doc_app,
        "docProps/core.xml": doc_core,
        "ppt/presentation.xml": presentation,
        "ppt/_rels/presentation.xml.rels": pres_rels,
        "ppt/slideMasters/slideMaster1.xml": slide_master,
        "ppt/slideMasters/_rels/slideMaster1.xml.rels": master_rels,
        "ppt/slideLayouts/slideLayout1.xml": slide_layout,
        "ppt/slideLayouts/_rels/slideLayout1.xml.rels": layout_rels,
        "ppt/theme/theme1.xml": theme,
        **slide_xmls,
        **slide_rels_xmls,
    }
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        for name, data in parts.items():
            z.writestr(name, data)


def make_deck(path):
    make_pptx(path)
    # Sanity: the pptx zip must carry 12 slides and parse as XML.
    import xml.dom.minidom
    with zipfile.ZipFile(path) as z:
        slides = [n for n in z.namelist() if n.startswith("ppt/slides/slide") and n.endswith(".xml")]
        if len(slides) != SLIDES:
            raise RuntimeError(f"expected {SLIDES} slides in pptx, got {len(slides)}")
        for name in slides:
            xml.dom.minidom.parseString(z.read(name))
        xml.dom.minidom.parseString(z.read("ppt/presentation.xml"))
    return path


# ── legacy formats ─────────────────────────────────────────────────────────

REPORT_HTML = """<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>星野科技 · 旧版项目报告（合成样例）</title></head>
<body>
<h1>星野科技 · 项目进展报告（2026 年 12 月）</h1>
<p>这是 <b>合成样例文档</b>，用于 POO-449 老格式转换夹具，不含任何真实用户数据。</p>
<h2>一、里程碑回顾</h2>
<p>十二月完成三处交付：分区一致性走查、版本回退演练、路径派生规范评审。</p>
<h2>二、风险与对策</h2>
<table border="1" cellpadding="4">
  <tr><th>风险</th><th>等级</th><th>对策</th></tr>
  <tr><td>老格式文档无法在线预览</td><td>中</td><td>本卡交付转换通道</td></tr>
  <tr><td>大文件渲染超时</td><td>低</td><td>渲染门已有 100MB 上限</td></tr>
</table>
<h2>三、下月计划</h2>
<ul><li>右栏万能编辑器第一步（看）上线。</li><li>完成老格式转换的幂等缓存。</li></ul>
</body></html>
"""

SHEET_ROWS_NOTE = (
    "The sheet data itself lives in tools/make-xls.mjs (SheetJS writes the "
    "BIFF8 bytes; python has no xls writer)."
)


def make_legacy_doc(path):
    with tempfile.TemporaryDirectory(prefix="poo449-fix-") as tmp:
        src = os.path.join(tmp, "legacy-report.html")
        with open(src, "w", encoding="utf-8") as f:
            f.write(REPORT_HTML)
        # /usr/bin/textutil writes a REAL Word .doc (Composite Document).
        sh([TEXTUTIL, "-convert", "doc", "-output", path, src])
        if not os.path.exists(path):
            raise RuntimeError(f"textutil did not produce {path}")
        return path


def make_legacy_xls(path):
    # The repo tree already carries xlsx@0.18.5 (SheetJS) — it can WRITE
    # real BIFF8 .xls files. The runner lives next to this script and
    # resolves the repo's node_modules via createRequire.
    runner = os.path.join(HERE, "make-xls.mjs")
    bun = shutil.which("bun") or "/Users/wow/.bun/bin/bun"
    sh([bun, runner, path])
    if not os.path.exists(path):
        raise RuntimeError(f"make-xls.mjs did not produce {path}")
    return path


def find_soffice():
    """A WORKING soffice (existence + `--version` exit 0) or None. The same
    candidate order the converter's engine probe uses."""
    candidates = [
        "soffice",
        "/Applications/LibreOffice.app/Contents/MacOS/soffice",
        os.path.join(os.path.expanduser("~"), "Applications/LibreOffice.app/Contents/MacOS/soffice"),
    ]
    for candidate in candidates:
        if candidate != "soffice" and not os.path.exists(candidate):
            continue
        try:
            subprocess.run([candidate, "--version"], check=True, capture_output=True, timeout=30)
            return candidate
        except Exception:
            continue
    return None


def make_legacy_ppt(path, pptx_path):
    """Real .ppt = soffice reverse-converts the generated pptx (review P1-4).
    Gated on a working LibreOffice; raises FileNotFoundError when absent so
    the caller records the skip instead of producing a fake binary."""
    soffice = find_soffice()
    if not soffice:
        raise FileNotFoundError("no working LibreOffice on this machine")
    with tempfile.TemporaryDirectory(prefix="poo449-fix-profile-") as profile:
        out_dir = os.path.dirname(path)
        sh([
            soffice,
            f"-env:UserInstallation=file://{profile}",
            "--headless", "--norestore", "--convert-to", "ppt",
            "--outdir", out_dir, pptx_path,
        ])
    produced = os.path.join(out_dir, os.path.basename(pptx_path).replace(".pptx", ".ppt"))
    if not os.path.exists(produced) or os.path.getsize(produced) == 0:
        raise RuntimeError("soffice reported success but produced no .ppt")
    if produced != path:
        shutil.move(produced, path)
    # The CFB container magic (a real binary .ppt, not an OOXML zip).
    with open(path, "rb") as f:
        if f.read(2) != b"\xd0\xcf":
            raise RuntimeError("the produced .ppt is not a CFB container")
    return path


def warn_legacy_ppt():
    print("NOTE: legacy-deck.ppt NOT generated — no working LibreOffice on "
          "this machine (wrapper dangling) and no BIFF ppt writer in the "
          "tree. UEV-12's .ppt leg stays the `unavailable` face by design; "
          "the converter's LibreOffice integration test skips the same way.")


# ── text fixtures ──────────────────────────────────────────────────────────

OUTLINE_MD = """# 星野科技 · 万能编辑器阅读笔记（大纲）

> 合成样例文档（POO-449 夹具），不含真实用户数据。含 H1/H2/H3 供大纲场景使用。

## 一、看的短板清单

### 1.1 PDF
- 60 页文档全页渲染，无页码、无目录。
- 缩放只有整篇适配，没有适合宽度/整页。

### 1.2 PPT
- 无页码指示，长 deck 只能凭感觉滚。
- 无缩略图、无文字搜索。

## 二、老格式

### 2.1 .doc / .xls / .ppt
- 现状：不提供预览，只能用默认应用打开。
- 计划：转换成新格式后在右栏打开，原文件保持只读。

## 三、验收要点速记

1. 回首页后 body 层无残留浮层。
2. 右栏恢复离开前的宽度、页签与页码。
3. ⌘F 只在网页页签与 PPT 页签生效。

## 四、术语

- **polo 面**：项目会话工作区（含右侧栏）。
- **park**：原生视图退出宿主窗口挂起的状态。
"""

SAMPLE_CODE_TS = """/**
 * 星野科技 · 万能编辑器阅读辅助示例代码（合成样例，POO-449 夹具）。
 * 用途：代码查看器的复制场景（>50 行）。
 */

export interface ReadingPrefs {
  /** 适合宽度 or 适合整页 */
  fit: 'width' | 'page'
  /** 记住页码（UEV-01/02） */
  rememberPage: boolean
  /** 渲染门上限（字节） */
  maxRenderBytes: number
}

export const DEFAULT_PREFS: ReadingPrefs = {
  fit: 'width',
  rememberPage: true,
  maxRenderBytes: 100 * 1024 * 1024,
}

/** 档位表：与计划 U5 的 pdf-zoom 约定一致。 */
export const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4] as const

export function nextZoomStep(current: number): number {
  for (const step of ZOOM_STEPS) {
    if (step > current + 1e-6) return step
  }
  return ZOOM_STEPS[ZOOM_STEPS.length - 1]
}

export function prevZoomStep(current: number): number {
  let prev = ZOOM_STEPS[0]
  for (const step of ZOOM_STEPS) {
    if (step >= current - 1e-6) break
    prev = step
  }
  return prev
}

export interface OutlineEntry {
  level: number
  text: string
  lineNumber: number
}

/** 从渲染后的标题行采集大纲（U7 的纯函数示意）。 */
export function collectOutline(lines: readonly string[]): OutlineEntry[] {
  const entries: OutlineEntry[] = []
  lines.forEach((line, idx) => {
    const match = /^(#{1,6})\\s+(.*)$/.exec(line)
    if (!match) return
    entries.push({ level: match[1].length, text: match[2].trim(), lineNumber: idx + 1 })
  })
  return entries
}

/** 老格式 → 新格式的扩展名映射（U10 的纯映射示意）。 */
export function convertTarget(ext: string): string | null {
  switch (ext.toLowerCase()) {
    case 'doc': return 'docx'
    case 'xls': return 'xlsx'
    case 'ppt': return 'pptx'
    default: return null
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(1)} ${units[unit]}`
}
"""


def main():
    os.makedirs(OUT, exist_ok=True)

    guide60 = os.path.join(OUT, "guide-60p.pdf")
    make_guide_60p(guide60)
    print("guide-60p.pdf", os.path.getsize(guide60), "bytes")

    toc = os.path.join(OUT, "guide-toc.pdf")
    make_guide_toc(toc)
    print("guide-toc.pdf", os.path.getsize(toc), "bytes")

    deck = os.path.join(OUT, "deck-budget-12.pptx")
    make_deck(deck)
    print("deck-budget-12.pptx", os.path.getsize(deck), "bytes")

    doc = os.path.join(OUT, "legacy-report.doc")
    make_legacy_doc(doc)
    print("legacy-report.doc", os.path.getsize(doc), "bytes")

    xls = os.path.join(OUT, "legacy-sheet.xls")
    make_legacy_xls(xls)
    print("legacy-sheet.xls", os.path.getsize(xls), "bytes")

    # legacy-deck.ppt (review P1-4): soffice reverse-converts the pptx above.
    # Auto-gated — a machine without a working LibreOffice keeps the
    # documented absence (main.ts records it; UEV-12's .ppt leg is the
    # `unavailable` face there by design).
    ppt = os.path.join(OUT, "legacy-deck.ppt")
    try:
        make_legacy_ppt(ppt, deck)
        print("legacy-deck.ppt", os.path.getsize(ppt), "bytes")
    except (FileNotFoundError, RuntimeError, subprocess.CalledProcessError) as err:
        warn_legacy_ppt()
        print(f"      ({err})")

    with open(os.path.join(OUT, "outline-notes.md"), "w", encoding="utf-8") as f:
        f.write(OUTLINE_MD)
    print("outline-notes.md", os.path.getsize(os.path.join(OUT, "outline-notes.md")), "bytes")

    with open(os.path.join(OUT, "sample-code.ts"), "w", encoding="utf-8") as f:
        f.write(SAMPLE_CODE_TS)
    print("sample-code.ts", os.path.getsize(os.path.join(OUT, "sample-code.ts")), "bytes")

    print("done →", OUT)


if __name__ == "__main__":
    main()
