from fastapi import APIRouter, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from typing import Any, Dict, List, Optional
from io import BytesIO
import json
import logging
import os
import re
import pandas as pd
import openpyxl
from openpyxl.styles import Alignment, Border, Font, Side

from services.supabase_client import supabase_service
from agents.ai_mapping_agent import ai_mapping_agent

logger = logging.getLogger(__name__)

router = APIRouter()

class MapRequest(BaseModel):
    sourceSystem: str
    targetObject: str
    sourceFields: List[str]

class MappingItem(BaseModel):
    src: str
    sap: str
    tr: str
    conf: int
    req: Optional[bool] = False
    sapLabel: Optional[str] = ""
    note: Optional[str] = ""
    srcType: Optional[str] = ""

class SaveAllRequest(BaseModel):
    projectId: str
    sourceSystem: str
    targetObject: str
    mappings: List[MappingItem]
    mock_cycle: Optional[str] = "mock-0"

class PromptRequest(BaseModel):
    prompt: str

class SourceFieldItem(BaseModel):
    sap_field_id: str
    oracle_ebs_table: str
    oracle_ebs_field_name: str

class SaveSourceFieldsRequest(BaseModel):
    sourceSystemId: str
    objectId: str
    fields: List[SourceFieldItem]

@router.get("/systems")
def get_systems():
    client = supabase_service.get_client()
    res = client.table("source_systems").select("*").execute()
    return {"systems": res.data}

@router.get("/objects")
def get_objects():
    client = supabase_service.get_client()
    res = client.table("sap_objects").select("*").execute()
    return {"objects": res.data}

@router.post("/source_fields")
def save_source_fields(req: SaveSourceFieldsRequest):
    client = supabase_service.get_client()
    payload = []
    for f in req.fields:
        payload.append({
            "source_system_id": req.sourceSystemId,
            "object_id": req.objectId,
            "sap_field_id": f.sap_field_id,
            "oracle_ebs_table": f.oracle_ebs_table,
            "oracle_ebs_field_name": f.oracle_ebs_field_name
        })
    if payload:
        try:
            client.table("source_fields").upsert(
                payload, 
                on_conflict="source_system_id,object_id,oracle_ebs_table,oracle_ebs_field_name"
            ).execute()
        except Exception as e:
            logger.error(f"Database error during source_fields insertion: {str(e)}")
            raise HTTPException(status_code=400, detail="Failed to save mappings. One or more entries might be invalid or conflicting.")
    return {"status": "success", "inserted": len(payload)}

OBJECT_SOURCE_XLSX = {
    "Customer": "SAP_Custmor.xlsx",
    "Vendor": "SAP_Vendor.xlsx",
    "Material": "SAP_Material.xlsx",
}


def _load_importance_map(canonical_obj: str) -> Dict[tuple, str]:
    """Load 3-state Importance ('Mandatory'|'Required'|'Optional'|'') per (STRUCT, FIELD)."""
    base_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    idx_path = os.path.join(base_dir, "data", "sap_field_importance.json")
    result: Dict[tuple, str] = {}

    if os.path.exists(idx_path):
        try:
            with open(idx_path, "r", encoding="utf-8") as f:
                data = json.load(f)
            obj_entries = None
            for k, v in (data or {}).items():
                if k.strip().lower() == canonical_obj.strip().lower():
                    obj_entries = v
                    break
            if isinstance(obj_entries, dict):
                for key_str, imp_val in obj_entries.items():
                    if "." in key_str:
                        st, fn = key_str.split(".", 1)
                        result[(st.strip().upper(), fn.strip().upper())] = str(imp_val or "")
                    else:
                        result[("", key_str.strip().upper())] = str(imp_val or "")
                return result
        except Exception as exc:
            logger.debug(f"Could not read sap_field_importance.json: {exc}")

    # Fallback: parse original object Excel sheet if index hasn't been generated for this object
    xlsx_name = OBJECT_SOURCE_XLSX.get(canonical_obj)
    if xlsx_name:
        xlsx_path = os.path.join(base_dir, "data", xlsx_name)
        if os.path.exists(xlsx_path):
            try:
                from scripts.import_sap_fields import parse_excel_sheet_to_fields
                _, _, parsed_fields = parse_excel_sheet_to_fields(xlsx_path)
                for pf in parsed_fields:
                    st = str(pf.get("sap_structure") or "").strip().upper()
                    fn = str(pf.get("field_name") or "").strip().upper()
                    if fn:
                        result[(st, fn)] = str(pf.get("importance") or "")
            except Exception as exc:
                logger.debug(f"Could not fallback-parse {xlsx_name} for importance: {exc}")

    return result


