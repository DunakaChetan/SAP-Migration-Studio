import React from 'react';
import { Download } from 'lucide-react';
import { Card, CardHeader, CardBody, Button, DataTable } from '@/components/shared';
import { TablePaginationFooter } from './TablePaginationFooter';
import { downloadServerCsv, useServerPaginatedRows } from '@/utils/serverRows';

export interface ServerDataTableCardProps {
  title: string;
  tableCols: string[];
  allKeyColumns: string[];
  searchColumns?: string[];
  fallbackRows: Record<string, any>[];
  serverTotalCount: number;
  currentPage: number;
  onPageChange: (page: number) => void;
  endpoint: string;
  exportEndpoint: string;
  projectId?: string | null;
  targetObject?: string;
  mockCycle?: string;
  stage?: string;
  sourceId?: string;
  keyFilter?: string;
  exportButtonLabel: string;
  exportFilename: string;
  accentColor?: 'indigo' | 'purple' | 'violet' | 'teal' | 'cyan';
  editable?: boolean;
  onColumnEdit?: (col: string) => void;
  getRowDisplay?: (row: Record<string, any>) => Record<string, any>;
}

export function ServerDataTableCard({
  title,
  tableCols,
  allKeyColumns,
  searchColumns,
  fallbackRows,
  serverTotalCount,
  currentPage,
  onPageChange,
  endpoint,
  exportEndpoint,
  projectId,
  targetObject,
  mockCycle,
  stage,
  sourceId,
  keyFilter = '',
  exportButtonLabel,
  exportFilename,
  accentColor = 'cyan',
  editable = false,
  onColumnEdit,
  getRowDisplay,
}: ServerDataTableCardProps) {
  const effectiveTotal = Math.max(fallbackRows.length, serverTotalCount || 0);
  const useServer = Boolean(projectId && effectiveTotal > fallbackRows.length);

  const activeSearchColumns = searchColumns !== undefined ? searchColumns : allKeyColumns;

  const { rows: pageRows, totalRows } = useServerPaginatedRows({
    enabled: useServer,
    endpoint,
    projectId,
    targetObject,
    mockCycle,
    stage,
    sourceId,
    page: currentPage,
    pageSize: 15,
    keyFilter,
    columns: tableCols,
    keyColumns: activeSearchColumns,
    fallbackRows,
    serverTotalCount: effectiveTotal,
  });

  const displayRows = getRowDisplay
    ? pageRows.map(getRowDisplay)
    : pageRows;

  return (
    <Card>
      <CardHeader
        title={title}
        subtitle={`${totalRows} rows × ${tableCols.length} columns${keyFilter ? ' (filtered)' : ''}`}
      >
        <Button
          variant="secondary"
          size="sm"
          icon={<Download className="w-3 h-3" />}
          onClick={() =>
            downloadServerCsv({
              endpoint: exportEndpoint,
              projectId,
              targetObject,
              mockCycle,
              stage,
              sourceId,
              keyFilter,
              columns: tableCols,
              keyColumns: activeSearchColumns,
              filename: exportFilename,
              fallbackRows,
            })
          }
          className="ml-auto"
        >
          {exportButtonLabel}
        </Button>
      </CardHeader>
      <CardBody className="p-0 overflow-hidden">
        <DataTable
          rows={displayRows}
          cols={tableCols}
          keyCols={allKeyColumns}
          editable={editable}
          onColumnEdit={onColumnEdit}
        />
        <TablePaginationFooter
          currentPage={currentPage}
          totalRows={totalRows}
          pageSize={15}
          onPageChange={onPageChange}
          isFiltered={!!keyFilter}
          accentColor={accentColor}
        />
      </CardBody>
    </Card>
  );
}
