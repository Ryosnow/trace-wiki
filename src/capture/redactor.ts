export interface RedactionResult {
  text: string;
  redactions: string[];
}

interface Rule {
  name: string;
  apply: (text: string, extraDeny: string[]) => string;
}

function replaceWithRule(input: string, re: RegExp, name: string, replacer?: (match: string, ...groups: any[]) => string): { text: string; hit: boolean } {
  let hit = false;
  const text = input.replace(re, (...args: any[]) => {
    const match = args[0] as string;
    if (match.includes(`[REDACTED:${name}]`)) return match;
    const next = replacer ? replacer(...args) : `[REDACTED:${name}]`;
    if (next !== match) hit = true;
    return next;
  });
  return { text, hit };
}

function applyRules(input: string, extraDeny: string[] = []): RedactionResult {
  if (typeof input !== 'string' || input === '') return { text: input, redactions: [] };
  let text = input;
  const rules: string[] = [];
  const mark = (name: string, r: { text: string; hit: boolean }) => {
    text = r.text;
    if (r.hit && !rules.includes(name)) rules.push(name);
  };

  // Denylist literal values (user-configured secrets / workspace terms).
  for (const item of extraDeny) {
    if (!item) continue;
    const escaped = item.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(escaped, 'g');
    const before = text;
    text = text.replace(re, '[REDACTED:DENYLIST]');
    if (text !== before && !rules.includes('DENYLIST')) rules.push('DENYLIST');
  }

  mark('PRIVATE_KEY', replaceWithRule(text, /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, 'PRIVATE_KEY'));
  mark('JWT', replaceWithRule(text, /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g, 'JWT'));
  mark('BEARER_TOKEN', replaceWithRule(text, /\bBearer\s+[A-Za-z0-9._~+\/=-]{8,}/gi, 'BEARER_TOKEN'));
  mark('API_KEY_PREFIX', replaceWithRule(
    text,
    /\b(?:sk-[A-Za-z0-9_-]{12,}|sk-ant-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{25,}|xox[abprs]-[A-Za-z0-9-]{10,})\b/g,
    'API_KEY_PREFIX',
  ));
  mark('CONNECTION_PASSWORD', replaceWithRule(
    text,
    /((?:postgres(?:ql)?|mysql|mariadb|redis|mongodb(?:\+srv)?|amqp|https?):\/\/[^:\/\s@]+:)([^@\s/]+)(@)/gi,
    'CONNECTION_PASSWORD',
    (_m: string, p1: string, _p2: string, p3: string) => `${p1}[REDACTED:CONNECTION_PASSWORD]${p3}`,
  ));
  mark('COOKIE', replaceWithRule(
    text,
    /((?:set-)?cookie\s*:\s*)[^\r\n]+/gi,
    'COOKIE',
    (_m: string, p1: string) => `${p1}[REDACTED:COOKIE]`,
  ));
  mark('GENERIC_API_KEY', replaceWithRule(
    text,
    /(\b(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|refresh[_-]?token|id[_-]?token|token|secret|client[_-]?secret|password|passwd|pwd)["']?\s*[:=]\s*["']?)([^\s"',;}\]]{4,})/gi,
    'GENERIC_API_KEY',
    (match: string, p1: string, p2: string) => {
      if (p2.startsWith('[REDACTED:') || p1.includes('redact')) return match;
      if (/^(true|false|null|none|undefined)$/i.test(p2)) return match;
      return `${p1}[REDACTED:GENERIC_API_KEY]`;
    },
  ));
  mark('EMAIL', replaceWithRule(text, /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, 'EMAIL'));
  mark('PHONE', replaceWithRule(text, /(?<![A-Za-z0-9_])(?:\+?\d{1,3}[\s-]?)?(?:1[3-9]\d{9}|\d{3}[-.\s]\d{3}[-.\s]\d{4})(?![A-Za-z0-9_])/g, 'PHONE'));
  return { text, redactions: rules };
}

export function redactString(input: string, extraDeny: string[] = []): RedactionResult {
  return applyRules(input, extraDeny);
}

export function redactValue<T>(value: T, extraDeny: string[] = []): { value: T; redactions: string[] } {
  const rules = new Set<string>();
  const walk = (v: any): any => {
    if (typeof v === 'string') {
      const r = redactString(v, extraDeny);
      for (const rule of r.redactions) rules.add(rule);
      return r.text;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const out: Record<string, any> = {};
      for (const [k, val] of Object.entries(v)) out[k] = walk(val);
      return out;
    }
    return v;
  };
  const redacted = walk(value);
  return { value: redacted, redactions: [...rules].sort() };
}

export function detectSensitive(text: string, extraDeny: string[] = []): string[] {
  const result = redactString(text, extraDeny);
  return result.redactions;
}


// Return actual matched sensitive substrings (in-memory only; callers must never log them).
export function findSensitiveMatches(input: string, extraDeny: string[] = []): { rule: string; value: string }[] {
  const out: { rule: string; value: string }[] = [];
  if (typeof input !== 'string' || input === '') return out;
  const addMatches = (rule: string, re: RegExp) => {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    let guard = 0;
    while ((m = re.exec(input)) !== null && guard++ < 500) {
      const val = m[0];
      if (val && !val.includes('[REDACTED:')) out.push({ rule, value: val });
      if (re.lastIndex === m.index) re.lastIndex++;
    }
  };
  for (const item of extraDeny) {
    if (!item) continue;
    let idx = 0;
    while ((idx = input.indexOf(item, idx)) >= 0) {
      out.push({ rule: 'DENYLIST', value: item });
      idx += item.length;
    }
  }
  addMatches('PRIVATE_KEY', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g);
  addMatches('JWT', /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g);
  addMatches('BEARER_TOKEN', /\bBearer\s+[A-Za-z0-9._~+\/=-]{8,}/gi);
  addMatches('API_KEY_PREFIX', /\b(?:sk-[A-Za-z0-9_-]{12,}|sk-ant-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{25,}|xox[abprs]-[A-Za-z0-9-]{10,})\b/g);
  addMatches('GENERIC_API_KEY', /(\b(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|refresh[_-]?token|id[_-]?token|token|secret|client[_-]?secret|password|passwd|pwd)["']?\s*[:=]\s*["']?)([^\s"',;}\]]{4,})/gi);
  addMatches('EMAIL', /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g);
  addMatches('PHONE', /(?<![A-Za-z0-9_])(?:\+?\d{1,3}[\s-]?)?(?:1[3-9]\d{9}|\d{3}[-.\s]\d{3}[-.\s]\d{4})(?![A-Za-z0-9_])/g);
  return out.filter((x) => !x.value.includes('[REDACTED:'));
}
