"""
Shared bounded LRU + TTL in-memory dataset store, DB loader, pagination, key-filter,
and streaming CSV helpers to minimize server memory, network payloads, and DB round-trips.
"""

from __future__ import annotations

import csv
import io
import logging
import re
import threading
import time
from collections import OrderedDict
from typing import Any, Dict, Iterable, List, Optional, Sequence

from fastapi.responses import StreamingResponse

logger = logging.getLogger(__name__)

MAX_CACHE_ENTRIES = 36
TTL_SECONDS = 1800  # 30 minutes

STAGE_TABLE_MAP: Dict[str, str] = {
    "source": "extracted_data",
    "extract": "extracted_data",
    "extracted": "extracted_data",
    "harmonize": "harmonized_data",
    "harmonized": "harmonized_data",
    "validate": "validation_report",
    "validated": "validation_report",
    "cleanse": "cleansed_data",
    "cleansed": "cleansed_data",
    "transform": "transformed_data",
    "transformed": "transformed_data",
}

_LOCK = threading.RLock()
_CACHE: "OrderedDict[str, tuple[float, Any]]" = OrderedDict()


def normalize_target_object(target_object: Optional[str]) -> str:
    raw = str(target_object or "").strip().upper()
    if not raw:
        return ""
    if "CUSTOMER" in raw:
        return "CUSTOMER"
    if "VENDOR" in raw or "SUPPLIER" in raw:
        return "VENDOR"
    if "MATERIAL" in raw or "PRODUCT" in raw:
        return "MATERIAL"
    return raw


_OBJECT_PRIMARY_KEYS: Dict[str, tuple[str, ...]] = {
    "CUSTOMER": ("KUNNR", "BPEXT", "CUSTOMER_NUMBER", "CUSTOMER_ID", "PARTY_NUMBER", "ACCOUNT_NUMBER", "PARTNER"),
    "VENDOR": ("LIFNR", "BPEXT", "VENDOR_NUMBER", "VENDOR_ID", "SUPPLIER_NUMBER", "SUPPLIER_ID", "PARTY_NUMBER", "PARTNER"),
    "MATERIAL": ("MATNR", "MATERIAL_NUMBER", "MATERIAL_ID", "PART_NUMBER"),
}

_COMMON_KEY_FIELDS: tuple[str, ...] = (
    "KUNNR", "LIFNR", "MATNR", "BPEXT", "PARTNER", "BU_PARTNER",
    "CUSTOMER_NUMBER", "CUSTOMER_ID", "VENDOR_NUMBER", "VENDOR_ID",
    "SUPPLIER_NUMBER", "SUPPLIER_ID", "MATERIAL_NUMBER", "MATERIAL_ID",
    "PARTY_NUMBER", "PARTY_ID", "ACCOUNT_NUMBER", "ACCOUNT_ID",
    "CUSTOMER", "VENDOR", "MATERIAL", "VBELN", "EBELN", "BELNR",
    "SAKNR", "EQUNR", "ID",
)


def extract_row_primary_key(row: Optional[Dict[str, Any]], target_object: Optional[str] = None) -> tuple[str, str]:
    """Return (pk_field, pk_value) for a record using business key columns only."""
    if not isinstance(row, dict) or not row:
        return "", ""

    obj = normalize_target_object(target_object)
    candidates: List[str] = list(_OBJECT_PRIMARY_KEYS.get(obj, ()))
    for k in _COMMON_KEY_FIELDS:
        if k not in candidates:
            candidates.append(k)

    # Index row keys by unqualified uppercase name (e.g., HZ_PARTIES.PARTY_NUMBER -> PARTY_NUMBER)
    base_to_keys: Dict[str, List[str]] = {}
    for col in row.keys():
        col_str = str(col)
        if col_str.startswith("_"):
            continue
        clean = re.sub(r"^\[\d+\]\s*", "", col_str).strip()
        base = clean.split(".")[-1].strip().upper()
        base_to_keys.setdefault(base, []).append(col_str)

    for cand in candidates:
        for col_str in base_to_keys.get(cand, ()):
            val = row.get(col_str)
            if val is not None:
                sval = str(val).strip()
                if sval and sval.lower() not in ("nan", "none", "null", "<na>"):
                    short_name = col_str.split(".")[-1].strip()
                    return short_name, sval

    # Fallback: any column ending in _ID / _NUMBER / _NO
    for col in row.keys():
        col_str = str(col)
        if col_str.startswith("_"):
            continue
        base = col_str.split(".")[-1].strip().upper()
        if base.endswith(("_ID", "_NUMBER", "_NO")) and not any(
            ign in base for ign in ("COUNTRY", "STATE", "TAX", "LANGUAGE", "REGION")
        ):
            val = row.get(col_str)
            if val is not None:
                sval = str(val).strip()
                if sval and sval.lower() not in ("nan", "none", "null", "<na>"):
                    return col_str.split(".")[-1].strip(), sval

    return "", ""


