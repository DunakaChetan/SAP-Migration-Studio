import React, { useState, useMemo, useRef, useEffect, useCallback } from 'react';
import { Search, ChevronDown, ChevronUp, Check, X, Layers, CheckCheck, Key, Plus, SlidersHorizontal, AlertCircle } from 'lucide-react';

/* ─── Main Primary Key Column Detection ─── */
const MAIN_KEY_PATTERNS = [
  'KUNNR', 'LIFNR', 'MATNR', 'BPEXT', 'BP_EXT', 'PARTNER', 'BU_PARTNER',
  'CUSTOMER_NUMBER', 'VENDOR_NUMBER', 'MATERIAL_NUMBER', 'PARTY_NUMBER', 'ACCOUNT_NUMBER',
  'BP_NUMBER', 'BUSINESS_PARTNER', 'CUSTOMER_ID', 'VENDOR_ID', 'MATERIAL_ID',
  'PARTY_ID', 'ACCOUNT_ID', 'CUSTOMERNO', 'CUST_ID', 'CUST_NO'
];

export function isKeyColumn(colName: string): boolean {
  if (!colName) return false;
  const upper = colName.toUpperCase().replace(/[.\s]/g, '_');
  const shortUpper = upper.split('_').pop() || upper;

  if (MAIN_KEY_PATTERNS.some(k => upper === k || upper.endsWith(`_${k}`) || shortUpper === k)) return true;
  if (upper === 'ID' || shortUpper === 'ID' || upper === 'KUNNR' || upper === 'LIFNR' || upper === 'MATNR') return true;
  if (upper.endsWith('_ID') && !['COUNTRY_ID', 'STATE_ID', 'TAX_ID', 'LANGUAGE_ID', 'BANK_ID', 'REGION_ID'].some(ign => upper.includes(ign))) return true;
  return false;
}

export function detectKeyColumns(columns: string[]): string[] {
  const detected = columns.filter(isKeyColumn);
  return detected.length > 0 ? detected : (columns.length > 0 ? [columns[0]] : []);
}

const OBJECT_PRIMARY_KEY_ORDER: Record<string, string[]> = {
  CUSTOMER: ['KUNNR', 'BPEXT', 'CUSTOMER_NUMBER', 'CUSTOMER_ID', 'PARTY_NUMBER', 'ACCOUNT_NUMBER', 'PARTNER'],
  VENDOR: ['LIFNR', 'BPEXT', 'VENDOR_NUMBER', 'VENDOR_ID', 'SUPPLIER_NUMBER', 'SUPPLIER_ID', 'PARTY_NUMBER', 'PARTNER'],
  MATERIAL: ['MATNR', 'MATERIAL_NUMBER', 'MATERIAL_ID', 'PART_NUMBER'],
};

/**
 * Extract the primary business key field and value from a row without falling back to row index.
 */
export function extractRowPrimaryKey(
  row?: Record<string, any> | null,
  targetObject?: string
): { pkField: string; pkValue: string } {
  if (!row || typeof row !== 'object') return { pkField: '', pkValue: '' };
  const obj = (targetObject || '').toUpperCase();
  const objKey = obj.includes('VENDOR') || obj.includes('SUPPLIER')
    ? 'VENDOR'
    : obj.includes('MATERIAL')
      ? 'MATERIAL'
      : obj.includes('CUSTOMER')
        ? 'CUSTOMER'
        : '';

  const candidates = [...(OBJECT_PRIMARY_KEY_ORDER[objKey] || []), ...MAIN_KEY_PATTERNS, 'ID'];
  const rowKeys = Object.keys(row).filter((k) => !k.startsWith('_'));

  for (const cand of candidates) {
    const matchKey = rowKeys.find((k) => {
      const clean = k.replace(/^\[\d+\]\s*/, '').trim().toUpperCase();
      const short = clean.split('.').pop() || clean;
      return clean === cand || short === cand;
    });
    if (matchKey) {
      const v = row[matchKey];
      if (v !== undefined && v !== null) {
        const s = String(v).trim();
        if (s && s.toLowerCase() !== 'nan' && s.toLowerCase() !== 'none') {
          return { pkField: matchKey.split('.').pop()?.trim() || matchKey, pkValue: s };
        }
      }
    }
  }

  for (const k of detectKeyColumns(rowKeys)) {
    const v = row[k];
    if (v !== undefined && v !== null && String(v).trim()) {
      return { pkField: k.split('.').pop()?.trim() || k, pkValue: String(v).trim() };
    }
  }

  return { pkField: '', pkValue: '' };
}

/**
 * Resolve a displayable business key for an audit/fix/warning entry using item.primary_key first,
 * falling back to looking up the row inside preview/state rows.
 */
export function resolveItemKey(
  item: { primary_key?: string; pk?: string; pk_field?: string; row?: number; row_number?: number; idx?: number } | null | undefined,
  rows?: Record<string, any>[],
  targetObject?: string
): { pkField: string; pkValue: string } {
  if (item?.primary_key && String(item.primary_key).trim()) {
    return { pkField: item.pk_field || 'Key', pkValue: String(item.primary_key).trim() };
  }
  if (item?.pk && String(item.pk).trim()) {
    const raw = String(item.pk).trim();
    const sepIdx = raw.includes('=') ? raw.indexOf('=') : raw.indexOf(':');
    if (sepIdx > 0) {
      return { pkField: raw.slice(0, sepIdx).trim(), pkValue: raw.slice(sepIdx + 1).trim() };
    }
    return { pkField: item.pk_field || 'Key', pkValue: raw };
  }
  if (rows && rows.length > 0 && item) {
    const rowIdx = typeof item.idx === 'number'
      ? item.idx
      : (typeof item.row === 'number' && item.row >= 1 ? item.row - 1 : (typeof item.row_number === 'number' && item.row_number >= 1 ? item.row_number - 1 : -1));
    if (rowIdx >= 0 && rowIdx < rows.length) {
      return extractRowPrimaryKey(rows[rowIdx], targetObject);
    }
  }
  return { pkField: '', pkValue: '' };
}

/* ─── Types ─── */
export interface TableInfo {
  table_name: string;
  columns: string[];
  row_count?: number;
}

/**
 * Pick the single highest-priority business key column from `columns` to use as the default search field.
 */
export function detectPrimarySearchKey(columns: string[], targetObject?: string): string {
  if (!columns || columns.length === 0) return '';
  const obj = (targetObject || '').toUpperCase();
  const objKey = obj.includes('VENDOR') || obj.includes('SUPPLIER')
    ? 'VENDOR'
    : obj.includes('MATERIAL') || obj.includes('PRODUCT')
      ? 'MATERIAL'
      : obj.includes('CUSTOMER')
        ? 'CUSTOMER'
        : '';

  const priorityOrder = [
    ...(OBJECT_PRIMARY_KEY_ORDER[objKey] || []),
    ...MAIN_KEY_PATTERNS,
    'PRIMARY KEY',
    'PRIMARY_KEY',
    'ID',
  ];

  for (const cand of priorityOrder) {
    const match = columns.find((col) => {
      const clean = col.replace(/^\[\d+\]\s*/, '').trim().toUpperCase();
      const base = clean.split('.').pop()?.trim() || clean;
      return clean === cand || base === cand;
    });
    if (match) return match;
  }

  const keyMatches = columns.filter(isKeyColumn);
  return keyMatches.length > 0 ? keyMatches[0] : columns[0];
}

