import traceback
from pathlib import Path
from tempfile import TemporaryDirectory
import pandas as pd

from fastapi import APIRouter, File, HTTPException, UploadFile
from pydantic import BaseModel

from routers.validate import generate_dynamic_rules, GenerateRulesRequest
from agents.cleanser_agent import run_cleanser
from services.supabase_client import supabase_service
from services.dataset_store import (
    cache_stage_dataset,
    extract_row_primary_key,
    load_stage_dataset,
    paginate_rows,
    parse_csv_param,
    resolve_object_id,
    stream_csv_response,
)

router = APIRouter()

class FlowRequest(BaseModel):
    project_id: str
    target_object: str
    custom_prompts: list[str] | None = None
    standard_rules_config: list[dict] | None = None
    excluded_validation_rules: list[str] | None = None
    mock_cycle: str | None = "mock-0"
    preview_limit: int | None = None

class SaveRequest(BaseModel):
    project_id: str
    target_object: str
    payload: list | None = None
    mock_cycle: str | None = "mock-0"

def parse_cleaned_csv(csv_path: Path):
    df = pd.read_csv(csv_path, dtype=str, keep_default_na=False)
    # Convert all possible NaN to empty string just to be safe
    df = df.fillna("")
    return df.to_dict(orient="records")


def _normalize_validation_issues(raw_payload) -> list[dict]:
    """Ensure validation issues are flat Cleanser-compatible dicts (never row-level validated dicts)."""
    raw_items = (
        raw_payload.get("issues", [])
        if isinstance(raw_payload, dict)
        else (raw_payload if isinstance(raw_payload, list) else [])
    )
    normalized: list[dict] = []
    for item in raw_items:
        if not isinstance(item, dict):
            continue
        if ("errs" in item or "warns" in item) and not (item.get("rule_code") or item.get("rule")):
            idx_val = item.get("idx")
            row_num = item.get("row_number") or item.get("row") or ((int(idx_val) + 1) if idx_val is not None else 1)
            pk_val = item.get("primary_key") or item.get("primary_key_value") or ""
            for iss in (item.get("errs") or []) + (item.get("warns") or []):
                if not isinstance(iss, dict):
                    continue
                normalized.append({
                    "rule_code": iss.get("rule") or "UNKNOWN",
                    "row_number": row_num,
                    "primary_key_value": pk_val,
                    "field_name": iss.get("f") or "",
                    "severity": iss.get("sev") or "ERROR",
                    "reason": iss.get("m") or "Validation issue",
                    "invalid_value": "",
                })
        else:
            normalized.append(item)
    return normalized


def _extract_row_pk(row_dict: dict, target_object: str = "") -> tuple[str, str]:
    return extract_row_primary_key(row_dict, target_object)


def _enrich_summary_keys(summary: dict, cleaned_data: list[dict], target_object: str = "") -> dict:
    if not isinstance(summary, dict) or not cleaned_data:
        return summary
    for bucket_key in ("dynamic_fixes", "validation_fixes", "cleanser_fixes", "manual_fixes"):
        bucket = summary.get(bucket_key)
        items = bucket.get("items") if isinstance(bucket, dict) else None
        if not isinstance(items, list):
            continue
        for item in items:
            if not isinstance(item, dict):
                continue
            row_num = item.get("row")
            if isinstance(row_num, int) and 1 <= row_num <= len(cleaned_data) and not item.get("primary_key"):
                pk_f, pk_v = _extract_row_pk(cleaned_data[row_num - 1], target_object)
                if pk_v:
                    item["primary_key"] = pk_v
                if pk_f:
                    item["pk_field"] = pk_f
    return summary


