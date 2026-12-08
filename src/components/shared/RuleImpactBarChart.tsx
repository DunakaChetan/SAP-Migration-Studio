import React, { useEffect, useMemo, useRef, useState } from 'react';
import ReactECharts from 'echarts-for-react';
import {
  BarChart3,
  ChevronLeft,
  ChevronRight,
  Download,
  MousePointerClick,
  Search,
  X,
} from 'lucide-react';
import { dl } from '@/lib/utils';

export interface RuleChangeDetail {
  row?: number | string;
  pk?: string;
  field: string;
  oldValue: string;
  newValue: string;
  phase?: string;
  details?: string;
}

export interface RuleImpactGroup {
  ruleName: string;
  category?: string;
  totalChanges: number;
  affectedRows: number;
  fields: string[];
  changes: RuleChangeDetail[];
}

interface RuleImpactBarChartProps {
  title?: string;
  subtitle?: string;
  groups: RuleImpactGroup[];
  accentColor?: 'purple' | 'violet' | 'emerald' | 'amber';
  emptyMessage?: string;
  metricPrimaryLabel?: string;
  tooltipMetricLabel?: string;
  tooltipActionLabel?: string;
  unitNoun?: string;
  unitSingular?: string;
  dialogTitlePrefix?: string;
  summaryTitle?: string;
  beforeColLabel?: string;
  afterColLabel?: string;
  strikeBefore?: boolean;
  groupNounSingular?: string;
  groupNounPlural?: string;
  onBarClick?: (group: RuleImpactGroup) => void;
}

const ACCENT_PALETTES: Record<
  'purple' | 'violet' | 'emerald' | 'amber',
  {
    bar: string;
    barHover: string;
    activeTab: string;
    badge: string;
    headerIcon: string;
    shadow: string;
  }
> = {
  purple: {
    bar: '#4f46e5',
    barHover: '#4338ca',
    activeTab: 'bg-indigo-600 text-white shadow-xs',
    badge: 'bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800',
    headerIcon: 'text-indigo-600 dark:text-indigo-400',
    shadow: 'rgba(79, 70, 229, 0.22)',
  },
  violet: {
    bar: '#4f46e5',
    barHover: '#4338ca',
    activeTab: 'bg-indigo-600 text-white shadow-xs',
    badge: 'bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800',
    headerIcon: 'text-indigo-600 dark:text-indigo-400',
    shadow: 'rgba(79, 70, 229, 0.22)',
  },
  emerald: {
    bar: '#059669',
    barHover: '#047857',
    activeTab: 'bg-emerald-600 text-white shadow-xs',
    badge: 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800',
    headerIcon: 'text-emerald-600 dark:text-emerald-400',
    shadow: 'rgba(5, 150, 105, 0.22)',
  },
  amber: {
    bar: '#d97706',
    barHover: '#b45309',
    activeTab: 'bg-amber-600 text-white shadow-xs',
    badge: 'bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800',
    headerIcon: 'text-amber-600 dark:text-amber-400',
    shadow: 'rgba(217, 119, 6, 0.22)',
  },
};

const FRIENDLY_RULE_LABELS: Record<string, string> = {
  PhoneClean: 'Phone Cleanup',
  'Currency→ISO': 'Currency ISO',
  'Country→ISO': 'Country ISO',
  WhitespaceTrim: 'Whitespace Trim',
  'Date→YYYYMMDD': 'Date Format',
  'PayTerms→SAP': 'Payment Terms',
  'MatType→SAP': 'Material Type',
  Dedup: 'Key Dedup',
  EmptyFilter: 'Empty Filter',
  DynamicAI: 'Dynamic AI',
  Trunc35: 'Text Truncate',
};

function formatRuleAxisLabel(ruleName: string): string {
  return FRIENDLY_RULE_LABELS[ruleName] || ruleName;
}

const DIALOG_PAGE_SIZE = 25;

