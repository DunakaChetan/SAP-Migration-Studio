import io
import csv
import logging
import re
from typing import Dict, List, Any, Optional, Sequence

from fastapi import APIRouter, HTTPException, UploadFile, File, Form
from fastapi.responses import Response
from pydantic import BaseModel
import pandas as pd

from services.supabase_client import supabase_service
from services.cleanser_dynamic_rules import save_rules, normalize_dynamic_rule
from services.dynamic_guardrails import validate_validation_condition_ast
from services.dataset_store import (
    cache_stage_dataset,
    extract_row_primary_key,
    get_cached,
    load_stage_dataset,
    parse_csv_param,
    resolve_object_id,
    set_cached,
    stream_csv_response,
)
from agents.validation_agent import ValidationAgent, gen_customer_rows, OBJS, RULES

logger = logging.getLogger(__name__)

router = APIRouter()

agent = ValidationAgent()

class ValidateFlowRequest(BaseModel):
    project_id: str
    target_object: str
    custom_prompts: Optional[List[str]] = None
    dynamic_rules: Optional[List[Dict[str, Any]]] = None
    selected_rules: Optional[List[str]] = None
    mock_cycle: Optional[str] = "mock-0"
    preview_limit: Optional[int] = None

class GenerateRulesRequest(BaseModel):
    prompts: List[str]
    target_object: str = "CUSTOMER"
    actual_columns: Optional[List[str]] = None

def sanitize_python_code(code: str, prompt: str) -> str:
    """
    Sanitize and ensure python_code strictly obeys the VIOLATION contract (returns True on failure).
    If LLM generated equality (==) for a "must be N" or "should be N" rule, invert to inequality (!=).
    """
    if not code:
        return "False"
    
    code = code.strip()
    prompt_lower = prompt.lower()
    import re

    # 1. Catch `len(...) == N` where prompt specifies a required length requirement (e.g. "should be 4 digits", "must be 2 digits")
    m_len_eq = re.search(r'len\(([^)]+)\)\s*==\s*(\d+)', code)
    if m_len_eq:
        num = m_len_eq.group(2)
        if any(kw in prompt_lower for kw in [f"be {num}", f"be of {num}", f"is {num}", f"equal {num}", f"{num} digit", f"{num} letter", f"{num} char", f"length {num}"]):
            code = re.sub(r'len\(([^)]+)\)\s*==\s*(\d+)', r'len(\1) != \2', code)

    # 2. Catch `row.get(...) == 'VAL'` where prompt requires value equality (e.g. "should be USD")
    m_val_eq = re.search(r'row\.get\(([^)]+)\)\s*==\s*([\'"][^\'"]+[\'"])', code)
    if m_val_eq and not any(kw in prompt_lower for kw in ["not ", "never", "no ", "invalid"]):
        val_str = m_val_eq.group(2).strip("'\"")
        if val_str.lower() in prompt_lower:
            code = re.sub(r'row\.get\(([^)]+)\)\s*==\s*', r'row.get(\1) != ', code)

    return code

@router.get("/validate/health")
def health():
    return {"status": "ok", "service": "validate", "objects": list(OBJS.keys()), "rules": [r["id"] for r in RULES]}

