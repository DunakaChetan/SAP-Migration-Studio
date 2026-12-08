"""FastAPI router for SAP S/4HANA Migration Cockpit (DMC) Export."""

import json
import logging
from datetime import date
from io import BytesIO
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, File, Form, HTTPException, UploadFile
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from services.dataset_store import parse_csv_param
from services.dmc_export_service import (
    generate_dmc_xlsx_bytes,
    generate_dmc_xml_bytes,
    get_dmc_sheet_rows,
    prepare_dmc_preview,
)

logger = logging.getLogger(__name__)
router = APIRouter()


class DMCPrepareRequest(BaseModel):
    project_id: Optional[str] = None
    target_object: str
    mock_cycle: Optional[str] = "mock-0"
    rows: Optional[List[Dict[str, Any]]] = None
    mappings: Optional[List[Dict[str, Any]]] = None
    preview_limit: Optional[int] = 15


def _parse_json_list(raw: Optional[str]) -> Optional[List[Dict[str, Any]]]:
    if not raw or not raw.strip() or raw.strip() == "null":
        return None
    try:
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, list) else None
    except Exception:
        return None


@router.post("/prepare")
async def prepare_dmc(req: DMCPrepareRequest):
    """Prepare multi-sheet SAP DMC preview and Cockpit readiness checks."""
    try:
        return prepare_dmc_preview(
            project_id=req.project_id,
            target_object=req.target_object,
            mock_cycle=req.mock_cycle,
            rows_override=req.rows,
            mappings_override=req.mappings,
            preview_limit=req.preview_limit,
        )
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except Exception as exc:
        logger.exception("Failed to prepare DMC export")
        raise HTTPException(status_code=500, detail=f"Failed to prepare DMC export: {exc}")


@router.get("/sheet-rows")
def get_sheet_rows(
    project_id: str,
    target_object: str,
    sheet_name: str,
    mock_cycle: Optional[str] = "mock-0",
    page: int = 1,
    page_size: int = 15,
    key_filter: str = "",
    key_columns: Optional[str] = None,
):
    """Paginate rows of a single DMC migration sheet without transferring all sheets."""
    try:
        return get_dmc_sheet_rows(
            project_id=project_id,
            target_object=target_object,
            sheet_name=sheet_name,
            mock_cycle=mock_cycle,
            page=page,
            page_size=page_size,
            key_filter=key_filter,
            key_columns=parse_csv_param(key_columns),
        )
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except Exception as exc:
        logger.exception("Failed to paginate DMC sheet rows")
        raise HTTPException(status_code=500, detail=f"Failed to load sheet rows: {exc}")


@router.post("/export-xlsx")
async def export_dmc_xlsx(
    project_id: Optional[str] = Form(None),
    target_object: str = Form(...),
    mock_cycle: Optional[str] = Form("mock-0"),
    rows: Optional[str] = Form(None),
    mappings: Optional[str] = Form(None),
    template_file: Optional[UploadFile] = File(None),
):
    """Generate and stream SAP DMC .xlsx workbook with only final output fields & data."""
    try:
        tpl_bytes = await template_file.read() if template_file else None
        tpl_name = template_file.filename if template_file else None
        file_bytes, base_name = generate_dmc_xlsx_bytes(
            project_id=project_id,
            target_object=target_object,
            mock_cycle=mock_cycle,
            rows_override=_parse_json_list(rows),
            mappings_override=_parse_json_list(mappings),
            template_bytes=tpl_bytes,
            template_filename=tpl_name,
        )
        stem = base_name.rsplit(".", 1)[0]
        filename = f"{stem}_{date.today().isoformat()}.xlsx"
        return StreamingResponse(
            BytesIO(file_bytes),
            media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            headers={"Content-Disposition": f'attachment; filename="{filename}"'},
        )
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except Exception as exc:
        logger.exception("Failed to export DMC XLSX")
        raise HTTPException(status_code=500, detail=f"Failed to export DMC XLSX: {exc}")


@router.post("/export-xml")
async def export_dmc_xml(
    project_id: Optional[str] = Form(None),
    target_object: str = Form(...),
    mock_cycle: Optional[str] = Form("mock-0"),
    rows: Optional[str] = Form(None),
    mappings: Optional[str] = Form(None),
    template_file: Optional[UploadFile] = File(None),
):
    """Generate and stream SAP DMC SpreadsheetML 2003 .xml file."""
    try:
        tpl_bytes = await template_file.read() if template_file else None
        tpl_name = template_file.filename if template_file else None
        file_bytes, base_name = generate_dmc_xml_bytes(
            project_id=project_id,
            target_object=target_object,
            mock_cycle=mock_cycle,
            rows_override=_parse_json_list(rows),
            mappings_override=_parse_json_list(mappings),
            template_bytes=tpl_bytes,
            template_filename=tpl_name,
        )
        stem = base_name.rsplit(".", 1)[0]
        filename = f"{stem}_{date.today().isoformat()}.xml"
        return StreamingResponse(
            BytesIO(file_bytes),
            media_type="application/xml",
            headers={"Content-Disposition": f'attachment; filename="{filename}"'},
        )
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except Exception as exc:
        logger.exception("Failed to export DMC XML")
        raise HTTPException(status_code=500, detail=f"Failed to export DMC XML: {exc}")
