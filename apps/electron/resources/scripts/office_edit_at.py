# /// script
# requires-python = ">=3.12"
# dependencies = ["python-pptx>=1.0,<2", "python-docx>=1.2,<2", "lxml>=5,<7"]
# ///
"""POO-450 (U4): position-based edit engine for pptx / docx / xlsx.

Protocol (stdin JSON -> stdout JSON), driven by
`packages/server-core/src/file-edit/office-edit-process.ts`:

    stdin  {"file": "/abs/path.pptx", "edits": [FileEditOp...], "outPath": "/abs/out.pptx"}
    stdout {"changes": [ChangeRecord...], "notDone": [NotDone...]}

Invariants (plan mechanism 2 「先校验再改」 + mechanism 3 change records):
- The source `file` is NEVER written; the edited copy goes to `outPath` only.
- Every op is validated first; a failed op becomes a `notDone` entry and never
  aborts the batch (except a malformed xlsx range, which is engine-level).
- Engine-level failures (unreadable file, corrupt zip, unknown format) exit
  non-zero BEFORE `outPath` is produced.
- `outPath` is written only when at least one change applied; with zero
  changes the caller sees an empty `changes` list and no file.
- pptx/docx text replacement is run-level: the replacement keeps the FIRST
  affected run's formatting and trims the matched span out of the other runs
  (plan: 保留首个受影响 run 的格式、裁其余 run).
- xlsx is OOXML surgery (lxml + zipfile; openpyxl deliberately not used):
  only the target cells (sheet XML, sharedStrings.xml, styles.xml) change;
  every other zip part stays byte-identical. Formula cells are refused
  (`formula_cell`), and the workbook is flagged `fullCalcOnLoad="1"` so
  values recompute on open.
"""

from __future__ import annotations

import json
import math
import sys
import zipfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from lxml import etree

MAX_INPUT_BYTES = 100 * 1024 * 1024  # mirrors the TS-side engine cap


# ------------------------------------------------------------------ #
# Outcome plumbing
# ------------------------------------------------------------------ #

@dataclass
class EngineOutcome:
    changes: list[dict[str, Any]] = field(default_factory=list)
    not_done: list[dict[str, Any]] = field(default_factory=list)

    def merged(self) -> dict[str, Any]:
        """Interleave per input-edit order. POO-450 review P1-5: `_editIndex`
        STAYS on every record — the TS side reads it to re-attach `point`
        (popping it here silently emptied every notDone entry's point and
        made undo bookkeeping mark failed rows as undone)."""
        events = [
            {"kind": "change", "editIndex": c["_editIndex"], "record": c}
            for c in self.changes
        ] + [
            {"kind": "notDone", "editIndex": n["_editIndex"], "record": n}
            for n in self.not_done
        ]
        events.sort(key=lambda e: e["editIndex"])
        changes: list[dict[str, Any]] = []
        not_done: list[dict[str, Any]] = []
        for event in events:
            (changes if event["kind"] == "change" else not_done).append(event["record"])
        return {"changes": changes, "notDone": not_done}


def not_done(edit_index: int, reason: str, detail: str | None = None) -> dict[str, Any]:
    entry: dict[str, Any] = {"_editIndex": edit_index, "reason": reason}
    if detail:
        entry["detail"] = detail[:500]
    return entry


def change_record(
    edit_index: int,
    *,
    anchor: dict[str, Any],
    before: str,
    after: str,
    op: str,
    locate: dict[str, Any],
    style_before: dict[str, Any] | None = None,
    style_after: dict[str, Any] | None = None,
    value_before: Any = None,
) -> dict[str, Any]:
    record: dict[str, Any] = {
        "_editIndex": edit_index,
        "anchor": anchor,
        "before": before,
        "after": after,
        "op": op,
        "locate": {k: v for k, v in locate.items() if v is not None},
    }
    if style_before:
        record["styleBefore"] = style_before
    if style_after:
        record["styleAfter"] = style_after
    # POO-450 review P2 (撤销保真): the ORIGINAL cell value with its JSON
    # type — `before` is a display string, so an undo built from it alone
    # would write a number/boolean cell back as text and break formulas.
    if value_before is not None:
        record["valueBefore"] = value_before
    return record


class _StopMatch(Exception):
    """Carries a notDone entry out of the generator protocol."""

    def __init__(self, entry: dict[str, Any]) -> None:
        super().__init__(str(entry.get("detail") or "anchor mismatch"))
        self.entry = entry


# ------------------------------------------------------------------ #
# Shared run-level paragraph editing (pptx + docx paragraphs both expose
# .runs with .text / .font; .text setters keep each run's rPr intact)
# ------------------------------------------------------------------ #

def paragraph_text(runs: list[Any]) -> str:
    return "".join(r.text for r in runs)


def replace_in_runs(runs: list[Any], find: str, replacement: str) -> bool:
    """Replace the first occurrence of `find` across the run sequence.

    The first overlapping run carries the replacement (its formatting wins);
    the matched span is trimmed out of every later run. Offsets are computed
    against the ORIGINAL run texts, collected before any mutation.
    """
    full = paragraph_text(runs)
    idx = full.find(find)
    if idx < 0:
        return False
    spans: list[tuple[Any, int, int]] = []
    pos = 0
    for run in runs:
        start, end = pos, pos + len(run.text)
        spans.append((run, start, end))
        pos = end
    first = True
    for run, start, end in spans:
        ov_start = max(start, idx)
        ov_end = min(end, idx + len(find))
        if ov_start >= ov_end:
            continue
        prefix = run.text[: ov_start - start]
        suffix = run.text[ov_end - start :]
        if first:
            run.text = prefix + replacement + suffix
            first = False
        else:
            run.text = prefix + suffix
    return True