def _enrich_warnings_with_row_context(warnings: list, cleaned_data: list[dict], target_object: str = "") -> list:
    if not isinstance(warnings, list) or not cleaned_data:
        return warnings
    enriched = []
    for w in warnings:
        if not isinstance(w, dict):
            enriched.append(w)
            continue
        w_copy = dict(w)
        row_num = w_copy.get("row")
        field_name = str(w_copy.get("field") or "")
        if isinstance(row_num, int) and 1 <= row_num <= len(cleaned_data):
            row_obj = cleaned_data[row_num - 1]
            if isinstance(row_obj, dict):
                if field_name and field_name in row_obj:
                    w_copy["current_value"] = str(row_obj.get(field_name) or "")
                elif field_name:
                    match_k = next((k for k in row_obj.keys() if str(k).lower() == field_name.lower()), None)
                    w_copy["current_value"] = str(row_obj.get(match_k) or "") if match_k else ""
                pk_f, pk_val = _extract_row_pk(row_obj, target_object)
                if pk_val:
                    w_copy["primary_key"] = pk_val
                if pk_f:
                    w_copy["pk_field"] = pk_f
        enriched.append(w_copy)
    return enriched


@router.get("/validation-rules")
async def get_validation_report_rules(project_id: str, target_object: str, mock_cycle: str = "mock-0"):
    client = supabase_service.get_client()
    val_bundle = load_stage_dataset(
        client,
        stage="validate",
        project_id=project_id,
        target_object=target_object,
        mock_cycle=mock_cycle or "mock-0",
        prefer_cache=True,
    )
    issues = _normalize_validation_issues(val_bundle.get("rows", []))

    rules_map = {}
    for issue in issues:
        rule_code = issue.get("rule_code") or issue.get("rule") or "UNKNOWN"
        if rule_code not in rules_map:
            rules_map[rule_code] = {
                "rule_code": rule_code,
                "field": issue.get("field_name") or issue.get("field") or "MULTIPLE",
                "message": issue.get("message") or issue.get("reason") or "Validation issue",
                "count": 0,
                "enabled": True,
            }
        rules_map[rule_code]["count"] += 1

    return {"rules": list(rules_map.values())}