@router.get("/schema")
def get_schema(object_name: str = "Customer", source_system: Optional[str] = None):
    client = supabase_service.get_client()
    # 1. Fetch object ID
    res_obj = client.table("sap_objects").select("id, name").ilike("name", object_name).execute()
    if not res_obj.data:
        raise HTTPException(status_code=404, detail="SAP Object not found")
    
    obj_id = res_obj.data[0]["id"]
    canonical_obj = res_obj.data[0].get("name") or object_name
    
    # 2. Fetch fields and attach 3-state Importance ('Mandatory'|'Required'|'Optional'|'')
    res_fields = client.table("sap_fields").select("*").eq("object_id", obj_id).execute()
    importance_map = _load_importance_map(canonical_obj)
    enriched_fields = []
    for f in (res_fields.data or []):
        st_u = str(f.get("sap_structure") or "").strip().upper()
        fn_u = str(f.get("field_name") or "").strip().upper()
        if (st_u, fn_u) in importance_map:
            imp_val = importance_map[(st_u, fn_u)]
        else:
            imp_val = "Mandatory" if f.get("is_mandatory") else ""
        enriched_fields.append({**f, "importance": imp_val})

    # 3. Optionally resolve known mandatory source fields from source_fields -> sap_fields
    mandatory_source_fields: List[str] = []
    if source_system:
        sys_res = client.table("source_systems").select("id").ilike("name", source_system.upper()).limit(1).execute()
        if sys_res.data:
            sys_id = sys_res.data[0]["id"]
            mandatory_sap_ids = {f["id"] for f in enriched_fields if f.get("is_mandatory")}
            if mandatory_sap_ids:
                res_sf = (
                    client.table("source_fields")
                    .select("oracle_ebs_table, oracle_ebs_field_name, sap_field_id")
                    .eq("source_system_id", sys_id)
                    .eq("object_id", obj_id)
                    .execute()
                )
                for row in (res_sf.data or []):
                    if row.get("sap_field_id") in mandatory_sap_ids:
                        tbl = (row.get("oracle_ebs_table") or "").strip()
                        fld = (row.get("oracle_ebs_field_name") or "").strip()
                        if fld:
                            mandatory_source_fields.append(fld)
                            if tbl and not fld.lower().startswith(f"{tbl.lower()}."):
                                mandatory_source_fields.append(f"{tbl}.{fld}")

    return {
        "object_name": object_name,
        "fields": enriched_fields,
        "mandatory_source_fields": list(dict.fromkeys(mandatory_source_fields)),
    }

@router.post("/map")
def generate_mapping(req: MapRequest):
    client = supabase_service.get_client()
    
    res_obj = client.table("sap_objects").select("id").eq("name", req.targetObject).execute()
    if not res_obj.data:
        raise HTTPException(status_code=404, detail="SAP Object not found in database.")
    
    obj_id = res_obj.data[0]["id"]
    res_fields = client.table("sap_fields").select("*").eq("object_id", obj_id).execute()
    target_fields = res_fields.data
    
    # Pass ALL target fields to the LLM as a dictionary (name and description only to save tokens)
    minimal_target_fields = []
    for f in target_fields:
        minimal_target_fields.append({
            "sap_field": f"{f['sap_structure']}.{f['field_name']}",
            "description": f["field_description"]
        })
    target_fields_to_pass = minimal_target_fields
    # DB Pre-Mapping Logic
    db_mappings = []
    unmapped_fields = req.sourceFields.copy()
    
    if req.sourceSystem.upper() != 'SAP_ECC':
        sys_res = client.table("source_systems").select("id").eq("name", req.sourceSystem.upper()).execute()
        if sys_res.data:
            sys_id = sys_res.data[0]["id"]
            
            # Fetch known mappings from DB
            res_sf = client.table("source_fields").select("oracle_ebs_table, oracle_ebs_field_name, sap_field_id").eq("source_system_id", sys_id).eq("object_id", obj_id).execute()
            
            if res_sf.data:
                sap_field_map = {f["id"]: f for f in target_fields}
                
                for row in res_sf.data:
                    oracle_table = (row.get("oracle_ebs_table") or "").strip()
                    oracle_field = (row.get("oracle_ebs_field_name") or "").strip()
                    sap_id = row.get("sap_field_id")
                    if not oracle_field or not sap_id or sap_id not in sap_field_map:
                        continue

                    full_candidate = (
                        f"{oracle_table}.{oracle_field}"
                        if oracle_table and not oracle_field.lower().startswith(f"{oracle_table.lower()}.")
                        else oracle_field
                    )
                    matched_src = None
                    # 1. Exact 'Table.Field' or exact field match
                    for uf in unmapped_fields:
                        if uf.lower() == full_candidate.lower() or uf.lower() == oracle_field.lower():
                            matched_src = uf
                            break
                    # 2. Fallback: match base field name when table matches or DB table is empty
                    if not matched_src:
                        for uf in unmapped_fields:
                            uf_tbl, uf_fld = uf.split(".", 1) if "." in uf else ("", uf)
                            if uf_fld.lower() == oracle_field.lower() and (not oracle_table or uf_tbl.lower() == oracle_table.lower()):
                                matched_src = uf
                                break

                    if matched_src:
                        sap_f = sap_field_map[sap_id]
                        target_name = f"{sap_f['sap_structure']}.{sap_f['field_name']}"
                        
                        db_mappings.append({
                            "src": matched_src,
                            "sap": target_name,
                            "tr": "none",
                            "conf": 100 # DB mapping is 100% confident
                        })
                        unmapped_fields.remove(matched_src)
            
    # Hybrid LLM Logic - ONLY process unmapped fields
    raw_mappings = []
    if unmapped_fields:
        raw_mappings = ai_mapping_agent.map_source_to_target(
            source_system=req.sourceSystem,
            target_object=req.targetObject,
            known_source_fields=unmapped_fields,
            target_fields=target_fields_to_pass
        )
    
    # Format for the frontend UI components
    formatted = []
    for m in raw_mappings:
        target_f = str(m.get("target_field", "")).strip()
        if not target_f or target_f.lower() in ["none", "n/a", "null"]:
            continue
            
        tr_rule = m.get("transform_rule", "none")
        if isinstance(tr_rule, str):
            if "Pad" in tr_rule:
                tr_rule = "pad10"
            elif "Country" in tr_rule:
                tr_rule = "country"
            elif "Currency" in tr_rule:
                tr_rule = "currency"
            else:
                tr_rule = "trim"
                
        formatted.append({
            "src": m.get("source_field"),
            "sap": target_f,
            "tr": tr_rule,
            "conf": m.get("confidence", 0)
        })
    
    # Combine DB mappings + AI mappings
    final_mappings = db_mappings + formatted
    return {"mappings": final_mappings}