export function RuleImpactBarChart({
  title = 'Rule Impact Visualization',
  subtitle = 'Click any bar to inspect affected records and value changes',
  groups,
  accentColor = 'violet',
  emptyMessage = 'No rule-based data changes recorded yet.',
  metricPrimaryLabel = 'Total Changes',
  tooltipMetricLabel = 'Data Changes',
  tooltipActionLabel = 'Click bar to view changed values →',
  unitNoun = 'changes',
  unitSingular = 'data change(s)',
  dialogTitlePrefix = 'Rule Changes',
  summaryTitle = 'Value Conversion Summary (Before → After)',
  beforeColLabel = 'Before (Original)',
  afterColLabel = 'After (Updated)',
  strikeBefore = true,
  groupNounSingular = 'rule',
  groupNounPlural = 'rules',
  onBarClick,
}: RuleImpactBarChartProps) {
  const [selectedRule, setSelectedRule] = useState<RuleImpactGroup | null>(null);
  const [metricMode, setMetricMode] = useState<'changes' | 'rows'>('changes');
  const [modalSearch, setModalSearch] = useState('');
  const [modalPage, setModalPage] = useState(1);
  const chartWrapperRef = useRef<HTMLDivElement>(null);
  const [hoveredAxisLabel, setHoveredAxisLabel] = useState<{
    label: string;
    rawName: string;
    group?: RuleImpactGroup;
    x: number;
    y: number;
  } | null>(null);
  const [isDark, setIsDark] = useState(() =>
    typeof document !== 'undefined' && document.documentElement.classList.contains('dark')
  );

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const obs = new MutationObserver(() => {
      setIsDark(document.documentElement.classList.contains('dark'));
    });
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => obs.disconnect();
  }, []);

  const palette = ACCENT_PALETTES[accentColor];

  const sortedGroups = useMemo(
    () =>
      [...groups]
        .filter((g) => g.totalChanges > 0)
        .sort((a, b) => b.totalChanges - a.totalChanges),
    [groups]
  );

  const totalMetricSum = useMemo(
    () =>
      sortedGroups.reduce(
        (sum, g) => sum + (metricMode === 'rows' ? g.affectedRows : g.totalChanges),
        0
      ),
    [sortedGroups, metricMode]
  );

  useEffect(() => {
    if (!selectedRule) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSelectedRule(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedRule]);

  const openRuleDialog = (group: RuleImpactGroup) => {
    setModalSearch('');
    setModalPage(1);
    setSelectedRule(group);
  };

  const chartOption = useMemo(() => {
    const fullAxisLabels = sortedGroups.map((g) => formatRuleAxisLabel(g.ruleName));
    const values = sortedGroups.map((g) =>
      metricMode === 'rows' ? g.affectedRows : g.totalChanges
    );

    const hasLongLabels = fullAxisLabels.some((lbl) => lbl.length > 14);
    const useRotate = fullAxisLabels.length > 9 || hasLongLabels;
    const firstVisibleLen = Math.min((fullAxisLabels[0] || '').length, 24);
    const dynamicLeftPad = useRotate ? Math.min(110, Math.max(48, Math.round(firstVisibleLen * 4))) : 12;
    const labelColor = isDark ? '#94a3b8' : '#475569';
    const valueLabelColor = isDark ? '#e2e8f0' : '#1e293b';
    const axisLineColor = isDark ? 'rgba(148, 163, 184, 0.22)' : '#e2e8f0';
    const splitLineColor = isDark ? 'rgba(148, 163, 184, 0.12)' : '#f1f5f9';

    return {
      animationDuration: 450,
      animationEasing: 'cubicOut',
      tooltip: {
        trigger: 'axis',
        axisPointer: {
          type: 'shadow',
          shadowStyle: { color: isDark ? 'rgba(148,163,184,0.06)' : 'rgba(15,23,42,0.03)' },
        },
        backgroundColor: isDark ? '#0f172a' : '#ffffff',
        borderColor: isDark ? '#334155' : '#e2e8f0',
        borderWidth: 1,
        padding: [10, 14],
        textStyle: {
          color: isDark ? '#e2e8f0' : '#1e293b',
          fontSize: 12,
          fontFamily: 'Inter, system-ui, -apple-system, sans-serif',
        },
        extraCssText: 'border-radius: 10px; box-shadow: 0 10px 25px -5px rgba(15,23,42,0.12);',
        formatter: (params: any) => {
          const idx = params?.[0]?.dataIndex;
          const g = sortedGroups[idx];
          if (!g) return '';
          const displayName = formatRuleAxisLabel(g.ruleName);
          const fieldPreview =
            g.fields.length > 0
              ? g.fields.slice(0, 3).join(', ') + (g.fields.length > 3 ? ` +${g.fields.length - 3}` : '')
              : 'All Records';
          const muted = isDark ? '#94a3b8' : '#64748b';
          const strong = isDark ? '#f8fafc' : '#0f172a';
          const divider = isDark ? '#1e293b' : '#f1f5f9';
          return `
            <div style="min-width:190px">
              <div style="font-weight:600;color:${strong};font-size:12.5px;margin-bottom:2px">${displayName}</div>
              ${displayName !== g.ruleName ? `<div style="font-size:10px;color:${muted};font-family:monospace;margin-bottom:6px">${g.ruleName}</div>` : `<div style="margin-bottom:6px"></div>`}
              <div style="display:flex;justify-content:space-between;gap:16px;font-size:11.5px;margin:3px 0">
                <span style="color:${muted}">${tooltipMetricLabel}</span>
                <strong style="color:${strong};font-variant-numeric:tabular-nums">${g.totalChanges.toLocaleString()}</strong>
              </div>
              <div style="display:flex;justify-content:space-between;gap:16px;font-size:11.5px;margin:3px 0">
                <span style="color:${muted}">Affected Rows</span>
                <strong style="color:${strong};font-variant-numeric:tabular-nums">${g.affectedRows.toLocaleString()}</strong>
              </div>
              <div style="display:flex;justify-content:space-between;gap:16px;font-size:11px;margin:3px 0">
                <span style="color:${muted}">Fields</span>
                <span style="color:${strong};font-family:monospace">${fieldPreview}</span>
              </div>
              <div style="margin-top:8px;padding-top:6px;border-top:1px solid ${divider};font-size:10.5px;font-weight:500;color:${palette.bar}">
                ${tooltipActionLabel}
              </div>
            </div>
          `;
        },
      },
      grid: {
        left: dynamicLeftPad,
        right: 16,
        top: 30,
        bottom: useRotate ? 20 : 10,
        containLabel: true,
      },
      xAxis: {
        type: 'category',
        data: fullAxisLabels,
        triggerEvent: true,
        axisLabel: {
          color: labelColor,
          fontSize: 11,
          fontWeight: 500,
          fontFamily: 'Inter, system-ui, -apple-system, sans-serif',
          rotate: useRotate ? 30 : 0,
          interval: 0,
          margin: 12,
          formatter: (val: string) => (val.length > 24 ? `${val.slice(0, 22)}…` : val),
        },
        axisLine: { lineStyle: { color: axisLineColor, width: 1 } },
        axisTick: { show: false },
      },
      yAxis: {
        type: 'value',
        minInterval: 1,
        splitNumber: 4,
        axisLabel: {
          color: labelColor,
          fontSize: 11,
          fontFamily: 'Inter, system-ui, -apple-system, sans-serif',
          margin: 10,
          formatter: (v: number) => v.toLocaleString(),
        },
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { lineStyle: { color: splitLineColor, width: 1 } },
      },
      series: [
        {
          name: metricMode === 'rows' ? 'Affected Rows' : tooltipMetricLabel,
          type: 'bar',
          barWidth: '58%',
          barCategoryGap: '30%',
          barMaxWidth: 96,
          cursor: 'pointer',
          label: {
            show: true,
            position: 'top',
            distance: 6,
            fontSize: 11.5,
            fontWeight: 600,
            fontFamily: 'Inter, system-ui, -apple-system, sans-serif',
            color: valueLabelColor,
            formatter: (p: any) => Number(p?.value ?? 0).toLocaleString(),
          },
          itemStyle: {
            borderRadius: [4, 4, 0, 0],
            color: palette.bar,
          },
          emphasis: {
            itemStyle: {
              color: palette.barHover,
              shadowBlur: 10,
              shadowOffsetY: 3,
              shadowColor: palette.shadow,
            },
          },
          data: values,
        },
      ],
    };
  }, [sortedGroups, metricMode, palette, isDark, tooltipMetricLabel, tooltipActionLabel]);

  const onChartEvents = useMemo(
    () => ({
      click: (params: any) => {
        let group: RuleImpactGroup | undefined;
        if (typeof params?.dataIndex === 'number' && sortedGroups[params.dataIndex]) {
          group = sortedGroups[params.dataIndex];
        } else if (params?.componentType === 'xAxis' && params?.value) {
          group = sortedGroups.find((g) => formatRuleAxisLabel(g.ruleName) === params.value);
        }
        if (group) {
          setHoveredAxisLabel(null);
          if (onBarClick) {
            onBarClick(group);
          } else {
            openRuleDialog(group);
          }
        }
      },
      mouseover: (params: any) => {
        if (params?.componentType === 'xAxis' && params?.value) {
          const val = String(params.value);
          const group = sortedGroups.find((g) => formatRuleAxisLabel(g.ruleName) === val);
          const nativeEvt = params?.event?.event as MouseEvent | undefined;
          const rect = chartWrapperRef.current?.getBoundingClientRect();
          const x = nativeEvt && rect ? nativeEvt.clientX - rect.left : (params?.event?.offsetX ?? 120);
          const y = nativeEvt && rect ? nativeEvt.clientY - rect.top : (params?.event?.offsetY ?? 180);
          setHoveredAxisLabel({
            label: val,
            rawName: group?.ruleName || val,
            group,
            x,
            y,
          });
        } else {
          setHoveredAxisLabel(null);
        }
      },
      mouseout: (params: any) => {
        if (params?.componentType === 'xAxis') {
          setHoveredAxisLabel(null);
        }
      },
      globalout: () => {
        setHoveredAxisLabel(null);
      },
    }),
    [sortedGroups, onBarClick]
  );

  // Dialog filtering, transition aggregation, and pagination
  const filteredChanges = useMemo(() => {
    if (!selectedRule) return [];
    const q = modalSearch.trim().toLowerCase();
    if (!q) return selectedRule.changes;
    return selectedRule.changes.filter(
      (c) =>
        (c.field || '').toLowerCase().includes(q) ||
        (c.oldValue || '').toLowerCase().includes(q) ||
        (c.newValue || '').toLowerCase().includes(q) ||
        (c.pk || '').toLowerCase().includes(q) ||
        (c.details || '').toLowerCase().includes(q)
    );
  }, [selectedRule, modalSearch]);

  const uniqueTransitions = useMemo(() => {
    if (!selectedRule) return [];
    const map = new Map<
      string,
      { field: string; oldValue: string; newValue: string; count: number }
    >();
    selectedRule.changes.forEach((c) => {
      if (!c.oldValue && !c.newValue) return;
      const key = `${c.field}::${c.oldValue}::${c.newValue}`;
      const prev = map.get(key);
      if (prev) {
        prev.count += 1;
      } else {
        map.set(key, {
          field: c.field,
          oldValue: c.oldValue,
          newValue: c.newValue,
          count: 1,
        });
      }
    });
    return Array.from(map.values()).sort((a, b) => b.count - a.count);
  }, [selectedRule]);

  const totalModalPages = Math.max(1, Math.ceil(filteredChanges.length / DIALOG_PAGE_SIZE));
  const pagedChanges = filteredChanges.slice(
    (modalPage - 1) * DIALOG_PAGE_SIZE,
    modalPage * DIALOG_PAGE_SIZE
  );

  const exportRuleCSV = () => {
    if (!selectedRule) return;
    const escCsv = (val: unknown) => {
      const s = val !== undefined && val !== null ? String(val) : '';
      if (/^0\d+$/.test(s) && s.length > 1) return `="${s}"`;
      return `"${s.replace(/"/g, '""')}"`;
    };
    const header = 'Rule,Key,Field,Before_Value,After_Value,Details';
    const lines = selectedRule.changes.map((c) =>
      [
        escCsv(selectedRule.ruleName),
        escCsv(c.pk || ''),
        escCsv(c.field),
        escCsv(c.oldValue),
        escCsv(c.newValue),
        escCsv(c.details ?? ''),
      ].join(',')
    );
    const safeFile = selectedRule.ruleName.replace(/[^a-zA-Z0-9_-]+/g, '_').toLowerCase();
    dl([header, ...lines].join('\n'), `rule_changes_${safeFile}.csv`, 'text/csv');
  };

  if (sortedGroups.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-[var(--border)] bg-[var(--bg-tertiary)]/30 p-4 text-center text-[11.5px] text-[var(--text-tertiary)]">
        {emptyMessage}
      </div>
    );
  }

  return (
    <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-primary)] p-5 space-y-4">
      {/* Header & Controls */}
      <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-[var(--border)]/70">
        <div className="flex items-start gap-2.5 min-w-0">
          <div className="p-2 rounded-lg bg-[var(--bg-tertiary)] border border-[var(--border)] shrink-0">
            <BarChart3 className={`w-4 h-4 ${palette.headerIcon}`} />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h4 className="text-[13px] font-semibold text-[var(--text-primary)]">{title}</h4>
              <span className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-[var(--bg-tertiary)] text-[var(--text-secondary)] border border-[var(--border)]">
                {sortedGroups.length} {sortedGroups.length === 1 ? groupNounSingular : groupNounPlural} · {totalMetricSum.toLocaleString()} {metricMode === 'rows' ? 'rows' : unitNoun}
              </span>
            </div>
            <div className="text-[11px] text-[var(--text-tertiary)] flex items-center gap-1 mt-0.5">
              <MousePointerClick className="w-3 h-3 shrink-0" />
              <span>{subtitle}</span>
            </div>
          </div>
        </div>

        <div className="inline-flex items-center p-0.5 rounded-lg bg-[var(--bg-tertiary)] border border-[var(--border)] shrink-0">
          <button
            type="button"
            onClick={() => setMetricMode('changes')}
            className={`px-3 py-1 rounded-md text-[11px] font-medium transition-all cursor-pointer ${
              metricMode === 'changes'
                ? palette.activeTab
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            {metricPrimaryLabel}
          </button>
          <button
            type="button"
            onClick={() => setMetricMode('rows')}
            className={`px-3 py-1 rounded-md text-[11px] font-medium transition-all cursor-pointer ${
              metricMode === 'rows'
                ? palette.activeTab
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            Rows Affected
          </button>
        </div>
      </div>

      {/* Interactive ECharts Bar Chart */}
      <div
        ref={chartWrapperRef}
        className="w-full pt-1 relative"
        onMouseLeave={() => setHoveredAxisLabel(null)}
      >
        <ReactECharts
          option={chartOption}
          style={{
            height: sortedGroups.length > 9 || sortedGroups.some((g) => formatRuleAxisLabel(g.ruleName).length > 14) ? 320 : 270,
            width: '100%',
          }}
          onEvents={onChartEvents}
          opts={{ renderer: 'svg' }}
        />

        {hoveredAxisLabel && (() => {
          const containerW = chartWrapperRef.current?.clientWidth || 600;
          const isNearLeft = hoveredAxisLabel.x < 160;
          const isNearRight = !isNearLeft && hoveredAxisLabel.x > containerW - 160;
          const leftPos = isNearLeft
            ? Math.max(8, hoveredAxisLabel.x)
            : isNearRight
              ? Math.min(containerW - 8, hoveredAxisLabel.x)
              : hoveredAxisLabel.x;
          const tx = isNearLeft ? '0%' : isNearRight ? '-100%' : '-50%';
          return (
            <div
              style={{
                left: leftPos,
                top: Math.max(8, hoveredAxisLabel.y - 12),
                transform: `translate(${tx}, -100%)`,
              }}
              className="absolute z-50 pointer-events-none rounded-lg border px-3 py-2 shadow-xl text-xs whitespace-nowrap bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100"
            >
              <div className="font-mono font-semibold text-[11.5px]">{hoveredAxisLabel.rawName}</div>
              {hoveredAxisLabel.group && (
                <div className="text-[10.5px] text-slate-500 dark:text-slate-400 mt-0.5 flex items-center gap-2">
                  <span>
                    {metricMode === 'rows'
                      ? `${hoveredAxisLabel.group.affectedRows.toLocaleString()} affected rows`
                      : `${hoveredAxisLabel.group.totalChanges.toLocaleString()} ${unitNoun}`}
                  </span>
                  <span>•</span>
                  <span style={{ color: palette.bar }} className="font-medium">Click to inspect</span>
                </div>
              )}
            </div>
          );
        })()}
      </div>

      {/* Interactive Drill-Down Dialog */}
      {selectedRule && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 backdrop-blur-xs p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) setSelectedRule(null);
          }}
        >
          <div className="w-full max-w-5xl max-h-[88vh] rounded-2xl border border-[var(--border)] bg-[var(--bg-secondary)] text-[var(--text-primary)] shadow-2xl flex flex-col overflow-hidden">
            {/* Dialog Header */}
            <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4 border-b border-[var(--border)] bg-[var(--bg-tertiary)]/50">
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <BarChart3 className={`w-4 h-4 shrink-0 ${palette.headerIcon}`} />
                  <h3 className="text-[15px] font-bold text-[var(--text-primary)] truncate">
                    {dialogTitlePrefix}: {selectedRule.ruleName}
                  </h3>
                  {selectedRule.category && (
                    <span className={`px-2 py-0.5 rounded-md border text-[10px] font-mono font-bold ${palette.badge}`}>
                      {selectedRule.category}
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-3 mt-1 text-[11px] text-[var(--text-tertiary)] font-mono">
                  <span>
                    <strong className="text-[var(--text-primary)]">{selectedRule.totalChanges}</strong> {unitSingular}
                  </span>
                  <span>•</span>
                  <span>
                    <strong className="text-[var(--text-primary)]">{selectedRule.affectedRows}</strong> affected row(s)
                  </span>
                  {selectedRule.fields.length > 0 && (
                    <>
                      <span>•</span>
                      <span className="truncate max-w-md">
                        Fields: <strong className="text-[var(--text-primary)]">{selectedRule.fields.join(', ')}</strong>
                      </span>
                    </>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {selectedRule.changes.length > 0 && (
                  <button
                    type="button"
                    onClick={exportRuleCSV}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] hover:bg-[var(--bg-tertiary)] text-[11px] font-semibold text-[var(--text-primary)] cursor-pointer transition-colors"
                  >
                    <Download className="w-3.5 h-3.5 text-emerald-500" />
                    Export Rule CSV
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setSelectedRule(null)}
                  className="p-1.5 rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] hover:bg-red-500/10 hover:text-red-500 text-[var(--text-tertiary)] cursor-pointer transition-colors"
                  aria-label="Close dialog"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Dialog Body */}
            <div className="p-5 overflow-y-auto space-y-4 flex-1 scrollbar-thin">
              {/* Unique Before → After Patterns Summary */}
              {uniqueTransitions.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[10.5px] font-bold uppercase tracking-wider text-[var(--text-tertiary)]">
                    {summaryTitle}
                  </div>
                  <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto scrollbar-thin pr-1">
                    {uniqueTransitions.slice(0, 30).map((t, i) => (
                      <div
                        key={i}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] font-mono text-[10.5px]"
                      >
                        <span className="text-[var(--text-tertiary)] font-bold">{t.field}:</span>
                        <span className={`${strikeBefore ? 'line-through ' : ''}text-red-500 max-w-[140px] truncate`}>
                          {t.oldValue || '(empty)'}
                        </span>
                        <span className="text-[var(--text-tertiary)]">→</span>
                        <span className="text-emerald-600 dark:text-emerald-400 font-bold max-w-[140px] truncate">
                          {t.newValue || '(empty)'}
                        </span>
                        <span className="px-1.5 py-0.2 rounded bg-[var(--bg-tertiary)] text-[9.5px] font-bold text-[var(--text-secondary)]">
                          x{t.count}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Search Filter */}
              <div className="relative">
                <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-tertiary)]" />
                <input
                  type="text"
                  value={modalSearch}
                  onChange={(e) => {
                    setModalSearch(e.target.value);
                    setModalPage(1);
                  }}
                  placeholder="Search by key, field name, before value, after value, or details..."
                  className="w-full text-[11.5px] pl-9 pr-3 py-2 rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] text-[var(--text-primary)] outline-none focus:border-violet-500"
                />
              </div>

              {/* Key-Level Changes Table */}
              {pagedChanges.length > 0 ? (
                <div className="rounded-xl border border-[var(--border)] overflow-hidden bg-[var(--bg-primary)]">
                  <table className="w-full text-left border-collapse">
                    <thead className="bg-[var(--bg-tertiary)] text-[10px] font-bold uppercase tracking-wider text-[var(--text-tertiary)] border-b border-[var(--border)]">
                      <tr>
                        <th className="py-2.5 px-3">Key</th>
                        <th className="py-2.5 px-3">Field</th>
                        <th className="py-2.5 px-3">{beforeColLabel}</th>
                        <th className="py-2.5 px-3">{afterColLabel}</th>
                        <th className="py-2.5 px-3">Details</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border)] text-[11px] font-mono">
                      {pagedChanges.map((item, idx) => (
                        <tr key={idx} className="hover:bg-[var(--bg-tertiary)]/40 transition-colors">
                          <td className="py-2 px-3 font-bold text-[var(--text-secondary)] whitespace-nowrap">
                            {item.pk || '—'}
                          </td>
                          <td className="py-2 px-3 font-bold text-violet-600 dark:text-violet-400 whitespace-nowrap">
                            {item.field || 'General'}
                          </td>
                          <td className="py-2 px-3">
                            <span className={`px-1.5 py-0.5 rounded bg-red-500/10 text-red-600 dark:text-red-400 ${strikeBefore ? 'line-through ' : ''}break-all`}>
                              {item.oldValue || '(empty)'}
                            </span>
                          </td>
                          <td className="py-2 px-3">
                            <span className="px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 font-bold break-all">
                              {item.newValue || '(empty)'}
                            </span>
                          </td>
                          <td className="py-2 px-3 text-[10px] text-[var(--text-tertiary)] max-w-xs truncate" title={item.details || item.pk}>
                            {item.details || item.phase || 'Applied'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>

                  {totalModalPages > 1 && (
                    <div className="flex items-center justify-between px-3 py-2 bg-[var(--bg-tertiary)]/50 border-t border-[var(--border)] text-[11px] text-[var(--text-secondary)]">
                      <span>
                        Showing {(modalPage - 1) * DIALOG_PAGE_SIZE + 1}–
                        {Math.min(modalPage * DIALOG_PAGE_SIZE, filteredChanges.length)} of{' '}
                        {filteredChanges.length}
                      </span>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => setModalPage((p) => Math.max(1, p - 1))}
                          disabled={modalPage === 1}
                          className="p-1 rounded border border-[var(--border)] bg-[var(--bg-primary)] disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
                        >
                          <ChevronLeft className="w-3.5 h-3.5" />
                        </button>
                        <span className="px-2 font-mono font-bold">
                          {modalPage} / {totalModalPages}
                        </span>
                        <button
                          type="button"
                          onClick={() => setModalPage((p) => Math.min(totalModalPages, p + 1))}
                          disabled={modalPage === totalModalPages}
                          className="p-1 rounded border border-[var(--border)] bg-[var(--bg-primary)] disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
                        >
                          <ChevronRight className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <div className="text-center py-6 text-[11.5px] text-[var(--text-tertiary)] font-mono">
                  No row-level detail entries match your search.
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