@router.post("/flow")
async def cleanser_flow(req: FlowRequest):
    client = supabase_service.get_client()
    mock_cycle = req.mock_cycle or "mock-0"
    
    # 1. Fetch Object ID
    object_id = resolve_object_id(client, req.target_object)
    if not object_id:
        raise HTTPException(status_code=400, detail="Target object not found")
    
    # 2. Fetch Harmonized Data (cache-first, fallback to DB)
    harm_bundle = load_stage_dataset(
        client,
        stage="harmonize",
        project_id=req.project_id,
        target_object=req.target_object,
        mock_cycle=mock_cycle,
        prefer_cache=True,
    )
    harmonized_data = harm_bundle.get("rows", [])
    if not harmonized_data:
        raise HTTPException(status_code=400, detail="No harmonized data found for this project/object")
    
    # 3. Fetch Validation Report payload (cache-first, fallback to DB)
    val_bundle = load_stage_dataset(
        client,
        stage="validate",
        project_id=req.project_id,
        target_object=req.target_object,
        mock_cycle=mock_cycle,
        prefer_cache=True,
    )
    validation_payload = _normalize_validation_issues(val_bundle.get("rows", []))

    # 4. Fetch Dynamic Rules from Supabase for Cleanse ONLY (source == 'cleanse')
    res_rules = (
        client.table("dynamic_rules")
        .select("payload, source")
        .eq("project_id", req.project_id)
        .eq("object_id", object_id)
        .eq("source", "cleanse")
        .eq("mock_cycle", mock_cycle)
        .execute()
    )
    all_dynamic_rules = []
    if res_rules.data:
        for row in res_rules.data:
            p = row.get("payload")
            if isinstance(p, list):
                all_dynamic_rules.extend(p)
            elif isinstance(p, dict):
                all_dynamic_rules.append(p)

    # 5. Compile custom AI dynamic prompts if provided
    if req.custom_prompts:
        actual_cols = list(harmonized_data[0].keys()) if harmonized_data and isinstance(harmonized_data[0], dict) else None
        gen_res = generate_dynamic_rules(
            GenerateRulesRequest(
                prompts=req.custom_prompts,
                target_object=req.target_object,
                actual_columns=actual_cols,
            )
        )
        compiled = gen_res.get("rules", [])
        for r in compiled:
            if isinstance(r, dict):
                r["is_custom_step6"] = True
        all_dynamic_rules.extend(compiled)

    with TemporaryDirectory(prefix="sap_cleanser_") as tmp_dir:
        tmp_path = Path(tmp_dir)
        input_csv_path = tmp_path / "harmonization.csv"
        output_csv_path = tmp_path / "cleaned.csv"

        # Write data to CSV
        df = pd.DataFrame(harmonized_data)
        df.to_csv(input_csv_path, index=False)

        try:
            summary = run_cleanser(
                dataset_csv_path=input_csv_path,
                validation_report_payload=validation_payload,
                output_csv_path=output_csv_path,
                project_id=req.project_id,
                target_object=req.target_object,
                dynamic_rules=all_dynamic_rules,
                standard_rules_config=req.standard_rules_config,
                excluded_validation_rules=req.excluded_validation_rules,
            )
            cleaned_data = parse_cleaned_csv(output_csv_path)
            if isinstance(summary, dict):
                summary = _enrich_summary_keys(summary, cleaned_data, req.target_object)
                if isinstance(summary.get("warnings"), list):
                    summary["warnings"] = _enrich_warnings_with_row_context(
                        summary["warnings"], cleaned_data, req.target_object
                    )
        except Exception as exc:
            traceback.print_exc()
            raise HTTPException(status_code=500, detail=f"Cleanser failed: {exc}") from exc

    cache_stage_dataset(
        stage="cleanse",
        project_id=req.project_id,
        target_object=req.target_object,
        mock_cycle=mock_cycle,
        rows=cleaned_data,
        tables=harm_bundle.get("tables", []),
        meta={"summary": summary},
    )

    out_cleaned = (
        cleaned_data[:req.preview_limit]
        if (req.preview_limit and req.preview_limit > 0)
        else cleaned_data
    )

    return {
        "success": True,
        "summary": summary,
        "cleaned": out_cleaned,
        "total_rows": len(cleaned_data),
    }


@router.post("/upload-csv")
async def cleanser_upload_csv(
    harmonization_csv: UploadFile = File(...),
    validation_report_csv: UploadFile | None = File(None),
):
    if not harmonization_csv.filename:
        raise HTTPException(status_code=400, detail="harmonization_csv is required")

    with TemporaryDirectory(prefix="sap_cleanser_") as tmp_dir:
        tmp_path = Path(tmp_dir)
        input_csv_path = tmp_path / "harmonization.csv"
        validation_csv_path = tmp_path / "validation_report.csv"
        output_csv_path = tmp_path / "cleaned.csv"

        input_csv_path.write_bytes(await harmonization_csv.read())

        report_path: Path | None = None
        if validation_report_csv and validation_report_csv.filename:
            suffix = Path(validation_report_csv.filename).suffix.lower()
            validation_csv_path = tmp_path / ("validation_report.json" if suffix == ".json" else "validation_report.csv")
            validation_csv_path.write_bytes(await validation_report_csv.read())
            report_path = validation_csv_path

        try:
            summary = run_cleanser(
                dataset_csv_path=input_csv_path,
                validation_report_csv_path=report_path,
                output_csv_path=output_csv_path,
            )
            cleaned_data = parse_cleaned_csv(output_csv_path)
            if isinstance(summary, dict):
                summary = _enrich_summary_keys(summary, cleaned_data)
                if isinstance(summary.get("warnings"), list):
                    summary["warnings"] = _enrich_warnings_with_row_context(summary["warnings"], cleaned_data)
        except Exception as exc:
            raise HTTPException(status_code=500, detail=f"Cleanser failed: {exc}") from exc

    return {
        "success": True,
        "summary": summary,
        "cleaned": cleaned_data,
    }