@router.post("/map/save_all")
def save_all_mappings(req: SaveAllRequest):
    client = supabase_service.get_client()
    
    sys_res = client.table("source_systems").select("id").eq("name", req.sourceSystem).execute()
    if not sys_res.data:
        raise HTTPException(404, "Source system not found")
    sys_id = sys_res.data[0]["id"]
    
    obj_res = client.table("sap_objects").select("id").eq("name", req.targetObject).execute()
    if not obj_res.data:
        raise HTTPException(404, "Target object not found")
    obj_id = obj_res.data[0]["id"]
    
    fields_res = client.table("sap_fields").select("id, field_name, sap_structure").eq("object_id", obj_id).execute()
    field_map = {}
    for f in fields_res.data:
        struct = f.get('sap_structure') or ''
        full_name = f"{struct}.{f['field_name']}" if struct else f['field_name']
        
        if full_name not in field_map:
            field_map[full_name] = []
        field_map[full_name].append(f["id"])
        
        if f['field_name'] not in field_map:
            field_map[f['field_name']] = []
        field_map[f['field_name']].append(f["id"])
        
    mock_cycle = req.mock_cycle or "mock-0"

    # Delete old mappings for this object in this project and mock_cycle to replace them cleanly
    existing = client.table("user_corrected_mappings") \
        .select("id, sap_fields!inner(object_id)") \
        .eq("project_id", req.projectId) \
        .eq("source_system_id", sys_id) \
        .eq("sap_fields.object_id", obj_id) \
        .eq("mock_cycle", mock_cycle) \
        .execute()
        
    ids_to_delete = [row["id"] for row in existing.data]
    if ids_to_delete:
        # Delete in chunks if there are too many, but usually it's < 500
        client.table("user_corrected_mappings").delete().in_("id", ids_to_delete).execute()
        
    inserts = []
    for i, m in enumerate(req.mappings):
        if not m.src:
            continue
        if m.sap in field_map:
            # We ONLY map to the FIRST fid to avoid exploding one UI row into multiple DB rows
            fid = field_map[m.sap][0]
            inserts.append({
                "project_id": req.projectId,
                "source_system_id": sys_id,
                # Append order index to bypass UNIQUE constraint and preserve order
                "source_field_name": f"[{i}]{m.src}",
                "sap_field_id": fid,
                "transform_rule": m.tr,
                "confidence": getattr(m, 'conf', 100),
                "mock_cycle": mock_cycle
            })
                
    if inserts:
        client.table("user_corrected_mappings").insert(inserts).execute()
        
    return {"status": "success", "inserted": len(inserts)}

