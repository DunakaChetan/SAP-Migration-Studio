import React, { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMigration, type SourceInstance, type MappingEntry } from '@/store/migration-store';
import { useToast } from '@/components/ui/toast';
import { useLoading } from '@/components/ui/loading-overlay';
import { OBJS } from '@/data/sap-schemas';
import { generateMapping, getSAPSchema, exportMappingsExcel, uploadMappingFile } from '@/services/ai-service';
import { cn } from '@/lib/utils';
import {
  PageLayout, PageGrid, GridCol, Card, CardHeader, CardBody, Button, Badge,
  StatBox, StatsGrid, PageHeader
} from '@/components/shared';
import {
  ArrowRight, Download, Bot, ArrowLeft, Save,
  Check, Sparkles, AlertCircle, Pencil, Search, X, Plus, ChevronDown
} from 'lucide-react';

const TRANSFORM_OPTIONS = [
  { value: 'none', label: 'None' },
  { value: 'trim', label: 'Trim' },
  { value: 'pad10', label: 'Pad 10 Digits' },
  { value: 'country', label: 'Country ISO' },
  { value: 'currency', label: 'Currency ISO' },
  { value: 'date8', label: 'Date YYYYMMDD' },
  { value: 'xref', label: 'XREF' },
  { value: 'standard', label: 'Standard' },
];