def match_span(runs: list[Any], find: str) -> tuple[int, int] | None:
    start = paragraph_text(runs).find(find)
    if start < 0:
        return None
    return (start, start + len(find))


def apply_style_to_runs(runs: list[Any], style: dict[str, Any], span: tuple[int, int] | None, family: str) -> int:
    """Apply bold / fontSize / color to runs overlapping `span` (all runs
    when span is None). Returns the number of runs touched. Point sizes and
    colors are set through the owning library's unit types (python-pptx and
    python-docx Length/RGBColor share EMU/hex semantics but not classes)."""
    touched = 0
    pos = 0
    for run in runs:
        start, end = pos, pos + len(run.text)
        pos = end
        if span is not None:
            ov_start = max(start, span[0])
            ov_end = min(end, span[1])
            if ov_start >= ov_end:
                continue
        font = run.font
        if "bold" in style:
            font.bold = bool(style["bold"])
        if "fontSize" in style:
            if family == "pptx":
                from pptx.util import Pt as PptxPt

                font.size = PptxPt(float(style["fontSize"]))
            else:
                from docx.shared import Pt as DocxPt

                font.size = DocxPt(float(style["fontSize"]))
        if "color" in style:
            rgb = style["color"].lstrip("#").upper()
            if family == "pptx":
                from pptx.dml.color import RGBColor

                font.color.rgb = RGBColor.from_string(rgb)
            else:
                from docx.shared import RGBColor as DocxRGB

                font.color.rgb = DocxRGB.from_string(rgb)
        touched += 1
    return touched


def run_style_snapshot(run: Any) -> dict[str, Any]:
    """Best-effort read of the run's current formatting (for styleBefore)."""
    style: dict[str, Any] = {}
    try:
        if run.font.bold is not None:
            style["bold"] = bool(run.font.bold)
    except Exception:
        pass
    try:
        if run.font.size is not None:
            style["fontSize"] = run.font.size.pt
    except Exception:
        pass
    try:
        if run.font.color is not None and run.font.color.type is not None and run.font.color.rgb is not None:
            style["color"] = f"#{run.font.color.rgb}"
    except Exception:
        pass
    return style


def locate_fields(runs: list[Any], paragraph_number: int | None = None) -> dict[str, Any]:
    fields: dict[str, Any] = {}
    if paragraph_number is not None:
        fields["paragraph"] = paragraph_number
    lead = paragraph_text(runs)[:12]
    if lead:
        fields["paragraphLead"] = lead
    return fields


# ------------------------------------------------------------------ #
# PPTX
# ------------------------------------------------------------------ #

def iter_pptx_shapes(shapes: Any):
    from pptx.enum.shapes import MSO_SHAPE_TYPE

    for shape in shapes:
        yield shape
        try:
            if shape.shape_type == MSO_SHAPE_TYPE.GROUP:
                yield from iter_pptx_shapes(shape.shapes)
        except (AttributeError, NotImplementedError):
            pass


def shape_name(shape: Any) -> str | None:
    name = getattr(shape, "name", None)
    return str(name) if name else None


def resolve_pptx_scope(shape: Any, op: dict[str, Any], edit_index: int):
    """Yield (paragraphs, locate, anchor_extra) for the op's target scope:
    table cell (rowIndex/cellIndex) > one paragraph (paragraphIndex) > every
    paragraph of the shape."""
    anchor = op["anchor"]
    row_index = anchor.get("rowIndex")
    cell_index = anchor.get("cellIndex")
    paragraph_index = anchor.get("paragraphIndex")
    name = {"shapeName": shape_name(shape)}

    if row_index is not None or cell_index is not None:
        if not getattr(shape, "has_table", False):
            raise _StopMatch(not_done(edit_index, "anchor_not_found", "anchor names a table cell but the shape has no table"))
        table = shape.table
        try:
            cell = table.cell(int(row_index or 0), int(cell_index or 0))
        except IndexError:
            raise _StopMatch(not_done(edit_index, "anchor_not_found", "table cell out of range"))
        yield cell.text_frame.paragraphs, name, {"rowIndex": row_index, "cellIndex": cell_index}
        return

    if not getattr(shape, "has_text_frame", False):
        raise _StopMatch(not_done(edit_index, "anchor_not_found", "shape has no text body"))

    paragraphs = shape.text_frame.paragraphs
    if paragraph_index is not None:
        if int(paragraph_index) >= len(paragraphs):
            raise _StopMatch(not_done(edit_index, "anchor_not_found", "paragraphIndex out of range"))
        yield [paragraphs[int(paragraph_index)]], name, {"paragraphIndex": paragraph_index}
        return

    yield paragraphs, name, {}


def edit_pptx(path: Path, edits: list[dict[str, Any]], outcome: EngineOutcome) -> Any:
    from pptx import Presentation

    prs = Presentation(str(path))
    for edit_index, op in enumerate(edits):
        anchor = op.get("anchor") or {}
        try:
            slide_index = int(anchor.get("slideIndex", 0))
            shape_id = str(anchor.get("shapeId", ""))
        except (TypeError, ValueError):
            outcome.not_done.append(not_done(edit_index, "anchor_not_found", "bad slideIndex/shapeId"))
            continue
        if slide_index < 0 or slide_index >= len(prs.slides):
            outcome.not_done.append(not_done(edit_index, "anchor_not_found", "slideIndex out of range"))
            continue
        slide = prs.slides[slide_index]

        shape = None
        for candidate in iter_pptx_shapes(slide.shapes):
            if str(getattr(candidate, "shape_id", "")) == shape_id:
                shape = candidate
                break
        if shape is None:
            outcome.not_done.append(not_done(edit_index, "anchor_not_found", f"no shape with id {shape_id} on slide {slide_index}"))
            continue

        find = op.get("find")
        set_spec = op.get("set") or {}
        has_style = any(k in set_spec for k in ("bold", "fontSize", "color"))
        locate_base = {"slideIndex": slide_index}

        try:
            if "value" in set_spec:
                outcome.not_done.append(not_done(edit_index, "unsupported", "set.value is xlsx-only"))
            elif has_style:
                _pptx_set_style(edit_index, shape, op, find, set_spec, outcome, locate_base)
            elif find and "text" in set_spec:
                _pptx_replace_text(edit_index, shape, op, find, str(set_spec["text"]), outcome, locate_base)
            else:
                outcome.not_done.append(not_done(edit_index, "unsupported", "pptx op needs find + set.text or a style key"))
        except _StopMatch as stop:
            outcome.not_done.append(stop.entry)
    return prs