@router.post("/validate/generate-rules")
def generate_dynamic_rules(req: GenerateRulesRequest):
    """
    Generate executable Python validation rule expressions from natural language rule prompts.
    Triggers LLM ONCE for all requested rule prompts in batch.
    """
    if not req.prompts:
        raise HTTPException(400, "No rule prompts provided")

    fields_list = OBJS.get(req.target_object.upper(), [])
    fields_desc = ", ".join([f"{f['n']} ({f['l']})" for f in fields_list])

    actual_cols_desc = ""
    if req.actual_columns:
        actual_cols_desc = f"\nACTUAL DATASET COLUMNS PRESENT IN TABLE: {req.actual_columns}"

    system_prompt = f"""You are an Expert Data Quality Engineer for SAP S/4HANA target object: {req.target_object}.
Available SAP Table Fields for this object: {fields_desc}.{actual_cols_desc}

YOUR MANDATE:
Convert EACH natural language custom business rule prompt into a single-line Python boolean condition `python_code`.

CRITICAL INSTRUCTIONS FOR `python_code`:
1. VIOLATION CONTRACT: `python_code` MUST evaluate to `True` when a row VIOLATES (FAILS) the rule. It MUST evaluate to `False` when the row IS VALID (PASSES).
2. POSITIVE/NEGATIVE PHRASING & LENGTH CONSTRAINTS:
   When user prompt states what a field "should be" or "must be" (e.g., "Country iso should be of 2 letters, not 4 digits", "Currency iso should be 4 digits", "Postal code must be 5 digits"):
   - Identify the VALID REQUIREMENT (e.g. valid length is 2, or valid length is 4).
   - Invert it in `python_code` so ANY non-compliant value evaluates to `True` (Violation)!
   - "should be 2 letters / digits" -> `len(str(row.get('LAND1', '')).strip()) != 2`
   - "should be 4 digits" -> `len(str(row.get('WAERS', '')).strip()) != 4`
   - "must be 5 digits" -> `len(str(row.get('PSTLZ', '')).strip()) != 5`
   - "must not be empty" -> `not str(row.get('SMTP_ADDR', '')).strip()`
3. COUNTRY ISO MAPPING:
   Country values in table are stored as 2-letter ISO codes (e.g., 'IN' for India, 'US' for USA/United States, 'DE' for Germany, 'GB' for UK, 'CA' for Canada, 'FR' for France, 'AU' for Australia).
   When user prompt mentions a country by name or code:
   - "when country is India" -> `str(row.get('LAND1', '')).strip().upper() in ['IN', 'INDIA']`
   - "when country is US" or "when country is USA" -> `str(row.get('LAND1', '')).strip().upper() in ['US', 'USA', 'UNITED STATES']`
4. CONDITIONAL CONSTRAINTS COMBINATION:
   Combine condition and violation with AND:
   e.g., "Postal code must be 2 digits when country is india":
   `str(row.get('LAND1', '')).strip().upper() in ['IN', 'INDIA'] and len(str(row.get('PSTLZ', '')).strip()) != 2`
5. DYNAMIC FIELD LOOKUP CONTRACT:
   If `ACTUAL DATASET COLUMNS PRESENT IN TABLE` is provided, ALWAYS match the user prompt concept to the EXACT column header present in that list!
   Examples based on actual table columns:
   - "country" -> use 'COUNTRY' (or 'LAND1')
   - "postal code" / "zip" -> use 'POST_CODE1' (or 'PSTLZ')
   - "phone" / "telephone" -> use 'TELNR_LONG' (or 'TELF1')
   - "email" -> use 'SMTP_ADDR'
   - "city" -> use 'CITY2' (or 'ORT01')
   - "state" / "region" -> use 'UF' (or 'REGIO')
   - "street" / "address" -> use 'STREET' (or 'STRAS')
   - "customer" / "bp" -> use 'BPEXT' or 'KUNNR'
   Set the `field` property of the JSON rule object to the exact column name present in the table (e.g. "COUNTRY", "POST_CODE1", "TELNR_LONG", "CITY2", "UF", "STREET", "SMTP_ADDR", "BPEXT", etc.).

Output MUST be a JSON object with key "rules" containing a list of rule objects:
{{
  "rules": [
    {{
      "id": "DYNAMIC_1",
      "label": "Short Title",
      "description": "Natural language rule description",
      "field": "Exact Table Column Header Name or GENERAL",
      "python_code": "Single line Python condition returning True on rule violation",
      "error_message": "Human readable error message describing the violation",
      "severity": "ERROR",
      "is_ambiguous": false,
      "clarification": "Optional warning text if prompt is vague, negative-only, or missing target format"
    }}
  ]
}}"""

    user_prompt = f"Target SAP Object: {req.target_object}\nPrompts to compile:\n"
    for i, p in enumerate(req.prompts, 1):
        user_prompt += f"{i}. {p}\n"

    try:
        from services.llm_orchestrator import llm_orchestrator
        res = llm_orchestrator.execute_json_prompt(system_prompt, user_prompt)
        rules = res.get("rules", []) if isinstance(res, dict) else (res if isinstance(res, list) else [])
        
        # Ensure rules have unique IDs, severities, and sanitized python_code
        cleaned_rules = []
        for idx, r in enumerate(rules, 1):
            prompt_str = req.prompts[min(idx - 1, len(req.prompts) - 1)]
            raw_code = r.get("python_code") or "False"
            sanitized_code = sanitize_python_code(raw_code, prompt_str)
            is_ambiguous = bool(r.get("is_ambiguous", False))
            clarification = r.get("clarification") or ""

            # AST Security Sandbox Guardrail
            is_valid_ast, ast_reason = validate_validation_condition_ast(sanitized_code)
            if not is_valid_ast:
                logger.warning(f"Validation dynamic rule {r.get('id')} rejected by AST guardrail: {ast_reason}")
                sanitized_code = "False"
                clarification = f"{clarification} [AST Guardrail: {ast_reason}]".strip()
                is_ambiguous = True
            
            cleaned_rules.append({
                "id": r.get("id") or f"DYNAMIC_RULE_{idx}",
                "prompt": prompt_str,
                "label": r.get("label") or f"Custom Rule {idx}",
                "description": r.get("description") or prompt_str,
                "field": r.get("field") or "GENERAL",
                "python_code": sanitized_code,
                "error_message": r.get("error_message") or r.get("label") or "Custom rule violation",
                "severity": "WARN" if is_ambiguous else ((r.get("severity") or "ERROR").upper()),
                "is_ambiguous": is_ambiguous,
                "clarification": clarification,
                "enabled": True
            })
        return {"rules": cleaned_rules}
    except Exception as e:
        logger.exception("Failed to generate dynamic rules via LLM")
        raise HTTPException(500, f"Failed to generate dynamic rules: {str(e)}")