/**
 * Manages user-selected search fields for any data table, defaulting strictly to the primary key field.
 */
export function useTableSearchFields(availableFields: string[], targetObject?: string) {
  const fieldsSig = availableFields.join('|');
  const defaultKey = useMemo(
    () => detectPrimarySearchKey(availableFields, targetObject),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fieldsSig, targetObject]
  );

  const [selectedSearchFields, setSelectedSearchFieldsState] = useState<string[]>(() =>
    defaultKey ? [defaultKey] : []
  );
  const customizedRef = useRef(false);

  useEffect(() => {
    if (availableFields.length === 0) {
      setSelectedSearchFieldsState([]);
      return;
    }
    if (!customizedRef.current) {
      setSelectedSearchFieldsState(defaultKey ? [defaultKey] : []);
      return;
    }
    setSelectedSearchFieldsState((prev) => {
      const valid = prev.filter((f) => availableFields.includes(f));
      if (valid.length === 0 && prev.length > 0) {
        // Switched to an incompatible table/stage schema; reset cleanly to its primary key
        customizedRef.current = false;
        return defaultKey ? [defaultKey] : [];
      }
      return valid;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fieldsSig, defaultKey]);

  const setSelectedSearchFields = useCallback((next: string[]) => {
    customizedRef.current = true;
    setSelectedSearchFieldsState(next);
  }, []);

  const resetToKeyField = useCallback(() => {
    customizedRef.current = false;
    setSelectedSearchFieldsState(defaultKey ? [defaultKey] : []);
  }, [defaultKey]);

  return {
    selectedSearchFields,
    setSelectedSearchFields,
    resetToKeyField,
    defaultKeyField: defaultKey,
  };
}

export interface TableFilterToolbarProps {
  tables: TableInfo[];
  selectedTables: Set<string>;
  onSelectedTablesChange: (selected: Set<string>) => void;
  keyFilterValue: string;
  onKeyFilterChange: (value: string) => void;
  /** Key columns across all tables */
  keyColumns?: string[];
  /** All field names available to search inside the Search Fields selector popup */
  availableFields?: string[];
  /** Currently selected fields to search */
  selectedSearchFields?: string[];
  onSelectedSearchFieldsChange?: (fields: string[]) => void;
  targetObject?: string;
  accentColor?: 'indigo' | 'purple' | 'violet' | 'teal' | 'cyan';
}

/* ─── Fast Field-Scoped Multi-Value Search Engine ─── */
export function filterRowsByKey(
  rows: Record<string, any>[],
  keyFilterValue: string,
  searchColumns?: string[],
  mappings: any[] = []
): Record<string, any>[] {
  if (!keyFilterValue || !keyFilterValue.trim()) return rows;

  const tokens = keyFilterValue
    .trim()
    .toLowerCase()
    .split(/[\s,;]+/)
    .filter(Boolean);

  if (tokens.length === 0) return rows;

  // Explicit empty selection (user clicked Unselect All) -> match zero rows
  if (searchColumns !== undefined && (searchColumns.length === 0 || searchColumns[0] === '__NONE__')) {
    return [];
  }

  // Pre-resolve selected search field names ONCE against actual keys in `rows`
  const sampleKeys: string[] = [];
  const sampleKeySet = new Set<string>();
  const scanLimit = Math.min(rows.length, 20);
  for (let i = 0; i < scanLimit; i++) {
    const r = rows[i];
    if (!r) continue;
    for (const k of Object.keys(r)) {
      if (!k.startsWith('_') && !sampleKeySet.has(k)) {
        sampleKeySet.add(k);
        sampleKeys.push(k);
      }
    }
  }
  if (sampleKeys.length === 0) return [];

  const lowerToKey = new Map<string, string>();
  const baseToKeys = new Map<string, string[]>();
  for (const k of sampleKeys) {
    lowerToKey.set(k.toLowerCase(), k);
    const clean = k.replace(/^\[\d+\]\s*/, '').trim();
    const base = (clean.split('.').pop() || clean).toLowerCase();
    const prev = baseToKeys.get(base) || [];
    prev.push(k);
    baseToKeys.set(base, prev);
  }

  let resolvedCols: string[] = [];
  if (searchColumns === undefined) {
    const detected = detectKeyColumns(sampleKeys);
    resolvedCols = detected.length > 0 ? detected : sampleKeys;
  } else {
    const seenRes = new Set<string>();
    const addCol = (col: string) => {
      if (!seenRes.has(col)) {
        seenRes.add(col);
        resolvedCols.push(col);
      }
    };

    for (const req of searchColumns) {
      if (!req || req === '__NONE__') continue;
      if (sampleKeySet.has(req)) {
        addCol(req);
        continue;
      }
      const reqClean = req.replace(/^\[\d+\]\s*/, '').trim();
      const reqLow = reqClean.toLowerCase();
      if (lowerToKey.has(reqLow)) {
        addCol(lowerToKey.get(reqLow)!);
        continue;
      }
      const reqBase = (reqClean.split('.').pop() || reqClean).toLowerCase();
      if (baseToKeys.has(reqBase)) {
        baseToKeys.get(reqBase)!.forEach(addCol);
        continue;
      }
      // Check SAP <-> Source mappings if provided
      for (const m of mappings || []) {
        const mSrc = String(m?.src || '').replace(/^\[\d+\]\s*/, '').trim().toLowerCase();
        const mSap = String(m?.sap || '').replace(/^\[\d+\]\s*/, '').trim().toLowerCase();
        const mSrcBase = mSrc.split('.').pop() || mSrc;
        const mSapBase = mSap.split('.').pop() || mSap;
        if (reqLow === mSrc || reqBase === mSrcBase) {
          if (lowerToKey.has(mSap)) addCol(lowerToKey.get(mSap)!);
          if (baseToKeys.has(mSapBase)) baseToKeys.get(mSapBase)!.forEach(addCol);
        } else if (reqLow === mSap || reqBase === mSapBase) {
          if (lowerToKey.has(mSrc)) addCol(lowerToKey.get(mSrc)!);
          if (baseToKeys.has(mSrcBase)) baseToKeys.get(mSrcBase)!.forEach(addCol);
        }
      }
      // Check standard SAP / ERP semantic synonyms
      const syns = FIELD_SYNONYMS[reqLow] || FIELD_SYNONYMS[reqBase] || [];
      for (const syn of syns) {
        const synBase = (syn.split('.').pop() || syn).toLowerCase();
        if (lowerToKey.has(syn.toLowerCase())) addCol(lowerToKey.get(syn.toLowerCase())!);
        if (baseToKeys.has(synBase)) baseToKeys.get(synBase)!.forEach(addCol);
      }
    }
  }

  if (resolvedCols.length === 0) return [];

  if (tokens.length > 25) {
    const tokenSet = new Set(tokens);
    const unpaddedSet = new Set(tokens.filter((t) => /^\d+$/.test(t)).map((t) => t.replace(/^0+/, '') || '0'));
    return rows.filter((row) => {
      for (let c = 0; c < resolvedCols.length; c++) {
        const rawVal = row[resolvedCols[c]];
        if (rawVal === null || rawVal === undefined) continue;
        const sval = String(rawVal).trim().toLowerCase();
        if (!sval) continue;
        if (tokenSet.has(sval)) return true;
        if (unpaddedSet.size > 0 && /^\d+$/.test(sval) && unpaddedSet.has(sval.replace(/^0+/, '') || '0')) {
          return true;
        }
      }
      return false;
    });
  }

  return rows.filter((row) => {
    for (let c = 0; c < resolvedCols.length; c++) {
      const rawVal = row[resolvedCols[c]];
      if (rawVal === null || rawVal === undefined) continue;
      const sval = String(rawVal).toLowerCase();
      if (!sval) continue;
      for (let t = 0; t < tokens.length; t++) {
        if (sval.includes(tokens[t])) return true;
      }
    }
    return false;
  });
}

/**
 * For a given table definition t (from extractedTables), and data rows (from extract, harmonize, or cleanse),
 * resolve the columns to display and map the row data so every column value is correctly populated.
 */
// Standard SAP <-> ERP / Source field synonyms
const FIELD_SYNONYMS: Record<string, string[]> = {
  city: ['city', 'city1', 'city2', 'home_city', 'ort01', 'town', 'municipality', 'billing_city', 'shipping_city', 'city_name'],
  city1: ['city1', 'city', 'city2', 'home_city', 'ort01'],
  city2: ['city2', 'city', 'city1', 'home_city', 'ort01'],
  home_city: ['home_city', 'city', 'city1', 'city2', 'ort01'],
  ort01: ['ort01', 'city', 'city1', 'city2', 'home_city'],
  state: ['state', 'region', 'regio', 'uf', 'province', 'district', 'state_province', 'billing_state', 'stat'],
  region: ['region', 'state', 'regio', 'uf', 'province', 'district', 'stat'],
  regio: ['regio', 'region', 'state', 'uf', 'province', 'stat'],
  uf: ['uf', 'state', 'region', 'regio', 'stat'],
  stat: ['stat', 'state', 'regio', 'region', 'uf', 'province'],
  post_code1: ['post_code1', 'postal_code', 'postalcode', 'pstlz', 'zip', 'zip_code', 'zipcode', 'post_code', 'pstc', 'post_code2', 'post_code3'],
  postal_code: ['postal_code', 'post_code1', 'postalcode', 'pstlz', 'zip', 'zip_code', 'zipcode', 'post_code', 'pstc'],
  pstlz: ['pstlz', 'postal_code', 'post_code1', 'zip', 'zip_code', 'pstc'],
  pstc: ['pstc', 'pstlz', 'postal_code', 'post_code1', 'zip', 'zip_code'],
  country: ['country', 'land1', 'country_code', 'ctry', 'tccom100.ctry', 'tccom130.ctry', 'nation', 'nationality', 'billing_country', 'ship_country'],
  land1: ['land1', 'country', 'country_code', 'ctry', 'tccom100.ctry', 'tccom130.ctry'],
  ctry: ['ctry', 'country', 'land1', 'country_code', 'tccom100.ctry', 'tccom130.ctry'],
  'tccom100.ctry': ['tccom100.ctry', 'land1', 'country', 'ctry'],
  'tccom130.ctry': ['tccom130.ctry', 'land1', 'country', 'ctry'],
  street: ['street', 'stras', 'address1', 'street_address', 'addr1', 'address_line1', 'street1', 'address', 'add1', 'add2', 'cadr'],
  stras: ['stras', 'street', 'address1', 'street_address', 'addr1', 'add1', 'cadr'],
  address1: ['address1', 'street', 'stras', 'street_address', 'addr1', 'add1', 'cadr'],
  add1: ['add1', 'address1', 'street', 'stras', 'addr1', 'cadr'],
  add2: ['add2', 'address2', 'addr2'],
  cadr: ['cadr', 'add1', 'address1', 'street', 'stras'],
  kunnr: ['kunnr', 'bpext', 'customer_number', 'account_number', 'party_number', 'bpid', 'cuno', 'customer_no', 'partner', 'id', 'customer'],
  bpext: ['bpext', 'kunnr', 'account_number', 'customer_number', 'party_number', 'bpid', 'cuno', 'partner'],
  party_number: ['party_number', 'kunnr', 'bpid', 'account_number', 'customer_number', 'cuno', 'id', 'bpext', 'partner'],
  bpid: ['bpid', 'kunnr', 'party_number', 'account_number', 'customer_number', 'cuno', 'id', 'bpext', 'partner'],
  account_number: ['account_number', 'party_number', 'kunnr', 'bpid', 'customer_number', 'cuno', 'id', 'bpext'],
  customer_number: ['customer_number', 'party_number', 'kunnr', 'bpid', 'account_number', 'cuno', 'id', 'bpext'],
  cuno: ['cuno', 'bpid', 'kunnr', 'party_number', 'customer_number'],
  nameorg1: ['nameorg1', 'name1', 'party_name', 'organization_name', 'name', 'company_name', 'customer_name', 'nama', 'namn'],
  name1: ['name1', 'nameorg1', 'party_name', 'organization_name', 'name', 'company_name', 'nama', 'namn'],
  party_name: ['party_name', 'nameorg1', 'name1', 'company_name', 'name', 'nama', 'namn'],
  nama: ['nama', 'name1', 'party_name', 'nameorg1', 'name', 'namn', 'company_name'],
  namn: ['namn', 'nama', 'name1', 'party_name', 'name'],
  sort: ['sort', 'sortl', 'search_term', 'party_name', 'name1'],
  sortl: ['sortl', 'sort', 'search_term', 'party_name', 'name1'],
  natpers: ['natpers', 'party_type', 'person_type', 'business_type'],
  party_type: ['party_type', 'natpers', 'person_type', 'business_type'],
  smtp_addr: ['smtp_addr', 'email', 'email_address', 'mail', 'contact_email', 'tccom100.email', 'tccom140.email'],
  email: ['email', 'smtp_addr', 'email_address', 'mail', 'tccom100.email', 'tccom140.email'],
  'tccom100.email': ['tccom100.email', 'email', 'smtp_addr', 'email_address'],
  'tccom140.email': ['tccom140.email', 'email', 'smtp_addr', 'email_address'],
  telnr_long: ['telnr_long', 'phone', 'phone_number', 'telf1', 'telephone', 'mobile_number', 'cell_phone', 'telp', 'tccom100.telp', 'tccom140.telp'],
  phone: ['phone', 'telnr_long', 'phone_number', 'telf1', 'telephone', 'telp', 'tccom100.telp', 'tccom140.telp'],
  telf1: ['telf1', 'phone', 'telnr_long', 'phone_number', 'telephone', 'telp', 'tccom100.telp'],
  telp: ['telp', 'telf1', 'phone', 'telnr_long', 'phone_number', 'telephone', 'tccom100.telp'],
  'tccom100.telp': ['tccom100.telp', 'telp', 'telf1', 'phone', 'telnr_long'],
  'tccom140.telp': ['tccom140.telp', 'telp', 'telf1', 'phone', 'telnr_long'],
  waers: ['waers', 'currency', 'currency_code', 'ccy', 'doc_curr', 'curr'],
  currency: ['currency', 'waers', 'currency_code', 'ccy', 'curr'],
  curr: ['curr', 'currency', 'waers', 'currency_code'],
  zterm: ['zterm', 'payment_terms', 'pay_terms', 'payterms', 'terms_of_payment', 'paym', 'pymt'],
  payment_terms: ['payment_terms', 'zterm', 'pay_terms', 'payterms', 'paym', 'pymt'],
  paym: ['paym', 'payment_terms', 'zterm', 'pay_terms', 'payterms', 'pymt'],
  pymt: ['pymt', 'payment_terms', 'zterm', 'paym'],
  bukrs: ['bukrs', 'company_code', 'org_id', 'company'],
  vkorg: ['vkorg', 'sales_org', 'sales_organization', 'slso'],
  slso: ['slso', 'vkorg', 'sales_org'],
  vtweg: ['vtweg', 'dist_channel', 'distribution_channel', 'dist'],
  dist: ['dist', 'vtweg', 'dist_channel'],
  spart: ['spart', 'division', 'divi'],
  divi: ['divi', 'spart', 'division'],
  akont: ['akont', 'recon_account', 'reconciliation_account', 'recon'],
  recon_account: ['recon_account', 'akont', 'reconciliation_account', 'recon'],
  recon: ['recon', 'akont', 'recon_account', 'reconciliation_account'],
  klimk: ['klimk', 'credit_limit', 'credlim'],
  credit_limit: ['credit_limit', 'klimk', 'credlim'],
  credlim: ['credlim', 'credit_limit', 'klimk'],
  ship_to: ['ship_to', 'shipto', 'party_number', 'kunnr', 'bpid'],
  shipto: ['shipto', 'ship_to', 'party_number', 'kunnr', 'bpid'],
  creation_date: ['creation_date', 'erdat', 'created_date', 'created_at', 'date_created'],
  erdat: ['erdat', 'creation_date', 'created_date', 'created_at'],
};

export function dedupeTableColumns(columns: string[], availableKeys?: Set<string>): string[] {
  if (!Array.isArray(columns) || columns.length === 0) return [];
  const cleanCol = (c: string) => c.replace(/^\[\d+\]\s*/, '').trim();
  const availLower = new Map<string, string>();
  if (availableKeys) {
    availableKeys.forEach((k) => availLower.set(k.toLowerCase(), k));
  }

  // Pass 1: Collapse case / [n] prefix duplicates
  const byCleanLower = new Map<string, string[]>();
  columns.forEach((c) => {
    if (!c || c === '_source_name') return;
    const cl = cleanCol(c).toLowerCase();
    const list = byCleanLower.get(cl) || [];
    list.push(c);
    byCleanLower.set(cl, list);
  });

  const step1: string[] = [];
  const seenClean = new Set<string>();
  columns.forEach((c) => {
    if (!c || c === '_source_name') return;
    const cl = cleanCol(c).toLowerCase();
    if (seenClean.has(cl)) return;
    seenClean.add(cl);
    const cands = byCleanLower.get(cl) || [c];
    const preferred =
      cands.find((x) => !/^\[\d+\]\s*/.test(x) && (!availableKeys || availableKeys.has(x))) ||
      cands[0];
    step1.push(preferred);
  });

  // Pass 2: Collapse unqualified bare columns that duplicate a qualified TABLE.FIELD column
  const qualifiedByBase = new Map<string, string[]>();
  step1.forEach((c) => {
    const cleaned = cleanCol(c);
    if (cleaned.includes('.')) {
      const baseUpper = (cleaned.split('.').pop() || '').trim().toUpperCase();
      if (baseUpper) {
        const list = qualifiedByBase.get(baseUpper) || [];
        list.push(c);
        qualifiedByBase.set(baseUpper, list);
      }
    }
  });

  const result: string[] = [];
  const dropQualified = new Set<string>();
  const keptBare = new Set<string>();

  for (const c of step1) {
    const cleaned = cleanCol(c);
    if (!cleaned.includes('.')) {
      const baseUpper = cleaned.toUpperCase();
      const qualMatches = qualifiedByBase.get(baseUpper) || [];
      if (qualMatches.length > 0) {
        if (
          availableKeys &&
          availableKeys.size > 0 &&
          (availableKeys.has(c) || availLower.has(c.toLowerCase())) &&
          !qualMatches.some((q) => availableKeys.has(q) || availLower.has(q.toLowerCase()))
        ) {
          keptBare.add(c);
          qualMatches.forEach((q) => dropQualified.add(q));
          result.push(c);
        }
        continue;
      }
    }
    result.push(c);
  }

  return result.filter((c) => !dropQualified.has(c) || keptBare.has(c));
}

export function getTableDisplayData(
  table: TableInfo,
  rows: Record<string, any>[],
  mappings: any[] = []
): { columns: string[]; rows: Record<string, any>[] } {
  if (!rows || rows.length === 0) {
    return { columns: dedupeTableColumns(table.columns), rows: [] };
  }

  const sampleRow = rows[0] || {};
  // Collect all row keys across all rows (handling multi-source datasets)
  const allRowKeysSet = new Set<string>();
  for (let i = 0; i < Math.min(rows.length, 500); i++) {
    const r = rows[i];
    if (r) {
      for (const k of Object.keys(r)) {
        allRowKeysSet.add(k);
      }
    }
  }
  const rowKeys = Array.from(allRowKeysSet);
  const rowKeysLower = new Map<string, string>();
  rowKeys.forEach(k => rowKeysLower.set(k.toLowerCase(), k));

  // Build mapping lookup:
  // src (clean/base/full) -> sap (clean/base/full)
  // sap (clean/base/full) -> src (clean/base/full)
  const srcToSapMap = new Map<string, string[]>();
  const sapToSrcMap = new Map<string, string[]>();

  (mappings || []).forEach(m => {
    const srcStr = typeof m === 'object' ? String(m.src || '') : '';
    const sapStr = typeof m === 'object' ? String(m.sap || '') : '';
    const srcClean = srcStr.replace(/^\[\d+\]\s*/, '').trim();
    const srcBase = srcClean.split('.').pop() || '';
    const sapClean = sapStr.replace(/^\[\d+\]\s*/, '').trim();
    const sapBase = sapClean.split('.').pop() || '';

    const sapCandidates = [sapBase, sapClean, sapStr].filter(Boolean);
    const srcCandidates = [srcBase, srcClean, srcStr].filter(Boolean);

    [srcClean.toLowerCase(), srcBase.toLowerCase(), srcStr.toLowerCase()].forEach(k => {
      if (k) {
        const prev = srcToSapMap.get(k) || [];
        srcToSapMap.set(k, Array.from(new Set([...prev, ...sapCandidates])));
      }
    });

    [sapClean.toLowerCase(), sapBase.toLowerCase(), sapStr.toLowerCase()].forEach(k => {
      if (k) {
        const prev = sapToSrcMap.get(k) || [];
        sapToSrcMap.set(k, Array.from(new Set([...prev, ...srcCandidates])));
      }
    });
  });

  // For each deduplicated column defined in table.columns, determine displayCol and actualKey
  const dedupedSourceCols = dedupeTableColumns(table.columns, allRowKeysSet);
  const columnBindings: { displayCol: string; actualKey: string }[] = [];

  dedupedSourceCols.forEach(col => {
    const colClean = col.replace(/^\[\d+\]\s*/, '').trim();
    const colBase = colClean.split('.').pop() || '';
    const colLower = col.toLowerCase();
    const colCleanLower = colClean.toLowerCase();
    const colBaseLower = colBase.toLowerCase();

    // 1. Direct match in rowKeys
    if (sampleRow[col] !== undefined) {
      columnBindings.push({ displayCol: col, actualKey: col });
      return;
    }
    if (sampleRow[colClean] !== undefined) {
      columnBindings.push({ displayCol: colClean, actualKey: colClean });
      return;
    }
    if (sampleRow[colBase] !== undefined) {
      columnBindings.push({ displayCol: colBase, actualKey: colBase });
      return;
    }
    if (rowKeysLower.has(colLower)) {
      const actual = rowKeysLower.get(colLower)!;
      columnBindings.push({ displayCol: actual, actualKey: actual });
      return;
    }
    if (rowKeysLower.has(colBaseLower)) {
      const actual = rowKeysLower.get(colBaseLower)!;
      columnBindings.push({ displayCol: actual, actualKey: actual });
      return;
    }

    // 2. Check if col is a src field, and row has the mapped sap field (e.g. CUSTOMER_NUMBER -> KUNNR)
    const sapCandidates = srcToSapMap.get(colLower) || srcToSapMap.get(colCleanLower) || srcToSapMap.get(colBaseLower) || [];
    for (const sapCand of sapCandidates) {
      if (sampleRow[sapCand] !== undefined) {
        columnBindings.push({ displayCol: sapCand, actualKey: sapCand });
        return;
      }
      const sapCandLower = sapCand.toLowerCase();
      if (rowKeysLower.has(sapCandLower)) {
        const actual = rowKeysLower.get(sapCandLower)!;
        columnBindings.push({ displayCol: actual, actualKey: actual });
        return;
      }
    }

    // 3. Check if col is a sap field, and row has the mapped src field (e.g. KUNNR -> CUSTOMER_NUMBER)
    const srcCandidates = sapToSrcMap.get(colLower) || sapToSrcMap.get(colCleanLower) || sapToSrcMap.get(colBaseLower) || [];
    for (const srcCand of srcCandidates) {
      if (sampleRow[srcCand] !== undefined) {
        columnBindings.push({ displayCol: srcCand, actualKey: srcCand });
        return;
      }
      const srcCandLower = srcCand.toLowerCase();
      if (rowKeysLower.has(srcCandLower)) {
        const actual = rowKeysLower.get(srcCandLower)!;
        columnBindings.push({ displayCol: actual, actualKey: actual });
        return;
      }
    }

    // 4. Check standard ERP/SAP semantic synonyms
    const synonyms = FIELD_SYNONYMS[colLower] || FIELD_SYNONYMS[colCleanLower] || FIELD_SYNONYMS[colBaseLower] || [];
    for (const syn of synonyms) {
      if (sampleRow[syn] !== undefined && String(sampleRow[syn]).trim() !== '') {
        columnBindings.push({ displayCol: col, actualKey: syn });
        return;
      }
      const synLower = syn.toLowerCase();
      if (rowKeysLower.has(synLower)) {
        const actual = rowKeysLower.get(synLower)!;
        if (String(sampleRow[actual] || '').trim() !== '') {
          columnBindings.push({ displayCol: col, actualKey: actual });
          return;
        }
      }
    }
    for (const syn of synonyms) {
      const synLower = syn.toLowerCase();
      if (rowKeysLower.has(synLower)) {
        const actual = rowKeysLower.get(synLower)!;
        columnBindings.push({ displayCol: col, actualKey: actual });
        return;
      }
    }

    // Fallback: keep col
    columnBindings.push({ displayCol: col, actualKey: col });
  });

  // Deduplicate bindings so two source/SAP columns never project the same target column twice
  const uniqueBindings: { displayCol: string; actualKey: string }[] = [];
  const seenDisplayCols = new Set<string>();
  const seenActualKeys = new Set<string>();
  for (const b of columnBindings) {
    const dispLow = b.displayCol.toLowerCase();
    const actLow = b.actualKey.toLowerCase();
    const actExists = allRowKeysSet.has(b.actualKey) || sampleRow[b.actualKey] !== undefined;
    if (seenDisplayCols.has(dispLow)) continue;
    if (actExists && seenActualKeys.has(actLow)) continue;
    seenDisplayCols.add(dispLow);
    if (actExists) seenActualKeys.add(actLow);
    uniqueBindings.push(b);
  }

  // If table had NO matching columns at all in rowKeys, fallback to deduplicated rowKeys
  const matchedCount = uniqueBindings.filter(b => allRowKeysSet.has(b.actualKey) || sampleRow[b.actualKey] !== undefined).length;
  if (matchedCount === 0 && rowKeys.length > 0) {
    return {
      columns: dedupeTableColumns(rowKeys.filter(k => !k.startsWith('_')), allRowKeysSet),
      rows: rows
    };
  }

  const finalColumns = uniqueBindings.map(b => b.displayCol);

  // Normalize rows so row[displayCol] = row[actualKey], with fallback for empty values from synonym columns
  const normalizedRows = rows.map(r => {
    const projected: Record<string, any> = {};
    uniqueBindings.forEach(b => {
      let val = r[b.actualKey] !== undefined ? r[b.actualKey] : (r[b.displayCol] ?? '');
      // If value is empty or undefined, try fallback synonyms for this column
      if (val === '' || val === null || val === undefined || String(val).trim() === '' || String(val).trim().toLowerCase() === 'nan') {
        const colLow = b.displayCol.toLowerCase().replace(/^\[\d+\]\s*/, '').split('.').pop() || '';
        const actualLow = b.actualKey.toLowerCase().replace(/^\[\d+\]\s*/, '').split('.').pop() || '';
        const syns = Array.from(new Set([
          ...(FIELD_SYNONYMS[colLow] || []),
          ...(FIELD_SYNONYMS[actualLow] || []),
          ...(srcToSapMap.get(colLow) || []),
          ...(sapToSrcMap.get(colLow) || []),
          ...(srcToSapMap.get(actualLow) || []),
          ...(sapToSrcMap.get(actualLow) || []),
        ]));
        for (const s of syns) {
          const sClean = s.replace(/^\[\d+\]\s*/, '').trim();
          const sBase = sClean.split('.').pop() || sClean;
          for (const cand of [s, sClean, sBase, s.toLowerCase(), sClean.toLowerCase(), sBase.toLowerCase()]) {
            if (r[cand] !== undefined && r[cand] !== null && String(r[cand]).trim() !== '' && String(r[cand]).trim().toLowerCase() !== 'nan') {
              val = r[cand];
              break;
            }
          }
          if (val !== '' && val !== null && val !== undefined && String(val).trim() !== '' && String(val).trim().toLowerCase() !== 'nan') {
            break;
          }
        }
      }
      projected[b.displayCol] = (val !== undefined && val !== null && String(val).trim().toLowerCase() !== 'nan') ? val : '';
    });
    if (r._source_name !== undefined && projected._source_name === undefined) {
      projected._source_name = r._source_name;
    }
    if (r.SOURCE !== undefined && projected.SOURCE === undefined) {
      projected.SOURCE = r.SOURCE;
    }
    return projected;
  });

  return {
    columns: finalColumns,
    rows: normalizedRows
  };
}

/* ─── Reusable Field-Scoped Search Input + Field Selector Popup ─── */
export interface FieldSearchControlsProps {
  availableFields: string[];
  selectedFields: string[];
  onSelectedFieldsChange: (fields: string[]) => void;
  keyFilterValue: string;
  onKeyFilterChange: (value: string) => void;
  targetObject?: string;
  accentColor?: 'indigo' | 'purple' | 'violet' | 'teal' | 'cyan';
  className?: string;
}

export function FieldSearchControls({
  availableFields,
  selectedFields,
  onSelectedFieldsChange,
  keyFilterValue,
  onKeyFilterChange,
  targetObject,
  accentColor = 'indigo',
  className = '',
}: FieldSearchControlsProps) {
  const [isFieldPopupOpen, setIsFieldPopupOpen] = useState(false);
  const [fieldPopupQuery, setFieldPopupQuery] = useState('');
  const [inputValue, setInputValue] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  const uniqueFields = useMemo(
    () => dedupeTableColumns(availableFields || []),
    [availableFields]
  );

  const primaryKeyField = useMemo(
    () => detectPrimarySearchKey(uniqueFields, targetObject),
    [uniqueFields, targetObject]
  );

  const selectedSet = useMemo(() => new Set(selectedFields), [selectedFields]);
  const allFieldsSelected = uniqueFields.length > 0 && selectedSet.size >= uniqueFields.length && uniqueFields.every(f => selectedSet.has(f));

  const filteredPopupFields = useMemo(() => {
    const q = fieldPopupQuery.trim().toLowerCase();
    if (!q) return uniqueFields;
    return uniqueFields.filter(f => f.toLowerCase().includes(q));
  }, [uniqueFields, fieldPopupQuery]);

  const committedTags = useMemo(() => {
    if (!keyFilterValue || !keyFilterValue.trim()) return [];
    return keyFilterValue.trim().split(/[\s,;]+/).filter(Boolean);
  }, [keyFilterValue]);

  useEffect(() => {
    if (!keyFilterValue) {
      setInputValue('');
    }
  }, [keyFilterValue]);

  const toggleField = (fieldName: string) => {
    const next = new Set(selectedSet);
    if (next.has(fieldName)) {
      next.delete(fieldName);
    } else {
      next.add(fieldName);
    }
    onSelectedFieldsChange(uniqueFields.filter(f => next.has(f)));
  };

  const toggleAllFields = () => {
    if (allFieldsSelected) {
      onSelectedFieldsChange([]);
    } else {
      onSelectedFieldsChange([...uniqueFields]);
    }
  };

  const resetToKeyOnly = () => {
    onSelectedFieldsChange(primaryKeyField ? [primaryKeyField] : []);
  };

  const addTag = (textToAdd: string) => {
    const newItems = textToAdd
      .trim()
      .split(/[\s,;]+/)
      .map(s => s.trim())
      .filter(Boolean);

    if (newItems.length === 0) return;

    const existingSet = new Set(committedTags.map(t => t.toLowerCase()));
    const combined = [...committedTags];

    newItems.forEach(item => {
      if (!existingSet.has(item.toLowerCase())) {
        existingSet.add(item.toLowerCase());
        combined.push(item);
      }
    });

    onKeyFilterChange(combined.join(' '));
    setInputValue('');
  };

  const removeTag = (tagToRemove: string) => {
    const next = committedTags.filter(t => t.toLowerCase() !== tagToRemove.toLowerCase());
    onKeyFilterChange(next.join(' '));
  };

  const clearAll = () => {
    setInputValue('');
    onKeyFilterChange('');
    if (inputRef.current) inputRef.current.focus();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      if (inputValue.trim()) {
        addTag(inputValue);
      }
    } else if (e.key === 'Backspace' && !inputValue && committedTags.length > 0) {
      e.preventDefault();
      removeTag(committedTags[committedTags.length - 1]);
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData.getData('text');
    if (pasted && /[\s,;\n]/.test(pasted.trim())) {
      e.preventDefault();
      addTag(pasted);
    }
  };

  const colorTheme = {
    indigo: {
      activeBadge: 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-400 border-indigo-500/30',
      focusBorder: 'focus-within:border-indigo-500 focus-within:ring-2 focus-within:ring-indigo-500/20',
      tag: 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border-indigo-500/30',
    },
    purple: {
      activeBadge: 'bg-purple-500/15 text-purple-600 dark:text-purple-400 border-purple-500/30',
      focusBorder: 'focus-within:border-purple-500 focus-within:ring-2 focus-within:ring-purple-500/20',
      tag: 'bg-purple-500/15 text-purple-700 dark:text-purple-300 border-purple-500/30',
    },
    violet: {
      activeBadge: 'bg-violet-500/15 text-violet-600 dark:text-violet-400 border-violet-500/30',
      focusBorder: 'focus-within:border-violet-500 focus-within:ring-2 focus-within:ring-violet-500/20',
      tag: 'bg-violet-500/15 text-violet-700 dark:text-violet-300 border-violet-500/30',
    },
    teal: {
      activeBadge: 'bg-teal-500/15 text-teal-600 dark:text-teal-400 border-teal-500/30',
      focusBorder: 'focus-within:border-teal-500 focus-within:ring-2 focus-within:ring-teal-500/20',
      tag: 'bg-teal-500/15 text-teal-700 dark:text-teal-300 border-teal-500/30',
    },
    cyan: {
      activeBadge: 'bg-cyan-500/15 text-cyan-600 dark:text-cyan-400 border-cyan-500/30',
      focusBorder: 'focus-within:border-cyan-500 focus-within:ring-2 focus-within:ring-cyan-500/20',
      tag: 'bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border-cyan-500/30',
    },
  }[accentColor] || {
    activeBadge: 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-400 border-indigo-500/30',
    focusBorder: 'focus-within:border-indigo-500 focus-within:ring-2 focus-within:ring-indigo-500/20',
    tag: 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border-indigo-500/30',
  };

  const activeFieldSummary = useMemo(() => {
    if (selectedFields.length === 0) return 'No fields selected';
    if (allFieldsSelected && uniqueFields.length > 1) return `All ${uniqueFields.length} fields`;
    if (selectedFields.length <= 2) return selectedFields.join(', ');
    return `${selectedFields.slice(0, 2).join(', ')} +${selectedFields.length - 2}`;
  }, [selectedFields, allFieldsSelected, uniqueFields.length]);

  const placeholderText = selectedFields.length === 0
    ? 'Select at least 1 field using Search Fields button →'
    : committedTags.length === 0
      ? selectedFields.length === 1
        ? `Search ${selectedFields[0]} & press Enter…`
        : `Search in ${activeFieldSummary} & press Enter…`
      : `Add another value to filter (${committedTags.length} active)…`;

  return (
    <div className={`space-y-2 ${className}`}>
      <div className="flex items-center gap-2 w-full">
        {/* Search Input */}
        <div className="relative flex-1 min-w-[210px]">
          <Search className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-[var(--text-tertiary)] pointer-events-none" />
          <input
            ref={inputRef}
            type="text"
            placeholder={placeholderText}
            value={inputValue}
            onChange={(e) => setInputValue(e.target.value)}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            className={`w-full pl-10 pr-24 py-2 rounded-xl text-[12.5px] font-medium bg-[var(--bg-secondary)] border border-[var(--border)] text-[var(--text-primary)] ${colorTheme.focusBorder} font-mono placeholder:font-sans placeholder:text-[11.5px] shadow-xs hover:border-indigo-400 transition-all`}
          />

          {inputValue.trim() ? (
            <button
              type="button"
              onClick={() => addTag(inputValue)}
              className="absolute right-2 top-1/2 -translate-y-1/2 inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-bold bg-emerald-600 text-white shadow-xs hover:bg-emerald-700 transition-colors cursor-pointer"
              title="Search & add filter (or press Enter)"
            >
              <Plus className="w-3 h-3" />
              <span>Search</span>
            </button>
          ) : committedTags.length > 0 ? (
            <button
              type="button"
              onClick={clearAll}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 rounded-lg hover:bg-[var(--bg-tertiary)] text-[var(--text-tertiary)] hover:text-red-500 cursor-pointer transition-colors"
              title="Clear all search values"
            >
              <X className="w-4 h-4" />
            </button>
          ) : null}
        </div>

        {/* Search Fields Selector Button & Popup */}
        {uniqueFields.length > 0 && (
          <div className="relative shrink-0">
            <button
              type="button"
              onClick={() => setIsFieldPopupOpen(!isFieldPopupOpen)}
              title="Choose which fields to search"
              className={`flex items-center gap-1.5 px-3 py-2 rounded-xl text-[11.5px] font-bold border transition-all cursor-pointer shadow-xs ${
                selectedFields.length === 0
                  ? 'bg-amber-50 dark:bg-amber-950/40 border-amber-300 dark:border-amber-700 text-amber-700 dark:text-amber-300'
                  : 'bg-gray-50 dark:bg-gray-800 border-gray-200 dark:border-gray-700 text-gray-900 dark:text-gray-100 hover:border-indigo-500/60'
              }`}
            >
              <SlidersHorizontal className="w-3.5 h-3.5 text-indigo-500" />
              <span className="hidden sm:inline">Search Fields</span>
              <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-mono font-extrabold border ${
                selectedFields.length === 0
                  ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30'
                  : colorTheme.activeBadge
              }`}>
                {selectedFields.length}/{uniqueFields.length}
              </span>
              {isFieldPopupOpen
                ? <ChevronUp className="w-3.5 h-3.5 text-gray-500 dark:text-gray-400" />
                : <ChevronDown className="w-3.5 h-3.5 text-gray-500 dark:text-gray-400" />
              }
            </button>

            {isFieldPopupOpen && (
              <>
                <div className="fixed inset-0 z-40" onClick={() => setIsFieldPopupOpen(false)} />
                <div className="absolute right-0 top-full mt-2 z-50 bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-2xl shadow-2xl p-3 min-w-[290px] max-w-[350px] space-y-2">
                  {/* Popup Header + Select All / Unselect All */}
                  <div className="flex items-center justify-between gap-2 pb-2 border-b border-gray-100 dark:border-gray-800">
                    <span className="text-[10.5px] font-bold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                      Search Fields ({selectedFields.length}/{uniqueFields.length})
                    </span>
                    <div className="flex items-center gap-2 shrink-0">
                      {primaryKeyField && !(selectedFields.length === 1 && selectedFields[0] === primaryKeyField) && (
                        <button
                          type="button"
                          onClick={resetToKeyOnly}
                          className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800 hover:bg-amber-100 cursor-pointer"
                          title={`Reset to key field (${primaryKeyField})`}
                        >
                          Key Only
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={toggleAllFields}
                        className="text-[10.5px] font-bold text-indigo-600 dark:text-indigo-400 hover:underline flex items-center gap-1 cursor-pointer"
                      >
                        <CheckCheck className="w-3.5 h-3.5" />
                        <span>{allFieldsSelected ? 'Unselect All' : 'Select All'}</span>
                      </button>
                    </div>
                  </div>

                  {/* Quick filter inside popup for wide tables */}
                  {uniqueFields.length > 8 && (
                    <div className="relative">
                      <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
                      <input
                        type="text"
                        value={fieldPopupQuery}
                        onChange={(e) => setFieldPopupQuery(e.target.value)}
                        placeholder="Filter field names…"
                        className="w-full pl-8 pr-2.5 py-1.5 rounded-lg text-[11px] bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 text-gray-900 dark:text-gray-100 outline-none focus:border-indigo-500"
                      />
                    </div>
                  )}

                  {/* Field Checkbox Items */}
                  <div className="max-h-[260px] overflow-y-auto space-y-1 pr-0.5">
                    {filteredPopupFields.map((field) => {
                      const checked = selectedSet.has(field);
                      const isKey = field === primaryKeyField || isKeyColumn(field);
                      return (
                        <button
                          key={field}
                          type="button"
                          onClick={() => toggleField(field)}
                          className={`w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-xl text-[11px] transition-all cursor-pointer text-left ${
                            checked
                              ? 'bg-indigo-50 dark:bg-indigo-950/40 text-gray-900 dark:text-gray-100 border border-indigo-200 dark:border-indigo-800'
                              : 'hover:bg-gray-50 dark:hover:bg-gray-800/60 text-gray-700 dark:text-gray-300 border border-transparent'
                          }`}
                        >
                          <div className={`w-4 h-4 rounded-md flex items-center justify-center shrink-0 transition-all ${
                            checked
                              ? 'bg-indigo-600 text-white shadow-xs'
                              : 'border-2 border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800'
                          }`}>
                            {checked && <Check className="w-3 h-3 stroke-[3]" />}
                          </div>
                          <span className="flex-1 min-w-0 font-mono truncate" title={field}>
                            {field}
                          </span>
                          {isKey && (
                            <span className="inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded text-[8.5px] font-bold bg-amber-500/15 text-amber-600 dark:text-amber-400 border border-amber-500/30 shrink-0">
                              <Key className="w-2.5 h-2.5" />
                              KEY
                            </span>
                          )}
                        </button>
                      );
                    })}
                    {filteredPopupFields.length === 0 && (
                      <div className="py-4 text-center text-[11px] text-gray-400">
                        No fields match &ldquo;{fieldPopupQuery}&rdquo;
                      </div>
                    )}
                  </div>

                  {/* Footer Efficiency Hint */}
                  <div className="pt-1.5 border-t border-gray-100 dark:border-gray-800 text-[10px] text-gray-500 dark:text-gray-400 flex items-center justify-between">
                    {selectedFields.length === 0 ? (
                      <span className="text-amber-600 dark:text-amber-400 font-semibold flex items-center gap-1">
                        <AlertCircle className="w-3 h-3 shrink-0" />
                        Select at least 1 field to search
                      </span>
                    ) : selectedFields.length === 1 ? (
                      <span>Scoped to <strong>{selectedFields[0]}</strong> only (fastest)</span>
                    ) : (
                      <span>Searching across {selectedFields.length} of {uniqueFields.length} fields</span>
                    )}
                  </div>
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {/* Active Search Tags Bar */}
      {committedTags.length > 0 && (
        <div className="flex items-center gap-2 flex-wrap pt-2 border-t border-[var(--border)]/60 text-[11px]">
          <span className="text-[10.5px] font-mono font-bold uppercase tracking-wider text-[var(--text-tertiary)] flex items-center gap-1">
            <Key className="w-3.5 h-3.5 text-emerald-500" />
            FILTERING IN [{activeFieldSummary}] ({committedTags.length} {committedTags.length === 1 ? 'value' : 'values'}):
          </span>
          {committedTags.map((token) => (
            <span
              key={token}
              className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md text-[11px] font-mono font-bold border ${colorTheme.tag} shadow-xs animate-in fade-in zoom-in-95 duration-150`}
            >
              <span>{token}</span>
              <button
                type="button"
                onClick={() => removeTag(token)}
                className="hover:text-red-500 cursor-pointer ml-0.5"
                title={`Remove ${token}`}
              >
                <X className="w-3 h-3" />
              </button>
            </span>
          ))}
          <button
            type="button"
            onClick={clearAll}
            className="text-[10.5px] font-bold text-red-500 hover:underline cursor-pointer ml-auto"
          >
            Clear All
          </button>
        </div>
      )}
    </div>
  );
}