def _pptx_replace_text(
    edit_index: int,
    shape: Any,
    op: dict[str, Any],
    find: str,
    replacement: str,
    outcome: EngineOutcome,
    locate_base: dict[str, Any],
) -> None:
    anchor = dict(op["anchor"])
    for paragraphs, locate, anchor_extra in resolve_pptx_scope(shape, op, edit_index):
        for paragraph in paragraphs:
            runs = list(paragraph.runs)
            span = match_span(runs, find)
            if span is None:
                continue
            first_affected = next((r for r, s, e in _run_offsets(runs) if r.text and s < span[1] and e > span[0]), None)
            style_before = run_style_snapshot(first_affected) if first_affected is not None else None
            if not replace_in_runs(runs, find, replacement):
                continue
            anchor.update(anchor_extra)
            outcome.changes.append(
                change_record(
                    edit_index,
                    anchor=anchor,
                    before=find,
                    after=replacement,
                    op="replace-text",
                    locate={**locate_base, **locate, **locate_fields(runs)},
                    style_before=style_before,
                )
            )
            return  # one op = one place
    outcome.not_done.append(not_done(edit_index, "anchor_not_found", "find not present in the anchored shape"))


def _run_offsets(runs: list[Any]) -> list[tuple[Any, int, int]]:
    spans: list[tuple[Any, int, int]] = []
    pos = 0
    for run in runs:
        spans.append((run, pos, pos + len(run.text)))
        pos += len(run.text)
    return spans


def _pptx_set_style(
    edit_index: int,
    shape: Any,
    op: dict[str, Any],
    find: str | None,
    set_spec: dict[str, Any],
    outcome: EngineOutcome,
    locate_base: dict[str, Any],
) -> None:
    anchor = dict(op["anchor"])
    style = {k: set_spec[k] for k in ("bold", "fontSize", "color") if k in set_spec}
    for paragraphs, locate, anchor_extra in resolve_pptx_scope(shape, op, edit_index):
        for paragraph in paragraphs:
            runs = list(paragraph.runs)
            span = match_span(runs, find) if find is not None else None
            if find is not None and span is None:
                continue
            touched_runs = [r for r, s, e in _run_offsets(runs) if r.text and (span is None or (s < span[1] and e > span[0]))]
            if not touched_runs:
                continue
            first_before = run_style_snapshot(touched_runs[0])
            apply_style_to_runs(runs, style, span, family="pptx")
            first_after = run_style_snapshot(touched_runs[0])
            anchor.update(anchor_extra)
            outcome.changes.append(
                change_record(
                    edit_index,
                    anchor=anchor,
                    before=find if find is not None else paragraph_text(runs),
                    after=find if find is not None else paragraph_text(runs),
                    op="set-style",
                    locate={**locate_base, **locate, **locate_fields(runs)},
                    style_before=first_before,
                    style_after=first_after,
                )
            )
            return
    outcome.not_done.append(not_done(edit_index, "anchor_not_found", "find not present in the anchored shape"))


# ------------------------------------------------------------------ #
# DOCX
# ------------------------------------------------------------------ #

def _header_content_key(part: Any) -> str:
    """POO-450 review P3: a CONTENT key for header/footer dedup.

    `section.header` returns a fresh proxy object per access, so `id(part)`
    never matched across sections — the same physical header part linked from
    two sectPr entries was yielded twice. The part's serialized story text is
    stable regardless of proxy identity; the paragraph number is only a UI
    hint (never used for locating), so identical content yielding once is the
    intended "same content reachable twice" dedup."""
    lines: list[str] = [paragraph.text for paragraph in part.paragraphs]
    for table in getattr(part, "tables", ()) or ():
        for row in table.rows:
            for cell in row.cells:
                lines.append(cell.text)
    return "\n".join(lines)


def iter_docx_paragraphs(doc: Any):
    """Yield (paragraph, number) for body, table cells and headers/footers.

    Dedup only where the same content is reachable twice: merged cells
    (compared with `is` while the proxies are pinned by the traversal — lxml
    element proxies are transient, `id()` is NOT stable) and header/footer
    parts shared by later sections (deduped by CONTENT key — proxy `id()` is
    not stable across `section.header` accesses either). The 1-based number
    is a stable hint for the UI's 「第 N 段」 label — never used for locating."""
    counter = 0

    def numbered(paragraph: Any):
        nonlocal counter
        counter += 1
        return paragraph, counter

    def table_paragraphs(table: Any):
        seen_cells: list[Any] = []
        for row in table.rows:
            for cell in row.cells:
                if any(existing is cell._tc for existing in seen_cells):
                    continue
                seen_cells.append(cell._tc)
                for paragraph in cell.paragraphs:
                    yield numbered(paragraph)

    for paragraph in doc.paragraphs:
        yield numbered(paragraph)
    for table in doc.tables:
        yield from table_paragraphs(table)
    seen_parts: set[str] = set()
    for section in doc.sections:
        for part in (section.header, section.footer):
            if part is None or part.is_linked_to_previous:
                continue
            key = _header_content_key(part)
            if key in seen_parts:
                continue
            seen_parts.add(key)
            for paragraph in part.paragraphs:
                yield numbered(paragraph)
            for table in getattr(part, "tables", ()) or ():
                yield from table_paragraphs(table)


