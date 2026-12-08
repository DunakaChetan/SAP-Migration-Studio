import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMigration } from '@/store/migration-store';
import { useToast } from '@/components/ui/toast';
import { useLoading } from '@/components/ui/loading-overlay';
import { useServerPaginatedRows } from '@/utils/serverRows';
import {
  PageLayout,
  PageGrid,
  GridCol,
  Card,
  CardHeader,
  CardBody,
  Button,
  Badge,
  StatBox,
  StatsGrid,
  DataTable,
  InfoBox,
  PageHeader,
  EmptyState,
} from '@/components/shared';
import {
  ArrowLeft,
  ArrowRight,
  Package,
  FileSpreadsheet,
  FileCode2,
  AlertTriangle,
  CheckCircle2,
  XCircle,
  RefreshCw,
} from 'lucide-react';
import { TablePaginationFooter } from '@/components/shared/TablePaginationFooter';
import { FieldSearchControls, useTableSearchFields, filterRowsByKey } from '@/components/shared/TableFilterToolbar';

const API_BASE = (import.meta.env.VITE_BACKEND_URL || '').replace(/\/+$/, '');

interface MatchedColumnMeta {
  col_idx: number;
  field: string;
  label: string;
  structure: string;
  is_key: boolean;
  is_mandatory: boolean;
  max_len: number | null;
  sap_type: string;
  source_column: string;
}

interface SheetPreviewMeta {
  sheet_name: string;
  structure: string;
  total_template_columns: number;
  matched_columns: MatchedColumnMeta[];
  row_count: number;
  duplicates_collapsed: number;
  missing_mandatory: { field: string; label: string }[];
  blank_mandatory_counts: Record<string, number>;
  length_overflows: { row: number; field: string; actual_len: number; max_len: number }[];
  preview_rows: Record<string, string>[];
}

interface DMCPrepareResponse {
  status: string;
  object_name: string;
  template_mode: string;
  xml_available: boolean;
  xlsx_available: boolean;
  data_source: string;
  source_row_count: number;
  output_columns: string[];
  unmapped_output_columns: string[];
  total_template_sheets: number;
  active_sheet_count: number;
  total_export_rows: number;
  cockpit_ready: boolean;
  blockers: string[];
  warnings: string[];
  sheets: SheetPreviewMeta[];
}

function triggerBlobDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export function Step8DMCExport() {
  const { state, dispatch } = useMigration();
  const navigate = useNavigate();
  const { toast } = useToast();
  const { showLoad, hideLoad } = useLoading();

  const [prepared, setPrepared] = useState<DMCPrepareResponse | null>(null);
  const [activeSheetName, setActiveSheetName] = useState<string>('');
  const [sheetPages, setSheetPages] = useState<Record<string, number>>({});
  const [sheetKeyFilter, setSheetKeyFilter] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [downloadingFmt, setDownloadingFmt] = useState<'xlsx' | 'xml' | null>(null);

  const sourceRows = state.transformed.length
    ? state.transformed
    : state.cleaned.length
      ? state.cleaned
      : state.harmonized;

  const prepareDMC = useCallback(async (silent = false) => {
    if (!state.projectId && !sourceRows.length) {
      if (!silent) toast('Complete Step 7 transformation first', 'err');
      return;
    }

    setIsLoading(true);
    if (!silent) {
      showLoad('Preparing SAP DMC Export…', 'Matching final output fields to SAP Cockpit sheets');
    }

    try {
      const res = await fetch(`${API_BASE}/api/sap/dmc/prepare`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          project_id: state.projectId,
          target_object: state.obj,
          mock_cycle: state.activeMock || 'mock-0',
          rows: !state.projectId && sourceRows.length ? sourceRows : null,
          mappings: state.mapping?.length ? state.mapping : null,
          preview_limit: 15,
        }),
      });

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.detail || `Server returned ${res.status}`);
      }

      const data: DMCPrepareResponse = await res.json();
      setPrepared(data);

      if (data.sheets.length > 0) {
        setActiveSheetName((prev) =>
          data.sheets.some((s) => s.sheet_name === prev) ? prev : data.sheets[0].sheet_name
        );
        dispatch({
          type: 'BATCH_UPDATE',
          updates: {
            dmcRows: data.sheets[0].preview_rows || [],
            totalCounts: {
              ...(state.totalCounts || {}),
              dmc: data.sheets[0].row_count ?? data.total_export_rows ?? 0,
            },
          },
        });
      } else {
        setActiveSheetName('');
        dispatch({ type: 'SET_FIELD', field: 'dmcRows', value: [] });
      }

      if (!silent) {
        if (data.active_sheet_count > 0) {
          toast(
            `DMC ready: ${data.active_sheet_count} sheet(s), ${data.total_export_rows} row(s)`,
            data.cockpit_ready ? 'ok' : 'info'
          );
        } else {
          toast('No final output records matched any DMC sheet', 'err');
        }
      }
    } catch (err: any) {
      if (!silent) toast(`DMC prepare failed: ${err.message}`, 'err');
    } finally {
      setIsLoading(false);
      if (!silent) hideLoad();
    }
  }, [state.projectId, state.obj, state.activeMock, state.mapping, sourceRows, dispatch, toast, showLoad, hideLoad]);

  useEffect(() => {
    prepareDMC(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.projectId, state.obj, state.activeMock]);

  async function downloadDMC(format: 'xlsx' | 'xml') {
    if (!prepared || prepared.active_sheet_count === 0) {
      toast('Prepare DMC data before downloading', 'err');
      return;
    }

    setDownloadingFmt(format);
    showLoad(
      `Generating SAP DMC .${format.toUpperCase()}…`,
      `Populating ${prepared.active_sheet_count} SAP Cockpit sheet(s) from ${prepared.object_name}.${format}`
    );

    try {
      const formData = new FormData();
      if (state.projectId) formData.append('project_id', state.projectId);
      formData.append('target_object', state.obj);
      formData.append('mock_cycle', state.activeMock || 'mock-0');
      if (!state.projectId && sourceRows.length) formData.append('rows', JSON.stringify(sourceRows));
      if (state.mapping?.length) formData.append('mappings', JSON.stringify(state.mapping));

      const res = await fetch(`${API_BASE}/api/sap/dmc/export-${format}`, {
        method: 'POST',
        body: formData,
      });

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.detail || `Download failed (${res.status})`);
      }

      const blob = await res.blob();
      const disposition = res.headers.get('Content-Disposition') || '';
      const fnMatch = disposition.match(/filename="?([^"]+)"?/i);
      const filename =
        fnMatch?.[1] ||
        `DMC_${prepared.object_name}_${new Date().toISOString().slice(0, 10)}.${format}`;

      triggerBlobDownload(blob, filename);
      toast(`${filename} downloaded`, 'ok');
    } catch (err: any) {
      toast(`Download failed: ${err.message}`, 'err');
    } finally {
      setDownloadingFmt(null);
      hideLoad();
    }
  }

  const activeSheet =
    prepared?.sheets.find((s) => s.sheet_name === activeSheetName) ||
    prepared?.sheets[0] ||
    null;

  const activeCols = useMemo(
    () => (activeSheet ? activeSheet.matched_columns.map((c) => c.field) : []),
    [activeSheet]
  );
  const activeKeyCols = useMemo(
    () => (activeSheet ? activeSheet.matched_columns.filter((c) => c.is_key).map((c) => c.field) : []),
    [activeSheet]
  );
  const {
    selectedSearchFields: dmcSearchFields,
    setSelectedSearchFields: setDmcSearchFields,
  } = useTableSearchFields(activeCols, prepared?.object_name || state.obj);

  const filteredPreviewFallback = useMemo(
    () => filterRowsByKey(activeSheet?.preview_rows || [], sheetKeyFilter, dmcSearchFields),
    [activeSheet, sheetKeyFilter, dmcSearchFields]
  );

  const currentSheetPage = activeSheet ? (sheetPages[activeSheet.sheet_name] || 1) : 1;
  const { rows: paginatedPreviewRows, totalRows: activeSheetTotalRows } = useServerPaginatedRows({
    enabled: Boolean(state.projectId && activeSheet && activeSheet.row_count > (activeSheet.preview_rows?.length || 0)),
    endpoint: '/api/sap/dmc/sheet-rows',
    projectId: state.projectId,
    targetObject: state.obj,
    mockCycle: state.activeMock || 'mock-0',
    sheetName: activeSheet?.sheet_name || '',
    page: currentSheetPage,
    pageSize: 15,
    keyFilter: sheetKeyFilter,
    keyColumns: dmcSearchFields,
    fallbackRows: filteredPreviewFallback,
    serverTotalCount: activeSheet?.row_count || 0,
  });

  const hasData = Boolean(prepared && prepared.sheets.length > 0);

  return (
    <PageLayout>
      <PageGrid>
        {/* Left Column: Active Template & Matched Output Fields */}
        <GridCol span={3}>
          <Card>
            <CardHeader
              title="DMC Template Schema"
              subtitle={prepared ? `${prepared.object_name} (${prepared.data_source})` : state.obj}
            />
            <CardBody className="p-3 space-y-3">
              {activeSheet ? (
                <>
                  <div className="flex items-center justify-between px-1 pt-1">
                    <span className="text-[10.5px] font-semibold text-[var(--text-secondary)]">
                      Final Output Fields ({activeSheet.matched_columns.length}/{activeSheet.total_template_columns})
                    </span>
                    <span className="font-mono text-[9px] text-[var(--text-tertiary)]">
                      {activeSheet.structure}
                    </span>
                  </div>
                  <div className="space-y-1 max-h-[420px] overflow-y-auto pr-1">
                    {activeSheet.matched_columns.map((c, i) => (
                      <div
                        key={`${c.col_idx}-${c.field}`}
                        className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[var(--bg-tertiary)] border border-[var(--border-light)]"
                        title={`${c.label} | Source: ${c.source_column}${c.max_len ? ` | Max len: ${c.max_len}` : ''}`}
                      >
                        <span className="font-mono text-[9px] text-[var(--text-tertiary)] w-4 shrink-0">
                          {i + 1}.
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="font-mono text-[10.5px] text-teal-600 dark:text-teal-400 truncate">
                            {c.field}
                          </div>
                          <div className="text-[9px] text-[var(--text-tertiary)] truncate">
                            ← {c.source_column}
                          </div>
                        </div>
                        {c.is_key && (
                          <Badge variant="amber" className="text-[7px]">
                            KEY
                          </Badge>
                        )}
                        {c.is_mandatory && (
                          <Badge variant="red" className="text-[7px]">
                            *
                          </Badge>
                        )}
                      </div>
                    ))}
                  </div>
                </>
              ) : (
                <div className="text-[11px] text-[var(--text-tertiary)] px-1 py-4 text-center">
                  Run Step 7 transformation and prepare DMC to inspect matched SAP fields.
                </div>
              )}

              {prepared && prepared.unmapped_output_columns.length > 0 && (
                <div className="pt-2 border-t border-[var(--border)]">
                  <div className="text-[10px] font-semibold text-amber-600 dark:text-amber-400 mb-1 px-1">
                    Unmapped Output Columns ({prepared.unmapped_output_columns.length})
                  </div>
                  <div className="flex flex-wrap gap-1 px-1">
                    {prepared.unmapped_output_columns.map((u) => (
                      <Badge key={u} variant="neutral" className="text-[8.5px]">
                        {u}
                      </Badge>
                    ))}
                  </div>
                </div>
              )}
            </CardBody>
          </Card>
        </GridCol>

        {/* Middle Column: Multi-Sheet Preview, Validation & Downloads */}
        <GridCol span={6}>
          <PageHeader
            title="Step 8 — SAP DMC Cockpit Export"
            subtitle="Populate cloned SAP Migration Cockpit templates with your final output fields in XLSX & XML"
          >
            <Button
              variant="secondary"
              icon={<ArrowLeft className="w-3.5 h-3.5" />}
              onClick={() => navigate('/transform')}
            >
              Back
            </Button>
            <Button
              variant="warning"
              icon={<RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />}
              onClick={() => prepareDMC(false)}
              disabled={isLoading}
            >
              Prepare DMC
            </Button>
            {hasData && (
              <>
                <Button
                  variant="success"
                  icon={<FileSpreadsheet className="w-3.5 h-3.5" />}
                  onClick={() => downloadDMC('xlsx')}
                  disabled={downloadingFmt !== null}
                >
                  XLSX
                </Button>
                <Button
                  variant="success"
                  icon={<FileCode2 className="w-3.5 h-3.5" />}
                  onClick={() => downloadDMC('xml')}
                  disabled={downloadingFmt !== null}
                >
                  XML
                </Button>
              </>
            )}
            <Button
              variant="primary"
              icon={<ArrowRight className="w-3.5 h-3.5" />}
              onClick={() => navigate('/docs')}
              disabled={!hasData}
            >
              Next: Tech Docs
            </Button>
          </PageHeader>

          {prepared && (
            <StatsGrid>
              <StatBox
                value={prepared.source_row_count}
                label="Final Output Rows"
                color="var(--color-primary-500)"
              />
              <StatBox
                value={prepared.active_sheet_count}
                label="Populated Sheets"
                subtitle={`of ${prepared.total_template_sheets} template tabs`}
                color="var(--color-teal)"
              />
              <StatBox
                value={activeSheet ? activeSheet.matched_columns.length : 0}
                label="Matched Fields"
                subtitle={activeSheet ? activeSheet.sheet_name : '—'}
                color="var(--color-primary-500)"
              />
              <StatBox
                value={prepared.cockpit_ready ? 'Ready' : `${prepared.blockers.length} Issue(s)`}
                label="Cockpit Status"
                color={prepared.cockpit_ready ? 'var(--color-success)' : 'var(--color-danger)'}
              />
            </StatsGrid>
          )}

          {/* Mandatory (*) & Length Readiness Checks */}
          {prepared && (prepared.blockers.length > 0 || prepared.warnings.length > 0 || prepared.cockpit_ready) && (
            <div className="space-y-2 my-3">
              {prepared.blockers.length > 0 && (
                <InfoBox variant="error">
                  <div className="flex items-center gap-1.5 font-bold mb-1">
                    <XCircle className="w-4 h-4 shrink-0" />
                    <span>SAP Cockpit Blockers ({prepared.blockers.length}) — Missing Mandatory (*) Data</span>
                  </div>
                  <ul className="list-disc pl-5 space-y-0.5 text-[11px]">
                    {prepared.blockers.slice(0, 8).map((b, idx) => (
                      <li key={idx}>{b}</li>
                    ))}
                    {prepared.blockers.length > 8 && (
                      <li>…and {prepared.blockers.length - 8} more blocker(s)</li>
                    )}
                  </ul>
                </InfoBox>
              )}
              {prepared.warnings.length > 0 && (
                <InfoBox variant="warning">
                  <div className="flex items-center gap-1.5 font-bold mb-1">
                    <AlertTriangle className="w-4 h-4 shrink-0" />
                    <span>Pre-Upload Warnings ({prepared.warnings.length})</span>
                  </div>
                  <ul className="list-disc pl-5 space-y-0.5 text-[11px]">
                    {prepared.warnings.slice(0, 6).map((w, idx) => (
                      <li key={idx}>{w}</li>
                    ))}
                  </ul>
                </InfoBox>
              )}
              {prepared.cockpit_ready && (
                <InfoBox variant="success">
                  <div className="flex items-center gap-1.5 font-bold">
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                    <span>
                      SAP Cockpit Ready — All mandatory (*) fields populated and template structure preserved.
                    </span>
                  </div>
                </InfoBox>
              )}
            </div>
          )}
        </GridCol>

        {/* Right Column: Sheet Breakdown & Real SAP Cockpit Instructions */}
        <GridCol span={3}>
          <Card>
            <CardHeader title="Sheet Breakdown & LTMC Guide" />
            <CardBody className="p-3 space-y-3">
              {prepared && prepared.sheets.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[10.5px] font-semibold text-[var(--text-secondary)] px-1">
                    Populated Sheets Summary
                  </div>
                  {prepared.sheets.map((s) => (
                    <div
                      key={s.sheet_name}
                      className="px-2.5 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg-tertiary)]/60 flex items-center justify-between gap-2"
                    >
                      <div className="min-w-0">
                        <div className="text-[11px] font-semibold text-[var(--text-primary)] truncate">
                          {s.sheet_name}
                        </div>
                        <div className="font-mono text-[9px] text-[var(--text-tertiary)]">
                          {s.matched_columns.length} cols • {s.structure}
                        </div>
                      </div>
                      <Badge
                        variant={
                          s.missing_mandatory.length > 0 ||
                          Object.keys(s.blank_mandatory_counts).length > 0
                            ? 'red'
                            : 'green'
                        }
                      >
                        {s.row_count} rows
                      </Badge>
                    </div>
                  ))}
                </div>
              )}

              <InfoBox variant="info">
                <strong className="text-primary-600 dark:text-primary-400">
                  SAP S/4HANA Cockpit Upload Steps:
                </strong>
                <br />
                <br />
                1. Open <strong>LTMC</strong> or Fiori <strong>Migrate Your Data</strong>
                <br />
                2. Open project for <strong>{prepared?.object_name || state.obj}</strong>
                <br />
                3. Download <strong>XML</strong> (native SAP LTMC format) or <strong>XLSX</strong>
                <br />
                4. Upload file → Validate data &amp; resolve any mapping tasks
                <br />
                5. Run <strong>Simulate</strong> → verify zero errors
                <br />
                6. Execute <strong>Migrate</strong>
              </InfoBox>
            </CardBody>
          </Card>
        </GridCol>
      </PageGrid>

      {/* Full-Width Populated Migration Sheet Preview */}
      <div className="mt-6">
        <Card>
          <CardHeader
            title="Migration Sheet Preview (Final Output Fields Only)"
            subtitle={
              activeSheet
                ? `${activeSheet.sheet_name} (${activeSheet.structure}) • ${activeSheet.row_count} row(s) • Showing ${activeSheet.matched_columns.length} populated field(s)`
                : 'Run Step 7 transformation to populate SAP Cockpit sheets'
            }
          />
          <CardBody>
            {hasData && activeSheet ? (
              <div className="space-y-3">
                <div className="flex flex-wrap gap-1.5 border-b border-[var(--border)] pb-2.5">
                  {prepared!.sheets.map((s) => {
                    const isActive = s.sheet_name === activeSheet.sheet_name;
                    const hasBlockers =
                      s.missing_mandatory.length > 0 ||
                      Object.keys(s.blank_mandatory_counts).length > 0;
                    return (
                      <button
                        key={s.sheet_name}
                        type="button"
                        onClick={() => setActiveSheetName(s.sheet_name)}
                        className={`px-2.5 py-1.5 rounded-lg text-[11px] font-semibold border transition-all cursor-pointer flex items-center gap-1.5 ${
                          isActive
                            ? 'bg-primary-600 text-white border-primary-600 shadow-xs'
                            : 'bg-[var(--bg-tertiary)] text-[var(--text-secondary)] border-[var(--border)] hover:border-primary-400'
                        }`}
                      >
                        <span>{s.sheet_name}</span>
                        <span
                          className={`font-mono text-[9.5px] px-1.5 py-0.2 rounded ${
                            isActive ? 'bg-white/20 text-white' : 'bg-[var(--bg-secondary)]'
                          }`}
                        >
                          {s.row_count}
                        </span>
                        {hasBlockers && (
                          <span
                            className="w-1.5 h-1.5 rounded-full bg-red-400"
                            title="Missing mandatory (*) field"
                          />
                        )}
                      </button>
                    );
                  })}
                </div>

                <div className="p-3 rounded-xl border border-[var(--border)] bg-[var(--bg-tertiary)]/30">
                  <FieldSearchControls
                    availableFields={activeCols}
                    selectedFields={dmcSearchFields}
                    onSelectedFieldsChange={(fields) => {
                      setDmcSearchFields(fields);
                      if (activeSheet) {
                        setSheetPages(prev => ({ ...prev, [activeSheet.sheet_name]: 1 }));
                      }
                    }}
                    keyFilterValue={sheetKeyFilter}
                    onKeyFilterChange={(val) => {
                      setSheetKeyFilter(val);
                      if (activeSheet) {
                        setSheetPages(prev => ({ ...prev, [activeSheet.sheet_name]: 1 }));
                      }
                    }}
                    targetObject={prepared?.object_name || state.obj}
                    accentColor="teal"
                  />
                </div>

                <div className="rounded-xl border border-[var(--border)] overflow-hidden">
                  <DataTable
                    rows={paginatedPreviewRows}
                    cols={activeCols}
                    keyCols={activeKeyCols}
                  />
                  <TablePaginationFooter
                    currentPage={currentSheetPage}
                    totalRows={activeSheetTotalRows}
                    pageSize={15}
                    onPageChange={(newPage) => setSheetPages(prev => ({ ...prev, [activeSheet.sheet_name]: newPage }))}
                    isFiltered={!!sheetKeyFilter}
                    accentColor="teal"
                  />
                </div>
              </div>
            ) : (
              <EmptyState
                icon={<Package className="w-10 h-10 text-primary-500" />}
                message={
                  isLoading
                    ? 'Loading Step 7 transformed data from backend…'
                    : 'Click Prepare DMC after completing Step 7 transformation'
                }
              />
            )}
          </CardBody>
        </Card>
      </div>
    </PageLayout>
  );
}
