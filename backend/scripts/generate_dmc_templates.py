"""Generate blank SAP S/4HANA Migration Cockpit (DMC) template files.

Clones original populated SAP DMC files in ``backend/data/DMC/`` (such as
``Customer1.xlsx``, ``Vendor1.xlsx``, ``Material1.xlsx`` and their ``.xml``
counterparts) using the template-cloning pattern from ``Project/Project/code.py``
and ``Project/Split Files/split_assets.py``:
- Preserves ``Introduction`` and ``Field List`` metadata sheets intact.
- Preserves Rows 1-8 (SAP header banner, hidden structure/field/type metadata,
  group headers, field descriptions, merges, styles, and data validations).
- Deletes all sample/populated data rows from Row 9 onward.
- Saves the blank templates into ``backend/data/DMC/export/`` named by SAP object
  name (e.g., ``Customer.xlsx``, ``Customer.xml``, ``Vendor.xlsx``,
  ``Vendor.xml``, ``Material.xlsx``, ``Material.xml``).
"""

import os
import re
import glob
from typing import Dict, Tuple
import openpyxl


BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DMC_DIR = os.path.join(BASE_DIR, "data", "DMC")
EXPORT_DIR = os.path.join(DMC_DIR, "export")

HEADER_ROW = 8
DATA_START_ROW = 9
METADATA_SHEETS = {"Introduction", "Field List"}

WORKSHEET_RE = re.compile(
    r'(<Worksheet\b[^>]*ss:Name="([^"]+)"[^>]*>)(.*?)(</Worksheet>)',
    re.DOTALL,
)
TABLE_RE = re.compile(r'(<Table\b[^>]*>)(.*?)(</Table>)', re.DOTALL)
ROW_RE = re.compile(r'[ \t]*<Row\b(?:[^>]*/>|.*?</Row>)[ \t]*(?:\r?\n)?', re.DOTALL)
ROW_OPEN_RE = re.compile(r'^[ \t]*<Row\b([^>]*)>', re.DOTALL)
ROW_INDEX_RE = re.compile(r'\bss:Index="(\d+)"')
EXPANDED_ROW_RE = re.compile(r'(ss:ExpandedRowCount=")(\d+)(")')
FILTER_REF_RE = re.compile(
    r'(<NamedRange\b[^>]*ss:Name="_FilterDatabase"[^>]*ss:RefersTo="[^"]*R\d+C\d+:R)(\d+)(C\d+")'
)


def derive_object_filename(filename: str) -> str:
    """Map '<Object>1.<ext>' (or '<Object>_sample.<ext>') to '<Object>.<ext>'."""
    stem, ext = os.path.splitext(filename)
    clean_stem = re.sub(r"1$", "", stem)
    return f"{clean_stem}{ext}"


def _clamp_autofilter_ref(ref: str, max_row: int = HEADER_ROW) -> str:
    """Clamp an Excel auto-filter range's end row (e.g. A8:FB309 -> A8:FB8)."""
    if ":" not in ref:
        return ref
    start, end = ref.split(":", 1)
    end_clamped = re.sub(r"(\d+)$", str(max_row), end)
    return f"{start}:{end_clamped}"


def clone_xlsx_template(src_path: str, dst_path: str) -> Dict[str, Tuple[int, int]]:
    """Clone an SAP DMC .xlsx file and strip data rows (Row 9+) on data sheets.

    Returns a mapping of sheet_name -> (original_rows, remaining_rows) for
    modified data sheets.
    """
    wb = openpyxl.load_workbook(src_path, data_only=False)
    stats: Dict[str, Tuple[int, int]] = {}

    for sheet_name in wb.sheetnames:
        if sheet_name in METADATA_SHEETS:
            continue

        ws = wb[sheet_name]
        orig_rows = ws.max_row
        if orig_rows >= DATA_START_ROW:
            ws.delete_rows(DATA_START_ROW, orig_rows - HEADER_ROW)
            if ws.auto_filter and ws.auto_filter.ref:
                ws.auto_filter.ref = _clamp_autofilter_ref(
                    ws.auto_filter.ref, HEADER_ROW
                )
            stats[sheet_name] = (orig_rows, ws.max_row)

    wb.save(dst_path)
    return stats