def locate_docx_paragraph(doc: Any, op: dict[str, Any], edit_index: int) -> tuple[Any, int, int]:
    """Context+find unique paragraph location (plan mechanism 2, docx).

    Pass 1 requires contextBefore+find+contextAfter inside one paragraph;
    several context matches fall back to find-only, and only a unique
    find-only match wins — otherwise the op is refused as ambiguous / not
    found. Paragraph indexes never participate: docx-preview splits
    paragraphs across pages, text does not."""
    find = op.get("find")
    anchor = op.get("anchor") or {}
    context_before = anchor.get("contextBefore")
    context_after = anchor.get("contextAfter")
    if not find:
        raise _StopMatch(not_done(edit_index, "anchor_not_found", "docx ops locate by text; find is required"))

    candidates: list[tuple[Any, int, int]] = []
    find_only: list[tuple[Any, int, int]] = []
    for paragraph, number in iter_docx_paragraphs(doc):
        text = paragraph.text
        pos = text.find(find)
        if pos >= 0:
            find_only.append((paragraph, number, pos))
        if context_before is not None and context_after is not None:
            hay_pos = text.find(f"{context_before}{find}{context_after}")
            if hay_pos >= 0:
                candidates.append((paragraph, number, hay_pos + len(context_before)))
        elif context_before is not None:
            hay_pos = text.find(f"{context_before}{find}")
            if hay_pos >= 0:
                candidates.append((paragraph, number, hay_pos + len(context_before)))
        elif context_after is not None:
            hay_pos = text.find(f"{find}{context_after}")
            if hay_pos >= 0:
                candidates.append((paragraph, number, hay_pos))

    if len(candidates) == 1:
        return candidates[0]
    if len(find_only) == 1:
        return find_only[0]
    if len(candidates) > 1 or len(find_only) > 1:
        raise _StopMatch(not_done(edit_index, "anchor_ambiguous", "find matches multiple paragraphs"))
    if not find_only:
        raise _StopMatch(not_done(edit_index, "anchor_not_found", "no paragraph contains find"))
    raise _StopMatch(not_done(edit_index, "anchor_ambiguous", "find matches multiple paragraphs"))


def edit_docx(path: Path, edits: list[dict[str, Any]], outcome: EngineOutcome) -> Any:
    from docx import Document

    doc = Document(str(path))
    for edit_index, op in enumerate(edits):
        set_spec = op.get("set") or {}
        try:
            if "value" in set_spec:
                outcome.not_done.append(not_done(edit_index, "unsupported", "set.value is xlsx-only"))
                continue
            paragraph, number, span_start = locate_docx_paragraph(doc, op, edit_index)
            runs = list(paragraph.runs)
            find = op.get("find")
            locate = locate_fields(runs, number)
            has_style = any(k in set_spec for k in ("bold", "fontSize", "color"))
            if has_style:
                style = {k: set_spec[k] for k in ("bold", "fontSize", "color") if k in set_spec}
                span = (span_start, span_start + len(find)) if find else None
                touched_runs = [
                    r for r, s, e in _run_offsets(runs) if r.text and (span is None or (s < span[1] and e > span[0]))
                ]
                if not touched_runs:
                    outcome.not_done.append(not_done(edit_index, "anchor_not_found", "paragraph has no runs to style"))
                    continue
                first_before = run_style_snapshot(touched_runs[0])
                apply_style_to_runs(runs, style, span, family="docx")
                first_after = run_style_snapshot(touched_runs[0])
                outcome.changes.append(
                    change_record(
                        edit_index,
                        anchor=op["anchor"],
                        before=find or paragraph.text,
                        after=find or paragraph.text,
                        op="set-style",
                        locate=locate,
                        style_before=first_before,
                        style_after=first_after,
                    )
                )
            elif find and "text" in set_spec:
                replacement = str(set_spec["text"])
                span = match_span(runs, find)
                first_affected = next(
                    (r for r, s, e in _run_offsets(runs) if r.text and span and s < span[1] and e > span[0]),
                    None,
                )
                style_before = run_style_snapshot(first_affected) if first_affected is not None else None
                if span is None or not replace_in_runs(runs, find, replacement):
                    outcome.not_done.append(not_done(edit_index, "anchor_not_found", "find vanished between locate and replace"))
                    continue
                outcome.changes.append(
                    change_record(
                        edit_index,
                        anchor=op["anchor"],
                        before=find,
                        after=replacement,
                        op="replace-text",
                        locate=locate,
                        style_before=style_before,
                    )
                )
            else:
                outcome.not_done.append(not_done(edit_index, "unsupported", "docx op needs find + set.text or a style key"))
        except _StopMatch as stop:
            outcome.not_done.append(stop.entry)
    return doc


# ------------------------------------------------------------------ #
# XLSX (OOXML surgery — openpyxl deliberately NOT used on this route)
# ------------------------------------------------------------------ #

SS_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
PKG_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
XML_SPACE = "{http://www.w3.org/XML/1998/namespace}space"


def col_letters_to_number(letters: str) -> int:
    number = 0
    for ch in letters:
        number = number * 26 + (ord(ch) - ord("A") + 1)
    return number


def number_to_col_letters(number: int) -> str:
    letters = ""
    while number > 0:
        number, rem = divmod(number - 1, 26)
        letters = chr(ord("A") + rem) + letters
    return letters