def format_row_primary_key(row: Optional[Dict[str, Any]], target_object: Optional[str] = None) -> str:
    """Return concise 'KEY_FIELD: KEY_VALUE' or 'KEY_VALUE' label for display."""
    pk_field, pk_val = extract_row_primary_key(row, target_object)
    if pk_field and pk_val:
        return f"{pk_field}: {pk_val}"
    return pk_val or ""


def make_dataset_key(
    stage: str,
    project_id: Optional[str],
    target_object: Optional[str] = "",
    mock_cycle: Optional[str] = "mock-0",
    extra: str = "",
) -> str:
    st = str(stage or "").strip().lower()
    pid = str(project_id or "anon").strip()
    obj = normalize_target_object(target_object)
    mc = str(mock_cycle or "mock-0").strip().lower()
    ex = str(extra or "").strip()
    return f"{st}|{pid}|{obj}|{mc}|{ex}"


def _evict_expired_locked(now: float) -> None:
    expired = [k for k, (ts, _) in _CACHE.items() if now - ts > TTL_SECONDS]
    for k in expired:
        _CACHE.pop(k, None)


def set_cached(key: str, value: Any) -> None:
    now = time.time()
    with _LOCK:
        _evict_expired_locked(now)
        if key in _CACHE:
            _CACHE.move_to_end(key)
        _CACHE[key] = (now, value)
        while len(_CACHE) > MAX_CACHE_ENTRIES:
            _CACHE.popitem(last=False)


def get_cached(key: str) -> Optional[Any]:
    now = time.time()
    with _LOCK:
        _evict_expired_locked(now)
        entry = _CACHE.get(key)
        if entry is None:
            return None
        _CACHE.move_to_end(key)
        # Refresh TTL on active access
        _CACHE[key] = (now, entry[1])
        return entry[1]


def delete_cached(key: str) -> None:
    with _LOCK:
        _CACHE.pop(key, None)


def clear_project_cache(project_id: str, mock_cycle: Optional[str] = None) -> None:
    pid_token = f"|{str(project_id).strip()}|"
    mc_token = f"|{str(mock_cycle).strip().lower()}|" if mock_cycle else None
    with _LOCK:
        keys = [
            k for k in _CACHE.keys()
            if pid_token in k and (mc_token is None or mc_token in k)
        ]
        for k in keys:
            _CACHE.pop(k, None)


def resolve_object_id(client: Any, target_object: Optional[str]) -> Optional[str]:
    if not target_object:
        return None
    raw = str(target_object).strip()
    res_obj = client.table("sap_objects").select("id").ilike("name", raw).execute()
    if res_obj.data:
        return res_obj.data[0]["id"]
    norm = normalize_target_object(raw)
    clean_name = (
        "Customer" if norm == "CUSTOMER"
        else ("Vendor" if norm == "VENDOR" else ("Material" if norm == "MATERIAL" else raw))
    )
    res_obj = client.table("sap_objects").select("id").ilike("name", clean_name).execute()
    if res_obj.data:
        return res_obj.data[0]["id"]
    return None


