import React, { useState, useMemo, useRef, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMigration, type SourceInstance } from '@/store/migration-store';
import { useToast } from '@/components/ui/toast';
import { useLoading } from '@/components/ui/loading-overlay';
import { dl, expCSV } from '@/lib/utils';
import { downloadServerCsv } from '@/utils/serverRows';
import { ServerDataTableCard } from '@/components/shared/ServerDataTableCard';
import {
  PageLayout, PageGrid, GridCol, Card, CardHeader, CardBody, Button, Badge,
  StatBox, StatsGrid, DataTable, PageHeader, EmptyState
} from '@/components/shared';
import {
  ArrowLeft, ArrowRight, Zap, Download,
  UploadCloud, AlertTriangle, Activity, CheckCircle, Save,
  BarChart2, ShieldAlert, Search, FileSpreadsheet, Layers, ChevronDown, ChevronUp,
  RefreshCw, CheckCircle2, Eye, Filter, X, FileText, AlertCircle, Key, Database, Columns3
} from 'lucide-react';
import ReactECharts from 'echarts-for-react';
import { jsPDF } from 'jspdf';
import { TableFilterToolbar, filterRowsByKey, detectKeyColumns, getTableDisplayData, dedupeTableColumns, useTableSearchFields } from '@/components/shared/TableFilterToolbar';
import type { TableInfo } from '@/components/shared/TableFilterToolbar';
import { TablePaginationFooter } from '@/components/shared/TablePaginationFooter';
import { OBJS } from '@/data/sap-schemas';
import { SAMPLE } from '@/data/sample-data';

const EDA_PAGE_SIZE = 10;
const INSPECTOR_PAGE_SIZE = 15;

// Helper to group columns into standard SAP structure tables (General, Address, Company, Sales, Purchasing, Financial)
function groupRowsBySAPStructure(rows: Record<string, any>[], sapObject: string, mappings: any[] = []): TableInfo[] {
  if (!rows || rows.length === 0) return [];
  
  // Collect all unique columns across all rows (handling multi-source datasets)
  const colSet = new Set<string>();
  for (let i = 0; i < Math.min(rows.length, 1000); i++) {
    const r = rows[i];
    if (r) {
      for (const k of Object.keys(r)) {
        if (k !== '_source_name') colSet.add(k);
      }
    }
  }
  const allCols = dedupeTableColumns(Array.from(colSet));

  const structMap: Record<string, string[]> = {
    'General Data': [],
    'Address Data': [],
    'Company Data': [],
    'Sales Data': [],
    'Purchasing Data': [],
    'Tax & Financial Data': []
  };

  allCols.forEach(col => {
    const cClean = col.replace(/^\[\d+\]\s*/, '').trim();
    const cUpper = cClean.toUpperCase();
    const cBase = cUpper.split('.').pop() || cUpper;

    if (
      cUpper.includes('NAME') || cBase === 'KUNNR' || cBase === 'LIFNR' || cBase === 'MATNR' ||
      cBase === 'KTOKD' || cBase === 'KTOKK' || cBase === 'MTART' || cUpper.includes('PARTY') ||
      cUpper.includes('GENERAL') || cUpper.includes('KNA1') || cUpper.includes('LFA1') || cUpper.includes('MARA') ||
      cBase === 'BPID' || cBase === 'CUNO' || cBase === 'NAMA' || cBase === 'NAMN' || cBase === 'SORT' || cBase === 'BPEXT'
    ) {
      structMap['General Data'].push(col);
    } else if (
      cBase === 'LAND1' || cBase === 'ORT01' || cBase === 'PSTLZ' || cBase === 'REGIO' ||
      cBase === 'STRAS' || cUpper.includes('ADDRESS') || cUpper.includes('CITY') || cUpper.includes('POST') ||
      cUpper.includes('STREET') || cUpper.includes('COUNTRY') || cBase === 'ADD1' || cBase === 'ADD2' ||
      cBase === 'CADR' || cBase === 'STAT' || cBase === 'PSTC' || cBase === 'CTRY' || cBase === 'TELP' ||
      cBase === 'EMAIL' || cBase === 'FAXN' || cUpper.includes('TELP') || cUpper.includes('EMAIL') || cUpper.includes('CTRY')
    ) {
      structMap['Address Data'].push(col);
    } else if (
      cBase === 'BUKRS' || cBase === 'AKONT' || cBase === 'ZWELS' || cUpper.includes('COMPANY') ||
      cUpper.includes('KNB1') || cUpper.includes('LFB1') || cBase === 'RECON'
    ) {
      structMap['Company Data'].push(col);
    } else if (
      cBase === 'VKORG' || cBase === 'VTWEG' || cBase === 'SPART' || cBase === 'KDGRP' ||
      cUpper.includes('SALES') || cUpper.includes('KNVV') || cUpper.includes('MVKE') ||
      cBase === 'SLSO' || cBase === 'DIST' || cBase === 'DIVI'
    ) {
      structMap['Sales Data'].push(col);
    } else if (
      cBase === 'EKORG' || cUpper.includes('PURCH') || cUpper.includes('LFM1')
    ) {
      structMap['Purchasing Data'].push(col);
    } else if (
      cBase === 'WAERS' || cBase === 'ZTERM' || cBase === 'STCD1' || cBase === 'TAXKD' ||
      cUpper.includes('TAX') || cUpper.includes('BANK') || cUpper.includes('CURRENCY') ||
      cBase === 'PAYM' || cBase === 'PYMT' || cBase === 'CURR' || cBase === 'CREDLIM' || cBase === 'KLIMK' ||
      cUpper.includes('CREDIT')
    ) {
      structMap['Tax & Financial Data'].push(col);
    } else {
      structMap['General Data'].push(col);
    }
  });

  const tables: TableInfo[] = [];
  Object.entries(structMap).forEach(([tableName, cols]) => {
    const cleanCols = dedupeTableColumns(cols);
    if (cleanCols.length > 0) {
      tables.push({
        table_name: tableName,
        columns: cleanCols
      });
    }
  });

  return tables.length > 0 ? tables : [{ table_name: 'General Data', columns: allCols }];
}