def _strip_validated_rows(validated: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Strip embedded full `row` dict from each validation result to cut payload & RAM size."""
    slim: List[Dict[str, Any]] = []
    for v in validated:
        if not isinstance(v, dict):
            continue
        slim.append({
            "idx": v.get("idx"),
            "primary_key": v.get("primary_key", ""),
            "errs": v.get("errs", []),
            "warns": v.get("warns", []),
            "st": v.get("st", "PASS"),
        })
    return slim


def _build_error_report(
    slim_validated: List[Dict[str, Any]],
    report_meta: List[Dict[str, Any]],
) -> List[Dict[str, Any]]:
    """Build flat Cleanser-compatible error/warning issue list from validation results."""
    std_rules = {
        "REQUIRED_FIELDS", "FIELD_LENGTH", "COUNTRY_ISO",
        "CURRENCY_ISO", "NUMERIC_ID", "EMAIL_FORMAT", "DATE_FORMAT",
    }
    fail_val_map: Dict[tuple, str] = {}
    for rm in report_meta or []:
        r_key = str(rm.get("rule") or "")
        for f_item in rm.get("failures", []) or []:
            fail_val_map[(r_key, f_item.get("idx"), f_item.get("field"))] = str(f_item.get("value") or "")

    error_report: List[Dict[str, Any]] = []
    for v in slim_validated:
        pk_val = str(v.get("primary_key") or "")
        row_num = int(v.get("idx") or 0) + 1
        for iss in (v.get("errs") or []) + (v.get("warns") or []):
            r_code = str(iss.get("rule") or "")
            is_dyn = r_code.startswith("DYNAMIC_") or (r_code not in std_rules)
            inv_val = fail_val_map.get((r_code, v.get("idx"), iss.get("f")), "")
            error_report.append({
                "rule_code": r_code,
                "rule_type": "Dynamic AI Rule" if is_dyn else "Standard SAP Rule",
                "row_number": row_num,
                "primary_key_value": pk_val,
                "field_name": iss.get("f"),
                "severity": iss.get("sev"),
                "reason": iss.get("m"),
                "invalid_value": inv_val,
            })
    return error_report


def _filter_validated_items(
    validated: List[Dict[str, Any]],
    status_filter: str = "ALL",
    key_filter: str = "",
    rule_filter: str = "",
    key_columns: Optional[Sequence[str]] = None,
) -> List[Dict[str, Any]]:
    st_f = (status_filter or "ALL").strip().upper()
    rule_f = (rule_filter or "").strip().upper()
    raw_q = (key_filter or "").strip().lower()
    tokens = [t.strip() for t in re.split(r"[\s,;]+", raw_q) if t.strip()] if raw_q else []

    explicit_cols = [c.strip().lower() for c in (key_columns or []) if c and c.strip()] if key_columns is not None else None
    if tokens and explicit_cols is not None and (len(explicit_cols) == 0 or explicit_cols == ["__none__"]):
        return []

    # Default to Primary Key search ONLY (never row index)
    if not explicit_cols:
        check_pk, check_field, check_rule, check_msg, check_status = True, False, False, False, False
    else:
        col_set = set(explicit_cols)
        check_pk = bool(col_set & {"primary key", "primary_key", "key", "kunnr", "lifnr", "matnr", "bpext", "partner", "customer_number", "vendor_number", "material_number"})
        check_field = bool(col_set & {"field", "fields", "column"})
        check_rule = bool(col_set & {"rule", "rules", "rule_code"})
        check_msg = bool(col_set & {"message", "reason", "issue", "details"})
        check_status = bool(col_set & {"status", "st", "severity"})

    tok_set = set(tokens) if len(tokens) > 25 else None
    out: List[Dict[str, Any]] = []
    for v in validated:
        if st_f != "ALL" and str(v.get("st", "")).upper() != st_f:
            continue
        if rule_f:
            all_issues = (v.get("errs") or []) + (v.get("warns") or [])
            if not any(str(iss.get("rule", "")).upper() == rule_f for iss in all_issues):
                continue
        if tokens:
            candidates: List[str] = []
            if check_pk:
                candidates.append(str(v.get("primary_key", "")).lower())
            if check_status:
                candidates.append(str(v.get("st", "")).lower())
            if check_field or check_rule or check_msg:
                for iss in (v.get("errs") or []) + (v.get("warns") or []):
                    if check_field:
                        candidates.append(str(iss.get("f", "")).lower())
                    if check_rule:
                        candidates.append(str(iss.get("rule", "")).lower())
                    if check_msg:
                        candidates.append(str(iss.get("m", "")).lower())
            if tok_set is not None:
                if not any(c and c.strip() in tok_set for c in candidates):
                    continue
            else:
                if not any(tok in c for c in candidates if c for tok in tokens):
                    continue
        out.append(v)
    return out


@router.post("/validate/flow")
def validate_flow(req: ValidateFlowRequest):
    try:
        client = supabase_service.get_client()
        mock_cycle = req.mock_cycle or "mock-0"

        # Fetch Harmonized Data (cache-first, fallback to DB)
        harmonized_bundle = load_stage_dataset(
            client,
            stage="harmonize",
            project_id=req.project_id,
            target_object=req.target_object,
            mock_cycle=mock_cycle,
            prefer_cache=True,
        )
        harmonized_payload = harmonized_bundle.get("rows", [])
        if not harmonized_payload:
            raise HTTPException(400, "No harmonized data found for this project and object in the database.")

        # Compile custom AI rule prompts if provided
        dynamic_rules = list(req.dynamic_rules) if req.dynamic_rules else []
        if req.custom_prompts:
            actual_cols = list(harmonized_payload[0].keys()) if harmonized_payload and isinstance(harmonized_payload[0], dict) else None
            gen_res = generate_dynamic_rules(GenerateRulesRequest(prompts=req.custom_prompts, target_object=req.target_object, actual_columns=actual_cols))
            compiled = gen_res.get("rules", [])
            dynamic_rules.extend(compiled)

        normalized_rules = [
            normalize_dynamic_rule(r, project_id=req.project_id, target_object=req.target_object)
            for r in dynamic_rules
        ]

        logger.debug("validate_flow selected_rules=%s", req.selected_rules)
        result = agent.run_validation(req.target_object.upper(), harmonized_payload, dynamic_rules, req.selected_rules)

        full_validated = result.get("validated", [])
        slim_validated = _strip_validated_rows(full_validated)
        error_report = _build_error_report(slim_validated, result.get("report", []))

        # Cache row-level validation results separately from flat error_report (used by Cleanser)
        cache_stage_dataset(
            stage="validate_rows",
            project_id=req.project_id,
            target_object=req.target_object,
            mock_cycle=mock_cycle,
            rows=slim_validated,
            meta={
                "report": result.get("report", []),
                "stats": result.get("stats", {}),
                "dynamic_rules": normalized_rules,
                "applied_standard_rules": result.get("applied_standard_rules", []),
            },
        )
        cache_stage_dataset(
            stage="validate",
            project_id=req.project_id,
            target_object=req.target_object,
            mock_cycle=mock_cycle,
            rows=error_report,
        )
        set_cached(f"validate_source|{req.project_id}|{req.target_object.upper()}|{mock_cycle}", harmonized_payload)

        out_validated = (
            slim_validated[:req.preview_limit]
            if (req.preview_limit and req.preview_limit > 0)
            else slim_validated
        )

        return {
            "validated": out_validated,
            "total_rows": len(slim_validated),
            "report": result.get("report", []),
            "stats": result.get("stats", {}),
            "applied_standard_rules": result.get("applied_standard_rules", []),
            "dynamic_rules": normalized_rules,
            "selected_rules_received": req.selected_rules,
        }

    except HTTPException:
        raise
    except Exception as e:
        logger.exception("Validation flow failed")
        raise HTTPException(500, f"Validation flow failed: {str(e)}")

@router.post("/validate/upload-csv")
async def validate_upload(
    obj: str = Form(...),
    file: UploadFile = File(...),
    custom_prompts_json: Optional[str] = Form(None),
    dynamic_rules_json: Optional[str] = Form(None),
    selected_rules_json: Optional[str] = Form(None),
    project_id: Optional[str] = Form(None),
    mock_cycle: Optional[str] = Form("mock-0"),
    preview_limit: Optional[int] = Form(None),
):
    if not file.filename or not file.filename.lower().endswith(".csv"):
        raise HTTPException(status_code=400, detail="Only .csv files are supported.")

    content = await file.read()
    try:
        df = pd.read_csv(io.BytesIO(content), dtype=str, keep_default_na=False)
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"Failed to parse CSV: {e}")

    rows = df.to_dict(orient="records")
    if not rows:
        raise HTTPException(status_code=400, detail="CSV file is empty.")

    import json
    dynamic_rules = json.loads(dynamic_rules_json) if dynamic_rules_json else []
    custom_prompts = json.loads(custom_prompts_json) if custom_prompts_json else []
    selected_rules = json.loads(selected_rules_json) if selected_rules_json is not None else None

    if custom_prompts:
        actual_cols = list(rows[0].keys()) if rows and isinstance(rows[0], dict) else None
        gen_res = generate_dynamic_rules(GenerateRulesRequest(prompts=custom_prompts, target_object=obj, actual_columns=actual_cols))
        compiled = gen_res.get("rules", [])
        dynamic_rules.extend(compiled)

    logger.debug("validate_upload selected_rules=%s", selected_rules)
    result = agent.run_validation(obj, rows, dynamic_rules, selected_rules)
    slim_validated = _strip_validated_rows(result.get("validated", []))

    mc = mock_cycle or "mock-0"
    if project_id:
        error_report = _build_error_report(slim_validated, result.get("report", []))
        cache_stage_dataset(
            stage="validate_rows",
            project_id=project_id,
            target_object=obj,
            mock_cycle=mc,
            rows=slim_validated,
            meta={
                "report": result.get("report", []),
                "stats": result.get("stats", {}),
                "dynamic_rules": dynamic_rules,
                "applied_standard_rules": result.get("applied_standard_rules", []),
            },
        )
        cache_stage_dataset(
            stage="validate",
            project_id=project_id,
            target_object=obj,
            mock_cycle=mc,
            rows=error_report,
        )
        set_cached(f"validate_source|{project_id}|{obj.upper()}|{mc}", rows)

    out_validated = slim_validated[:preview_limit] if (preview_limit and preview_limit > 0) else slim_validated

    return {
        "validated": out_validated,
        "total_rows": len(slim_validated),
        "report": result.get("report", []),
        "stats": result.get("stats", {}),
        "applied_standard_rules": result.get("applied_standard_rules", []),
        "dynamic_rules": dynamic_rules,
        "selected_rules_received": selected_rules,
        "headers": list(df.columns),
        "filename": file.filename,
    }


@router.get("/validate/rows")
def get_validate_rows_page(
    project_id: str,
    target_object: str = "CUSTOMER",
    mock_cycle: Optional[str] = "mock-0",
    page: int = 1,
    page_size: int = 15,
    status_filter: str = "ALL",
    key_filter: str = "",
    rule_filter: str = "",
    key_columns: Optional[str] = None,
):
    try:
        client = supabase_service.get_client()
        bundle = load_stage_dataset(
            client,
            stage="validate_rows",
            project_id=project_id,
            target_object=target_object,
            mock_cycle=mock_cycle or "mock-0",
            prefer_cache=True,
        )
        all_items = bundle.get("rows", [])
        filtered = _filter_validated_items(
            all_items,
            status_filter=status_filter,
            key_filter=key_filter,
            rule_filter=rule_filter,
            key_columns=parse_csv_param(key_columns),
        )
        total_rows = len(filtered)
        safe_size = max(1, min(int(page_size or 15), 200))
        total_pages = max(1, (total_rows + safe_size - 1) // safe_size)
        safe_page = max(1, min(int(page or 1), total_pages))
        start = (safe_page - 1) * safe_size
        return {
            "status": "success",
            "rows": filtered[start:start + safe_size],
            "total_rows": total_rows,
            "unfiltered_total": len(all_items),
            "page": safe_page,
            "page_size": safe_size,
            "total_pages": total_pages,
        }
    except Exception as e:
        logger.exception("Failed to paginate validation rows")
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/validate/export-errors-csv")
def export_validation_errors_csv(
    project_id: str,
    target_object: str = "CUSTOMER",
    mock_cycle: Optional[str] = "mock-0",
    status_filter: str = "ALL",
    key_filter: str = "",
    rule_filter: str = "",
    key_columns: Optional[str] = None,
    filename: str = "validation_results.csv",
):
    try:
        client = supabase_service.get_client()
        mc = mock_cycle or "mock-0"
        bundle = load_stage_dataset(
            client,
            stage="validate_rows",
            project_id=project_id,
            target_object=target_object,
            mock_cycle=mc,
            prefer_cache=True,
        )
        all_items = bundle.get("rows", [])
        filtered = _filter_validated_items(
            all_items,
            status_filter=status_filter,
            key_filter=key_filter,
            rule_filter=rule_filter,
            key_columns=parse_csv_param(key_columns),
        )
        source_rows = get_cached(f"validate_source|{project_id}|{target_object.upper()}|{mc}") or []
        export_rows: List[Dict[str, Any]] = []
        for v in filtered:
            idx = int(v.get("idx") or 0)
            src = source_rows[idx] if 0 <= idx < len(source_rows) and isinstance(source_rows[idx], dict) else {}
            pk_val = str(v.get("primary_key") or "").strip()
            if not pk_val and src:
                _, pk_val = extract_row_primary_key(src, target_object)
            err_str = "; ".join(f"[{e.get('f')}] {e.get('m')}" for e in (v.get("errs") or []))
            warn_str = "; ".join(f"[{w.get('f')}] {w.get('m')}" for w in (v.get("warns") or []))
            row_out = {
                "Primary_Key": pk_val,
                "Status": v.get("st", ""),
                "Errors": err_str,
                "Warnings": warn_str,
            }
            for k, val in src.items():
                if k not in row_out:
                    row_out[k] = val
            export_rows.append(row_out)

        if not export_rows:
            raise HTTPException(status_code=404, detail="No matching validation rows to export.")
        return stream_csv_response(export_rows, filename=filename)
    except HTTPException:
        raise
    except Exception as e:
        logger.exception("Failed to export validation CSV")
        raise HTTPException(status_code=500, detail=str(e))

def _rows_to_csv(rows: List[Dict[str, str]], cols: List[str]) -> str:
    buf = io.StringIO()
    writer = csv.DictWriter(buf, fieldnames=cols, extrasaction="ignore")
    writer.writeheader()
    for r in rows:
        writer.writerow(r)
    return buf.getvalue()

@router.get("/validate/sample-csv")
def sample_csv(obj: str = "CUSTOMER", count: int = 200):
    if obj != "CUSTOMER":
        raise HTTPException(status_code=400, detail="Sample generation currently only supports obj=CUSTOMER.")
    if count < 1 or count > 5000:
        raise HTTPException(status_code=400, detail="count must be between 1 and 5000.")

    rows = gen_customer_rows(count)
    cols = [f["n"] for f in OBJS["CUSTOMER"]]
    csv_text = _rows_to_csv(rows, cols)
    filename = f"sample_customer_{count}_with_errors.csv"

    return Response(
        content=csv_text,
        media_type="text/csv",
        headers={"Content-Disposition": f"attachment; filename={filename}"},
    )

class SaveValidationRequest(BaseModel):
    project_id: str
    target_object: str
    payload: Optional[list] = None
    dynamic_rules: Optional[List[Dict[str, Any]]] = None
    mock_cycle: Optional[str] = "mock-0"

@router.post("/validate/save")
def save_validation(req: SaveValidationRequest):
    try:
        client = supabase_service.get_client()
        object_id = resolve_object_id(client, req.target_object)
        if not object_id:
            raise HTTPException(status_code=400, detail=f"SAP object '{req.target_object}' not found.")
        mock_cycle = req.mock_cycle or "mock-0"

        payload_to_save = req.payload
        if not payload_to_save:
            cached = load_stage_dataset(
                client,
                stage="validate_rows",
                project_id=req.project_id,
                target_object=req.target_object,
                mock_cycle=mock_cycle,
                prefer_cache=True,
            )
            slim_validated = cached.get("rows", [])
            if slim_validated and isinstance(slim_validated[0], dict) and ("errs" in slim_validated[0] or "warns" in slim_validated[0]):
                report_meta = cached.get("meta", {}).get("report", [])
                payload_to_save = _build_error_report(slim_validated, report_meta)
            else:
                cached_flat = load_stage_dataset(
                    client,
                    stage="validate",
                    project_id=req.project_id,
                    target_object=req.target_object,
                    mock_cycle=mock_cycle,
                    prefer_cache=True,
                )
                payload_to_save = cached_flat.get("rows", [])

        # Delete old validation if any
        client.table("validation_report") \
            .delete() \
            .eq("project_id", req.project_id) \
            .eq("object_id", object_id) \
            .eq("mock_cycle", mock_cycle) \
            .execute()
            
        # Insert the new validation payload (flat Cleanser-compatible issue list)
        client.table("validation_report").insert({
            "project_id": req.project_id,
            "object_id": object_id,
            "mock_cycle": mock_cycle,
            "payload": payload_to_save or []
        }).execute()

        cache_stage_dataset(
            stage="validate",
            project_id=req.project_id,
            target_object=req.target_object,
            mock_cycle=mock_cycle,
            rows=payload_to_save or [],
        )

        # Save dynamic rules to database if provided (scoped strictly to source='validate')
        if req.dynamic_rules is not None:
            client.table("dynamic_rules") \
                .delete() \
                .eq("project_id", req.project_id) \
                .eq("object_id", object_id) \
                .eq("source", "validate") \
                .eq("mock_cycle", mock_cycle) \
                .execute()

            if req.dynamic_rules:
                client.table("dynamic_rules").insert({
                    "project_id": req.project_id,
                    "object_id": object_id,
                    "source": "validate",
                    "mock_cycle": mock_cycle,
                    "payload": req.dynamic_rules
                }).execute()
        
        return {"status": "success", "message": "Validation and dynamic rules saved to database."}
    except Exception as e:
        logger.error(f"Failed to save validation: {str(e)}")
        raise HTTPException(status_code=500, detail=f"Failed to save validation: {str(e)}")


class SaveDynamicRulesRequest(BaseModel):
    project_id: str
    target_object: str
    rules: Optional[List[Dict[str, Any]]] = None
    source: str = "validate"
    mock_cycle: Optional[str] = "mock-0"


@router.post("/validate/rules/save")
def save_dynamic_rules(req: SaveDynamicRulesRequest):
    try:
        client = supabase_service.get_client()
        # Resolve target_object name to object_id
        res_obj = client.table("sap_objects").select("id").ilike("name", req.target_object).execute()
        if not res_obj.data:
            clean_name = "Customer" if "CUSTOMER" in req.target_object.upper() else ("Vendor" if "VENDOR" in req.target_object.upper() else "Material")
            res_obj = client.table("sap_objects").select("id").ilike("name", clean_name).execute()
            if not res_obj.data:
                raise HTTPException(status_code=400, detail=f"SAP object '{req.target_object}' not found.")
        object_id = res_obj.data[0]["id"]
        source_name = req.source or "validate"
        mock_cycle = req.mock_cycle or "mock-0"
        rules_payload = req.rules or []

        # Remove previous dynamic rules for this project/object, specific source, and mock_cycle
        client.table("dynamic_rules") \
            .delete() \
            .eq("project_id", req.project_id) \
            .eq("object_id", object_id) \
            .eq("source", source_name) \
            .eq("mock_cycle", mock_cycle) \
            .execute()

        if rules_payload:
            client.table("dynamic_rules").insert({
                "project_id": req.project_id,
                "object_id": object_id,
                "source": source_name,
                "mock_cycle": mock_cycle,
                "payload": rules_payload
            }).execute()

        return {"status": "success", "message": f"Dynamic rules for '{source_name}' saved to database."}
    except Exception as e:
        logger.exception("Failed to save dynamic rules")
        raise HTTPException(status_code=500, detail=f"Failed to save dynamic rules: {str(e)}")


@router.get("/validate/rules")
def get_dynamic_rules(project_id: str, target_object: str, source: Optional[str] = "validate", mock_cycle: Optional[str] = "mock-0"):
    try:
        client = supabase_service.get_client()
        res_obj = client.table("sap_objects").select("id").ilike("name", target_object).execute()
        if not res_obj.data:
            clean_name = "Customer" if "CUSTOMER" in target_object.upper() else ("Vendor" if "VENDOR" in target_object.upper() else "Material")
            res_obj = client.table("sap_objects").select("id").ilike("name", clean_name).execute()
            if not res_obj.data:
                return {"rules": []}
        object_id = res_obj.data[0]["id"]

        query = client.table("dynamic_rules").select("payload, source").eq("project_id", project_id).eq("object_id", object_id)
        if mock_cycle:
            query = query.eq("mock_cycle", mock_cycle)
        if source and source != "all":
            query = query.eq("source", source)

        res = query.execute()
        if not res.data:
            return {"rules": []}

        if source and source != "all":
            payload = res.data[0].get("payload", [])
            return {"rules": payload if isinstance(payload, list) else []}

        all_rules = []
        for row in res.data:
            p = row.get("payload", [])
            if isinstance(p, list):
                all_rules.extend(p)
            elif isinstance(p, dict):
                all_rules.append(p)
        return {"rules": all_rules}
    except Exception as e:
        logger.exception("Failed to fetch dynamic rules")
        raise HTTPException(status_code=500, detail=f"Failed to fetch dynamic rules: {str(e)}")