def _clean_col_name(col: Any) -> str:
    return re.sub(r"^\[\d+\]\s*", "", str(col or "")).strip()


def _is_blank_cell(val: Any) -> bool:
    if val is None:
        return True
    s = str(val).strip()
    return s == "" or s.lower() in ("nan", "none", "null", "<na>")


def deduplicate_column_names(
    columns: Sequence[Any],
    available_keys: Optional[Sequence[Any]] = None,
) -> tuple[List[str], Dict[str, str]]:
    """
    Collapse duplicate bare vs table-qualified (e.g. 'ADDRESS1' vs 'HZ_LOCATIONS.ADDRESS1')
    and case/prefix duplicates while preserving order. Returns (unique_cols, alias_map).
    """
    raw_cols = [str(c) for c in columns if c is not None and str(c) != ""]
    if not raw_cols:
        return [], {}

    avail_set = {str(k) for k in available_keys} if available_keys is not None else None
    avail_lower = {k.lower(): k for k in (avail_set or set())}

    # Step 1: Resolve exact clean-name duplicates (prefer unprefixed name over '[0] NAME', or existing in avail_set)
    by_clean_lower: Dict[str, List[str]] = {}
    for col in raw_cols:
        if col.startswith("_"):
            continue
        by_clean_lower.setdefault(_clean_col_name(col).lower(), []).append(col)

    clean_canon: Dict[str, str] = {}
    alias_map: Dict[str, str] = {}
    step1_cols: List[str] = []

    for col in raw_cols:
        if col.startswith("_"):
            step1_cols.append(col)
            continue
        cl = _clean_col_name(col).lower()
        if cl not in clean_canon:
            candidates = by_clean_lower[cl]
            # Prefer unprefixed variant (no leading [n]) and exact casing present in available_keys
            best = candidates[0]
            for c in candidates:
                if not re.match(r"^\[\d+\]\s*", c) and (avail_set is None or c in avail_set):
                    best = c
                    break
            clean_canon[cl] = best
            step1_cols.append(best)
        target = clean_canon[cl]
        if col != target:
            alias_map[col] = target

    # Step 2: Collapse bare unqualified columns when a matching 'TABLE.FIELD' qualified column exists
    qualified_by_base: Dict[str, List[str]] = {}
    for col in step1_cols:
        if col.startswith("_"):
            continue
        cleaned = _clean_col_name(col)
        if "." in cleaned:
            base_upper = cleaned.split(".")[-1].strip().upper()
            qualified_by_base.setdefault(base_upper, []).append(col)

    final_cols: List[str] = []
    seen_final: set[str] = set()

    for col in step1_cols:
        if col.startswith("_"):
            if col not in seen_final:
                seen_final.add(col)
                final_cols.append(col)
            continue

        cleaned = _clean_col_name(col)
        if "." not in cleaned:
            base_upper = cleaned.upper()
            qual_matches = qualified_by_base.get(base_upper, [])
            if qual_matches:
                # If available_keys is supplied and NONE of qual_matches exist in available_keys
                # while this bare column DOES exist, keep bare and skip qualified instead.
                if avail_set is not None and not any(q in avail_set or q.lower() in avail_lower for q in qual_matches):
                    if col not in seen_final:
                        seen_final.add(col)
                        final_cols.append(col)
                    for q in qual_matches:
                        alias_map[q] = col
                    continue
                # Otherwise collapse bare column into the first qualified counterpart
                alias_map[col] = qual_matches[0]
                continue

        if col not in seen_final:
            seen_final.add(col)
            final_cols.append(col)

    # Filter any qualified col whose bare counterpart won when avail_set lacked the qualified col
    final_cols = [alias_map.get(c, c) for c in final_cols]
    deduped_final: List[str] = []
    seen_out: set[str] = set()
    for c in final_cols:
        if c not in seen_out:
            seen_out.add(c)
            deduped_final.append(c)

    # Propagate transitive aliases (e.g. old -> step1 -> final)
    for k in list(alias_map.keys()):
        v = alias_map[k]
        while v in alias_map and alias_map[v] != v:
            v = alias_map[v]
        alias_map[k] = v

    return deduped_final, alias_map


