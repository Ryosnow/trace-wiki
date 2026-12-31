import { TraceWikiError } from './errors.ts';

export const BOOLEAN_FLAGS = new Set([
  'json', 'knowledge', 'memory', 'any', 'regex', 'include-stale', 'include-disputed',
  'include-deprecated', 'include-hypothesis', 'yes', 'dry-run', 'all', 'once',
  'rewrite-history', 'help', 'version', 'force', 'offline', 'skip-capture',
  'allow-source', 'no-color', 'verbose', 'with-examples', 'with-mcp', 'fix', 'exclude-raw', 'exclude-hypothesis', 'apply',
]);

export interface ParsedArgs {
  positionals: string[];
  options: Record<string, string | boolean | string[]>;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const options: Record<string, string | boolean | string[]> = {};
  let i = 0;
  let afterDashDash = false;
  while (i < argv.length) {
    const arg = argv[i];
    if (afterDashDash) {
      positionals.push(arg);
      i++;
      continue;
    }
    if (arg === '--') {
      afterDashDash = true;
      i++;
      continue;
    }
    if (arg.startsWith('--')) {
      const body = arg.slice(2);
      const eq = body.indexOf('=');
      if (eq >= 0) {
        const key = body.slice(0, eq);
        const value = body.slice(eq + 1);
        setOption(options, key, value);
        i++;
        continue;
      }
      const key = body;
      if (BOOLEAN_FLAGS.has(key)) {
        setOption(options, key, true);
        i++;
        continue;
      }
      const next = argv[i + 1];
      if (next === undefined) {
        setOption(options, key, true);
        i++;
      } else {
        setOption(options, key, next);
        i += 2;
      }
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      // Support short aliases used in docs: -n, -h, -l
      const key = arg.slice(1);
      const alias: Record<string, string> = { h: 'help', j: 'json' };
      const mapped = alias[key] ?? key;
      if (BOOLEAN_FLAGS.has(mapped)) {
        setOption(options, mapped, true);
        i++;
      } else {
        const next = argv[i + 1];
        if (next === undefined) {
          setOption(options, mapped, true);
          i++;
        } else {
          setOption(options, mapped, next);
          i += 2;
        }
      }
      continue;
    }
    positionals.push(arg);
    i++;
  }
  return { positionals, options };
}

function setOption(options: Record<string, string | boolean | string[]>, key: string, value: string | boolean): void {
  if (key in options) {
    const prev = options[key];
    if (Array.isArray(prev)) prev.push(value);
    else options[key] = [prev, value];
  } else {
    options[key] = value;
  }
}

export function optString(options: ParsedArgs['options'], key: string, fallback: string | null = null): string | null {
  const v = options[key];
  if (v === undefined) return fallback;
  if (Array.isArray(v)) return String(v[v.length - 1]);
  if (v === true) return '';
  return String(v);
}

export function optBool(options: ParsedArgs['options'], key: string): boolean {
  const v = options[key];
  if (v === undefined) return false;
  if (v === false) return false;
  if (Array.isArray(v)) return v.some((x) => x === true || x === 'true' || x === '1');
  return v === true || v === 'true' || v === '1';
}

export function optInt(options: ParsedArgs['options'], key: string, fallback: number): number {
  const s = optString(options, key);
  if (s === null || s === '') return fallback;
  const n = Number(s);
  if (!Number.isFinite(n)) throw new TraceWikiError('USAGE', `option --${key} must be a number`);
  return Math.trunc(n);
}

export function requirePositional(args: ParsedArgs, index: number, name: string): string {
  const v = args.positionals[index];
  if (v === undefined) throw new TraceWikiError('USAGE', `missing argument: ${name}`);
  return v;
}
