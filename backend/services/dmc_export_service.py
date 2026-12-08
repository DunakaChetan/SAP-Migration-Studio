"""SAP S/4HANA Migration Cockpit (DMC / LTMC) Export Service.

Loads blank cloned SAP DMC templates from ``backend/data/DMC/export/`` (or a
user-uploaded official SAP DMC ``.xlsx`` / ``.xml`` template), maps only the
final Step 7 output fields and data into the matching migration sheets, checks
SAP mandatory (``*``) and field-length constraints, and streams valid ``.xlsx``
and SpreadsheetML 2003 ``.xml`` files ready for SAP Cockpit upload.
"""

from __future__ import annotations

import logging
import os
import re
from copy import copy
from io import BytesIO
from typing import Any, Dict, List, Optional, Sequence, Tuple
from xml.sax.saxutils import escape as xml_escape

import openpyxl
from openpyxl.styles import Alignment, Font

from services.supabase_client import supabase_service
from services.dataset_store import (
    get_cached,
    load_stage_dataset,
    make_dataset_key,
    paginate_rows,
    set_cached,
)

logger = logging.getLogger(__name__)

_TEMPLATE_META_CACHE: Dict[str, Tuple[float, List[Dict[str, Any]]]] = {}
_ROW9_STYLES_CACHE: Dict[str, Dict[str, Dict[int, Any]]] = {}

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DMC_DIR = os.path.join(BASE_DIR, "data", "DMC")
EXPORT_TEMPLATE_DIR = os.path.join(DMC_DIR, "export")

HEADER_ROW = 8
DATA_START_ROW = 9
METADATA_SHEETS = {"Introduction", "Field List"}

OBJECT_TEMPLATE_MAP = {
    "CUSTOMER": "Customer",
    "VENDOR": "Vendor",
    "SUPPLIER": "Vendor",
    "MATERIAL": "Material",
    "PRODUCT": "Material",
}

# Cross-walk synonyms between ECC / Step 7 flat names and S/4HANA DMC Row 5 names
SAP_FIELD_SYNONYMS: Dict[str, List[str]] = {
    "KUNNR": ["CUSTOMER", "CUSTOMER_NUMBER", "CUST_ID", "CUSTOMER_ID", "BPNUM"],
    "LIFNR": ["VENDOR", "VENDOR_NUMBER", "VENDOR_ID", "SUPPLIER", "SUPPLIER_ID", "BPNUM"],
    "PRODUCT": ["MATNR", "MATERIAL", "MATERIAL_NUMBER", "MATERIAL_ID", "PRODUCT_NUMBER"],
    "MATNR": ["PRODUCT", "MATERIAL", "MATERIAL_NUMBER", "MATERIAL_ID"],
    "NAMORG1": ["NAME1", "NAME", "CUSTOMER_NAME", "VENDOR_NAME", "ORG_NAME1"],
    "NAMORG2": ["NAME2", "ORG_NAME2"],
    "NAME_FIRST": ["NAME1", "NAME", "VENDOR_NAME", "FIRST_NAME"],
    "NAME_LAST": ["NAME2", "LAST_NAME"],
    "NAME1": ["NAMORG1", "NAME_FIRST", "NAME", "CUSTOMER_NAME", "VENDOR_NAME"],
    "NAME2": ["NAMORG2", "NAME_LAST"],
    "CITY1": ["ORT01", "CITY"],
    "ORT01": ["CITY1", "CITY"],
    "POST_CODE1": ["PSTLZ", "POSTAL_CODE", "POST_CODE", "ZIP", "ZIPCODE"],
    "PSTLZ": ["POST_CODE1", "POSTAL_CODE", "POST_CODE", "ZIP", "ZIPCODE"],
    "COUNTRY": ["LAND1", "COUNTRY_KEY", "COUNTRY_CODE"],
    "LAND1": ["COUNTRY", "COUNTRY_KEY", "COUNTRY_CODE"],
    "REGION": ["REGIO", "STATE", "PROVINCE"],
    "REGIO": ["REGION", "STATE", "PROVINCE"],
    "STREET": ["STRAS", "STREET_ADDRESS", "ADDRESS"],
    "STRAS": ["STREET", "STREET_ADDRESS", "ADDRESS"],
    "TEL_NUMBER": ["TELF1", "TELEPHONE", "PHONE"],
    "TELF1": ["TEL_NUMBER", "TELEPHONE", "PHONE"],
    "SMTP_ADDR": ["EMAIL", "E_MAIL", "EMAIL_ADDRESS"],
    "LANGU_CORR": ["SPRAS", "LANGU", "LANGUAGE"],
    "SPRAS": ["LANGU_CORR", "LANGU", "LANGUAGE"],
    "TAXNUM": ["STCD1", "STCD2", "TAX_NUMBER", "TAX_NUM"],
    "STCD1": ["TAXNUM", "TAX_NUMBER", "TAX_NUM"],
    "BU_GROUP": ["KTOKD", "KTOKK", "BP_GROUP", "ACCOUNT_GROUP"],
    "TAXM1": ["TAXKD", "TAX_CLASS"],
    "TAXKD": ["TAXM1", "TAX_CLASS"],
}

