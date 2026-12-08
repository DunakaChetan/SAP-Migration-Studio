import { useEffect, useState } from 'react';
import { dl } from '@/lib/utils';

export interface PaginatedRowsResponse<T = Record<string, any>> {
  rows: T[];
  total_rows: number;
  unfiltered_total: number;
  page: number;
  page_size: number;
  total_pages: number;
}

export interface FetchRowsParams {
  endpoint: string;
  projectId: string;
  targetObject?: string;
  mockCycle?: string;
  stage?: string;
  sourceId?: string;
  sheetName?: string;
  page: number;
  pageSize?: number;
  keyFilter?: string;
  columns?: string[];
  keyColumns?: string[];
  extraParams?: Record<string, string | undefined>;
  signal?: AbortSignal;
}

function buildRowsQueryString(params: Omit<FetchRowsParams, 'endpoint' | 'signal'>): string {
  const qs = new URLSearchParams();
  qs.set('project_id', params.projectId);
  if (params.targetObject) qs.set('target_object', params.targetObject);
  if (params.mockCycle) qs.set('mock_cycle', params.mockCycle);
  if (params.stage) qs.set('stage', params.stage);
  if (params.sourceId) qs.set('source_id', params.sourceId);
  if (params.sheetName) qs.set('sheet_name', params.sheetName);
  if (params.page) qs.set('page', String(params.page));
  if (params.pageSize) qs.set('page_size', String(params.pageSize));
  if (params.keyFilter) qs.set('key_filter', params.keyFilter);
  if (params.columns && params.columns.length > 0) qs.set('columns', params.columns.join(','));
  if (params.keyColumns !== undefined) {
    qs.set('key_columns', params.keyColumns.length > 0 ? params.keyColumns.join(',') : '__NONE__');
  }
  if (params.extraParams) {
    Object.entries(params.extraParams).forEach(([k, v]) => {
      if (v !== undefined && v !== '') qs.set(k, v);
    });
  }
  return qs.toString();
}

export async function fetchPaginatedStageRows<T = Record<string, any>>(
  params: FetchRowsParams
): Promise<PaginatedRowsResponse<T>> {
  const qs = buildRowsQueryString(params);
  const base = import.meta.env.VITE_BACKEND_URL || '';
  const res = await fetch(`${base}${params.endpoint}?${qs}`, { signal: params.signal });
  if (!res.ok) {
    throw new Error(`Failed to fetch paginated rows (${res.status})`);
  }
  const data = await res.json();
  return {
    rows: data.rows || data.data || [],
    total_rows: Number(data.total_rows ?? (data.rows || data.data || []).length),
    unfiltered_total: Number(data.unfiltered_total ?? data.total_rows ?? 0),
    page: Number(data.page ?? params.page),
    page_size: Number(data.page_size ?? params.pageSize ?? 15),
    total_pages: Number(data.total_pages ?? 1),
  };
}

export interface StreamCsvParams {
  endpoint: string;
  projectId?: string | null;
  targetObject?: string;
  mockCycle?: string;
  stage?: string;
  sourceId?: string;
  keyFilter?: string;
  columns?: string[];
  keyColumns?: string[];
  filename: string;
  extraParams?: Record<string, string | undefined>;
  fallbackRows?: Record<string, any>[];
}

