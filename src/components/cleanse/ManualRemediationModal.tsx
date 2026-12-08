import React, { useState, useEffect, useMemo, useCallback, useDeferredValue } from 'react';
import {
  Wrench, X, Search, ChevronDown, ChevronRight, ChevronLeft,
  CheckCircle2, Copy, ShieldAlert, Check, Save
} from 'lucide-react';
import { Button } from '@/components/shared';

export interface RemediationWarningItem {
  rule_code: string;
  row: number;
  field: string;
  reason: string;
  message: string;
  current_value?: string;
  primary_key?: string;
}

interface IndexedWarning {
  warning: RemediationWarningItem;
  fixKey: string;
  reactKey: string;
  currentVal: string;
  pkVal: string;
  searchHaystack: string;
}

interface ManualRemediationModalProps {
  isOpen: boolean;
  targetObject?: string;
  warningList: RemediationWarningItem[];
  cleanedRows: Record<string, any>[];
  onClose: () => void;
  onApplyFixes: (fixValues: Record<string, string>) => Promise<void> | void;
  onToast?: (message: string, variant?: 'ok' | 'err' | 'warn' | 'info') => void;
}

const ITEMS_PER_FIELD_PAGE = 20;

interface FieldPaginationBarProps {
  currentPage: number;
  totalPages: number;
  summaryText: string;
  compactTop?: boolean;
  onPrev: () => void;
  onNext: () => void;
}