def parse_range(range_str: str, edit_index: int) -> list[str]:
    """A1 or A1:C5 → ordered cell refs (column-major, then row)."""
    parts = range_str.split(":")
    if not parts or not parts[0]:
        raise _StopMatch(not_done(edit_index, "anchor_not_found", f"bad range {range_str!r}"))
    if len(parts) == 1:
        return [parts[0].upper()]
    if len(parts) != 2:
        raise _StopMatch(not_done(edit_index, "anchor_not_found", f"bad range {range_str!r}"))

    def split_ref(ref: str) -> tuple[int, int]:
        letters = "".join(ch for ch in ref if ch.isalpha()).upper()
        digits = "".join(ch for ch in ref if ch.isdigit())
        if not letters or not digits:
            raise _StopMatch(not_done(edit_index, "anchor_not_found", f"bad range {range_str!r}"))
        return col_letters_to_number(letters), int(digits)

    c1, r1 = split_ref(parts[0])
    c2, r2 = split_ref(parts[1])
    if c1 > c2:
        c1, c2 = c2, c1
    if r1 > r2:
        r1, r2 = r2, r1
    if (c2 - c1 + 1) * (r2 - r1 + 1) > 50:
        raise _StopMatch(not_done(edit_index, "unsupported", "range covers more than 50 cells"))
    return [f"{number_to_col_letters(c)}{r}" for c in range(c1, c2 + 1) for r in range(r1, r2 + 1)]


