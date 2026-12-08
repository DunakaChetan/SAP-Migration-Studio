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
    bundle = {
        "rows": rows if isinstance(rows, list) else [],
        "tables": tables if isinstance(tables, list) else [],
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
    key = make_dataset_key(stage, project_id, target_object, mc, extra=extra)
    if prefer_cache:
        cached = get_cached(key)
        if cached is not None:
            return cached

    table_name = STAGE_TABLE_MAP.get(str(stage or "").strip().lower())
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
            bundle = {
                "rows": raw_payload.get("rows") or [],
                "tables": raw_payload.get("tables") or [],
                "meta": raw_payload.get("meta") or {},
            }
        elif isinstance(raw_payload, list):
            bundle = {"rows": raw_payload, "tables": [], "meta": {}}
        else:
            bundle = {"rows": [], "tables": [], "meta": {}}

        if bundle["rows"]:
            set_cached(key, bundle)
        return bundle
    except Exception as exc:
        logger.warning(f"load_stage_dataset failed for {stage}/{project_id}: {exc}")
        return {"rows": [], "tables": [], "meta": {}}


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

    exact_or_sub = len(tokens) == 1
    single_tok = tokens[0] if exact_or_sub else ""
    token_set = set(tokens)
    cols = [c for c in (key_columns or []) if c]

    filtered: List[Dict[str, Any]] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        candidate_cols = cols
        if not candidate_cols:
            candidate_cols = [
                k for k in row.keys()
                if isinstance(k, str) and not k.startswith("_")
            ]

        matched = False
        for col in candidate_cols:
            if col not in row:
                continue
            val = row.get(col)
            if val is None:
                continue
            sval = str(val).strip().lower()
            if not sval:
                continue
            if exact_or_sub:
                if single_tok in sval:
                    matched = True
                    break
            else:
                if sval in token_set:
                    matched = True
                    break
        if matched:
            filtered.append(row)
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