function FieldPaginationBar({
  currentPage,
  totalPages,
  summaryText,
  compactTop = false,
  onPrev,
  onNext,
}: FieldPaginationBarProps) {
  if (totalPages <= 1) return null;
  return (
    <div
      className={
        compactTop
          ? 'flex items-center justify-between px-3 py-2 rounded-lg bg-slate-100/80 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 text-[11px] text-slate-600 dark:text-slate-300'
          : 'flex items-center justify-between pt-2 border-t border-slate-200 dark:border-slate-800 text-[11px] text-slate-500 dark:text-slate-400'
      }
    >
      <span className="font-mono">{summaryText}</span>
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          onClick={onPrev}
          disabled={currentPage <= 1}
          className="px-2 py-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed flex items-center gap-0.5 text-[10.5px] font-semibold"
        >
          <ChevronLeft className="w-3.5 h-3.5" /> Prev
        </button>
        <span className="px-2 font-mono font-bold text-[10.5px]">
          Page {currentPage} / {totalPages}
        </span>
        <button
          type="button"
          onClick={onNext}
          disabled={currentPage >= totalPages}
          className="px-2 py-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed flex items-center gap-0.5 text-[10.5px] font-semibold"
        >
          Next <ChevronRight className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
}

interface WarningCardProps {
  item: IndexedWarning;
  value: string;
  onChangeValue: (fixKey: string, nextValue: string) => void;
}

/**
 * Memoized single warning row card so typing in one input does not re-render sibling cards.
 */
const WarningRowCard = React.memo(function WarningRowCard({
  item,
  value,
  onChangeValue,
}: WarningCardProps) {
  const { warning, fixKey, currentVal, pkVal } = item;
  const isFixed = value.trim() !== '';

  return (
    <div
      className={`p-3.5 rounded-xl border ${
        isFixed
          ? 'bg-emerald-50/20 dark:bg-emerald-950/10 border-emerald-300 dark:border-emerald-900/60 shadow-xs'
          : 'bg-slate-50/60 dark:bg-slate-950/40 border-slate-200 dark:border-slate-800 hover:border-amber-300 dark:hover:border-amber-700'
      }`}
    >
      {/* Item Top Info */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-slate-200/60 dark:border-slate-800/60 mb-2.5">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="px-2 py-0.5 rounded-md font-mono text-[10.5px] font-bold bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
            Row #{warning.row}
          </span>
          {pkVal && (
            <span className="px-2 py-0.5 rounded-md font-mono text-[10.5px] font-medium bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800">
              PK: {pkVal}
            </span>
          )}
          <span className="text-[10.5px] font-mono font-semibold text-slate-500 dark:text-slate-400">
            · {warning.rule_code}
          </span>
        </div>

        <div className="flex items-center gap-2">
          {isFixed ? (
            <span className="flex items-center gap-1 text-[10.5px] font-bold text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/60 px-2 py-0.5 rounded-md border border-emerald-200 dark:border-emerald-800">
              <CheckCircle2 className="w-3 h-3 text-emerald-600 dark:text-emerald-400" /> Corrected
            </span>
          ) : (
            <span className="text-[10px] font-bold text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/60 px-2 py-0.5 rounded-md border border-amber-200 dark:border-amber-800">
              Requires Input
            </span>
          )}
        </div>
      </div>

      {/* Content Grid: Invalid Value vs Input */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5 items-start">
        <div className="space-y-1.5">
          <div className="flex items-center gap-2 text-[11px] text-slate-600 dark:text-slate-400 font-mono">
            <span>Current Invalid Value:</span>
            <span className="font-bold text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/50 px-2 py-0.5 rounded border border-red-200 dark:border-red-900/60 line-through break-all">
              {currentVal ? String(currentVal) : '(empty / null)'}
            </span>
          </div>
          <div className="p-2 rounded-lg bg-amber-50/80 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900/50 text-[11px] text-amber-900 dark:text-amber-200 flex items-start gap-1.5">
            <ShieldAlert className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 mt-0.5 shrink-0" />
            <span>{warning.reason || warning.message || 'Validation constraint violated.'}</span>
          </div>
        </div>

        <div className="space-y-1">
          <div className="flex items-center justify-between">
            <label className="text-[10px] font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider">
              Corrected {warning.field} Value
            </label>
          </div>
          <div className="relative">
            <input
              type="text"
              value={value}
              onChange={(e) => onChangeValue(fixKey, e.target.value)}
              placeholder={`Enter clean ${warning.field} value...`}
              className={`w-full px-3 py-1.5 pr-7 text-[12px] font-mono rounded-lg outline-none ${
                isFixed
                  ? 'bg-emerald-50/30 dark:bg-emerald-950/20 border border-emerald-500 text-slate-900 dark:text-white focus:ring-1 focus:ring-emerald-500'
                  : 'bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white placeholder:text-slate-400 focus:ring-1 focus:ring-amber-500 focus:border-amber-500'
              }`}
            />
            {value && (
              <button
                type="button"
                onClick={() => onChangeValue(fixKey, '')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 p-0.5"
                title="Clear input"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
});

/**
 * Isolated Manual Remediation Studio modal with pre-indexed search, memoized row cards,
 * and per-field pagination so typing remains instant even with 1,000+ warnings.
 */
export const ManualRemediationModal = React.memo(function ManualRemediationModal({
  isOpen,
  targetObject,
  warningList,
  cleanedRows,
  onClose,
  onApplyFixes,
  onToast,
}: ManualRemediationModalProps) {
  const [manualFixValues, setManualFixValues] = useState<Record<string, string>>({});
  const [modalSearch, setModalSearch] = useState('');
  const deferredSearch = useDeferredValue(modalSearch);
  const [modalFilter, setModalFilter] = useState<'all' | 'unresolved' | 'fixed'>('all');
  const [modalExpandedFields, setModalExpandedFields] = useState<Record<string, boolean>>({});
  const [groupBulkInputs, setGroupBulkInputs] = useState<Record<string, string>>({});
  const [fieldPages, setFieldPages] = useState<Record<string, number>>({});

  // Pre-compute search metadata and values once per dataset/warning change
  const indexedWarnings = useMemo<IndexedWarning[]>(() => {
    return warningList.map((warning, idx) => {
      const fixKey = `${warning.row}::${warning.field}::${warning.rule_code}`;
      const rowIndex = warning.row - 1;
      const rowObj = rowIndex >= 0 ? cleanedRows[rowIndex] : undefined;
      const currentVal = String(warning.current_value ?? (rowObj && rowObj[warning.field]) ?? '');
      const pkVal = String(
        warning.primary_key ||
        (rowObj ? (rowObj.KUNNR || rowObj.LIFNR || rowObj.MATNR || rowObj.CUSTOMER_ID || '') : '')
      );
      const searchHaystack = `${warning.field || ''} ${warning.rule_code || ''} ${warning.reason || warning.message || ''} ${warning.row} ${currentVal} ${pkVal}`.toLowerCase();

      return {
        warning,
        fixKey,
        reactKey: `${fixKey}::${idx}`,
        currentVal,
        pkVal,
        searchHaystack,
      };
    });
  }, [warningList, cleanedRows]);

  // Reset modal transient states cleanly each time it opens
  useEffect(() => {
    if (!isOpen) return;
    setManualFixValues({});
    setModalSearch('');
    setModalFilter('all');
    setGroupBulkInputs({});
    setFieldPages({});

    // Expand only the first field group by default for large warning sets to keep opening instant
    const distinctFields = Array.from(new Set(warningList.map(w => w.field || 'OTHER'))).sort();
    if (warningList.length > 40 && distinctFields.length > 1) {
      const initialExpanded: Record<string, boolean> = {};
      distinctFields.forEach((f, idx) => {
        initialExpanded[f] = idx === 0;
      });
      setModalExpandedFields(initialExpanded);
    } else {
      setModalExpandedFields({});
    }
  }, [isOpen, warningList]);

  const handleChangeFixValue = useCallback((fixKey: string, nextValue: string) => {
    setManualFixValues(prev => {
      if ((prev[fixKey] ?? '') === nextValue) return prev;
      if (nextValue === '') {
        const copy = { ...prev };
        delete copy[fixKey];
        return copy;
      }
      return { ...prev, [fixKey]: nextValue };
    });
  }, []);

  const fixedCount = useMemo(() => {
    let count = 0;
    for (const item of indexedWarnings) {
      const v = manualFixValues[item.fixKey];
      if (v && v.trim() !== '') count += 1;
    }
    return count;
  }, [indexedWarnings, manualFixValues]);

  const unresolvedCount = warningList.length - fixedCount;
  const progressPercent = warningList.length > 0 ? Math.round((fixedCount / warningList.length) * 100) : 0;

  const baseGroupData = useMemo(() => {
    const groups: Record<string, IndexedWarning[]> = {};
    for (const item of indexedWarnings) {
      const f = item.warning.field || 'OTHER';
      if (!groups[f]) groups[f] = [];
      groups[f].push(item);
    }
    return {
      groupedByField: groups,
      fieldKeys: Object.keys(groups).sort(),
      filteredCount: indexedWarnings.length,
    };
  }, [indexedWarnings]);

  const { groupedByField, fieldKeys, filteredCount } = useMemo(() => {
    const q = deferredSearch.toLowerCase().trim();
    if (modalFilter === 'all' && !q) {
      return baseGroupData;
    }

    const groups: Record<string, IndexedWarning[]> = {};
    let totalMatched = 0;

    for (const item of indexedWarnings) {
      const fixedVal = manualFixValues[item.fixKey] || '';
      const isFixed = fixedVal.trim() !== '';

      if (modalFilter === 'unresolved' && isFixed) continue;
      if (modalFilter === 'fixed' && !isFixed) continue;

      if (q && !item.searchHaystack.includes(q) && !fixedVal.toLowerCase().includes(q)) {
        continue;
      }

      const f = item.warning.field || 'OTHER';
      if (!groups[f]) groups[f] = [];
      groups[f].push(item);
      totalMatched += 1;
    }

    return {
      groupedByField: groups,
      fieldKeys: Object.keys(groups).sort(),
      filteredCount: totalMatched,
    };
  }, [baseGroupData, indexedWarnings, manualFixValues, modalFilter, deferredSearch]);

  // Reset pagination to page 1 when search or filter changes
  useEffect(() => {
    setFieldPages({});
  }, [deferredSearch, modalFilter]);

  const toggleFieldGroup = useCallback((fieldName: string) => {
    setModalExpandedFields(prev => ({
      ...prev,
      [fieldName]: prev[fieldName] === undefined ? false : !prev[fieldName],
    }));
  }, []);

  const expandAllFields = useCallback((expand: boolean) => {
    const updated: Record<string, boolean> = {};
    fieldKeys.forEach(f => { updated[f] = expand; });
    setModalExpandedFields(updated);
  }, [fieldKeys]);

  const applyToAllSameField = useCallback((targetField: string, valToApply: string) => {
    if (!valToApply.trim()) return;
    setManualFixValues(prev => {
      const copy = { ...prev };
      for (const item of indexedWarnings) {
        if ((item.warning.field || 'OTHER') === targetField) {
          copy[item.fixKey] = valToApply;
        }
      }
      return copy;
    });
    onToast?.(`Applied "${valToApply}" across all ${targetField} warning records`, 'ok');
  }, [indexedWarnings, onToast]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/80 p-4"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        className="w-full max-w-5xl max-h-[88vh] bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-800 flex flex-col overflow-hidden"
        style={{ boxShadow: '0 25px 60px rgba(0,0,0,0.6)' }}
      >
        {/* Modal Header */}
        <div className="px-6 py-4.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 shrink-0">
          <div className="flex items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <div className="p-2.5 rounded-xl bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20 shrink-0">
                <Wrench className="w-5 h-5" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h3 className="font-bold text-[16px] text-slate-900 dark:text-white leading-snug">
                    Manual Remediation Studio
                  </h3>
                  <span className="px-2 py-0.5 rounded-full text-[9.5px] font-mono font-bold bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-700/50">
                    {targetObject || 'MASTER DATA'}
                  </span>
                </div>
                <p className="text-[12px] text-slate-600 dark:text-slate-400 mt-0.5">
                  Grouped by target field — paginated {ITEMS_PER_FIELD_PAGE} rows per page for instant editing
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2.5 shrink-0">
              <span className="px-3 py-1 rounded-lg text-[11px] font-bold bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-800 font-mono">
                {warningList.length} Total
              </span>
              <span className="px-3 py-1 rounded-lg text-[11px] font-bold bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-800 font-mono">
                {fixedCount} Fixed ({progressPercent}%)
              </span>
              <button
                type="button"
                onClick={onClose}
                className="p-1.5 rounded-xl text-slate-400 hover:text-slate-700 dark:hover:text-white hover:bg-slate-200 dark:hover:bg-slate-800 transition-colors cursor-pointer ml-1"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
          </div>

          {warningList.length > 0 && (
            <div className="mt-3 w-full bg-slate-200 dark:bg-slate-800 h-1.5 rounded-full overflow-hidden">
              <div
                className="h-full bg-gradient-to-r from-emerald-500 to-teal-400 transition-all duration-300"
                style={{ width: `${progressPercent}%` }}
              />
            </div>
          )}
        </div>

        {/* Search & Filter Toolbar */}
        <div className="px-6 py-2.5 border-b border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-950/80 flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2 flex-1 min-w-[260px] max-w-md">
            <div className="relative w-full">
              <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={modalSearch}
                onChange={(e) => setModalSearch(e.target.value)}
                placeholder="Search field, rule, row #, value, PK, or reason..."
                className="w-full pl-8.5 pr-8 py-1.5 rounded-lg text-[11.5px] bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:ring-1 focus:ring-amber-500"
              />
              {modalSearch && (
                <button
                  type="button"
                  onClick={() => setModalSearch('')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setModalFilter('all')}
                className={`px-3 py-1 rounded-lg text-[11px] font-semibold transition-colors cursor-pointer ${
                  modalFilter === 'all'
                    ? 'bg-amber-500 text-white shadow-sm font-bold'
                    : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                All ({warningList.length})
              </button>
              <button
                type="button"
                onClick={() => setModalFilter('unresolved')}
                className={`px-3 py-1 rounded-lg text-[11px] font-semibold transition-colors cursor-pointer ${
                  modalFilter === 'unresolved'
                    ? 'bg-amber-500 text-white shadow-sm font-bold'
                    : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                Unresolved ({unresolvedCount})
              </button>
              <button
                type="button"
                onClick={() => setModalFilter('fixed')}
                className={`px-3 py-1 rounded-lg text-[11px] font-semibold transition-colors cursor-pointer ${
                  modalFilter === 'fixed'
                    ? 'bg-emerald-600 text-white shadow-sm font-bold'
                    : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                Fixed ({fixedCount})
              </button>
            </div>

            {fieldKeys.length > 1 && (
              <div className="flex items-center gap-1 border-l border-slate-300 dark:border-slate-700 pl-2">
                <button
                  type="button"
                  onClick={() => expandAllFields(true)}
                  className="text-[10.5px] font-medium text-slate-500 hover:text-slate-900 dark:hover:text-white px-1.5 py-0.5 rounded cursor-pointer"
                  title="Expand all field groups"
                >
                  Expand All
                </button>
                <span className="text-slate-300 dark:text-slate-700 text-[10px]">·</span>
                <button
                  type="button"
                  onClick={() => expandAllFields(false)}
                  className="text-[10.5px] font-medium text-slate-500 hover:text-slate-900 dark:hover:text-white px-1.5 py-0.5 rounded cursor-pointer"
                  title="Collapse all field groups"
                >
                  Collapse All
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Field Grouped Remediation Accordion */}
        <div className="flex-1 overflow-y-auto p-6 space-y-4 bg-slate-50 dark:bg-slate-950">
          {fieldKeys.map((field) => {
            const items = groupedByField[field] || [];
            const expanded = modalExpandedFields[field] !== false;

            const groupFixedCount = items.reduce((acc, w) => {
              const v = manualFixValues[w.fixKey];
              return v && v.trim() !== '' ? acc + 1 : acc;
            }, 0);
            const isAllGroupFixed = groupFixedCount === items.length && items.length > 0;
            const bulkInputVal = groupBulkInputs[field] ?? '';

            const totalFieldPages = Math.max(1, Math.ceil(items.length / ITEMS_PER_FIELD_PAGE));
            const currentFieldPage = Math.min(fieldPages[field] || 1, totalFieldPages);
            const pageStart = (currentFieldPage - 1) * ITEMS_PER_FIELD_PAGE;
            const pageItems = expanded ? items.slice(pageStart, pageStart + ITEMS_PER_FIELD_PAGE) : [];

            return (
              <div
                key={field}
                className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-sm overflow-hidden"
              >
                {/* Field Group Header Bar */}
                <div
                  onClick={() => toggleFieldGroup(field)}
                  className="px-5 py-3.5 bg-slate-100/70 dark:bg-slate-950/70 border-b border-slate-200 dark:border-slate-800/80 flex flex-wrap items-center justify-between gap-3 cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-950 transition-colors select-none"
                >
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      className="p-1 rounded-lg hover:bg-slate-200 dark:hover:bg-slate-800 text-slate-500 dark:text-slate-400"
                    >
                      {expanded ? (
                        <ChevronDown className="w-4 h-4 text-slate-700 dark:text-slate-200" />
                      ) : (
                        <ChevronRight className="w-4 h-4 text-slate-400" />
                      )}
                    </button>

                    <div className="flex items-center gap-2">
                      <span className="font-mono text-[13px] font-bold px-2.5 py-0.5 rounded-lg bg-violet-100 dark:bg-violet-950/80 text-violet-800 dark:text-violet-300 border border-violet-200 dark:border-violet-800/60 shadow-xs">
                        {field}
                      </span>
                      <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                        {items.length} {items.length === 1 ? 'issue' : 'issues'}
                      </span>
                    </div>

                    <div className="hidden sm:flex items-center gap-1.5 ml-2">
                      {isAllGroupFixed ? (
                        <span className="flex items-center gap-1 text-[10.5px] font-bold text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/60 px-2.5 py-0.5 rounded-md border border-emerald-200 dark:border-emerald-800 font-mono">
                          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" /> All {items.length} Fixed
                        </span>
                      ) : groupFixedCount > 0 ? (
                        <span className="text-[10.5px] font-bold text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/60 px-2.5 py-0.5 rounded-md border border-amber-200 dark:border-amber-800 font-mono">
                          {groupFixedCount} of {items.length} fixed
                        </span>
                      ) : null}
                    </div>
                  </div>

                  {/* Quick Bulk Fill Toolbar */}
                  <div
                    className="flex items-center gap-2"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        value={bulkInputVal}
                        onChange={(e) => setGroupBulkInputs(prev => ({ ...prev, [field]: e.target.value }))}
                        placeholder={`Set all ${field} to...`}
                        className="px-2.5 py-1 text-[11px] font-mono rounded-lg bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:ring-1 focus:ring-violet-500 w-44 sm:w-56"
                      />
                      <button
                        type="button"
                        onClick={() => applyToAllSameField(field, bulkInputVal)}
                        disabled={!bulkInputVal.trim()}
                        className="px-2.5 py-1 rounded-lg text-[11px] font-bold text-violet-700 dark:text-violet-300 bg-violet-50 dark:bg-violet-950/60 hover:bg-violet-100 dark:hover:bg-violet-900/60 border border-violet-200 dark:border-violet-800 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed flex items-center gap-1"
                        title={`Apply "${bulkInputVal}" to all ${items.length} records of ${field}`}
                      >
                        <Copy className="w-3 h-3" /> Apply to All ({items.length})
                      </button>
                    </div>
                  </div>
                </div>

                {/* Dropdown Issues Content */}
                {expanded && (
                  <div className="p-4 space-y-3 bg-white dark:bg-slate-900 border-t border-slate-100 dark:border-slate-800/60">
                    {/email|smtp|kunnr|lifnr|name|tax|iban/i.test(field) && (
                      <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900/50 text-[11px] text-amber-900 dark:text-amber-200 flex items-center gap-2 mb-2">
                        <ShieldAlert className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                        <span>
                          <strong>Protected Master Data:</strong> Automated overwrites were blocked to prevent corrupting customer master data. Please verify each row or use <em>Apply to All</em> above for verified corrections.
                        </span>
                      </div>
                    )}

                    <FieldPaginationBar
                      currentPage={currentFieldPage}
                      totalPages={totalFieldPages}
                      summaryText={`Showing ${pageStart + 1}–${Math.min(pageStart + ITEMS_PER_FIELD_PAGE, items.length)} of ${items.length} ${field} issues`}
                      compactTop
                      onPrev={() => setFieldPages(prev => ({ ...prev, [field]: Math.max(1, currentFieldPage - 1) }))}
                      onNext={() => setFieldPages(prev => ({ ...prev, [field]: Math.min(totalFieldPages, currentFieldPage + 1) }))}
                    />

                    {pageItems.map((item) => (
                      <WarningRowCard
                        key={item.reactKey}
                        item={item}
                        value={manualFixValues[item.fixKey] ?? ''}
                        onChangeValue={handleChangeFixValue}
                      />
                    ))}

                    <FieldPaginationBar
                      currentPage={currentFieldPage}
                      totalPages={totalFieldPages}
                      summaryText={`Page ${currentFieldPage} of ${totalFieldPages} (${items.length} issues)`}
                      onPrev={() => setFieldPages(prev => ({ ...prev, [field]: Math.max(1, currentFieldPage - 1) }))}
                      onNext={() => setFieldPages(prev => ({ ...prev, [field]: Math.min(totalFieldPages, currentFieldPage + 1) }))}
                    />
                  </div>
                )}
              </div>
            );
          })}

          {filteredCount === 0 && (
            <div className="flex flex-col items-center justify-center py-16 text-center gap-3">
              <div className="w-12 h-12 rounded-2xl bg-emerald-100 dark:bg-emerald-900/40 text-emerald-600 dark:text-emerald-400 flex items-center justify-center">
                <Check className="w-6 h-6" />
              </div>
              <div className="font-bold text-[14px] text-slate-900 dark:text-white">
                {modalSearch || modalFilter !== 'all' ? 'No matching warning items found' : 'All warnings resolved!'}
              </div>
              <p className="text-[11.5px] text-slate-500 dark:text-slate-400 max-w-sm">
                {modalSearch ? 'Try adjusting your search query or switching filter tabs.' : 'No outstanding manual review items for this dataset.'}
              </p>
            </div>
          )}
        </div>

        {/* Modal Footer */}
        <div className="px-6 py-4 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3">
            <span className="text-[12px] text-slate-600 dark:text-slate-400 font-medium">
              {fixedCount > 0 ? (
                <span className="text-emerald-600 dark:text-emerald-400 font-bold">
                  {fixedCount} of {warningList.length} values ready to apply
                </span>
              ) : (
                <span>Enter corrected values above to proceed</span>
              )}
            </span>
            {fixedCount > 0 && (
              <button
                type="button"
                onClick={() => setManualFixValues({})}
                className="text-[10.5px] font-semibold text-slate-400 hover:text-red-500 underline cursor-pointer"
              >
                Clear all
              </button>
            )}
          </div>

          <div className="flex items-center gap-2.5">
            <Button variant="secondary" size="sm" onClick={onClose}>
              Cancel
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon={<Save className="w-3.5 h-3.5" />}
              onClick={() => onApplyFixes(manualFixValues)}
              disabled={warningList.length === 0 || fixedCount === 0}
              className="bg-emerald-600 hover:bg-emerald-700 text-white font-bold shadow-md shadow-emerald-600/20"
            >
              Apply {fixedCount > 0 ? `${fixedCount} Fix${fixedCount > 1 ? 'es' : ''}` : 'Fixes'} & Update Dataset
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
});