def deduplicate_dataset_columns(
    rows: List[Dict[str, Any]],
    tables: Optional[List[Dict[str, Any]]] = None,
) -> tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """
    Remove duplicate bare vs qualified (e.g. 'ADDRESS1' vs 'HZ_LOCATIONS.ADDRESS1')
    and case-duplicate columns across both dataset rows and staged table metadata.
    """
    clean_tables: List[Dict[str, Any]] = []
    rows_alias: Dict[str, str] = {}
    cleaned_rows = rows

    if rows:
        ordered_keys: List[str] = []
        seen_keys: set[str] = set()
        for r in rows:
            if not isinstance(r, dict):
                continue
            for k in r.keys():
                ks = str(k)
                if ks not in seen_keys:
                    seen_keys.add(ks)
                    ordered_keys.append(ks)

        kept_cols, rows_alias = deduplicate_column_names(ordered_keys)
        if rows_alias:
            kept_set = set(kept_cols)
            new_rows: List[Dict[str, Any]] = []
            for r in rows:
                if not isinstance(r, dict):
                    continue
                out: Dict[str, Any] = {}
                # Copy canonical kept keys in deterministic order first
                for k, v in r.items():
                    ks = str(k)
                    if ks in kept_set and ks not in rows_alias:
                        out[ks] = v
                # Merge non-empty values from dropped duplicate aliases when canonical is blank
                for dup_k, target_k in rows_alias.items():
                    if dup_k in r:
                        dup_val = r[dup_k]
                        if _is_blank_cell(out.get(target_k)) and not _is_blank_cell(dup_val):
                            out[target_k] = dup_val
                new_rows.append(out)
            cleaned_rows = new_rows

    for tbl in tables or []:
        if not isinstance(tbl, dict):
            continue
        raw_tcols = [rows_alias.get(str(c), str(c)) for c in (tbl.get("columns") or [])]
        deduped_tcols, _ = deduplicate_column_names(raw_tcols)
        clean_tables.append({**tbl, "columns": deduped_tcols})

    return cleaned_rows, clean_tables


_DATA_STAGES = {
    "source", "extract", "extracted",
    "harmonize", "harmonized",
    "cleanse", "cleansed",
    "transform", "transformed",
}


def cache_stage_dataset(
    stage: str,
    project_id: Optional[str],
    target_object: Optional[str],
    mock_cycle: Optional[str],
    rows: List[Dict[str, Any]],
    tables: Optional[List[Dict[str, Any]]] = None,
    meta: Optional[Dict[str, Any]] = None,
    extra: str = "",
) -> Dict[str, Any]:
    clean_rows = rows if isinstance(rows, list) else []
    clean_tables = tables if isinstance(tables, list) else []
    if str(stage or "").strip().lower() in _DATA_STAGES:
        clean_rows, clean_tables = deduplicate_dataset_columns(clean_rows, clean_tables)
    bundle = {
        "rows": clean_rows,
        "tables": clean_tables,
        "meta": meta or {},
    }
    if project_id:
        key = make_dataset_key(stage, project_id, target_object, mock_cycle, extra=extra)
        set_cached(key, bundle)
    return bundle