def _strip_xml_table_rows(table_body: str) -> Tuple[str, int, int, int]:
    """Keep Rows 1-8 inside a SpreadsheetML <Table> and drop Row 9+.

    Returns (new_table_body, total_rows_seen, kept_last_row_idx, removed_count).
    """
    parts = []
    last_pos = 0
    current_row_idx = 0
    kept_last_row_idx = 0
    total_rows_seen = 0
    removed_count = 0

    for match in ROW_RE.finditer(table_body):
        row_xml = match.group(0)
        open_match = ROW_OPEN_RE.match(row_xml)
        idx_match = (
            ROW_INDEX_RE.search(open_match.group(1)) if open_match else None
        )
        if idx_match:
            current_row_idx = int(idx_match.group(1))
        else:
            current_row_idx += 1

        total_rows_seen += 1
        parts.append(table_body[last_pos:match.start()])
        if current_row_idx <= HEADER_ROW:
            parts.append(row_xml)
            kept_last_row_idx = current_row_idx
        else:
            removed_count += 1
        last_pos = match.end()

    parts.append(table_body[last_pos:])
    return "".join(parts), total_rows_seen, kept_last_row_idx, removed_count


def clone_xml_template(src_path: str, dst_path: str) -> Dict[str, Tuple[int, int]]:
    """Clone an SAP DMC SpreadsheetML 2003 .xml file with data rows removed.

    Preserves XML declarations, <?mso-application?> processing instructions,
    <Styles>, namespaces, Introduction, Field List, and Rows 1-8 verbatim.
    """
    with open(src_path, "r", encoding="utf-8") as f:
        content = f.read()

    stats: Dict[str, Tuple[int, int]] = {}

    def _process_worksheet(ws_match: re.Match) -> str:
        open_ws, sheet_name, inner_ws, close_ws = ws_match.groups()
        if sheet_name in METADATA_SHEETS:
            return ws_match.group(0)

        table_match = TABLE_RE.search(inner_ws)
        if not table_match:
            return ws_match.group(0)

        open_tbl, tbl_body, close_tbl = table_match.groups()
        new_tbl_body, total_seen, kept_last_idx, removed_count = _strip_xml_table_rows(
            tbl_body
        )

        if removed_count == 0:
            return ws_match.group(0)

        new_open_tbl = EXPANDED_ROW_RE.sub(
            rf"\g<1>{kept_last_idx}\g<3>", open_tbl
        )
        new_inner_ws = (
            inner_ws[:table_match.start()]
            + new_open_tbl
            + new_tbl_body
            + close_tbl
            + inner_ws[table_match.end():]
        )
        new_inner_ws = FILTER_REF_RE.sub(
            lambda m: f"{m.group(1)}{min(int(m.group(2)), HEADER_ROW)}{m.group(3)}",
            new_inner_ws,
        )

        stats[sheet_name] = (total_seen, kept_last_idx)
        return f"{open_ws}{new_inner_ws}{close_ws}"

    cleaned_content = WORKSHEET_RE.sub(_process_worksheet, content)

    with open(dst_path, "w", encoding="utf-8", newline="") as f:
        f.write(cleaned_content)

    return stats


def generate_templates(
    dmc_dir: str = DMC_DIR, output_dir: str = EXPORT_DIR
) -> None:
    """Find original '*1.xlsx' and '*1.xml' DMC files and generate blank object templates."""
    if not os.path.isdir(dmc_dir):
        raise FileNotFoundError(f"DMC directory not found: {dmc_dir}")

    xlsx_sources = sorted(glob.glob(os.path.join(dmc_dir, "*1.xlsx")))
    xml_sources = sorted(glob.glob(os.path.join(dmc_dir, "*1.xml")))
    sources = xlsx_sources + xml_sources

    if not sources:
        print(f"No '*1.xlsx' or '*1.xml' source files found in {dmc_dir}")
        return

    os.makedirs(output_dir, exist_ok=True)
    print(f"Source DMC Directory: {dmc_dir}")
    print(f"Output DMC Directory: {output_dir}")
    print(f"Found {len(sources)} original DMC file(s) to clone...\n")

    for src_path in sources:
        src_name = os.path.basename(src_path)
        dst_name = derive_object_filename(src_name)
        dst_path = os.path.join(output_dir, dst_name)

        if src_name.lower().endswith(".xlsx"):
            stats = clone_xlsx_template(src_path, dst_path)
        elif src_name.lower().endswith(".xml"):
            stats = clone_xml_template(src_path, dst_path)
        else:
            continue

        total_removed = sum(orig - rem for orig, rem in stats.values())
        print(
            f"[OK] {src_name} -> {dst_name} "
            f"({len(stats)} data sheets stripped, {total_removed} data rows removed)"
        )
        for sheet, (orig, rem) in stats.items():
            print(f"     - {sheet}: {orig} rows -> {rem} rows")


if __name__ == "__main__":
    generate_templates()