class XlsxPackage:
    """Zip-backed view collecting exactly the parts surgery touches; every
    other entry is copied through byte-identical on write()."""

    def __init__(self, path: Path) -> None:
        self.path = path
        with zipfile.ZipFile(path) as zf:
            self.source_names = zf.namelist()
        self.parts: dict[str, bytes] = {}
        self._sheet_cache: dict[str, etree._Element] = {}
        self._sheet_paths: dict[str, str] | None = None
        self._sst: etree._Element | None = None
        self._styles: etree._Element | None = None
        self._workbook: etree._Element | None = None

    def read(self, name: str) -> bytes:
        if name not in self.parts:
            with zipfile.ZipFile(self.path) as zf:
                self.parts[name] = zf.read(name)
        return self.parts[name]

    def sheet_paths(self) -> dict[str, str]:
        if self._sheet_paths is not None:
            return self._sheet_paths
        workbook = etree.fromstring(self.read("xl/workbook.xml"))
        rels = etree.fromstring(self.read("xl/_rels/workbook.xml.rels"))
        rel_map = {
            rel.get("Id"): rel.get("Target")
            for rel in rels.findall(f"{{{PKG_REL_NS}}}Relationship")
        }
        mapping: dict[str, str] = {}
        for sheet in workbook.findall(f"{{{SS_NS}}}sheets/{{{SS_NS}}}sheet"):
            target = rel_map.get(sheet.get(f"{{{REL_NS}}}id"))
            if target is None:
                continue
            target = target.lstrip("/")
            if not target.startswith("xl/"):
                target = f"xl/{target}"
            mapping[sheet.get("name") or ""] = target
        self._sheet_paths = mapping
        return mapping

    def sheet_root(self, sheet_name: str) -> etree._Element:
        cached = self._sheet_cache.get(sheet_name)
        if cached is not None:
            return cached
        path = self.sheet_paths().get(sheet_name)
        if path is None or path not in self.source_names:
            raise KeyError(sheet_name)
        root = etree.fromstring(self.read(path))
        self._sheet_cache[sheet_name] = root
        return root

    def shared_strings_root(self) -> etree._Element | None:
        if self._sst is not None:
            return self._sst
        if "xl/sharedStrings.xml" not in self.source_names:
            return None
        self._sst = etree.fromstring(self.read("xl/sharedStrings.xml"))
        return self._sst

    def styles_root(self) -> etree._Element:
        if self._styles is None:
            self._styles = etree.fromstring(self.read("xl/styles.xml"))
        return self._styles

    def workbook_root(self) -> etree._Element:
        if self._workbook is None:
            self._workbook = etree.fromstring(self.read("xl/workbook.xml"))
        return self._workbook

    def write(self, out_path: Path) -> None:
        workbook_bytes = self._serialized_workbook()
        with zipfile.ZipFile(self.path) as zin, zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as zout:
            for name in zin.namelist():
                if name == "xl/workbook.xml":
                    zout.writestr(name, workbook_bytes)
                elif name in self.parts:
                    zout.writestr(name, self.parts[name])
                else:
                    zout.writestr(name, zin.read(name))
            # Parts ADDED by surgery (e.g. sharedStrings.xml when the source
            # workbook kept every string inline).
            for name, data in self.parts.items():
                if name not in self.source_names:
                    zout.writestr(name, data)

    def _serialized_workbook(self) -> bytes:
        root = self.workbook_root()
        calc_pr = root.find(f"{{{SS_NS}}}calcPr")
        if calc_pr is None:
            calc_pr = root.makeelement(f"{{{SS_NS}}}calcPr", {})
            # Schema order: calcPr follows sheets/externalReferences/definedNames.
            anchor_idx = 0
            for tag in ("sheets", "externalReferences", "definedNames"):
                found = root.find(f"{{{SS_NS}}}{tag}")
                if found is not None:
                    anchor_idx = max(anchor_idx, list(root).index(found) + 1)
            root.insert(anchor_idx, calc_pr)
        calc_pr.set("fullCalcOnLoad", "1")
        return etree.tostring(root, xml_declaration=True, encoding="UTF-8", standalone=True)

    # -- shared strings ------------------------------------------------

    def shared_string_index(self, value: str) -> int:
        """Index for `value`, appending a NEW `<si>` (never mutating an
        existing one — other cells may share it). When the source workbook
        keeps strings inline (no sharedStrings part), the part is created
        once and reused for every later append."""
        sst = self.shared_strings_root()
        if sst is None:
            content_types = self.read("[Content_Types].xml").decode("utf-8")
            if "sharedStrings" not in content_types:
                content_types = content_types.replace(
                    "</Types>",
                    '<Override PartName="/xl/sharedStrings.xml" '
                    'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>'
                    "</Types>",
                )
                self.parts["[Content_Types].xml"] = content_types.encode("utf-8")
            sst = etree.fromstring(
                (
                    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                    f'<sst xmlns="{SS_NS}" count="0" uniqueCount="0"/>'
                ).encode("utf-8")
            )
            self._sst = sst
        for index, si in enumerate(sst):
            texts = si.findall(f"{{{SS_NS}}}t") or si.findall(f"{{{SS_NS}}}r/{{{SS_NS}}}t")
            if "".join((t.text or "") for t in texts) == value:
                return index
        si = etree.SubElement(sst, f"{{{SS_NS}}}si")
        t = etree.SubElement(si, f"{{{SS_NS}}}t")
        t.text = value
        if value != value.strip():
            t.set(XML_SPACE, "preserve")
        sst.set("count", str(int(sst.get("count") or 0) + 1))
        sst.set("uniqueCount", str(len(sst)))
        self.parts["xl/sharedStrings.xml"] = self._serialize(sst)
        return len(sst) - 1

    @staticmethod
    def _serialize(root: etree._Element) -> bytes:
        return etree.tostring(root, xml_declaration=True, encoding="UTF-8", standalone=True)

    # -- cell access ---------------------------------------------------

    def cell_text(self, cell: etree._Element) -> str:
        cell_type = cell.get("t")
        if cell_type == "s":
            index = int(cell.findtext(f"{{{SS_NS}}}v") or "-1")
            sst = self.shared_strings_root()
            if sst is not None and 0 <= index < len(sst):
                si = sst[index]
                texts = si.findall(f"{{{SS_NS}}}t") or si.findall(f"{{{SS_NS}}}r/{{{SS_NS}}}t")
                return "".join((t.text or "") for t in texts)
            return ""
        if cell_type == "inlineStr":
            return "".join((t.text or "") for t in cell.findall(f"{{{SS_NS}}}is/{{{SS_NS}}}t"))
        return cell.findtext(f"{{{SS_NS}}}v") or ""

    def cell_value(self, cell: etree._Element) -> Any:
        """Typed cell value for undo fidelity: `t="b"` → bool, `t="s"` /
        `t="inlineStr"` → str, otherwise numeric (raw string as a last
        resort). None when the cell carries no `<v>` (empty / style-only).
        Must be read BEFORE the cell's children are cleared."""
        cell_type = cell.get("t")
        if cell_type == "b":
            return (cell.findtext(f"{{{SS_NS}}}v") or "0").strip().lower() in ("1", "true")
        if cell_type in ("s", "inlineStr"):
            return self.cell_text(cell)
        raw = cell.findtext(f"{{{SS_NS}}}v")
        if raw is None:
            return None
        try:
            return int(raw)
        except ValueError:
            pass
        try:
            return float(raw)
        except ValueError:
            return raw

    @staticmethod
    def is_formula_cell(cell: etree._Element) -> bool:
        return cell.find(f"{{{SS_NS}}}f") is not None

    def ensure_cell(self, sheet_root: etree._Element, ref: str) -> etree._Element:
        letters = "".join(ch for ch in ref if ch.isalpha()).upper()
        row_number = int("".join(ch for ch in ref if ch.isdigit()))
        row = None
        for candidate in sheet_root.iter(f"{{{SS_NS}}}row"):
            if int(candidate.get("r") or 0) == row_number:
                row = candidate
                break
        if row is None:
            row = sheet_root.makeelement(f"{{{SS_NS}}}row", {"r": str(row_number)})
            sheet_data = sheet_root.find(f"{{{SS_NS}}}sheetData")
            if sheet_data is None:
                sheet_data = sheet_root.makeelement(f"{{{SS_NS}}}sheetData", {})
                sheet_root.append(sheet_data)
            rows = sheet_data.findall(f"{{{SS_NS}}}row")
            insert_at = len(rows)
            for idx, existing in enumerate(rows):
                if int(existing.get("r") or 0) > row_number:
                    insert_at = idx
                    break
            sheet_data.insert(insert_at, row)
        cell = None
        for candidate in row.findall(f"{{{SS_NS}}}c"):
            if candidate.get("r") == ref:
                cell = candidate
                break
        if cell is None:
            cell = row.makeelement(f"{{{SS_NS}}}c", {"r": ref})
            cells = row.findall(f"{{{SS_NS}}}c")
            col_number = col_letters_to_number(letters)
            insert_at = len(cells)
            for idx, existing in enumerate(cells):
                existing_letters = "".join(ch for ch in (existing.get("r") or "") if ch.isalpha()).upper()
                if col_letters_to_number(existing_letters) > col_number:
                    insert_at = idx
                    break
            row.insert(insert_at, cell)
        return cell

    # -- styles ---------------------------------------------------------

    def cell_style(self, cell: etree._Element) -> dict[str, Any]:
        styles = self.styles_root()
        cell_xfs = styles.find(f"{{{SS_NS}}}cellXfs")
        fonts = styles.find(f"{{{SS_NS}}}fonts")
        if cell_xfs is None or fonts is None:
            return {}
        xfs = cell_xfs.findall(f"{{{SS_NS}}}xf")
        base_index = int(cell.get("s") or 0)
        if base_index >= len(xfs):
            return {}
        font_id = int(xfs[base_index].get("fontId") or 0)
        font_list = fonts.findall(f"{{{SS_NS}}}font")
        if font_id >= len(font_list):
            return {}
        font = font_list[font_id]
        info: dict[str, Any] = {}
        b = font.find(f"{{{SS_NS}}}b")
        if b is not None:
            info["bold"] = b.get("val") != "0"
        sz = font.find(f"{{{SS_NS}}}sz")
        if sz is not None:
            try:
                info["fontSize"] = float(sz.get("val"))
            except ValueError:
                pass
        color = font.find(f"{{{SS_NS}}}color")
        rgb = color.get("rgb") if color is not None else None
        if rgb and len(rgb) >= 6:
            info["color"] = "#" + rgb[-6:]
        return info

    def clone_style_for_font(self, cell: etree._Element, style: dict[str, Any]) -> int:
        """Clone the cell's xf with a cloned font carrying bold/size/color;
        return the new xf index (only styles.xml + the cell's s= change)."""
        styles = self.styles_root()
        cell_xfs = styles.find(f"{{{SS_NS}}}cellXfs")
        fonts = styles.find(f"{{{SS_NS}}}fonts")
        if cell_xfs is None or fonts is None:
            raise _StopMatch(not_done(0, "unsupported", "styles.xml missing cellXfs/fonts"))
        xfs = cell_xfs.findall(f"{{{SS_NS}}}xf")
        font_list = fonts.findall(f"{{{SS_NS}}}font")
        base_index = int(cell.get("s") or 0)
        base_xf = xfs[base_index] if base_index < len(xfs) else xfs[0]
        base_font_id = int(base_xf.get("fontId") or 0)
        base_font = font_list[base_font_id] if base_font_id < len(font_list) else None

        new_font = fonts.makeelement(f"{{{SS_NS}}}font", {})
        if base_font is not None:
            for child in base_font:
                if etree.QName(child).localname in ("b", "sz", "color", "name", "family", "charset", "scheme"):
                    new_font.append(etree.fromstring(etree.tostring(child)))
        for tag in ("b", "sz", "color"):
            existing = new_font.find(f"{{{SS_NS}}}{tag}")
            if existing is not None:
                new_font.remove(existing)
        if "bold" in style:
            b = etree.SubElement(new_font, f"{{{SS_NS}}}b")
            if not style["bold"]:
                b.set("val", "0")
        if "fontSize" in style:
            sz = etree.SubElement(new_font, f"{{{SS_NS}}}sz")
            sz.set("val", str(float(style["fontSize"])))
        if "color" in style:
            color = etree.SubElement(new_font, f"{{{SS_NS}}}color")
            color.set("rgb", "FF" + style["color"].lstrip("#").upper())
        fonts.append(new_font)
        new_font_id = len(fonts.findall(f"{{{SS_NS}}}font")) - 1
        fonts.set("count", str(new_font_id + 1))

        new_xf = cell_xfs.makeelement(f"{{{SS_NS}}}xf", dict(base_xf.attrib))
        for child in base_xf:
            new_xf.append(etree.fromstring(etree.tostring(child)))
        new_xf.set("fontId", str(new_font_id))
        new_xf.set("applyFont", "1")
        cell_xfs.append(new_xf)
        new_xf_index = len(cell_xfs.findall(f"{{{SS_NS}}}xf")) - 1
        cell_xfs.set("count", str(new_xf_index + 1))
        self.parts["xl/styles.xml"] = self._serialize(styles)
        return new_xf_index


