import React, { useRef, useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { jsPDF } from 'jspdf';
import { useMigration } from '@/store/migration-store';
import { useToast } from '@/components/ui/toast';
import { useLoading } from '@/components/ui/loading-overlay';
import { OBJS } from '@/data/sap-schemas';
import { dl } from '@/lib/utils';
import { downloadServerCsv, useServerPaginatedRows } from '@/utils/serverRows';
import { PageLayout, PageGrid, GridCol, Card, CardHeader, CardBody, Button, Badge, StatBox, StatsGrid, EmptyState, RuleImpactBarChart, type RuleImpactGroup, type RuleChangeDetail } from '@/components/shared';
import { FieldSearchControls, useTableSearchFields } from '@/components/shared/TableFilterToolbar';
import { TablePaginationFooter } from '@/components/shared/TablePaginationFooter';
import { ArrowLeft, ArrowRight, Search, Download, Upload, ListChecks, Save, Database, Sparkles, Plus, Trash2, Zap, FileText, Pencil, Check, X, ChevronDown, ChevronUp } from 'lucide-react';

const VALIDATE_API = import.meta.env.VITE_BACKEND_URL;

interface RuleFailure {
  idx: number;
  field: string;
  value: string;
  message: string;
  severity: string;
  primary_key?: string;
  pk_field?: string;
}

interface RuleReport {
  rule: string;
  label: string;
  description: string;
  is_dynamic?: boolean;
  totalChecked: number;
  failCount: number;
  passCount: number;
  failures: RuleFailure[];
}

function buildValidationRuleGroups(
  report: RuleReport[],
  validated: Array<{ idx: number; primary_key?: string; row?: Record<string, unknown> }>
): RuleImpactGroup[] {
  if (!Array.isArray(report) || report.length === 0) return [];
  const rowByIdx = new Map<number, { primary_key?: string; row?: Record<string, unknown> }>();
  (validated || []).forEach((v) => {
    if (v && typeof v.idx === 'number') rowByIdx.set(v.idx, v);
  });

  return report
    .filter((r) => (r.failCount ?? r.failures?.length ?? 0) > 0)
    .map((r): RuleImpactGroup => {
      const failures = r.failures || [];
      const rowSet = new Set<string>();
      const fieldSet = new Set<string>();
      const changes: RuleChangeDetail[] = failures.map((f) => {
        if (f.idx !== undefined && f.idx !== null) rowSet.add(String(f.idx));
        const fld = f.field || 'General';
        fieldSet.add(fld);
        const entry = rowByIdx.get(f.idx);
        const rawPk = f.primary_key || entry?.primary_key;
        const pk = rawPk ? (f.pk_field ? `${f.pk_field}=${rawPk}` : `PK=${rawPk}`) : undefined;
        return {
          pk,
          field: fld,
          oldValue: String(f.value ?? '').trim() || '(empty)',
          newValue: `[${f.severity || 'ERROR'}] ${f.message || r.description || 'Validation Failed'}`,
          phase: r.is_dynamic ? 'AI Dynamic Rule' : 'Standard SAP Rule',
          details: f.message,
        };
      });

      return {
        ruleName: r.label || r.rule,
        category: r.is_dynamic ? 'AI Dynamic Rule' : 'Standard SAP Rule',
        totalChanges: r.failCount ?? changes.length,
        affectedRows: rowSet.size || r.failCount || changes.length,
        fields: Array.from(fieldSet),
        changes,
      };
    })
    .sort((a, b) => b.totalChanges - a.totalChanges);
}

type Source = 'harmonized' | 'upload';

const VALIDATION_SEARCH_FIELDS = ['Primary Key', 'Field', 'Rule', 'Message', 'Status'];

export function Step5Validate() {
  const { state, dispatch } = useMigration();
  const navigate = useNavigate();
  const { toast } = useToast();
  const { showLoad, tick, hideLoad } = useLoading();
  const fileInputRef = useRef<HTMLInputElement>(null);


  const [source, setSource] = useState<Source>('harmonized');
  const [uploadedFile, setUploadedFile] = useState<File | null>(null);
  const [uploadedRows, setUploadedRows] = useState<Record<string, any>[] | null>(null);
  const report = (state.validationReport || []) as RuleReport[];
  const [uploadMeta, setUploadMeta] = useState<{ rows: number; cols: number } | null>(null);
  const [openActiveRulesAccordion, setOpenActiveRulesAccordion] = useState(false);
  const [openResultsAccordion, setOpenResultsAccordion] = useState(false);
  const [resultsPage, setResultsPage] = useState(1);
  const [valKeyFilter, setValKeyFilter] = useState('');
  const {
    selectedSearchFields: valSearchFields,
    setSelectedSearchFields: setValSearchFields,
  } = useTableSearchFields(VALIDATION_SEARCH_FIELDS, state.obj);

  const filteredLocalValidated = React.useMemo(() => {
    const raw = valKeyFilter.trim().toLowerCase();
    if (!raw) return state.validated;
    if (valSearchFields.length === 0) return [];
    const tokens = raw.split(/[\s,;]+/).filter(Boolean);
    if (tokens.length === 0) return state.validated;

    const colSet = new Set(valSearchFields.map((f) => f.toLowerCase()));
    const checkPk = colSet.has('primary key');
    const checkField = colSet.has('field');
    const checkRule = colSet.has('rule');
    const checkMsg = colSet.has('message');
    const checkStatus = colSet.has('status');

    return (state.validated || []).filter((v: any) => {
      const cands: string[] = [];
      if (checkPk) {
        cands.push(String(v.primary_key || getPrimaryKeyValue(v.row || {}, state.obj)).toLowerCase());
      }
      if (checkStatus) {
        cands.push(String(v.st || '').toLowerCase());
      }
      if (checkField || checkRule || checkMsg) {
        [...(v.errs || []), ...(v.warns || [])].forEach((iss: any) => {
          if (checkField) cands.push(String(iss.f || '').toLowerCase());
          if (checkRule) cands.push(String(iss.rule || '').toLowerCase());
          if (checkMsg) cands.push(String(iss.m || '').toLowerCase());
        });
      }
      return cands.some((c) => c && tokens.some((tok) => c.includes(tok)));
    });
  }, [state.validated, valKeyFilter, valSearchFields, state.obj]);

  const totalValidatedRows = Math.max(
    state.validated.length,
    state.totalCounts?.validated || ((state.stats?.errors || 0) + (state.stats?.warns || 0) + (state.stats?.passed || 0)) || 0
  );
  const { rows: paginatedValidated, totalRows: paginatedValidatedTotal } = useServerPaginatedRows({
    enabled: Boolean(state.projectId && totalValidatedRows > state.validated.length),
    endpoint: '/api/validate/rows',
    projectId: state.projectId,
    targetObject: state.obj,
    mockCycle: state.activeMock || 'mock-0',
    page: resultsPage,
    pageSize: 15,
    keyFilter: valKeyFilter,
    keyColumns: valSearchFields,
    fallbackRows: filteredLocalValidated,
    serverTotalCount: valKeyFilter ? filteredLocalValidated.length : totalValidatedRows,
  });

  // Dynamic Rules State
  const [customPrompts, setCustomPrompts] = useState<string[]>([]);
  const [editedStandardRulePrompts, setEditedStandardRulePrompts] = useState<Record<string, string>>({}); // standardRuleId -> prompt text
  const [newPromptInput, setNewPromptInput] = useState('');
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [editingText, setEditingText] = useState('');
  // Standard rule selection + overrides
  const STANDARD_RULES = [
    { id: 'REQUIRED_FIELDS', label: 'Required Fields', description: 'Must not be empty' },
    { id: 'FIELD_LENGTH', label: 'Field Length', description: 'Max char enforcement' },
    { id: 'NUMERIC_ID', label: 'Numeric IDs', description: 'KUNNR/LIFNR digits' },
    { id: 'EMAIL_FORMAT', label: 'Email Format', description: 'Valid @ format' },
    { id: 'DATE_FORMAT', label: 'Date Format', description: 'YYYYMMDD 8 digits' }
  ];

  const [selectedRules, setSelectedRules] = useState<Record<string, boolean>>(
    Object.fromEntries(STANDARD_RULES.map((r) => [r.id, true]))
  );
  const [standardEditingId, setStandardEditingId] = useState<string | null>(null);
  const [standardEditLabel, setStandardEditLabel] = useState('');
  const [standardEditDesc, setStandardEditDesc] = useState('');
  const [savedDynamicRules, setSavedDynamicRules] = useState<any[]>(state.dynamicRules || []);
  const [selectedDynamicRules, setSelectedDynamicRules] = useState<Record<string, boolean>>(
    Object.fromEntries((state.dynamicRules || []).map((r) => [r.id, true]))
  );
  // Track which standard rule is overridden by which dynamic rule (standardRuleId -> dynamicRuleId)
  const [standardRuleOverrides, setStandardRuleOverrides] = useState<Record<string, string>>({});
  const [appliedStandardRules, setAppliedStandardRules] = useState<string[] | null>(null);
  const [selectedRulesReceived, setSelectedRulesReceived] = useState<string[] | null>(null);

  useEffect(() => {
    if (state.projectId && state.obj && savedDynamicRules.length === 0) {
      const fetchSavedRules = async () => {
        try {
          const res = await fetch(`${import.meta.env.VITE_BACKEND_URL || ''}/api/validate/rules?project_id=${state.projectId}&target_object=${state.obj}&source=validate`);
          if (res.ok) {
            const data = await res.json();
            if (data.rules && data.rules.length > 0) {
              setSavedDynamicRules(data.rules);
              dispatch({ type: 'SET_FIELD', field: 'dynamicRules', value: data.rules });
              setSelectedDynamicRules(Object.fromEntries(data.rules.map((r: any) => [r.id, true])));
            }
          }
        } catch (e) {
          console.error("Failed to fetch saved rules", e);
        }
      };
      fetchSavedRules();
    }
  }, [state.projectId, state.obj]);
  const handleAddPrompt = () => {
    if (!newPromptInput.trim()) return;
    setCustomPrompts([...customPrompts, newPromptInput.trim()]);
    setNewPromptInput('');
  };

  const handleRemovePrompt = (index: number) => {
    setCustomPrompts(customPrompts.filter((_, i) => i !== index));
    if (editingIndex === index) {
      setEditingIndex(null);
      setEditingText('');
    }
  };

  const handleStartEdit = (index: number) => {
    setEditingIndex(index);
    setEditingText(customPrompts[index]);
  };

  const handleSaveEdit = (index: number) => {
    if (!editingText.trim()) return;
    const updated = [...customPrompts];
    updated[index] = editingText.trim();
    setCustomPrompts(updated);
    setEditingIndex(null);
    setEditingText('');
  };

  const handleCancelEdit = () => {
    setEditingIndex(null);
    setEditingText('');
  };

  const isRuleOverridden = (ruleTitle: string): boolean => {
    const overriddenList = ((state.stats as any)?.overridden_rules || []) as string[];
    const titleLower = ruleTitle.toLowerCase();
    if (titleLower.includes('country') && overriddenList.includes('COUNTRY_ISO')) return true;
    if (titleLower.includes('currency') && overriddenList.includes('CURRENCY_ISO')) return true;
    if (titleLower.includes('email') && overriddenList.includes('EMAIL_FORMAT')) return true;
    if (titleLower.includes('numeric') && overriddenList.includes('NUMERIC_ID')) return true;
    if (titleLower.includes('payment') && overriddenList.includes('PAYMENT_TERMS')) return true;
    return false;
  };

  const getPrimaryKeyValue = (row: Record<string, any> = {}, obj: string = state.obj) => {
    const keyMap: Record<string, string> = { CUSTOMER: 'KUNNR', VENDOR: 'LIFNR', MATERIAL: 'MATNR' };
    const key = keyMap[obj] || 'KUNNR';
    const value = row?.[key] ?? row?.[key.toLowerCase()] ?? row?.[key.toUpperCase()];
    return value !== undefined && value !== null && String(value).trim() ? String(value).trim() : '';
  };

  const has = state.validated.length > 0;
  const totalValCount = Math.max(
    state.validated.length,
    state.totalCounts?.validated || ((state.stats?.errors || 0) + (state.stats?.warns || 0) + (state.stats?.passed || 0)) || 0
  );
  const useFullStats = Boolean(state.projectId && totalValCount > state.validated.length && state.stats);
  const eR = useFullStats ? (state.stats.errors || 0) : state.validated.filter((v) => v.st === 'ERROR').length;
  const wR = useFullStats ? (state.stats.warns || 0) : state.validated.filter((v) => v.st === 'WARN').length;
  const pR = useFullStats ? (state.stats.passed || 0) : state.validated.filter((v) => v.st === 'PASS').length;

  async function runValidation() {
    if (source === 'upload' && !uploadedFile) {
      toast('Choose a CSV file first', 'err');
      return;
    }
    if (source === 'harmonized' && !state.projectId) {
      toast('Project not found. Please start from Step 1.', 'err');
      return;
    }

    dispatch({ type: 'SET_FIELD', field: 'isValidatedSaved', value: false });

    showLoad('Validating…', `Checking SAP field rules${customPrompts.length > 0 ? ` + ${customPrompts.length} custom AI rules` : ''}`, [
      'Compiling custom AI rules via LLM (1 call)…',
      'Loading validation rules…',
      'Sending data to validation service…',
      `Applying standard & ${customPrompts.length} custom rules…`,
      'Grouping failures by rule…',
      'Generating unified report…',
    ]);
    [0, 1, 2, 3, 4, 5].forEach((i) => setTimeout(() => tick(i), 250 + i * 220));

    try {
      let data: any;

      // Combine custom prompts + edited standard rule prompts for LLM compilation
      const allPrompts = [
        ...customPrompts,
        ...Object.values(editedStandardRulePrompts)
      ];

      if (source === 'upload' && uploadedFile) {
        const fd = new FormData();
        fd.append('obj', state.obj);
        fd.append('file', uploadedFile);
        if (allPrompts.length > 0) {
          fd.append('custom_prompts_json', JSON.stringify(allPrompts));
        }
        // include only selected saved dynamic override rules
        const selectedDynRules = savedDynamicRules.filter((r) => selectedDynamicRules[r.id] !== false);
        if (selectedDynRules && selectedDynRules.length) {
          fd.append('dynamic_rules_json', JSON.stringify(selectedDynRules));
        }
        // include selected standard rules EXCLUDING overridden ones
        const selectedList = Object.keys(selectedRules)
          .filter((k) => selectedRules[k] && !standardRuleOverrides[k]);
        fd.append('selected_rules_json', JSON.stringify(selectedList));
        if (state.projectId) {
          fd.append('project_id', state.projectId);
          fd.append('mock_cycle', state.activeMock || 'mock-0');
        }
        fd.append('preview_limit', '15');
        const res = await fetch(`${VALIDATE_API}/api/validate/upload-csv`, { method: 'POST', body: fd });
        if (!res.ok) {
          const e = await res.json().catch(() => ({}));
          throw new Error(e.detail || 'CSV validation failed');
        }
        data = await res.json();
        const totalCsvRows = Number(data.total_rows ?? data.stats?.total ?? (data.validated || []).length);
        setUploadMeta({ rows: totalCsvRows, cols: data.headers?.length || 0 });
        setUploadedRows(null);
      } else {
        const res = await fetch(`${VALIDATE_API}/api/validate/flow`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            project_id: state.projectId,
            target_object: state.obj,
            custom_prompts: allPrompts,
            selected_rules: Object.keys(selectedRules).filter((k) => selectedRules[k] && !standardRuleOverrides[k]),
            dynamic_rules: savedDynamicRules.filter((r) => selectedDynamicRules[r.id] !== false) || [],
            mock_cycle: state.activeMock || 'mock-0',
            preview_limit: 15,
          }),
        });
        if (!res.ok) {
          const e = await res.json().catch(() => ({}));
          throw new Error(e.detail || 'Validation failed');
        }
        data = await res.json();
        setUploadMeta(null);
        setUploadedRows(null);
      }

      const newDynRules = data.dynamic_rules || [];
      const totalValidated = Number(data.total_rows ?? data.stats?.total ?? (data.validated || []).length);
      dispatch({
        type: 'BATCH_UPDATE',
        updates: {
          validated: data.validated,
          validationReport: data.report,
          dynamicRules: newDynRules,
          stats: { ...state.stats, errors: data.stats.errors, warns: data.stats.warns, passed: data.stats.passed },
          totalCounts: { ...(state.totalCounts || {}), validated: totalValidated },
        },
      });
      // Update selected dynamic rules state to include new ones
      setSelectedDynamicRules((d) => {
        const updated = { ...d };
        newDynRules.forEach((r: any) => {
          if (!(r.id in updated)) {
            updated[r.id] = true;
          }
        });
        return updated;
      });
      // debug: show what server received and what it applied
      setSelectedRulesReceived(Array.isArray(data.selected_rules_received) ? data.selected_rules_received : null);
      setAppliedStandardRules(Array.isArray(data.applied_standard_rules) ? data.applied_standard_rules : null);
      console.debug('validate response selected_rules_received=', data.selected_rules_received, 'applied_standard_rules=', data.applied_standard_rules);
      hideLoad();
      toast(`Validation Complete: ${data.stats.passed} PASS · ${data.stats.errors} ERROR · ${data.stats.warns} WARN`, 'ok');
    } catch (err) {
      hideLoad();
      const msg = err instanceof Error ? err.message : 'Validation failed';
      toast(`${msg}`, 'err');
    }
  }


  const toggleSelectRule = (id: string) => setSelectedRules((s) => ({ ...s, [id]: !s[id] }));

  const startEditStandard = (id: string, label: string, desc: string) => {
    setStandardEditingId(id);
    setStandardEditLabel(label);
    setStandardEditDesc(desc);
  };

  const saveEditStandard = (id: string) => {
    // Convert edited standard rule into a prompt for LLM compilation
    // Store it so it gets sent to backend for proper Python code generation

    const editedPrompt = `${standardEditLabel || id}: ${standardEditDesc || ''}`.trim();

    if (!editedPrompt) {
      toast('Please enter a rule description', 'err');
      return;
    }

    // Store this as an edited standard rule prompt
    setEditedStandardRulePrompts((p) => ({ ...p, [id]: editedPrompt }));

    // Disable the original standard rule
    setSelectedRules((s) => ({ ...s, [id]: false }));

    // Track this as an override (will create dynamic rule after LLM compilation)
    setStandardRuleOverrides((o) => ({ ...o, [id]: `EDITED_${id}` }));

    setStandardEditingId(null);
  };

  const deleteDynamicRule = async (rid: string) => {
    const updated = savedDynamicRules.filter((r) => r.id !== rid);
    setSavedDynamicRules(updated);
    dispatch({ type: 'SET_FIELD', field: 'dynamicRules', value: updated });
    setSelectedDynamicRules((d) => {
      const copy = { ...d };
      delete copy[rid];
      return copy;
    });

    // If this was an override rule, re-enable the original standard rule
    const overriddenStandardId = Object.keys(standardRuleOverrides).find((k) => standardRuleOverrides[k] === rid);
    if (overriddenStandardId) {
      setSelectedRules((s) => ({ ...s, [overriddenStandardId]: true }));
      setStandardRuleOverrides((o) => {
        const copy = { ...o };
        delete copy[overriddenStandardId];
        return copy;
      });
    }

    // Auto-sync deletion to Supabase
    if (state.projectId && state.obj) {
      try {
        await fetch(`${import.meta.env.VITE_BACKEND_URL}/api/validate/rules/save`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ project_id: state.projectId, target_object: state.obj, rules: updated, source: 'validate', mock_cycle: state.activeMock || 'mock-0' })
        });
      } catch (e) {
        console.error("Failed to auto-sync rule deletion to DB", e);
      }
    }
  };

  const toggleSelectDynamicRule = (rid: string) => {
    setSelectedDynamicRules((d) => ({ ...d, [rid]: !d[rid] }));
  };

  const saveRulesToDB = async () => {
    if (!state.projectId) {
      toast('No project selected to save rules', 'err');
      return;
    }

    showLoad('Saving AI Rules...', 'Processing dynamic rules via LLM', [
      'Compiling AI rules into standard executable code...',
      'Validating rule syntax...',
      'Saving logic to project repository...',
      'Finalizing configuration...'
    ]);
    [0, 1, 2, 3].forEach((i) => setTimeout(() => tick(i), 400 + i * 400));

    try {
      // Compile new custom prompts + edited standard rule prompts into executable rules
      const allPrompts = [
        ...customPrompts,
        ...Object.values(editedStandardRulePrompts)
      ];

      let compiled: any[] = [];
      if (allPrompts.length > 0) {
        const res = await fetch(`${import.meta.env.VITE_BACKEND_URL}/api/validate/generate-rules`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompts: allPrompts, target_object: state.obj })
        });
        if (!res.ok) throw new Error('Failed to compile prompts');
        const json = await res.json();
        compiled = json.rules || [];
      }

      // Deduplicate: merge newly compiled rules into existing saved rules without duplicating
      const existingMap = new Map<string, any>();
      savedDynamicRules.forEach(r => {
        const key = (r.prompt || r.label || r.id || '').trim().toLowerCase();
        existingMap.set(key, r);
      });

      compiled.forEach(r => {
        const key = (r.prompt || r.label || r.id || '').trim().toLowerCase();
        existingMap.set(key, r);
      });

      const payloadRules = Array.from(existingMap.values());

      const res2 = await fetch(`${import.meta.env.VITE_BACKEND_URL}/api/validate/rules/save`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project_id: state.projectId, target_object: state.obj, rules: payloadRules, source: 'validate', mock_cycle: state.activeMock || 'mock-0' })
      });
      const resJson = await res2.json().catch(() => (null));
      if (!res2.ok) {
        let msg = 'Failed to save rules';
        try {
          msg = (resJson && (resJson.detail || resJson.message)) || JSON.stringify(resJson) || msg;
        } catch (e) { }
        throw new Error(msg);
      }

      // Update local saved rules state, clear draft prompts, and update store
      setSavedDynamicRules(payloadRules);
      setCustomPrompts([]);
      dispatch({ type: 'SET_FIELD', field: 'dynamicRules', value: payloadRules });
      hideLoad();
      toast('Dynamic rules compiled and saved cleanly!', 'ok');
    } catch (err: any) {
      hideLoad();
      toast(err.message || 'Failed to save rules', 'err');
    }
  };

  const saveUploadedDataToDB = async () => {
    if (!state.projectId) {
      toast('No project ID found. Please select or create a project first.', 'err');
      return;
    }
    const rowsToSave = uploadedRows || (uploadMeta?.rows ? undefined : state.validated.map((v) => v.row as Record<string, string>).filter(Boolean));
    if (!uploadMeta?.rows && (!rowsToSave || rowsToSave.length === 0)) {
      toast('No uploaded data to save. Please run validation on an uploaded CSV first.', 'err');
      return;
    }

    showLoad('Saving data...', 'Persisting uploaded records as project master dataset');
    try {
      const res = await fetch(`${import.meta.env.VITE_BACKEND_URL || ''}/api/sap/harmonize/save`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          project_id: state.projectId,
          target_object: state.obj,
          payload: rowsToSave,
          tables: state.extractedTables || [],
          mock_cycle: state.activeMock || 'mock-0'
        }),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.detail || 'Failed to save uploaded data');
      }

      const saveRes = await res.json().catch(() => ({}));
      const savedCount = Number(saveRes.total_rows ?? uploadMeta?.rows ?? rowsToSave?.length ?? 0);

      dispatch({
        type: 'BATCH_UPDATE',
        updates: {
          harmonized: rowsToSave ? rowsToSave.slice(0, 15) : state.harmonized,
          totalCounts: { ...(state.totalCounts || {}), harmonized: savedCount },
          isHarmonizedSaved: true,
        },
      });

      hideLoad();
      toast(`Master dataset updated with ${savedCount} records successfully!`, 'ok');
    } catch (err: any) {
      hideLoad();
      toast(err.message || 'Failed to save uploaded data', 'err');
    }
  };

  const saveDataToDB = async () => {
    if (!state.projectId) {
      toast('No project ID found. Please create a project first.', 'err');
      return;
    }
    if (!has) return;

    showLoad('Saving data...', 'Persisting validated records to database');
    try {
      let errorReport: any[] | undefined = undefined;
      if (!state.projectId) {
        errorReport = [];
        state.validated.forEach((v) => {
          const rowObj = (v as any).row || {};
          [...(v.errs || []), ...(v.warns || [])].forEach((e) => {
            const isDyn = e.rule.startsWith('DYNAMIC_') || !['REQUIRED_FIELDS', 'FIELD_LENGTH', 'COUNTRY_ISO', 'CURRENCY_ISO', 'NUMERIC_ID', 'EMAIL_FORMAT', 'DATE_FORMAT'].includes(e.rule);
            let val = rowObj[e.f];
            if (val === undefined) {
              const matchKey = Object.keys(rowObj).find((k) => k.toLowerCase() === (e.f || '').toLowerCase());
              val = matchKey ? rowObj[matchKey] : '';
            }
            errorReport!.push({
              rule_code: e.rule,
              rule_type: isDyn ? 'Dynamic AI Rule' : 'Standard SAP Rule',
              row_number: v.idx + 1,
              primary_key_value: String((v as any).primary_key || getPrimaryKeyValue(rowObj, state.obj)),
              field_name: e.f,
              severity: e.sev,
              reason: e.m,
              invalid_value: String(val ?? '')
            });
          });
        });
      }

      const res = await fetch(`${import.meta.env.VITE_BACKEND_URL}/api/validate/save`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          project_id: state.projectId,
          target_object: state.obj,
          payload: errorReport,
          dynamic_rules: state.dynamicRules || [],
          mock_cycle: state.activeMock || 'mock-0'
        })
      });

      if (!res.ok) throw new Error('Failed to save data');

      hideLoad();
      dispatch({ type: 'SET_FIELD', field: 'isValidatedSaved', value: true });
      toast('Validated report saved to database successfully!', 'ok');
    } catch (err: any) {
      hideLoad();
      toast(err.message || 'Failed to save report', 'err');
    }
  };

  function expErrors(): string {
    const rows = ['Primary Key Value,Rule Code,Rule Type,Field Name,Severity,Reason,Invalid Value'];
    state.validated.forEach((v) =>
      [...v.errs, ...v.warns].forEach((e) => {
        const isDyn = e.rule.startsWith('DYNAMIC_') || !['REQUIRED_FIELDS', 'FIELD_LENGTH', 'COUNTRY_ISO', 'CURRENCY_ISO', 'NUMERIC_ID', 'EMAIL_FORMAT', 'DATE_FORMAT'].includes(e.rule);
        const ruleType = isDyn ? 'Dynamic AI Rule' : 'Standard SAP Rule';

        const rowObj = (v as any).row || {};
        let val = rowObj[e.f];
        if (val === undefined) {
          const matchKey = Object.keys(rowObj).find((k) => k.toLowerCase() === (e.f || '').toLowerCase());
          val = matchKey ? rowObj[matchKey] : '';
        }
        const pkValue = String((v as any).primary_key || getPrimaryKeyValue(rowObj, state.obj) || 'N/A').replace(/"/g, "'");
        const cleanVal = String(val ?? '').replace(/"/g, "'");
        const cleanMsg = String(e.m ?? '').replace(/"/g, "'");
        rows.push(`"${pkValue}","${e.rule}","${ruleType}","${e.f}","${e.sev}","${cleanMsg}","${cleanVal}"`);
      })
    );
    return rows.join('\n');
  }

  const exportToPDF = () => {
    try {
      const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
      const pageWidth = doc.internal.pageSize.getWidth();

      // Palette
      const primaryColor = [14, 116, 144]; // Deep Teal
      const darkText = [30, 41, 59];
      const mutedText = [100, 116, 139];
      const lightBg = [248, 250, 252];
      const tableHeaderBg = [230, 238, 245];
      const tableAltRowBg = [245, 248, 251];
      const successColor = [16, 185, 129];
      const dangerColor = [220, 38, 38];

      // Header Banner
      doc.setFillColor(primaryColor[0], primaryColor[1], primaryColor[2]);
      doc.rect(0, 0, pageWidth, 28, 'F');

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(15);
      doc.setTextColor(255, 255, 255);
      doc.text('SAP Migration Studio — Data Validation Audit Report', 14, 13);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8.5);
      doc.text(`Generated: ${new Date().toLocaleDateString()} | Target Object: ${state.obj || 'Customer'} | Source: ${state.src || 'Harmonized'}`, 14, 21);

      let yPos = 36;

      // Executive Title
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(13);
      doc.setTextColor(darkText[0], darkText[1], darkText[2]);
      doc.text(`Data Quality Validation: ${state.obj || 'Customer'} Master Data`, 14, yPos);
      yPos += 7;

      // Scorecard Box
      doc.setFillColor(lightBg[0], lightBg[1], lightBg[2]);
      doc.roundedRect(14, yPos, pageWidth - 28, 22, 2.5, 2.5, 'F');

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(10.5);
      doc.setTextColor(primaryColor[0], primaryColor[1], primaryColor[2]);
      const totalErrors = report.reduce((sum, r) => sum + r.failCount, 0);
      const totalChecks = report.reduce((sum, r) => sum + r.totalChecked, 0);
      const passRate = totalChecks ? (((totalChecks - totalErrors) / totalChecks) * 100).toFixed(1) : '100.0';

      doc.text(`Overall Validation Pass Rate: ${passRate}%`, 20, yPos + 8);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8.5);
      doc.setTextColor(mutedText[0], mutedText[1], mutedText[2]);
      doc.text(`Total Rules: ${report.length}  |  Total Checks: ${totalChecks}  |  Total Failures: ${totalErrors}`, 20, yPos + 15);

      yPos += 28;

      // Section 1: Executive Summary
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(11);
      doc.setTextColor(darkText[0], darkText[1], darkText[2]);
      doc.text('1. Executive Validation Summary', 14, yPos);
      yPos += 6;

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(9);
      doc.setTextColor(71, 85, 105);
      const summaryNarrative = `The Validation Engine checked ${totalChecks} data points across ${state.obj || 'Customer'} records from the ${state.src || 'Harmonization'} step. It applied ${report.length} strict SAP domain logic checks and custom AI rules. A total of ${totalErrors} anomalies were detected, resulting in an overall pass rate of ${passRate}%. Ensure critical errors are addressed in Step 6 (Cleanse) prior to final S/4HANA deployment.`;
      const splitSummary = doc.splitTextToSize(summaryNarrative, pageWidth - 28);
      doc.text(splitSummary, 14, yPos);
      yPos += (splitSummary.length * 4.5) + 6;

      // Section 2: Validation Rule Matrix
      if (yPos > 240) { doc.addPage(); yPos = 20; }
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(11);
      doc.setTextColor(darkText[0], darkText[1], darkText[2]);
      doc.text('2. Validation Rule Matrix', 14, yPos);
      yPos += 6;

      // Rules Table Header
      doc.setFillColor(tableHeaderBg[0], tableHeaderBg[1], tableHeaderBg[2]);
      doc.rect(14, yPos, pageWidth - 28, 6.5, 'F');
      doc.setFontSize(8);
      doc.setTextColor(71, 85, 105);
      doc.text('Validation Rule & Scope', 18, yPos + 4.5);
      doc.text('Status', 120, yPos + 4.5);
      doc.text('Failure Rate', 150, yPos + 4.5);
      yPos += 6.5;

      doc.setFont('helvetica', 'normal');
      report.forEach((r, idx) => {
        if (yPos > 275) { doc.addPage(); yPos = 20; }

        if (idx % 2 === 1) {
          doc.setFillColor(tableAltRowBg[0], tableAltRowBg[1], tableAltRowBg[2]);
          doc.rect(14, yPos, pageWidth - 28, 6, 'F');
        }

        doc.setTextColor(darkText[0], darkText[1], darkText[2]);
        doc.setFontSize(8);
        const title = r.label || r.rule;
        const tag = r.is_dynamic ? '[AI]' : '[SAP]';
        doc.text(`${tag} ${title}`, 18, yPos + 4.2);

        if (r.failCount === 0) {
          doc.setTextColor(successColor[0], successColor[1], successColor[2]);
          doc.text('PASS', 120, yPos + 4.2);
        } else {
          doc.setTextColor(dangerColor[0], dangerColor[1], dangerColor[2]);
          doc.text('FAIL', 120, yPos + 4.2);
        }

        doc.setTextColor(mutedText[0], mutedText[1], mutedText[2]);
        doc.text(`${r.failCount} / ${r.totalChecked}`, 150, yPos + 4.2);
        yPos += 6;
      });

      yPos += 6;

      // Section 3: Detailed Anomalies Log (Columnar)
      if (yPos > 230) { doc.addPage(); yPos = 20; }
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(11);
      doc.setTextColor(darkText[0], darkText[1], darkText[2]);
      doc.text('3. Detailed Anomalies Log (Row-Level Audit)', 14, yPos);
      yPos += 6;

      const failedRules = report.filter(r => r.failCount > 0);
      if (failedRules.length === 0) {
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(9);
        doc.setTextColor(successColor[0], successColor[1], successColor[2]);
        doc.text('No anomalies detected across any rules!', 14, yPos);
      } else {
        // Flatten all failures into a single array for table rendering
        const allFailures: { ruleTag: string, f: any }[] = [];
        failedRules.forEach(r => {
          r.failures.forEach(f => {
            allFailures.push({ ruleTag: r.label || r.rule, f });
          });
        });

        // Detail Table Header
        doc.setFillColor(tableHeaderBg[0], tableHeaderBg[1], tableHeaderBg[2]);
        doc.rect(14, yPos, pageWidth - 28, 6.5, 'F');
        doc.setFontSize(8);
        doc.setTextColor(71, 85, 105);
        doc.text('Rule Tag', 18, yPos + 4.5);
        doc.text('Primary Key', 55, yPos + 4.5);
        doc.text('Field & Invalid Value', 105, yPos + 4.5);
        doc.text('Failure Reason', 150, yPos + 4.5);
        yPos += 6.5;

        doc.setFont('helvetica', 'normal');
        allFailures.forEach((item, idx) => {
          if (yPos > 275) { doc.addPage(); yPos = 20; }
          if (idx % 2 === 1) {
            doc.setFillColor(tableAltRowBg[0], tableAltRowBg[1], tableAltRowBg[2]);
            doc.rect(14, yPos, pageWidth - 28, 5.5, 'F');
          }

          const { ruleTag, f } = item;
          const rowData = state.validated[f.idx]?.row || {};
          const pkValue = f.primary_key || (state.validated[f.idx] as any)?.primary_key || getPrimaryKeyValue(rowData, state.obj) || 'N/A';
          const rowKeyText = String(pkValue);
          const fieldValText = `[${f.field}] = "${f.value}"`;

          doc.setFontSize(7.5);
          doc.setTextColor(primaryColor[0], primaryColor[1], primaryColor[2]);
          doc.text(ruleTag.substring(0, 22), 18, yPos + 4);

          doc.setTextColor(darkText[0], darkText[1], darkText[2]);
          doc.text(rowKeyText.substring(0, 30), 55, yPos + 4);

          doc.setTextColor(dangerColor[0], dangerColor[1], dangerColor[2]);
          doc.text(fieldValText.substring(0, 28), 105, yPos + 4);

          doc.setTextColor(mutedText[0], mutedText[1], mutedText[2]);
          doc.text(f.message.substring(0, 40), 150, yPos + 4);

          yPos += 5.5;
        });
      }

      doc.save(`Data_Validation_Report_${state.obj || 'Customer'}.pdf`);
      toast('Validation PDF Report exported successfully!', 'ok');
    } catch (error) {
      console.error('PDF generation error:', error);
      toast('Failed to generate PDF report', 'err');
    }
  };

  return (
    <PageLayout>
      <PageGrid>



        {/* Middle Column */}
        <GridCol span={6}>
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-[var(--text-primary)]">Step 5 — Data Validation</h1>
            <p className="mt-1 max-w-2xl text-sm text-[var(--text-secondary)]">Validate against SAP S/4HANA field rules, required fields, data types, business rules</p>
          </div>

          <div className="flex items-center gap-2 mt-4">
            <button
              onClick={() => { setSource('harmonized'); setUploadedRows(null); dispatch({ type: 'BATCH_UPDATE', updates: { validated: [], validationReport: [] } }); }}
              className={`
              px-3.5 py-1.5 rounded-lg text-[11.5px] font-semibold transition-all duration-200 border
              ${source === 'harmonized'
                  ? 'bg-violet-600 text-white border-violet-600 shadow-md shadow-violet-600/20'
                  : 'bg-[var(--bg-tertiary)] text-[var(--text-secondary)] border-[var(--border)] hover:border-violet-300'}
            `}
            >
              ⚡ Flow
            </button>
            <button
              onClick={() => { setSource('upload'); dispatch({ type: 'BATCH_UPDATE', updates: { validated: [], validationReport: [] } }); }}
              className={`
              px-3.5 py-1.5 rounded-lg text-[11.5px] font-semibold transition-all duration-200 border
              ${source === 'upload'
                  ? 'bg-violet-600 text-white border-violet-600 shadow-md shadow-violet-600/20'
                  : 'bg-[var(--bg-tertiary)] text-[var(--text-secondary)] border-[var(--border)] hover:border-violet-300'}
            `}
            >
              📄 Upload CSV
            </button>
          </div>

          {source === 'upload' && (
            <div className="flex items-center gap-2 mt-4">
              <input
                ref={fileInputRef}
                type="file"
                accept=".csv"
                className="hidden"
                onChange={(e) => setUploadedFile(e.target.files?.[0] || null)}
              />
              <Button variant="secondary" size="sm" icon={<Upload className="w-3.5 h-3.5" />} onClick={() => fileInputRef.current?.click()}>
                {uploadedFile ? uploadedFile.name : 'Choose CSV File…'}
              </Button>
              {uploadMeta && (
                <span className="text-[10.5px] text-[var(--text-tertiary)]">
                  Loaded {uploadMeta.rows} rows × {uploadMeta.cols} columns
                </span>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border)] pt-3 mt-4 mb-4">
            <Button variant="secondary" icon={<ArrowLeft className="w-3.5 h-3.5" />} onClick={() => navigate('/harmonize')}>Back</Button>
            <Button variant="warning" icon={<Search className="w-3.5 h-3.5" />} onClick={runValidation} disabled={source === 'upload' && !uploadedFile}>Run Validation</Button>
            {source === 'upload' && (
              <div title={!has ? "Run validation on uploaded CSV first before saving data." : ""}>
                <Button variant="secondary" icon={<Database className="w-3.5 h-3.5" />} onClick={saveUploadedDataToDB} disabled={!has}>Save Data</Button>
              </div>
            )}
            <div title={!has ? "Run validation first before saving." : ""}>
              <Button variant="secondary" icon={<Save className="w-3.5 h-3.5" />} onClick={saveDataToDB} disabled={!has}>Save Report</Button>
            </div>
            <div title={!state.isValidatedSaved ? "You must save your report before proceeding to Step 6." : ""}>
              <Button variant="primary" icon={<ArrowRight className="w-3.5 h-3.5" />} onClick={() => navigate('/cleanse')} disabled={!state.isValidatedSaved}>Next: Cleanse</Button>
            </div>
          </div>

          {has && (
            <StatsGrid>
              <StatBox value={pR} label="PASS" subtitle={`${Math.round((pR / (totalValCount || 1)) * 100)}%`} color="var(--color-success)" />
              <StatBox value={eR} label="ERRORS" subtitle="Blocks migration" color="var(--color-danger)" />
              <StatBox value={wR} label="WARNINGS" subtitle="Review needed" color="var(--color-warning)" />
              <StatBox value={totalValCount} label="Total" color="var(--color-primary-500)" />
            </StatsGrid>
          )}

          {report.length > 0 && (
            <div className="mb-4">
              <RuleImpactBarChart
                title="Validation Failures by Rule"
                subtitle="Click any rule bar to inspect failing records, field values, and error details"
                groups={buildValidationRuleGroups(report, state.validated || [])}
                accentColor="amber"
                emptyMessage="All executed validation rules passed with 0 failures!"
                metricPrimaryLabel="Total Failures"
                tooltipMetricLabel="Failures"
                tooltipActionLabel="Click bar to inspect failing records →"
                unitNoun="failures"
                unitSingular="validation failure(s)"
                dialogTitlePrefix="Validation Failures"
                summaryTitle="Failure Pattern Summary (Current Value → Issue)"
                beforeColLabel="Current / Invalid Value"
                afterColLabel="Validation Issue"
                strikeBefore={false}
              />
            </div>
          )}
        </GridCol>

        {/* Right Column */}
        <GridCol span={3} className="space-y-4">
          {/* Standard SAP Rules Card */}
          <Card>
            <CardHeader title="Standard SAP Rules" subtitle="Built-in field validations" icon={<ListChecks className="w-4 h-4" />} />
            <CardBody className="p-3 space-y-2">
              {STANDARD_RULES.map((r) => {
                const isEdited = !!editedStandardRulePrompts[r.id];
                const checked = selectedRules[r.id] !== false && !isEdited;
                return (
                  <div
                    key={r.id}
                    className={`px-3 py-2.5 rounded-xl border transition-all ${checked
                      ? 'border-[var(--border)] bg-[var(--bg-tertiary)]/50'
                      : isEdited
                        ? 'border-amber-200 dark:border-amber-900/40 bg-amber-50/20 dark:bg-amber-950/10 opacity-75'
                        : 'border-[var(--border)] bg-[var(--bg-tertiary)]/15 opacity-60'
                      }`}
                  >
                    <div className="flex items-start gap-2">
                      <input
                        type="checkbox"
                        checked={!!checked}
                        onChange={() => toggleSelectRule(r.id)}
                        disabled={isEdited}
                        className="w-4 h-4 mt-0.5 cursor-pointer accent-violet-600 disabled:cursor-not-allowed"
                      />
                      <div className="flex-1 min-w-0">
                        {standardEditingId === r.id ? (
                          <div className="flex flex-col gap-1.5">
                            <input
                              value={standardEditLabel}
                              onChange={(e) => setStandardEditLabel(e.target.value)}
                              className="w-full px-2 py-1 text-[11px] rounded border border-violet-400 bg-[var(--bg-primary)] text-[var(--text-primary)]"
                              placeholder="Rule label"
                            />
                            <input
                              value={standardEditDesc}
                              onChange={(e) => setStandardEditDesc(e.target.value)}
                              className="w-full px-2 py-1 text-[10px] rounded border border-violet-400 bg-[var(--bg-primary)] text-[var(--text-secondary)]"
                              placeholder="Rule description"
                            />
                            <div className="flex items-center justify-end gap-1 pt-1">
                              <button
                                onClick={() => saveEditStandard(r.id)}
                                className="px-2 py-1 rounded bg-emerald-600 text-white hover:bg-emerald-700 text-[10px] font-bold flex items-center gap-0.5 cursor-pointer transition-colors"
                              >
                                <Check className="w-3 h-3" /> Save
                              </button>
                              <button
                                onClick={() => setStandardEditingId(null)}
                                className="px-2 py-1 rounded bg-[var(--bg-tertiary)] text-[var(--text-secondary)] hover:bg-[var(--border)] text-[10px] flex items-center gap-0.5 cursor-pointer transition-colors"
                              >
                                <X className="w-3 h-3" /> Cancel
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="flex items-center justify-between">
                            <div className="flex-1">
                              <div className={`text-[11px] font-bold flex items-center gap-2 ${checked
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : isEdited
                                  ? 'text-amber-700 dark:text-amber-300 line-through'
                                  : 'text-[var(--text-tertiary)] line-through'
                                }`}>
                                {r.label}
                                {isEdited && (
                                  <span className="px-1.5 py-0.5 rounded-md bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300 text-[8px] font-bold uppercase tracking-wider">
                                    Overridden
                                  </span>
                                )}
                              </div>
                              <div className="text-[10px] text-[var(--text-tertiary)] mt-0.5">{r.description}</div>
                            </div>
                            <button
                              onClick={() => startEditStandard(r.id, r.label, r.description)}
                              className="p-1 text-[var(--text-tertiary)] hover:text-violet-500 ml-1 shrink-0 transition-colors hover:bg-violet-500/10 rounded"
                              title="Edit rule"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </CardBody>
          </Card>

          {/* Dynamic AI Custom Rules Card — Displayed underneath Default Rules */}
          <Card className="border-violet-200 dark:border-violet-900/50 bg-gradient-to-br from-[var(--bg-primary)] to-violet-50/20 dark:to-violet-950/10">
            <CardHeader
              title="Dynamic AI Rules"
              subtitle="Custom business rules"
              icon={<Sparkles className="w-4 h-4 text-violet-600 dark:text-violet-400" />}
            >
              <Button variant="secondary" size="sm" icon={<Save className="w-3 h-3" />} onClick={saveRulesToDB}>Save Rules</Button>
            </CardHeader>
            <CardBody className="p-3 space-y-3">
              {/* Edited Standard Rules Section — PROMINENT */}
              {Object.keys(editedStandardRulePrompts).length > 0 && (
                <div className="space-y-2">
                  <div className="flex items-center gap-2 px-3 py-2">
                    <span className="text-[11px] font-bold text-amber-700 dark:text-amber-300 uppercase tracking-wider">📝 Overridden Rules ({Object.keys(editedStandardRulePrompts).length})</span>
                    <span className="px-2 py-0.5 rounded-full text-[8px] font-bold bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-200">
                      Will Compile
                    </span>
                  </div>
                  <div className="space-y-1.5 px-2">
                    {Object.entries(editedStandardRulePrompts).map(([standardId, prompt]) => (
                      <div key={standardId} className="flex items-start justify-between p-2.5 rounded-lg border border-amber-200 dark:border-amber-900/40 bg-amber-50/40 dark:bg-amber-950/20 gap-2">
                        <div className="flex-1 min-w-0">
                          <div className="text-amber-700 dark:text-amber-300 font-bold text-[10.5px]">{standardId}</div>
                          <div className="text-[var(--text-secondary)] text-[10px] mt-1 line-clamp-2">{prompt}</div>
                        </div>
                        <button
                          onClick={() => {
                            setEditedStandardRulePrompts((p) => {
                              const updated = { ...p };
                              delete updated[standardId];
                              return updated;
                            });
                            setStandardRuleOverrides((o) => {
                              const updated = { ...o };
                              delete updated[standardId];
                              return updated;
                            });
                            setSelectedRules((s) => ({ ...s, [standardId]: true }));
                          }}
                          className="text-[var(--text-tertiary)] hover:text-red-500 p-1 rounded hover:bg-red-500/10 transition-colors cursor-pointer shrink-0"
                          title="Revert and re-enable standard rule"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Saved Dynamic Rules */}
              {savedDynamicRules.length > 0 && (
                <div className="space-y-2">
                  <div className="flex items-center gap-2 px-3 py-2">
                    <span className="text-[11px] font-bold text-violet-700 dark:text-violet-300 uppercase tracking-wider">⚡ Saved Rules ({savedDynamicRules.length})</span>
                  </div>
                  <div className="space-y-1.5 px-2 max-h-[180px] overflow-y-auto scrollbar-thin">
                    {savedDynamicRules.map((r) => (
                      <div key={r.id} className="flex items-start gap-2 p-2.5 rounded-lg border border-[var(--border)] bg-[var(--bg-tertiary)]/40">
                        <input
                          type="checkbox"
                          checked={selectedDynamicRules[r.id] !== false}
                          onChange={() => toggleSelectDynamicRule(r.id)}
                          className="w-4 h-4 mt-0.5 cursor-pointer accent-violet-600"
                        />
                        <div className="flex-1 min-w-0">
                          <div className="text-violet-600 dark:text-violet-400 font-bold text-[10.5px] flex items-center gap-1.5">
                            <span>{r.label}</span>
                            {r.is_ambiguous && (
                              <span className="px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-200 text-[8px] font-bold tracking-wider uppercase">
                                ⚠️ Underspecified
                              </span>
                            )}
                          </div>
                          <div className="text-[var(--text-secondary)] text-[10px] mt-0.5">{r.description}</div>
                          {r.clarification && (
                            <div className="text-amber-600 dark:text-amber-400 text-[9px] mt-0.5 italic">{r.clarification}</div>
                          )}
                        </div>
                        <button
                          onClick={() => deleteDynamicRule(r.id)}
                          className="text-[var(--text-tertiary)] hover:text-red-500 p-1 rounded hover:bg-red-500/10 transition-colors cursor-pointer shrink-0"
                          title="Delete rule"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Divider */}
              {(Object.keys(editedStandardRulePrompts).length > 0 || savedDynamicRules.length > 0) && (
                <div className="h-px bg-[var(--border)]" />
              )}

              {/* Add New Custom Prompt Section */}
              <div className="space-y-2">
                <div className="text-[11px] font-bold text-[var(--text-tertiary)] uppercase tracking-wider px-3 py-2">Add Custom Rule</div>
                <div className="flex items-center gap-1.5 px-2">
                  <input
                    type="text"
                    value={newPromptInput}
                    onChange={(e) => setNewPromptInput(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && handleAddPrompt()}
                    placeholder="e.g. Postal code must be 5 digits..."
                    className="flex-1 px-2.5 py-1.5 rounded-lg text-[11px] bg-[var(--bg-tertiary)] border border-[var(--border)] text-[var(--text-primary)] focus:outline-none focus:ring-1 focus:ring-violet-500 focus:border-violet-400 transition-all"
                  />
                  <Button variant="secondary" size="sm" icon={<Plus className="w-3.5 h-3.5" />} onClick={handleAddPrompt}>
                    Add
                  </Button>
                </div>
              </div>

              {/* List of Custom Prompts */}
              {customPrompts.length > 0 && (
                <div className="space-y-2">
                  <div className="flex items-center gap-2 px-3 py-2">
                    <span className="text-[11px] font-bold text-purple-700 dark:text-purple-300 uppercase tracking-wider">✨ Custom Prompts ({customPrompts.length})</span>
                  </div>
                  <div className="space-y-1.5 px-2 max-h-[200px] overflow-y-auto scrollbar-thin">
                    {customPrompts.map((p, idx) => (
                      <div key={idx} className="flex items-start gap-2 p-2.5 rounded-lg border border-purple-200 dark:border-purple-900/40 bg-purple-50/40 dark:bg-purple-950/20">
                        {editingIndex === idx ? (
                          <div className="flex items-center gap-1.5 w-full">
                            <span className="text-purple-600 font-bold shrink-0 text-[10px]">#{idx + 1}</span>
                            <input
                              type="text"
                              value={editingText}
                              onChange={(e) => setEditingText(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') handleSaveEdit(idx);
                                if (e.key === 'Escape') handleCancelEdit();
                              }}
                              className="flex-1 px-2 py-1 text-[10px] rounded bg-[var(--bg-primary)] border border-purple-400 text-[var(--text-primary)] focus:outline-none focus:ring-1 focus:ring-purple-500 font-medium"
                              autoFocus
                            />
                            <button
                              onClick={() => handleSaveEdit(idx)}
                              className="p-1 rounded text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/10 cursor-pointer shrink-0 transition-colors"
                              title="Save"
                            >
                              <Check className="w-3.5 h-3.5" />
                            </button>
                            <button
                              onClick={handleCancelEdit}
                              className="p-1 rounded text-[var(--text-tertiary)] hover:bg-[var(--bg-secondary)] cursor-pointer shrink-0 transition-colors"
                              title="Cancel"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        ) : (
                          <>
                            <div className="flex gap-1.5 items-start flex-1">
                              <span className="text-purple-600 dark:text-purple-400 font-bold shrink-0 text-[10px]">✨</span>
                              <span className="text-[var(--text-primary)] font-medium text-[10px] leading-snug">#{idx + 1}. {p}</span>
                            </div>
                            <div className="flex items-center gap-1 shrink-0">
                              <button
                                onClick={() => handleStartEdit(idx)}
                                className="text-[var(--text-tertiary)] hover:text-purple-500 p-1 rounded hover:bg-purple-500/10 transition-colors cursor-pointer"
                                title="Edit"
                              >
                                <Pencil className="w-3 h-3" />
                              </button>
                              <button
                                onClick={() => handleRemovePrompt(idx)}
                                className="text-[var(--text-tertiary)] hover:text-red-500 p-1 rounded hover:bg-red-500/10 transition-colors cursor-pointer"
                                title="Delete"
                              >
                                <Trash2 className="w-3 h-3" />
                              </button>
                            </div>
                          </>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </CardBody>
          </Card>
        </GridCol>

      </PageGrid>

      {/* Full-Width Validation Report & Row-Level Validation Results */}
      <div className="mt-6 space-y-4">
        {report.length > 0 && (
          <Card>
            <CardHeader title="Validation Report — Active Rules" subtitle="Executed Dynamic AI Rules & Standard SAP Rules" icon={<ListChecks className="w-4 h-4" />}>
              <div className="flex items-center gap-2">
                <Button variant="secondary" size="sm" icon={<Download className="w-3 h-3 text-indigo-500" />} onClick={exportToPDF}>Export PDF</Button>
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Download className="w-3 h-3" />}
                  onClick={() => {
                    if (state.projectId) {
                      downloadServerCsv({
                        endpoint: '/api/validate/export-errors-csv',
                        projectId: state.projectId,
                        targetObject: state.obj,
                        mockCycle: state.activeMock || 'mock-0',
                        keyFilter: valKeyFilter,
                        keyColumns: valSearchFields,
                        filename: 'errors.csv',
                      });
                    } else {
                      dl(expErrors(), 'errors.csv', 'text/csv');
                    }
                  }}
                >
                  Export CSV
                </Button>
                {selectedRulesReceived && (
                  <div className="text-[12px] text-[var(--text-tertiary)] px-2 py-1 rounded bg-[var(--bg-tertiary)]/60">Received: {selectedRulesReceived.join(', ')}</div>
                )}
                {appliedStandardRules && (
                  <div className="text-[12px] text-[var(--text-tertiary)] px-2 py-1 rounded bg-[var(--bg-tertiary)]/60">Applied: {appliedStandardRules.join(', ')}</div>
                )}
                <button
                  onClick={() => setOpenActiveRulesAccordion(!openActiveRulesAccordion)}
                  className="p-1.5 rounded-lg hover:bg-[var(--bg-tertiary)] text-[var(--text-tertiary)] cursor-pointer transition-colors"
                  title={openActiveRulesAccordion ? "Collapse Report" : "Expand Report"}
                >
                  {openActiveRulesAccordion ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                </button>
              </div>
            </CardHeader>
            {openActiveRulesAccordion && (
              <CardBody className="space-y-2">
                {report.map((r) => (
                  <div key={r.rule} className={`px-3 py-2.5 rounded-xl border transition-all ${r.is_dynamic
                    ? 'border-violet-300 dark:border-violet-700/60 bg-violet-50/20 dark:bg-violet-950/15'
                    : 'border-[var(--border)] bg-[var(--bg-tertiary)]/30'
                    }`}>
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <span className="text-[12px] font-bold text-[var(--text-primary)]">{r.label}</span>
                        {r.is_dynamic && (
                          <span className="px-1.5 py-0.5 rounded bg-violet-100 dark:bg-violet-900/40 text-violet-700 dark:text-violet-300 text-[8.5px] font-bold flex items-center gap-1">
                            ⚡ AI Dynamic Rule (Overriding Priority)
                          </span>
                        )}
                        <span className="text-[10.5px] text-[var(--text-tertiary)]">{r.description}</span>
                      </div>
                      <Badge variant={r.failCount > 0 ? 'red' : 'green'}>
                        {r.failCount > 0 ? `${r.failCount} failing` : 'All pass'}
                      </Badge>
                    </div>
                    {r.failures.length > 0 && (
                      <div className="mt-1.5 space-y-0.5">
                        {r.failures.slice(0, 4).map((f, i) => {
                          const pkLabel = f.primary_key || (state.validated[f.idx] as any)?.primary_key || getPrimaryKeyValue((state.validated[f.idx] as any)?.row || {}, state.obj);
                          return (
                            <div key={i} className="text-[10.5px] text-[var(--text-secondary)] font-mono">
                              {pkLabel ? `[Key: ${pkLabel}] ` : ''}<strong>{f.field}</strong>="{String(f.value).slice(0, 24)}" — {f.message}
                            </div>
                          );
                        })}
                        {r.failures.length > 4 && (
                          <div className="text-[10px] text-[var(--text-tertiary)]">
                            +{r.failures.length - 4} more — see exported report
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </CardBody>
            )}
          </Card>
        )}

        <Card>
          <CardHeader title="Validation Results">
            <div className="flex items-center gap-2">
              <button
                onClick={() => setOpenResultsAccordion(!openResultsAccordion)}
                className="p-1.5 rounded-lg hover:bg-[var(--bg-tertiary)] text-[var(--text-tertiary)] cursor-pointer transition-colors"
                title={openResultsAccordion ? "Collapse Validation Results" : "Expand Validation Results"}
              >
                {openResultsAccordion ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
              </button>
            </div>
          </CardHeader>
          {openResultsAccordion && (
            <CardBody className={has ? 'p-0 overflow-hidden' : undefined}>
              {has ? (
                  <>
                    <div className="p-4 border-b border-[var(--border)] bg-[var(--bg-tertiary)]/20">
                      <FieldSearchControls
                        availableFields={VALIDATION_SEARCH_FIELDS}
                        selectedFields={valSearchFields}
                        onSelectedFieldsChange={(fields) => {
                          setValSearchFields(fields);
                          setResultsPage(1);
                        }}
                        keyFilterValue={valKeyFilter}
                        onKeyFilterChange={(val) => {
                          setValKeyFilter(val);
                          setResultsPage(1);
                        }}
                        targetObject={state.obj}
                        accentColor="violet"
                      />
                    </div>
                    <div className="p-4 space-y-1.5">
                      {paginatedValidated.length === 0 && (
                        <div className="py-6 text-center text-xs text-[var(--text-tertiary)] font-mono">
                          No validation records match your search criteria.
                        </div>
                      )}
                      {paginatedValidated.map((v: any, i: number) => {
                        const keyDisplay = v.primary_key || getPrimaryKeyValue(v.row || {}, state.obj);
                        return (
                        <div key={i} className="grid grid-cols-[150px_1fr_70px] gap-3 items-start px-3 py-2.5 rounded-xl border border-[var(--border)] bg-[var(--bg-tertiary)]/30">
                          <div className="min-w-0">
                            <div className="font-mono text-[11px] font-bold text-primary-600 dark:text-primary-400 truncate" title={keyDisplay || ''}>
                              {keyDisplay || '—'}
                            </div>
                            <div className="text-[9.5px] text-[var(--text-tertiary)] mt-0.5 truncate">
                              {Object.values(v.row || {}).filter(Boolean).slice(0, 2).map(String).join(' · ').slice(0, 28)}
                            </div>
                          </div>
                          <div className="space-y-0.5">
                            {(v.errs || []).slice(0, 2).map((e: any, ei: number) => (
                              <div key={ei} className="text-[11px] text-red-600 dark:text-red-400">✗ <strong>{e.f}</strong>: {e.m}</div>
                            ))}
                            {(v.warns || []).slice(0, 1).map((w: any, wi: number) => (
                              <div key={wi} className="text-[11px] text-amber-600 dark:text-amber-400">⚠ <strong>{w.f}</strong>: {w.m}</div>
                            ))}
                            {v.st === 'PASS' && <div className="text-[11px] text-emerald-600 dark:text-emerald-400">✓ All rules passed</div>}
                          </div>
                          <Badge variant={v.st === 'ERROR' ? 'red' : v.st === 'WARN' ? 'amber' : 'green'} className="justify-self-end">{v.st}</Badge>
                        </div>
                        );
                      })}
                    </div>
                    <TablePaginationFooter
                      currentPage={resultsPage}
                      totalRows={paginatedValidatedTotal}
                      pageSize={15}
                      onPageChange={setResultsPage}
                      isFiltered={!!valKeyFilter}
                      accentColor="violet"
                    />
                  </>
              ) : (
                <EmptyState icon={<Search className="w-10 h-10 text-primary-500" />} message="Run validation to check field rules" />
              )}
            </CardBody>
          )}
        </Card>
      </div>
    </PageLayout>
  );
}