/* ─── Multi-Table + Field-Scoped Search Toolbar Component ─── */
export function TableFilterToolbar({
  tables,
  selectedTables,
  onSelectedTablesChange,
  keyFilterValue,
  onKeyFilterChange,
  keyColumns: _keyColumnsProp,
  availableFields: availableFieldsProp,
  selectedSearchFields: selectedSearchFieldsProp,
  onSelectedSearchFieldsChange,
  targetObject,
  accentColor = 'indigo',
}: TableFilterToolbarProps) {
  const [isTableDropdownOpen, setIsTableDropdownOpen] = useState(false);

  const allSelected = tables.length > 0 && selectedTables.size === tables.length;

  const computedAvailableFields = useMemo(() => {
    if (availableFieldsProp && availableFieldsProp.length > 0) {
      return dedupeTableColumns(availableFieldsProp);
    }
    const activeTbls = selectedTables.size > 0
      ? tables.filter(t => selectedTables.has(t.table_name))
      : tables;
    return dedupeTableColumns(activeTbls.flatMap(t => t.columns || []));
  }, [availableFieldsProp, tables, selectedTables]);

  const internalSearchState = useTableSearchFields(computedAvailableFields, targetObject);
  const activeSearchFields = selectedSearchFieldsProp ?? internalSearchState.selectedSearchFields;
  const handleSearchFieldsChange = onSelectedSearchFieldsChange ?? internalSearchState.setSelectedSearchFields;

  const toggleTable = (tableName: string) => {
    const next = new Set(selectedTables);
    if (next.has(tableName)) {
      next.delete(tableName);
    } else {
      next.add(tableName);
    }
    onSelectedTablesChange(next);
  };

  const toggleAllTables = () => {
    if (allSelected) {
      onSelectedTablesChange(new Set());
    } else {
      onSelectedTablesChange(new Set(tables.map(t => t.table_name)));
    }
  };

  const colorTheme = {
    indigo: {
      activeBadge: 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-400 border-indigo-500/30',
    },
    purple: {
      activeBadge: 'bg-purple-500/15 text-purple-600 dark:text-purple-400 border-purple-500/30',
    },
    violet: {
      activeBadge: 'bg-violet-500/15 text-violet-600 dark:text-violet-400 border-violet-500/30',
    },
    teal: {
      activeBadge: 'bg-teal-500/15 text-teal-600 dark:text-teal-400 border-teal-500/30',
    },
    cyan: {
      activeBadge: 'bg-cyan-500/15 text-cyan-600 dark:text-cyan-400 border-cyan-500/30',
    },
  }[accentColor] || {
    activeBadge: 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-400 border-indigo-500/30',
  };

  return (
    <div className="rounded-2xl bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 p-3.5 shadow-sm space-y-2.5">
      <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-3">
        {/* Left: Table Selector */}
        <div className="flex items-center gap-2 flex-wrap shrink-0">
          <div className="relative">
            <button
              type="button"
              onClick={() => setIsTableDropdownOpen(!isTableDropdownOpen)}
              className="flex items-center gap-2 px-3 py-2 rounded-xl text-[11.5px] font-bold bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 text-gray-900 dark:text-gray-100 hover:border-indigo-500/60 transition-all cursor-pointer shadow-xs"
            >
              <Layers className="w-3.5 h-3.5 text-indigo-500" />
              <span>Tables Selected</span>
              <span className={`px-2 py-0.5 rounded-full text-[10px] font-mono font-extrabold border ${colorTheme.activeBadge}`}>
                {selectedTables.size} / {tables.length}
              </span>
              {isTableDropdownOpen
                ? <ChevronUp className="w-3.5 h-3.5 text-gray-500 dark:text-gray-400 ml-0.5" />
                : <ChevronDown className="w-3.5 h-3.5 text-gray-500 dark:text-gray-400 ml-0.5" />
              }
            </button>

            {isTableDropdownOpen && (
              <>
                <div className="fixed inset-0 z-40" onClick={() => setIsTableDropdownOpen(false)} />
                <div className="absolute left-0 top-full mt-2 z-50 bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-2xl shadow-2xl p-2.5 min-w-[300px] max-h-[380px] overflow-y-auto space-y-1">
                  <div className="flex items-center justify-between pb-2 mb-1 border-b border-gray-100 dark:border-gray-800 px-1">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                      SAP Target Tables ({tables.length})
                    </span>
                    <button
                      type="button"
                      onClick={toggleAllTables}
                      className="text-[10.5px] font-bold text-indigo-600 dark:text-indigo-400 hover:underline flex items-center gap-1 cursor-pointer"
                    >
                      <CheckCheck className="w-3.5 h-3.5" />
                      {allSelected ? 'Deselect All' : 'Select All'}
                    </button>
                  </div>

                  {tables.map(t => {
                    const checked = selectedTables.has(t.table_name);
                    return (
                      <button
                        key={t.table_name}
                        type="button"
                        onClick={() => toggleTable(t.table_name)}
                        className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-xl text-[11.5px] transition-all cursor-pointer text-left ${
                          checked
                            ? 'bg-indigo-50 dark:bg-indigo-950/40 text-gray-900 dark:text-gray-100 border border-indigo-200 dark:border-indigo-800'
                            : 'hover:bg-gray-50 dark:hover:bg-gray-800/60 text-gray-700 dark:text-gray-300 border border-transparent'
                        }`}
                      >
                        <div className={`w-4 h-4 rounded-md flex items-center justify-center shrink-0 transition-all ${
                          checked
                            ? 'bg-indigo-600 text-white shadow-xs'
                            : 'border-2 border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800'
                        }`}>
                          {checked && <Check className="w-3 h-3 stroke-[3]" />}
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="font-bold text-gray-900 dark:text-gray-100 truncate">{t.table_name}</div>
                          <div className="text-[9.5px] text-gray-500 dark:text-gray-400 font-mono">
                            {t.columns.length} columns {t.row_count ? `· ${t.row_count} rows` : ''}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        </div>

        {/* Right: Field-Scoped Key/Value Search + Fields Popup */}
        <div className="flex-1 min-w-[280px] lg:max-w-3xl">
          <FieldSearchControls
            availableFields={computedAvailableFields}
            selectedFields={activeSearchFields}
            onSelectedFieldsChange={handleSearchFieldsChange}
            keyFilterValue={keyFilterValue}
            onKeyFilterChange={onKeyFilterChange}
            targetObject={targetObject}
            accentColor={accentColor}
          />
        </div>
      </div>
    </div>
  );
}