def edit_xlsx(path: Path, edits: list[dict[str, Any]], outcome: EngineOutcome) -> XlsxPackage:
    pkg = XlsxPackage(path)
    sheet_paths = pkg.sheet_paths()
    for edit_index, op in enumerate(edits):
        anchor = op.get("anchor") or {}
        sheet_name = anchor.get("sheetName") or ""
        range_str = anchor.get("range") or ""
        if sheet_name not in sheet_paths:
            outcome.not_done.append(not_done(edit_index, "anchor_not_found", f"no sheet named {sheet_name}"))
            continue
        set_spec = op.get("set") or {}
        find = op.get("find")
        try:
            sheet_root = pkg.sheet_root(sheet_name)
            refs = parse_range(range_str, edit_index)
        except KeyError:
            outcome.not_done.append(not_done(edit_index, "anchor_not_found", f"no sheet named {sheet_name}"))
            continue
        except _StopMatch as stop:
            outcome.not_done.append(stop.entry)
            continue
        sheet_path = sheet_paths[sheet_name]

        for ref in refs:
            cell = None
            for candidate in sheet_root.iter(f"{{{SS_NS}}}c"):
                if candidate.get("r") == ref:
                    cell = candidate
                    break
            if cell is not None and pkg.is_formula_cell(cell):
                outcome.not_done.append(not_done(edit_index, "formula_cell", f"{sheet_name}!{ref} holds a formula"))
                continue

            if "value" in set_spec:
                _xlsx_set_value(pkg, sheet_root, sheet_path, ref, cell, set_spec["value"], edit_index, sheet_name, outcome)
                continue
            if any(k in set_spec for k in ("bold", "fontSize", "color")):
                _xlsx_set_style(pkg, sheet_root, sheet_path, ref, cell, set_spec, edit_index, sheet_name, outcome)
                continue
            if find and "text" in set_spec:
                _xlsx_replace_text(
                    pkg, sheet_root, sheet_path, ref, cell, find, str(set_spec["text"]), edit_index, sheet_name, outcome
                )
                continue
            outcome.not_done.append(not_done(edit_index, "unsupported", "xlsx op needs set.value, set.text+find or a style key"))
    return pkg


