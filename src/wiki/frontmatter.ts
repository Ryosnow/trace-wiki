import { TraceWikiError } from '../util/errors.ts';

export interface ParsedFrontmatter {
  data: Record<string, any>;
  body: string;
  raw: string;
  frontmatterText: string;
  bodyStartLine: number;
}

function indentOf(line: string): number {
  let n = 0;
  while (n < line.length && line[n] === ' ') n++;
  return n;
}

function isBlank(line: string): boolean {
  return line.trim() === '' || line.trim().startsWith('#');
}

function splitKeyValue(content: string): [string, string] | null {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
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
    else if (ch === ':' && !inDouble && !inSingle) {
      const next = content[i + 1];
      if (next === undefined || next === ' ' || next === '\t') {
        const key = content.slice(0, i).trim().replace(/^["']|["']$/g, '');
        return [key, content.slice(i + 1).trim()];
      }
    }
  }
  return null;
}

function splitInline(value: string, sep = ','): string[] {
  const items: string[] = [];
  let cur = '';
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let depth = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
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
    if (!inDouble && !inSingle) {
      if (ch === '[' || ch === '{') depth++;
      else if (ch === ']' || ch === '}') depth--;
      if (ch === sep && depth === 0) {
        items.push(cur);
        cur = '';
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim() !== '') items.push(cur);
  return items;
}

export function parseYamlScalar(raw: string): any {
  const s = raw.trim();
  if (s === '' || s === 'null' || s === '~') return null;
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitInline(inner).map((part) => parseYamlScalar(part));
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return {};
    const obj: Record<string, any> = {};
    for (const part of splitInline(inner)) {
      const kv = splitKeyValue(part.trim());
      if (kv) obj[kv[0]] = parseYamlScalar(kv[1]);
    }
    return obj;
  }
  if (/^[+-]?\d+$/.test(s)) return Number.parseInt(s, 10);
  if (/^[+-]?\d+\.\d+$/.test(s)) return Number.parseFloat(s);
  return s;
}

function skipBlank(lines: string[], i: number): number {
  while (i < lines.length && isBlank(lines[i])) i++;
  return i;
}

function parseBlock(lines: string[], start: number, indent: number): [any, number] {
  let i = skipBlank(lines, start);
  if (i >= lines.length) return [null, i];
  const line = lines[i];
  const ind = indentOf(line);
  const content = line.slice(ind);
  if (ind < indent) return [null, i];
  if (content === '-' || content.startsWith('- ')) {
    return parseSequence(lines, i, ind);
  }
  return parseMap(lines, i, ind);
}

function parseBlockScalar(lines: string[], start: number, parentIndent: number, folded: boolean): [string, number] {
  let i = start;
  const collected: string[] = [];
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') {
      collected.push('');
      i++;
      continue;
    }
    const ind = indentOf(line);
    if (ind <= parentIndent) break;
    collected.push(line);
    i++;
  }
  const nonEmpty = collected.filter((l) => l.trim() !== '');
  const minIndent = nonEmpty.reduce((min, l) => Math.min(min, indentOf(l)), Infinity);
  const stripped = collected.map((l) => (l.trim() === '' ? '' : l.slice(minIndent)));
  let text: string;
  if (folded) {
    text = stripped.join(' ').replace(/ {2,}/g, ' ');
  } else {
    text = stripped.join('\n');
  }
  return [text.replace(/\s+$/, ''), i];
}

function parseSequence(lines: string[], start: number, indent: number): [any[], number] {
  const arr: any[] = [];
  let i = start;
  while (i < lines.length) {
    i = skipBlank(lines, i);
    if (i >= lines.length) break;
    const line = lines[i];
    const ind = indentOf(line);
    if (ind < indent) break;
    if (ind !== indent) break;
    const content = line.slice(ind);
    if (!(content === '-' || content.startsWith('- '))) break;
    let rest = content === '-' ? '' : content.slice(2);
    rest = rest.trimStart();
    i++;
    if (rest === '') {
      const j = skipBlank(lines, i);
      if (j < lines.length && indentOf(lines[j]) > indent) {
        const [val, next] = parseBlock(lines, j, indentOf(lines[j]));
        arr.push(val);
        i = next;
      } else {
        arr.push(null);
      }
      continue;
    }
    const kv = splitKeyValue(rest);
    if (!kv) {
      arr.push(parseYamlScalar(rest));
      continue;
    }
    // Array item that is a map; continuation lines are indented at least indent+2.
    const mapIndent = indent + 2;
    const obj: Record<string, any> = {};
    const [firstKey, firstRest] = kv;
    if (firstRest === '') {
      const j = skipBlank(lines, i);
      if (j < lines.length && indentOf(lines[j]) > mapIndent) {
        const [val, next] = parseBlock(lines, j, indentOf(lines[j]));
        obj[firstKey] = val;
        i = next;
      } else {
        obj[firstKey] = null;
      }
    } else if (firstRest === '|' || firstRest === '>') {
      const [val, next] = parseBlockScalar(lines, i, indent, firstRest === '>');
      obj[firstKey] = val;
      i = next;
    } else {
      obj[firstKey] = parseYamlScalar(firstRest);
    }
    const j = skipBlank(lines, i);
    if (j < lines.length && indentOf(lines[j]) > indent) {
      const nextIndent = indentOf(lines[j]);
      // Sibling keys of the same array item.
      const [restObj, next] = parseMap(lines, j, nextIndent);
      for (const [k, v] of Object.entries(restObj)) obj[k] = v;
      i = next;
    }
    arr.push(obj);
  }
  return [arr, i];
}