@router.get("/map/history")
def get_mapping_history(project_id: str, source_system: str, target_object: str, mock_cycle: Optional[str] = "mock-0"):
    client = supabase_service.get_client()
    active_mock = mock_cycle or "mock-0"
    
    sys_res = client.table("source_systems").select("id").eq("name", source_system).execute()
    if not sys_res.data:
        return {"mappings": []}
    sys_id = sys_res.data[0]["id"]
    
    obj_res = client.table("sap_objects").select("id").eq("name", target_object).execute()
    if not obj_res.data:
        return {"mappings": []}
    obj_id = obj_res.data[0]["id"]
    
    # Get project mappings for this mock cycle
    res = client.table("user_corrected_mappings") \
        .select("source_field_name, transform_rule, confidence, sap_fields!inner(field_name, sap_structure, object_id)") \
        .eq("project_id", project_id) \
        .eq("source_system_id", sys_id) \
        .eq("sap_fields.object_id", obj_id) \
        .eq("mock_cycle", active_mock) \
        .execute()
        
    import re
    mappings_with_order = []
    for r in res.data:
        raw_src = r["source_field_name"]
        match = re.match(r"^\[(\d+)\](.*)$", raw_src)
        if match:
            idx = int(match.group(1))
            src = match.group(2)
        else:
            idx = 99999
            src = raw_src
            
        mappings_with_order.append({
            "idx": idx,
            "src": src,
            "sap": f"{r['sap_fields']['sap_structure']}.{r['sap_fields']['field_name']}",
            "tr": r["transform_rule"],
            "conf": r.get("confidence") if r.get("confidence") is not None else 100
        })
        
    mappings_with_order.sort(key=lambda x: x["idx"])
    final_mappings = [{"src": m["src"], "sap": m["sap"], "tr": m["tr"], "conf": m["conf"]} for m in mappings_with_order]
            
    return {"mappings": final_mappings}

@router.post("/prompt")
def generic_prompt(req: PromptRequest):
    # Uses the LLM fallback chain for generic text generation (Steps 3,4,7,8)
    system_prompt = "You are a senior SAP S/4HANA data migration consultant with 20 years of hands-on experience."
    
    # We will just reuse the orchestration logic by manually wrapping the prompt
    # Note: LLMOrchestrator's map_source_to_target is specific to mapping.
    # We need to add a generic generate() to the orchestrator. Let's do that next.
    from services.llm_orchestrator import llm_orchestrator
    result = llm_orchestrator.generate_generic(system_prompt, req.prompt)
    return {"content": result}


class ExportMappingsRequest(BaseModel):
    sourceSystem: str
    targetObject: str
    mappings: List[MappingItem]


CONVERSION_LOGIC_LABELS = {
    "": "Import 1:1",
    "none": "Import 1:1",
    "trim": "Trim",
    "pad10": "Pad 10 Digits",
    "country": "Country ISO",
    "currency": "Currency ISO",
    "date8": "Date YYYYMMDD",
    "xref": "XREF",
    "standard": "Standard",
}

OBJECT_BANNER_TITLES = {
    "CUSTOMER": "Field List - Customer Master",
    "VENDOR": "Field List - Vendor Master",
    "MATERIAL": "Field List - Material Master",
}


