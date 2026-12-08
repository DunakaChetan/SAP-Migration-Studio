from fastapi import APIRouter, HTTPException, UploadFile, File, Form
from pydantic import BaseModel
from typing import Optional, List, Dict, Any
import requests
import xml.etree.ElementTree as ET
import pandas as pd
import io
import json
import logging
import re
# Suppress insecure request warnings for sandbox self-signed certs
import urllib3
urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)
from agents.extract_agent import ExtractAgent
from services.supabase_client import supabase_service
from services.dataset_store import (
    cache_stage_dataset,
    deduplicate_dataset_columns,
    filter_rows_by_key,
    load_stage_dataset,
    paginate_rows,
    parse_csv_param,
    resolve_object_id,
    stream_csv_response,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/sap/extract", tags=["Extract"])


def normalize_two_row_headers(df: pd.DataFrame, drop_second_row: bool = True) -> pd.DataFrame:
    """Normalize 2-row headers (Row 1 = Table Name, Row 2 = Field Name) to 'Table.Field'."""
    if df.empty or len(df) == 0:
        return df

    first_row_vals = [str(v).strip() for v in df.iloc[0].values]
    col_bases = [re.sub(r"\.\d+$", "", str(col).strip()) for col in df.columns]

    # Detect repeated table names in Row 1 with non-empty field names in Row 2
    if len(col_bases) != len(set(col_bases)) and all(v and v.lower() != "nan" for v in first_row_vals):
        combined_cols: List[str] = []
        for tbl, fld in zip(col_bases, first_row_vals):
            if "." in fld and fld.split(".", 1)[0].strip().lower() == tbl.lower():
                combined_cols.append(fld)
            elif tbl and not tbl.lower().startswith("unnamed:"):
                combined_cols.append(f"{tbl}.{fld}")
            else:
                combined_cols.append(fld)

        if len(combined_cols) == len(set(combined_cols)):
            df.columns = combined_cols
            if drop_second_row:
                df = df.iloc[1:].reset_index(drop=True)

    return df

class ConnectionRequest(BaseModel):
    base_url: str
    client: Optional[str] = ""
    username: Optional[str] = ""
    password: Optional[str] = ""
    system_type: Optional[str] = "SAP_ECC"

class FetchSampleRequest(ConnectionRequest):
    target_object: str

@router.post("/fetch_sample")
def fetch_sample(req: FetchSampleRequest):
    if not req.base_url:
        raise HTTPException(status_code=400, detail="Base URL is required")
        
    try:
        base_url = req.base_url.rstrip('/')
        
        # Determine the OData URL based on target object
        if req.target_object in ['CUSTOMER', 'VENDOR']:
            api_path = "/sap/opu/odata/sap/API_BUSINESS_PARTNER/A_BusinessPartner?$top=10"
        elif req.target_object == 'MATERIAL':
            api_path = "/sap/opu/odata/sap/API_PRODUCT_SRV/A_Product?$top=10"
        else:
            raise HTTPException(status_code=400, detail=f"Unsupported target object for live extraction: {req.target_object}")
            
        fetch_url = f"{base_url}{api_path}"
        if req.client:
            fetch_url += f"&sap-client={req.client}"
            
        print(f"Fetching sample data from: {fetch_url}")
        
        session = requests.Session()
        session.trust_env = False
        
        res = session.get(
            fetch_url,
            auth=(req.username, req.password),
            headers={"Accept": "application/json"},
            timeout=30,
            verify=False
        )
        
        if res.status_code == 200:
            data = res.json()
            # S/4HANA OData v2 typically returns data inside d.results
            results = data.get("d", {}).get("results", [])
            
            # Clean up the metadata tags if present
            cleaned_results = []
            for row in results:
                if "__metadata" in row:
                    del row["__metadata"]
                # Flatten simple values, drop navigation links
                flat_row = {}
                for k, v in row.items():
                    if isinstance(v, dict):
                        continue # Skip deferred navigation properties
                    flat_row[k] = str(v) if v is not None else ""
                cleaned_results.append(flat_row)
                
            return {"status": "success", "data": cleaned_results}
        elif res.status_code in [401, 403]:
            raise HTTPException(status_code=401, detail="Authentication failed or user lacks permissions for this API.")
        elif res.status_code == 404:
            raise HTTPException(status_code=404, detail="The OData API for this object is not activated on the SAP server.")
        else:
            raise HTTPException(status_code=400, detail=f"SAP returned error {res.status_code}: {res.text[:200]}")
            
    except requests.exceptions.Timeout:
        raise HTTPException(status_code=408, detail="Connection timed out while fetching data.")
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@router.post("/fetch_schema")
def fetch_schema(req: FetchSampleRequest):
    if not req.base_url:
        raise HTTPException(status_code=400, detail="Base URL is required")
        
    try:
        base_url = req.base_url.rstrip('/')
        
        # Determine the OData Metadata URL based on target object
        if req.target_object in ['CUSTOMER', 'VENDOR']:
            api_path = "/sap/opu/odata/sap/API_BUSINESS_PARTNER/$metadata"
            entity_name = "A_BusinessPartnerType"
        elif req.target_object == 'MATERIAL':
            api_path = "/sap/opu/odata/sap/API_PRODUCT_SRV/$metadata"
            entity_name = "A_ProductType"
        else:
            raise HTTPException(status_code=400, detail=f"Unsupported target object for schema fetch: {req.target_object}")
            
        fetch_url = f"{base_url}{api_path}"
        if req.client:
            fetch_url += f"?sap-client={req.client}"
            
        print(f"Fetching schema metadata from: {fetch_url}")
        
        session = requests.Session()
        session.trust_env = False
        
        res = session.get(
            fetch_url,
            auth=(req.username, req.password),
            timeout=30,
            verify=False
        )
        
        if res.status_code == 200:
            root = ET.fromstring(res.text)
            # OData XML namespaces usually look like {http://schemas.microsoft.com/ado/2008/09/edm}EntityType
            # To be safe, we can iterate and check ends with
            fields = []
            for elem in root.iter():
                if elem.tag.endswith('EntityType') and elem.attrib.get('Name') == entity_name:
                    for prop in elem.iter():
                        if prop.tag.endswith('Property'):
                            name = prop.attrib.get('Name')
                            if name:
                                fields.append(name)
                    break
                    
            if not fields:
                raise HTTPException(status_code=404, detail="Could not parse fields from metadata XML.")
                
            return {"status": "success", "fields": fields}
            
        elif res.status_code in [401, 403]:
            raise HTTPException(status_code=401, detail="Authentication failed.")
        else:
            raise HTTPException(status_code=400, detail=f"SAP returned error {res.status_code}")
            
    except requests.exceptions.Timeout:
        raise HTTPException(status_code=408, detail="Connection timed out while fetching schema.")
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

class ExecuteExtractionRequest(ConnectionRequest):
    target_object: str
    mappings: list
    project_id: Optional[str] = None
    mock_cycle: Optional[str] = "mock-0"
    preview_limit: Optional[int] = None

@router.post("/execute")
@router.post("/live")
def execute_extraction(req: ExecuteExtractionRequest):
    if not req.base_url:
        raise HTTPException(status_code=400, detail="Base URL is required")
        
    try:
        agent = ExtractAgent()
        harmonized_data = agent.perform_extraction(
            base_url=req.base_url,
            client=req.client,
            username=req.username,
            password=req.password,
            target_object=req.target_object,
            mappings=req.mappings
        )
        
        quality_report = agent.generate_eda_quality_report(
            harmonized_results=harmonized_data,
            target_object=req.target_object,
            mappings=req.mappings
        )

        tables = agent.group_records_by_sap_structure(
            harmonized_results=harmonized_data,
            target_object=req.target_object,
            mappings=req.mappings
        )

        if req.project_id:
            cache_stage_dataset(
                stage="extract",
                project_id=req.project_id,
                target_object=req.target_object,
                mock_cycle=req.mock_cycle or "mock-0",
                rows=harmonized_data,
                tables=tables,
            )

        out_rows = harmonized_data[:req.preview_limit] if req.preview_limit and req.preview_limit > 0 else harmonized_data
        
        return {
            "status": "success", 
            "data": out_rows,
            "total_rows": len(harmonized_data),
            "tables": tables,
            "eda_stats": quality_report.get("eda_stats", []),
            "compliance_data": quality_report.get("compliance_data", []),
            "summary_metrics": quality_report.get("summary_metrics", {}),
            "aiAnalysis": {
                "report": quality_report.get("ai_report", {})
            }
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@router.post("/upload")
async def upload_file(
    file: UploadFile = File(...),
    limit: Optional[int] = Form(None),
    preview_limit: Optional[int] = Form(None),
    project_id: Optional[str] = Form(None),
    target_object: Optional[str] = Form(None),
    mock_cycle: Optional[str] = Form("mock-0"),
    source_id: Optional[str] = Form(None),
):
    try:
        contents = await file.read()
        read_nrows = (int(limit) + 3) if (limit and int(limit) > 0) else None
        fname = (file.filename or "").lower()
        if fname.endswith('.csv'):
            df = pd.read_csv(io.BytesIO(contents), nrows=read_nrows)
        elif fname.endswith(('.xls', '.xlsx')):
            df = pd.read_excel(io.BytesIO(contents), nrows=read_nrows)
        else:
            raise HTTPException(status_code=400, detail="Only CSV and Excel files are supported")
        
        # Replace NaN with empty string
        df = df.fillna("")
        
        # Check for 2-header row structure (e.g. Table Names in row 0, Field Names in row 1)
        df = normalize_two_row_headers(df, drop_second_row=True)

        if limit and int(limit) > 0:
            df = df.head(int(limit))

        headers = list(df.columns)
        data = df.to_dict(orient="records")
        data, _ = deduplicate_dataset_columns(data)
        if data:
            headers = [k for k in data[0].keys()]
        total_rows = len(data)

        if project_id and (not limit):
            cache_stage_dataset(
                stage="source",
                project_id=project_id,
                target_object=target_object or "",
                mock_cycle=mock_cycle or "mock-0",
                rows=data,
                meta={"headers": headers, "filename": file.filename},
                extra=source_id or "",
            )

        out_data = data[:preview_limit] if (preview_limit and preview_limit > 0) else data
        
        return {
            "status": "success",
            "headers": headers,
            "data": out_data,
            "total_rows": total_rows,
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to process file: {str(e)}")

@router.post("/upload-preview")
async def upload_preview(files: List[UploadFile] = File(...)):
    try:
        results = []
        for file in files:
            contents = await file.read()
            if file.filename.endswith('.csv'):
                df = pd.read_csv(io.BytesIO(contents), nrows=5)
            elif file.filename.endswith(('.xls', '.xlsx')):
                df = pd.read_excel(io.BytesIO(contents), nrows=5)
            else:
                continue
                
            # Replace NaN with empty string
            df = df.fillna("")
            
            df = normalize_two_row_headers(df, drop_second_row=False)

            results.append({
                "filename": file.filename,
                "headers": list(df.columns)
            })
            
        return {"status": "success", "files": results}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to process files: {str(e)}")

@router.post("/upload-merge")
async def upload_merge(
    join_config: str = Form(...),
    files: List[UploadFile] = File(...),
    preview_limit: Optional[int] = Form(None),
    project_id: Optional[str] = Form(None),
    target_object: Optional[str] = Form(None),
    mock_cycle: Optional[str] = Form("mock-0"),
):
    try:
        config = json.loads(join_config)
        base_filename = config.get("base_file")
        joins = config.get("joins", []) # [{"join_file": "B.csv", "base_key": "ID", "join_key": "FK"}]
        
        dfs = {}
        for file in files:
            contents = await file.read()
            if file.filename.endswith('.csv'):
                df = pd.read_csv(io.BytesIO(contents))
            elif file.filename.endswith(('.xls', '.xlsx')):
                df = pd.read_excel(io.BytesIO(contents))
            else:
                continue
                
            df = normalize_two_row_headers(df, drop_second_row=True)

            # Stringify all columns to avoid type mismatch during merge
            df = df.astype(str)
            dfs[file.filename] = df

        if base_filename not in dfs:
            raise ValueError(f"Base file {base_filename} not found in uploaded files.")
            
        merged_df = dfs[base_filename].fillna("")
        
        # Process joins in dependency order (topological execution)
        merged_files = {base_filename}
        column_aliases = {}
        pending_joins = list(joins)
        max_iterations = len(pending_joins) * 4
        iteration = 0

        while pending_joins and iteration < max_iterations:
            iteration += 1
            # Find a join whose source_file is already merged
            join_to_process = None
            join_index = -1

            for idx, j in enumerate(pending_joins):
                src_f = j.get("source_file") or base_filename
                if src_f in merged_files:
                    join_to_process = j
                    join_index = idx
                    break

            if not join_to_process:
                # If no direct match in merged_files, pick the first available
                join_to_process = pending_joins[0]
                join_index = 0

            pending_joins.pop(join_index)

            join_file = join_to_process.get("join_file")
            source_file = join_to_process.get("source_file") or base_filename
            
            # Extract list of key pairs (composite support) or fallback to single base_key/join_key
            key_pairs = join_to_process.get("key_pairs") or []
            if not key_pairs:
                b_k = join_to_process.get("base_key")
                j_k = join_to_process.get("join_key")
                if b_k and j_k:
                    key_pairs = [{"base_key": b_k, "join_key": j_k}]
            
            raw_left_keys = [str(kp.get("base_key", "")).strip() for kp in key_pairs if kp.get("base_key")]
            right_keys = [str(kp.get("join_key", "")).strip() for kp in key_pairs if kp.get("join_key")]
            
            if join_file in dfs and raw_left_keys and right_keys and len(raw_left_keys) == len(right_keys):
                join_df = dfs[join_file].fillna("")
                file_tag = join_file.split(".")[0]
                source_tag = source_file.split(".")[0] if source_file else ""

                # Resolve actual column name in merged_df for each left key
                actual_left_keys = []
                for k in raw_left_keys:
                    if k in merged_df.columns:
                        actual_left_keys.append(k)
                    elif f"{k}_{source_tag}" in merged_df.columns:
                        actual_left_keys.append(f"{k}_{source_tag}")
                    elif k in column_aliases and column_aliases[k] in merged_df.columns:
                        actual_left_keys.append(column_aliases[k])
                    elif f"{source_file}.{k}" in column_aliases and column_aliases[f"{source_file}.{k}"] in merged_df.columns:
                        actual_left_keys.append(column_aliases[f"{source_file}.{k}"])
                    else:
                        # Case insensitive or normalized search in merged_df
                        k_clean = k.lower().replace("_", "").replace(" ", "").replace("-", "")
                        matched = None
                        for c in merged_df.columns:
                            c_clean = c.lower().replace("_", "").replace(" ", "").replace("-", "")
                            if c.lower() == k.lower() or c_clean == k_clean or c.lower().endswith("." + k.lower()):
                                matched = c
                                break
                        # If still not found, check if it's an ID field that matches any primary ID column
                        if not matched and ('id' in k_clean or 'key' in k_clean):
                            for c in merged_df.columns:
                                c_clean = c.lower().replace("_", "").replace(" ", "").replace("-", "")
                                if 'id' in c_clean or 'key' in c_clean or 'kunnr' in c_clean:
                                    matched = c
                                    break
                        actual_left_keys.append(matched or k)

                # Check if any left key is missing in merged_df
                missing_keys = [k for k in actual_left_keys if k not in merged_df.columns]
                if missing_keys and pending_joins:
                    # Source table columns not ready yet; re-queue to merge after other tables
                    pending_joins.append(join_to_process)
                    continue

                # Suffix overlapping non-key columns to avoid errors and preserve data
                merged_df = pd.merge(
                    merged_df, 
                    join_df, 
                    left_on=actual_left_keys if len(actual_left_keys) > 1 else actual_left_keys[0], 
                    right_on=right_keys if len(right_keys) > 1 else right_keys[0], 
                    how='left',
                    suffixes=('', f'_{file_tag}')
                )

                # Remove redundant foreign key columns so only the primary keys are kept for mapping
                for b_k, j_k in zip(actual_left_keys, right_keys):
                    column_aliases[j_k] = b_k
                    column_aliases[f"{join_file}.{j_k}"] = b_k
                    if j_k and j_k != b_k and j_k in merged_df.columns:
                        merged_df.drop(columns=[j_k], inplace=True)
                    
                    # If foreign key had the same name and was suffixed, drop the redundant suffixed column
                    suffixed_fk = f"{j_k}_{file_tag}"
                    if suffixed_fk in merged_df.columns:
                        merged_df.drop(columns=[suffixed_fk], inplace=True)

                merged_files.add(join_file)
                
        merged_df = merged_df.fillna("").replace(["nan", "None", "<NA>"], "")
        headers = list(merged_df.columns)
        data = merged_df.to_dict(orient="records")
        data, _ = deduplicate_dataset_columns(data)
        if data:
            headers = [k for k in data[0].keys()]
        total_rows = len(data)

        if project_id:
            cache_stage_dataset(
                stage="source",
                project_id=project_id,
                target_object=target_object or "",
                mock_cycle=mock_cycle or "mock-0",
                rows=data,
                meta={"headers": headers, "merged": True},
            )

        out_data = data[:preview_limit] if (preview_limit and preview_limit > 0) else data
        
        return {
            "status": "success",
            "headers": headers,
            "data": out_data,
            "total_rows": total_rows,
        }
        
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Merge failed: {str(e)}")

class ExecuteFileRequest(BaseModel):
    target_object: str
    mappings: list
    raw_data: Optional[list] = None
    project_id: Optional[str] = None
    mock_cycle: Optional[str] = "mock-0"
    preview_limit: Optional[int] = None
    source_id: Optional[str] = None

@router.post("/execute_file")
def execute_file_extraction(req: ExecuteFileRequest):
    try:
        agent = ExtractAgent()
        
        raw_data = req.raw_data or []
        if not raw_data and req.project_id:
            client = supabase_service.get_client()
            bundle = load_stage_dataset(
                client,
                stage="source",
                project_id=req.project_id,
                target_object=req.target_object,
                mock_cycle=req.mock_cycle or "mock-0",
                extra=req.source_id or "",
            )
            raw_data = bundle.get("rows", [])
            if not raw_data:
                bundle = load_stage_dataset(
                    client,
                    stage="extract",
                    project_id=req.project_id,
                    target_object=req.target_object,
                    mock_cycle=req.mock_cycle or "mock-0",
                )
                raw_data = bundle.get("rows", [])

        mapping_src_fields = set(
            str(m.get('src', '')).split('.')[-1].lower() 
            for m in req.mappings if m.get('src')
        )
        if raw_data and len(raw_data) > 0:
            first_row_vals = set(
                str(v).strip().split('.')[-1].lower() 
                for v in raw_data[0].values() 
                if isinstance(v, (str, int)) and str(v).strip()
            )
            if len(first_row_vals.intersection(mapping_src_fields)) >= 2:
                raw_data = raw_data[1:]

        def extract_cell_val(row_dict, src_key):
            if not row_dict or not src_key:
                return ""
            if src_key in row_dict and row_dict[src_key] is not None:
                return str(row_dict[src_key])
            
            src_short = src_key.split(".")[-1]
            if src_short in row_dict and row_dict[src_short] is not None:
                return str(row_dict[src_short])
            
            src_lower = src_key.lower()
            src_short_lower = src_short.lower()
            for k, v in row_dict.items():
                k_lower = str(k).lower()
                k_short = k_lower.split(".")[-1]
                if k_lower == src_lower or k_short == src_short_lower or k_lower.endswith("." + src_short_lower):
                    if v is not None:
                        return str(v)
            return ""

        # Manually apply transformations in-place without duplicating TABLE.FIELD as bare FIELD
        harmonized_results = []
        for row in raw_data:
            harmonized_row = dict(row)
            key_by_lower: Dict[str, str] = {str(k).lower(): str(k) for k in harmonized_row.keys()}
            key_by_short_lower: Dict[str, str] = {}
            for k in harmonized_row.keys():
                ks = re.sub(r"^\[\d+\]\s*", "", str(k)).strip().split(".")[-1].lower()
                key_by_short_lower.setdefault(ks, str(k))

            for m in req.mappings:
                src_full = m.get('src')
                if not src_full:
                    continue
                
                transform = m.get('tr', 'none')
                raw_val = extract_cell_val(row, src_full)

                if transform == 'trim':
                    val = raw_val.strip()
                elif transform == 'upper':
                    val = raw_val.upper()
                elif transform == 'email':
                    val = raw_val.strip().lower()
                elif transform == 'pad10':
                    val = raw_val.zfill(10) if raw_val.isdigit() else raw_val
                elif transform == 'country' or transform == 'currency':
                    val = raw_val.strip().upper()
                elif transform == 'date8':
                    s = raw_val.strip()
                    m1 = re.match(r"^(\d{1,2})[/\-](\d{1,2})[/\-](\d{4})$", s)
                    m2 = re.match(r"^(\d{4})[/\-](\d{1,2})[/\-](\d{1,2})$", s)
                    if m1:
                        val = f"{m1.group(3)}{m1.group(2).zfill(2)}{m1.group(1).zfill(2)}"
                    elif m2:
                        val = f"{m2.group(1)}{m2.group(2).zfill(2)}{m2.group(3).zfill(2)}"
                    else:
                        val = raw_val
                else:
                    val = raw_val
                
                src_clean = re.sub(r"^\[\d+\]\s*", "", str(src_full)).strip()
                src_short = src_clean.split(".")[-1]
                target_key = (
                    src_full if src_full in harmonized_row
                    else key_by_lower.get(src_full.lower())
                    or key_by_lower.get(src_clean.lower())
                    or key_by_short_lower.get(src_short.lower())
                    or src_full
                )
                harmonized_row[target_key] = val
                key_by_lower[target_key.lower()] = target_key
                key_by_short_lower.setdefault(src_short.lower(), target_key)

            harmonized_results.append(harmonized_row)

        harmonized_results, _ = deduplicate_dataset_columns(harmonized_results)
        
        quality_report = agent.generate_eda_quality_report(
            harmonized_results=harmonized_results,
            target_object=req.target_object,
            mappings=req.mappings
        )

        tables = agent.group_records_by_sap_structure(
            harmonized_results=harmonized_results,
            target_object=req.target_object,
            mappings=req.mappings
        )

        if req.project_id:
            cache_stage_dataset(
                stage="extract",
                project_id=req.project_id,
                target_object=req.target_object,
                mock_cycle=req.mock_cycle or "mock-0",
                rows=harmonized_results,
                tables=tables,
            )

        out_rows = (
            harmonized_results[:req.preview_limit]
            if (req.preview_limit and req.preview_limit > 0)
            else harmonized_results
        )
        
        return {
            "status": "success", 
            "data": out_rows,
            "total_rows": len(harmonized_results),
            "tables": tables,
            "eda_stats": quality_report.get("eda_stats", []),
            "compliance_data": quality_report.get("compliance_data", []),
            "summary_metrics": quality_report.get("summary_metrics", {}),
            "aiAnalysis": {
                "report": quality_report.get("ai_report", {})
            }
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

class SaveExtractionRequest(BaseModel):
    project_id: str
    target_object: str
    payload: Optional[list] = None
    tables: Optional[list] = None
    mock_cycle: Optional[str] = "mock-0"

@router.post("/save")
def save_extraction(req: SaveExtractionRequest):
    try:
        client = supabase_service.get_client()
        object_id = resolve_object_id(client, req.target_object)
        if not object_id:
            raise HTTPException(status_code=400, detail=f"SAP object '{req.target_object}' not found.")
        mock_cycle = req.mock_cycle or "mock-0"

        payload_rows = req.payload
        tables_to_save = req.tables
        if not payload_rows:
            cached = load_stage_dataset(
                client,
                stage="extract",
                project_id=req.project_id,
                target_object=req.target_object,
                mock_cycle=mock_cycle,
                prefer_cache=True,
            )
            payload_rows = cached.get("rows", [])
            if tables_to_save is None:
                tables_to_save = cached.get("tables", [])

        payload_rows, tables_to_save = deduplicate_dataset_columns(
            payload_rows or [], tables_to_save or []
        )

        # Delete old extraction if any for this mock cycle
        client.table("extracted_data") \
            .delete() \
            .eq("project_id", req.project_id) \
            .eq("object_id", object_id) \
            .eq("mock_cycle", mock_cycle) \
            .execute()
            
        # Store both flat rows and separated tables
        stored_payload = {
            "rows": payload_rows or [],
            "tables": tables_to_save or []
        } if tables_to_save else (payload_rows or [])

        # Insert the new payload
        client.table("extracted_data").insert({
            "project_id": req.project_id,
            "object_id": object_id,
            "mock_cycle": mock_cycle,
            "payload": stored_payload
        }).execute()

        cache_stage_dataset(
            stage="extract",
            project_id=req.project_id,
            target_object=req.target_object,
            mock_cycle=mock_cycle,
            rows=payload_rows or [],
            tables=tables_to_save or [],
        )
        
        return {"status": "success", "message": "Extraction saved to database.", "total_rows": len(payload_rows or []), "tables": tables_to_save}
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Failed to save extraction: {str(e)}")
        raise HTTPException(status_code=500, detail=f"Failed to save extraction: {str(e)}")

@router.get("/load/{project_id}")
def load_saved_extraction(
    project_id: str,
    target_object: Optional[str] = None,
    mock_cycle: Optional[str] = "mock-0",
    page: Optional[int] = None,
    page_size: int = 15,
    key_filter: str = "",
    columns: Optional[str] = None,
    key_columns: Optional[str] = None,
):
    try:
        client = supabase_service.get_client()
        bundle = load_stage_dataset(
            client,
            stage="extract",
            project_id=project_id,
            target_object=target_object,
            mock_cycle=mock_cycle or "mock-0",
            prefer_cache=True,
        )
        rows = bundle.get("rows", [])
        tables = bundle.get("tables", [])
        if not rows and not tables:
            return {"status": "not_found", "data": [], "tables": [], "total_rows": 0}

        if page is not None:
            paged = paginate_rows(
                rows,
                page=page,
                page_size=page_size,
                key_filter=key_filter,
                key_columns=parse_csv_param(key_columns),
                columns=parse_csv_param(columns),
            )
            return {
                "status": "success",
                "data": paged["rows"],
                "tables": tables,
                "total_rows": paged["total_rows"],
                "unfiltered_total": paged["unfiltered_total"],
                "page": paged["page"],
                "page_size": paged["page_size"],
                "total_pages": paged["total_pages"],
            }

        return {
            "status": "success",
            "data": rows,
            "tables": tables,
            "total_rows": len(rows),
        }
    except Exception as e:
        logger.error(f"Failed to load extraction: {str(e)}")
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/rows")
def get_extract_rows_page(
    project_id: str,
    target_object: Optional[str] = None,
    mock_cycle: Optional[str] = "mock-0",
    stage: str = "extract",
    source_id: str = "",
    page: int = 1,
    page_size: int = 15,
    key_filter: str = "",
    columns: Optional[str] = None,
    key_columns: Optional[str] = None,
):
    try:
        client = supabase_service.get_client()
        bundle = load_stage_dataset(
            client,
            stage=stage,
            project_id=project_id,
            target_object=target_object,
            mock_cycle=mock_cycle or "mock-0",
            prefer_cache=True,
            extra=source_id,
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
    except Exception as e:
        logger.error(f"Failed to paginate extraction rows: {str(e)}")
        raise HTTPException(status_code=500, detail=str(e))


_INSPECTOR_FIELD_MAP = {
    "record key": "key_value",
    "record_key": "key_value",
    "key_value": "key_value",
    "key": "key_value",
    "key field": "key_field",
    "key_field": "key_field",
    "offending value": "value",
    "offending_value": "value",
    "value": "value",
    "defect reason": "issue",
    "defect_reason": "issue",
    "issue": "issue",
    "issue type": "issue_type",
    "issue_type": "issue_type",
    "severity": "severity",
}


def _load_and_filter_field_failures(
    project_id: str,
    target_object: Optional[str],
    mock_cycle: str,
    source_id: str,
    field: str,
    is_mandatory: bool,
    severity: str,
    key_filter: str,
    key_columns: Optional[str],
):
    client = supabase_service.get_client()
    bundle = load_stage_dataset(
        client,
        stage="extract",
        project_id=project_id,
        target_object=target_object,
        mock_cycle=mock_cycle or "mock-0",
        prefer_cache=True,
        extra=source_id,
    )
    rows = bundle.get("rows", [])
    if not rows:
        bundle = load_stage_dataset(
            client,
            stage="source",
            project_id=project_id,
            target_object=target_object,
            mock_cycle=mock_cycle or "mock-0",
            prefer_cache=True,
            extra=source_id,
        )
        rows = bundle.get("rows", [])

    agent = ExtractAgent()
    all_failures = agent.inspect_field_failures(
        rows=rows,
        field=field,
        target_object=target_object or "CUSTOMER",
        is_mandatory=is_mandatory,
    )
    critical_count = sum(1 for f in all_failures if f.get("severity") == "CRITICAL")
    warning_count = sum(1 for f in all_failures if f.get("severity") == "WARNING")

    sev = (severity or "all").strip().lower()
    if sev == "critical":
        sev_filtered = [f for f in all_failures if f.get("severity") == "CRITICAL"]
    elif sev == "warning":
        sev_filtered = [f for f in all_failures if f.get("severity") == "WARNING"]
    else:
        sev_filtered = all_failures

    parsed_cols = parse_csv_param(key_columns)
    if parsed_cols == ["__NONE__"]:
        mapped_cols = ["__NONE__"]
    elif parsed_cols:
        mapped_cols = [_INSPECTOR_FIELD_MAP.get(c.strip().lower(), c.strip()) for c in parsed_cols]
    else:
        mapped_cols = ["key_value"]

    matched = filter_rows_by_key(sev_filtered, key_filter=key_filter, key_columns=mapped_cols)
    return matched, len(rows), len(all_failures), critical_count, warning_count


@router.get("/field-failures")
def get_extract_field_failures(
    project_id: str,
    field: str,
    target_object: Optional[str] = None,
    mock_cycle: Optional[str] = "mock-0",
    source_id: str = "",
    is_mandatory: bool = False,
    severity: str = "all",
    page: int = 1,
    page_size: int = 15,
    key_filter: str = "",
    key_columns: Optional[str] = None,
):
    try:
        matched, total_dataset_rows, all_defects_count, crit_cnt, warn_cnt = _load_and_filter_field_failures(
            project_id=project_id,
            target_object=target_object,
            mock_cycle=mock_cycle or "mock-0",
            source_id=source_id,
            field=field,
            is_mandatory=is_mandatory,
            severity=severity,
            key_filter=key_filter,
            key_columns=key_columns,
        )
        total_rows = len(matched)
        safe_size = max(1, min(int(page_size or 15), 200))
        total_pages = max(1, (total_rows + safe_size - 1) // safe_size)
        safe_page = max(1, min(int(page or 1), total_pages))
        start = (safe_page - 1) * safe_size
        return {
            "status": "success",
            "rows": matched[start:start + safe_size],
            "total_rows": total_rows,
            "all_defects_count": all_defects_count,
            "critical_count": crit_cnt,
            "warning_count": warn_cnt,
            "dataset_total_rows": total_dataset_rows,
            "page": safe_page,
            "page_size": safe_size,
            "total_pages": total_pages,
        }
    except Exception as e:
        logger.exception("Failed to inspect field failures")
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/export-field-failures-csv")
def export_extract_field_failures_csv(
    project_id: str,
    field: str,
    target_object: Optional[str] = None,
    mock_cycle: Optional[str] = "mock-0",
    source_id: str = "",
    is_mandatory: bool = False,
    severity: str = "all",
    key_filter: str = "",
    key_columns: Optional[str] = None,
    filename: str = "field_failures.csv",
):
    try:
        matched, _, _, _, _ = _load_and_filter_field_failures(
            project_id=project_id,
            target_object=target_object,
            mock_cycle=mock_cycle or "mock-0",
            source_id=source_id,
            field=field,
            is_mandatory=is_mandatory,
            severity=severity,
            key_filter=key_filter,
            key_columns=key_columns,
        )
        export_rows = [
            {
                "Key Field Name": f.get("key_field") or "Key",
                "Record Key Value": f.get("key_value") or "",
                "Defective Field Name": f.get("field") or field,
                "Offending Data Value": "(empty)" if not f.get("value") else f.get("value"),
                "Issue Type": f.get("issue_type") or "ANOMALY",
                "Issue Description": f.get("issue") or "",
                "Severity": f.get("severity") or "",
                "Recommended Remediation": f.get("remediation") or "",
            }
            for f in matched
        ]
        if not export_rows:
            raise HTTPException(status_code=404, detail="No failing records match the selected filters.")
        return stream_csv_response(export_rows, filename=filename)
    except HTTPException:
        raise
    except Exception as e:
        logger.exception("Failed to export field failures CSV")
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/export-csv")
def export_extract_csv(
    project_id: str,
    target_object: Optional[str] = None,
    mock_cycle: Optional[str] = "mock-0",
    stage: str = "extract",
    source_id: str = "",
    key_filter: str = "",
    columns: Optional[str] = None,
    key_columns: Optional[str] = None,
    filename: str = "extracted_data.csv",
):
    try:
        client = supabase_service.get_client()
        bundle = load_stage_dataset(
            client,
            stage=stage,
            project_id=project_id,
            target_object=target_object,
            mock_cycle=mock_cycle or "mock-0",
            prefer_cache=True,
            extra=source_id,
        )
        rows = bundle.get("rows", [])
        if not rows:
            raise HTTPException(status_code=404, detail="No rows available to export.")
        return stream_csv_response(
            rows,
            filename=filename,
            columns=parse_csv_param(columns),
            key_filter=key_filter,
            key_columns=parse_csv_param(key_columns),
        )
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Failed to export extract CSV: {str(e)}")
        raise HTTPException(status_code=500, detail=str(e))

class AISummaryRequest(BaseModel):
    stats: list
    score: int
    total_records: int
    target_object: str

@router.post("/ai_summary")
def generate_ai_summary(req: AISummaryRequest):
    try:
        from services.llm_orchestrator import llm_orchestrator
        import re
        
        system_prompt = "You are an expert SAP Data Migration Architect. Generate a professional summary from the exact algorithmic stats provided. Respond ONLY with valid JSON."
        user_prompt = f"""
        Algorithm Results for {req.target_object}:
        Records: {req.total_records}
        Score: {req.score}/100
        Field Analytics: {json.dumps(req.stats)}

        Based STRICTLY on the numbers provided, generate:
        {{
          "summary": "Executive summary paragraph...",
          "warnings": ["Critical warning 1", "Critical warning 2"],
          "recommendations": ["Action plan step 1", "Action plan step 2"]
        }}
        """
        
        result_str = llm_orchestrator.generate_generic(system_prompt, user_prompt)
        
        json_match = re.search(r"\{.*\}", result_str, re.DOTALL)
        if json_match:
            data = json.loads(json_match.group(0))
        else:
            data = json.loads(result_str)
            
        return {"status": "success", "aiAnalysis": data}
    except Exception as e:
        logger.error(f"Failed to generate AI summary: {str(e)}")
        raise HTTPException(status_code=500, detail=str(e))