export async function downloadServerCsv(params: StreamCsvParams): Promise<boolean> {
  if (params.projectId) {
    try {
      const qs = new URLSearchParams();
      qs.set('project_id', params.projectId);
      if (params.targetObject) qs.set('target_object', params.targetObject);
      if (params.mockCycle) qs.set('mock_cycle', params.mockCycle);
      if (params.stage) qs.set('stage', params.stage);
      if (params.sourceId) qs.set('source_id', params.sourceId);
      if (params.keyFilter) qs.set('key_filter', params.keyFilter);
      if (params.columns && params.columns.length > 0) qs.set('columns', params.columns.join(','));
      if (params.keyColumns !== undefined) {
        qs.set('key_columns', params.keyColumns.length > 0 ? params.keyColumns.join(',') : '__NONE__');
      }
      if (params.filename) qs.set('filename', params.filename);
      if (params.extraParams) {
        Object.entries(params.extraParams).forEach(([k, v]) => {
          if (v !== undefined && v !== '') qs.set(k, v);
        });
      }
      const base = import.meta.env.VITE_BACKEND_URL || '';
      const res = await fetch(`${base}${params.endpoint}?${qs.toString()}`);
      if (res.ok) {
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = params.filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        return true;
      }
    } catch {
      // Fallback to local rows below
    }
  }

  const rows = params.fallbackRows || [];
  if (!rows.length) return false;
  const cols = params.columns && params.columns.length > 0 ? params.columns : Object.keys(rows[0] || {});
  const csv = [
    cols.join(','),
    ...rows.map((r) => cols.map((c) => `"${String(r[c] ?? '').replace(/"/g, '""')}"`).join(',')),
  ].join('\n');
  dl(csv, params.filename, 'text/csv');
  return true;
}

export function useServerPaginatedRows<T = Record<string, any>>({
  enabled,
  endpoint,
  projectId,
  targetObject,
  mockCycle,
  stage,
  sourceId,
  sheetName,
  page,
  pageSize = 15,
  keyFilter = '',
  columns,
  keyColumns,
  extraParams,
  fallbackRows,
  serverTotalCount,
}: {
  enabled: boolean;
  endpoint: string;
  projectId?: string | null;
  targetObject?: string;
  mockCycle?: string;
  stage?: string;
  sourceId?: string;
  sheetName?: string;
  page: number;
  pageSize?: number;
  keyFilter?: string;
  columns?: string[];
  keyColumns?: string[];
  extraParams?: Record<string, string | undefined>;
  fallbackRows: T[];
  serverTotalCount: number;
}) {
  const [serverRows, setServerRows] = useState<T[] | null>(null);
  const [serverFilteredTotal, setServerFilteredTotal] = useState<number | null>(null);
  const [isLoading, setIsLoading] = useState(false);

  const colsKey = (columns || []).join(',');
  const keysKey = keyColumns !== undefined ? (keyColumns.length > 0 ? keyColumns.join(',') : '__NONE__') : '';
  const extraKey = extraParams ? JSON.stringify(extraParams) : '';

  const needsServerFetch =
    enabled &&
    Boolean(projectId) &&
    (page > 1 || Boolean(keyFilter.trim()) || (Boolean(sheetName) && fallbackRows.length === 0));

  useEffect(() => {
    if (!needsServerFetch || !projectId) {
      setServerRows(null);
      setServerFilteredTotal(null);
      setIsLoading(false);
      return;
    }

    const controller = new AbortController();
    setIsLoading(true);
    fetchPaginatedStageRows<T>({
      endpoint,
      projectId,
      targetObject,
      mockCycle,
      stage,
      sourceId,
      sheetName,
      page,
      pageSize,
      keyFilter,
      columns,
      keyColumns,
      extraParams,
      signal: controller.signal,
    })
      .then((res) => {
        setServerRows(res.rows);
        setServerFilteredTotal(res.total_rows);
      })
      .catch((err) => {
        if (err?.name !== 'AbortError') {
          setServerRows(null);
          setServerFilteredTotal(null);
        }
      })
      .finally(() => {
        setIsLoading(false);
      });

    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needsServerFetch, endpoint, projectId, targetObject, mockCycle, stage, sourceId, sheetName, page, pageSize, keyFilter, colsKey, keysKey, extraKey]);

  if (needsServerFetch && serverRows !== null) {
    return {
      rows: serverRows,
      totalRows: serverFilteredTotal ?? serverTotalCount,
      isLoading,
    };
  }

  const start = (Math.max(1, page) - 1) * pageSize;
  const trimmedFilter = Boolean(keyFilter.trim());
  return {
    rows: fallbackRows.slice(start, start + pageSize),
    totalRows: trimmedFilter ? fallbackRows.length : Math.max(fallbackRows.length, serverTotalCount || 0),
    isLoading,
  };
}