# Core org-unit sheets that legitimately activate when their org key exists
# even if no optional non-key attributes are populated.
ORG_UNIT_SHEETS: Dict[str, str] = {
    "Company Data": "BUKRS",
    "Sales Data": "VKORG",
    "Purchasing Organization Data": "EKORG",
    "Plant Data": "WERKS",
    "Storage Locations": "LGORT",
    "Valuation Data": "BWKEY",
    "Bank Details": "BANKN",
    "Bank Data": "BANKN",
}

# Sheets whose columns overlap with General Data and require explicit discriminator fields
RESTRICTED_SUBSHEETS: Dict[str, set[str]] = {
    "Additional Addresses": {"BU_ADEXT"},
    "Address Usages": {"BU_ADEXT", "ADR_KIND"},
    "International Address Versions": {"NATION", "BU_ADEXT"},
    "BP Roles": {"BP_ROLE"},
    "Contact Person": {"PARNR", "VNAME", "LNAME"},
    "Contact Internat. Addr. Vers.": {"PARNR", "NATION"},
    "Cont. Intern. Address Versions": {"PARNR", "NATION"},
    "VAT Reg. Number Against Cust.": {"STCD1", "STCD2", "DATAB", "GESTYP"},
    "VAT Reg. Number Against Suppl.": {"STCD1", "STCD2", "DATAB", "GESTYP"},
    "Unloading Point": {"ABLAD"},
    "Receiving Point": {"EMPST"},
    "Departments": {"ABTNR"},
    "General Texts": {"TDID", "TEXT_LINES"},
    "Company Texts": {"TDID", "TEXT_LINES"},
    "Sales Organization Texts": {"TDID", "TEXT_LINES"},
    "Purchasing Texts": {"TDID", "TEXT_LINES"},
    "Receipt Texts": {"MTXID", "MAKTM"},
    "Tax Payment Classification": {"PAYTYPE"},
    "Tax Type Assignment": {"TAXTYPE", "STCEG"},
    "VAT - Cash Account. Regulation": {"VOC_IND"},
    "Storing Contract Details": {"IE_CONTRACT_NO"},
    "Storing SIN and Site Address": {"IE_CONTRACT_NO", "IE_SIN"},
    "Italy - CUP, CIG and MGO Codes": {"ITCUP", "ITCIG", "ITMGO"},
    "Pattern of Due Date Shift": {"WFCID", "HOLIDUEDATE"},
    "Individual - Corporate Numbers": {"JP_TYPE", "JP_VALUE"},
    "Tax Payment Attributes": {"TAX_OFFICE", "PAYER_STATUS"},
    "Supplier Certificates": {"CERT_ID", "CERT_NO"},
    "Tax Card Data": {"TAX_FILE_NO", "TAX_CARD_NO"},
    "Additional Descriptions": {"SPRAS"},
}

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


def resolve_object_name(target_object: str) -> str:
    """Normalize target object names (e.g. 'CUSTOMER' -> 'Customer')."""
    raw = str(target_object or "").strip()
    upper = raw.upper()
    for token, canonical in OBJECT_TEMPLATE_MAP.items():
        if token in upper:
            return canonical
    return raw or "Customer"


def get_template_paths(target_object: str) -> Tuple[str, str, str]:
    """Return (canonical_object, xlsx_template_path, xml_template_path)."""
    canonical = resolve_object_name(target_object)
    xlsx_path = os.path.join(EXPORT_TEMPLATE_DIR, f"{canonical}.xlsx")
    xml_path = os.path.join(EXPORT_TEMPLATE_DIR, f"{canonical}.xml")
    return canonical, xlsx_path, xml_path


def _clean_col_key(col_name: str) -> str:
    """Strip numeric order prefixes like '[0]' and whitespace from column names."""
    return re.sub(r"^\[\d+\]\s*", "", str(col_name or "").strip())


def _extract_sap_base(field_ref: str) -> Tuple[str, str]:
    """Split '[0]S_CUST_GEN.KUNNR' into ('S_CUST_GEN', 'KUNNR')."""
    cleaned = _clean_col_key(field_ref)
    if "." in cleaned:
        struct, field = cleaned.rsplit(".", 1)
        return struct.strip().upper(), field.strip().upper()
    return "", cleaned.upper()


def _parse_row6_descriptor(descriptor: Any) -> Tuple[Optional[int], str]:
    """Parse SAP Row 6 metadata like 'ETE;80;0;C;80;0' -> (80, 'C')."""
    if not descriptor:
        return None, "C"
    parts = [p.strip() for p in str(descriptor).split(";")]
    max_len = None
    sap_type = "C"
    if len(parts) > 1 and parts[1].isdigit() and int(parts[1]) > 0:
        max_len = int(parts[1])
    if len(parts) > 3 and parts[3]:
        sap_type = parts[3].upper()
    return max_len, sap_type


def _is_row8_mandatory(desc_val: Any) -> Tuple[str, bool]:
    """Extract first-line label and mandatory '*' flag from Row 8 header text."""
    if not desc_val:
        return "", False
    lines = [ln.strip() for ln in str(desc_val).splitlines() if ln.strip()]
    label = lines[0] if lines else ""
    is_req = label.endswith("*") or "mandatory for sheet" in str(desc_val).lower()
    return label.rstrip("*").strip(), is_req


