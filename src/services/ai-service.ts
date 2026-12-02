// ═══════════════════════════════════════════════════════
// AI SERVICE — Connects to our FastAPI Backend
// ═══════════════════════════════════════════════════════

const API_BASE = (import.meta.env.VITE_BACKEND_URL || '').replace(/\/+$/, '');

export async function getSAPSchema(objectName: string, sourceSystem?: string): Promise<any> {
  const token = localStorage.getItem('access_token');
  const params = new URLSearchParams({ object_name: objectName });
  if (sourceSystem) params.set('source_system', sourceSystem);
  const res = await fetch(`${API_BASE}/api/sap/schema?${params.toString()}`, {
    method: 'GET',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`
    }
  });
  
  if (!res.ok) {
    const error = await res.json();
    throw new Error(error.detail || 'Failed to fetch SAP schema');
  }
  
  return res.json();
}

export async function generateMapping(sourceSystem: string, targetObject: string, sourceFields: string[]): Promise<any> {
  const token = localStorage.getItem('access_token');
  const res = await fetch(`${API_BASE}/api/sap/map`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`
    },
    body: JSON.stringify({ sourceSystem, targetObject, sourceFields })
  });
  
  if (!res.ok) {
    const error = await res.json();
    throw new Error(error.detail || 'Mapping generation failed');
  }
  
  return res.json();
}

export async function correctMapping(sourceSystem: string, sourceFieldName: string, sapFieldId: string, transformRule: string): Promise<any> {
  const token = localStorage.getItem('access_token');
  const res = await fetch(`${API_BASE}/api/sap/map/correct`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`
    },
    body: JSON.stringify({ sourceSystem, sourceFieldName, sapFieldId, transformRule })
  });
  
  if (!res.ok) {
    const error = await res.json();
    throw new Error(error.detail || 'Correction failed');
  }
  
  return res.json();
}

export async function exportMappingsExcel(
  sourceSystem: string,
  targetObject: string,
  mappings: any[]
): Promise<{ blob: Blob; filename: string }> {
  const token = localStorage.getItem('access_token');
  const res = await fetch(`${API_BASE}/api/sap/map/export`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`
    },
    body: JSON.stringify({ sourceSystem, targetObject, mappings })
  });

  if (!res.ok) {
    const error = await res.json().catch(() => ({}));
    throw new Error(error.detail || 'Failed to export mapping Excel');
  }

  const blob = await res.blob();
  const disposition = res.headers.get('Content-Disposition') || '';
  const fnMatch = disposition.match(/filename="?([^"]+)"?/i);
  const filename = fnMatch?.[1] || `Mapping_${targetObject}_${sourceSystem}.xlsx`;
  return { blob, filename };
}

export async function uploadMappingFile(
  file: File,
  sourceSystem: string,
  targetObject: string,
  sourceHeaders: string[]
): Promise<{
  valid: boolean;
  total_rows: number;
  valid_count: number;
  error_count: number;
  errors: { row: number | string; source: string; target: string; reasons: string[] }[];
  mappings: any[];
}> {
  const token = localStorage.getItem('access_token');
  const formData = new FormData();
  formData.append('file', file);
  formData.append('source_system', sourceSystem);
  formData.append('target_object', targetObject);
  formData.append('source_headers', JSON.stringify(sourceHeaders));

  const res = await fetch(`${API_BASE}/api/sap/map/upload`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`
    },
    body: formData
  });

  if (!res.ok) {
    const error = await res.json().catch(() => ({}));
    throw new Error(error.detail || 'Failed to upload and validate mapping file');
  }

  return res.json();
}

export async function ai(prompt: string, aiLog: any[], maxTok = 1000): Promise<string> {
  const token = localStorage.getItem('access_token');
  const res = await fetch(`${API_BASE}/api/sap/prompt`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`
    },
    body: JSON.stringify({ prompt })
  });
  
  if (!res.ok) throw new Error('AI prompt failed');
  const data = await res.json();
  const text = data.content || '';
  
  aiLog.push({
    ts: new Date().toISOString(),
    p: prompt.slice(0, 120) + '…',
    r: text.slice(0, 250) + '…',
  });
  return text;
}

export function parseAI(t: string): Record<string, unknown> | Record<string, unknown>[] | null {
  const c = t.replace(/```json\s*/g, '').replace(/```\s*/g, '').trim();
  const a = c.search(/[[\{]/);
  const b = Math.max(c.lastIndexOf(']'), c.lastIndexOf('}')) + 1;
  try {
    return JSON.parse(c.slice(a, b));
  } catch {
    return null;
  }
}