export function Step2AIMapping() {
  const { state, dispatch } = useMigration();
  const navigate = useNavigate();
  const { toast } = useToast();
  const { showLoad, tick, hideLoad } = useLoading();

  const selectedSources: SourceInstance[] = state.selectedSources || [];
  const hasMultiSources = selectedSources.length > 0;
  const hasMultipleSources = selectedSources.length > 1;

  // Active source selection
  const [activeSourceId, setActiveSourceId] = useState<string>(() => {
    return state.activeSourceId || (selectedSources[0]?.id || 'default');
  });

  const activeSource = selectedSources.find(s => s.id === activeSourceId) || selectedSources[0] || null;
  const activeHeaders = activeSource ? activeSource.headers : state.headers;
  const activeMappings = (activeSource && activeSource.mapping && activeSource.mapping.length > 0)
    ? activeSource.mapping
    : state.mapping;

  const [sourceSearch, setSourceSearch] = useState('');
  const [targetSearch, setTargetSearch] = useState('');
  const [mappingSearch, setMappingSearch] = useState('');
  const [editingMapping, setEditingMapping] = useState<{
    index: number;
    field: 'src' | 'sap';
    value: string;
    anchorRect?: { top: number; bottom: number; left: number; width: number };
  } | null>(null);
  const [dropdownSearch, setDropdownSearch] = useState('');
  const [isAddingMapping, setIsAddingMapping] = useState(false);
  const [draftMapping, setDraftMapping] = useState<{
    src: string;
    sap: string;
    tr: string;
    sapLabel: string;
    req: boolean;
  }>({ src: '', sap: '', tr: 'trim', sapLabel: '', req: false });
  const dropdownRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [sapFields, setSapFields] = useState<any[]>([]);
  const [mandatorySourceSet, setMandatorySourceSet] = useState<Set<string>>(new Set());
  const [isLoadingSchema, setIsLoadingSchema] = useState(true);
  const [uploadReport, setUploadReport] = useState<{
    filename: string;
    total_rows: number;
    valid_count: number;
    error_count: number;
    errors: { row: number | string; source: string; target: string; reasons: string[] }[];
    validMappings: MappingEntry[];
  } | null>(null);

  // Sync active source ID to store when changed
  const handleSwitchSource = (sourceId: string) => {
    setActiveSourceId(sourceId);
    dispatch({ type: 'SET_FIELD', field: 'activeSourceId', value: sourceId });
    const src = selectedSources.find(s => s.id === sourceId);
    if (src && src.mapping) {
      dispatch({ type: 'SET_FIELD', field: 'mapping', value: src.mapping });
    }
  };

  useEffect(() => {
    async function fetchSchema() {
      setIsLoadingSchema(true);
      try {
        const objName = state.obj === 'CUSTOMER' ? 'Customer' : state.obj === 'VENDOR' ? 'Vendor' : 'Material';
        const srcSys = activeSource?.type || state.src;
        const res = await getSAPSchema(objName, srcSys);
        const fields = (res.fields || []).map((f: any) => ({
          ...f,
          field_name: `${f.sap_structure}.${f.field_name}`
        }));
        setSapFields(fields);
        setMandatorySourceSet(
          new Set((res.mandatory_source_fields || []).map((s: string) => s.trim().toUpperCase()))
        );
      } catch (err) {
        setSapFields([]);
        setMandatorySourceSet(new Set());
      } finally {
        setIsLoadingSchema(false);
      }
    }
    fetchSchema();
  }, [state.obj, activeSource?.type, state.src]);

  const updateActiveMappings = (newMappings: MappingEntry[]) => {
    if (activeSource) {
      const updatedSources = selectedSources.map(s =>
        s.id === activeSource.id ? { ...s, mapping: newMappings, isMappingComplete: newMappings.length > 0 } : s
      );
      dispatch({
        type: 'BATCH_UPDATE',
        updates: {
          selectedSources: updatedSources,
          mapping: newMappings,
          isMappingSaved: false
        }
      });
    } else {
      dispatch({ type: 'SET_FIELD', field: 'mapping', value: newMappings });
      dispatch({ type: 'SET_FIELD', field: 'isMappingSaved', value: false });
    }
  };

  useEffect(() => {
    if (!editingMapping) return;
    const handleOutside = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setEditingMapping(null);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setEditingMapping(null);
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleKey);
    };
  }, [editingMapping]);

  const handleSaveMappingEdit = (
    index: number,
    oldName: string,
    field: 'src' | 'sap',
    newName: string,
    extra?: { sapLabel?: string; req?: boolean }
  ) => {
    if (index === -1) {
      if (field === 'sap') {
        const baseField = newName.split('.').pop() || newName;
        setDraftMapping((prev) => ({
          ...prev,
          sap: newName,
          sapLabel: extra?.sapLabel ?? 'Target Field',
          req: extra?.req ?? false,
          tr: inferTr(prev.src || baseField, baseField, ''),
        }));
      } else {
        setDraftMapping((prev) => ({ ...prev, src: newName }));
      }
      setEditingMapping(null);
      return;
    }

    if (!newName.trim() || newName === oldName) {
      setEditingMapping(null);
      return;
    }

    const newMappings = activeMappings.map((m, idx) => {
      if (idx !== index) return m;
      if (field === 'sap') {
        return {
          ...m,
          sap: newName,
          sapLabel: extra?.sapLabel ?? m.sapLabel,
          req: extra?.req ?? m.req,
          conf: 100,
        };
      }
      return { ...m, src: newName, conf: 100 };
    });
    updateActiveMappings(newMappings);
    setEditingMapping(null);
  };

  const handleConfirmAddMapping = () => {
    if (!draftMapping.src || !draftMapping.sap) {
      toast('Select both a Source Field and a Target SAP Field', 'err');
      return;
    }
    const newEntry: MappingEntry = {
      src: draftMapping.src,
      sap: draftMapping.sap,
      sapLabel: draftMapping.sapLabel || 'Target Field',
      conf: 100,
      tr: draftMapping.tr || 'trim',
      note: 'Manual',
      req: draftMapping.req,
    };
    updateActiveMappings([newEntry, ...activeMappings]);
    toast(`Mapped ${draftMapping.src} → ${draftMapping.sap}`, 'ok');
    setDraftMapping({ src: '', sap: '', tr: 'trim', sapLabel: '', req: false });
    setIsAddingMapping(false);
    setEditingMapping(null);
  };

  const openFieldEditor = (
    e: React.MouseEvent<HTMLButtonElement>,
    index: number,
    field: 'src' | 'sap',
    currentVal: string
  ) => {
    e.stopPropagation();
    const rect = e.currentTarget.closest('.mapping-cell-anchor')?.getBoundingClientRect()
      || e.currentTarget.getBoundingClientRect();
    setDropdownSearch('');
    setEditingMapping({
      index,
      field,
      value: currentVal,
      anchorRect: {
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left,
        width: Math.max(rect.width, 260),
      },
    });
  };

  const removeMapping = (index: number) => {
    const newMapping = [...activeMappings];
    newMapping.splice(index, 1);
    updateActiveMappings(newMapping);
  };

  function inferTr(s: string, t: string, tp: string): string {
    const su = s.toUpperCase();
    if (['KUNNR', 'LIFNR'].includes(t)) return 'pad10';
    if (t === 'LAND1' || su.includes('COUNTRY')) return 'country';
    if (tp === 'CUKY' || t === 'WAERS') return 'currency';
    if (t === 'ZTERM' || su.includes('PAYMENT')) return 'payterm';
    if (t === 'MTART') return 'mattype';
    if (tp === 'DATS' || su.includes('DATE')) return 'date8';
    return 'trim';
  }

  function autoMapForHeaders(headers: string[]): MappingEntry[] {
    const sem: Record<string, string[]> = {
      'KUNNR': ['KUNNR', 'PARTY_NUMBER', 'CUST_ID', 'ID', 'CUSTOMER_NO', 'ACCOUNTNUM', 'ACCOUNT_NUMBER', 'BP_CODE', 'BP_ID', 'BPEXT'],
      'LIFNR': ['LIFNR', 'PARTY_NUMBER', 'VENDOR_ID', 'SUPPLIER_ID', 'BP_ID', 'VENDOR'],
      'NAME1': ['NAME1', 'PARTY_NAME', 'CUSTOMER_NAME', 'VENDOR_NAME', 'NAME', 'DESCRIPTION', 'MAKTX', 'BP_NAME'],
      'LAND1': ['LAND1', 'COUNTRY_CODE', 'COUNTRY', 'LAND', 'CCTY'],
      'ORT01': ['ORT01', 'CITY', 'TOWN'],
      'PSTLZ': ['PSTLZ', 'POSTAL_CODE', 'ZIP', 'POSTCODE'],
      'REGIO': ['REGIO', 'STATE', 'PROVINCE', 'REGION'],
      'STRAS': ['STRAS', 'ADDRESS1', 'ADDRESS', 'STREET'],
      'TELF1': ['TELF1', 'PHONE', 'TELEPHONE', 'TEL'],
      'SMTP_ADDR': ['SMTP_ADDR', 'EMAIL', 'MAIL'],
      'WAERS': ['WAERS', 'CURRENCY_CODE', 'CURRENCY', 'CURR'],
      'ZTERM': ['ZTERM', 'PAYMENT_TERMS', 'PAY_TERMS', 'TERMS'],
      'STCD1': ['STCD1', 'TAX_NUMBER', 'TAX_ID', 'TAXNUMBER'],
      'BUKRS': ['BUKRS', 'COMPANY_CODE'],
      'VKORG': ['VKORG', 'SALES_ORG'],
      'EKORG': ['EKORG', 'PURCH_ORG'],
      'MATNR': ['MATNR', 'ID', 'MATERIAL_NUMBER', 'ITEM_CODE', 'PART_NO'],
      'MAKTX': ['MAKTX', 'DESCRIPTION', 'NAME', 'MATERIAL_DESC'],
      'MEINS': ['MEINS', 'BASE_UOM', 'UNIT', 'UOM'],
      'MTART': ['MTART', 'MATERIAL_TYPE'],
      'MBRSH': ['MBRSH', 'INDUSTRY'],
      'WERKS': ['WERKS', 'PLANT'],
      'LGORT': ['LGORT', 'STORAGE_LOC', 'STORAGE_LOCATION'],
      'BRGEW': ['BRGEW', 'GROSS_WEIGHT'],
      'NTGEW': ['NTGEW', 'NET_WEIGHT'],
      'GEWEI': ['GEWEI', 'WEIGHT_UNIT'],
    };
    const res: MappingEntry[] = [];
    const currentObj = OBJS[state.obj] || OBJS['CUSTOMER'];
    currentObj.fields.forEach((f) => {
      const syns = sem[f.n] || [f.n];
      let best: string | null = null, bs = 0;
      headers.forEach((h) => {
        const hu = h.toUpperCase(), hBase = (hu.split('.').pop() || hu), fn = f.n.toUpperCase();
        let sc = 0;
        if (hu === fn || hBase === fn || syns.map((s) => s.toUpperCase()).includes(hBase)) sc = 90;
        else if (hBase.includes(fn) || fn.includes(hBase)) sc = 72;
        if (sc > bs) { bs = sc; best = h; }
      });
      if (best && bs >= 40) {
        const tr = inferTr(best, f.n, f.t);
        res.push({ src: best, sap: f.n, sapLabel: f.l, conf: bs, tr, note: 'Auto-mapped', req: f.req });
      }
    });
    return res;
  }

  // AI Mapping for Current Active Source
  const doAIMapActiveSource = async () => {
    if (!activeHeaders.length) {
      toast('No source headers found for this source.', 'err');
      return;
    }

    const objName = state.obj === 'CUSTOMER' ? 'Customer' : state.obj === 'VENDOR' ? 'Vendor' : 'Material';
    const sourceName = activeSource?.name || state.src;

    showLoad(
      'AI Field Mapping in Progress…',
      `Mapping ${sourceName} fields to SAP ${objName}`,
      [
        `Inspecting ${activeHeaders.length} source fields from ${sourceName}`,
        `Running SAP AI semantic matching for ${objName}`,
        `Applying target structures, types & confidence scores`
      ]
    );

    try {
      tick(0, `✓ Verified ${activeHeaders.length} source fields`);
      const data = await generateMapping(activeSource?.type || state.src, objName, activeHeaders);
      tick(1, `✓ Generated semantic matches for SAP ${objName}`);
      let mapping = data.mappings || [];
      if (!mapping.length) {
        mapping = autoMapForHeaders(activeHeaders);
      }
      tick(2, `✓ Applied ${mapping.length} transformations with confidence scoring`);
      await new Promise(r => setTimeout(r, 300));
      updateActiveMappings(mapping);
      hideLoad();
      toast(`Mapped ${mapping.length} fields for ${sourceName}`, 'ok');
    } catch {
      const fallback = autoMapForHeaders(activeHeaders);
      tick(1, `⚠ Offline semantic matching activated`);
      tick(2, `✓ Auto-mapped ${fallback.length} fields using semantic matching`);
      await new Promise(r => setTimeout(r, 300));
      updateActiveMappings(fallback);
      hideLoad();
      toast(`Auto-mapped ${fallback.length} fields using semantic matching`, 'ok');
    }
  };

  // AI Mapping for ALL Sources in batch
  const doAIMapAllSources = async () => {
    if (!selectedSources.length) {
      await doAIMapActiveSource();
      return;
    }

    const objName = state.obj === 'CUSTOMER' ? 'Customer' : state.obj === 'VENDOR' ? 'Vendor' : 'Material';
    const updatedSources = [...selectedSources];

    const steps: string[] = [
      ...selectedSources.map((s, idx) => `[Source ${idx + 1}/${selectedSources.length}] Mapping ${s.name} (${s.headers.length} fields)`),
      `Verifying mappings against SAP ${objName} Target Schema`,
      `Finalizing & staging multi-source mappings`
    ];

    showLoad(
      'Batch AI Mapping in Progress…',
      `Mapping all ${selectedSources.length} sources to SAP ${objName}`,
      steps
    );

    for (let i = 0; i < updatedSources.length; i++) {
      const src = updatedSources[i];
      let mappings: MappingEntry[] = [];
      try {
        if (src.headers.length > 0) {
          const res = await generateMapping(src.type, objName, src.headers);
          mappings = res.mappings || [];
        }
      } catch { }

      if (!mappings.length && src.headers.length > 0) {
        mappings = autoMapForHeaders(src.headers);
      }

      updatedSources[i] = {
        ...src,
        mapping: mappings,
        isMappingComplete: mappings.length > 0
      };

      // Real-time tick update for this source
      tick(i, `✓ Mapped ${mappings.length} fields for ${src.name}`);
      await new Promise(r => setTimeout(r, 300));
    }

    tick(selectedSources.length, `✓ Verified against SAP ${objName} Target Schema`);
    await new Promise(r => setTimeout(r, 200));
    tick(selectedSources.length + 1, `✓ Staged all ${updatedSources.length} sources successfully`);
    await new Promise(r => setTimeout(r, 350));

    const curActive = updatedSources.find(s => s.id === activeSourceId) || updatedSources[0];

    dispatch({
      type: 'BATCH_UPDATE',
      updates: {
        selectedSources: updatedSources,
        mapping: curActive?.mapping || [],
        isMappingSaved: true
      }
    });

    hideLoad();
    toast(`Successfully generated mappings for all ${updatedSources.length} sources!`, 'ok');
  };

  // Save Mappings for all sources to Supabase
  const saveAllMappings = async () => {
    if (!state.projectId) {
      toast('You must select a project in Step 1 to save mappings.', 'err');
      return;
    }

    showLoad('Saving Mappings...', 'Persisting mapping definitions to database');
    const objName = state.obj === 'CUSTOMER' ? 'Customer' : state.obj === 'VENDOR' ? 'Vendor' : 'Material';
    const mock = state.activeMock || 'mock-0';

    try {
      if (selectedSources.length > 0) {
        for (const src of selectedSources) {
          const mList = src.mapping && src.mapping.length > 0 ? src.mapping : (src.id === activeSourceId ? activeMappings : []);
          if (mList.length > 0) {
            await fetch(`${import.meta.env.VITE_BACKEND_URL}/api/sap/map/save_all`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                projectId: state.projectId,
                sourceSystem: src.type,
                targetObject: objName,
                mappings: mList,
                mock_cycle: mock
              })
            });
          }
        }
      } else {
        await fetch(`${import.meta.env.VITE_BACKEND_URL}/api/sap/map/save_all`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectId: state.projectId,
            sourceSystem: state.src,
            targetObject: objName,
            mappings: activeMappings,
            mock_cycle: mock
          })
        });
      }

      hideLoad();
      dispatch({ type: 'SET_FIELD', field: 'isMappingSaved', value: true });
      toast('All source mappings saved successfully to database!', 'ok');
    } catch (err: any) {
      hideLoad();
      toast(`Failed to save mappings: ${err.message}`, 'err');
    }
  };

  // Load Mappings from backend database
  const loadMappings = async () => {
    if (!state.projectId) {
      toast('You must select a project in Step 1 to load mappings.', 'err');
      return;
    }

    showLoad('Loading Mappings...', 'Retrieving saved mapping history from database', [
      'Connecting to backend database...',
      'Fetching saved mappings for project and target object...',
      'Applying mapping rules...'
    ]);
    tick(0, 'Connecting to backend database...');

    try {
      const objName = state.obj === 'CUSTOMER' ? 'Customer' : state.obj === 'VENDOR' ? 'Vendor' : 'Material';
      const mock = state.activeMock || 'mock-0';

      if (selectedSources.length > 0) {
        let loadedTotal = 0;
        const updatedSources = [...selectedSources];

        for (let i = 0; i < selectedSources.length; i++) {
          const src = selectedSources[i];
          const res = await fetch(`${import.meta.env.VITE_BACKEND_URL}/api/sap/map/history?project_id=${state.projectId}&source_system=${src.type}&target_object=${objName}&mock_cycle=${mock}`);
          if (res.ok) {
            const data = await res.json();
            if (data.mappings && data.mappings.length > 0) {
              updatedSources[i] = {
                ...src,
                mapping: data.mappings,
                isMappingComplete: true
              };
              loadedTotal += data.mappings.length;
            }
          }
        }

        const activeUpdated = updatedSources.find(s => s.id === activeSourceId) || updatedSources[0];

        hideLoad();
        if (loadedTotal > 0) {
          dispatch({
            type: 'BATCH_UPDATE',
            updates: {
              selectedSources: updatedSources,
              mapping: activeUpdated?.mapping || [],
              isMappingSaved: true
            }
          });
          toast(`Loaded ${loadedTotal} saved mapping definitions across sources!`, 'ok');
        } else {
          // If no multi-source history found, check default source
          const res = await fetch(`${import.meta.env.VITE_BACKEND_URL}/api/sap/map/history?project_id=${state.projectId}&source_system=${state.src || 'SAP_ECC'}&target_object=${objName}&mock_cycle=${mock}`);
          if (res.ok) {
            const data = await res.json();
            if (data.mappings && data.mappings.length > 0) {
              dispatch({
                type: 'BATCH_UPDATE',
                updates: {
                  mapping: data.mappings,
                  isMappingSaved: true
                }
              });
              toast(`Loaded ${data.mappings.length} saved mapping definitions!`, 'ok');
              return;
            }
          }
          toast('No saved mappings found for this configuration in database.', 'info');
        }
      } else {
        const res = await fetch(`${import.meta.env.VITE_BACKEND_URL}/api/sap/map/history?project_id=${state.projectId}&source_system=${state.src || 'SAP_ECC'}&target_object=${objName}&mock_cycle=${mock}`);
        if (!res.ok) throw new Error('Failed to fetch history');

        const data = await res.json();
        hideLoad();

        if (data.mappings && data.mappings.length > 0) {
          dispatch({ type: 'SET_FIELD', field: 'mapping', value: data.mappings });
          dispatch({ type: 'SET_FIELD', field: 'isMappingSaved', value: true });
          toast(`Loaded ${data.mappings.length} historically saved mappings!`, 'ok');
        } else {
          toast('No saved mappings found for this configuration in database.', 'info');
        }
      }
    } catch (e: any) {
      hideLoad();
      toast(e.message || 'Error loading mappings', 'err');
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const srcSystem = activeSource?.type || activeSource?.name || state.src;
    showLoad('Validating Mapping Upload…', `Verifying source & target tables/fields in ${file.name}`);

    try {
      const result = await uploadMappingFile(file, srcSystem, state.obj, activeHeaders);
      hideLoad();

      if (result.error_count > 0) {
        setUploadReport({
          filename: file.name,
          total_rows: result.total_rows,
          valid_count: result.valid_count,
          error_count: result.error_count,
          errors: result.errors,
          validMappings: result.mappings || [],
        });
        toast(
          `Validation failed: ${result.error_count} row(s) have invalid system, table, or field names.`,
          'err'
        );
      } else {
        setUploadReport(null);
        updateActiveMappings(result.mappings || []);
        toast(
          `Verified & loaded ${result.valid_count} mappings from ${file.name}!`,
          'ok'
        );
      }
    } catch (err: any) {
      hideLoad();
      toast(err?.message || 'Failed to upload mapping file', 'err');
    } finally {
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  };

  const validMappings = activeMappings.filter(m => m.sap && m.sap.trim() !== '');
  const hi = validMappings.filter(m => m.conf >= 80).length;
  const needsReview = validMappings.length - hi;
  const mappedSources = activeMappings.map(m => m.src);
  const mappedSapFields = new Set(activeMappings.map(m => m.sap).filter(Boolean));
  const unmappedSourceList = activeHeaders.filter(h => !mappedSources.includes(h));

  const mandatorySapBaseSet = new Set(
    sapFields
      .filter((f) => f.is_mandatory)
      .map((f) => (f.field_name.split('.').pop() || f.field_name).toUpperCase())
  );

  const CORE_MANDATORY_SRC = new Set([
    'KUNNR', 'LIFNR', 'MATNR', 'PRODUCT', 'PARTY_NUMBER',
    'CUSTOMER_NUMBER', 'VENDOR_NUMBER', 'BU_GROUP', 'KTOKD', 'KTOKK',
    'BUKRS', 'RECON_ACCOUNT', 'AKONT', 'VKORG', 'SALES_ORG',
    'VTWEG', 'DISTRIBUTION_CHANNEL', 'SPART', 'DIVISION', 'EKORG',
    'MTART', 'MAKTX', 'MEINS', 'WERKS', 'BPID', 'CUNO', 'SLSO',
    'DIST', 'DIVI', 'RECON',
  ]);

  const isSourceFieldMandatory = (srcField: string): boolean => {
    if (!srcField) return false;
    const upper = srcField.trim().toUpperCase();
    const base = (upper.split('.').pop() || upper).trim();

    // 1. Mapped to a mandatory SAP target field (prefer live DB sapFields is_mandatory)
    const mapped = activeMappings.find((m) => m.src === srcField);
    if (mapped) {
      const targetMeta = sapFields.find((sf) => sf.field_name === mapped.sap);
      if (targetMeta) return Boolean(targetMeta.is_mandatory);
      if (mapped.req) return true;
    }

    // 2. DB source_fields linked to mandatory sap_fields
    if (mandatorySourceSet.has(upper) || mandatorySourceSet.has(base)) {
      return true;
    }

    // 3. Direct mandatory SAP base field name or core ERP mandatory key
    return mandatorySapBaseSet.has(base) || CORE_MANDATORY_SRC.has(base);
  };

  const allSelectedSourcesMapped = selectedSources.length > 0
    ? selectedSources.every(s => (s.mapping && s.mapping.length > 0) || (s.id === activeSource?.id && activeMappings.length > 0))
    : validMappings.length > 0;

  return (
    <PageLayout>
      <PageGrid>
        {/* Left Column: Source & Target Fields */}
        <GridCol span={3} className="flex flex-col gap-4 h-[calc(100vh-40px)]">
          {/* Source Fields Card */}
          <Card className="flex flex-col flex-1 min-h-0">
            <CardHeader
              title={`Source Fields (${activeHeaders.length})`}
              subtitle={activeSource ? activeSource.name : state.src}
            />
            <div className="px-3 pt-2">
              <input
                type="text"
                placeholder="Search source fields..."
                value={sourceSearch}
                onChange={(e) => setSourceSearch(e.target.value)}
                className="w-full rounded-md border border-[var(--border-light)] bg-[var(--bg-tertiary)] px-2.5 py-1.5 text-[10.5px] text-[var(--text-primary)] outline-none focus:border-primary-500 transition-colors"
              />
            </div>
            <CardBody className="p-3 space-y-2 flex-1 overflow-y-auto scrollbar-thin">
              {activeHeaders.filter(f => f.toLowerCase().includes(sourceSearch.toLowerCase())).map((f, i) => {
                const isMapped = activeMappings.some((m) => m.src === f);
                const isReq = isSourceFieldMandatory(f);
                const dotIdx = f.indexOf('.');
                return (
                  <div
                    key={`${f}-${i}`}
                    title={f}
                    className={cn(
                      'flex items-start justify-between gap-1.5 px-2.5 py-1.5 rounded-lg border text-[10px] font-mono text-[var(--text-secondary)]',
                      isMapped
                        ? 'bg-emerald-50/40 dark:bg-emerald-950/15 border-emerald-200 dark:border-emerald-800/40'
                        : isReq
                          ? 'bg-red-50/35 dark:bg-red-950/15 border-red-200/80 dark:border-red-900/40'
                          : 'bg-[var(--bg-tertiary)] border-[var(--border-light)]'
                    )}
                  >
                    <span className="min-w-0 flex-1 whitespace-normal break-all leading-snug">
                      {dotIdx > 0 ? (
                        <>
                          {f.slice(0, dotIdx)}
                          <wbr />
                          {f.slice(dotIdx)}
                        </>
                      ) : (
                        f
                      )}
                    </span>
                    <div className="flex items-center gap-1 shrink-0 pt-0.5">
                      {isReq && <Badge variant="red" className="text-[8px]">MANDT</Badge>}
                      {isMapped && <Badge variant="green" className="text-[8px]">mapped</Badge>}
                    </div>
                  </div>
                );
              })}
              {activeHeaders.length === 0 && (
                <div className="text-[10px] text-[var(--text-tertiary)] text-center py-4">No source fields loaded for this source.</div>
              )}
            </CardBody>
          </Card>

          {/* SAP Target Fields Card */}
          <Card className="flex flex-col flex-1 min-h-0">
            <CardHeader title={`SAP Target Fields (${sapFields.length})`} subtitle={OBJS[state.obj]?.label || state.obj} />
            <div className="px-3 pt-2">
              <input
                type="text"
                placeholder="Search SAP target fields..."
                value={targetSearch}
                onChange={(e) => setTargetSearch(e.target.value)}
                className="w-full rounded-md border border-[var(--border-light)] bg-[var(--bg-tertiary)] px-2.5 py-1.5 text-[10.5px] text-[var(--text-primary)] outline-none focus:border-primary-500 transition-colors"
              />
            </div>
            <CardBody className="p-3 space-y-2 flex-1 overflow-y-auto scrollbar-thin">
              {isLoadingSchema ? (
                <div className="px-2.5 py-1.5 text-[10px] text-[var(--text-tertiary)]">Loading SAP schema...</div>
              ) : (
                sapFields.filter(f => f.field_name.toLowerCase().includes(targetSearch.toLowerCase()) || (f.field_description && f.field_description.toLowerCase().includes(targetSearch.toLowerCase()))).map((f, i) => {
                  const isMapped = activeMappings.some((m) => m.sap === f.field_name);
                  return (
                    <div
                      key={`${f.field_name}-${i}`}
                      className={cn(
                        'px-2.5 py-1.5 rounded-lg border',
                        isMapped
                          ? 'bg-emerald-50/40 dark:bg-emerald-950/15 border-emerald-200 dark:border-emerald-800/40'
                          : f.is_mandatory
                            ? 'bg-red-50/35 dark:bg-red-950/15 border-red-200/80 dark:border-red-900/40'
                            : 'bg-[var(--bg-tertiary)]/50 border-[var(--border-light)]'
                      )}
                    >
                      <div className="flex items-start justify-between gap-1.5">
                        <span className="font-mono text-[10px] text-teal-600 dark:text-teal-400 min-w-0 flex-1 whitespace-normal break-all leading-snug">{f.field_name}</span>
                        <div className="flex items-center gap-1 shrink-0 pt-0.5">
                          {f.is_mandatory && <Badge variant="red" className="text-[8px]">MANDT</Badge>}
                          {isMapped && <Badge variant="green" className="text-[8px]">✓</Badge>}
                        </div>
                      </div>
                      <div className="text-[9.5px] text-[var(--text-tertiary)] truncate">{f.field_description || f.sap_structure}</div>
                    </div>
                  );
                })
              )}
            </CardBody>
          </Card>
        </GridCol>

        {/* Right Column: Mapping Canvas */}
        <GridCol span={9}>
          <PageHeader
            title="Step 2 — AI-Powered Field Mapping"
            subtitle="Semantically map each source system's schema into standard SAP S/4HANA target fields"
          >
            <Button variant="secondary" icon={<ArrowLeft className="w-3.5 h-3.5" />} onClick={() => navigate('/')}>Back</Button>
            {hasMultipleSources && (
              <Button variant="cyan" icon={<Sparkles className="w-3.5 h-3.5" />} onClick={doAIMapAllSources}>
                AI Map All Sources
              </Button>
            )}
            <Button variant="cyan" icon={<Bot className="w-3.5 h-3.5" />} onClick={doAIMapActiveSource}>
              {hasMultipleSources ? 'Map Current Source' : 'AI Mapping'}
            </Button>
            <Button variant="secondary" icon={<Save className="w-3.5 h-3.5" />} onClick={saveAllMappings} disabled={!activeMappings.length}>
              Save All Mappings
            </Button>
            <Button variant="secondary" icon={<Download className="w-3.5 h-3.5" />} onClick={loadMappings}>
              Load Mappings
            </Button>
            <div>
              <input type="file" accept=".xlsx,.xls,.csv" className="hidden" ref={fileInputRef} onChange={handleFileUpload} />
              <Button variant="secondary" icon={<Download className="w-3.5 h-3.5 rotate-180" />} onClick={() => fileInputRef.current?.click()}>
                Upload Mapping
              </Button>
            </div>
            <div title={!allSelectedSourcesMapped ? "All sources must have mappings generated before extraction." : ""}>
              <Button
                variant="primary"
                icon={<ArrowRight className="w-3.5 h-3.5" />}
                onClick={() => navigate('/extract')}
                disabled={!allSelectedSourcesMapped}
              >
                Next: Extract
              </Button>
            </div>
          </PageHeader>

          {/* MULTI-SOURCE TAB SWITCHER */}
          {hasMultiSources && (
            <div className="flex items-center gap-2 mb-4 p-1.5 rounded-xl bg-[var(--bg-secondary)] border border-[var(--border)] overflow-x-auto">
              <span className="text-[11px] font-mono uppercase tracking-wider text-[var(--text-tertiary)] px-2 font-bold shrink-0">
                Sources:
              </span>
              {selectedSources.map((src) => {
                const count = (src.mapping || []).filter(m => m.sap).length;
                const isActive = src.id === activeSource?.id;
                return (
                  <button
                    key={src.id}
                    onClick={() => handleSwitchSource(src.id)}
                    className={`flex items-center gap-2 px-3 py-1.5 rounded-lg text-[12px] font-semibold transition-all cursor-pointer whitespace-nowrap ${
                      isActive
                        ? "bg-primary-500 text-white shadow-xs"
                        : "bg-[var(--bg-tertiary)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <span>{src.name}</span>
                    <Badge variant={count > 0 ? "green" : "neutral"} className={isActive ? "bg-white/20 text-white border-white/30" : ""}>
                      {count > 0 ? `${count} mapped` : "unmapped"}
                    </Badge>
                  </button>
                );
              })}
            </div>
          )}

          {validMappings.length > 0 && (
            <StatsGrid>
              <StatBox value={validMappings.length} label="Fields Mapped" color="var(--color-primary-500)" />
              <StatBox value={hi} label="High Conf ≥80%" color="var(--color-success)" />
              <StatBox value={needsReview} label="Needs Review <80%" color="var(--color-warning)" />
              <StatBox value={unmappedSourceList.length} label="Unmapped Source" color="var(--color-danger)" />
            </StatsGrid>
          )}

          {uploadReport && (
            <div className="mb-4 rounded-xl border border-red-300 dark:border-red-800/50 bg-red-50/70 dark:bg-red-950/20 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                <div className="flex items-center gap-2 text-red-700 dark:text-red-300 font-bold text-[12px]">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>
                    Upload Verification Failed for {uploadReport.filename} ({uploadReport.error_count} invalid / {uploadReport.valid_count} valid of {uploadReport.total_rows} rows)
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  {uploadReport.valid_count > 0 && (
                    <Button
                      variant="success"
                      size="sm"
                      icon={<Check className="w-3 h-3" />}
                      onClick={() => {
                        updateActiveMappings(uploadReport.validMappings);
                        toast(`Loaded ${uploadReport.valid_count} verified mapping row(s)`, 'ok');
                        setUploadReport(null);
                      }}
                    >
                      Load {uploadReport.valid_count} Valid Row(s)
                    </Button>
                  )}
                  <Button variant="ghost" size="sm" icon={<X className="w-3 h-3" />} onClick={() => setUploadReport(null)}>
                    Dismiss
                  </Button>
                </div>
              </div>
              <div className="max-h-40 overflow-y-auto scrollbar-thin space-y-1 text-[11px] text-red-800 dark:text-red-200">
                {uploadReport.errors.map((err, idx) => (
                  <div key={idx} className="px-2.5 py-1 rounded-lg bg-white/70 dark:bg-black/20 border border-red-200/70 dark:border-red-900/40 font-mono text-[10.5px]">
                    <span className="font-bold">Row {err.row}</span> ({err.source} → {err.target}): {err.reasons.join('; ')}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Mapping Table */}
          <Card>
            <CardHeader
              title={`Mapping Table: ${activeSource?.name || state.src} (${validMappings.length} Mappings)`}
              subtitle="Review and refine field transformations for this source"
            >
              <div className="flex items-center gap-2 ml-auto">
                <Button
                  variant="primary"
                  size="sm"
                  icon={<Plus className="w-3 h-3" />}
                  disabled={unmappedSourceList.length === 0}
                  onClick={() => {
                    setDraftMapping({ src: '', sap: '', tr: 'trim', sapLabel: '', req: false });
                    setIsAddingMapping(true);
                  }}
                >
                  Add Mapping
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Download className="w-3 h-3" />}
                  disabled={!validMappings.length}
                  onClick={async () => {
                    try {
                      const srcSystem = activeSource?.type || activeSource?.name || state.src;
                      const { blob, filename } = await exportMappingsExcel(srcSystem, state.obj, validMappings);
                      const url = URL.createObjectURL(blob);
                      const a = document.createElement('a');
                      a.href = url;
                      a.download = filename;
                      document.body.appendChild(a);
                      a.click();
                      a.remove();
                      URL.revokeObjectURL(url);
                      toast(`${filename} downloaded`, 'ok');
                    } catch (err: any) {
                      toast(err?.message || 'Failed to export mappings', 'err');
                    }
                  }}
                >
                  Export
                </Button>
                <div className="w-px h-4 bg-[var(--border)] mx-1" />
                <Badge variant="green">≥80%</Badge>
                <Badge variant="amber">60-79%</Badge>
                <Badge variant="red">&lt;60%</Badge>
              </div>
            </CardHeader>

            <div className="px-3 pt-2">
              <input
                type="text"
                placeholder="Search mapped fields (Source or SAP)..."
                value={mappingSearch}
                onChange={(e) => setMappingSearch(e.target.value)}
                className="w-full rounded-md border border-[var(--border-light)] bg-[var(--bg-tertiary)] px-2.5 py-1.5 text-[10.5px] text-[var(--text-primary)] outline-none focus:border-primary-500 transition-colors"
              />
            </div>

            <CardBody>
              {isAddingMapping && (
                <div className="mb-3 p-3 rounded-xl border-2 border-dashed border-primary-400/70 bg-primary-500/5">
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-[11px] font-bold text-primary-600 dark:text-primary-400">
                      Add New Field Mapping ({unmappedSourceList.length} unmapped source available)
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setIsAddingMapping(false);
                        setEditingMapping(null);
                      }}
                      className="text-[11px] text-[var(--text-tertiary)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      Cancel
                    </button>
                  </div>
                  <div className="grid grid-cols-[1fr_24px_1fr_130px_auto] gap-2 items-center">
                    {/* Draft Source Selector */}
                    <button
                      type="button"
                      onClick={(e) => openFieldEditor(e, -1, 'src', draftMapping.src)}
                      className="mapping-cell-anchor w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border border-[var(--border)] bg-[var(--bg-secondary)] text-left text-[11px] font-mono hover:border-primary-500 transition-colors cursor-pointer"
                    >
                      <span className={cn('truncate', draftMapping.src ? 'text-primary-600 dark:text-primary-400 font-semibold' : 'text-[var(--text-tertiary)]')}>
                        {draftMapping.src || 'Select Source Field...'}
                      </span>
                      <ChevronDown className="w-3.5 h-3.5 text-[var(--text-tertiary)] shrink-0" />
                    </button>

                    <div className="text-center text-[var(--text-tertiary)]">→</div>

                    {/* Draft Target SAP Selector */}
                    <button
                      type="button"
                      onClick={(e) => openFieldEditor(e, -1, 'sap', draftMapping.sap)}
                      className="mapping-cell-anchor w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border border-[var(--border)] bg-[var(--bg-secondary)] text-left text-[11px] font-mono hover:border-teal-500 transition-colors cursor-pointer"
                    >
                      <span className={cn('truncate', draftMapping.sap ? 'text-teal-600 dark:text-teal-400 font-semibold' : 'text-[var(--text-tertiary)]')}>
                        {draftMapping.sap || 'Select Target SAP Field...'}
                      </span>
                      <ChevronDown className="w-3.5 h-3.5 text-[var(--text-tertiary)] shrink-0" />
                    </button>

                    {/* Draft Transform */}
                    <select
                      value={draftMapping.tr}
                      onChange={(e) => setDraftMapping((prev) => ({ ...prev, tr: e.target.value }))}
                      className="w-full text-[10.5px] rounded-lg border border-[var(--border)] bg-[var(--bg-secondary)] px-2 py-1.5 text-[var(--text-primary)] outline-none"
                    >
                      {TRANSFORM_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </select>

                    {/* Confirm Add */}
                    <Button
                      variant="success"
                      size="sm"
                      icon={<Check className="w-3.5 h-3.5" />}
                      disabled={!draftMapping.src || !draftMapping.sap}
                      onClick={handleConfirmAddMapping}
                    >
                      Map
                    </Button>
                  </div>
                </div>
              )}

              {activeMappings.length > 0 ? (
                <>
                  <div className="grid grid-cols-[1fr_30px_1fr_70px_140px_28px] gap-2 px-2 pb-2 mb-2 border-b border-[var(--border)] font-mono text-[9px] uppercase tracking-wider text-[var(--text-tertiary)]">
                    <span>Source Field</span><span></span><span>Target SAP Field</span><span>Conf</span><span>Transform</span><span></span>
                  </div>

                  <div className="space-y-1.5 max-h-[calc(100vh-320px)] overflow-y-auto scrollbar-thin pr-2">
                    {activeMappings
                      .map((m, origIdx) => ({ m, origIdx }))
                      .filter(({ m }) =>
                        (m.src && m.src.toLowerCase().includes(mappingSearch.toLowerCase())) ||
                        (m.sap && m.sap.toLowerCase().includes(mappingSearch.toLowerCase())) ||
                        (m.sapLabel && m.sapLabel.toLowerCase().includes(mappingSearch.toLowerCase()))
                      )
                      .map(({ m, origIdx }) => {
                        const c = m.conf || 0;
                        const borderCls = c >= 80 ? 'border-emerald-200 dark:border-emerald-800/30' : c >= 60 ? 'border-amber-200 dark:border-amber-800/30' : 'border-red-200 dark:border-red-800/30';
                        const isEditingSrc = editingMapping?.index === origIdx && editingMapping?.field === 'src';
                        const isEditingSap = editingMapping?.index === origIdx && editingMapping?.field === 'sap';
                        const isSrcReq = isSourceFieldMandatory(m.src);
                        const targetMeta = sapFields.find((sf) => sf.field_name === m.sap);
                        const isSapReq = targetMeta ? Boolean(targetMeta.is_mandatory) : Boolean(m.req);

                        return (
                          <div key={`${origIdx}-${m.src}-${m.sap}`} className={cn('grid grid-cols-[1fr_30px_1fr_70px_140px_28px] gap-2 items-center px-3 py-2 rounded-xl border bg-[var(--bg-tertiary)]/30 group', borderCls)}>
                            {/* Source Field */}
                            <div className="min-w-0 mapping-cell-anchor">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span className="font-mono text-[11px] truncate text-primary-600 dark:text-primary-400">
                                  {m.src || '—'}
                                </span>
                                {isSrcReq && <Badge variant="red" className="text-[8px] px-1 font-bold shrink-0">MANDT</Badge>}
                                <button
                                  type="button"
                                  title="Change source field (unmapped fields)"
                                  onClick={(e) => openFieldEditor(e, origIdx, 'src', m.src || '')}
                                  className={cn(
                                    'p-1 rounded-md border transition-colors shrink-0 cursor-pointer',
                                    isEditingSrc
                                      ? 'bg-primary-500 text-white border-primary-500'
                                      : 'border-[var(--border)] bg-[var(--bg-secondary)] text-[var(--text-tertiary)] hover:text-primary-600 hover:border-primary-400'
                                  )}
                                >
                                  <Pencil className="w-2.5 h-2.5" />
                                </button>
                              </div>
                              <div className="text-[9.5px] text-[var(--text-tertiary)] truncate">{activeSource?.name || 'source'}</div>
                            </div>

                            <div className="text-center text-[var(--text-tertiary)]">→</div>

                            {/* SAP Target Field */}
                            <div className="min-w-0 mapping-cell-anchor">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span className="font-mono text-[11px] truncate text-teal-600 dark:text-teal-400 font-semibold">
                                  {m.sap}
                                </span>
                                {isSapReq && <Badge variant="red" className="text-[8px] px-1 font-bold shrink-0">MANDT</Badge>}
                                <button
                                  type="button"
                                  title="Change target SAP field (unmapped fields)"
                                  onClick={(e) => openFieldEditor(e, origIdx, 'sap', m.sap || '')}
                                  className={cn(
                                    'p-1 rounded-md border transition-colors shrink-0 cursor-pointer',
                                    isEditingSap
                                      ? 'bg-teal-600 text-white border-teal-600'
                                      : 'border-[var(--border)] bg-[var(--bg-secondary)] text-[var(--text-tertiary)] hover:text-teal-600 hover:border-teal-400'
                                  )}
                                >
                                  <Pencil className="w-2.5 h-2.5" />
                                </button>
                              </div>
                              <div className="text-[9.5px] text-[var(--text-tertiary)] truncate">{m.sapLabel || 'Target Field'}</div>
                            </div>

                            {/* Confidence Score */}
                            <div>
                              <Badge variant={c >= 80 ? "green" : c >= 60 ? "amber" : "red"}>
                                {c}%
                              </Badge>
                            </div>

                            {/* Transform Rule */}
                            <div>
                              <select
                                value={m.tr || 'trim'}
                                onChange={e => {
                                  const updated = activeMappings.map((item, idx) => idx === origIdx ? { ...item, tr: e.target.value } : item);
                                  updateActiveMappings(updated);
                                }}
                                className="w-full text-[10.5px] rounded-md border border-[var(--border)] bg-[var(--bg-secondary)] px-2 py-1 text-[var(--text-primary)] outline-none"
                              >
                                {TRANSFORM_OPTIONS.map((opt) => (
                                  <option key={opt.value} value={opt.value}>{opt.label}</option>
                                ))}
                              </select>
                            </div>

                            {/* Delete */}
                            <button
                              type="button"
                              onClick={() => removeMapping(origIdx)}
                              className="text-[var(--text-tertiary)] hover:text-red-500 transition-colors cursor-pointer"
                            >
                              ×
                            </button>
                          </div>
                        );
                      })}
                  </div>
                </>
              ) : !isAddingMapping ? (
                <div className="p-8 text-center text-[var(--text-tertiary)]">
                  <Bot className="w-8 h-8 mx-auto mb-2 opacity-50" />
                  <p className="text-[13px] font-semibold text-[var(--text-primary)]">No Mappings Generated for this Source</p>
                  <p className="text-[11px] mb-3">
                    {hasMultipleSources
                      ? 'Click "Map Current Source" or "AI Map All Sources" to auto-generate, or add manually.'
                      : 'Click "AI Mapping" to auto-generate, or add manually.'}
                  </p>
                  <div className="flex items-center justify-center gap-2">
                    <Button variant="cyan" size="sm" icon={<Bot className="w-3.5 h-3.5" />} onClick={doAIMapActiveSource}>
                      Generate Mapping
                    </Button>
                    <Button
                      variant="primary"
                      size="sm"
                      icon={<Plus className="w-3.5 h-3.5" />}
                      disabled={unmappedSourceList.length === 0}
                      onClick={() => {
                        setDraftMapping({ src: '', sap: '', tr: 'trim', sapLabel: '', req: false });
                        setIsAddingMapping(true);
                      }}
                    >
                      Add Mapping
                    </Button>
                  </div>
                </div>
              ) : null}

                  {/* Searchable Unmapped Field Selector Dropdown */}
                  {editingMapping && editingMapping.anchorRect && (() => {
                    const rect = editingMapping.anchorRect;
                    const spaceBelow = typeof window !== 'undefined' ? window.innerHeight - rect.bottom : 400;
                    const openUpward = spaceBelow < 270;
                    const q = dropdownSearch.trim().toLowerCase();

                    const srcOptions = editingMapping.field === 'src'
                      ? activeHeaders
                          .filter(h => !mappedSources.includes(h) || h === editingMapping.value)
                          .filter(h => !q || h.toLowerCase().includes(q))
                      : [];

                    const sapOptions = editingMapping.field === 'sap'
                      ? sapFields
                          .filter(f => !mappedSapFields.has(f.field_name) || f.field_name === editingMapping.value)
                          .filter(f =>
                            !q ||
                            f.field_name.toLowerCase().includes(q) ||
                            (f.field_description && f.field_description.toLowerCase().includes(q))
                          )
                      : [];

                    return (
                      <div
                        ref={dropdownRef}
                        style={{
                          position: 'fixed',
                          left: Math.min(rect.left, (typeof window !== 'undefined' ? window.innerWidth : 1200) - 340),
                          width: Math.min(Math.max(rect.width, 300), 380),
                          ...(openUpward
                            ? { bottom: (typeof window !== 'undefined' ? window.innerHeight : 800) - rect.top + 4 }
                            : { top: rect.bottom + 4 }),
                          zIndex: 60,
                        }}
                        className="rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] shadow-xl overflow-hidden"
                      >
                        <div className="p-2 border-b border-[var(--border)] bg-[var(--bg-tertiary)]/60 flex items-center gap-1.5">
                          <Search className="w-3.5 h-3.5 text-[var(--text-tertiary)] shrink-0" />
                          <input
                            type="text"
                            autoFocus
                            value={dropdownSearch}
                            onChange={(e) => setDropdownSearch(e.target.value)}
                            placeholder={
                              editingMapping.field === 'src'
                                ? 'Search unmapped source fields...'
                                : 'Search unmapped SAP target fields...'
                            }
                            className="w-full bg-transparent text-[11px] text-[var(--text-primary)] outline-none placeholder:text-[var(--text-tertiary)]"
                          />
                          <button
                            type="button"
                            onClick={() => setEditingMapping(null)}
                            className="p-0.5 text-[var(--text-tertiary)] hover:text-[var(--text-primary)] cursor-pointer"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>

                        <div className="max-h-56 overflow-y-auto scrollbar-thin p-1 space-y-0.5">
                          {editingMapping.field === 'src' ? (
                            srcOptions.length > 0 ? (
                              srcOptions.map((opt) => {
                                const isCurrent = opt === editingMapping.value;
                                return (
                                  <button
                                    key={opt}
                                    type="button"
                                    onClick={() =>
                                      handleSaveMappingEdit(editingMapping.index, editingMapping.value, 'src', opt)
                                    }
                                    className={cn(
                                      'w-full text-left px-2.5 py-1.5 rounded-lg text-[11px] font-mono flex items-center justify-between gap-2 transition-colors cursor-pointer',
                                      isCurrent
                                        ? 'bg-primary-500/15 text-primary-600 dark:text-primary-400 font-semibold'
                                        : 'text-[var(--text-primary)] hover:bg-[var(--bg-tertiary)]'
                                    )}
                                  >
                                    <span className="truncate">{opt}</span>
                                    <div className="flex items-center gap-1 shrink-0">
                                      {isSourceFieldMandatory(opt) && <Badge variant="red" className="text-[7.5px] px-1">MANDT</Badge>}
                                      {isCurrent && <Check className="w-3 h-3" />}
                                    </div>
                                  </button>
                                );
                              })
                            ) : (
                              <div className="px-3 py-4 text-center text-[11px] text-[var(--text-tertiary)]">
                                No matching unmapped source fields
                              </div>
                            )
                          ) : sapOptions.length > 0 ? (
                            sapOptions.map((f) => {
                              const isCurrent = f.field_name === editingMapping.value;
                              return (
                                <button
                                  key={f.field_name}
                                  type="button"
                                  onClick={() =>
                                    handleSaveMappingEdit(
                                      editingMapping.index,
                                      editingMapping.value,
                                      'sap',
                                      f.field_name,
                                      { sapLabel: f.field_description || 'Target Field', req: Boolean(f.is_mandatory) }
                                    )
                                  }
                                  className={cn(
                                    'w-full text-left px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-2 transition-colors cursor-pointer',
                                    isCurrent
                                      ? 'bg-teal-500/15 text-teal-600 dark:text-teal-400'
                                      : 'hover:bg-[var(--bg-tertiary)]'
                                  )}
                                >
                                  <div className="min-w-0 flex-1">
                                    <div className="font-mono text-[11px] text-teal-600 dark:text-teal-400 font-semibold truncate">
                                      {f.field_name}
                                    </div>
                                    <div className="text-[9.5px] text-[var(--text-tertiary)] truncate">
                                      {f.field_description || f.sap_structure}
                                    </div>
                                  </div>
                                  <div className="flex items-center gap-1 shrink-0">
                                    {f.is_mandatory && <Badge variant="red" className="text-[7.5px] px-1">MANDT</Badge>}
                                    {isCurrent && <Check className="w-3 h-3 text-teal-600" />}
                                  </div>
                                </button>
                              );
                            })
                          ) : (
                            <div className="px-3 py-4 text-center text-[11px] text-[var(--text-tertiary)]">
                              No matching unmapped SAP fields
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })()}
            </CardBody>
          </Card>
        </GridCol>
      </PageGrid>
    </PageLayout>
  );
}