def load_stage_dataset(
    client: Any,
    stage: str,
    project_id: str,
    target_object: Optional[str] = None,
    mock_cycle: Optional[str] = "mock-0",
    prefer_cache: bool = True,
    extra: str = "",
) -> Dict[str, Any]:
    mc = mock_cycle or "mock-0"
    st_lower = str(stage or "").strip().lower()
    key = make_dataset_key(stage, project_id, target_object, mc, extra=extra)
    if prefer_cache:
        cached = get_cached(key)
        if cached is not None:
            if st_lower in _DATA_STAGES:
                c_rows, c_tables = deduplicate_dataset_columns(
                    cached.get("rows") or [], cached.get("tables") or []
                )
                cached["rows"] = c_rows
                cached["tables"] = c_tables
            return cached

    table_name = STAGE_TABLE_MAP.get(st_lower)
    if not table_name or not client or not project_id:
        return {"rows": [], "tables": [], "meta": {}}

    try:
        query = client.table(table_name).select("payload").eq("project_id", project_id)
        if mc:
            query = query.eq("mock_cycle", mc)
        obj_id = resolve_object_id(client, target_object) if target_object else None
        if obj_id:
            query = query.eq("object_id", obj_id)

        res = query.order("created_at", desc=True).limit(1).execute()
        if not res.data and target_object:
            # Fallback without object_id filter if object wasn't matched
            res = (
                client.table(table_name)
                .select("payload")
                .eq("project_id", project_id)
                .eq("mock_cycle", mc)
                .order("created_at", desc=True)
                .limit(1)
                .execute()
            )
        if not res.data:
            return {"rows": [], "tables": [], "meta": {}}

        raw_payload = res.data[0].get("payload")
        if isinstance(raw_payload, dict) and ("rows" in raw_payload or "tables" in raw_payload):
            loaded_rows = raw_payload.get("rows") or []
            loaded_tables = raw_payload.get("tables") or []
            loaded_meta = raw_payload.get("meta") or {}
        elif isinstance(raw_payload, list):
            loaded_rows = raw_payload
            loaded_tables = []
            loaded_meta = {}
        else:
            loaded_rows = []
            loaded_tables = []
            loaded_meta = {}

        if st_lower in _DATA_STAGES:
            loaded_rows, loaded_tables = deduplicate_dataset_columns(loaded_rows, loaded_tables)

        bundle = {
            "rows": loaded_rows,
            "tables": loaded_tables,
            "meta": loaded_meta,
        }

        if bundle["rows"]:
            set_cached(key, bundle)
        return bundle
    except Exception as exc:
        logger.warning(f"load_stage_dataset failed for {stage}/{project_id}: {exc}")
        return {"rows": [], "tables": [], "meta": {}}


_SEARCH_SYNONYM_GROUPS: tuple[tuple[str, ...], ...] = (
    ("KUNNR", "BPEXT", "CUSTOMER_NUMBER", "CUSTOMER_ID", "PARTY_NUMBER", "ACCOUNT_NUMBER", "PARTNER", "BU_PARTNER", "BPID", "CUNO", "CUSTOMER"),
    ("LIFNR", "VENDOR_NUMBER", "VENDOR_ID", "SUPPLIER_NUMBER", "SUPPLIER_ID", "VENDOR"),
    ("MATNR", "MATERIAL_NUMBER", "MATERIAL_ID", "PART_NUMBER", "MATERIAL"),
    ("NAMEORG1", "NAME1", "PARTY_NAME", "ORGANIZATION_NAME", "CUSTOMER_NAME", "VENDOR_NAME", "NAMA", "NAMN", "NAME"),
    ("STREET", "STRAS", "ADDRESS1", "ADDR1", "ADD1", "CADR"),
    ("CITY", "CITY1", "CITY2", "HOME_CITY", "ORT01"),
    ("STATE", "REGION", "REGIO", "UF", "STAT"),
    ("POST_CODE1", "POSTAL_CODE", "PSTLZ", "POSTCODE", "POST_CODE", "ZIP", "ZIP_CODE", "PSTC"),
    ("COUNTRY", "LAND1", "COUNTRY_CODE", "CTRY"),
    ("SMTP_ADDR", "EMAIL", "EMAIL_ADDRESS", "MAIL"),
    ("TELNR_LONG", "PHONE", "TELF1", "PHONE_NUMBER", "TELEPHONE", "TELP"),
    ("BUKRS", "COMPANY_CODE", "ORG_ID"),
    ("VKORG", "SALES_ORG", "SLSO"),
    ("VTWEG", "DIST_CHANNEL", "DIST"),
    ("SPART", "DIVISION", "DIVI"),
    ("AKONT", "RECON_ACCOUNT", "RECON"),
    ("WAERS", "CURRENCY", "CURRENCY_CODE", "CURR"),
    ("ZTERM", "PAYMENT_TERMS", "PAY_TERMS", "PAYM", "PYMT"),
    ("KLIMK", "CREDIT_LIMIT", "CREDLIM"),
)