def build_mapping_template_xlsx(
    source_system: str,
    target_object: str,
    mappings: List[Dict[str, Any]],
) -> bytes:
    """Populate backend/data/Mapping/MappingTemplate.xlsx with mapped fields and DB sap_fields metadata."""
    base_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    template_path = os.path.join(base_dir, "data", "Mapping", "MappingTemplate.xlsx")
    if not os.path.exists(template_path):
        raise FileNotFoundError(f"Mapping template not found: {template_path}")

    # Load database metadata & 3-state Importance for target object fields
    sf_by_pair: Dict[tuple, Dict[str, Any]] = {}
    sf_by_field: Dict[str, Dict[str, Any]] = {}
    canonical_obj = (
        "Customer" if "CUSTOMER" in target_object.upper()
        else "Vendor" if "VENDOR" in target_object.upper()
        else "Material" if "MATERIAL" in target_object.upper()
        else target_object.strip()
    )
    importance_map = _load_importance_map(canonical_obj)
    try:
        client = supabase_service.get_client()
        res_obj = client.table("sap_objects").select("id, name").ilike("name", canonical_obj).limit(1).execute()
        if not res_obj.data:
            res_obj = client.table("sap_objects").select("id, name").ilike("name", target_object).limit(1).execute()
        if res_obj.data:
            obj_id = res_obj.data[0]["id"]
            res_fields = client.table("sap_fields").select("*").eq("object_id", obj_id).execute()
            for sf in (res_fields.data or []):
                st = str(sf.get("sap_structure") or "").strip().upper()
                fn = str(sf.get("field_name") or "").strip().upper()
                if fn:
                    sf_by_field.setdefault(fn, sf)
                    if st:
                        sf_by_pair[(st, fn)] = sf
    except Exception as exc:
        logger.warning(f"Could not fetch sap_fields for mapping export: {exc}")

    wb = openpyxl.load_workbook(template_path, data_only=False)
    ws = wb["Field Mapping"] if "Field Mapping" in wb.sheetnames else wb.active

    # Update title banner dynamically
    obj_key = target_object.strip().upper()
    ws["A1"] = OBJECT_BANNER_TITLES.get(obj_key, f"Field List - {canonical_obj}")

    if ws.max_row >= 4:
        ws.delete_rows(4, ws.max_row - 3)

    thin = Side(style="thin", color="D9D9D9")
    cell_border = Border(left=thin, right=thin, top=thin, bottom=thin)
    data_font = Font(name="Calibri", size=10, color="000000")
    center_align = Alignment(horizontal="center", vertical="center", wrap_text=True)
    left_align = Alignment(horizontal="left", vertical="center", wrap_text=True)

    valid_rows = [m for m in mappings if str(m.get("sap") or "").strip()]
    for idx, m in enumerate(valid_rows, start=1):
        excel_row = 3 + idx
        sap_raw = str(m.get("sap") or "").strip()
        if "." in sap_raw:
            sap_struct, sap_field = sap_raw.split(".", 1)
        else:
            sap_struct, sap_field = "", sap_raw

        sf_meta = (
            sf_by_pair.get((sap_struct.upper(), sap_field.upper()))
            or sf_by_field.get(sap_field.upper())
            or {}
        )

        resolved_struct = str(sf_meta.get("sap_structure") or sap_struct).strip()
        resolved_field = str(sf_meta.get("field_name") or sap_field).strip()
        category_name = str(sf_meta.get("sheet_name") or sf_meta.get("group_name") or "").strip()
        raw_type = str(sf_meta.get("type") or sf_meta.get("data_type") or "TEXT").strip()
        resolved_type = raw_type.upper() if raw_type else "TEXT"

        raw_len = sf_meta.get("length") if sf_meta.get("length") not in (None, "") else sf_meta.get("max_length")
        resolved_len: Any = ""
        if raw_len not in (None, ""):
            len_str = str(raw_len).strip()
            resolved_len = int(len_str) if len_str.isdigit() else len_str

        decimals = sf_meta.get("decimals") if sf_meta.get("decimals") not in (None, "") else ""
        imp_key = (resolved_struct.upper(), resolved_field.upper())
        if imp_key in importance_map:
            field_status = importance_map[imp_key]
        elif sf_meta.get("importance"):
            field_status = str(sf_meta["importance"]).strip()
        elif sf_meta.get("is_mandatory") or m.get("req"):
            field_status = "Mandatory"
        else:
            field_status = ""

        field_desc = str(sf_meta.get("field_description") or m.get("sapLabel") or resolved_field).strip()

        tr_key = str(m.get("tr") or "none").strip().lower()
        conversion_logic = CONVERSION_LOGIC_LABELS.get(tr_key, str(m.get("tr") or "Import 1:1"))

        src_raw = str(m.get("src") or "").strip()
        if "." in src_raw:
            src_table, src_field = src_raw.split(".", 1)
        else:
            src_table, src_field = "", src_raw

        row_values = [
            idx,                  # A: Field No
            category_name,        # B: Category Name
            resolved_struct,      # C: SAP Table
            resolved_field,       # D: SAP Field
            resolved_type,        # E: Type
            resolved_len,         # F: Length
            decimals,             # G: Decimal (hidden)
            "",                   # H: Check Table / Config Value (hidden)
            field_status,         # I: Field Status
            field_desc,           # J: Field Name (from Field Description)
            field_desc,           # K: Description (same from Field Description)
            conversion_logic,     # L: Conversion Logic
            "",                   # M: Fixed Value
            source_system,        # N: System
            src_table,            # O: Table
            src_field,            # P: Field
            "",                   # Q: Extract Logic
            "",                   # R: Comments
        ]

        for col_idx, val in enumerate(row_values, start=1):
            cell = ws.cell(row=excel_row, column=col_idx, value=val)
            cell.font = data_font
            cell.border = cell_border
            cell.alignment = center_align if col_idx in (1, 5, 6, 7, 9) else left_align

    if ws.auto_filter and ws.auto_filter.ref:
        last_row = max(3, 3 + len(valid_rows))
        ws.auto_filter.ref = f"A3:R{last_row}"

    out = BytesIO()
    wb.save(out)
    out.seek(0)
    return out.read()


@router.post("/map/export")
def export_mappings_excel(req: ExportMappingsRequest):
    """Export current mappings populated into backend/data/Mapping/MappingTemplate.xlsx."""
    try:
        file_bytes = build_mapping_template_xlsx(
            source_system=req.sourceSystem,
            target_object=req.targetObject,
            mappings=[m.model_dump() for m in req.mappings],
        )
        safe_obj = req.targetObject.strip() or "Mapping"
        safe_src = req.sourceSystem.strip().replace("/", "_").replace(" ", "_") or "Source"
        filename = f"Mapping_{safe_obj}_{safe_src}.xlsx"
        return StreamingResponse(
            BytesIO(file_bytes),
            media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            headers={"Content-Disposition": f'attachment; filename="{filename}"'},
        )
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except Exception as exc:
        logger.exception("Failed to export mapping template")
        raise HTTPException(status_code=500, detail=f"Failed to export mappings: {exc}")