def _sanitize_xml_text(value: str) -> str:
    """Escape XML entities and strip ASCII control chars invalid in XML 1.0."""
    cleaned = re.sub(r"[\x00-\x08\x0B\x0C\x0E-\x1F]", "", value)
    return xml_escape(cleaned)


def _load_pipeline_context(
    project_id: Optional[str],
    target_object: str,
    mock_cycle: Optional[str] = "mock-0",
    rows_override: Optional[List[Dict[str, Any]]] = None,
    mappings_override: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """Load real transformed output rows, mappings, and sap_fields from Supabase."""
    canonical = resolve_object_name(target_object)
    active_mock = mock_cycle or "mock-0"
    rows: List[Dict[str, Any]] = list(rows_override or [])
    mappings: List[Dict[str, Any]] = list(mappings_override or [])
    sap_fields: List[Dict[str, Any]] = []
    data_source = "frontend_step7" if rows else "none"

    try:
        client = supabase_service.get_client()
        res_obj = (
            client.table("sap_objects")
            .select("id, name, description")
            .ilike("name", canonical)
            .limit(1)
            .execute()
        )
        object_id = res_obj.data[0]["id"] if res_obj.data else None

        if object_id:
            res_fields = (
                client.table("sap_fields")
                .select("*")
                .eq("object_id", object_id)
                .execute()
            )
            sap_fields = res_fields.data or []

            if project_id and not rows:
                for stage_name, label in (
                    ("transform", "transformed_data"),
                    ("cleanse", "cleansed_data"),
                    ("harmonize", "harmonized_data"),
                ):
                    bundle = load_stage_dataset(
                        client,
                        stage=stage_name,
                        project_id=project_id,
                        target_object=canonical,
                        mock_cycle=active_mock,
                        prefer_cache=True,
                    )
                    extracted = bundle.get("rows") or []
                    if extracted:
                        rows = extracted
                        data_source = label
                        break

            if project_id and not mappings:
                res_map = (
                    client.table("user_corrected_mappings")
                    .select(
                        "source_field_name, transform_rule, confidence, "
                        "sap_fields!inner(field_name, sap_structure, object_id)"
                    )
                    .eq("project_id", project_id)
                    .eq("sap_fields.object_id", object_id)
                    .eq("mock_cycle", active_mock)
                    .execute()
                )
                for m in res_map.data or []:
                    sf = m.get("sap_fields") or {}
                    struct = sf.get("sap_structure") or ""
                    fname = sf.get("field_name") or ""
                    mappings.append({
                        "src": _clean_col_key(m.get("source_field_name", "")),
                        "sap": f"{struct}.{fname}" if struct else fname,
                        "tr": m.get("transform_rule", "none"),
                    })
    except Exception as exc:
        logger.warning(f"Failed loading Supabase context for DMC export: {exc}")

    return {
        "canonical_object": canonical,
        "rows": rows,
        "mappings": mappings,
        "sap_fields": sap_fields,
        "data_source": data_source,
    }


def _build_column_lookup(
    rows: List[Dict[str, Any]],
    mappings: List[Dict[str, Any]],
) -> Tuple[List[str], Dict[str, List[str]]]:
    """Index actual final output columns by exact, clean, base, and mapped SAP names."""
    if not rows:
        return [], {}

    raw_keys: List[str] = []
    seen = set()
    for row in rows[:25]:
        for k in row.keys():
            ks = str(k)
            if ks not in seen:
                seen.add(ks)
                raw_keys.append(ks)

    # Filter out columns that are completely empty across all rows so unused
    # placeholders don't falsely activate optional sub-sheets.
    populated_keys = [
        k for k in raw_keys
        if any(str(r.get(k, "")).strip() != "" for r in rows)
    ]

    lookup: Dict[str, List[str]] = {}

    def _add(alias: str, raw_key: str) -> None:
        a = alias.strip().upper()
        if not a:
            return
        bucket = lookup.setdefault(a, [])
        if raw_key not in bucket:
            bucket.append(raw_key)

    for raw_key in populated_keys:
        clean_k = _clean_col_key(raw_key)
        struct, base = _extract_sap_base(clean_k)
        _add(raw_key, raw_key)
        _add(clean_k, raw_key)
        if struct and base:
            _add(f"{struct}.{base}", raw_key)
        if base:
            _add(base, raw_key)

    for m in mappings:
        src = _clean_col_key(m.get("src", ""))
        sap = _clean_col_key(m.get("sap", ""))
        if not src or not sap:
            continue
        matched_raw = lookup.get(src.upper()) or lookup.get(src.split(".")[-1].upper())
        if not matched_raw:
            continue
        sap_struct, sap_base = _extract_sap_base(sap)
        for rk in matched_raw:
            if sap_struct and sap_base:
                _add(f"{sap_struct}.{sap_base}", rk)
            if sap_base:
                _add(sap_base, rk)

    return populated_keys, lookup


def _resolve_raw_key_for_template_col(
    sap_struct: str,
    sap_field: str,
    col_lookup: Dict[str, List[str]],
) -> Optional[str]:
    """Find the matching final-output column key for a template (structure, field)."""
    sf_upper = sap_field.upper()
    st_upper = sap_struct.upper()

    # 1. Exact SAP structure.field match
    if st_upper and f"{st_upper}.{sf_upper}" in col_lookup:
        return col_lookup[f"{st_upper}.{sf_upper}"][0]

    # 2. Exact technical field name match
    if sf_upper in col_lookup:
        return col_lookup[sf_upper][0]

    # 3. Normalized alphanumeric match
    norm_target = re.sub(r"[^A-Z0-9]", "", sf_upper)
    for k, raw_keys in col_lookup.items():
        if "." in k:
            continue
        if re.sub(r"[^A-Z0-9]", "", k) == norm_target and norm_target:
            return raw_keys[0]

    # 4. Known SAP ECC <-> S/4HANA DMC field synonyms
    for syn in SAP_FIELD_SYNONYMS.get(sf_upper, []):
        if st_upper and f"{st_upper}.{syn}" in col_lookup:
            return col_lookup[f"{st_upper}.{syn}"][0]
        if syn in col_lookup:
            return col_lookup[syn][0]

    return None


def _parse_xlsx_template_sheets(
    wb: openpyxl.Workbook,
    sap_fields: List[Dict[str, Any]],
) -> List[Dict[str, Any]]:
    """Extract schema metadata for every data sheet in a cloned SAP DMC workbook."""
    sf_by_struct_field: Dict[Tuple[str, str], Dict[str, Any]] = {}
    sf_by_field: Dict[str, Dict[str, Any]] = {}
    for sf in sap_fields:
        fname = str(sf.get("field_name") or "").strip().upper()
        struct = str(sf.get("sap_structure") or "").strip().upper()
        if fname:
            sf_by_field.setdefault(fname, sf)
            if struct:
                sf_by_struct_field[(struct, fname)] = sf

    sheets_meta: List[Dict[str, Any]] = []
    for sheet_name in wb.sheetnames:
        if sheet_name in METADATA_SHEETS:
            continue

        ws = wb[sheet_name]
        columns: List[Dict[str, Any]] = []

        # Resolve horizontally merged Row 7 group headers (especially "Key" spans)
        row7_groups: Dict[int, str] = {}
        for rng in ws.merged_cells.ranges:
            if rng.min_row <= 7 <= rng.max_row:
                val = ws.cell(rng.min_row, rng.min_col).value
                if val is not None and str(val).strip():
                    for c_i in range(rng.min_col, rng.max_col + 1):
                        row7_groups[c_i] = str(val).strip()

        current_group = ""
        for col_idx in range(1, ws.max_column + 1):
            tech_field = ws.cell(5, col_idx).value
            if tech_field is None or str(tech_field).strip() == "":
                continue

            tech_str = str(tech_field).strip()
            struct_val = ws.cell(4, col_idx).value
            struct_str = str(struct_val).strip() if struct_val else ""

            grp_val = row7_groups.get(col_idx) or ws.cell(7, col_idx).value
            if grp_val is not None and str(grp_val).strip():
                current_group = str(grp_val).strip()

            r8_val = ws.cell(8, col_idx).value
            label, is_req = _is_row8_mandatory(r8_val)
            max_len, sap_type = _parse_row6_descriptor(ws.cell(6, col_idx).value)

            sf_meta = (
                sf_by_struct_field.get((struct_str.upper(), tech_str.upper()))
                or sf_by_field.get(tech_str.upper())
                or {}
            )
            if max_len is None and sf_meta.get("max_length"):
                max_len = int(sf_meta["max_length"])

            is_key = (
                (grp_val is not None and str(grp_val).strip().lower() == "key")
                or bool(sf_meta.get("is_key"))
            )
            if sf_meta.get("is_mandatory") and not is_req:
                is_req = True

            columns.append({
                "col_idx": col_idx,
                "field": tech_str,
                "structure": struct_str,
                "label": label or str(sf_meta.get("field_description") or tech_str),
                "group": current_group,
                "is_key": is_key,
                "is_mandatory": is_req,
                "max_len": max_len,
                "sap_type": sap_type,
            })

        if columns:
            sheets_meta.append({
                "sheet_name": sheet_name,
                "structure": columns[0]["structure"],
                "hidden": ws.sheet_state != "visible",
                "columns": columns,
            })

    return sheets_meta


def _should_activate_sheet(
    sheet_name: str,
    matched_cols: List[Dict[str, Any]],
    rows: List[Dict[str, Any]],
) -> bool:
    """Decide whether a migration sheet has real output data to populate."""
    if not matched_cols or not rows:
        return False

    matched_field_names = {c["field"].upper() for c in matched_cols}
    matched_non_key = [c for c in matched_cols if not c["is_key"]]

    # Primary sheets activate whenever at least one mapped column exists
    if sheet_name in ("General Data", "Basic Data"):
        return len(matched_cols) > 0

    # Sheets whose attributes overlap with General Data require an explicit discriminator
    if sheet_name in RESTRICTED_SUBSHEETS:
        required_discriminators = RESTRICTED_SUBSHEETS[sheet_name]
        if not matched_field_names.intersection(required_discriminators):
            return False

    # Other sub-sheets require >= 1 non-key column with actual non-empty values,
    # unless they are core org-unit sheets whose org key (BUKRS/VKORG/WERKS/LGORT) has data.
    if not matched_non_key:
        if sheet_name == "BP Roles" and "BP_ROLE" in matched_field_names:
            return True
        org_key = ORG_UNIT_SHEETS.get(sheet_name)
        if org_key and org_key in matched_field_names:
            return True
        return False

    for col in matched_non_key:
        rk = col["source_key"]
        if any(str(r.get(rk, "")).strip() != "" for r in rows):
            return True
    return False


def _format_cell_value(raw_val: Any, sap_type: str) -> str:
    """Convert cell value to SAP-safe string while preserving leading zeros."""
    if raw_val is None:
        return ""
    text = str(raw_val).strip()
    if text.lower() in ("nan", "none", "<na>", "null"):
        return ""
    # Normalize YYYY-MM-DD / DD/MM/YYYY to SAP YYYYMMDD if template expects Date
    if sap_type == "D" and text:
        m_iso = re.match(r"^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$", text)
        if m_iso:
            return f"{m_iso.group(1)}{m_iso.group(2).zfill(2)}{m_iso.group(3).zfill(2)}"
        m_dmy = re.match(r"^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$", text)
        if m_dmy:
            return f"{m_dmy.group(3)}{m_dmy.group(2).zfill(2)}{m_dmy.group(1).zfill(2)}"
    return text


def _build_prepared_export(
    project_id: Optional[str],
    target_object: str,
    mock_cycle: Optional[str] = "mock-0",
    rows_override: Optional[List[Dict[str, Any]]] = None,
    mappings_override: Optional[List[Dict[str, Any]]] = None,
    template_bytes: Optional[bytes] = None,
    template_filename: Optional[str] = None,
    need_workbook: bool = True,
) -> Dict[str, Any]:
    """Match final output data to the generated SAP DMC template and validate readiness."""
    ctx = _load_pipeline_context(
        project_id=project_id,
        target_object=target_object,
        mock_cycle=mock_cycle,
        rows_override=rows_override,
        mappings_override=mappings_override,
    )
    canonical = ctx["canonical_object"]
    rows = ctx["rows"]
    _, default_xlsx_path, default_xml_path = get_template_paths(canonical)

    wb = None
    sheets_meta: Optional[List[Dict[str, Any]]] = None

    if template_bytes and template_filename and template_filename.lower().endswith(".xlsx"):
        wb = openpyxl.load_workbook(BytesIO(template_bytes), data_only=False)
        template_mode = f"Uploaded Template ({template_filename})"
        sheets_meta = _parse_xlsx_template_sheets(wb, ctx["sap_fields"])
    else:
        if not os.path.exists(default_xlsx_path):
            raise FileNotFoundError(
                f"Generated DMC template not found: {default_xlsx_path}. "
                "Run backend/scripts/generate_dmc_templates.py first."
            )
        template_mode = f"Cloned SAP DMC Template ({canonical}.xlsx / {canonical}.xml)"
        mtime = os.path.getmtime(default_xlsx_path)
        cached_meta = _TEMPLATE_META_CACHE.get(default_xlsx_path)
        if not need_workbook and cached_meta and cached_meta[0] == mtime:
            sheets_meta = cached_meta[1]
        else:
            wb = openpyxl.load_workbook(default_xlsx_path, data_only=False)
            if cached_meta and cached_meta[0] == mtime:
                sheets_meta = cached_meta[1]
            else:
                sheets_meta = _parse_xlsx_template_sheets(wb, ctx["sap_fields"])
                _TEMPLATE_META_CACHE[default_xlsx_path] = (mtime, sheets_meta)

    populated_keys, col_lookup = _build_column_lookup(rows, ctx["mappings"])

    prepared_sheets: List[Dict[str, Any]] = []
    used_source_keys = set()
    all_blockers: List[str] = []
    all_warnings: List[str] = []

    for smeta in sheets_meta:
        sname = smeta["sheet_name"]
        matched_cols: List[Dict[str, Any]] = []

        for col in smeta["columns"]:
            rk = _resolve_raw_key_for_template_col(col["structure"], col["field"], col_lookup)
            if rk:
                matched_cols.append({**col, "source_key": rk})

        if not _should_activate_sheet(sname, matched_cols, rows):
            continue

        for mc in matched_cols:
            used_source_keys.add(mc["source_key"])

        key_cols = [mc for mc in matched_cols if mc["is_key"]]
        if not key_cols and matched_cols:
            key_cols = [matched_cols[0]]

        # Build sheet rows & deduplicate by key columns
        sheet_rows: List[Dict[str, str]] = []
        seen_keys = set()
        duplicate_count = 0
        length_overflows: List[Dict[str, Any]] = []
        blank_mandatory_counts: Dict[str, int] = {}

        for row_idx, src_row in enumerate(rows, start=1):
            out_row: Dict[str, str] = {}
            has_any_non_key = False

            for mc in matched_cols:
                val = _format_cell_value(src_row.get(mc["source_key"]), mc["sap_type"])
                out_row[mc["field"]] = val
                if not mc["is_key"] and val != "":
                    has_any_non_key = True

            # Skip rows with empty primary key or no non-key data on sub-sheets
            primary_key_val = out_row.get(key_cols[0]["field"], "") if key_cols else ""
            if not primary_key_val and sname not in ("General Data", "Basic Data"):
                continue
            if sname not in ("General Data", "Basic Data") and len(matched_cols) > len(key_cols) and not has_any_non_key:
                continue

            dedup_tuple = tuple(out_row.get(kc["field"], "") for kc in key_cols)
            if any(dedup_tuple) and dedup_tuple in seen_keys:
                duplicate_count += 1
                continue
            if any(dedup_tuple):
                seen_keys.add(dedup_tuple)

            for mc in matched_cols:
                val = out_row[mc["field"]]
                if mc["is_mandatory"] and val == "":
                    blank_mandatory_counts[mc["field"]] = blank_mandatory_counts.get(mc["field"], 0) + 1
                if mc["max_len"] and len(val) > mc["max_len"]:
                    length_overflows.append({
                        "row": row_idx,
                        "primary_key": primary_key_val,
                        "field": mc["field"],
                        "actual_len": len(val),
                        "max_len": mc["max_len"],
                    })

            sheet_rows.append(out_row)

        if not sheet_rows:
            continue

        matched_field_set = {mc["field"] for mc in matched_cols}
        missing_mandatory = [
            {"field": c["field"], "label": c["label"]}
            for c in smeta["columns"]
            if c["is_mandatory"] and c["field"] not in matched_field_set
        ]

        for mm in missing_mandatory:
            all_blockers.append(
                f"{sname}: Missing mandatory (*) SAP field '{mm['field']}' ({mm['label']})"
            )
        for mf, cnt in blank_mandatory_counts.items():
            all_blockers.append(
                f"{sname}: Mandatory (*) field '{mf}' is blank in {cnt} row(s)"
            )
        if length_overflows:
            first_ov = length_overflows[0]
            all_warnings.append(
                f"{sname}: {len(length_overflows)} value(s) exceed SAP max length "
                f"(e.g. {first_ov['field']} len {first_ov['actual_len']} > {first_ov['max_len']})"
            )
        if duplicate_count > 0:
            all_warnings.append(
                f"{sname}: Collapsed {duplicate_count} duplicate key row(s)"
            )

        prepared_sheets.append({
            "sheet_name": sname,
            "structure": smeta["structure"],
            "total_template_columns": len(smeta["columns"]),
            "matched_columns": [
                {
                    "col_idx": mc["col_idx"],
                    "field": mc["field"],
                    "label": mc["label"],
                    "structure": mc["structure"],
                    "is_key": mc["is_key"],
                    "is_mandatory": mc["is_mandatory"],
                    "max_len": mc["max_len"],
                    "sap_type": mc["sap_type"],
                    "source_column": mc["source_key"],
                }
                for mc in matched_cols
            ],
            "row_count": len(sheet_rows),
            "duplicates_collapsed": duplicate_count,
            "missing_mandatory": missing_mandatory,
            "blank_mandatory_counts": blank_mandatory_counts,
            "length_overflows": length_overflows[:25],
            "rows": sheet_rows,
        })

    unmapped_output_cols = [k for k in populated_keys if k not in used_source_keys]
    if unmapped_output_cols:
        all_warnings.append(
            f"{len(unmapped_output_cols)} output column(s) did not match a template field: "
            + ", ".join(unmapped_output_cols[:8])
            + ("..." if len(unmapped_output_cols) > 8 else "")
        )

    return {
        "status": "success",
        "object_name": canonical,
        "template_mode": template_mode,
        "xml_available": os.path.exists(default_xml_path),
        "xlsx_available": os.path.exists(default_xlsx_path),
        "data_source": ctx["data_source"],
        "source_row_count": len(rows),
        "output_columns": populated_keys,
        "unmapped_output_columns": unmapped_output_cols,
        "total_template_sheets": len(sheets_meta),
        "active_sheet_count": len(prepared_sheets),
        "total_export_rows": sum(s["row_count"] for s in prepared_sheets),
        "cockpit_ready": len(all_blockers) == 0 and len(prepared_sheets) > 0,
        "blockers": all_blockers,
        "warnings": all_warnings,
        "sheets": prepared_sheets,
        "_workbook": wb,
    }


def prepare_dmc_preview(
    project_id: Optional[str],
    target_object: str,
    mock_cycle: Optional[str] = "mock-0",
    rows_override: Optional[List[Dict[str, Any]]] = None,
    mappings_override: Optional[List[Dict[str, Any]]] = None,
    template_bytes: Optional[bytes] = None,
    template_filename: Optional[str] = None,
    preview_limit: Optional[int] = 15,
) -> Dict[str, Any]:
    """Return UI-ready preview payload containing only final output fields and paginated preview rows."""
    prepared = _build_prepared_export(
        project_id=project_id,
        target_object=target_object,
        mock_cycle=mock_cycle,
        rows_override=rows_override,
        mappings_override=mappings_override,
        template_bytes=template_bytes,
        template_filename=template_filename,
        need_workbook=False,
    )
    prepared.pop("_workbook", None)
    canonical = prepared["object_name"]

    if project_id:
        sheet_rows_map = {
            s["sheet_name"]: s.get("rows", [])
            for s in prepared["sheets"]
        }
        cache_key = make_dataset_key("dmc_sheets", project_id, canonical, mock_cycle or "mock-0")
        set_cached(cache_key, sheet_rows_map)

    for sheet in prepared["sheets"]:
        full_rows = sheet.pop("rows", [])
        sheet["preview_rows"] = (
            full_rows[:preview_limit]
            if (preview_limit is not None and preview_limit > 0)
            else full_rows
        )
    return prepared


def get_dmc_sheet_rows(
    project_id: str,
    target_object: str,
    sheet_name: str,
    mock_cycle: Optional[str] = "mock-0",
    page: int = 1,
    page_size: int = 15,
    key_filter: str = "",
    key_columns: Optional[Sequence[str]] = None,
) -> Dict[str, Any]:
    canonical = resolve_object_name(target_object)
    mc = mock_cycle or "mock-0"
    cache_key = make_dataset_key("dmc_sheets", project_id, canonical, mc)
    sheet_map = get_cached(cache_key)
    if sheet_map is None:
        prepared = _build_prepared_export(
            project_id=project_id,
            target_object=target_object,
            mock_cycle=mc,
            need_workbook=False,
        )
        prepared.pop("_workbook", None)
        sheet_map = {s["sheet_name"]: s.get("rows", []) for s in prepared["sheets"]}
        set_cached(cache_key, sheet_map)

    rows = sheet_map.get(sheet_name, [])
    paged = paginate_rows(
        rows,
        page=page,
        page_size=page_size,
        key_filter=key_filter,
        key_columns=key_columns,
    )
    return {"status": "success", "sheet_name": sheet_name, **paged}


def _get_row9_styles(canonical: str) -> Dict[str, Dict[int, Any]]:
    """Read authentic Row 9 cell styles from the original '*1.xlsx' template if present."""
    if canonical in _ROW9_STYLES_CACHE:
        return _ROW9_STYLES_CACHE[canonical]
    src_path = os.path.join(DMC_DIR, f"{canonical}1.xlsx")
    styles: Dict[str, Dict[int, Any]] = {}
    if not os.path.exists(src_path):
        return styles
    try:
        wb_ref = openpyxl.load_workbook(src_path, data_only=False)
        for sname in wb_ref.sheetnames:
            if sname in METADATA_SHEETS:
                continue
            ws_ref = wb_ref[sname]
            if ws_ref.max_row >= DATA_START_ROW:
                sheet_styles: Dict[int, Any] = {}
                for c in range(1, ws_ref.max_column + 1):
                    cell = ws_ref.cell(DATA_START_ROW, c)
                    if cell.has_style:
                        sheet_styles[c] = copy(cell._style)
                if sheet_styles:
                    styles[sname] = sheet_styles
        _ROW9_STYLES_CACHE[canonical] = styles
    except Exception as exc:
        logger.debug(f"Could not extract Row 9 styles from {src_path}: {exc}")
    return styles


def generate_dmc_xlsx_bytes(
    project_id: Optional[str],
    target_object: str,
    mock_cycle: Optional[str] = "mock-0",
    rows_override: Optional[List[Dict[str, Any]]] = None,
    mappings_override: Optional[List[Dict[str, Any]]] = None,
    template_bytes: Optional[bytes] = None,
    template_filename: Optional[str] = None,
) -> Tuple[bytes, str]:
    """Clone the SAP DMC .xlsx template and inject only final output fields & data."""
    prepared = _build_prepared_export(
        project_id=project_id,
        target_object=target_object,
        mock_cycle=mock_cycle,
        rows_override=rows_override,
        mappings_override=mappings_override,
        template_bytes=template_bytes,
        template_filename=template_filename,
    )
    wb: openpyxl.Workbook = prepared.pop("_workbook")
    canonical = prepared["object_name"]
    row9_styles = _get_row9_styles(canonical)

    default_font = Font(name="Arial", size=10)
    default_align = Alignment(horizontal="left", vertical="top", wrap_text=True)

    # Clear any sample rows if user uploaded a populated custom template
    for sname in wb.sheetnames:
        if sname in METADATA_SHEETS:
            continue
        ws = wb[sname]
        if ws.max_row >= DATA_START_ROW:
            ws.delete_rows(DATA_START_ROW, ws.max_row - HEADER_ROW)

    for sheet_info in prepared["sheets"]:
        sname = sheet_info["sheet_name"]
        ws = wb[sname]
        matched_cols = sheet_info["matched_columns"]
        sheet_styles = row9_styles.get(sname, {})

        for r_offset, row_data in enumerate(sheet_info["rows"]):
            excel_row = DATA_START_ROW + r_offset
            for mc in matched_cols:
                c_idx = mc["col_idx"]
                val = row_data.get(mc["field"], "")
                cell = ws.cell(row=excel_row, column=c_idx)
                if c_idx in sheet_styles:
                    cell._style = copy(sheet_styles[c_idx])
                else:
                    cell.font = default_font
                    cell.alignment = default_align
                # Force '@' text format to preserve leading zeros in KUNNR/LIFNR/BUKRS
                cell.number_format = "@"
                cell.value = val

        if ws.auto_filter and ws.auto_filter.ref and ":" in ws.auto_filter.ref:
            start_ref, end_ref = ws.auto_filter.ref.split(":", 1)
            new_end_row = HEADER_ROW + len(sheet_info["rows"])
            ws.auto_filter.ref = f"{start_ref}:{re.sub(r'(\d+)$', str(new_end_row), end_ref)}"

    out = BytesIO()
    wb.save(out)
    out.seek(0)
    return out.read(), f"DMC_{canonical}.xlsx"


def _build_xml_rows_block(
    matched_cols: List[Dict[str, Any]],
    sheet_rows: List[Dict[str, str]],
    has_filter_db: bool,
) -> str:
    """Build SpreadsheetML 2003 <Row> elements ordered strictly by column index."""
    ordered_cols = sorted(matched_cols, key=lambda c: c["col_idx"])
    named_cell_xml = '<NamedCell ss:Name="_FilterDatabase"/>' if has_filter_db else ""
    row_blocks: List[str] = []

    for row_data in sheet_rows:
        cells_xml: List[str] = []
        prev_col_idx = 0

        for mc in ordered_cols:
            val = row_data.get(mc["field"], "")
            if val == "":
                continue
            col_idx = mc["col_idx"]
            idx_attr = f' ss:Index="{col_idx}"' if col_idx != prev_col_idx + 1 else ""
            prev_col_idx = col_idx
            escaped = _sanitize_xml_text(val)
            cells_xml.append(
                f'    <Cell{idx_attr}><Data ss:Type="String">{escaped}</Data>{named_cell_xml}</Cell>'
            )

        if cells_xml:
            row_blocks.append(
                '   <Row ss:AutoFitHeight="0">\n'
                + "\n".join(cells_xml)
                + "\n   </Row>\n"
            )

    return "".join(row_blocks)


def generate_dmc_xml_bytes(
    project_id: Optional[str],
    target_object: str,
    mock_cycle: Optional[str] = "mock-0",
    rows_override: Optional[List[Dict[str, Any]]] = None,
    mappings_override: Optional[List[Dict[str, Any]]] = None,
    template_bytes: Optional[bytes] = None,
    template_filename: Optional[str] = None,
) -> Tuple[bytes, str]:
    """Clone the SAP DMC SpreadsheetML 2003 .xml template and inject final output rows."""
    prepared = _build_prepared_export(
        project_id=project_id,
        target_object=target_object,
        mock_cycle=mock_cycle,
        rows_override=rows_override,
        mappings_override=mappings_override,
        need_workbook=False,
    )
    prepared.pop("_workbook", None)
    canonical = prepared["object_name"]
    _, _, default_xml_path = get_template_paths(canonical)

    if template_bytes and template_filename and template_filename.lower().endswith(".xml"):
        xml_content = template_bytes.decode("utf-8")
    else:
        if not os.path.exists(default_xml_path):
            raise FileNotFoundError(
                f"Generated DMC XML template not found: {default_xml_path}. "
                "Run backend/scripts/generate_dmc_templates.py first."
            )
        with open(default_xml_path, "r", encoding="utf-8") as f:
            xml_content = f.read()

    sheet_map = {s["sheet_name"]: s for s in prepared["sheets"]}

    def _inject_worksheet(ws_match: re.Match) -> str:
        open_ws, sheet_name, inner_ws, close_ws = ws_match.groups()
        if sheet_name in METADATA_SHEETS or sheet_name not in sheet_map:
            return ws_match.group(0)

        sheet_info = sheet_map[sheet_name]
        table_match = TABLE_RE.search(inner_ws)
        if not table_match:
            return ws_match.group(0)

        open_tbl, tbl_body, close_tbl = table_match.groups()

        # Strip any pre-existing data rows (> 8) if a custom populated XML was uploaded
        kept_parts: List[str] = []
        last_pos = 0
        row_counter = 0
        for r_match in ROW_RE.finditer(tbl_body):
            row_xml = r_match.group(0)
            open_m = ROW_OPEN_RE.match(row_xml)
            idx_m = ROW_INDEX_RE.search(open_m.group(1)) if open_m else None
            row_counter = int(idx_m.group(1)) if idx_m else row_counter + 1
            kept_parts.append(tbl_body[last_pos:r_match.start()])
            if row_counter <= HEADER_ROW:
                kept_parts.append(row_xml)
            last_pos = r_match.end()
        kept_parts.append(tbl_body[last_pos:])
        clean_tbl_body = "".join(kept_parts)

        has_filter_db = 'ss:Name="_FilterDatabase"' in inner_ws
        injected_rows_xml = _build_xml_rows_block(
            sheet_info["matched_columns"],
            sheet_info["rows"],
            has_filter_db=has_filter_db,
        )
        new_row_count = HEADER_ROW + len(sheet_info["rows"])
        new_open_tbl = EXPANDED_ROW_RE.sub(rf"\g<1>{new_row_count}\g<3>", open_tbl)

        # Ensure clean newline boundary before injected rows and preserve 2-space </Table> indent
        stripped_body = clean_tbl_body.rstrip(" \t\r\n") + "\n"
        new_tbl_body = stripped_body + injected_rows_xml + "  "

        new_inner_ws = (
            inner_ws[:table_match.start()]
            + new_open_tbl
            + new_tbl_body
            + close_tbl
            + inner_ws[table_match.end():]
        )
        new_inner_ws = FILTER_REF_RE.sub(
            lambda m: f"{m.group(1)}{new_row_count}{m.group(3)}",
            new_inner_ws,
        )
        return f"{open_ws}{new_inner_ws}{close_ws}"

    final_xml = WORKSHEET_RE.sub(_inject_worksheet, xml_content)
    return final_xml.encode("utf-8"), f"DMC_{canonical}.xml"
