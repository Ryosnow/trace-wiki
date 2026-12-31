import { TraceWikiError } from '../util/errors.ts';

export interface ParsedQuery {
  raw: string;
  mode: 'literal' | 'regex' | 'all';
  terms: string[];
  any: boolean;
}

const MAX_TERMS = 8;
const MAX_QUERY_BYTES = 512;
const MAX_TERM_BYTES = 128;
const MAX_REGEX_BYTES = 256;

export function parseQuery(rawInput: string, opts: { regex?: boolean; any?: boolean; all?: boolean; metadataFilter?: boolean } = {}): ParsedQuery {
  const raw = rawInput ?? '';
  if (opts.regex) {
    if (!raw) throw new TraceWikiError('EMPTY_QUERY', 'query is empty');
    if (Buffer.byteLength(raw, 'utf8') > MAX_REGEX_BYTES) {
      throw new TraceWikiError('QUERY_INVALID', `regex exceeds ${MAX_REGEX_BYTES} bytes`);
    }
    try {
      new RegExp(raw, 'i');
    } catch (err: any) {
      throw new TraceWikiError('QUERY_INVALID', `invalid regex: ${err.message}`);
    }
    return { raw, mode: 'regex', terms: [raw], any: false };
  }
  const terms: string[] = [];
  let cur = '';
  let inQuote = false;
  const flush = () => {
    const t = cur.trim();
    if (t) terms.push(t);
    cur = '';
  };
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '"') {
      inQuote = !inQuote;
      continue;
    }
    if (!inQuote && /\s/.test(ch)) {
      flush();
      continue;
    }
    cur += ch;
  }
  if (inQuote) throw new TraceWikiError('QUERY_INVALID', 'unterminated quoted phrase in query');
  flush();
  if (terms.length === 0) {
    if (opts.all && opts.metadataFilter) {
      return { raw, mode: 'all', terms: [], any: false };
    }
    throw new TraceWikiError('EMPTY_QUERY', 'query is empty; provide keywords or use --all with a metadata filter');
  }
  if (terms.length > MAX_TERMS) {
    throw new TraceWikiError('QUERY_TOO_BROAD', `query has ${terms.length} terms; maximum is ${MAX_TERMS}`);
  }
  if (Buffer.byteLength(raw, 'utf8') > MAX_QUERY_BYTES) {
    throw new TraceWikiError('QUERY_INVALID', `query exceeds ${MAX_QUERY_BYTES} bytes`);
  }
  for (const term of terms) {
    if (Buffer.byteLength(term, 'utf8') > MAX_TERM_BYTES) {
      throw new TraceWikiError('QUERY_INVALID', `query term exceeds ${MAX_TERM_BYTES} bytes`);
    }
  }
  return { raw, mode: 'literal', terms, any: !!opts.any };
}