REVERSE_CONVERSION_MAP = {
    "": "none",
    "none": "none",
    "import 1:1": "none",
    "1:1": "none",
    "direct": "none",
    "trim": "trim",
    "pad 10 digits": "pad10",
    "pad10": "pad10",
    "country iso": "country",
    "country": "country",
    "currency iso": "currency",
    "currency": "currency",
    "date yyyymmdd": "date8",
    "date8": "date8",
    "xref": "xref",
    "standard": "standard",
}


def _norm_system_token(val: str) -> str:
    return re.sub(r"[^A-Z0-9]", "", str(val or "").upper())


def _systems_compatible(uploaded_sys: str, selected_sys: str) -> bool:
    """Check whether uploaded System matches selected source system (handles catalog aliases)."""
    u = _norm_system_token(uploaded_sys)
    s = _norm_system_token(selected_sys)
    if not u or not s or u == s:
        return True
    alias_groups = [
        {"ORACLEEBS", "ORACLEEBSR12", "ORACLE", "ORCALEBS", "ORCALEEBS"},
        {"INFOR", "INFORCLOUDSUITE", "INFORLN"},
        {"SAPECC", "SAPECC60", "ECC", "SAP"},
        {"EXCELCSV", "EXCEL", "CSV", "EXCELCSVFILES"},
        {"DYNAMICS", "MSDYNAMICS365", "DYNAMICS365"},
        {"SALESFORCE", "SALESFORCECRM", "SFDC"},
        {"LEGACY", "LEGACYCUSTOMDB"},
    ]
    for grp in alias_groups:
        if any(u.startswith(g) or g.startswith(u) for g in grp) and any(s.startswith(g) or g.startswith(s) for g in grp):
            return True
    return u in s or s in u


def _load_target_sap_lookup(target_object: str) -> tuple[Dict[tuple, Dict[str, Any]], Dict[str, Dict[str, Any]], set]:
    """Load (sap_structure, field_name) lookup and valid structures for target_object."""
    sf_by_pair: Dict[tuple, Dict[str, Any]] = {}
    sf_by_field: Dict[str, Dict[str, Any]] = {}
    valid_tables: set = set()
    canonical_obj = (
        "Customer" if "CUSTOMER" in target_object.upper()
        else "Vendor" if "VENDOR" in target_object.upper()
        else "Material" if "MATERIAL" in target_object.upper()
        else target_object.strip()
    )

    try:
        client = supabase_service.get_client()
        res_obj = client.table("sap_objects").select("id, name").ilike("name", canonical_obj).limit(1).execute()
        if not res_obj.data:
            res_obj = client.table("sap_objects").select("id, name").ilike("name", target_object).limit(1).execute()
        if res_obj.data:
            obj_id = res_obj.data[0]["id"]
            res_fields = client.table("sap_fields").select("*").eq("object_id", obj_id).execute()
            for sf in (res_fields.data or []):
                st = str(sf.get("sap_structure") or "").strip().upper()
                fn = str(sf.get("field_name") or "").strip().upper()
                if st:
                    valid_tables.add(st)
                if fn:
                    sf_by_field.setdefault(fn, sf)
                    if st:
                        sf_by_pair[(st, fn)] = sf
    except Exception as exc:
        logger.warning(f"DB sap_fields lookup unavailable during mapping upload: {exc}")

    # Offline fallback from generated DMC template if DB wasn't reachable
    if not sf_by_pair:
        base_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        dmc_tpl = os.path.join(base_dir, "data", "DMC", "export", f"{canonical_obj}.xlsx")
        if os.path.exists(dmc_tpl):
            wb_tpl = openpyxl.load_workbook(dmc_tpl, read_only=True, data_only=False)
            for sname in wb_tpl.sheetnames:
                if sname in ("Introduction", "Field List"):
                    continue
                ws_tpl = wb_tpl[sname]
                current_st = ""
                for c in range(1, ws_tpl.max_column + 1):
                    fn_val = ws_tpl.cell(5, c).value
                    st_val = ws_tpl.cell(4, c).value
                    if st_val and str(st_val).strip():
                        current_st = str(st_val).strip().upper()
                    if fn_val and current_st:
                        st_u = current_st
                        fn_u = str(fn_val).strip().upper()
                        r8 = str(ws_tpl.cell(8, c).value or "")
                        first_line = r8.splitlines()[0].strip() if r8 else fn_u
                        is_req = first_line.endswith("*")
                        meta = {
                            "sap_structure": st_u,
                            "field_name": fn_u,
                            "field_description": first_line.rstrip("*").strip(),
                            "is_mandatory": is_req,
                        }
                        valid_tables.add(st_u)
                        sf_by_pair[(st_u, fn_u)] = meta
                        sf_by_field.setdefault(fn_u, meta)

    return sf_by_pair, sf_by_field, valid_tables