class ManualFixItem(BaseModel):
    row: int
    field: str
    value: str
    rule_code: str = "MANUAL_OVERRIDE"


class ApplyManualFixesRequest(BaseModel):
    project_id: str
    target_object: str
    fixes: list[ManualFixItem]
    mock_cycle: str | None = "mock-0"
    preview_limit: int = 15


@router.post("/apply-manual-fixes")
def apply_manual_fixes_server(req: ApplyManualFixesRequest):
    """Apply Manual Remediation Studio fixes to the full cached cleansed dataset."""
    client = supabase_service.get_client()
    mock_cycle = req.mock_cycle or "mock-0"
    bundle = load_stage_dataset(
        client,
        stage="cleanse",
        project_id=req.project_id,
        target_object=req.target_object,
        mock_cycle=mock_cycle,
        prefer_cache=True,
    )
    cleaned_data = list(bundle.get("rows", []))
    if not cleaned_data:
        raise HTTPException(status_code=400, detail="No cleansed dataset found to update.")

    meta = dict(bundle.get("meta") or {})
    summary = dict(meta.get("summary") or {}) if isinstance(meta.get("summary"), dict) else {}
    manual_items = []
    applied_keys = set()

    for fix in req.fixes:
        row_idx = int(fix.row) - 1
        if 0 <= row_idx < len(cleaned_data) and isinstance(cleaned_data[row_idx], dict):
            row_copy = dict(cleaned_data[row_idx])
            old_val = row_copy.get(fix.field, "")
            row_copy[fix.field] = fix.value
            cleaned_data[row_idx] = row_copy
            pk_f, pk_v = _extract_row_pk(row_copy, req.target_object)
            manual_items.append({
                "rule_code": "MANUAL_OVERRIDE",
                "row": fix.row,
                "primary_key": pk_v,
                "pk_field": pk_f,
                "field": fix.field,
                "old": str(old_val),
                "new": str(fix.value),
            })
            applied_keys.add((fix.row, fix.field, fix.rule_code))

    # Update cached summary warnings & manual fixes if available
    if isinstance(summary.get("warnings"), list):
        summary["warnings"] = [
            w for w in summary["warnings"]
            if not (isinstance(w, dict) and (w.get("row"), w.get("field"), w.get("rule_code")) in applied_keys)
        ]
        summary["warnings"] = _enrich_warnings_with_row_context(summary["warnings"], cleaned_data, req.target_object)

    meta["summary"] = summary
    cache_stage_dataset(
        stage="cleanse",
        project_id=req.project_id,
        target_object=req.target_object,
        mock_cycle=mock_cycle,
        rows=cleaned_data,
        tables=bundle.get("tables", []),
        meta=meta,
    )

    return {
        "success": True,
        "applied_count": len(manual_items),
        "manual_fix_items": manual_items,
        "cleaned": cleaned_data[:req.preview_limit],
        "total_rows": len(cleaned_data),
    }


