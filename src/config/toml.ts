// Minimal TOML subset parser/serializer for TraceWiki configuration.
// Supports tables, string/number/boolean values, and single-line arrays.

type TomlValue = string | number | boolean | TomlValue[];

function stripComment(line: string): string {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble && ch === '\\') {
      escaped = true;
      continue;
    }
    if (!inSingle && ch === '"') inDouble = !inDouble;
    else if (!inDouble && ch === "'") inSingle = !inSingle;
    else if (ch === '#' && !inDouble && !inSingle) return line.slice(0, i);
  }
  return line;
}

function parseValue(raw: string): TomlValue {
  const s = raw.trim();
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1);
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    const items: string[] = [];
    let cur = '';
    let inDouble = false;
    let inSingle = false;
    let escaped = false;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (escaped) {
        cur += ch;
        escaped = false;
        continue;
      }
      if (inDouble && ch === '\\') {
        cur += ch;
        escaped = true;
        continue;
      }
      if (!inSingle && ch === '"') inDouble = !inDouble;
      else if (!inDouble && ch === "'") inSingle = !inSingle;
      if (ch === ',' && !inDouble && !inSingle) {
        if (cur.trim()) items.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    if (cur.trim()) items.push(cur.trim());
    return items.map(parseValue);
  }
  const num = s.replace(/_/g, '');
  if (/^[+-]?\d+$/.test(num)) return Number.parseInt(num, 10);
  if (/^[+-]?\d+\.\d+$/.test(num)) return Number.parseFloat(num);
  // bare string fallback
  if (s === '') return '';
  return s;
}

export function parseToml(text: string): Record<string, any> {
  const root: Record<string, any> = {};
  let current: Record<string, any> = root;
  const lines = text.split(/\r?\n/);
  for (let rawLine of lines) {
    const line = stripComment(rawLine).trim();
    if (!line) continue;
    if (line.startsWith('[')) {
      if (line.startsWith('[[')) {
        // arrays of tables not needed for config
        continue;
      }
      const end = line.indexOf(']');
      const name = line.slice(1, end).trim();
      const parts = name.split('.').map((p) => p.trim().replace(/^["']|["']$/g, ''));
      let node: Record<string, any> = root;
      for (const part of parts) {
        if (!node[part] || typeof node[part] !== 'object' || Array.isArray(node[part])) node[part] = {};
        node = node[part];
      }
      current = node;
      continue;
    }
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const keyRaw = line.slice(0, eq).trim();
    const valueRaw = line.slice(eq + 1).trim();
    const keyParts = keyRaw.split('.').map((p) => p.trim().replace(/^["']|["']$/g, ''));
    let node = current;
    for (let i = 0; i < keyParts.length - 1; i++) {
      const p = keyParts[i];
      if (!node[p] || typeof node[p] !== 'object' || Array.isArray(node[p])) node[p] = {};
      node = node[p];
    }
    node[keyParts[keyParts.length - 1]] = parseValue(valueRaw);
  }
  return root;
}

function formatKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

function formatScalar(value: TomlValue): string {
  if (Array.isArray(value)) {
    return '[' + value.map((v) => formatScalar(v)).join(', ') + ']';
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

function isTable(v: unknown): v is Record<string, any> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function serializeToml(obj: Record<string, any>, prefix: string[] = []): string {
  const scalarLines: string[] = [];
  const tableEntries: [string, Record<string, any>][] = [];
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    if (isTable(value)) {
      tableEntries.push([key, value]);
    } else {
      scalarLines.push(`${formatKey(key)} = ${formatScalar(value as TomlValue)}`);
    }
  }
  let out = '';
  if (prefix.length > 0) {
    out += `[${prefix.map(formatKey).join('.')}]\n`;
  }
  if (scalarLines.length) out += scalarLines.join('\n') + '\n';
  if (prefix.length > 0 && scalarLines.length) out += '\n';
  for (const [key, value] of tableEntries) {
    const nested = serializeToml(value, [...prefix, key]);
    if (nested) out += nested;
  }
  return out;
}

export function setTomlPath(obj: Record<string, any>, dotted: string, value: any): void {
  const parts = dotted.split('.').filter(Boolean);
  let node = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    if (!isTable(node[p])) node[p] = {};
    node = node[p];
  }
  node[parts[parts.length - 1]] = value;
}

export function getTomlPath(obj: Record<string, any>, dotted: string): any {
  const parts = dotted.split('.').filter(Boolean);
  let node: any = obj;
  for (const p of parts) {
    if (!isTable(node) || !(p in node)) return undefined;
    node = node[p];
  }
  return node;
}