def _xlsx_set_value(
    pkg: XlsxPackage,
    sheet_root: etree._Element,
    sheet_path: str,
    ref: str,
    cell: etree._Element | None,
    value: Any,
    edit_index: int,
    sheet_name: str,
    outcome: EngineOutcome,
) -> None:
    before = pkg.cell_text(cell) if cell is not None else ""
    # Read the ORIGINAL typed value now — the loop below clears the cell's
    # children, after which the old type is unrecoverable (`before` is only
    # a display string).
    value_before = pkg.cell_value(cell) if cell is not None else None
    target = cell if cell is not None else pkg.ensure_cell(sheet_root, ref)
    for child in list(target):
        target.remove(child)
    if isinstance(value, bool):
        target.set("t", "b")
        v = etree.SubElement(target, f"{{{SS_NS}}}v")
        v.text = "1" if value else "0"
        after = "TRUE" if value else "FALSE"
    elif isinstance(value, (int, float)):
        if not math.isfinite(float(value)):
            outcome.not_done.append(not_done(edit_index, "unsupported", f"{ref}: non-finite number"))
            return
        target.attrib.pop("t", None)
        v = etree.SubElement(target, f"{{{SS_NS}}}v")
        v.text = repr(float(value)) if isinstance(value, float) else str(value)
        after = v.text or ""
    else:
        text = str(value)
        index = pkg.shared_string_index(text)
        target.set("t", "s")
        v = etree.SubElement(target, f"{{{SS_NS}}}v")
        v.text = str(index)
        after = text
    pkg.parts[sheet_path] = pkg._serialize(sheet_root)
    outcome.changes.append(
        change_record(
            edit_index,
            anchor={"kind": "xlsx", "sheetName": sheet_name, "range": ref},
            before=before,
            after=after,
            op="set-value",
            locate={"sheetName": sheet_name, "cell": ref},
            value_before=value_before,
        )
    )


def _xlsx_replace_text(
    pkg: XlsxPackage,
    sheet_root: etree._Element,
    sheet_path: str,
    ref: str,
    cell: etree._Element | None,
    find: str,
    replacement: str,
    edit_index: int,
    sheet_name: str,
    outcome: EngineOutcome,
) -> None:
    if cell is None:
        outcome.not_done.append(not_done(edit_index, "anchor_not_found", f"{sheet_name}!{ref} is empty"))
        return
    current = pkg.cell_text(cell)
    if find not in current:
        outcome.not_done.append(not_done(edit_index, "anchor_not_found", f"find not present in {sheet_name}!{ref}"))
        return
    after = current.replace(find, replacement, 1)
    if cell.get("t") == "inlineStr":
        is_el = cell.find(f"{{{SS_NS}}}is")
        if is_el is not None:
            for t in is_el.findall(f"{{{SS_NS}}}t"):
                t.text = after
    else:
        index = pkg.shared_string_index(after)
        cell.set("t", "s")
        for child in list(cell):
            cell.remove(child)
        v = etree.SubElement(cell, f"{{{SS_NS}}}v")
        v.text = str(index)
    pkg.parts[sheet_path] = pkg._serialize(sheet_root)
    outcome.changes.append(
        change_record(
            edit_index,
            anchor={"kind": "xlsx", "sheetName": sheet_name, "range": ref},
            before=find,
            after=replacement,
            op="replace-text",
            locate={"sheetName": sheet_name, "cell": ref},
        )
    )


def _xlsx_set_style(
    pkg: XlsxPackage,
    sheet_root: etree._Element,
    sheet_path: str,
    ref: str,
    cell: etree._Element | None,
    set_spec: dict[str, Any],
    edit_index: int,
    sheet_name: str,
    outcome: EngineOutcome,
) -> None:
    if cell is None:
        outcome.not_done.append(not_done(edit_index, "anchor_not_found", f"{sheet_name}!{ref} is empty"))
        return
    style = {k: set_spec[k] for k in ("bold", "fontSize", "color") if k in set_spec}
    try:
        style_before = pkg.cell_style(cell)
        new_index = pkg.clone_style_for_font(cell, style)
    except _StopMatch as stop:
        outcome.not_done.append(stop.entry)
        return
    cell.set("s", str(new_index))
    pkg.parts[sheet_path] = pkg._serialize(sheet_root)
    outcome.changes.append(
        change_record(
            edit_index,
            anchor={"kind": "xlsx", "sheetName": sheet_name, "range": ref},
            before="",
            after="",
            op="set-style",
            locate={"sheetName": sheet_name, "cell": ref},
            style_before=style_before,
            style_after=style,
        )
    )


# ------------------------------------------------------------------ #
# Driver
# ------------------------------------------------------------------ #

HANDLERS = {".pptx": edit_pptx, ".docx": edit_docx, ".xlsx": edit_xlsx}


def main() -> int:
    raw = sys.stdin.buffer.read()
    if len(raw) > MAX_INPUT_BYTES:
        print("input exceeds the 100MB engine cap", file=sys.stderr)
        return 2
    try:
        request = json.loads(raw.decode("utf-8"))
        source = Path(request["file"])
        edits = list(request["edits"])
        out_path = Path(request["outPath"])
    except (ValueError, KeyError, TypeError) as error:
        print(f"bad request: {error}", file=sys.stderr)
        return 2

    suffix = source.suffix.lower()
    handler = HANDLERS.get(suffix)
    if handler is None:
        print(f"unsupported format: {suffix}", file=sys.stderr)
        return 3
    if not source.is_file():
        print(f"source file missing: {source}", file=sys.stderr)
        return 4

    outcome = EngineOutcome()
    try:
        artifact = handler(source, edits, outcome)
    except Exception as error:  # engine-level failure: no outPath, no partial file
        print(f"engine error: {type(error).__name__}: {error}", file=sys.stderr)
        return 5

    if outcome.changes:
        try:
            persist_artifact(artifact, source, out_path, suffix)
        except Exception as error:
            print(f"engine error: persist failed: {type(error).__name__}: {error}", file=sys.stderr)
            return 5

    sys.stdout.write(json.dumps(outcome.merged(), ensure_ascii=False))
    return 0


def persist_artifact(artifact: Any, source: Path, out_path: Path, suffix: str) -> None:
    """Write the edited copy to outPath. Never touches `source`."""
    if suffix == ".xlsx":
        artifact.write(out_path)  # byte-preserving zip rewrite
    else:
        artifact.save(str(out_path))  # python-pptx / python-docx save


if __name__ == "__main__":
    sys.exit(main())