def parse_and_validate_uploaded_mapping(
    file_bytes: bytes,
    filename: str,
    source_system: str,
    target_object: str,
    source_headers: List[str],
) -> Dict[str, Any]:
    """Parse uploaded MappingTemplate (.xlsx/.xls) or CSV and validate all systems, tables, and fields."""
    lower_name = (filename or "").lower()
    raw_rows: List[Dict[str, Any]] = []

    if lower_name.endswith(".xlsx"):
        wb = openpyxl.load_workbook(BytesIO(file_bytes), data_only=True)
        ws = wb["Field Mapping"] if "Field Mapping" in wb.sheetnames else wb.active

        header_row_idx = None
        headers: List[str] = []
        for r in range(1, min(15, ws.max_row + 1)):
            vals = [str(ws.cell(r, c).value or "").strip() for c in range(1, ws.max_column + 1)]
            low = [v.lower() for v in vals]
            if ("sap table" in low and "sap field" in low) or ("src" in low and "sap" in low) or ("source field" in low and "sap field" in low):
                header_row_idx = r
                headers = vals
                break

        if header_row_idx is None:
            raise ValueError("Could not find valid mapping header row (expected 'SAP Table' & 'SAP Field', or 'src' & 'sap').")

        for r in range(header_row_idx + 1, ws.max_row + 1):
            row_dict = {}
            has_val = False
            for c_idx, h in enumerate(headers, start=1):
                if not h:
                    continue
                val = ws.cell(r, c_idx).value
                sval = str(val).strip() if val is not None else ""
                if sval:
                    has_val = True
                row_dict[h.lower()] = sval
            if has_val:
                row_dict["_row_num"] = r
                raw_rows.append(row_dict)

    elif lower_name.endswith(".xls") or lower_name.endswith(".csv"):
        if lower_name.endswith(".csv"):
            df_raw = pd.read_csv(BytesIO(file_bytes), header=None, dtype=str).fillna("")
        else:
            df_raw = pd.read_excel(BytesIO(file_bytes), header=None, dtype=str).fillna("")

        header_idx = None
        for idx, row in df_raw.head(15).iterrows():
            low = [str(v).strip().lower() for v in row.values]
            if ("sap table" in low and "sap field" in low) or ("src" in low and "sap" in low) or ("source field" in low and "sap field" in low):
                header_idx = int(idx)
                break
        if header_idx is None:
            raise ValueError("Could not find valid mapping header row in uploaded file.")

        col_names = [str(v).strip().lower() for v in df_raw.iloc[header_idx].values]
        for r_idx in range(header_idx + 1, len(df_raw)):
            vals = [str(v).strip() for v in df_raw.iloc[r_idx].values]
            if not any(vals):
                continue
            row_dict = {col_names[i]: vals[i] for i in range(len(col_names)) if col_names[i]}
            row_dict["_row_num"] = r_idx + 1
            raw_rows.append(row_dict)
    else:
        raise ValueError("Unsupported file format. Upload .xlsx, .xls, or .csv.")

    if not raw_rows:
        raise ValueError("No mapping rows found in the uploaded file.")

    sf_by_pair, sf_by_field, valid_sap_tables = _load_target_sap_lookup(target_object)

    # Index active source headers & source tables
    src_exact_ci: Dict[str, str] = {}
    src_by_base: Dict[str, List[str]] = {}
    valid_src_tables: set = set()
    for h in source_headers:
        hs = str(h).strip()
        if not hs:
            continue
        src_exact_ci[hs.lower()] = hs
        if "." in hs:
            tbl, fld = hs.split(".", 1)
            valid_src_tables.add(tbl.strip().upper())
            src_by_base.setdefault(fld.strip().lower(), []).append(hs)
        else:
            src_by_base.setdefault(hs.lower(), []).append(hs)

    valid_mappings: List[Dict[str, Any]] = []
    errors: List[Dict[str, Any]] = []

    for r in raw_rows:
        row_num = r.get("_row_num", "?")
        row_errors: List[str] = []

        # Extract SAP Target
        sap_table = r.get("sap table", "").strip()
        sap_field_col = r.get("sap field", "").strip()
        sap_legacy = r.get("sap", "").strip()

        if sap_table or sap_field_col:
            sap_struct = sap_table.upper()
            sap_fname = sap_field_col.upper()
            if not sap_struct and "." in sap_fname:
                sap_struct, sap_fname = sap_fname.split(".", 1)
        elif sap_legacy:
            if "." in sap_legacy:
                sap_struct, sap_fname = [p.strip().upper() for p in sap_legacy.split(".", 1)]
            else:
                sap_struct, sap_fname = "", sap_legacy.strip().upper()
        else:
            sap_struct, sap_fname = "", ""

        # Extract Source System / Table / Field
        uploaded_sys = r.get("system", "").strip()
        src_table = r.get("table", "").strip()
        src_field = r.get("field", "").strip()
        src_legacy = r.get("src", "") or r.get("source field", "")
        if not src_table and not src_field and src_legacy:
            if "." in src_legacy:
                src_table, src_field = [p.strip() for p in src_legacy.split(".", 1)]
            else:
                src_table, src_field = "", src_legacy.strip()

        # 1. Verify System
        if uploaded_sys and source_system and not _systems_compatible(uploaded_sys, source_system):
            row_errors.append(
                f"System '{uploaded_sys}' does not match selected source '{source_system}'"
            )

        # 2. Verify Target SAP Table & Field
        sf_meta: Dict[str, Any] = {}
        if not sap_fname:
            row_errors.append("Missing Target SAP Field")
        elif valid_sap_tables:
            if sap_struct and sap_struct not in valid_sap_tables:
                row_errors.append(
                    f"Target SAP Table '{sap_struct}' does not exist in {target_object}"
                )
            elif sap_struct:
                if (sap_struct, sap_fname) not in sf_by_pair:
                    row_errors.append(
                        f"Target SAP Field '{sap_struct}.{sap_fname}' does not exist in {target_object}"
                    )
                else:
                    sf_meta = sf_by_pair[(sap_struct, sap_fname)]
            else:
                if sap_fname not in sf_by_field:
                    row_errors.append(
                        f"Target SAP Field '{sap_fname}' does not exist in {target_object}"
                    )
                else:
                    sf_meta = sf_by_field[sap_fname]
                    sap_struct = str(sf_meta.get("sap_structure") or "").upper()

        # 3. Verify Source Table & Field against selected source schema
        resolved_src = f"{src_table}.{src_field}" if src_table and src_field else (src_field or src_table)
        if not resolved_src:
            row_errors.append("Missing Source Table/Field")
        elif source_headers:
            full_ci = resolved_src.lower()
            if full_ci in src_exact_ci:
                resolved_src = src_exact_ci[full_ci]
            else:
                if src_table and valid_src_tables and src_table.upper() not in valid_src_tables:
                    row_errors.append(
                        f"Source Table '{src_table}' does not exist in selected source '{source_system}'"
                    )
                elif src_table:
                    row_errors.append(
                        f"Source Field '{src_table}.{src_field}' does not exist in selected source '{source_system}'"
                    )
                else:
                    base_matches = src_by_base.get(src_field.lower(), [])
                    if len(base_matches) == 1:
                        resolved_src = base_matches[0]
                    elif len(base_matches) > 1:
                        row_errors.append(
                            f"Ambiguous Source Field '{src_field}' without Table (matches {', '.join(base_matches)})"
                        )
                    else:
                        row_errors.append(
                            f"Source Field '{src_field}' does not exist in selected source '{source_system}'"
                        )

        if row_errors:
            errors.append({
                "row": row_num,
                "source": resolved_src or "—",
                "target": f"{sap_struct}.{sap_fname}" if sap_struct else (sap_fname or "—"),
                "reasons": row_errors,
            })
            continue

        conv_raw = (
            r.get("conversion logic")
            or r.get("tr")
            or r.get("transform")
            or "none"
        ).strip().lower()
        tr_code = REVERSE_CONVERSION_MAP.get(conv_raw, conv_raw if conv_raw else "none")

        status_raw = (r.get("field status") or r.get("req") or r.get("required") or "").strip().lower()
        is_req = bool(sf_meta.get("is_mandatory")) or status_raw in ("mandatory", "required", "true", "yes")
        sap_label = str(
            sf_meta.get("field_description")
            or r.get("field name")
            or r.get("description")
            or r.get("saplabel")
            or sap_fname
        ).strip()

        target_full = f"{sap_struct}.{sap_fname}" if sap_struct else sap_fname
        valid_mappings.append({
            "src": resolved_src,
            "sap": target_full,
            "tr": tr_code,
            "conf": 100,
            "req": is_req,
            "sapLabel": sap_label,
            "note": "Uploaded",
        })

    return {
        "valid": len(errors) == 0 and len(valid_mappings) > 0,
        "total_rows": len(raw_rows),
        "valid_count": len(valid_mappings),
        "error_count": len(errors),
        "errors": errors,
        "mappings": valid_mappings,
    }


@router.post("/map/upload")
async def upload_mapping_file(
    file: UploadFile = File(...),
    source_system: str = Form(...),
    target_object: str = Form(...),
    source_headers: str = Form("[]"),
):
    """Upload MappingTemplate (.xlsx/.xls) or CSV and validate all source & target tables/fields."""
    try:
        contents = await file.read()
        if not contents:
            raise HTTPException(status_code=400, detail="Uploaded mapping file is empty.")

        try:
            parsed_headers = json.loads(source_headers) if source_headers else []
            if not isinstance(parsed_headers, list):
                parsed_headers = []
        except Exception:
            parsed_headers = []

        result = parse_and_validate_uploaded_mapping(
            file_bytes=contents,
            filename=file.filename or "",
            source_system=source_system,
            target_object=target_object,
            source_headers=parsed_headers,
        )
        return result
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except HTTPException:
        raise
    except Exception as exc:
        logger.exception("Failed to parse/validate uploaded mapping file")
        raise HTTPException(status_code=500, detail=f"Upload validation failed: {exc}")