export function Step3Extract() {
  const reportRef = useRef<HTMLDivElement>(null);
  const { state, dispatch } = useMigration();
  const navigate = useNavigate();
  const { toast } = useToast();
  const { showLoad, tick, hideLoad } = useLoading();
  const [activeTab, setActiveTab] = useState<'table' | 'barcol' | 'radar'>('table');
  const [edaSearch, setEdaSearch] = useState('');
  const [edaSort, setEdaSort] = useState<'default' | 'null_desc' | 'anomalies_desc' | 'name'>('default');
  const [edaPage, setEdaPage] = useState(1);
  const [showAllRisks, setShowAllRisks] = useState(false);
  const [showAllActions, setShowAllActions] = useState(false);
  const [inspectingField, setInspectingField] = useState<any | null>(null);
  const [inspectorFilter, setInspectorFilter] = useState<'all' | 'critical' | 'warning'>('all');
  const [inspectorPage, setInspectorPage] = useState(1);
  const [inspectorServerData, setInspectorServerData] = useState<{
    rows: any[];
    total_rows: number;
    all_defects_count: number;
    critical_count: number;
    warning_count: number;
    dataset_total_rows: number;
  } | null>(null);
  const [inspectorLoading, setInspectorLoading] = useState(false);
  const [openPreviewAccordion, setOpenPreviewAccordion] = useState(true);

  // Table filter & pagination state
  const [selectedTables, setSelectedTables] = useState<Set<string>>(new Set());
  const [keyFilterValue, setKeyFilterValue] = useState('');
  const [tablePages, setTablePages] = useState<Record<string, number>>({});

  // Selected Source Tab State for viewing per-source reports and multiple structure tables
  const [selectedSourceTab, setSelectedSourceTab] = useState<string>('ALL');

  const selectedSources: SourceInstance[] = state.selectedSources || [];
  const hasMultiSources = selectedSources.length > 0;

  // Active source object if a specific source is selected
  const activeSourceObj = useMemo(() => {
    if (selectedSourceTab === 'ALL' || !hasMultiSources) return null;
    return selectedSources.find(s => s.id === selectedSourceTab) || null;
  }, [selectedSourceTab, hasMultiSources, selectedSources]);

  // Active dataset for currently selected tab
  const activeRows = useMemo(() => {
    if (activeSourceObj) {
      return (activeSourceObj.extractedRows && activeSourceObj.extractedRows.length > 0)
        ? activeSourceObj.extractedRows
        : state.extracted.filter(r => r._source_name === activeSourceObj.name);
    }
    return state.extracted || [];
  }, [activeSourceObj, state.extracted]);

  const activeTotalRows = useMemo(() => {
    if (activeSourceObj) {
      return Math.max(activeRows.length, activeSourceObj.totalRows || 0);
    }
    return Math.max(activeRows.length, state.totalCounts?.extracted || 0);
  }, [activeSourceObj, activeRows.length, state.totalCounts?.extracted]);

  // Active SAP structure tables for currently selected tab
  const activeTables: TableInfo[] = useMemo(() => {
    const sanitizeTables = (tbls: TableInfo[]) =>
      tbls.map(t => ({ ...t, columns: dedupeTableColumns(t.columns || []) })).filter(t => t.columns.length > 0);
    if (activeSourceObj) {
      if (activeSourceObj.extractedTables && activeSourceObj.extractedTables.length > 0) {
        return sanitizeTables(activeSourceObj.extractedTables);
      }
      return groupRowsBySAPStructure(activeRows, state.obj, activeSourceObj.mapping || state.mapping);
    }
    if (state.extractedTables && state.extractedTables.length > 0) {
      return sanitizeTables(state.extractedTables);
    }
    return groupRowsBySAPStructure(state.extracted, state.obj, state.mapping);
  }, [activeSourceObj, activeRows, state.extractedTables, state.extracted, state.obj, state.mapping]);

  // Active EDA stats for currently selected tab (deduplicated against bare vs qualified column aliases)
  const edaStats = useMemo(() => {
    const raw = (activeSourceObj && activeSourceObj.edaStats && activeSourceObj.edaStats.length > 0)
      ? activeSourceObj.edaStats
      : (state.edaStats || []);
    if (!raw.length) return raw;
    const validFieldSet = new Set(
      dedupeTableColumns(raw.map((r: any) => String(r?.field || '')).filter(Boolean))
    );
    return raw.filter((r: any) => validFieldSet.has(String(r?.field || '')));
  }, [activeSourceObj, state.edaStats]);

  // Active Report Metrics for currently selected tab
  const reportMetrics = useMemo(() => {
    if (activeSourceObj && activeSourceObj.reportMetrics) {
      return activeSourceObj.reportMetrics;
    }
    return state.reportMetrics || {
      score: 100,
      grade: 'A',
      healthy: 0,
      warning: 0,
      critical: 0,
      total_anomalies: 0,
      totalFields: edaStats.length || 0,
      totalRecords: activeRows.length || 0,
      title: `Data Quality Intelligence Report: ${state.obj} Master Data`,
      summary: 'Exploratory Data Analysis and validation report.',
      warnings: [],
      recommendations: []
    };
  }, [activeSourceObj, state.reportMetrics, edaStats.length, activeRows.length, state.obj]);

  // Active Compliance Data
  const complianceData = useMemo(() => {
    if (activeSourceObj && activeSourceObj.complianceData && activeSourceObj.complianceData.length > 0) {
      return activeSourceObj.complianceData;
    }
    return state.complianceData || [
      { name: 'Mandatory', Healthy: 0, Warning: 0, Critical: 0, Total: 0 },
      { name: 'Optional', Healthy: 0, Warning: 0, Critical: 0, Total: 0 }
    ];
  }, [activeSourceObj, state.complianceData]);

  // Active AI Report summary
  const aiSummary = useMemo(() => {
    if (activeSourceObj && activeSourceObj.aiReport) {
      return activeSourceObj.aiReport;
    }
    return state.aiReport || null;
  }, [activeSourceObj, state.aiReport]);

  const activeSourceTitle = activeSourceObj ? activeSourceObj.name : 'Consolidated (All Sources)';
  const activeMappings = activeSourceObj?.mapping || state.mapping;

  const has = activeRows.length > 0 || activeTables.length > 0;

  // Initialize selectedTables with the first table by default when activeTables change
  useEffect(() => {
    if (activeTables.length > 0) {
      setSelectedTables(new Set([activeTables[0].table_name]));
    }
  }, [activeTables.length, activeTables[0]?.table_name]);

  const extractSearchFieldsPool = useMemo(() => {
    const visible = activeTables.filter((t) => selectedTables.has(t.table_name));
    const srcTbls = visible.length > 0 ? visible : activeTables;
    return dedupeTableColumns(srcTbls.flatMap((t) => t.columns || []));
  }, [activeTables, selectedTables]);

  const {
    selectedSearchFields: extractSearchFields,
    setSelectedSearchFields: setExtractSearchFields,
  } = useTableSearchFields(extractSearchFieldsPool, state.obj);

  // Auto-hydrate EDA stats and tables if state has extracted data but missing metrics on page switch
  useEffect(() => {
    if (state.extracted && state.extracted.length > 0 && (!state.edaStats || state.edaStats.length === 0)) {
      const objName = state.obj === 'CUSTOMER' ? 'Customer' : state.obj === 'VENDOR' ? 'Vendor' : 'Material';
      fetch(`${import.meta.env.VITE_BACKEND_URL}/api/sap/extract/execute_file`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          target_object: objName,
          mappings: state.mapping,
          project_id: state.projectId,
          mock_cycle: state.activeMock || 'mock-0',
          preview_limit: 15,
          raw_data: state.projectId ? undefined : state.extracted
        })
      })
        .then(res => res.ok ? res.json() : null)
        .then(data => {
          if (data) {
            dispatch({ type: 'SET_FIELD', field: 'edaStats', value: data.eda_stats || [] });
            dispatch({ type: 'SET_FIELD', field: 'reportMetrics', value: data.summary_metrics || null });
            dispatch({ type: 'SET_FIELD', field: 'complianceData', value: data.compliance_data || [] });
            if (data.tables && (!state.extractedTables || state.extractedTables.length === 0)) {
              dispatch({ type: 'SET_FIELD', field: 'extractedTables', value: data.tables });
            }
            if (data.aiAnalysis?.report && !state.aiReport) {
              dispatch({ type: 'SET_FIELD', field: 'aiReport', value: data.aiAnalysis.report });
            }
          }
        })
        .catch(err => console.error('Failed to auto-hydrate EDA stats:', err));
    }
  }, [state.extracted, state.edaStats, state.mapping, state.obj, dispatch, state.extractedTables, state.aiReport]);

  const saveDataToDB = async () => {
    if (!state.projectId) {
      toast('No project ID found. Please create a project first.', 'err');
      return;
    }

    showLoad('Saving Extracted Data…', 'Persisting multi-source datasets to database', [
      'Packaging extracted relational datasets…',
      'Writing payload to database…',
      'Staging tables for Step 4 Harmonization…'
    ]);

    try {
      tick(0, '✓ Packaged extracted relational datasets');
      const rawTables = (state.extractedTables && state.extractedTables.length > 0) ? state.extractedTables : activeTables;
      const currentTables = rawTables.map((t: any) => ({
        ...t,
        columns: dedupeTableColumns(t.columns || [])
      }));
      const res = await fetch(`${import.meta.env.VITE_BACKEND_URL}/api/sap/extract/save`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          project_id: state.projectId,
          target_object: state.obj,
          payload: state.projectId ? undefined : state.extracted,
          tables: currentTables,
          mock_cycle: state.activeMock || 'mock-0'
        })
      });

      if (!res.ok) throw new Error('Failed to save data');
      const saveJson = await res.json().catch(() => ({}));
      const savedTables = (Array.isArray(saveJson?.tables) && saveJson.tables.length > 0)
        ? saveJson.tables
        : currentTables;

      tick(1, '✓ Successfully saved to project database');
      tick(2, '✓ Tables ready for Step 4 Harmonization');
      await new Promise(r => setTimeout(r, 300));

      hideLoad();
      dispatch({ type: 'SET_FIELD', field: 'extractedTables', value: savedTables });
      dispatch({ type: 'SET_FIELD', field: 'isDataSaved', value: true });
      toast('Extracted data saved to database successfully!', 'ok');
    } catch (err: any) {
      hideLoad();
      toast(err.message || 'Failed to save data', 'err');
    }
  };

  const doExtract = async () => {
    dispatch({ type: 'SET_FIELD', field: 'aiReport', value: null });

    const objName = state.obj === 'CUSTOMER' ? 'Customer' : state.obj === 'VENDOR' ? 'Vendor' : 'Material';

    // MULTI-SOURCE EXTRACTION
    if (state.selectedSources && state.selectedSources.length > 0) {
      const numSources = state.selectedSources.length;
      const steps: string[] = [
        ...state.selectedSources.map((s, idx) => `[Source ${idx + 1}/${numSources}] Extracting & mapping ${s.name}`),
        `Generating unified dataset & staging ${numSources} relational structure tables`,
        `Computing AI Data Quality Intelligence & EDA profile metrics`
      ];

      showLoad(
        'Extracting from All Sources…',
        `Extracting and transforming data across ${numSources} sources for SAP ${objName}`,
        steps
      );

      try {
        const updatedSources = [...state.selectedSources];
        let allRows: Record<string, any>[] = [];
        let firstSourceResponse: any = null;

        for (let i = 0; i < state.selectedSources.length; i++) {
          const src = state.selectedSources[i];
          let sourceData = (src.rawData && src.rawData.length > 0)
            ? src.rawData
            : ((src.sampleRecords && src.sampleRecords.length > 0) ? src.sampleRecords : []);
          let uploadedToCache = false;

          if (src.type === 'ORACLE_EBS' && sourceData.length <= 15) {
            try {
              const oracleRes = await fetch('/Oracle.xlsx');
              if (oracleRes.ok) {
                const blob = await oracleRes.blob();
                const file = new File([blob], 'Oracle.xlsx');
                const formData = new FormData();
                formData.append('file', file);
                if (state.projectId && numSources === 1) {
                  formData.append('project_id', state.projectId);
                  formData.append('target_object', state.obj || 'CUSTOMER');
                  formData.append('mock_cycle', state.activeMock || 'mock-0');
                  formData.append('source_id', src.id);
                  formData.append('preview_limit', '15');
                }
                const upRes = await fetch(`${import.meta.env.VITE_BACKEND_URL}/api/sap/extract/upload`, { method: 'POST', body: formData });
                if (upRes.ok) {
                  const upData = await upRes.json();
                  if (upData.data && upData.data.length > 0) {
                    sourceData = upData.data;
                    if (state.projectId && numSources === 1) uploadedToCache = true;
                  }
                }
              }
            } catch { }
          } else if (src.type === 'INFOR' && sourceData.length <= 15) {
            try {
              const inforRes = await fetch('/Infor.xlsx');
              if (inforRes.ok) {
                const blob = await inforRes.blob();
                const file = new File([blob], 'Infor.xlsx');
                const formData = new FormData();
                formData.append('file', file);
                if (state.projectId && numSources === 1) {
                  formData.append('project_id', state.projectId);
                  formData.append('target_object', state.obj || 'CUSTOMER');
                  formData.append('mock_cycle', state.activeMock || 'mock-0');
                  formData.append('source_id', src.id);
                  formData.append('preview_limit', '15');
                }
                const upRes = await fetch(`${import.meta.env.VITE_BACKEND_URL}/api/sap/extract/upload`, { method: 'POST', body: formData });
                if (upRes.ok) {
                  const upData = await upRes.json();
                  if (upData.data && upData.data.length > 0) {
                    sourceData = upData.data;
                    if (state.projectId && numSources === 1) uploadedToCache = true;
                  }
                }
              }
            } catch { }
          }

          if (!sourceData.length && !uploadedToCache) {
            sourceData = (state.obj === 'VENDOR' ? SAMPLE.ORACLE_VENDOR : SAMPLE.ORACLE_CUSTOMER);
          }

          const srcMappings = (src.mapping && src.mapping.length > 0) ? src.mapping : state.mapping;

          let rows: any[] = [];
          let sourceTotalRows = sourceData.length;
          let sourceTables: any[] = [];
          let sourceEdaStats: any[] = [];
          let sourceMetrics: any = null;
          let sourceCompliance: any[] = [];
          let sourceAiReport: any = null;

          try {
            const res = await fetch(`${import.meta.env.VITE_BACKEND_URL}/api/sap/extract/execute_file`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                target_object: objName,
                mappings: srcMappings,
                project_id: state.projectId || undefined,
                mock_cycle: state.activeMock || 'mock-0',
                source_id: src.type === 'EXCEL_CSV' ? '' : src.id,
                preview_limit: numSources === 1 && state.projectId ? 15 : undefined,
                raw_data: uploadedToCache || (src.type === 'EXCEL_CSV' && state.projectId && numSources === 1 && (state.totalCounts?.raw || 0) > sourceData.length)
                  ? null
                  : sourceData,
              })
            });

            if (res.ok) {
              const data = await res.json();
              if (i === 0) firstSourceResponse = data;
              sourceTotalRows = Number(data.total_rows ?? (data.data || []).length);
              rows = (data.data || []).map((r: any) => ({ ...r, _source_name: src.name }));
              sourceTables = data.tables || [];
              sourceEdaStats = data.eda_stats || [];
              sourceMetrics = data.summary_metrics || null;
              sourceCompliance = data.compliance_data || [];
              sourceAiReport = data.aiAnalysis?.report || data.aiAnalysis || null;
            }
          } catch { }

          if (!rows.length) {
            // Direct mapping fallback
            rows = sourceData.map((rawRow: any) => {
              const mappedRow: Record<string, any> = { _source_name: src.name };
              (srcMappings || []).forEach((m: any) => {
                if (m.src && m.sap) {
                  const val = rawRow[m.src];
                  mappedRow[m.sap] = val !== undefined ? val : '';
                }
              });
              return mappedRow;
            });
          }

          if (!sourceTables.length) {
            sourceTables = groupRowsBySAPStructure(rows, objName, srcMappings);
          }

          updatedSources[i] = {
            ...src,
            extractedRows: rows,
            totalRows: sourceTotalRows,
            extractedTables: sourceTables,
            edaStats: sourceEdaStats,
            reportMetrics: sourceMetrics,
            complianceData: sourceCompliance,
            aiReport: sourceAiReport
          };

          allRows = [...allRows, ...rows];

          tick(i, `✓ Extracted ${rows.length} rows & staged ${sourceTables.length} SAP structure tables for ${src.name}`);
          await new Promise(r => setTimeout(r, 250));
        }

        let combinedTotalRows = allRows.length;
        // Profile the combined dataset only when 2+ sources exist; for a single source, reuse its result
        let profileData: any = {};
        if (numSources > 1) {
          try {
            const profileRes = await fetch(`${import.meta.env.VITE_BACKEND_URL}/api/sap/extract/execute_file`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                target_object: objName,
                mappings: state.mapping,
                project_id: state.projectId || undefined,
                mock_cycle: state.activeMock || 'mock-0',
                preview_limit: state.projectId ? 15 : undefined,
                raw_data: allRows
              })
            });

            if (profileRes.ok) {
              profileData = await profileRes.json();
              combinedTotalRows = Number(profileData.total_rows ?? allRows.length);
            }
          } catch { }
        } else if (firstSourceResponse) {
          profileData = firstSourceResponse;
          combinedTotalRows = Number(profileData.total_rows ?? allRows.length);
        }

        const combinedTables = (profileData.tables && profileData.tables.length > 0)
          ? profileData.tables
          : groupRowsBySAPStructure(allRows, objName, state.mapping);

        const previewRowsForState = state.projectId ? allRows.slice(0, 15) : allRows;

        tick(numSources, `✓ Unified ${combinedTotalRows} total records across ${combinedTables.length} SAP structure tables`);
        await new Promise(r => setTimeout(r, 200));

        tick(numSources + 1, `✓ Generated Data Quality EDA profiles & AI reports for each source`);
        await new Promise(r => setTimeout(r, 350));

        hideLoad();
        dispatch({
          type: 'BATCH_UPDATE',
          updates: {
            selectedSources: updatedSources.map((s) => ({
              ...s,
              extractedRows: state.projectId ? (s.extractedRows || []).slice(0, 15) : s.extractedRows,
            })),
            extracted: previewRowsForState,
            extractedTables: combinedTables,
            edaStats: profileData.eda_stats || [],
            reportMetrics: profileData.summary_metrics || null,
            complianceData: profileData.compliance_data || [],
            aiReport: profileData.aiAnalysis?.report || profileData.aiAnalysis || null,
            totalCounts: { ...(state.totalCounts || {}), extracted: combinedTotalRows },
          }
        });
        toast(`Extracted & staged ${combinedTotalRows} total records across ${updatedSources.length} sources!`, 'ok');
      } catch (err: any) {
        hideLoad();
        toast(err.message, 'err');
      }
      return;
    }

    if (state.src === 'LIVE_SAP' || state.src === 'SAP_ECC') {
      const objName = state.obj === 'CUSTOMER' ? 'Customer' : state.obj === 'VENDOR' ? 'Vendor' : 'Material';
      showLoad('Extracting from SAP…', `Connecting to live ${state.src || 'SAP'} and profiling ${objName}`, [
        `Connecting to SAP endpoint (${state.connUrl || 'Configured Host'})`,
        'Executing OData query and retrieving entity sets',
        `Applying mapping definitions to SAP ${objName} fields`,
        'Computing statistical EDA distributions & nullity metrics',
        'Synthesizing AI Data Quality Intelligence report'
      ]);

      try {
        tick(0, `✓ Connected to SAP endpoint`);
        const res = await fetch(`${import.meta.env.VITE_BACKEND_URL}/api/sap/extract/live`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            base_url: state.connUrl,
            client: state.connClient,
            username: state.connUser,
            password: state.connPass,
            system_type: state.src || 'SAP_ECC',
            target_object: objName,
            mappings: state.mapping,
          })
        });

        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          const errMsg = typeof errData.detail === 'string'
            ? errData.detail
            : (Array.isArray(errData.detail)
              ? errData.detail.map((e: any) => e.msg || e.detail || JSON.stringify(e)).join('; ')
              : (typeof errData.detail === 'object' && errData.detail !== null
                ? JSON.stringify(errData.detail)
                : (errData.message || 'SAP extraction failed')));
          throw new Error(errMsg);
        }

        const data = await res.json();
        tick(1, `✓ Retrieved ${data.data?.length || 0} entity records from SAP`);
        tick(2, `✓ Applied ${state.mapping.length} field mappings`);
        tick(3, `✓ Computed statistical EDA distributions`);
        tick(4, `✓ Synthesized AI Data Quality report`);
        await new Promise(r => setTimeout(r, 350));

        hideLoad();
        dispatch({ type: 'SET_FIELD', field: 'extracted', value: data.data || [] });
        dispatch({ type: 'SET_FIELD', field: 'extractedTables', value: data.tables || [] });
        dispatch({ type: 'SET_FIELD', field: 'edaStats', value: data.eda_stats || [] });
        dispatch({ type: 'SET_FIELD', field: 'reportMetrics', value: data.summary_metrics || null });
        dispatch({ type: 'SET_FIELD', field: 'complianceData', value: data.compliance_data || [] });
        dispatch({ type: 'SET_FIELD', field: 'aiReport', value: data.aiAnalysis?.report || data.aiAnalysis || null });
        toast(`Extracted ${data.data?.length || 0} records via live SAP OData`, 'ok');
      } catch (err: any) {
        hideLoad();
        toast(err.message, 'err');
      }
    } else {
      let sourceData = (state.uploadedData && state.uploadedData.length > 0)
        ? state.uploadedData
        : ((state.rawData && state.rawData.length > 0)
          ? state.rawData
          : (state.extracted && state.extracted.length > 0 ? state.extracted : []));

      if (state.src === 'ORACLE_EBS' && sourceData.length <= 10) {
        try {
          const oracleRes = await fetch('/Oracle.xlsx');
          if (oracleRes.ok) {
            const blob = await oracleRes.blob();
            const file = new File([blob], 'Oracle.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
            const formData = new FormData();
            formData.append('file', file);
            const upRes = await fetch(`${import.meta.env.VITE_BACKEND_URL}/api/sap/extract/upload`, {
              method: 'POST',
              body: formData
            });
            if (upRes.ok) {
              const upData = await upRes.json();
              if (upData.data && upData.data.length > 0) {
                sourceData = upData.data;
                dispatch({ type: 'SET_FIELD', field: 'uploadedData', value: upData.data });
              }
            }
          }
        } catch (e) {
          console.warn('Could not auto-fetch full Oracle dataset, proceeding with existing data', e);
        }
      } else if (state.src === 'INFOR' && sourceData.length <= 10) {
        try {
          const inforRes = await fetch('/Infor.xlsx');
          if (inforRes.ok) {
            const blob = await inforRes.blob();
            const file = new File([blob], 'Infor.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
            const formData = new FormData();
            formData.append('file', file);
            const upRes = await fetch(`${import.meta.env.VITE_BACKEND_URL}/api/sap/extract/upload`, {
              method: 'POST',
              body: formData
            });
            if (upRes.ok) {
              const upData = await upRes.json();
              if (upData.data && upData.data.length > 0) {
                sourceData = upData.data;
                dispatch({ type: 'SET_FIELD', field: 'uploadedData', value: upData.data });
              }
            }
          }
        } catch (e) {
          console.warn('Could not auto-fetch full Infor dataset, proceeding with existing data', e);
        }
      }

      if (sourceData.length === 0) {
        toast('No source dataset found. Please upload your files in Step 1 (Source Data) first.', 'err');
        return;
      }

      const objName = state.obj === 'CUSTOMER' ? 'Customer' : state.obj === 'VENDOR' ? 'Vendor' : 'Material';

      showLoad('Extracting Dataset…', `Processing ${sourceData.length} records for SAP ${objName}`, [
        `Loading ${sourceData.length} source records from ${state.src || 'Source'}`,
        `Applying field mappings to SAP ${objName} target structure`,
        'Executing deterministic format transformations',
        'Computing statistical distributions & nullity metrics',
        'Synthesizing AI Data Quality Intelligence report'
      ]);

      try {
        tick(0, `✓ Loaded ${sourceData.length} source records`);
        const res = await fetch(`${import.meta.env.VITE_BACKEND_URL}/api/sap/extract/execute_file`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            target_object: objName,
            mappings: state.mapping,
            project_id: state.projectId || undefined,
            mock_cycle: state.activeMock || 'mock-0',
            preview_limit: state.projectId ? 15 : undefined,
            raw_data: sourceData
          })
        });

        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          const errMsg = typeof errData.detail === 'string'
            ? errData.detail
            : (Array.isArray(errData.detail)
              ? errData.detail.map((e: any) => e.msg || e.detail || JSON.stringify(e)).join('; ')
              : (typeof errData.detail === 'object' && errData.detail !== null
                ? JSON.stringify(errData.detail)
                : (errData.message || 'Extraction failed')));
          throw new Error(errMsg);
        }

        const data = await res.json();
        const totalExt = Number(data.total_rows ?? (data.data || []).length);
        tick(1, `✓ Applied ${state.mapping.length} target field mappings`);
        tick(2, `✓ Executed format transformations`);
        tick(3, `✓ Analyzed distributions across ${(data.headers || []).length} columns`);
        tick(4, `✓ Synthesized AI Data Quality report`);
        await new Promise(r => setTimeout(r, 350));

        hideLoad();
        dispatch({ type: 'SET_FIELD', field: 'extracted', value: data.data || [] });
        dispatch({ type: 'SET_FIELD', field: 'totalCounts', value: { ...(state.totalCounts || {}), extracted: totalExt } });
        dispatch({ type: 'SET_FIELD', field: 'extractedTables', value: data.tables || [] });
        dispatch({ type: 'SET_FIELD', field: 'edaStats', value: data.eda_stats || [] });
        dispatch({ type: 'SET_FIELD', field: 'reportMetrics', value: data.summary_metrics || null });
        dispatch({ type: 'SET_FIELD', field: 'complianceData', value: data.compliance_data || [] });
        dispatch({ type: 'SET_FIELD', field: 'aiReport', value: data.aiAnalysis?.report || data.aiAnalysis || null });
        toast(`Processed ${totalExt} records`, 'ok');
      } catch (err: any) {
        hideLoad();
        toast(err.message, 'err');
      }
    }
  };

  // Sorted & Filtered list for UI display and interactive charts
  const displayEdaStats = useMemo(() => {
    let list = [...edaStats];
    if (edaSearch.trim()) {
      list = list.filter((r: any) => String(r.field || '').toLowerCase().includes(edaSearch.toLowerCase()));
    }
    if (edaSort === 'null_desc') {
      list.sort((a, b) => (b.null_count || 0) - (a.null_count || 0));
    } else if (edaSort === 'anomalies_desc') {
      list.sort((a, b) => (b.format_anomaly_count || 0) - (a.format_anomaly_count || 0));
    } else if (edaSort === 'name') {
      list.sort((a, b) => String(a.field).localeCompare(String(b.field)));
    }
    return list;
  }, [edaStats, edaSearch, edaSort]);

  useEffect(() => {
    setEdaPage(1);
  }, [edaSearch, edaSort, selectedSourceTab]);

  const pagedEdaStats = useMemo(() => {
    const totalPages = Math.max(1, Math.ceil(displayEdaStats.length / EDA_PAGE_SIZE));
    const safePage = Math.min(Math.max(1, edaPage), totalPages);
    const start = (safePage - 1) * EDA_PAGE_SIZE;
    return displayEdaStats.slice(start, start + EDA_PAGE_SIZE);
  }, [displayEdaStats, edaPage]);

  // Reset inspector state cleanly when switching inspected field
  useEffect(() => {
    setInspectorPage(1);
    setInspectorFilter('all');
    setInspectorServerData(null);
  }, [inspectingField?.field]);

  // Reset inspector page when severity filter changes
  useEffect(() => {
    setInspectorPage(1);
  }, [inspectorFilter]);

  // Fetch full-dataset paginated failures from backend when projectId exists
  useEffect(() => {
    if (!inspectingField?.field || !state.projectId) {
      setInspectorServerData(null);
      setInspectorLoading(false);
      return;
    }

    const controller = new AbortController();
    setInspectorLoading(true);

    const qs = new URLSearchParams();
    qs.set('project_id', state.projectId);
    qs.set('field', String(inspectingField.field));
    if (state.obj) qs.set('target_object', state.obj);
    qs.set('mock_cycle', state.activeMock || 'mock-0');
    if (activeSourceObj?.id) qs.set('source_id', activeSourceObj.id);
    qs.set('is_mandatory', String(Boolean(inspectingField.is_mandatory)));
    qs.set('severity', inspectorFilter);
    qs.set('page', String(inspectorPage));
    qs.set('page_size', String(INSPECTOR_PAGE_SIZE));

    const base = import.meta.env.VITE_BACKEND_URL || '';
    fetch(`${base}/api/sap/extract/field-failures?${qs.toString()}`, {
      signal: controller.signal,
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (controller.signal.aborted) return;
        if (data && (data.status === 'ok' || data.status === 'success')) {
          setInspectorServerData({
            rows: data.rows || [],
            total_rows: Number(data.total_rows ?? 0),
            all_defects_count: Number(data.all_defects_count ?? 0),
            critical_count: Number(data.critical_count ?? 0),
            warning_count: Number(data.warning_count ?? 0),
            dataset_total_rows: Number(data.dataset_total_rows ?? 0),
          });
        } else {
          setInspectorServerData(null);
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          console.error('Failed to fetch field failures:', err);
          setInspectorServerData(null);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setInspectorLoading(false);
        }
      });

    return () => controller.abort();
  }, [
    inspectingField?.field,
    inspectingField?.is_mandatory,
    state.projectId,
    state.obj,
    state.activeMock,
    activeSourceObj?.id,
    inspectorFilter,
    inspectorPage,
  ]);

  // Dynamically determine key fields from Database Schema and Mappings (No hardcoding)
  const isKeyField = useCallback((fieldName: string) => {
    if (!fieldName) return false;
    const fLower = String(fieldName).toLowerCase().trim();
    const shortName = fLower.split('.').pop() || fLower;

    // 1. Get database schema definition for the active target object
    const targetObjSchema = OBJS[state.obj];
    const schemaKeyFields = (targetObjSchema?.fields || [])
      .filter(f => f.key)
      .map(f => f.n.toLowerCase());

    // Check if field is directly the target schema key (e.g. KUNNR / LIFNR / MATNR)
    if (schemaKeyFields.includes(fLower) || schemaKeyFields.includes(shortName)) {
      return true;
    }

    // 2. Check if source field is mapped to the schema mandatory key field in AI Mapping
    const keyMapping = state.mapping.find(m => {
      const sapLower = (m.sap || '').toLowerCase();
      const sapShort = sapLower.split('.').pop() || sapLower;
      return schemaKeyFields.includes(sapLower) || schemaKeyFields.includes(sapShort);
    });

    if (keyMapping) {
      const srcLower = (keyMapping.src || '').toLowerCase();
      const srcShort = srcLower.split('.').pop() || srcLower;
      if (fLower === srcLower || shortName === srcShort) {
        return true;
      }
    }

    // 3. Check if field was configured as primary key in Step 1 joinConfig
    if (state.joinConfig?.base_file) {
      const baseKeys = (state.joinConfig.joins || []).flatMap(j => {
        const kps = j.key_pairs?.length ? j.key_pairs : (j.base_key ? [{ base_key: j.base_key, join_key: j.join_key }] : []);
        return kps.map((kp: any) => (kp.base_key || '').toLowerCase());
      });
      if (baseKeys.some(bk => bk === fLower || bk === shortName)) {
        return true;
      }
    }

    return false;
  }, [state.obj, state.mapping, state.joinConfig]);

  // Helper to extract crisp, meaningful record key field name & ID value from row dynamically (never row ID)
  const getRowIdentifier = useCallback((row: any, _idx: number, fallbackId?: string) => {
    if (fallbackId && fallbackId.trim() && !['nan', 'none', 'null', '<null / empty>', 'undefined'].includes(fallbackId.trim().toLowerCase()) && !/^row\s*#?\d+$/i.test(fallbackId.trim()) && !/^#\d+$/.test(fallbackId.trim())) {
      const parts = fallbackId.split(':');
      if (parts.length > 1) {
        const kPart = parts[0].trim();
        const vPart = parts.slice(1).join(':').trim();
        if (kPart.toLowerCase() !== 'row' && !/^#\d+$/.test(vPart)) {
          return { keyField: kPart, keyValue: vPart, label: fallbackId.trim() };
        }
      } else {
        return { keyField: 'Key', keyValue: fallbackId.trim(), label: fallbackId.trim() };
      }
    }
    if (!row) return { keyField: 'Unkeyed', keyValue: '(Blank Record)', label: 'Unkeyed: (Blank Record)' };

    // 1. Check mapped source key(s) from active database schema & join config
    const targetObjSchema = OBJS[state.obj];
    const schemaKeyFields = (targetObjSchema?.fields || [])
      .filter(f => f.key)
      .map(f => f.n.toLowerCase());

    const keyMappings = state.mapping.filter(m => {
      const sapLower = (m.sap || '').toLowerCase();
      const sapShort = sapLower.split('.').pop() || sapLower;
      return schemaKeyFields.includes(sapLower) || schemaKeyFields.includes(sapShort);
    });

    const joinBaseKeys = (state.joinConfig?.joins || []).flatMap(j => {
      const kps = j.key_pairs?.length ? j.key_pairs : (j.base_key ? [{ base_key: j.base_key, join_key: j.join_key }] : []);
      return kps.map((kp: any) => kp.base_key).filter(Boolean);
    });

    const candidateKeys = [
      ...keyMappings.map(m => m.src),
      ...joinBaseKeys,
      ...schemaKeyFields
    ].filter(Boolean);

    // Collect all matched key values from row
    const foundKeyPairs: { field: string; value: string }[] = [];
    const usedCands = new Set<string>();

    for (const cand of candidateKeys) {
      if (!cand) continue;
      const candLower = cand.toLowerCase();
      const candShort = candLower.split('.').pop() || candLower;
      if (usedCands.has(candShort)) continue;

      for (const k of Object.keys(row)) {
        if (k.startsWith('_')) continue;
        const kLower = k.toLowerCase();
        const kShort = kLower.split('.').pop() || kLower;
        if (kLower === candLower || kShort === candShort || kLower.endsWith(`.${candShort}`)) {
          const v = String(row[k] ?? '').trim();
          if (v && !['nan', 'none', 'null', '<null / empty>', 'undefined'].includes(v.toLowerCase())) {
            foundKeyPairs.push({ field: k, value: v });
            usedCands.add(candShort);
            break;
          }
        }
      }
    }

    if (foundKeyPairs.length > 0) {
      if (foundKeyPairs.length === 1) {
        return {
          keyField: foundKeyPairs[0].field,
          keyValue: foundKeyPairs[0].value,
          label: `${foundKeyPairs[0].field}: ${foundKeyPairs[0].value}`
        };
      }
      const compositeFields = foundKeyPairs.map(kp => kp.field).join(' + ');
      const compositeValues = foundKeyPairs.map(kp => kp.value).join(' · ');
      const compositeLabel = foundKeyPairs.map(kp => `${kp.field}: ${kp.value}`).join(' | ');
      return {
        keyField: compositeFields,
        keyValue: compositeValues,
        label: compositeLabel
      };
    }

    // 2. Fallback to first non-empty descriptive non-internal column in row
    for (const k of Object.keys(row)) {
      if (k.startsWith('_')) continue;
      const v = String(row[k] ?? '').trim();
      if (v && !['nan', 'none', 'null', '<null / empty>', 'undefined'].includes(v.toLowerCase())) {
        const disp = v.length > 30 ? `${v.slice(0, 30)}…` : v;
        return { keyField: k, keyValue: disp, label: `${k}: ${disp}` };
      }
    }

    return { keyField: 'Unkeyed', keyValue: '(Blank Record)', label: 'Unkeyed: (Blank Record)' };
  }, [state.obj, state.mapping, state.joinConfig]);

  // Derive detailed failing records per field with robust data source resolution
  const getFieldFailingRecords = useCallback((fieldRow: any) => {
    if (!fieldRow) return [];

    // Check all possible data stores
    const dataset = (state.extracted && state.extracted.length > 0)
      ? state.extracted
      : (state.rawData && state.rawData.length > 0 ? state.rawData : (state.uploadedData || []));

    const col = String(fieldRow.field || '');
    const isMandatory = Boolean(fieldRow.is_mandatory);

    if (fieldRow.failing_records && Array.isArray(fieldRow.failing_records) && fieldRow.failing_records.length > 0) {
      return fieldRow.failing_records.map((r: any, i: number) => {
        const rowIdx = (typeof r.row_index === 'number' ? r.row_index : i + 1) - 1;
        const correspondingRow = dataset[rowIdx];
        const rawKf = String(r.key_field || '').trim();
        const rawKv = String(r.key_value || '').trim();
        const isRowFallback = !rawKf || rawKf.toLowerCase() === 'row' || /^#\d+$/.test(rawKv);
        const idObj = getRowIdentifier(correspondingRow, rowIdx, isRowFallback ? undefined : r.record_id);
        const cleanVal = String(r.value ?? '') === '<NULL / EMPTY>' ? '' : String(r.value ?? '');
        return {
          ...r,
          value: cleanVal,
          key_field: isRowFallback ? idObj.keyField : rawKf,
          key_value: isRowFallback ? idObj.keyValue : rawKv,
          record_id: idObj.label,
          target_field: r.target_field || r.field || col
        };
      });
    }

    if (!dataset || dataset.length === 0) return [];

    const extractVal = (row: any) => {
      if (!row) return '';
      if (row[col] !== undefined && row[col] !== null) return String(row[col]);

      const colShort = col.split('.').pop() || col;
      if (row[colShort] !== undefined && row[colShort] !== null) return String(row[colShort]);

      // Search in mapping
      const m = state.mapping.find(map => map.src === col || map.sap === col || map.src?.endsWith(`.${colShort}`) || map.sap?.endsWith(`.${colShort}`));
      if (m) {
        if (m.src && row[m.src] !== undefined && row[m.src] !== null) return String(row[m.src]);
        const mSrcShort = m.src?.split('.').pop();
        if (mSrcShort && row[mSrcShort] !== undefined && row[mSrcShort] !== null) return String(row[mSrcShort]);
        if (m.sap && row[m.sap] !== undefined && row[m.sap] !== null) return String(row[m.sap]);
        const mSapShort = m.sap?.split('.').pop();
        if (mSapShort && row[mSapShort] !== undefined && row[mSapShort] !== null) return String(row[mSapShort]);
      }

      // Case-insensitive lookup
      const colLower = col.toLowerCase();
      const colShortLower = colShort.toLowerCase();
      for (const k of Object.keys(row)) {
        const kLower = k.toLowerCase();
        if (kLower === colLower || kLower === colShortLower || kLower.endsWith(`.${colShortLower}`)) {
          if (row[k] !== undefined && row[k] !== null) return String(row[k]);
        }
      }

      return '';
    };

    const records: any[] = [];

    dataset.forEach((row: any, idx: number) => {
      const rawVal = extractVal(row);
      const valStr = String(rawVal);
      const valClean = valStr.trim();
      const idObj = getRowIdentifier(row, idx);

      if (valClean === '') {
        if (isMandatory) {
          records.push({
            key_field: idObj.keyField,
            key_value: idObj.keyValue,
            record_id: idObj.label,
            target_field: col,
            value: '',
            issue: `Missing Mandatory Field [${col}] (Required in S/4HANA target schema)`,
            issue_type: 'MISSING_MANDATORY',
            severity: 'CRITICAL',
            remediation: 'Provide default value or enrich source record'
          });
        } else if (fieldRow.null_count > 0 && fieldRow.status === 'CRITICAL') {
          records.push({
            key_field: idObj.keyField,
            key_value: idObj.keyValue,
            record_id: idObj.label,
            target_field: col,
            value: '',
            issue: `High Null Rate on [${col}] (>50% missing values in extract)`,
            issue_type: 'NULL_RATE',
            severity: 'CRITICAL',
            remediation: 'Verify if field should be mapped or populated from secondary source'
          });
        }
      } else {
        // Untrimmed whitespace
        if (valStr !== valClean) {
          records.push({
            key_field: idObj.keyField,
            key_value: idObj.keyValue,
            record_id: idObj.label,
            target_field: col,
            value: `"${valStr}"`,
            issue: `Untrimmed whitespace on [${col}] (Contains ${valStr.length - valClean.length} leading/trailing space(s))`,
            issue_type: 'WHITESPACE',
            severity: 'WARNING',
            remediation: 'Auto-corrected via TRIM transform in Harmonize step'
          });
        }

        // Length > 40 overflow
        if (valStr.length > 40) {
          records.push({
            key_field: idObj.keyField,
            key_value: idObj.keyValue,
            record_id: idObj.label,
            target_field: col,
            value: valStr,
            issue: `Length exceeded on [${col}]: ${valStr.length} chars (Standard SAP limit: 40 chars)`,
            issue_type: 'LENGTH_OVERFLOW',
            severity: 'WARNING',
            remediation: 'Apply SUBSTRING transform or map to extended text field'
          });
        }
      }
    });

    return records;
  }, [state.extracted, state.rawData, state.uploadedData, state.headers, state.mapping, getRowIdentifier]);

  // Deep Detailed Failure Audit CSV Export
  const exportDetailedCSV = () => {
    try {
      const allFailures: any[] = [];
      const dataset = (state.extracted && state.extracted.length > 0)
        ? state.extracted
        : (state.rawData && state.rawData.length > 0 ? state.rawData : (state.uploadedData || []));

      edaStats.forEach((fieldRow: any) => {
        const fails = getFieldFailingRecords(fieldRow);
        fails.forEach((f: any) => {
          const rowIdx = (typeof f.row_index === 'number' ? f.row_index : 1) - 1;
          const correspondingRow = dataset[rowIdx];
          const rawKf = String(f.key_field || '').trim();
          const rawKv = String(f.key_value || '').trim();
          const needFallback = !rawKf || rawKf.toLowerCase() === 'row' || !rawKv || /^#\d+$/.test(rawKv);
          const idObj = getRowIdentifier(correspondingRow, rowIdx, needFallback ? undefined : (f.record_id || f.key_value));

          const keyField = needFallback ? idObj.keyField : rawKf;
          const keyValue = needFallback ? idObj.keyValue : rawKv;
          const offVal = (!f.value || f.value === '<NULL / EMPTY>') ? '(empty)' : f.value;

          allFailures.push({
            key_field: keyField,
            key_value: keyValue,
            target_field: f.target_field || fieldRow.field,
            is_mandatory: fieldRow.is_mandatory ? 'YES' : 'NO',
            offending_value: offVal,
            issue_type: f.issue_type,
            issue_description: f.issue,
            severity: f.severity,
            remediation: f.remediation
          });
        });
      });

      if (allFailures.length === 0) {
        toast('No failing records or format anomalies detected!', 'ok');
        return;
      }

      const formatCSV = (val: any, isKey = false) => {
        if (val === null || val === undefined) return '""';
        const str = String(val).trim();
        // Wrap as ="..." so Excel opens it with exact text & leading zeroes preserved
        if (isKey || (/^0\d+$/.test(str) && str.length > 1)) {
          return `="${str.replace(/"/g, '""')}"`;
        }
        return `"${str.replace(/"/g, '""')}"`;
      };

      const headers = ['Key Field Name', 'Record Key Value', 'Defective Field Name', 'Mandatory', 'Offending Data Value', 'Issue Type', 'Issue Description', 'Severity', 'Recommended Remediation'];
      const csvRows = [
        headers.join(','),
        ...allFailures.map(f => [
          formatCSV(f.key_field),
          formatCSV(f.key_value, true),
          formatCSV(f.target_field),
          f.is_mandatory,
          formatCSV(f.offending_value),
          formatCSV(f.issue_type),
          formatCSV(f.issue_description),
          f.severity,
          formatCSV(f.remediation)
        ].join(','))
      ];

      dl(csvRows.join('\n'), `Data_Quality_Failure_Audit_${state.obj}.csv`, 'text/csv');
      toast(`Exported ${allFailures.length} detailed failing records to CSV!`, 'ok');
    } catch (err: any) {
      console.error(err);
      toast('Failed to export failure audit CSV', 'err');
    }
  };

  // Comprehensive Deep Vector PDF Generator
  const exportToPDF = () => {
    try {
      const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
      const pageWidth = doc.internal.pageSize.getWidth();

      // Palette
      const primaryColor = [14, 116, 144]; // Deep Teal
      const darkText = [30, 41, 59];
      const lightBg = [248, 250, 252];
      const tableHeaderBg = [230, 238, 245]; // Darkened elegant table header
      const tableAltRowBg = [245, 248, 251]; // Alternate row darkening

      // Header Banner
      doc.setFillColor(primaryColor[0], primaryColor[1], primaryColor[2]);
      doc.rect(0, 0, pageWidth, 28, 'F');

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(16);
      doc.setTextColor(255, 255, 255);
      doc.text('SAP Migration Studio — Data Quality Report', 14, 14);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(9);
      const rowCount = Math.max(activeTotalRows, reportMetrics.totalRecords || 0, state.extracted.length, state.rawData.length, 0);
      doc.text(`Generated: ${new Date().toLocaleDateString()} | Target Object: ${state.obj} | ${rowCount} Records`, 14, 22);

      let yPos = 36;

      // Executive Title
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(14);
      doc.setTextColor(darkText[0], darkText[1], darkText[2]);
      doc.text(reportMetrics.title || `Data Quality Intelligence Report: ${state.obj} Master Data`, 14, yPos);
      yPos += 8;

      // Scorecard Box
      doc.setFillColor(lightBg[0], lightBg[1], lightBg[2]);
      doc.roundedRect(14, yPos, pageWidth - 28, 22, 3, 3, 'F');

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(11);
      doc.setTextColor(primaryColor[0], primaryColor[1], primaryColor[2]);
      doc.text(`Overall Data Readiness Score: ${reportMetrics.score} / 100  (Grade ${reportMetrics.grade})`, 20, yPos + 9);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(9);
      doc.setTextColor(100, 116, 139);
      doc.text(`Total Records: ${rowCount}  |  Mapped Fields: ${reportMetrics.totalFields || edaStats.length}  |  Healthy: ${reportMetrics.healthy}  |  Warning: ${reportMetrics.warning}  |  Critical: ${reportMetrics.critical}`, 20, yPos + 16);

      yPos += 28;

      // Section 1: Executive Summary
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(11);
      doc.setTextColor(darkText[0], darkText[1], darkText[2]);
      doc.text('1. Executive Summary', 14, yPos);
      yPos += 6;

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(9.5);
      doc.setTextColor(71, 85, 105);
      const summaryText = aiSummary?.executive_summary || reportMetrics.summary || 'Exploratory Data Analysis and validation report.';
      const splitSummary = doc.splitTextToSize(summaryText, pageWidth - 28);
      doc.text(splitSummary, 14, yPos);
      yPos += (splitSummary.length * 4.5) + 6;

      // Section 2: Critical Risks
      const riskList = aiSummary?.critical_warnings || reportMetrics.warnings || [];
      if (riskList.length > 0) {
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(11);
        doc.setTextColor(220, 38, 38);
        doc.text('2. Critical Data Quality & Migration Risks', 14, yPos);
        yPos += 6;

        doc.setFont('helvetica', 'normal');
        doc.setFontSize(9);
        doc.setTextColor(127, 29, 29);

        riskList.forEach((w: string) => {
          const cleanW = w.replace(/^\*\*(.*?)\*\*/, '$1').replace(/^\*/, '').trim();
          const splitW = doc.splitTextToSize(`•  ${cleanW}`, pageWidth - 32);
          if (yPos > 270) { doc.addPage(); yPos = 20; }
          doc.text(splitW, 18, yPos);
          yPos += (splitW.length * 4) + 2;
        });
        yPos += 4;
      }

      // Section 3: Recommendations / Action Plan
      const recList = aiSummary?.recommendations || reportMetrics.recommendations || [];
      if (recList.length > 0) {
        if (yPos > 250) { doc.addPage(); yPos = 20; }
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(11);
        doc.setTextColor(darkText[0], darkText[1], darkText[2]);
        doc.text('3. Recommended Action Plan', 14, yPos);
        yPos += 6;

        doc.setFont('helvetica', 'normal');
        doc.setFontSize(9);
        doc.setTextColor(71, 85, 105);

        recList.forEach((r: string, idx: number) => {
          const cleanR = r.replace(/^\*\*(.*?)\*\*/, '$1').replace(/^\*/, '').trim();
          const splitR = doc.splitTextToSize(`${idx + 1}. ${cleanR}`, pageWidth - 32);
          if (yPos > 270) { doc.addPage(); yPos = 20; }
          doc.text(splitR, 18, yPos);
          yPos += (splitR.length * 4) + 2;
        });
        yPos += 6;
      }

      // Section 4: Field Quality Matrix Table
      if (yPos > 210) { doc.addPage(); yPos = 20; }

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(11);
      doc.setTextColor(darkText[0], darkText[1], darkText[2]);
      doc.text('4. Field Completeness & Quality Matrix', 14, yPos);
      yPos += 8;

      // Table Header
      doc.setFillColor(tableHeaderBg[0], tableHeaderBg[1], tableHeaderBg[2]);
      doc.rect(14, yPos, pageWidth - 28, 7, 'F');

      doc.setFontSize(8.5);
      doc.setTextColor(71, 85, 105);
      doc.text('Field Name', 18, yPos + 5);
      doc.text('Null Count', 85, yPos + 5);
      doc.text('Null %', 115, yPos + 5);
      doc.text('Completeness %', 142, yPos + 5);
      doc.text('Status', 178, yPos + 5);
      yPos += 7;

      doc.setFont('helvetica', 'normal');
      edaStats.forEach((stat: any, index: number) => {
        if (yPos > 275) {
          doc.addPage();
          yPos = 20;
        }

        if (index % 2 === 1) {
          doc.setFillColor(tableAltRowBg[0], tableAltRowBg[1], tableAltRowBg[2]);
          doc.rect(14, yPos, pageWidth - 28, 6, 'F');
        }

        const nullPct = stat.null_percentage ?? 0;
        const compPct = (100 - nullPct).toFixed(1);
        const status = stat.status || (nullPct <= 10 ? 'HEALTHY' : nullPct <= 50 ? 'WARNING' : 'CRITICAL');

        doc.setTextColor(darkText[0], darkText[1], darkText[2]);
        doc.text(String(stat.field).substring(0, 30), 18, yPos + 4.5);
        doc.text(String(stat.null_count ?? Math.round((nullPct / 100) * rowCount)), 85, yPos + 4.5);
        doc.text(`${nullPct}%`, 115, yPos + 4.5);
        doc.text(`${compPct}%`, 142, yPos + 4.5);

        if (status === 'HEALTHY') doc.setTextColor(16, 185, 129);
        else if (status === 'WARNING') doc.setTextColor(245, 158, 11);
        else doc.setTextColor(239, 68, 68);

        doc.text(status, 178, yPos + 4.5);
        yPos += 6;
      });

      // SECTION 5: DEEP DIVE FAILING DATA & ANOMALY REGISTRY (ROW LEVEL AUDIT)
      const fieldsWithFailures = edaStats.filter((f: any) => (f.format_anomaly_count > 0) || (f.is_mandatory && f.null_count > 0) || f.status === 'CRITICAL');
      if (fieldsWithFailures.length > 0) {
        doc.addPage();
        yPos = 20;

        doc.setFont('helvetica', 'bold');
        doc.setFontSize(12);
        doc.setTextColor(darkText[0], darkText[1], darkText[2]);
        doc.text('5. Detailed Anomaly & Failing Data Registry (Row-Level Audit)', 14, yPos);
        yPos += 8;

        fieldsWithFailures.forEach((fieldRow: any) => {
          const failures = getFieldFailingRecords(fieldRow);
          if (failures.length === 0) return;

          if (yPos > 245) {
            doc.addPage();
            yPos = 20;
          }

          // Field Box Header
          doc.setFillColor(tableHeaderBg[0], tableHeaderBg[1], tableHeaderBg[2]);
          doc.rect(14, yPos, pageWidth - 28, 7, 'F');
          doc.setFont('helvetica', 'bold');
          doc.setFontSize(9);
          doc.setTextColor(primaryColor[0], primaryColor[1], primaryColor[2]);
          const firstFailKeyField = failures[0]?.key_field || 'Primary Key';
          doc.text(`Field: ${fieldRow.field} (${failures.length} Defects) — Evaluated with Record Key [${firstFailKeyField}]`, 18, yPos + 5);
          yPos += 8;

          // Failure Table Header
          doc.setFillColor(tableAltRowBg[0], tableAltRowBg[1], tableAltRowBg[2]);
          doc.rect(14, yPos, pageWidth - 28, 5.5, 'F');
          doc.setFontSize(7.5);
          doc.setTextColor(100, 116, 139);
          doc.text('Row', 16, yPos + 4);
          doc.text(`Key (${firstFailKeyField})`, 26, yPos + 4);
          doc.text(`Field [${fieldRow.field}] Value`, 65, yPos + 4);
          doc.text('Defect Description', 120, yPos + 4);
          doc.text('Severity', 178, yPos + 4);
          yPos += 6;

          // Rows
          doc.setFont('helvetica', 'normal');
          const sampleFails = failures.slice(0, 10);
          sampleFails.forEach((f: any, fIdx: number) => {
            if (yPos > 275) {
              doc.addPage();
              yPos = 20;
            }

            if (fIdx % 2 === 1) {
              doc.setFillColor(tableAltRowBg[0], tableAltRowBg[1], tableAltRowBg[2]);
              doc.rect(14, yPos, pageWidth - 28, 5, 'F');
            }

            doc.setFontSize(7.5);
            doc.setTextColor(darkText[0], darkText[1], darkText[2]);
            doc.text(String(f.row_index), 16, yPos + 3.5);
            doc.text(String(f.key_value || f.record_id || f.row_index).substring(0, 18), 26, yPos + 3.5);
            doc.text(String(f.value).substring(0, 26), 65, yPos + 3.5);
            doc.text(String(f.issue).substring(0, 36), 120, yPos + 3.5);

            if (f.severity === 'CRITICAL') doc.setTextColor(220, 38, 38);
            else doc.setTextColor(217, 119, 6);
            doc.text(f.severity, 178, yPos + 3.5);

            yPos += 5;
          });

          if (failures.length > 10) {
            doc.setFontSize(7);
            doc.setTextColor(140, 150, 160);
            doc.text(`... and ${failures.length - 10} more failing rows (See exported CSV for complete row-by-row log)`, 18, yPos + 3.5);
            yPos += 5.5;
          }

          yPos += 4;
        });
      }

      doc.save(`Data_Quality_Deep_Report_${state.obj}.pdf`);
      toast('Comprehensive Vector PDF Report exported successfully!', 'ok');
    } catch (err: any) {
      console.error(err);
      toast('Failed to generate PDF report', 'err');
    }
  };

  return (
    <PageLayout>
      <PageGrid>

        {/* Main Column */}
        <GridCol span={12}>
          <PageHeader title="Step 3 — Data Extraction" subtitle="Pull legacy data and validate against Mapping schemas">
            <Button variant="secondary" icon={<ArrowLeft className="w-3.5 h-3.5" />} onClick={() => navigate('/mapping')}>Back</Button>
            <div title={state.mapping.length === 0 ? "You must complete Step 2 (AI Mapping) before extracting data." : ""}>
              <Button variant="cyan" icon={<RefreshCw className="w-3.5 h-3.5" />} onClick={doExtract} disabled={state.mapping.length === 0}>Run Extraction</Button>
            </div>
            <div title={!has ? "Run an extraction first before saving." : ""}>
              <Button variant="secondary" icon={<Save className="w-3.5 h-3.5" />} onClick={saveDataToDB} disabled={!has}>Save Data</Button>
            </div>
            <div title={!state.isDataSaved ? "You must save your data before proceeding to Step 4." : ""}>
              <Button variant="primary" icon={<ArrowRight className="w-3.5 h-3.5" />} onClick={() => navigate('/harmonize')} disabled={!state.isDataSaved}>Next: Harmonize</Button>
            </div>
          </PageHeader>

          {/* MULTI-SOURCE TAB SWITCHER FOR REPORTS & STRUCTURE TABLES */}
          {hasMultiSources && (
            <div className="flex items-center gap-2 mb-6 p-2 rounded-xl bg-[var(--bg-secondary)] border border-[var(--border)] overflow-x-auto shadow-xs">
              <span className="text-[11px] font-mono uppercase tracking-wider text-[var(--text-tertiary)] px-2 font-bold shrink-0">
                View Source:
              </span>
              <button
                onClick={() => setSelectedSourceTab('ALL')}
                className={`flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-[12px] font-semibold transition-all cursor-pointer whitespace-nowrap ${
                  selectedSourceTab === 'ALL'
                    ? "bg-primary-500 text-white shadow-xs"
                    : "bg-[var(--bg-tertiary)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Database className="w-3.5 h-3.5" />
                <span>All Sources (Consolidated)</span>
                <Badge variant={activeTotalRows > 0 ? "cyan" : "neutral"} className={selectedSourceTab === 'ALL' ? "bg-white/20 text-white border-white/30" : ""}>
                  {Math.max(state.extracted.length, state.totalCounts?.extracted || 0)} rows
                </Badge>
              </button>
              {selectedSources.map((src) => {
                const rowCount = Math.max(src.extractedRows?.length || 0, src.totalRows || 0);
                const isTabActive = selectedSourceTab === src.id;
                return (
                  <button
                    key={src.id}
                    onClick={() => setSelectedSourceTab(src.id)}
                    className={`flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-[12px] font-semibold transition-all cursor-pointer whitespace-nowrap ${
                      isTabActive
                        ? "bg-primary-500 text-white shadow-xs"
                        : "bg-[var(--bg-tertiary)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <span>{src.name}</span>
                    <Badge variant={rowCount > 0 ? "green" : "neutral"} className={isTabActive ? "bg-white/20 text-white border-white/30" : ""}>
                      {rowCount > 0 ? `${rowCount} rows` : "0 rows"}
                    </Badge>
                  </button>
                );
              })}
            </div>
          )}

          {has && (
            <StatsGrid cols={3}>
              <StatBox
                value={activeTotalRows}
                label="Records Extracted"
                subtitle={`Source rows (${activeSourceTitle})`}
                color="var(--color-primary-500)"
                icon={<Database className="w-5 h-5 text-blue-500" />}
              />
              <StatBox
                value={activeTables.length}
                label="Target Structure Tables"
                subtitle="SAP relational entities"
                color="var(--color-teal)"
                icon={<Columns3 className="w-5 h-5 text-teal-500" />}
              />
              <StatBox
                value={activeMappings.length}
                label="Fields Mapped"
                subtitle="Target field mappings"
                color="var(--color-success)"
                icon={<CheckCircle2 className="w-5 h-5 text-emerald-500" />}
              />
            </StatsGrid>
          )}

          {/* ───────────────────────────────────────────────────── */}
          {/*     DATA QUALITY INTELLIGENCE REPORT (FULL WIDTH)    */}
          {/* ───────────────────────────────────────────────────── */}
          {(aiSummary || edaStats.length > 0) && (
            <div ref={reportRef} className="mt-8 mb-12 space-y-6">

              {/* ── Main Executive Container ── */}
              <div className="bg-[var(--bg-tertiary)]/40 border border-[var(--border)] rounded-2xl p-6 shadow-xl backdrop-blur-sm space-y-6">

                {/* ── Top Bar Header ── */}
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 pb-4 border-b border-[var(--border)]">
                  <div className="flex items-center gap-3.5">
                    <div className="p-3 rounded-2xl bg-indigo-500/10 border border-indigo-500/20 text-indigo-500 shadow-sm shrink-0">
                      <Activity className="w-6 h-6" />
                    </div>
                    <div>
                      <div className="flex items-center gap-2.5 flex-wrap">
                        <h2 className="text-xl font-extrabold tracking-tight text-[var(--text-primary)]">
                          {activeSourceTitle} — Data Quality Intelligence Report
                        </h2>
                        <span className="text-[10px] px-2.5 py-0.5 rounded-full font-mono font-bold bg-emerald-500/10 text-emerald-500 border border-emerald-500/20 shadow-sm">
                          Grade {reportMetrics.grade} · {reportMetrics.score}/100 Score
                        </span>
                        {activeSourceObj && (
                          <Badge variant="blue">{activeSourceObj.type}</Badge>
                        )}
                      </div>
                      <div className="flex items-center gap-3 text-[11px] text-[var(--text-secondary)] mt-1 font-medium">
                        <span className="flex items-center gap-1"><Layers className="w-3.5 h-3.5 text-indigo-500" /> Target Object: <strong className="text-[var(--text-primary)]">{state.obj}</strong></span>
                        <span>•</span>
                        <span className="flex items-center gap-1"><FileSpreadsheet className="w-3.5 h-3.5 text-teal-500" /> <strong className="text-[var(--text-primary)]">{activeTotalRows}</strong> Records Analyzed</span>
                        <span>•</span>
                        <span>{reportMetrics.totalFields || edaStats.length} Mapped Fields</span>
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <Button variant="secondary" size="sm" icon={<Download className="w-3.5 h-3.5 text-indigo-500" />} onClick={exportToPDF}>
                      Export Vector PDF
                    </Button>
                    <Button variant="secondary" size="sm" icon={<Download className="w-3.5 h-3.5 text-teal-500" />} onClick={exportDetailedCSV}>
                      Export CSV
                    </Button>
                  </div>
                </div>

                {/* ── Executive Scorecard Cards ── */}
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                  <div className="bg-[var(--bg-primary)] border border-[var(--border)] rounded-xl p-4 shadow-sm border-l-4 border-l-indigo-500 flex items-center justify-between">
                    <div>
                      <div className="text-[10px] font-mono uppercase tracking-wider text-[var(--text-tertiary)] mb-1">Readiness Score</div>
                      <div className="text-2xl font-black text-indigo-500 font-mono leading-none">{reportMetrics.score}<span className="text-xs font-normal text-[var(--text-tertiary)]"> / 100</span></div>
                      <div className="text-[10px] text-[var(--text-secondary)] mt-1.5 font-semibold">Grade {reportMetrics.grade} Rating</div>
                    </div>
                    <div className="w-10 h-10 rounded-xl bg-indigo-500/10 text-indigo-500 font-black text-base font-mono flex items-center justify-center border border-indigo-500/20">
                      {reportMetrics.grade}
                    </div>
                  </div>

                  <div className="bg-[var(--bg-primary)] border border-[var(--border)] rounded-xl p-4 shadow-sm border-l-4 border-l-emerald-500 flex items-center justify-between">
                    <div>
                      <div className="text-[10px] font-mono uppercase tracking-wider text-[var(--text-tertiary)] mb-1">Healthy Fields</div>
                      <div className="text-2xl font-black text-emerald-500 font-mono leading-none">{reportMetrics.healthy}</div>
                      <div className="text-[10px] text-[var(--text-tertiary)] mt-1.5">&lt;10% null rate</div>
                    </div>
                    <div className="p-2.5 rounded-xl bg-emerald-500/10 text-emerald-500 border border-emerald-500/20">
                      <CheckCircle2 className="w-5 h-5" />
                    </div>
                  </div>

                  <div className="bg-[var(--bg-primary)] border border-[var(--border)] rounded-xl p-4 shadow-sm border-l-4 border-l-amber-500 flex items-center justify-between">
                    <div>
                      <div className="text-[10px] font-mono uppercase tracking-wider text-[var(--text-tertiary)] mb-1">Warning Fields</div>
                      <div className="text-2xl font-black text-amber-500 font-mono leading-none">{reportMetrics.warning}</div>
                      <div className="text-[10px] text-[var(--text-tertiary)] mt-1.5">10% – 50% null rate</div>
                    </div>
                    <div className="p-2.5 rounded-xl bg-amber-500/10 text-amber-500 border border-amber-500/20">
                      <AlertTriangle className="w-5 h-5" />
                    </div>
                  </div>

                  <div className="bg-[var(--bg-primary)] border border-[var(--border)] rounded-xl p-4 shadow-sm border-l-4 border-l-red-500 flex items-center justify-between">
                    <div>
                      <div className="text-[10px] font-mono uppercase tracking-wider text-[var(--text-tertiary)] mb-1">Critical Fields</div>
                      <div className="text-2xl font-black text-red-500 font-mono leading-none">{reportMetrics.critical}</div>
                      <div className="text-[10px] text-[var(--text-tertiary)] mt-1.5">&gt;50% null rate</div>
                    </div>
                    <div className="p-2.5 rounded-xl bg-red-500/10 text-red-500 border border-red-500/20">
                      <ShieldAlert className="w-5 h-5" />
                    </div>
                  </div>
                </div>

                {/* ── Main Visual Analytics & Summary ── */}
                <div className="flex flex-col lg:flex-row gap-5 items-start">

                  {/* LEFT MAIN: Data Table & Scatter Plot */}
                  <div className="flex-1 space-y-4 min-w-0">

                    {/* Visual Analytics Container */}
                    <div className="bg-[var(--bg-primary)] border border-[var(--border)] rounded-xl p-5 shadow-sm space-y-4">

                      {/* Tab Header Bar */}
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-[var(--border)]">
                        <div className="flex items-center gap-2">
                          <BarChart2 className="w-4 h-4 text-indigo-500" />
                          <span className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-primary)]">
                            Field-Level Analytics & Data Intelligence
                          </span>
                        </div>

                        <div className="flex bg-[var(--bg-tertiary)] border border-[var(--border)] rounded-lg p-1 gap-1 text-[11px]">
                          <button
                            onClick={() => setActiveTab('table')}
                            className={`px-3 py-1 rounded-md font-medium transition-all cursor-pointer ${activeTab === 'table' ? 'bg-indigo-600 text-white shadow-sm' : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'}`}
                          >
                            Data Table
                          </button>
                          <button
                            onClick={() => setActiveTab('barcol')}
                            className={`px-3 py-1 rounded-md font-medium transition-all cursor-pointer ${activeTab === 'barcol' ? 'bg-indigo-600 text-white shadow-sm' : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'}`}
                          >
                            Field Quality
                          </button>
                          <button
                            onClick={() => setActiveTab('radar')}
                            className={`px-3 py-1 rounded-md font-medium transition-all cursor-pointer ${activeTab === 'radar' ? 'bg-indigo-600 text-white shadow-sm' : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'}`}
                          >
                            Quality Radar
                          </button>
                        </div>
                      </div>

                      {/* Primary Data Table */}
                      {activeTab === 'table' && (
                        <div className="space-y-3">
                          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                            <div className="relative flex-1 max-w-xs">
                              <Search className="w-3.5 h-3.5 absolute left-2.5 top-2.5 text-[var(--text-tertiary)]" />
                              <input
                                type="text"
                                placeholder="Filter field name..."
                                value={edaSearch}
                                onChange={(e) => setEdaSearch(e.target.value)}
                                className="w-full pl-8 pr-3 py-1.5 rounded-lg text-[11px] bg-[var(--bg-tertiary)] border border-[var(--border)] text-[var(--text-primary)] focus:outline-none focus:ring-1 focus:ring-indigo-500 font-mono"
                              />
                            </div>
                            <div className="flex items-center gap-2">
                              <span className="text-[10px] uppercase font-mono tracking-wider text-[var(--text-tertiary)]">Sort by:</span>
                              <select
                                value={edaSort}
                                onChange={(e: any) => setEdaSort(e.target.value)}
                                className="text-[11px] bg-[var(--bg-tertiary)] border border-[var(--border)] rounded-md px-2 py-1 text-[var(--text-primary)] outline-none"
                              >
                                <option value="default">Default Order</option>
                                <option value="null_desc">Highest Nulls (Missing)</option>
                                <option value="anomalies_desc">Highest Anomalies</option>
                                <option value="name">Alphabetical (A-Z)</option>
                              </select>
                            </div>
                          </div>

                          <div className="rounded-lg border border-[var(--border)] overflow-hidden">
                            <div className="overflow-x-auto">
                              <table className="w-full text-left text-[11.5px]">
                                <thead className="bg-[var(--bg-tertiary)] border-b border-[var(--border)] text-[var(--text-tertiary)] font-mono uppercase text-[9.5px]">
                                  <tr>
                                    <th className="py-2.5 px-3">Field</th>
                                    <th className="py-2.5 px-3 min-w-[130px]">Populated vs Null</th>
                                    <th className="py-2.5 px-3">Uniques</th>
                                    <th className="py-2.5 px-3 min-w-[160px]">Format Anomalies (Count & Details)</th>
                                    <th className="py-2.5 px-3">Status</th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-[var(--border)] font-mono">
                                  {pagedEdaStats.length === 0 ? (
                                    <tr>
                                      <td colSpan={5} className="py-6 px-3 text-center text-xs text-[var(--text-tertiary)] font-sans">
                                        No fields match your filter.
                                      </td>
                                    </tr>
                                  ) : pagedEdaStats.map((row: any, i: number) => {
                                  const st = row.status || 'HEALTHY';
                                  const bc = st === 'HEALTHY' ? { bg: '#10b98115', txt: '#10b981', brd: '#10b98130' }
                                    : st === 'WARNING' ? { bg: '#f59e0b15', txt: '#f59e0b', brd: '#f59e0b30' }
                                      : { bg: '#ef444415', txt: '#ef4444', brd: '#ef444430' };

                                  const rowTotal = Math.max(
                                    (row.populated_count || 0) + (row.null_count || 0),
                                    activeTotalRows,
                                    1
                                  );
                                  const popPct = typeof row.completeness_pct === 'number'
                                    ? Math.min(100, Math.max(0, Math.round(row.completeness_pct)))
                                    : Math.min(100, Math.round(((row.populated_count || 0) / rowTotal) * 100));
                                  const nullPct = typeof row.null_percentage === 'number'
                                    ? Math.min(100, Math.max(0, Math.round(row.null_percentage)))
                                    : Math.max(0, 100 - popPct);

                                  return (
                                    <tr key={i} className="hover:bg-[var(--bg-tertiary)]/50 transition-colors">
                                      <td className="py-2 px-3 font-semibold text-[var(--text-primary)] whitespace-nowrap">
                                        <div className="flex items-center gap-1.5">
                                          {isKeyField(row.field) && (
                                            <span className="flex items-center gap-0.5 text-[8.5px] font-mono font-bold px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-600 dark:text-amber-400 border border-amber-500/30 shrink-0" title="Key Field / Primary Identifier">
                                              <Key className="w-2.5 h-2.5" /> KEY
                                            </span>
                                          )}
                                          <span>{row.field}</span>
                                        </div>
                                      </td>
                                      <td className="py-2 px-3">
                                        <div className="flex flex-col gap-1 w-full max-w-[130px]">
                                          <div className="flex justify-between text-[9px] text-[var(--text-tertiary)] uppercase tracking-wider">
                                            <span>{row.populated_count} Pop ({popPct}%)</span>
                                            <span>{row.null_count} Null</span>
                                          </div>
                                          <div className="w-full h-1.5 rounded-full bg-[var(--bg-tertiary)] overflow-hidden flex">
                                            <div className="h-full bg-emerald-500" style={{ width: `${popPct}%` }} />
                                            <div className="h-full bg-red-500" style={{ width: `${nullPct}%` }} />
                                          </div>
                                        </div>
                                      </td>
                                      <td className="py-2 px-3 text-[var(--text-secondary)]">
                                        <span className="font-semibold">{row.unique_count}</span>
                                        {row.is_constant && <span className="ml-1 text-[8.5px] text-purple-500 font-bold">(Const)</span>}
                                      </td>
                                      <td className="py-2 px-3">
                                        <div className="flex items-center gap-1.5 flex-wrap max-w-[220px]">
                                          {row.format_anomaly_count > 0 ? (
                                            <button
                                              type="button"
                                              onClick={() => setInspectingField(row)}
                                              className="bg-amber-500/15 hover:bg-amber-500/25 text-amber-600 dark:text-amber-400 font-bold px-2 py-0.5 rounded text-[9.5px] border border-amber-500/30 cursor-pointer transition-all hover:scale-105 flex items-center gap-1"
                                              title="Click to inspect failing records"
                                            >
                                              <Eye className="w-2.5 h-2.5" />
                                              {row.format_anomaly_count} rows
                                            </button>
                                          ) : (row.is_mandatory && row.null_count > 0) || row.failing_records?.length > 0 || row.status === 'CRITICAL' ? (
                                            <button
                                              type="button"
                                              onClick={() => setInspectingField(row)}
                                              className="bg-red-500/10 hover:bg-red-500/20 text-red-500 font-bold px-2 py-0.5 rounded text-[9.5px] border border-red-500/30 cursor-pointer transition-all hover:scale-105 flex items-center gap-1"
                                              title="Click to inspect missing mandatory / failing records"
                                            >
                                              <Eye className="w-2.5 h-2.5" />
                                              {row.null_count > 0 ? row.null_count : (row.failing_records_total || row.failing_records?.length || 0)} rows
                                            </button>
                                          ) : (
                                            <span className="text-emerald-500 font-semibold text-[9.5px]">0 (Clean)</span>
                                          )}
                                          {row.anomalies && row.anomalies.map((a: string, ai: number) => (
                                            <span
                                              key={ai}
                                              className="bg-[var(--bg-tertiary)] text-[var(--text-secondary)] px-1.5 py-0.5 rounded text-[8.5px] border border-[var(--border)]"
                                            >
                                              {a}
                                            </span>
                                          ))}
                                        </div>
                                      </td>
                                      <td className="py-2 px-3">
                                        <span style={{ fontSize: 9, padding: '2px 7px', borderRadius: 20, fontWeight: 700, background: bc.bg, color: bc.txt, border: `1px solid ${bc.brd}` }}>
                                          {st}
                                        </span>
                                      </td>
                                    </tr>
                                  );
                                })}
                                </tbody>
                              </table>
                            </div>
                            <TablePaginationFooter
                              currentPage={edaPage}
                              totalRows={displayEdaStats.length}
                              pageSize={EDA_PAGE_SIZE}
                              onPageChange={setEdaPage}
                              isFiltered={Boolean(edaSearch.trim())}
                              accentColor="indigo"
                            />
                          </div>
                        </div>
                      )}

                      {/* Chart 1: ECharts Stacked Bar Column — Field Quality Breakdown */}
                      {activeTab === 'barcol' && (() => {
                        const firstRow = displayEdaStats[0];
                        const total = Math.max(
                          firstRow ? (firstRow.populated_count || 0) + (firstRow.null_count || 0) : 0,
                          activeTotalRows,
                          reportMetrics.totalRecords || 0,
                          1
                        );
                        const barFields = [...displayEdaStats].slice(0, 20);
                        const fieldLabels = barFields.map((f: any) => f.field.length > 18 ? f.field.slice(0, 16) + '…' : f.field);

                        const barOption: any = {
                          color: ['#10b981', '#ef4444', '#f59e0b'],
                          tooltip: {
                            trigger: 'axis',
                            axisPointer: { type: 'shadow', shadowStyle: { color: 'rgba(99,102,241,0.06)' } },
                            backgroundColor: 'rgba(15,23,42,0.95)',
                            borderColor: 'rgba(99,102,241,0.3)',
                            borderWidth: 1,
                            textStyle: { color: '#e2e8f0', fontSize: 12 },
                            formatter: (params: any) => {
                              const idx = params[0]?.dataIndex;
                              const f = barFields[idx];
                              if (!f) return '';
                              const pop = f.populated_count || 0;
                              const nul = f.null_count || 0;
                              const ano = f.format_anomaly_count || 0;
                              const popPct = Math.round((pop / total) * 100);
                              const nulPct = Math.round((nul / total) * 100);
                              const anoPct = Math.round((ano / total) * 100);
                              return `<div style="font-weight:700;margin-bottom:6px;color:#a5b4fc;font-size:13px">${f.field}</div>
                            <div style="display:flex;align-items:center;gap:6px;margin:3px 0"><span style="width:8px;height:8px;border-radius:50%;background:#10b981;display:inline-block"></span> Populated: <b>${pop.toLocaleString()}</b> (${popPct}%)</div>
                            <div style="display:flex;align-items:center;gap:6px;margin:3px 0"><span style="width:8px;height:8px;border-radius:50%;background:#ef4444;display:inline-block"></span> Missing: <b>${nul.toLocaleString()}</b> (${nulPct}%)</div>
                            <div style="display:flex;align-items:center;gap:6px;margin:3px 0"><span style="width:8px;height:8px;border-radius:50%;background:#f59e0b;display:inline-block"></span> Anomalies: <b>${ano.toLocaleString()}</b> (${anoPct}%)</div>
                            <div style="margin-top:6px;padding-top:5px;border-top:1px solid rgba(148,163,184,0.2);font-size:11px;color:#94a3b8">Status: <b style="color:${f.status === 'HEALTHY' ? '#10b981' : f.status === 'WARNING' ? '#f59e0b' : '#ef4444'}">${f.status || 'HEALTHY'}</b></div>`;
                            }
                          },
                          legend: {
                            data: ['Populated', 'Missing (Null)', 'Format Anomalies'],
                            bottom: 0,
                            textStyle: { color: '#94a3b8', fontSize: 11 },
                            itemWidth: 14,
                            itemHeight: 10,
                            selectedMode: true
                          },
                          grid: {
                            left: '3%',
                            right: '4%',
                            top: 40,
                            bottom: 50,
                            containLabel: true
                          },
                          xAxis: {
                            type: 'category',
                            data: fieldLabels,
                            axisLabel: {
                              color: '#94a3b8',
                              fontSize: 10,
                              fontFamily: 'monospace',
                              rotate: barFields.length > 10 ? 35 : 0,
                              interval: 0
                            },
                            axisLine: { lineStyle: { color: 'rgba(148,163,184,0.15)' } },
                            axisTick: { show: false }
                          },
                          yAxis: {
                            type: 'value',
                            name: 'Record Count',
                            nameTextStyle: { color: '#64748b', fontSize: 10, fontFamily: 'monospace' },
                            axisLabel: {
                              color: '#94a3b8',
                              fontSize: 10,
                              formatter: (v: number) => v >= 1000 ? (v / 1000).toFixed(1) + 'k' : v
                            },
                            axisLine: { show: false },
                            splitLine: { lineStyle: { color: 'rgba(148,163,184,0.08)', type: 'dashed' } }
                          },
                          series: [
                            {
                              name: 'Populated',
                              type: 'bar',
                              stack: 'quality',
                              barMaxWidth: 32,
                              itemStyle: {
                                borderRadius: [0, 0, 0, 0],
                                color: {
                                  type: 'linear', x: 0, y: 0, x2: 0, y2: 1,
                                  colorStops: [
                                    { offset: 0, color: '#34d399' },
                                    { offset: 1, color: '#10b981' }
                                  ]
                                }
                              },
                              emphasis: {
                                itemStyle: { shadowBlur: 8, shadowColor: 'rgba(16,185,129,0.4)' }
                              },
                              data: barFields.map((f: any) => f.populated_count || 0)
                            },
                            {
                              name: 'Missing (Null)',
                              type: 'bar',
                              stack: 'quality',
                              barMaxWidth: 32,
                              itemStyle: {
                                borderRadius: [0, 0, 0, 0],
                                color: {
                                  type: 'linear', x: 0, y: 0, x2: 0, y2: 1,
                                  colorStops: [
                                    { offset: 0, color: '#f87171' },
                                    { offset: 1, color: '#ef4444' }
                                  ]
                                }
                              },
                              emphasis: {
                                itemStyle: { shadowBlur: 8, shadowColor: 'rgba(239,68,68,0.4)' }
                              },
                              data: barFields.map((f: any) => f.null_count || 0)
                            },
                            {
                              name: 'Format Anomalies',
                              type: 'bar',
                              stack: 'quality',
                              barMaxWidth: 32,
                              itemStyle: {
                                borderRadius: [4, 4, 0, 0],
                                color: {
                                  type: 'linear', x: 0, y: 0, x2: 0, y2: 1,
                                  colorStops: [
                                    { offset: 0, color: '#fbbf24' },
                                    { offset: 1, color: '#f59e0b' }
                                  ]
                                }
                              },
                              emphasis: {
                                itemStyle: { shadowBlur: 8, shadowColor: 'rgba(245,158,11,0.4)' }
                              },
                              data: barFields.map((f: any) => f.format_anomaly_count || 0)
                            }
                          ],
                          dataZoom: [
                            {
                              type: 'slider',
                              show: barFields.length > 12,
                              xAxisIndex: 0,
                              bottom: 30,
                              height: 16,
                              startValue: 0,
                              endValue: Math.min(14, barFields.length - 1),
                              borderColor: 'rgba(148,163,184,0.15)',
                              backgroundColor: 'rgba(15,23,42,0.3)',
                              fillerColor: 'rgba(99,102,241,0.15)',
                              handleStyle: { color: '#6366f1', borderColor: '#818cf8' },
                              textStyle: { color: '#94a3b8', fontSize: 9 },
                              dataBackground: {
                                lineStyle: { color: 'rgba(99,102,241,0.3)' },
                                areaStyle: { color: 'rgba(99,102,241,0.08)' }
                              }
                            },
                            { type: 'inside', xAxisIndex: 0 }
                          ],
                          toolbox: {
                            show: true,
                            right: 12,
                            top: 4,
                            feature: {
                              magicType: { type: ['stack', 'tiled'], title: { stack: 'Stacked', tiled: 'Side by Side' }, iconStyle: { borderColor: '#94a3b8' } },
                              saveAsImage: { title: 'Save', pixelRatio: 2, iconStyle: { borderColor: '#94a3b8' } },
                              restore: { title: 'Reset', iconStyle: { borderColor: '#94a3b8' } }
                            },
                            iconStyle: { borderColor: '#64748b' }
                          }
                        };

                        return (
                          <div className="space-y-3">
                            <div className="text-[11px] text-[var(--text-secondary)]">
                              Stacked bar breakdown of Populated, Missing, and Anomalies per field. Use the slider to scroll, toggle stacked/side-by-side with the toolbar, and click legend items to show/hide.
                            </div>
                            <div style={{ width: '100%', height: 420 }}>
                              <ReactECharts option={barOption} style={{ height: '100%', width: '100%' }} opts={{ renderer: 'svg' }} />
                            </div>
                          </div>
                        );
                      })()}

                      {/* Chart 2: ECharts Quality Radar — Multi-dimensional field quality spider */}
                      {activeTab === 'radar' && (() => {
                        const firstRow = edaStats[0];
                        const total = Math.max(
                          firstRow ? (firstRow.populated_count || 0) + (firstRow.null_count || 0) : 0,
                          activeTotalRows,
                          reportMetrics.totalRecords || 0,
                          1
                        );
                        const radarFields = [...edaStats]
                          .map((f: any) => ({
                            field: f.field,
                            populatedPct: Math.round(((f.populated_count || 0) / total) * 100),
                            uniquePct: Math.round(((f.unique_count || 0) / total) * 100),
                            anomalyPct: Math.round(((f.format_anomaly_count || 0) / total) * 100),
                            nullPct: Math.round(((f.null_count || 0) / total) * 100),
                            status: f.status || 'HEALTHY'
                          }))
                          .sort((a, b) => (b.nullPct + b.anomalyPct) - (a.nullPct + a.anomalyPct))
                          .slice(0, 8);

                        const radarOption: any = {
                          color: ['#6366f1', '#10b981', '#f59e0b', '#ec4899'],
                          tooltip: {
                            trigger: 'item',
                            backgroundColor: 'rgba(15,23,42,0.95)',
                            borderColor: 'rgba(99,102,241,0.3)',
                            borderWidth: 1,
                            textStyle: { color: '#e2e8f0', fontSize: 12 },
                            formatter: (params: any) => {
                              const data = params.data;
                              const indicators = radarFields.map(f => f.field);
                              let html = `<div style="font-weight:700;margin-bottom:6px;color:#a5b4fc">${params.seriesName}</div>`;
                              data.value.forEach((v: number, i: number) => {
                                html += `<div style="display:flex;justify-content:space-between;gap:16px"><span>${indicators[i]}</span><span style="font-weight:600">${v}%</span></div>`;
                              });
                              return html;
                            }
                          },
                          legend: {
                            data: ['Populated %', 'Uniqueness %', 'Null %', 'Anomaly %'],
                            bottom: 0,
                            textStyle: { color: '#94a3b8', fontSize: 11 },
                            itemWidth: 12,
                            itemHeight: 8,
                            selectedMode: true
                          },
                          radar: {
                            indicator: radarFields.map(f => ({ name: f.field.length > 16 ? f.field.slice(0, 14) + '…' : f.field, max: 100 })),
                            center: ['50%', '48%'],
                            radius: '65%',
                            axisName: {
                              color: '#94a3b8',
                              fontSize: 10,
                              fontFamily: 'monospace'
                            },
                            splitNumber: 5,
                            splitArea: {
                              areaStyle: {
                                color: ['rgba(99,102,241,0.02)', 'rgba(99,102,241,0.04)', 'rgba(99,102,241,0.06)', 'rgba(99,102,241,0.08)', 'rgba(99,102,241,0.10)']
                              }
                            },
                            axisLine: { lineStyle: { color: 'rgba(148,163,184,0.15)' } },
                            splitLine: { lineStyle: { color: 'rgba(148,163,184,0.12)' } }
                          },
                          series: [{
                            name: 'Populated %',
                            type: 'radar',
                            symbol: 'circle',
                            symbolSize: 6,
                            lineStyle: { width: 2 },
                            areaStyle: { opacity: 0.15 },
                            emphasis: { lineStyle: { width: 4 }, areaStyle: { opacity: 0.3 } },
                            data: [{ value: radarFields.map(f => f.populatedPct), name: 'Populated %' }]
                          }, {
                            name: 'Uniqueness %',
                            type: 'radar',
                            symbol: 'circle',
                            symbolSize: 6,
                            lineStyle: { width: 2 },
                            areaStyle: { opacity: 0.15 },
                            emphasis: { lineStyle: { width: 4 }, areaStyle: { opacity: 0.3 } },
                            data: [{ value: radarFields.map(f => Math.min(f.uniquePct, 100)), name: 'Uniqueness %' }]
                          }, {
                            name: 'Null %',
                            type: 'radar',
                            symbol: 'diamond',
                            symbolSize: 6,
                            lineStyle: { width: 2, type: 'dashed' },
                            areaStyle: { opacity: 0.08 },
                            emphasis: { lineStyle: { width: 4 }, areaStyle: { opacity: 0.2 } },
                            data: [{ value: radarFields.map(f => f.nullPct), name: 'Null %' }]
                          }, {
                            name: 'Anomaly %',
                            type: 'radar',
                            symbol: 'triangle',
                            symbolSize: 6,
                            lineStyle: { width: 2, type: 'dotted' },
                            areaStyle: { opacity: 0.08 },
                            emphasis: { lineStyle: { width: 4 }, areaStyle: { opacity: 0.2 } },
                            data: [{ value: radarFields.map(f => f.anomalyPct), name: 'Anomaly %' }]
                          }],
                          toolbox: {
                            show: true,
                            right: 12,
                            top: 8,
                            feature: {
                              saveAsImage: { title: 'Save', pixelRatio: 2, iconStyle: { borderColor: '#94a3b8' } },
                              restore: { title: 'Reset', iconStyle: { borderColor: '#94a3b8' } }
                            },
                            iconStyle: { borderColor: '#64748b' }
                          }
                        };

                        return (
                          <div className="space-y-3">
                            <div className="text-[11px] text-[var(--text-secondary)]">
                              Multi-dimensional quality spider chart — compare populated%, uniqueness, nulls, and anomalies across top fields. Click legend items to toggle dimensions.
                            </div>
                            <div style={{ width: '100%', height: 420 }}>
                              <ReactECharts option={radarOption} style={{ height: '100%', width: '100%' }} opts={{ renderer: 'svg' }} />
                            </div>
                          </div>
                        );
                      })()}

                      {/* End Tabs */}
                    </div>

                  </div>

                  {/* RIGHT COLUMN: Modern Compliance & Readiness Dashboard */}
                  <div className="w-full lg:w-[320px] flex flex-col gap-4 shrink-0">
                    <div className="bg-[var(--bg-primary)] border border-[var(--border)] rounded-xl p-4 shadow-sm space-y-4">
                      <div className="flex items-center justify-between pb-2 border-b border-[var(--border)]">
                        <span className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-primary)]">
                          Compliance Health
                        </span>
                        <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-indigo-500/10 text-indigo-500 font-bold border border-indigo-500/20">
                          S/4HANA
                        </span>
                      </div>

                      {/* Mandatory Fields Gauge Card */}
                      {(() => {
                        const mand = complianceData.find((c: any) => c.name === 'Mandatory') || { Total: 0, Healthy: 0, Critical: 0, Warning: 0 };
                        const mandPct = mand.Total > 0 ? Math.round((mand.Healthy / mand.Total) * 100) : 100;
                        return (
                          <div className="p-3.5 rounded-xl bg-[var(--bg-tertiary)]/50 border border-[var(--border)] space-y-2.5">
                            <div className="flex items-center justify-between">
                              <span className="text-[11px] font-bold text-[var(--text-primary)]">Mandatory Fields</span>
                              <span className={`text-[11px] font-mono font-extrabold ${mand.Critical > 0 ? 'text-red-500' : 'text-emerald-500'}`}>
                                {mandPct}% Compliant
                              </span>
                            </div>

                            <div className="w-full h-2 rounded-full bg-[var(--bg-primary)] overflow-hidden flex">
                              <div className="h-full bg-emerald-500 transition-all" style={{ width: `${mandPct}%` }} />
                              <div className="h-full bg-red-500 transition-all" style={{ width: `${100 - mandPct}%` }} />
                            </div>

                            <div className="grid grid-cols-2 gap-2 text-[10px] font-mono pt-1">
                              <div className="flex items-center justify-between px-2 py-1 rounded bg-emerald-500/10 text-emerald-500 border border-emerald-500/20">
                                <span>Healthy</span>
                                <strong>{mand.Healthy} / {mand.Total}</strong>
                              </div>
                              <div className="flex items-center justify-between px-2 py-1 rounded bg-red-500/10 text-red-500 border border-red-500/20">
                                <span>Critical</span>
                                <strong>{mand.Critical}</strong>
                              </div>
                            </div>
                          </div>
                        );
                      })()}

                      {/* Optional Fields Gauge Card */}
                      {(() => {
                        const opt = complianceData.find((c: any) => c.name === 'Optional') || { Total: 0, Healthy: 0, Warning: 0 };
                        const optPct = opt.Total > 0 ? Math.round((opt.Healthy / opt.Total) * 100) : 100;
                        return (
                          <div className="p-3.5 rounded-xl bg-[var(--bg-tertiary)]/50 border border-[var(--border)] space-y-2.5">
                            <div className="flex items-center justify-between">
                              <span className="text-[11px] font-bold text-[var(--text-primary)]">Optional Fields</span>
                              <span className="text-[11px] font-mono font-extrabold text-amber-500">
                                {optPct}% Populated
                              </span>
                            </div>

                            <div className="w-full h-2 rounded-full bg-[var(--bg-primary)] overflow-hidden flex">
                              <div className="h-full bg-emerald-500 transition-all" style={{ width: `${optPct}%` }} />
                              <div className="h-full bg-amber-500 transition-all" style={{ width: `${100 - optPct}%` }} />
                            </div>

                            <div className="grid grid-cols-2 gap-2 text-[10px] font-mono pt-1">
                              <div className="flex items-center justify-between px-2 py-1 rounded bg-emerald-500/10 text-emerald-500 border border-emerald-500/20">
                                <span>Healthy</span>
                                <strong>{opt.Healthy} / {opt.Total}</strong>
                              </div>
                              <div className="flex items-center justify-between px-2 py-1 rounded bg-amber-500/10 text-amber-500 border border-amber-500/20">
                                <span>Warnings</span>
                                <strong>{opt.Warning}</strong>
                              </div>
                            </div>
                          </div>
                        );
                      })()}

                      {/* Format Anomalies Global Count */}
                      <div className="p-3 rounded-xl bg-amber-500/5 border border-amber-500/20 flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <AlertTriangle className="w-4 h-4 text-amber-500" />
                          <span className="text-[11px] font-bold text-[var(--text-primary)]">Format Anomalies</span>
                        </div>
                        <span className="text-xs font-mono font-extrabold text-amber-500">
                          {reportMetrics.total_anomalies || 0} total
                        </span>
                      </div>
                    </div>
                  </div>
                </div>

                {/* BOTTOM FULL-WIDTH: Risks, Actions */}
                <div className="flex flex-col gap-4 mt-5">

                  {/* Critical Migration Risks */}
                  {((aiSummary?.critical_warnings || aiSummary?.warnings || reportMetrics.warnings) || []).length > 0 && (
                    <div className="bg-red-500/5 border border-red-500/20 rounded-xl p-4 shadow-sm space-y-2.5">
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2 text-[11px] font-bold uppercase tracking-wider text-red-500">
                          <ShieldAlert className="w-4 h-4" /> {aiSummary ? 'AI Assessed Risks' : 'Critical Migration Risks'} ({((aiSummary?.critical_warnings || aiSummary?.warnings || reportMetrics.warnings) || []).length})
                        </div>
                        {((aiSummary?.critical_warnings || aiSummary?.warnings || reportMetrics.warnings) || []).length > 2 && (
                          <button
                            onClick={() => setShowAllRisks(!showAllRisks)}
                            className="flex items-center gap-1 text-[10.5px] font-semibold text-red-500 hover:text-red-400 transition-colors cursor-pointer bg-red-500/10 px-2.5 py-1 rounded-md"
                          >
                            {showAllRisks ? (
                              <>Show Less <ChevronUp className="w-3.5 h-3.5" /></>
                            ) : (
                              <>Show All <ChevronDown className="w-3.5 h-3.5" /></>
                            )}
                          </button>
                        )}
                      </div>
                      <div className="space-y-2">
                        {(showAllRisks ? (aiSummary?.critical_warnings || aiSummary?.warnings || reportMetrics.warnings) : (aiSummary?.critical_warnings || aiSummary?.warnings || reportMetrics.warnings).slice(0, 2)).map((w: string, i: number) => (
                          <div key={i} className="flex gap-2 text-[11.5px] text-red-400 leading-snug bg-red-500/5 p-2.5 rounded-lg border border-red-500/10">
                            <span className="mt-1.5 w-1.5 h-1.5 rounded-full bg-red-500 shrink-0" />
                            <span>{w}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Action Plan & Recommended Fixes */}
                  {(aiSummary?.recommendations || reportMetrics.recommendations || []).length > 0 && (
                    <div className="bg-[var(--bg-primary)] border border-[var(--border)] rounded-xl p-4 shadow-sm space-y-2.5">
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2 text-[11px] font-bold uppercase tracking-wider text-[var(--text-primary)]">
                          <Zap className="w-4 h-4 text-amber-500" /> {aiSummary ? 'AI Strategic Plan' : 'Action Plan'} ({(aiSummary?.recommendations || reportMetrics.recommendations || []).length})
                        </div>
                        {(aiSummary?.recommendations || reportMetrics.recommendations || []).length > 2 && (
                          <button
                            onClick={() => setShowAllActions(!showAllActions)}
                            className="flex items-center gap-1 text-[10.5px] font-semibold text-amber-600 dark:text-amber-400 hover:text-amber-500 transition-colors cursor-pointer bg-amber-500/10 px-2.5 py-1 rounded-md"
                          >
                            {showAllActions ? (
                              <>Show Less <ChevronUp className="w-3.5 h-3.5" /></>
                            ) : (
                              <>Show All <ChevronDown className="w-3.5 h-3.5" /></>
                            )}
                          </button>
                        )}
                      </div>
                      <div className="space-y-2">
                        {(showAllActions ? (aiSummary?.recommendations || reportMetrics.recommendations) : (aiSummary?.recommendations || reportMetrics.recommendations).slice(0, 2)).map((r: string, i: number) => (
                          <div key={i} className="p-2.5 rounded-lg bg-[var(--bg-tertiary)]/60 border border-[var(--border)] text-[10.5px] text-[var(--text-secondary)] flex items-start gap-2">
                            <CheckCircle className="w-3.5 h-3.5 text-emerald-500 shrink-0 mt-0.5" />
                            {r}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                </div>

              </div>

            </div>
          )}
          {has ? (
            <div className="space-y-6">
              {/* Table Filter Toolbar */}
              {(() => {
                const allTables: TableInfo[] = activeTables.length > 0
                  ? activeTables
                  : groupRowsBySAPStructure(activeRows, state.obj, activeMappings);
                const visibleTables = allTables.filter((t: any) => selectedTables.has(t.table_name));
                // Collect all key columns across all tables for KEY icon display
                const allKeyColumns = detectKeyColumns(allTables.flatMap((t: any) => t.columns));
                const filteredRows = filterRowsByKey(activeRows, keyFilterValue, extractSearchFields, activeMappings);

                return (
                  <div className="space-y-4">
                    {/* Data Preview Header & Collapse Toggle */}
                    <div className="flex items-center justify-between p-3 rounded-2xl border border-[var(--border)] bg-[var(--bg-secondary)] shadow-sm">
                      <div className="flex items-center gap-2">
                        <div className="p-2 rounded-xl bg-violet-100 dark:bg-violet-900/30 text-violet-600 dark:text-violet-400">
                          <FileSpreadsheet className="w-4 h-4" />
                        </div>
                        <div>
                          <h3 className="text-xs font-extrabold text-[var(--text-primary)] uppercase tracking-wider">
                            Extracted Data Preview — {activeSourceTitle}
                          </h3>
                          <p className="text-[10px] text-[var(--text-tertiary)]">
                            {visibleTables.length} of {allTables.length} target SAP structure tables displayed ({keyFilterValue ? filteredRows.length : Math.max(activeRows.length, state.totalCounts?.extracted || 0)} rows)
                          </p>
                        </div>
                      </div>

                      <div className="flex items-center gap-2 ml-auto">
                        <Button
                          variant="secondary"
                          size="sm"
                          icon={<Download className="w-3 h-3" />}
                          onClick={() =>
                            downloadServerCsv({
                              endpoint: '/api/sap/extract/export-csv',
                              projectId: state.projectId,
                              targetObject: state.obj,
                              mockCycle: state.activeMock || 'mock-0',
                              stage: 'extract',
                              keyFilter: keyFilterValue,
                              keyColumns: extractSearchFields,
                              filename: `${activeSourceTitle.replace(/[\s/]+/g, '_').toLowerCase()}_extracted.csv`,
                              fallbackRows: filteredRows,
                            })
                          }
                        >
                          Export CSV ({activeSourceTitle})
                        </Button>
                        <button
                          onClick={() => setOpenPreviewAccordion(!openPreviewAccordion)}
                          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[var(--border)] bg-[var(--bg-tertiary)] hover:bg-[var(--bg-primary)] text-[11px] font-bold text-[var(--text-secondary)] transition-colors cursor-pointer"
                        >
                          {openPreviewAccordion ? (
                            <>
                              <ChevronUp className="w-3.5 h-3.5 text-violet-500" />
                              <span>Collapse Data Preview</span>
                            </>
                          ) : (
                            <>
                              <ChevronDown className="w-3.5 h-3.5 text-violet-500" />
                              <span>Expand Data Preview ({visibleTables.length} tables)</span>
                            </>
                          )}
                        </button>
                      </div>
                    </div>

                    {openPreviewAccordion && (
                      <div className="space-y-4">
                        <TableFilterToolbar
                          tables={allTables}
                          selectedTables={selectedTables}
                          onSelectedTablesChange={setSelectedTables}
                          keyFilterValue={keyFilterValue}
                          onKeyFilterChange={(val) => {
                            setKeyFilterValue(val);
                            setTablePages({});
                          }}
                          keyColumns={allKeyColumns}
                          availableFields={extractSearchFieldsPool}
                          selectedSearchFields={extractSearchFields}
                          onSelectedSearchFieldsChange={(fields) => {
                            setExtractSearchFields(fields);
                            setTablePages({});
                          }}
                          targetObject={state.obj}
                          accentColor="cyan"
                        />
                        {visibleTables.length === 0 ? (
                          <div className="p-8 text-center rounded-2xl border border-dashed border-gray-300 dark:border-gray-700 bg-gray-50/50 dark:bg-gray-900/30 text-gray-500 dark:text-gray-400 text-xs font-medium">
                            No tables selected. Click <strong>Tables Selected</strong> above to choose tables to view.
                          </div>
                        ) : (
                          visibleTables.map((t: any) => {
                            const { columns: tableCols, rows: tableRows } = getTableDisplayData(t, filteredRows, activeMappings);
                            const currentPage = tablePages[t.table_name] || 1;
                            return (
                              <ServerDataTableCard
                                key={t.table_name}
                                title={`Extracted: ${t.table_name} (${activeSourceTitle})`}
                                tableCols={tableCols}
                                allKeyColumns={allKeyColumns}
                                searchColumns={extractSearchFields}
                                fallbackRows={tableRows}
                                serverTotalCount={state.totalCounts?.extracted || activeRows.length}
                                currentPage={currentPage}
                                onPageChange={(newPage) => setTablePages(prev => ({ ...prev, [t.table_name]: newPage }))}
                                endpoint="/api/sap/extract/rows"
                                exportEndpoint="/api/sap/extract/export-csv"
                                projectId={state.projectId}
                                targetObject={state.obj}
                                mockCycle={state.activeMock || 'mock-0'}
                                stage="extract"
                                keyFilter={keyFilterValue}
                                exportButtonLabel={`Export ${t.table_name}`}
                                exportFilename={`${activeSourceTitle.replace(/[\s/]+/g, '_').toLowerCase()}_${t.table_name.replace(/[\s/]+/g, '_').toLowerCase()}_extracted.csv`}
                                accentColor="cyan"
                              />
                            );
                          })
                        )}
                      </div>
                    )}
                  </div>
                );
              })()}
            </div>
          ) : (
            <Card>
              <CardHeader title="Extracted Mapped Records" />
              <CardBody>
                <EmptyState icon={<UploadCloud className="w-10 h-10 text-primary-500" />} message="Run extraction to see mapped data" />
              </CardBody>
            </Card>
          )}
        </GridCol>


      </PageGrid>


      {/* ── FAILING DATA INSPECTOR MODAL ── */}
      {inspectingField && (() => {
        const useServer = Boolean(state.projectId && inspectorServerData);
        const clientFailures = useServer ? [] : getFieldFailingRecords(inspectingField);
        const clientCriticalCount = useServer
          ? 0
          : clientFailures.filter((f: any) => f.severity === 'CRITICAL').length;
        const clientWarningCount = useServer
          ? 0
          : clientFailures.filter((f: any) => f.severity === 'WARNING').length;

        const clientSeverityFiltered = useServer
          ? []
          : clientFailures.filter((f: any) => {
              if (inspectorFilter === 'critical') return f.severity === 'CRITICAL';
              if (inspectorFilter === 'warning') return f.severity === 'WARNING';
              return true;
            });

        const allDefectsCount = useServer
          ? inspectorServerData!.all_defects_count
          : clientFailures.length;
        const criticalCount = useServer
          ? inspectorServerData!.critical_count
          : clientCriticalCount;
        const warningCount = useServer
          ? inspectorServerData!.warning_count
          : clientWarningCount;

        const inspectorTotalRows = useServer
          ? inspectorServerData!.total_rows
          : clientSeverityFiltered.length;
        const inspectorTotalPages = Math.max(1, Math.ceil(inspectorTotalRows / INSPECTOR_PAGE_SIZE));
        const safeInspectorPage = Math.min(Math.max(1, inspectorPage), inspectorTotalPages);
        const inspectorRows = useServer
          ? inspectorServerData!.rows
          : clientSeverityFiltered.slice(
              (safeInspectorPage - 1) * INSPECTOR_PAGE_SIZE,
              safeInspectorPage * INSPECTOR_PAGE_SIZE
            );

        const datasetTotalRecords = useServer
          ? Math.max(inspectorServerData!.dataset_total_rows, activeTotalRows, reportMetrics.totalRecords || 0)
          : Math.max((inspectingField.populated_count || 0) + (inspectingField.null_count || 0), activeTotalRows, reportMetrics.totalRecords || 0);

        return (
          <div className="fixed inset-0 z-[1000] flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-in fade-in duration-200">
            <div
              className="bg-[var(--bg-elevated)] border border-[var(--border)] rounded-2xl w-full max-w-4xl shadow-2xl flex flex-col max-h-[88vh] overflow-hidden"
              onClick={e => e.stopPropagation()}
            >
              {/* Header */}
              <div className="flex items-center justify-between px-6 py-4 border-b border-[var(--border)] bg-[var(--bg-secondary)]/60">
                <div className="flex items-center gap-3">
                  <div className="p-2.5 rounded-xl bg-amber-500/10 text-amber-500 border border-amber-500/20">
                    <ShieldAlert className="w-5 h-5" />
                  </div>
                  <div>
                    <div className="flex items-center gap-2">
                      <h3 className="text-base font-bold text-[var(--text-primary)]">
                        Failing Data Inspector: <span className="font-mono text-indigo-500">{inspectingField.field}</span>
                      </h3>
                      {inspectingField.is_mandatory && (
                        <span className="text-[9px] font-bold px-2 py-0.5 rounded bg-red-500/10 text-red-500 border border-red-500/20 font-mono">
                          MANDATORY FIELD
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-[var(--text-secondary)] mt-0.5">
                      Found <strong>{allDefectsCount}</strong> defective record(s) across <strong>{datasetTotalRecords}</strong> total records
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setInspectingField(null)}
                  className="p-2 rounded-xl text-[var(--text-tertiary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-tertiary)] transition-colors cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              {/* Controls bar */}
              <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-3 border-b border-[var(--border)] bg-[var(--bg-primary)]">
                <div className="flex items-center gap-1.5 text-xs flex-wrap">
                  <span className="text-[11px] font-mono uppercase text-[var(--text-tertiary)] mr-1">Filter:</span>
                  <button
                    type="button"
                    onClick={() => setInspectorFilter('all')}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-medium transition-colors cursor-pointer ${inspectorFilter === 'all' ? 'bg-indigo-600 text-white shadow-sm' : 'bg-[var(--bg-tertiary)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'}`}
                  >
                    All Defects ({allDefectsCount})
                  </button>
                  {criticalCount > 0 && (
                    <button
                      type="button"
                      onClick={() => setInspectorFilter('critical')}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-medium transition-colors cursor-pointer ${inspectorFilter === 'critical' ? 'bg-red-600 text-white shadow-sm' : 'bg-red-500/10 text-red-500 hover:bg-red-500/20'}`}
                    >
                      Critical Missing ({criticalCount})
                    </button>
                  )}
                  {warningCount > 0 && (
                    <button
                      type="button"
                      onClick={() => setInspectorFilter('warning')}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-medium transition-colors cursor-pointer ${inspectorFilter === 'warning' ? 'bg-amber-600 text-white shadow-sm' : 'bg-amber-500/10 text-amber-600 dark:text-amber-400 hover:bg-amber-500/20'}`}
                    >
                      Format Warnings ({warningCount})
                    </button>
                  )}
                </div>

                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Download className="w-3.5 h-3.5 text-teal-500" />}
                  onClick={async () => {
                    if (state.projectId) {
                      const ok = await downloadServerCsv({
                        endpoint: '/api/sap/extract/export-field-failures-csv',
                        projectId: state.projectId,
                        targetObject: state.obj,
                        mockCycle: state.activeMock || 'mock-0',
                        sourceId: activeSourceObj?.id,
                        extraParams: {
                          field: String(inspectingField.field),
                          is_mandatory: String(Boolean(inspectingField.is_mandatory)),
                          severity: inspectorFilter,
                        },
                        filename: `Failures_${inspectingField.field}.csv`,
                        fallbackRows: clientSeverityFiltered,
                      });
                      if (ok) {
                        toast(`Exported failures for ${inspectingField.field}`, 'ok');
                      } else {
                        toast(`Failed to export failures for ${inspectingField.field}`, 'err');
                      }
                      return;
                    }

                    const dataset = (state.extracted && state.extracted.length > 0)
                      ? state.extracted
                      : (state.rawData && state.rawData.length > 0 ? state.rawData : (state.uploadedData || []));

                    const formatCSV = (val: any, isKey = false) => {
                      if (val === null || val === undefined) return '""';
                      const str = String(val).trim();
                      if (isKey || (/^0\d+$/.test(str) && str.length > 1)) {
                        return `="${str.replace(/"/g, '""')}"`;
                      }
                      return `"${str.replace(/"/g, '""')}"`;
                    };

                    const headers = ['Key Field Name', 'Record Key Value', 'Defective Field Name', 'Offending Data Value', 'Issue Type', 'Issue Description', 'Severity', 'Recommended Remediation'];
                    const csvData = [
                      headers.join(','),
                      ...clientSeverityFiltered.map((f: any) => {
                        const rowIdx = (typeof f.row_index === 'number' ? f.row_index : 1) - 1;
                        const correspondingRow = dataset[rowIdx];
                        const rawKf = String(f.key_field || '').trim();
                        const rawKv = String(f.key_value || '').trim();
                        const needFallback = !rawKf || rawKf.toLowerCase() === 'row' || !rawKv || /^#\d+$/.test(rawKv);
                        const idObj = getRowIdentifier(correspondingRow, rowIdx, needFallback ? undefined : (f.record_id || f.key_value));

                        const keyField = needFallback ? idObj.keyField : rawKf;
                        const keyValue = needFallback ? idObj.keyValue : rawKv;
                        const offVal = (!f.value || f.value === '<NULL / EMPTY>') ? '(empty)' : f.value;

                        return [
                          formatCSV(keyField),
                          formatCSV(keyValue, true),
                          formatCSV(f.target_field || inspectingField.field),
                          formatCSV(offVal),
                          formatCSV(f.issue_type || 'ANOMALY'),
                          formatCSV(f.issue),
                          f.severity,
                          formatCSV(f.remediation)
                        ].join(',');
                      })
                    ].join('\n');
                    dl(csvData, `Failures_${inspectingField.field}.csv`, 'text/csv');
                    toast(`Exported failures for ${inspectingField.field}`, 'ok');
                  }}
                >
                  Export This Field to CSV
                </Button>
              </div>

              {/* Table of specific failing data */}
              <div className="flex-1 overflow-y-auto p-6">
                {inspectorLoading && !inspectorServerData ? (
                  <div className="p-8 text-center text-xs text-[var(--text-tertiary)] flex items-center justify-center gap-2">
                    <RefreshCw className="w-4 h-4 animate-spin text-indigo-500" />
                    <span>Loading failing records across dataset…</span>
                  </div>
                ) : inspectorRows.length === 0 ? (
                  <div className="p-8 text-center text-xs text-[var(--text-tertiary)]">
                    No records match the selected filter.
                  </div>
                ) : (
                  <div className={`rounded-xl border border-[var(--border)] overflow-hidden transition-opacity ${inspectorLoading ? 'opacity-60 pointer-events-none' : ''}`}>
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-[11.5px]">
                        <thead className="bg-[var(--bg-tertiary)] text-[var(--text-tertiary)] font-mono uppercase text-[9.5px] border-b border-[var(--border)]">
                          <tr>
                            <th className="py-2.5 px-3 min-w-[160px]">
                              <div className="flex items-center gap-1 text-[9.5px]">
                                <Key className="w-3 h-3 text-amber-500" />
                                <span>Record Key (Field & ID)</span>
                              </div>
                            </th>
                            <th className="py-2.5 px-3 min-w-[240px]">Defective Field & Offending Value</th>
                            <th className="py-2.5 px-3">Defect Reason</th>
                            <th className="py-2.5 px-3 w-24">Severity</th>
                            <th className="py-2.5 px-3 min-w-[180px]">Pipeline Remediation</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--border)] font-mono">
                          {inspectorRows.map((item: any, idx: number) => {
                            const isCrit = item.severity === 'CRITICAL';
                            const rawKf = String(item.key_field || '').trim();
                            const rawKv = String(item.key_value || '').trim();
                            const isUnkeyed =
                              !rawKf ||
                              rawKf.toLowerCase() === 'row' ||
                              rawKf.toLowerCase() === 'unkeyed' ||
                              !rawKv ||
                              /^#\d+$/.test(rawKv) ||
                              rawKv === '(Blank Record)';
                            const keyFieldName = isUnkeyed ? 'Blank Row (No Key)' : rawKf;
                            const keyValue = isUnkeyed ? '(Entire Row Empty)' : rawKv;
                            const targetFieldName = item.target_field || item.field || inspectingField.field;
                            const isEmptyVal = !item.value || item.value === '<NULL / EMPTY>' || String(item.value).trim() === '';

                            return (
                              <tr key={`${safeInspectorPage}-${idx}`} className="hover:bg-[var(--bg-tertiary)]/50 transition-colors">
                                <td className="py-2.5 px-3">
                                  <div className="flex flex-col gap-0.5">
                                    <span className="text-[9px] font-mono uppercase text-[var(--text-tertiary)] font-bold tracking-wider flex items-center gap-1">
                                      <Key className="w-2.5 h-2.5 text-amber-500" />
                                      {keyFieldName}
                                    </span>
                                    <span className={`font-mono font-bold px-2 py-0.5 rounded border text-[11px] inline-block w-fit ${isUnkeyed ? 'text-slate-500 dark:text-slate-400 bg-slate-500/10 border-slate-500/20 italic' : 'text-indigo-600 dark:text-indigo-400 bg-indigo-500/10 border-indigo-500/20'}`}>
                                      {keyValue}
                                    </span>
                                  </div>
                                </td>
                                <td className="py-2.5 px-3">
                                  <div className="flex flex-col gap-1">
                                    <div className="flex items-center gap-1.5">
                                      <span className="text-[9.5px] font-mono font-bold text-amber-600 dark:text-amber-400 bg-amber-500/10 px-1.5 py-0.2 rounded border border-amber-500/20">
                                        {targetFieldName}
                                      </span>
                                    </div>
                                    <span className={`px-2 py-1 rounded-md font-mono text-[11px] w-fit ${isCrit || isEmptyVal ? 'bg-red-500/10 text-red-500 border border-red-500/20 italic' : 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20 font-bold'}`}>
                                      {isEmptyVal ? '(empty)' : item.value}
                                    </span>
                                  </div>
                                </td>
                                <td className="py-2.5 px-3 text-[var(--text-secondary)] font-sans text-xs">
                                  {item.issue}
                                </td>
                                <td className="py-2.5 px-3">
                                  <span className={`text-[9.5px] font-bold px-2 py-0.5 rounded-full ${isCrit ? 'bg-red-500/15 text-red-500 border border-red-500/30' : 'bg-amber-500/15 text-amber-500 border border-amber-500/30'}`}>
                                    {item.severity}
                                  </span>
                                </td>
                                <td className="py-2.5 px-3 text-[var(--text-tertiary)] font-sans text-[11px]">
                                  {item.remediation}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </div>

              {/* Pagination Footer */}
              <TablePaginationFooter
                currentPage={safeInspectorPage}
                totalRows={inspectorTotalRows}
                pageSize={INSPECTOR_PAGE_SIZE}
                onPageChange={setInspectorPage}
                isFiltered={inspectorFilter !== 'all'}
                accentColor="indigo"
              />

              {/* Modal Footer */}
              <div className="flex items-center justify-end px-6 py-3 border-t border-[var(--border)] bg-[var(--bg-secondary)]/40 text-xs">
                <Button variant="secondary" size="sm" onClick={() => setInspectingField(null)}>
                  Close Inspector
                </Button>
              </div>
            </div>
          </div>
        );
      })()}
    </PageLayout>
  );
}
