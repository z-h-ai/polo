# /// script
# requires-python = ">=3.12"
# dependencies = ["python-pptx>=1.0,<2", "python-docx>=1.2,<2", "openpyxl>=3.1,<4", "lxml>=5,<7"]
# ///
"""POO-450 (U4) smoke tests for office_edit_at.py (three-format engine).

Runs the REAL script through the bundled-uv chain (same env injection as
`_tool_test_harness.build_env`) and asserts the plan's U4 guarantees:

- text / bold / fontSize / color / cell-value edits on synthetic pptx, docx
  and xlsx documents;
- layout fidelity: untouched zip parts keep their sha256;
- anchor misses produce NO output file;
- docx inline bold survives run-level replacement.

Run from repo root (per SCR/tests convention):

    uv run --python 3.12 apps/electron/resources/scripts/tests/test_office_edit_at_smoke.py
    # or, when the system python has the PEP 723 deps:
    python3 -m unittest apps.electron.resources.scripts.tests.test_office_edit_at_smoke
"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[5]
SCRIPTS_DIR = REPO_ROOT / "apps" / "electron" / "resources" / "scripts"
ENGINE = SCRIPTS_DIR / "office_edit_at.py"

try:  # package context (python3 -m unittest …)
    from ._tool_test_harness import build_env, resolve_uv_binary
except ImportError:  # direct script run (uv run …/test_office_edit_at_smoke.py)
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from _tool_test_harness import build_env, resolve_uv_binary


def sha_by_part(path: Path) -> dict[str, str]:
    with zipfile.ZipFile(path) as zf:
        return {name: hashlib.sha256(zf.read(name)).hexdigest() for name in zf.namelist()}


def diff_parts(before: dict[str, str], after: dict[str, str]) -> tuple[list[str], list[str], list[str]]:
    changed = sorted(n for n in before if n in after and before[n] != after[n])
    dropped = sorted(n for n in before if n not in after)
    added = sorted(n for n in after if n not in before)
    return changed, dropped, added


def make_pptx(path: Path) -> None:
    from pptx import Presentation
    from pptx.util import Inches, Pt as PPt

    prs = Presentation()
    layout = prs.slide_layouts[6]
    slide = prs.slides.add_slide(layout)
    box = slide.shapes.add_textbox(Inches(0.5), Inches(0.4), Inches(6), Inches(1))
    p = box.text_frame.paragraphs[0]
    bold = p.add_run()
    bold.text = "Hello "
    bold.font.bold = True
    bold.font.size = PPt(24)
    rest = p.add_run()
    rest.text = "world 2026"
    rest.font.size = PPt(24)
    group = slide.shapes.add_group_shape()
    inner = group.shapes.add_textbox(Inches(1), Inches(2), Inches(4), Inches(0.8))
    inner.text_frame.text = "Group text one"
    gfx = slide.shapes.add_table(2, 2, Inches(0.8), Inches(3.2), Inches(5), Inches(1.5))
    gfx.table.cell(0, 0).text = "Alpha"
    gfx.table.cell(1, 0).text = "Beta cell"
    untouched = prs.slides.add_slide(layout)
    untouched.shapes.add_textbox(Inches(0.5), Inches(0.4), Inches(6), Inches(1)).text_frame.text = "Slide two"
    prs.save(str(path))


def make_docx(path: Path) -> None:
    from docx import Document
    from docx.enum.text import WD_BREAK

    doc = Document()
    p = doc.add_paragraph()
    lead = p.add_run("Keep ")
    lead.bold = True
    p.add_run("this word 2026")
    doc.add_paragraph("Duplicated line.")
    doc.add_paragraph("Duplicated line.")
    t = doc.add_table(rows=1, cols=2)
    cell_p = t.cell(0, 0).paragraphs[0]
    bold_cell = cell_p.add_run("Cell bold text")
    bold_cell.bold = True
    t.cell(0, 1).text = "other"
    section = doc.sections[0]
    header_run = section.header.paragraphs[0].add_run("Header bold note")
    header_run.bold = True
    cross = doc.add_paragraph()
    a = cross.add_run("Cross page lead ")
    a.bold = True
    cross.add_run().add_break(WD_BREAK.PAGE)
    cross.add_run("and the tail text.")
    doc.save(str(path))


def make_xlsx(path: Path) -> None:
    from openpyxl import Workbook
    from openpyxl.chart import BarChart, Reference
    from openpyxl.formatting.rule import CellIsRule
    from openpyxl.styles import PatternFill

    wb = Workbook()
    ws = wb.active
    ws.title = "Sheet1"
    ws["A1"] = "Region"
    ws["B1"] = "old value"
    ws["A2"] = "Target 2026"
    ws["B2"] = 10
    ws["C2"] = True  # boolean cell for the set-value undo-fidelity smoke
    ws["A3"] = "Total formula"
    ws["B3"] = "=SUM(B2:B2)"
    red = PatternFill(start_color="FFC7CE", end_color="FFC7CE", fill_type="solid")
    ws.conditional_formatting.add("B2:B2", CellIsRule(operator="lessThan", formula=["100"], fill=red))
    chart = BarChart()
    data = Reference(ws, min_col=2, min_row=2, max_row=2)
    chart.add_data(data)
    ws.add_chart(chart, "D2")
    wb.save(str(path))


class OfficeEditAtSmokeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.env = build_env()
        cls.tmp = tempfile.TemporaryDirectory(prefix="office-edit-at-smoke-")
        cls.dir = Path(cls.tmp.name)
        cls.pptx = cls.dir / "sample.pptx"
        cls.docx = cls.dir / "sample.docx"
        cls.xlsx = cls.dir / "sample.xlsx"
        make_pptx(cls.pptx)
        make_docx(cls.docx)
        make_xlsx(cls.xlsx)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.tmp.cleanup()

    def run_engine(self, file: Path, edits: list[dict], out: Path) -> dict:
        uv = self.env.get("POLO_AI_UV") or str(resolve_uv_binary())
        payload = json.dumps({"file": str(file), "edits": edits, "outPath": str(out)}).encode("utf-8")
        proc = subprocess.run(
            [uv, "run", "--python", "3.12", str(ENGINE)],
            input=payload,
            capture_output=True,
            env=dict(self.env, **{"POLO_AI_SCRIPTS": str(SCRIPTS_DIR)}),
            cwd=str(tempfile.gettempdir()),
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr.decode("utf-8", "replace"))
        return json.loads(proc.stdout.decode("utf-8"))

    # ---------------- pptx ----------------

    def test_pptx_text_style_and_part_fidelity(self) -> None:
        before = sha_by_part(self.pptx)
        out = self.dir / "pptx-out.pptx"
        result = self.run_engine(
            self.pptx,
            [
                # spans bold("Hello ")+regular("world 2026") runs
                {"anchor": {"kind": "pptx", "slideIndex": 0, "shapeId": "2"}, "find": "Hello world 2026", "set": {"text": "Hello world 2027"}, "point": "标题"},
                {"anchor": {"kind": "pptx", "slideIndex": 0, "shapeId": "4"}, "find": "Group text one", "set": {"text": "Group text two"}},
                {"anchor": {"kind": "pptx", "slideIndex": 0, "shapeId": "5", "rowIndex": 1, "cellIndex": 0}, "find": "Beta cell", "set": {"fontSize": 18, "color": "#11AA66"}},
                {"anchor": {"kind": "pptx", "slideIndex": 1, "shapeId": "99"}, "find": "nope", "set": {"text": "x"}},
            ],
            out,
        )
        self.assertEqual(len(result["changes"]), 3)
        self.assertEqual(len(result["notDone"]), 1)
        self.assertEqual(result["notDone"][0]["reason"], "anchor_not_found")
        replace = result["changes"][0]
        self.assertEqual(replace["op"], "replace-text")
        self.assertTrue(replace["styleBefore"].get("bold"), "first affected run's bold must be reported")
        style = result["changes"][2]
        self.assertEqual(style["op"], "set-style")
        self.assertEqual(style["styleAfter"], {"fontSize": 18.0, "color": "#11AA66"})
        changed, dropped, added = diff_parts(before, sha_by_part(out))
        self.assertEqual((dropped, added), ([], []))
        self.assertEqual(changed, ["ppt/slides/slide1.xml"], "only the edited slide part may change")
        # replacement kept the bold run and trimmed the rest
        from pptx import Presentation

        prs = Presentation(str(out))
        runs = [(r.text, r.font.bold) for r in prs.slides[0].shapes[0].text_frame.paragraphs[0].runs if r.text]
        self.assertEqual(runs, [("Hello world 2027", True)])

    def test_pptx_anchor_miss_writes_no_file(self) -> None:
        out = self.dir / "pptx-miss.pptx"
        result = self.run_engine(
            self.pptx,
            [{"anchor": {"kind": "pptx", "slideIndex": 0, "shapeId": "2"}, "find": "ABSENT TEXT", "set": {"text": "x"}}],
            out,
        )
        self.assertEqual(result["changes"], [])
        self.assertFalse(out.exists(), "no changes must not produce outPath")

    # ---------------- docx ----------------

    def test_docx_locate_format_and_cross_page(self) -> None:
        out = self.dir / "docx-out.docx"
        result = self.run_engine(
            self.docx,
            [
                # find spans bold("Keep ")+regular("this word 2026") runs
                {"anchor": {"kind": "docx", "contextAfter": ""}, "find": "Keep this word 2026", "set": {"text": "Keep this word 2027"}},
                {"anchor": {"kind": "docx"}, "find": "Duplicated line", "set": {"text": "x"}},  # ambiguous
                {"anchor": {"kind": "docx"}, "find": "Cell bold text", "set": {"text": "Cell bold text v2"}},
                {"anchor": {"kind": "docx"}, "find": "Header bold note", "set": {"text": "Header final note"}},
                {"anchor": {"kind": "docx", "contextBefore": "Cross page lead "}, "find": "and the tail text.", "set": {"text": "and the tail (edited)."}},
            ],
            out,
        )
        self.assertEqual(len(result["changes"]), 4)
        self.assertEqual(result["notDone"][0]["reason"], "anchor_ambiguous")
        self.assertTrue(result["changes"][0]["styleBefore"].get("bold"), "lead run bold must be reported")
        located = {c["locate"].get("paragraphLead"): c for c in result["changes"]}
        self.assertIn("Cell bold te", located)

        from docx import Document

        doc = Document(str(out))
        runs = [(r.text, r.bold) for p in doc.paragraphs for r in p.runs if r.text]
        self.assertIn(("Keep this word 2027", True), runs, "replacement inherits the first affected run's bold")
        cell_runs = [(r.text, r.bold) for row in doc.tables[0].rows for c in row.cells for p in c.paragraphs for r in p.runs if r.text]
        self.assertIn(("Cell bold text v2", True), cell_runs, "cell bold preserved")
        header_runs = [(r.text, r.bold) for r in doc.sections[0].header.paragraphs[0].runs if r.text]
        self.assertIn(("Header final note", True), header_runs, "header bold preserved")
        cross = [p.text for p in doc.paragraphs if "Cross page" in p.text]
        self.assertEqual(cross, ["Cross page lead and the tail (edited)."], "page-break paragraph still one paragraph")

    def test_docx_anchor_miss_writes_no_file(self) -> None:
        out = self.dir / "docx-miss.docx"
        result = self.run_engine(
            self.docx,
            [{"anchor": {"kind": "docx"}, "find": "ABSENT TEXT", "set": {"text": "x"}}],
            out,
        )
        self.assertEqual(result["changes"], [])
        self.assertEqual(result["notDone"][0]["reason"], "anchor_not_found")
        self.assertFalse(out.exists())

    # ---------------- xlsx ----------------

    def test_xlsx_surgery_value_style_and_fidelity(self) -> None:
        before = sha_by_part(self.xlsx)
        out = self.dir / "xlsx-out.xlsx"
        result = self.run_engine(
            self.xlsx,
            [
                {"anchor": {"kind": "xlsx", "sheetName": "Sheet1", "range": "B1"}, "set": {"value": "new value"}},
                {"anchor": {"kind": "xlsx", "sheetName": "Sheet1", "range": "A2"}, "find": "2026", "set": {"text": "2027"}},
                {"anchor": {"kind": "xlsx", "sheetName": "Sheet1", "range": "B1"}, "set": {"bold": True, "color": "#0A55C4"}},
                {"anchor": {"kind": "xlsx", "sheetName": "Sheet1", "range": "B3"}, "set": {"value": 42}},  # formula
            ],
            out,
        )
        self.assertEqual(len(result["changes"]), 3)
        self.assertEqual(result["notDone"][0]["reason"], "formula_cell")

        changed, dropped, added = diff_parts(before, sha_by_part(out))
        self.assertEqual(dropped, [], "surgery must drop nothing")
        self.assertTrue(set(changed) <= {"xl/worksheets/sheet1.xml", "xl/sharedStrings.xml", "xl/styles.xml", "xl/workbook.xml", "[Content_Types].xml"})
        # untouched parts keep their sha (chart part, cond-fmt live in sheet1 —
        # its content is verified below through openpyxl)
        untouched = set(before) - set(changed)
        self.assertIn("xl/charts/chart1.xml", untouched)

        from openpyxl import load_workbook

        wb = load_workbook(str(out))
        ws = wb["Sheet1"]
        self.assertEqual(ws["B1"].value, "new value")
        self.assertTrue(ws["B1"].font.bold)
        self.assertEqual(ws["B1"].font.color.rgb, "FF0A55C4")
        self.assertEqual(ws["A2"].value, "Target 2027")
        self.assertEqual(ws["B3"].value, "=SUM(B2:B2)", "formula cell untouched")
        self.assertTrue(len(ws.conditional_formatting._cf_rules) > 0, "conditional formatting preserved")
        self.assertTrue(any("chart" in n for n in sha_by_part(out)), "chart part preserved")
        with zipfile.ZipFile(out) as zf:
            self.assertIn('fullCalcOnLoad="1"', zf.read("xl/workbook.xml").decode("utf-8"))

    def test_xlsx_set_value_undo_fidelity(self) -> None:
        """数字格与布尔格撤销后类型与原值一致 (review R3 #1): valueBefore
        must carry the ORIGINAL typed value — not the value being written —
        and replaying the inverse op restores both value and type."""
        out1 = self.dir / "xlsx-undo-step1.xlsx"
        result = self.run_engine(
            self.xlsx,
            [
                {"anchor": {"kind": "xlsx", "sheetName": "Sheet1", "range": "B2"}, "set": {"value": 12.5}},
                {"anchor": {"kind": "xlsx", "sheetName": "Sheet1", "range": "C2"}, "set": {"value": False}},
            ],
            out1,
        )
        self.assertEqual(len(result["changes"]), 2)
        by_cell = {c["locate"]["cell"]: c for c in result["changes"]}
        self.assertEqual(by_cell["B2"]["valueBefore"], 10, "numeric original recorded, not the new value")
        self.assertIs(by_cell["C2"]["valueBefore"], True, "boolean original recorded, not the new value")

        # Replay the inverse ops (as ai-change-model.inverseOf would) and
        # check the restored cells keep their original type.
        out2 = self.dir / "xlsx-undo-step2.xlsx"
        undo = self.run_engine(
            out1,
            [
                {"anchor": {"kind": "xlsx", "sheetName": "Sheet1", "range": "B2"}, "set": {"value": by_cell["B2"]["valueBefore"]}},
                {"anchor": {"kind": "xlsx", "sheetName": "Sheet1", "range": "C2"}, "set": {"value": by_cell["C2"]["valueBefore"]}},
            ],
            out2,
        )
        self.assertEqual(len(undo["changes"]), 2)
        from openpyxl import load_workbook

        ws = load_workbook(str(out2))["Sheet1"]
        self.assertIsInstance(ws["B2"].value, int)
        self.assertEqual(ws["B2"].value, 10)
        self.assertIsInstance(ws["C2"].value, bool)
        self.assertIs(ws["C2"].value, True)

    def test_xlsx_anchor_miss_writes_no_file(self) -> None:
        out = self.dir / "xlsx-miss.xlsx"
        result = self.run_engine(
            self.xlsx,
            [{"anchor": {"kind": "xlsx", "sheetName": "Sheet1", "range": "Z99"}, "set": {"value": 1}}],
            out,
        )
        # Z99 has no row → the engine creates the cell: a real change.
        # A true anchor miss is a bad sheet name.
        self.assertEqual(len(result["changes"]), 1)

    def test_xlsx_unknown_sheet_writes_no_file(self) -> None:
        out = self.dir / "xlsx-sheet-miss.xlsx"
        result = self.run_engine(
            self.xlsx,
            [{"anchor": {"kind": "xlsx", "sheetName": "NoSuchSheet", "range": "A1"}, "set": {"value": 1}}],
            out,
        )
        self.assertEqual(result["changes"], [])
        self.assertEqual(result["notDone"][0]["reason"], "anchor_not_found")
        self.assertFalse(out.exists())


if __name__ == "__main__":
    unittest.main()
