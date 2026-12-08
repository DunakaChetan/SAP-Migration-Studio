import React, { useState, useMemo, useRef, useEffect } from 'react';
import { Search, ChevronDown, ChevronUp, Check, X, Layers, CheckCheck, Hash, Plus, CornerDownLeft } from 'lucide-react';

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

interface TableFilterToolbarProps {
  tables: TableInfo[];
  selectedTables: Set<string>;
  onSelectedTablesChange: (selected: Set<string>) => void;
  keyFilterValue: string;
  onKeyFilterChange: (value: string) => void;
  /** Optional: key columns across all tables */
  keyColumns?: string[];
  accentColor?: 'indigo' | 'purple' | 'violet' | 'teal' | 'cyan';
}

/* ─── Helper: Get all unique key columns from tables ─── */
function getAllKeyColumns(tables: TableInfo[]): string[] {
  const keys = new Set<string>();
  tables.forEach(t => {
    t.columns.forEach(c => {
      if (isKeyColumn(c)) keys.add(c);
    });
  });
  return Array.from(keys);
}

/* ─── Multi-Row ID / Key Filtering Engine (Supports Multiple IDs with OR matching) ─── */
export function filterRowsByKey(
  rows: Record<string, any>[],
  keyFilterValue: string,
  keyColumns: string[] = []
): Record<string, any>[] {
  if (!keyFilterValue || !keyFilterValue.trim()) return rows;

  // Split input into individual tokens (supports space, comma, semicolon, newline separated IDs)
  const tokens = keyFilterValue
    .trim()
    .toLowerCase()
    .split(/[\s,;]+/)
    .filter(Boolean);

  if (tokens.length === 0) return rows;

  return rows.filter(row => {
    // If ANY of the search tokens matches ANY key/column in this row, include it (OR condition)
    return tokens.some(token => {
      // 1. Check in key columns
      if (keyColumns && keyColumns.length > 0) {
        const inKeyCol = keyColumns.some(kc => {
          const val = String(row[kc] ?? '').toLowerCase();
          if (val.includes(token)) return true;
          const base = kc.split('.').pop() || kc;
          const valBase = String(row[base] ?? '').toLowerCase();
          return valBase.includes(token);
        });
        if (inKeyCol) return true;
      }

      // 2. Check in all key-like columns
      const inAnyKey = Object.entries(row).some(([k, v]) => {
        if (isKeyColumn(k)) {
          return String(v ?? '').toLowerCase().includes(token);
        }
        return false;
      });
      if (inAnyKey) return true;

      // 3. Fallback: check across all fields in the row
      return Object.values(row).some(v => {
        if (typeof v === 'string' || typeof v === 'number') {
          return String(v).toLowerCase().includes(token);
        }
        return false;
      });
    });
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

/* ─── Multi-Tag Row ID Filter Toolbar Component ─── */
export function TableFilterToolbar({
  tables,
  selectedTables,
  onSelectedTablesChange,
  keyFilterValue,
  onKeyFilterChange,
  keyColumns: keyColumnsProp,
  accentColor = 'indigo',
}: TableFilterToolbarProps) {
  const [isTableDropdownOpen, setIsTableDropdownOpen] = useState(false);
  const [inputValue, setInputValue] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  const allSelected = tables.length > 0 && selectedTables.size === tables.length;
  const noneSelected = selectedTables.size === 0;

  // Extract committed tags from keyFilterValue
  const committedTags = useMemo(() => {
    if (!keyFilterValue || !keyFilterValue.trim()) return [];
    return keyFilterValue.trim().split(/[\s,;]+/).filter(Boolean);
  }, [keyFilterValue]);

  // Sync internal input when parent clears filter
  useEffect(() => {
    if (!keyFilterValue) {
      setInputValue('');
    }
  }, [keyFilterValue]);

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

  // Add new tag(s)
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

  // Remove a specific tag
  const removeTag = (tagToRemove: string) => {
    const next = committedTags.filter(t => t.toLowerCase() !== tagToRemove.toLowerCase());
    onKeyFilterChange(next.join(' '));
  };

  // Clear all tags
  const clearAll = () => {
    setInputValue('');
    onKeyFilterChange('');
    if (inputRef.current) inputRef.current.focus();
  };

  // Handle keyboard events in input
  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      if (inputValue.trim()) {
        addTag(inputValue);
      }
    } else if (e.key === 'Backspace' && !inputValue && committedTags.length > 0) {
      // Remove last tag when backspacing on empty input
      e.preventDefault();
      removeTag(committedTags[committedTags.length - 1]);
    }
  };

  // Handle paste with multiple IDs
  const handlePaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData.getData('text');
    if (pasted && /[\s,;\n]/.test(pasted.trim())) {
      e.preventDefault();
      addTag(pasted);
    }
  };

  // Color themes
  const colorTheme = {
    indigo: {
      activeBadge: 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-400 border-indigo-500/30',
      activeBtn: 'bg-indigo-600 text-white border-indigo-600 shadow-indigo-600/20',
      focusBorder: 'focus-within:border-indigo-500 focus-within:ring-2 focus-within:ring-indigo-500/20',
      tag: 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border-indigo-500/30',
    },
    purple: {
      activeBadge: 'bg-purple-500/15 text-purple-600 dark:text-purple-400 border-purple-500/30',
      activeBtn: 'bg-purple-600 text-white border-purple-600 shadow-purple-600/20',
      focusBorder: 'focus-within:border-purple-500 focus-within:ring-2 focus-within:ring-purple-500/20',
      tag: 'bg-purple-500/15 text-purple-700 dark:text-purple-300 border-purple-500/30',
    },
    violet: {
      activeBadge: 'bg-violet-500/15 text-violet-600 dark:text-violet-400 border-violet-500/30',
      activeBtn: 'bg-violet-600 text-white border-violet-600 shadow-violet-600/20',
      focusBorder: 'focus-within:border-violet-500 focus-within:ring-2 focus-within:ring-violet-500/20',
      tag: 'bg-violet-500/15 text-violet-700 dark:text-violet-300 border-violet-500/30',
    },
    teal: {
      activeBadge: 'bg-teal-500/15 text-teal-600 dark:text-teal-400 border-teal-500/30',
      activeBtn: 'bg-teal-600 text-white border-teal-600 shadow-teal-600/20',
      focusBorder: 'focus-within:border-teal-500 focus-within:ring-2 focus-within:ring-teal-500/20',
      tag: 'bg-teal-500/15 text-teal-700 dark:text-teal-300 border-teal-500/30',
    },
    cyan: {
      activeBadge: 'bg-cyan-500/15 text-cyan-600 dark:text-cyan-400 border-cyan-500/30',
      activeBtn: 'bg-cyan-600 text-white border-cyan-600 shadow-cyan-600/20',
      focusBorder: 'focus-within:border-cyan-500 focus-within:ring-2 focus-within:ring-cyan-500/20',
      tag: 'bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border-cyan-500/30',
    },
  }[accentColor] || {
    activeBadge: 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-400 border-indigo-500/30',
    activeBtn: 'bg-indigo-600 text-white border-indigo-600 shadow-indigo-600/20',
    focusBorder: 'focus-within:border-indigo-500 focus-within:ring-2 focus-within:ring-indigo-500/20',
    tag: 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border-indigo-500/30',
  };

  return (
    <div className="rounded-2xl bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800 p-3.5 shadow-sm space-y-2.5">
      
      {/* Main Controls Row */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        
        {/* Left: Table Selector */}
        <div className="flex items-center gap-2 flex-wrap">
          <div className="relative">
            <button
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

            {/* Table Dropdown Popover (Solid White Background, No Blur) */}
            {isTableDropdownOpen && (
              <>
                <div className="fixed inset-0 z-40" onClick={() => setIsTableDropdownOpen(false)} />
                <div className="absolute left-0 top-full mt-2 z-50 bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-2xl shadow-2xl p-2.5 min-w-[300px] max-h-[380px] overflow-y-auto space-y-1">
                  
                  {/* Select / Deselect All Bar */}
                  <div className="flex items-center justify-between pb-2 mb-1 border-b border-gray-100 dark:border-gray-800 px-1">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                      SAP Target Tables ({tables.length})
                    </span>
                    <button
                      onClick={toggleAllTables}
                      className="text-[10.5px] font-bold text-indigo-600 dark:text-indigo-400 hover:underline flex items-center gap-1 cursor-pointer"
                    >
                      <CheckCheck className="w-3.5 h-3.5" />
                      {allSelected ? 'Deselect All' : 'Select All'}
                    </button>
                  </div>

                  {/* Table Checkbox Items */}
                  {tables.map(t => {
                    const checked = selectedTables.has(t.table_name);
                    return (
                      <button
                        key={t.table_name}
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

        {/* Right: Multi-Row ID / Key Search Filter Box (Expanded & Enlarged) */}
        <div className="flex items-center gap-2 flex-1 min-w-[280px] sm:min-w-[380px] lg:max-w-2xl justify-end">
          <div className="relative flex-1 w-full">
            <Search className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-[var(--text-tertiary)] pointer-events-none" />
            <input
              ref={inputRef}
              type="text"
              placeholder={committedTags.length === 0 ? "Type row ID and press Enter (e.g. 0001, 0002, C001)…" : `Type another ID + Enter (currently ${committedTags.length} active)…`}
              value={inputValue}
              onChange={(e) => setInputValue(e.target.value)}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
              className={`w-full pl-10 pr-20 py-2.5 rounded-xl text-[13px] font-medium bg-[var(--bg-secondary)] border border-[var(--border)] text-[var(--text-primary)] ${colorTheme.focusBorder} font-mono placeholder:font-sans placeholder:text-[12px] shadow-xs hover:border-indigo-400 transition-all`}
            />

            {/* Inline Add button when user types */}
            {inputValue.trim() ? (
              <button
                type="button"
                onClick={() => addTag(inputValue)}
                className="absolute right-2 top-1/2 -translate-y-1/2 inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-bold bg-emerald-600 text-white shadow-xs hover:bg-emerald-700 transition-colors cursor-pointer"
                title="Add ID Filter (or press Enter)"
              >
                <Plus className="w-3 h-3" />
                <span>Add</span>
              </button>
            ) : committedTags.length > 0 ? (
              <button
                type="button"
                onClick={clearAll}
                className="absolute right-3 top-1/2 -translate-y-1/2 p-1 rounded-lg hover:bg-[var(--bg-tertiary)] text-[var(--text-tertiary)] hover:text-red-500 cursor-pointer transition-colors"
                title="Clear all filters"
              >
                <X className="w-4 h-4" />
              </button>
            ) : null}
          </div>
        </div>

      </div>

      {/* Row ID Status & Active Filter Badges Bar (Shown Below Search Box) */}
      {committedTags.length > 0 && (
        <div className="flex items-center gap-2 flex-wrap pt-2 border-t border-[var(--border)]/60 text-[11px]">
          <span className="text-[10.5px] font-mono font-bold uppercase tracking-wider text-[var(--text-tertiary)] flex items-center gap-1">
            <Hash className="w-3.5 h-3.5 text-emerald-500" />
            FILTERING ROWS ({committedTags.length} {committedTags.length === 1 ? 'ID' : 'IDs'}):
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
