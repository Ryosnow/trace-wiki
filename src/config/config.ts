import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TraceWikiError } from '../util/errors.ts';
import { ensureDirSafe } from '../util/paths.ts';
import { writeFileAtomic } from '../util/fs.ts';
import { parseToml, serializeToml, getTomlPath, setTomlPath } from './toml.ts';
import { defaultConfig, deepMerge } from './schema.ts';
import type { TraceWikiConfig } from './schema.ts';

export const DEFAULT_CONFIG_FILENAME = 'tracewiki.toml';

export function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

export function resolveRoot(explicit?: string | null): string {
  const chosen = explicit || process.env.TRACEWIKI_ROOT || process.env.TRACEWIKI_HOME || path.join(os.homedir(), '.tracewiki');
  return path.resolve(expandHome(chosen));
}

export function configPath(root: string): string {
  return path.join(root, DEFAULT_CONFIG_FILENAME);
}

export function configExists(root: string): boolean {
  return fs.existsSync(configPath(root));
}

export function loadConfig(root: string): TraceWikiConfig {
  const def = defaultConfig();
  const file = configPath(root);
  if (!fs.existsSync(file)) return def;
  let parsed: Record<string, any>;
  try {
    parsed = parseToml(fs.readFileSync(file, 'utf8'));
  } catch (err: any) {
    throw new TraceWikiError('CONFIG_INVALID', `failed to parse ${file}: ${err.message}`);
  }
  return deepMerge(def, parsed);
}

export function saveConfig(root: string, cfg: TraceWikiConfig): void {
  ensureDirSafe(root, 0o700);
  writeFileAtomic(configPath(root), serializeToml(cfg as any), 0o600);
}

export function initConfig(root: string, overrides: Record<string, any> = {}): TraceWikiConfig {
  if (!fs.existsSync(configPath(root))) {
    const cfg = deepMerge(defaultConfig(), overrides);
    saveConfig(root, cfg);
    return cfg;
  }
  const cfg = loadConfig(root);
  if (Object.keys(overrides).length) {
    const merged = deepMerge(cfg, overrides);
    saveConfig(root, merged);
    return merged;
  }
  return cfg;
}

export function parseConfigValue(raw: string): any {
  const s = raw.trim();
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null') return null;
  if (/^[+-]?\d+$/.test(s)) return Number.parseInt(s, 10);
  if (/^[+-]?\d+\.\d+$/.test(s)) return Number.parseFloat(s);
  if ((s.startsWith('[') && s.endsWith(']')) || (s.startsWith('"') && s.endsWith('"'))) {
    try {
      return JSON.parse(s);
    } catch {
      // fall through as string
    }
  }
  return raw;
}

export function setConfigValue(root: string, dotted: string, rawValue: string): { old: any; value: any; config: TraceWikiConfig } {
  const cfg = loadConfig(root) as any;
  const old = getTomlPath(cfg, dotted);
  if (old === undefined) {
    // Still allow novel keys? Validate top-level section exists for safety.
    const top = dotted.split('.')[0];
    if (!(top in cfg) && !['capture', 'privacy', 'models', 'schedule', 'policy', 'budget', 'layers', 'retention', 'promotion', 'freshness'].includes(top)) {
      throw new TraceWikiError('CONFIG_UNKNOWN_KEY', `unknown config key: ${dotted}`);
    }
  }
  const value = parseConfigValue(rawValue);
  if (dotted === 'policy.mode' && !['review', 'guarded-auto', 'auto'].includes(String(value))) {
    throw new TraceWikiError('CONFIG_INVALID', 'policy.mode must be review|guarded-auto|auto');
  }
  if (dotted === 'privacy.raw_mode' && !['original', 'redacted', 'off'].includes(String(value))) {
    throw new TraceWikiError('CONFIG_INVALID', 'privacy.raw_mode must be original|redacted|off');
  }
  setTomlPath(cfg, dotted, value);
  saveConfig(root, cfg);
  return { old, value, config: cfg };
}

export function maskedConfigText(root: string): string {
  return serializeToml(loadConfig(root) as any);
}

export function resolveConfigPaths(cfg: TraceWikiConfig): string[] {
  return [
    ...cfg.capture.claude_code_paths,
    ...cfg.capture.codex_paths,
    ...cfg.capture.opencode_paths,
  ].map(expandHome);
}