_SYNONYM_MAP: Dict[str, tuple[str, ...]] = {}
for _grp in _SEARCH_SYNONYM_GROUPS:
    for _tok in _grp:
        _SYNONYM_MAP[_tok] = _grp


def _resolve_search_columns(
    rows: Sequence[Dict[str, Any]],
    requested_cols: Optional[Sequence[str]],
) -> List[str]:
    """
    Resolve requested column names once against the actual keys present in `rows`
    (exact -> case-insensitive -> base name -> SAP/ERP synonym).
    """
    sample_keys: List[str] = []
    seen_keys: set[str] = set()
    for r in rows[:20]:
        if isinstance(r, dict):
            for k in r.keys():
                ks = str(k)
                if ks not in seen_keys and not ks.startswith("_"):
                    seen_keys.add(ks)
                    sample_keys.append(ks)
    if not sample_keys:
        return []

    lower_to_key: Dict[str, str] = {k.lower(): k for k in sample_keys}
    base_to_keys: Dict[str, List[str]] = {}
    for k in sample_keys:
        clean = re.sub(r"^\[\d+\]\s*", "", k).strip()
        base = clean.split(".")[-1].strip().upper()
        base_to_keys.setdefault(base, []).append(k)

    if not requested_cols:
        # Default fallback when caller did not constrain fields: prefer primary key columns if present
        pk_cols: List[str] = []
        for cand in _COMMON_KEY_FIELDS:
            for k in base_to_keys.get(cand, ()):
                if k not in pk_cols:
                    pk_cols.append(k)
        return pk_cols if pk_cols else sample_keys

    resolved: List[str] = []
    seen_resolved: set[str] = set()

    def _add(col_name: str) -> None:
        if col_name not in seen_resolved:
            seen_resolved.add(col_name)
            resolved.append(col_name)

    for req in requested_cols:
        req_s = str(req or "").strip()
        if not req_s or req_s == "__NONE__":
            continue
        if req_s in seen_keys:
            _add(req_s)
            continue
        req_clean = re.sub(r"^\[\d+\]\s*", "", req_s).strip()
        if req_clean in seen_keys:
            _add(req_clean)
            continue
        low = req_clean.lower()
        if low in lower_to_key:
            _add(lower_to_key[low])
            continue
        base_up = req_clean.split(".")[-1].strip().upper()
        if base_up in base_to_keys:
            for k in base_to_keys[base_up]:
                _add(k)
            continue
        # Synonym resolution (e.g., CUSTOMER_NUMBER -> KUNNR on harmonized/cleansed rows)
        for syn in _SYNONYM_MAP.get(base_up, ()):
            for k in base_to_keys.get(syn, ()):
                _add(k)

    return resolved


