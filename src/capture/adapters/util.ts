export function normalizeTimestamp(value: any, fallback: string): string {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value < 1e12 ? value * 1000 : value;
    return new Date(ms).toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const t = Date.parse(value);
    if (Number.isFinite(t)) return new Date(t).toISOString();
  }
  return fallback;
}

export function tryParseJson(value: any): any {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

export function contentToText(value: any): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map((v) => {
      if (typeof v === 'string') return v;
      if (v && typeof v === 'object') {
        if (typeof v.text === 'string') return v.text;
        if (typeof v.content === 'string') return v.content;
        return JSON.stringify(v);
      }
      return '';
    }).join('\n');
  }
  if (value && typeof value === 'object') return JSON.stringify(value);
  return value === undefined || value === null ? '' : String(value);
}