function parseMap(lines: string[], start: number, indent: number): [Record<string, any>, number] {
  const obj: Record<string, any> = {};
  let i = start;
  while (i < lines.length) {
    i = skipBlank(lines, i);
    if (i >= lines.length) break;
    const line = lines[i];
    const ind = indentOf(line);
    if (ind < indent) break;
    if (ind > indent) {
      // Unexpected extra indentation: consume into previous key if possible, else error.
      throw new TraceWikiError('FRONTMATTER_INVALID', `unexpected indentation in frontmatter: ${line}`);
    }
    const content = line.slice(ind);
    if (content === '-' || content.startsWith('- ')) break;
    const kv = splitKeyValue(content);
    if (!kv) {
      throw new TraceWikiError('FRONTMATTER_INVALID', `invalid frontmatter line: ${line}`);
    }
    const [key, rest] = kv;
    i++;
    if (rest === '' || rest.startsWith('#')) {
      const j = skipBlank(lines, i);
      if (j < lines.length && indentOf(lines[j]) > indent) {
        const [val, next] = parseBlock(lines, j, indentOf(lines[j]));
        obj[key] = val;
        i = next;
      } else {
        obj[key] = null;
      }
    } else if (rest === '|' || rest === '>') {
      const [val, next] = parseBlockScalar(lines, i, indent, rest === '>');
      obj[key] = val;
      i = next;
    } else {
      obj[key] = parseYamlScalar(rest);
    }
  }
  return [obj, i];
}

export function parseFrontmatter(text: string): ParsedFrontmatter {
  const normalized = text.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n') && normalized !== '---') {
    throw new TraceWikiError('FRONTMATTER_INVALID', 'file does not start with YAML frontmatter');
  }
  const lines = normalized.split('\n');
  let endIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---') {
      endIdx = i;
      break;
    }
  }
  if (endIdx < 0) throw new TraceWikiError('FRONTMATTER_INVALID', 'unterminated YAML frontmatter');
  const fmLines = lines.slice(1, endIdx);
  const [data] = parseMap(fmLines, 0, 0);
  const bodyLines = lines.slice(endIdx + 1);
  const body = bodyLines.join('\n').replace(/^\n/, '');
  return {
    data,
    body,
    raw: normalized,
    frontmatterText: fmLines.join('\n'),
    bodyStartLine: endIdx + 2,
  };
}

function scalarLooksSafe(s: string): boolean {
  if (s === '') return false;
  if (/^(true|false|null|~|yes|no|on|off)$/i.test(s)) return false;
  if (/^[+-]?\d+(\.\d+)?$/.test(s)) return false;
  if (/\s/.test(s)) return false;
  if (/^[\[\]{}#&*!|>'"%@`]/.test(s)) return false;
  if (/[#:]/.test(s) && !/^[A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+$/.test(s)) return false;
  return /^[A-Za-z0-9_./:@+-]+$/.test(s);
}

export function formatYamlScalar(value: any): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
  const s = String(value);
  if (scalarLooksSafe(s)) return s;
  return JSON.stringify(s);
}

function renderNested(key: string, value: any, indent: string, out: string[]): void {
  if (value === null || value === undefined) {
    out.push(`${indent}${key}: null`);
    return;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      out.push(`${indent}${key}: []`);
      return;
    }
    out.push(`${indent}${key}:`);
    for (const item of value) {
      if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
        const entries = Object.entries(item as Record<string, any>);
        if (entries.length === 0) {
          out.push(`${indent}  - {}`);
          continue;
        }
        let first = true;
        for (const [ik, iv] of entries) {
          const prefix = first ? `${indent}  - ` : `${indent}    `;
          first = false;
          if (iv !== null && typeof iv === 'object') {
            const sub: string[] = [];
            renderNested(ik, iv, '', sub);
            // flatten first line onto "- key: ..." if simple
            if (Array.isArray(iv)) {
              if (iv.length === 0) {
                out.push(`${prefix}${ik}: []`);
              } else if (iv.every((x) => x === null || typeof x !== 'object')) {
                out.push(`${prefix}${ik}: [${iv.map(formatYamlScalar).join(', ')}]`);
              } else {
                out.push(`${prefix}${ik}:`);
                for (const subItem of iv) {
                  if (subItem && typeof subItem === 'object') {
                    const kv = Object.entries(subItem as Record<string, any>);
                    let sf = true;
                    for (const [sk, sv] of kv) {
                      const sp = sf ? `${indent}      - ` : `${indent}        `;
                      sf = false;
                      out.push(`${sp}${sk}: ${Array.isArray(sv) && sv.length === 0 ? '[]' : formatYamlScalar(sv)}`);
                    }
                  } else {
                    out.push(`${indent}      - ${formatYamlScalar(subItem)}`);
                  }
                }
              }
            } else {
              // nested map inside array item
              out.push(`${prefix}${ik}:`);
              renderMap(iv as Record<string, any>, indent + '      ', out);
            }
          } else {
            out.push(`${prefix}${ik}: ${formatYamlScalar(iv)}`);
          }
        }
      } else {
        out.push(`${indent}  - ${formatYamlScalar(item)}`);
      }
    }
    return;
  }
  if (typeof value === 'object') {
    out.push(`${indent}${key}:`);
    renderMap(value as Record<string, any>, indent + '  ', out);
    return;
  }
  out.push(`${indent}${key}: ${formatYamlScalar(value)}`);
}

function renderMap(obj: Record<string, any>, indent: string, out: string[]): void {
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    renderNested(key, value, indent, out);
  }
}

export function stringifyFrontmatter(data: Record<string, any>, body: string): string {
  const out: string[] = ['---'];
  renderMap(data, '', out);
  out.push('---');
  const cleanBody = body.startsWith('\n') ? body.slice(1) : body;
  return out.join('\n') + '\n' + cleanBody + (cleanBody.endsWith('\n') ? '' : '\n');
}