def filter_rows_by_key(
    rows: Sequence[Dict[str, Any]],
    key_filter: str = "",
    key_columns: Optional[Sequence[str]] = None,
) -> List[Dict[str, Any]]:
    raw = str(key_filter or "").strip()
    if not raw:
        return list(rows)

    tokens = [t.strip().lower() for t in re.split(r"[\s,;]+", raw) if t.strip()]
    if not tokens:
        return list(rows)

    explicit_cols = [c for c in (key_columns or []) if c] if key_columns is not None else None
    if explicit_cols is not None and (len(explicit_cols) == 0 or explicit_cols == ["__NONE__"]):
        return []

    target_cols = tuple(_resolve_search_columns(rows, explicit_cols))
    if not target_cols:
        return []

    n_tokens = len(tokens)
    filtered: List[Dict[str, Any]] = []

    if n_tokens == 1:
        single_tok = tokens[0]
        for row in rows:
            if not isinstance(row, dict):
                continue
            for col in target_cols:
                val = row.get(col)
                if val is not None and single_tok in str(val).lower():
                    filtered.append(row)
                    break
        return filtered

    if n_tokens > 25:
        # High-volume batch ID paste: O(1) hash lookup supporting zero-padded SAP keys
        token_set = set(tokens)
        unpadded_set = {(t.lstrip("0") or "0") for t in tokens if t.isdigit()}
        for row in rows:
            if not isinstance(row, dict):
                continue
            for col in target_cols:
                val = row.get(col)
                if val is None:
                    continue
                sval = str(val).strip().lower()
                if not sval:
                    continue
                if sval in token_set or (unpadded_set and sval.isdigit() and (sval.lstrip("0") or "0") in unpadded_set):
                    filtered.append(row)
                    break
        return filtered

    # Small multi-token list (2..25): allow substring match for user convenience
    tok_tuple = tuple(tokens)
    for row in rows:
        if not isinstance(row, dict):
            continue
        matched = False
        for col in target_cols:
            val = row.get(col)
            if val is None:
                continue
            sval = str(val).lower()
            if not sval:
                continue
            for tok in tok_tuple:
                if tok in sval:
                    matched = True
                    break
            if matched:
                filtered.append(row)
                break
    return filtered


def _project_row(row: Dict[str, Any], columns: Optional[Sequence[str]]) -> Dict[str, Any]:
    if not columns:
        return row
    out: Dict[str, Any] = {}
    for col in columns:
        if col in row:
            out[col] = row[col]
        else:
            out[col] = ""
    return out


def paginate_rows(
    rows: Sequence[Dict[str, Any]],
    page: int = 1,
    page_size: int = 15,
    key_filter: str = "",
    key_columns: Optional[Sequence[str]] = None,
    columns: Optional[Sequence[str]] = None,
) -> Dict[str, Any]:
    filtered = filter_rows_by_key(rows, key_filter=key_filter, key_columns=key_columns)
    total_rows = len(filtered)
    safe_size = max(1, min(int(page_size or 15), 500))
    total_pages = max(1, (total_rows + safe_size - 1) // safe_size)
    safe_page = max(1, min(int(page or 1), total_pages))

    start = (safe_page - 1) * safe_size
    end = start + safe_size
    page_slice = filtered[start:end]
    if columns:
        page_slice = [_project_row(r, columns) for r in page_slice]

    return {
        "rows": page_slice,
        "total_rows": total_rows,
        "unfiltered_total": len(rows),
        "page": safe_page,
        "page_size": safe_size,
        "total_pages": total_pages,
    }


def parse_csv_param(value: Optional[str]) -> Optional[List[str]]:
    if not value:
        return None
    items = [v.strip() for v in str(value).split(",") if v.strip()]
    return items or None


def stream_csv_response(
    rows: Sequence[Dict[str, Any]],
    filename: str = "export.csv",
    columns: Optional[Sequence[str]] = None,
    key_filter: str = "",
    key_columns: Optional[Sequence[str]] = None,
) -> StreamingResponse:
    filtered = filter_rows_by_key(rows, key_filter=key_filter, key_columns=key_columns)

    if columns:
        headers = list(columns)
    elif filtered:
        headers = list(filtered[0].keys())
    else:
        headers = []

    def _iter_csv() -> Iterable[bytes]:
        buf = io.StringIO()
        writer = csv.writer(buf)
        if headers:
            writer.writerow(headers)
            yield buf.getvalue().encode("utf-8")
            buf.seek(0)
            buf.truncate(0)

        for idx, row in enumerate(filtered):
            writer.writerow([
                "" if row.get(col) is None else str(row.get(col))
                for col in headers
            ])
            if (idx + 1) % 250 == 0:
                yield buf.getvalue().encode("utf-8")
                buf.seek(0)
                buf.truncate(0)

        rem = buf.getvalue()
        if rem:
            yield rem.encode("utf-8")

    safe_name = re.sub(r"[^A-Za-z0-9_.\-]+", "_", filename or "export.csv")
    return StreamingResponse(
        _iter_csv(),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{safe_name}"'},
    )