@router.get("/export-warnings-csv")
def export_warnings_csv(
    project_id: str,
    target_object: str = "CUSTOMER",
    mock_cycle: str = "mock-0",
    filename: str = "warnings_records.csv",
):
    """Stream full warning rows from server cache without client memory bloat."""
    client = supabase_service.get_client()
    bundle = load_stage_dataset(
        client,
        stage="cleanse",
        project_id=project_id,
        target_object=target_object,
        mock_cycle=mock_cycle or "mock-0",
        prefer_cache=True,
    )
    cleaned_data = bundle.get("rows", [])
    summary = (bundle.get("meta") or {}).get("summary") or {}
    warnings = summary.get("warnings") if isinstance(summary, dict) else []
    if isinstance(warnings, dict):
        warnings = warnings.get("items", [])

    warning_map: dict[int, list[str]] = {}
    for w in warnings or []:
        if isinstance(w, dict):
            r_idx = int(w.get("row") or 1) - 1
            warning_map.setdefault(r_idx, []).append(f"[{w.get('field', 'GENERAL')}] {w.get('reason') or w.get('message') or 'Manual review'}")

    export_rows = []
    for idx, row in enumerate(cleaned_data):
        if idx in warning_map and isinstance(row, dict):
            export_rows.append({"_WARNING_ISSUE": " | ".join(warning_map[idx]), **row})

    if not export_rows:
        raise HTTPException(status_code=404, detail="No warning rows available to export.")
    return stream_csv_response(export_rows, filename=filename)


@router.get("/rows")
def get_cleanser_rows_page(
    project_id: str,
    target_object: str = "CUSTOMER",
    mock_cycle: str = "mock-0",
    page: int = 1,
    page_size: int = 15,
    key_filter: str = "",
    columns: str | None = None,
    key_columns: str | None = None,
):
    try:
        client = supabase_service.get_client()
        bundle = load_stage_dataset(
            client,
            stage="cleanse",
            project_id=project_id,
            target_object=target_object,
            mock_cycle=mock_cycle or "mock-0",
            prefer_cache=True,
        )
        rows = bundle.get("rows", [])
        paged = paginate_rows(
            rows,
            page=page,
            page_size=page_size,
            key_filter=key_filter,
            key_columns=parse_csv_param(key_columns),
            columns=parse_csv_param(columns),
        )
        return {"status": "success", **paged}
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))


@router.get("/export-csv")
def export_cleanser_csv(
    project_id: str,
    target_object: str = "CUSTOMER",
    mock_cycle: str = "mock-0",
    key_filter: str = "",
    columns: str | None = None,
    key_columns: str | None = None,
    filename: str = "cleansed_data.csv",
):
    try:
        client = supabase_service.get_client()
        bundle = load_stage_dataset(
            client,
            stage="cleanse",
            project_id=project_id,
            target_object=target_object,
            mock_cycle=mock_cycle or "mock-0",
            prefer_cache=True,
        )
        rows = bundle.get("rows", [])
        if not rows:
            raise HTTPException(status_code=404, detail="No cleansed data available to export.")
        return stream_csv_response(
            rows,
            filename=filename,
            columns=parse_csv_param(columns),
            key_filter=key_filter,
            key_columns=parse_csv_param(key_columns),
        )
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))


@router.post("/save")
async def cleanser_save(req: SaveRequest):
    client = supabase_service.get_client()
    try:
        object_id = resolve_object_id(client, req.target_object)
        if not object_id:
            raise HTTPException(status_code=400, detail="Target object not found")
        mock_cycle = req.mock_cycle or "mock-0"

        payload_rows = req.payload
        if not payload_rows:
            cached = load_stage_dataset(
                client,
                stage="cleanse",
                project_id=req.project_id,
                target_object=req.target_object,
                mock_cycle=mock_cycle,
                prefer_cache=True,
            )
            payload_rows = cached.get("rows", [])

        # Delete old for this mock cycle
        client.table("cleansed_data") \
            .delete() \
            .eq("project_id", req.project_id) \
            .eq("object_id", object_id) \
            .eq("mock_cycle", mock_cycle) \
            .execute()
            
        # Insert new
        client.table("cleansed_data").insert({
            "project_id": req.project_id,
            "object_id": object_id,
            "mock_cycle": mock_cycle,
            "payload": payload_rows or []
        }).execute()

        cache_stage_dataset(
            stage="cleanse",
            project_id=req.project_id,
            target_object=req.target_object,
            mock_cycle=mock_cycle,
            rows=payload_rows or [],
        )
        
        return {"success": True, "inserted": len(payload_rows or [])}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
