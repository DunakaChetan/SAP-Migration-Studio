import json
import logging
import requests
import pandas as pd
from services.dataset_store import deduplicate_dataset_columns, extract_row_primary_key
from services.llm_orchestrator import llm_orchestrator
import urllib3

urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)

logger = logging.getLogger(__name__)

class ExtractAgent:
    def perform_extraction(self, base_url, client, username, password, target_object, mappings):
        # 1. Build dynamic $select OData query
        source_fields = set()
        for m in mappings:
            if m.get('src'):
                parts = m['src'].split('.')
                field = parts[-1] if len(parts) > 1 else m['src']
                source_fields.add(field)

        if not source_fields:
            raise ValueError("No valid source fields found in mapping.")

        select_query = ",".join(source_fields)
        
        base_url = base_url.rstrip('/')
        if target_object in ['CUSTOMER', 'VENDOR', 'Customer', 'Vendor']:
            api_path = f"/sap/opu/odata/sap/API_BUSINESS_PARTNER/A_BusinessPartner?$select={select_query}"
        elif target_object in ['MATERIAL', 'Material']:
            api_path = f"/sap/opu/odata/sap/API_PRODUCT_SRV/A_Product?$select={select_query}"
        else:
            raise ValueError(f"Unsupported target object: {target_object}")

        fetch_url = f"{base_url}{api_path}"
        if client:
            fetch_url += f"&sap-client={client}"

        # 2. Fetch Live Data
        session = requests.Session()
        session.trust_env = False
        
        print(f"Executing extraction: {fetch_url}")
        res = session.get(
            fetch_url,
            auth=(username, password),
            headers={"Accept": "application/json"},
            timeout=30,
            verify=False
        )

        if res.status_code != 200:
            raise Exception(f"Failed to fetch data from SAP: {res.status_code} {res.text[:200]}")

        data = res.json()
        results = []
        if isinstance(data, dict):
            if "d" in data:
                d_val = data["d"]
                if isinstance(d_val, dict) and "results" in d_val:
                    results = d_val["results"]
                elif isinstance(d_val, list):
                    results = d_val
            elif "value" in data:
                results = data["value"]
            elif "results" in data:
                results = data["results"]
        elif isinstance(data, list):
            results = data

        # 3. Apply Transformations
        harmonized_results = []
        for row in results:
            harmonized_row = {}
            for m in mappings:
                src_full = m.get('src')
                if not src_full:
                    continue
                
                parts = src_full.split('.')
                src_key = parts[-1] if len(parts) > 1 else src_full
                
                sap_key = m.get('sap')
                transform = m.get('tr', 'none')
                
                raw_val = row.get(src_key, "")
                if isinstance(raw_val, dict):
                    raw_val = ""
                elif raw_val is None:
                    raw_val = ""
                else:
                    raw_val = str(raw_val)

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
                    import re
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
                
                harmonized_row[src_full] = val
                
            harmonized_results.append(harmonized_row)

        return harmonized_results

    @staticmethod
    def _is_numeric_text(s: str) -> bool:
        return s.replace('.', '', 1).isdigit() or (s.startswith('-') and len(s) > 1 and s[1:].replace('.', '', 1).isdigit())

    def _resolve_identifier_for_row(self, row_dict: dict, primary_key_cols: list, target_object: str) -> tuple:
        found_pairs = []
        for pk_col in primary_key_cols:
            pk_str = str(pk_col)
            pk_short = pk_str.split(".")[-1]
            matched = False
            for k in [pk_str, pk_short]:
                if k in row_dict:
                    val_str = str(row_dict[k]).strip()
                    if val_str and val_str.lower() not in ['nan', 'none', 'null', '<null / empty>', '']:
                        found_pairs.append((str(k), val_str))
                        matched = True
                        break
            if not matched:
                for k, v in row_dict.items():
                    ks = str(k)
                    if ks.startswith("_"):
                        continue
                    if ks.lower() == pk_str.lower() or ks.lower() == pk_short.lower() or ks.lower().endswith("." + pk_short.lower()):
                        val_str = str(v).strip()
                        if val_str and val_str.lower() not in ['nan', 'none', 'null', '<null / empty>', '']:
                            found_pairs.append((ks, val_str))
                            break

        if found_pairs:
            if len(found_pairs) == 1:
                return found_pairs[0][0], found_pairs[0][1]
            return " + ".join([p[0] for p in found_pairs]), " · ".join([p[1] for p in found_pairs])

        pk_f, pk_v = extract_row_primary_key(row_dict, target_object)
        if pk_f and pk_v:
            return pk_f, pk_v

        for k, v in row_dict.items():
            ks = str(k)
            if ks.startswith("_"):
                continue
            val_str = str(v).strip()
            if val_str and val_str.lower() not in ['nan', 'none', 'null', '<null / empty>', '']:
                return ks, (val_str[:30] + "…" if len(val_str) > 30 else val_str)

        return "Unkeyed", "(Blank Record)"

    def _collect_field_failures(
        self,
        series: pd.Series,
        col: str,
        harmonized_clean: list,
        df: pd.DataFrame,
        target_object: str,
        primary_key_cols: list,
        is_mandatory: bool,
        null_pct: float,
        is_mixed_type: bool,
        minority_is_numeric: bool,
        sample_limit: int = None,
    ) -> tuple:
        failing_records = []
        failing_records_total = 0

        for idx, raw_val in enumerate(series):
            val_str = "" if pd.isna(raw_val) else str(raw_val)
            val_clean = val_str.strip()

            issue_payload = None
            if val_clean == "":
                if is_mandatory:
                    issue_payload = ("", f"Missing Mandatory Field [{col}] (Required in S/4HANA)", "MISSING_MANDATORY", "CRITICAL", "Provide default value or enrich source record")
                elif null_pct > 50:
                    issue_payload = ("", f"High Null Rate on [{col}] ({null_pct}% missing values in extract)", "NULL_RATE", "CRITICAL", "Verify mapping or populate missing source values")
            elif val_str != val_clean:
                issue_payload = (f"'{val_str}'", f"Untrimmed whitespace on [{col}] (Contains leading/trailing space)", "WHITESPACE", "WARNING", "Auto-corrected via TRIM transform in Harmonize step")
            elif len(val_str) > 40:
                issue_payload = (val_str[:120], f"Length exceeded on [{col}] ({len(val_str)} chars > 40 max allowed)", "LENGTH_OVERFLOW", "WARNING", "Review field mapping or apply substring truncation")
            elif is_mixed_type and (self._is_numeric_text(val_clean) == minority_is_numeric):
                detected_kind = "numeric value in text column" if minority_is_numeric else "non-numeric text in numeric column"
                issue_payload = (val_str[:120], f"Mixed Data Type on [{col}] ({detected_kind})", "MIXED_TYPE", "WARNING", "Standardize format or verify type conversion")

            if issue_payload is not None:
                failing_records_total += 1
                if sample_limit is None or len(failing_records) < sample_limit:
                    row_dict = harmonized_clean[idx] if idx < len(harmonized_clean) and isinstance(harmonized_clean[idx], dict) else df.iloc[idx].to_dict()
                    key_field_name, key_field_val = self._resolve_identifier_for_row(row_dict, primary_key_cols, target_object)
                    row_rec_id = f"{key_field_name}: {key_field_val}" if key_field_name != "Unkeyed" else key_field_val
                    rec_val, rec_issue, rec_type, rec_sev, rec_rem = issue_payload
                    failing_records.append({
                        "row_index": idx + 1,
                        "key_field": key_field_name,
                        "key_value": key_field_val,
                        "record_id": row_rec_id,
                        "field": col,
                        "value": rec_val,
                        "issue": rec_issue,
                        "issue_type": rec_type,
                        "severity": rec_sev,
                        "remediation": rec_rem
                    })

        return failing_records, failing_records_total

    def inspect_field_failures(
        self,
        rows: list,
        field: str,
        target_object: str,
        is_mandatory: bool = False,
        mappings: list = None,
    ) -> list:
        """Collect all defective/anomalous records for a single field across the full dataset."""
        if not rows or not field:
            return []

        harmonized_clean, _ = deduplicate_dataset_columns(rows)
        df = pd.DataFrame(harmonized_clean)
        if df.empty or field not in df.columns:
            # Try case-insensitive or short-name match
            target_col = None
            field_low = field.lower()
            field_short = field_low.split(".")[-1]
            for c in df.columns:
                cs = str(c).lower()
                if cs == field_low or cs.split(".")[-1] == field_short:
                    target_col = c
                    break
            if not target_col:
                return []
        else:
            target_col = field

        primary_key_cols = []
        for m in (mappings or []):
            sap_val = str(m.get("sap", "")).upper().split(".")[-1]
            if sap_val in ["KUNNR", "LIFNR", "MATNR", "PARTNER", "BPEXT"] or m.get("key") or m.get("is_key"):
                src_col = m.get("src")
                if src_col and src_col not in primary_key_cols:
                    primary_key_cols.append(src_col)

        series = df[target_col]
        clean_series = series.replace(r'^\s*$', pd.NA, regex=True)
        total_rows = len(df)
        null_count = int(clean_series.isna().sum())
        null_pct = round((null_count / total_rows) * 100, 1) if total_rows > 0 else 0.0

        non_empty_trimmed = clean_series.dropna().astype(str).str.strip()
        is_num = non_empty_trimmed.apply(self._is_numeric_text) if not non_empty_trimmed.empty else pd.Series(dtype=bool)
        num_rows = int(is_num.sum()) if not non_empty_trimmed.empty else 0
        non_num_rows = len(non_empty_trimmed) - num_rows
        is_mixed_type = bool(num_rows > 0 and non_num_rows > 0)
        minority_is_numeric = bool(is_mixed_type and num_rows < non_num_rows)

        records, _ = self._collect_field_failures(
            series=series,
            col=str(target_col),
            harmonized_clean=harmonized_clean,
            df=df,
            target_object=target_object,
            primary_key_cols=primary_key_cols,
            is_mandatory=is_mandatory,
            null_pct=null_pct,
            is_mixed_type=is_mixed_type,
            minority_is_numeric=minority_is_numeric,
            sample_limit=None,
        )
        return records

    def generate_eda_quality_report(self, harmonized_results, target_object, mappings=None):
        if not harmonized_results:
            return {
                "eda_stats": [],
                "compliance_data": [],
                "summary_metrics": {
                    "total_records": 0,
                    "total_fields": 0,
                    "healthy_count": 0,
                    "warning_count": 0,
                    "critical_count": 0,
                    "total_anomalies": 0,
                    "score": 100,
                    "grade": "A",
                    "warnings": [],
                    "recommendations": []
                },
                "ai_report": {
                    "report_title": f"Executive Data Quality Report: {target_object} Master Data",
                    "overall_score": 100,
                    "health_grade": "A",
                    "executive_summary": "No data extracted for analysis.",
                    "critical_warnings": [],
                    "recommendations": []
                }
            }
            
        # 1. Python EDA Analysis using pandas (deduplicated columns, ignore internal keys)
        harmonized_clean, _ = deduplicate_dataset_columns(harmonized_results)
        df = pd.DataFrame(harmonized_clean)
        df = df[[c for c in df.columns if not str(c).startswith("_")]]
        total_rows = len(df)
        
        # Load SAP field metadata from Supabase if available
        sap_fields = []
        obj_name = "Customer" if str(target_object).upper() in ["CUSTOMER", "CUSTOMER MASTER (XD01)"] else (
            "Vendor" if str(target_object).upper() in ["VENDOR", "VENDOR MASTER (XK01)"] else "Material"
        )
        try:
            from services.supabase_client import supabase_service
            client = supabase_service.get_client()
            res_obj = client.table("sap_objects").select("id").eq("name", obj_name).execute()
            if res_obj.data:
                obj_id = res_obj.data[0]["id"]
                res_fields = client.table("sap_fields").select("*").eq("object_id", obj_id).execute()
                sap_fields = res_fields.data or []
        except Exception as e:
            logger.warning(f"Could not load sap_fields for EDA mapping: {e}")

        # Build mapping lookup
        mapping_dict = {}
        for m in (mappings or []):
            if m.get("src"):
                mapping_dict[str(m["src"])] = m
                mapping_dict[str(m["src"]).split(".")[-1]] = m

        eda_stats = []
        total_null_pct = 0.0
        healthy_count = 0
        warning_count = 0
        critical_count = 0
        total_anomalies_count = 0
        
        deterministic_warnings = []
        deterministic_recommendations = []

        # Dynamically resolve primary key columns once across active mappings & SAP schema
        primary_key_cols = []
        for m in (mappings or []):
            sap_val = str(m.get("sap", "")).upper().split(".")[-1]
            if sap_val in ["KUNNR", "LIFNR", "MATNR", "PARTNER", "BPEXT"] or m.get("key") or m.get("is_key"):
                src_col = m.get("src")
                if src_col and src_col not in primary_key_cols:
                    primary_key_cols.append(src_col)

        def get_row_identifier(row_dict):
            found_pairs = []
            for pk_col in primary_key_cols:
                pk_str = str(pk_col)
                pk_short = pk_str.split(".")[-1]
                matched = False
                for k in [pk_str, pk_short]:
                    if k in row_dict:
                        val_str = str(row_dict[k]).strip()
                        if val_str and val_str.lower() not in ['nan', 'none', 'null', '<null / empty>', '']:
                            found_pairs.append((str(k), val_str))
                            matched = True
                            break
                if not matched:
                    for k, v in row_dict.items():
                        ks = str(k)
                        if ks.startswith("_"):
                            continue
                        if ks.lower() == pk_str.lower() or ks.lower() == pk_short.lower() or ks.lower().endswith("." + pk_short.lower()):
                            val_str = str(v).strip()
                            if val_str and val_str.lower() not in ['nan', 'none', 'null', '<null / empty>', '']:
                                found_pairs.append((ks, val_str))
                                break

            if found_pairs:
                if len(found_pairs) == 1:
                    return found_pairs[0][0], found_pairs[0][1]
                comp_fields = " + ".join([p[0] for p in found_pairs])
                comp_vals = " · ".join([p[1] for p in found_pairs])
                return comp_fields, comp_vals

            # Try shared business key extractor (handles KUNNR/LIFNR/MATNR/CUSTOMER_NUMBER aliases)
            pk_f, pk_v = extract_row_primary_key(row_dict, target_object)
            if pk_f and pk_v:
                return pk_f, pk_v

            # Fallback to first populated descriptive non-internal column in the row
            for k, v in row_dict.items():
                ks = str(k)
                if ks.startswith("_"):
                    continue
                val_str = str(v).strip()
                if val_str and val_str.lower() not in ['nan', 'none', 'null', '<null / empty>', '']:
                    return ks, (val_str[:30] + "…" if len(val_str) > 30 else val_str)

            return "Unkeyed", "(Blank Record)"

        for col in df.columns:
            series = df[col]
            clean_series = series.replace(r'^\s*$', pd.NA, regex=True)
            
            null_count = int(clean_series.isna().sum())
            populated_count = total_rows - null_count
            null_pct = round((null_count / total_rows) * 100, 1) if total_rows > 0 else 0.0
            completeness_pct = round(100.0 - null_pct, 1)
            unique_count = int(clean_series.nunique())
            
            # Inspect ONLY populated (non-empty) string values for lengths, whitespace, and mixed types
            non_empty_str = clean_series.dropna().astype(str)
            non_empty_trimmed = non_empty_str.str.strip()
            lengths = non_empty_str.map(len)
            max_len = int(lengths.max()) if not lengths.empty else 0
            min_len = int(lengths.min()) if not lengths.empty else 0
            
            # Format Anomalies Detection (whitespace & >40 chars on non-empty values)
            ws_count = int((non_empty_str != non_empty_trimmed).sum()) if not non_empty_str.empty else 0
            len_over_40_count = int((lengths > 40).sum()) if not lengths.empty else 0
            
            # Check mixed numeric vs text types ONLY on populated non-empty values
            is_num = non_empty_trimmed.apply(
                lambda x: x.replace('.', '', 1).isdigit() or (x.startswith('-') and len(x) > 1 and x[1:].replace('.', '', 1).isdigit())
            ) if not non_empty_trimmed.empty else pd.Series(dtype=bool)
            num_rows = int(is_num.sum()) if not non_empty_trimmed.empty else 0
            non_num_rows = len(non_empty_trimmed) - num_rows
            is_mixed_type = bool(num_rows > 0 and non_num_rows > 0)
            mixed_type_count = min(num_rows, non_num_rows) if is_mixed_type else 0
            minority_is_numeric = bool(is_mixed_type and num_rows < non_num_rows)
            
            # Combined format anomaly count
            def is_anomaly(val):
                if pd.isna(val):
                    return False
                s = str(val)
                if not s.strip():
                    return False
                return bool(s != s.strip() or len(s) > 40)
            
            format_anomaly_count = int(series.apply(is_anomaly).sum())
            if is_mixed_type:
                format_anomaly_count += mixed_type_count
            
            total_anomalies_count += format_anomaly_count

            # Determine mandatory status from mapping / sap_fields
            is_mandatory = False
            m_entry = mapping_dict.get(col) or mapping_dict.get(col.split(".")[-1])
            if m_entry:
                if m_entry.get("req") is True:
                    is_mandatory = True
                sap_val = str(m_entry.get("sap", ""))
                sap_field_clean = sap_val.split(".")[-1]
                for sf in sap_fields:
                    if sf.get("field_name") == sap_field_clean and sf.get("is_mandatory"):
                        is_mandatory = True
                        break

            is_constant = bool(unique_count == 1 and populated_count > 0)
            
            if is_mandatory and null_count > 0:
                status = "CRITICAL"
            elif null_pct > 50:
                status = "CRITICAL"
            elif ws_count > 0 or is_mixed_type or (not is_mandatory and null_count == total_rows) or null_pct > 10:
                status = "WARNING"
            else:
                status = "HEALTHY"
                
            if status == "HEALTHY":
                healthy_count += 1
            elif status == "WARNING":
                warning_count += 1
            else:
                critical_count += 1
                
            total_null_pct += null_pct

            # Anomaly tags
            anomaly_badges = []
            if ws_count > 0:
                anomaly_badges.append(f"Whitespace ({ws_count})")
            if is_mixed_type:
                anomaly_badges.append(f"Mixed Type ({mixed_type_count})")
            if len_over_40_count > 0:
                anomaly_badges.append(f"Len > 40 ({len_over_40_count})")
            if is_constant:
                anomaly_badges.append("Constant")

            # Collect capped sample of failing records per field via shared helper
            failing_records, failing_records_total = self._collect_field_failures(
                series=series,
                col=str(col),
                harmonized_clean=harmonized_clean,
                df=df,
                target_object=target_object,
                primary_key_cols=primary_key_cols,
                is_mandatory=is_mandatory,
                null_pct=null_pct,
                is_mixed_type=is_mixed_type,
                minority_is_numeric=minority_is_numeric,
                sample_limit=100,
            )

            eda_stats.append({
                "field": col,
                "is_mandatory": is_mandatory,
                "null_count": null_count,
                "populated_count": populated_count,
                "null_percentage": null_pct,
                "completeness_pct": completeness_pct,
                "unique_count": unique_count,
                "max_length": max_len,
                "min_length": min_len,
                "ws_count": ws_count,
                "mixed_type_count": mixed_type_count,
                "length_anomaly_count": len_over_40_count,
                "format_anomaly_count": format_anomaly_count,
                "anomalies": anomaly_badges,
                "is_constant": is_constant,
                "is_mixed_type": is_mixed_type,
                "status": status,
                "failing_records": failing_records,
                "failing_records_total": failing_records_total
            })

            # Rules
            if is_mandatory and null_count > 0:
                deterministic_warnings.append(f"Mandatory field [{col}] has {null_count} missing values.")
            if len_over_40_count > 0:
                deterministic_warnings.append(f"Field [{col}] has {len_over_40_count} records exceeding standard 40-char limit (Max: {max_len}).")
            if ws_count > 0:
                deterministic_recommendations.append(f"Apply TRIM transform on [{col}]: {ws_count} records contain leading/trailing whitespaces.")
            if is_constant:
                deterministic_recommendations.append(f"[{col}] has constant value across all rows. Consider default configuration in SAP.")
            if is_mixed_type:
                deterministic_recommendations.append(f"[{col}] contains mixed alphanumeric data types. Verify data type conversion.")

        num_fields = max(len(eda_stats), 1)
        mandatory_fields = [f for f in eda_stats if f["is_mandatory"]]
        
        # Calculate Score
        if mandatory_fields:
            mand_errors = sum(f["null_count"] for f in mandatory_fields)
            total_mand_cells = len(mandatory_fields) * total_rows
            calculated_score = max(0, min(100, int(round(((total_mand_cells - mand_errors) / total_mand_cells) * 100))))
        else:
            all_errors = sum(f["null_count"] for f in eda_stats)
            total_cells = num_fields * total_rows
            calculated_score = max(0, min(100, int(round(((total_cells - all_errors) / total_cells) * 100))))

        if calculated_score >= 95:
            calculated_grade = "A"
        elif calculated_score >= 80:
            calculated_grade = "B"
        elif calculated_score >= 65:
            calculated_grade = "C"
        else:
            calculated_grade = "D"

        if not deterministic_warnings and not deterministic_recommendations:
            deterministic_recommendations.append("Data quality looks excellent. Ready to proceed to harmonization.")

        # Compliance Data (Mandatory vs Optional)
        mandatory_healthy = sum(1 for f in mandatory_fields if f["status"] == "HEALTHY")
        mandatory_critical = sum(1 for f in mandatory_fields if f["status"] == "CRITICAL")
        mandatory_warning = sum(1 for f in mandatory_fields if f["status"] == "WARNING")
        
        optional_fields = [f for f in eda_stats if not f["is_mandatory"]]
        optional_healthy = sum(1 for f in optional_fields if f["status"] == "HEALTHY")
        optional_warning = sum(1 for f in optional_fields if f["status"] == "WARNING")
        optional_critical = sum(1 for f in optional_fields if f["status"] == "CRITICAL")

        compliance_data = [
            {
                "name": "Mandatory",
                "Healthy": mandatory_healthy,
                "Warning": mandatory_warning,
                "Critical": mandatory_critical,
                "Total": len(mandatory_fields)
            },
            {
                "name": "Optional",
                "Healthy": optional_healthy,
                "Warning": optional_warning,
                "Critical": optional_critical,
                "Total": len(optional_fields)
            }
        ]

        summary_metrics = {
            "title": f"Deterministic Data Quality Report: {target_object} Master Data",
            "summary": f"Automated quality scan completed across {total_rows} records and {num_fields} fields with readiness score {calculated_score}/100.",
            "score": calculated_score,
            "grade": calculated_grade,
            "healthy": healthy_count,
            "warning": warning_count,
            "critical": critical_count,
            "total_anomalies": total_anomalies_count,
            "totalFields": num_fields,
            "totalRecords": total_rows,
            "warnings": deterministic_warnings,
            "recommendations": deterministic_recommendations
        }

        # 2. AI Executive Summary Generation
        eda_summary_json = json.dumps({
            "total_records": total_rows,
            "total_fields": num_fields,
            "calculated_score": calculated_score,
            "grade": calculated_grade,
            "health_distribution": {
                "healthy_fields": healthy_count,
                "warning_fields": warning_count,
                "critical_fields": critical_count,
                "total_anomalies": total_anomalies_count
            },
            "critical_fields_sample": [f["field"] for f in eda_stats if f["status"] == "CRITICAL"][:10],
            "field_statistics": [{
                "field": f["field"],
                "null_pct": f["null_percentage"],
                "unique_count": f["unique_count"],
                "format_anomalies": f["format_anomaly_count"],
                "status": f["status"]
            } for f in eda_stats[:30]]
        }, indent=2)
        
        prompt = f"""You are a Lead Data Migration Architect for SAP S/4HANA.
I have run an Exploratory Data Analysis (EDA) on an extracted payload for {target_object}.
Here are the mathematical statistics computed via Python Pandas:

{eda_summary_json}

Based on these statistics, generate a highly professional 'Executive Data Quality Report'.
You MUST return the output as a valid JSON object matching this exact schema:
{{
  "report_title": "Executive Data Quality Report: {target_object} Master Data for S/4HANA Migration",
  "overall_score": {calculated_score},
  "health_grade": "{calculated_grade}",
  "executive_summary": "String (1-2 clear, executive-ready paragraphs analyzing overall health and migration readiness)",
  "critical_warnings": ["String array of 2-4 major issues with specific field names and percentages"],
  "recommendations": ["String array of 3-5 concrete action items formatted as 'Title: Description'"]
}}
"""
        try:
            report_str = llm_orchestrator.generate_generic(system_prompt="You are a SAP Data Migration Architect Expert. Always return valid JSON.", user_prompt=prompt)
            if report_str.startswith("```json"):
                report_str = report_str[7:].rstrip("`\n")
            elif report_str.startswith("```"):
                report_str = report_str[3:].rstrip("`\n")
                
            report_json = json.loads(report_str)
            if "overall_score" not in report_json:
                report_json["overall_score"] = calculated_score
            if "health_grade" not in report_json:
                report_json["health_grade"] = calculated_grade
            
            return {
                "eda_stats": eda_stats,
                "compliance_data": compliance_data,
                "summary_metrics": summary_metrics,
                "ai_report": report_json
            }
        except Exception as e:
            logger.error(f"Failed to generate LLM report: {e}")
            return {
                "eda_stats": eda_stats,
                "compliance_data": compliance_data,
                "summary_metrics": summary_metrics,
                "ai_report": {
                    "report_title": f"Executive Data Quality Report: {target_object} Master Data",
                    "overall_score": calculated_score,
                    "health_grade": calculated_grade,
                    "executive_summary": f"Exploratory Data Analysis completed across {total_rows} records and {num_fields} fields with an overall completeness score of {calculated_score}%.",
                    "critical_warnings": deterministic_warnings[:4] if deterministic_warnings else [f"{critical_count} field(s) have critical quality issues."],
                    "recommendations": deterministic_recommendations[:4] if deterministic_recommendations else ["Review unpopulated mandatory fields before starting harmonization."]
                }
            }

    def group_records_by_sap_structure(self, harmonized_results: list, target_object: str, mappings: list) -> list:
        if not harmonized_results:
            return []

        from services.dataset_store import deduplicate_column_names
        raw_cols = []
        seen_raw = set()
        for r in harmonized_results[:500]:
            if isinstance(r, dict):
                for k in r.keys():
                    ks = str(k)
                    if not ks.startswith("_") and ks not in seen_raw:
                        seen_raw.add(ks)
                        raw_cols.append(ks)
        all_cols, _ = deduplicate_column_names(raw_cols)
        obj_name = "Customer" if str(target_object).upper() in ["CUSTOMER", "CUSTOMER MASTER (XD01)"] else (
            "Vendor" if str(target_object).upper() in ["VENDOR", "VENDOR MASTER (XK01)"] else "Material"
        )

        # 1. Fetch SAP Schema metadata from database
        sap_fields = []
        try:
            from services.supabase_client import supabase_service
            client = supabase_service.get_client()
            res_obj = client.table("sap_objects").select("id").eq("name", obj_name).execute()
            if res_obj.data:
                obj_id = res_obj.data[0]["id"]
                res_fields = client.table("sap_fields").select("*").eq("object_id", obj_id).execute()
                sap_fields = res_fields.data or []
        except Exception as e:
            logger.warning(f"Could not load sap_fields for grouping: {e}")

        # Helper to get all sheets a column belongs to
        def get_col_sheets(col_name: str) -> list:
            import re
            clean_col = re.sub(r"^\[\d+\]", "", col_name)
            
            # Find in mappings
            m_found = None
            sap_full = ""
            for m in (mappings or []):
                if isinstance(m, dict):
                    m_src = str(m.get("src", ""))
                    m_sap = str(m.get("sap", ""))
                else:
                    m_src = str(getattr(m, "src", ""))
                    m_sap = str(getattr(m, "sap", ""))

                m_clean = re.sub(r"^\[\d+\]", "", m_src)
                if (m_src == col_name or m_clean == clean_col or 
                    m_src.split(".")[-1] == clean_col or clean_col.split(".")[-1] == m_src or
                    m_sap == col_name or m_sap.split(".")[-1] == col_name or m_sap.split(".")[-1] == clean_col):
                    m_found = m
                    sap_full = m_sap
                    break
            
            if not sap_full and "." in col_name:
                sap_full = col_name
            elif not sap_full and m_found:
                sap_full = str(m_found.get("sap", "")) if isinstance(m_found, dict) else str(getattr(m_found, "sap", ""))
            
            sap_struct = sap_full.split(".")[0] if "." in sap_full else ""
            sap_field = sap_full.split(".")[-1] if "." in sap_full else (col_name.split(".")[-1] if "." in col_name else col_name)
            sap_field_upper = sap_field.upper()

            sheets_found = []
            if sap_fields:
                for sf in sap_fields:
                    sf_name = str(sf.get("field_name", "")).upper()
                    if sf_name == sap_field_upper:
                        sheet = sf.get("sheet_name") or sf.get("group_name") or sf.get("sap_structure") or "General Data"
                        if not sheet.lower().endswith("data"):
                            sheet = f"{sheet} Data"
                        if sheet not in sheets_found:
                            sheets_found.append(sheet)

            if not sheets_found:
                if sap_struct:
                    st_upper = sap_struct.upper()
                    if "GEN" in st_upper or "KNA1" in st_upper or "LFA1" in st_upper or "MARA" in st_upper:
                        sheet = "General Data"
                    elif "SALES" in st_upper or "KNVV" in st_upper or "MVKE" in st_upper:
                        sheet = "Sales Data"
                    elif "COMP" in st_upper or "CC" in st_upper or "KNB1" in st_upper or "LFB1" in st_upper:
                        sheet = "Company Data"
                    elif "PURCH" in st_upper or "LFM1" in st_upper:
                        sheet = "Purchasing Data"
                    elif "PLANT" in st_upper or "MARC" in st_upper:
                        sheet = "Plant Data"
                    else:
                        sheet = f"{sap_struct} Data"
                    sheets_found.append(sheet)
                else:
                    cn_upper = clean_col.upper()
                    if any(k in cn_upper for k in ["SALES", "VKORG", "VTWEG", "SPART", "KDGRP", "BZIRK"]):
                        sheet = "Sales Data"
                    elif any(k in cn_upper for k in ["COMPANY", "BUKRS", "AKONT", "ZTERM", "ZWELS"]):
                        sheet = "Company Data"
                    elif any(k in cn_upper for k in ["PURCH", "EKORG", "WAERS"]):
                        sheet = "Purchasing Data"
                    elif any(k in cn_upper for k in ["PLANT", "WERKS", "LGORT"]):
                        sheet = "Plant Data"
                    else:
                        sheet = "General Data"
                    sheets_found.append(sheet)

            return sheets_found

        # Helper to determine if column is a key column
        def is_column_key(col_name: str) -> bool:
            import re
            clean_col = re.sub(r"^\[\d+\]", "", col_name).upper()
            if any(k in clean_col for k in ["CUSTOMER_NUMBER", "PARTY_NUMBER", "ACCOUNT", "LIFNR", "KUNNR", "MATNR", "BPEXT", "PARTNER"]):
                return True
            
            sap_full = ""
            for m in (mappings or []):
                if isinstance(m, dict):
                    m_src = str(m.get("src", ""))
                    m_sap = str(m.get("sap", ""))
                else:
                    m_src = str(getattr(m, "src", ""))
                    m_sap = str(getattr(m, "sap", ""))
                m_clean = re.sub(r"^\[\d+\]", "", m_src)
                if m_src == col_name or m_clean == clean_col or m_src.split(".")[-1] == clean_col:
                    sap_full = m_sap
                    break
            
            if sap_full:
                sap_field = sap_full.split(".")[-1].upper()
                if sap_field in ["KUNNR", "LIFNR", "MATNR", "BPEXT", "PARTNER"] or "NUM" in sap_field or "ID" in sap_field:
                    return True
            return False

        # 2. Group columns by sheet dynamically
        cols_by_table = {}
        for col in all_cols:
            sheets = get_col_sheets(col)
            for sheet in sheets:
                if sheet not in cols_by_table:
                    cols_by_table[sheet] = []
                if col not in cols_by_table[sheet]:
                    cols_by_table[sheet].append(col)

        # 3. Sort key columns first for each table, and filter out tables containing only key fields
        result_tables = []
        for sheet, cols in cols_by_table.items():
            key_cols = [c for c in cols if is_column_key(c)]
            non_key_cols = [c for c in cols if c not in key_cols]
            
            # Skip tables that do not have any non-key columns mapped
            if not non_key_cols:
                continue
                
            final_cols = key_cols + non_key_cols
            
            result_tables.append({
                "table_name": sheet,
                "columns": final_cols,
                "row_count": len(harmonized_results)
            })

        return result_tables

