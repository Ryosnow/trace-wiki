import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TraceWikiError } from '../util/errors.ts';
import { ensureDirSafe } from '../util/paths.ts';
import { writeFileAtomic, writeJsonAtomic, readJsonIfExists, readTextIfExists, removeFileIfExists } from '../util/fs.ts';
import { sha256Hex } from '../util/ids.ts';
import { nowIso } from '../util/time.ts';
import { unifiedDiff } from '../util/diff.ts';

export type InstallKind = 'skill' | 'mcp';

export interface InstallOptions {
  root: string;
  agents?: string[];
  name?: string;
  dryRun?: boolean;
  withMcp?: boolean;
  clientHome?: string;
  nodePath?: string;
  cliPath?: string;
  skillPath?: string;
}

export interface InstallChange {
  kind?: InstallKind;
  client: string;
  file: string;
  pointer: string;
  base_sha256: string | null;
  installed_sha256: string;
  created_at?: string;
}

export function resolveCliPath(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidate = path.resolve(here, '../../bin/tracewiki');
    if (fs.existsSync(candidate)) return candidate;
  } catch { /* ignore */ }
  return path.resolve(process.argv[1] || 'bin/tracewiki');
}

export function resolveSkillSourcePath(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidate = path.resolve(here, '../../skills/tracewiki/SKILL.md');
    if (fs.existsSync(candidate)) return candidate;
  } catch { /* ignore */ }
  const cli = resolveCliPath();
  const candidate = path.resolve(path.dirname(cli), '../skills/tracewiki/SKILL.md');
  if (fs.existsSync(candidate)) return candidate;
  return candidate;
}

export function clientSkillPath(client: string, home: string): string {
  if (client === 'claude-code' || client === 'claude') return path.join(home, '.claude', 'skills', 'tracewiki', 'SKILL.md');
  if (client === 'codex') return path.join(home, '.codex', 'skills', 'tracewiki', 'SKILL.md');
  if (client === 'opencode') return path.join(home, '.config', 'opencode', 'skills', 'tracewiki', 'SKILL.md');
  throw new TraceWikiError('USAGE', `unknown agent client: ${client}`);
}

export function clientConfigPath(client: string, home: string): string {
  if (client === 'claude-code' || client === 'claude') return path.join(home, '.claude.json');
  if (client === 'codex') return path.join(home, '.codex', 'config.toml');
  if (client === 'opencode') return opencodeConfigPath(home);
  throw new TraceWikiError('USAGE', `unknown agent client: ${client}`);
}

// OpenCode 2 reads opencode.jsonc. Keep an existing opencode.json if that is all the user has.
function opencodeConfigPath(home: string): string {
  const dir = path.join(home, '.config', 'opencode');
  const jsonc = path.join(dir, 'opencode.jsonc');
  const json = path.join(dir, 'opencode.json');
  if (fs.existsSync(jsonc)) return jsonc;
  if (fs.existsSync(json)) return json;
  return jsonc;
}

function normalizeAgent(a: string): string {
  if (a === 'claude' || a === 'claude-code' || a === 'claudecode') return 'claude-code';
  if (a === 'codex') return 'codex';
  if (a === 'opencode' || a === 'open-code') return 'opencode';
  throw new TraceWikiError('USAGE', `unknown agent client: ${a}`);
}

function stripJsonComments(text: string): string {
  let out = '';
  let inStr = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; out += ch; continue; }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += ch;
  }
  // Remove trailing commas before } or ].
  return out.replace(/,\s*([}\]])/g, '$1');
}

function parseJsonConfig(text: string | null): Record<string, any> {
  if (text === null || !text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    try {
      return JSON.parse(stripJsonComments(text));
    } catch (err: any) {
      throw new TraceWikiError('CONFIG_INVALID', `existing client config is not valid JSON/JSONC: ${err.message}`);
    }
  }
}

function mcpCommandFor(root: string, opts: InstallOptions): { node: string; cli: string; args: string[] } {
  const node = path.resolve(opts.nodePath || process.execPath);
  const cli = path.resolve(opts.cliPath || resolveCliPath());
  return { node, cli, args: [cli, 'mcp', 'serve', '--root', path.resolve(root)] };
}

function backupOriginal(root: string, file: string, content: string, hash: string, stamp: string): string {
  const backupDir = path.join(root, '.tracewiki', 'backups', 'install', stamp.replace(/[:.]/g, '-'));
  ensureDirSafe(backupDir, 0o700);
  const backupFile = path.join(backupDir, `${hash.slice(0, 12)}-${path.basename(file)}`);
  if (!fs.existsSync(backupFile)) writeFileAtomic(backupFile, content, 0o600);
  return backupFile;
}

function updateClaudeJson(text: string | null, root: string, name: string, opts: InstallOptions): string {
  const obj = parseJsonConfig(text);
  if (obj.mcpServers === undefined) obj.mcpServers = {};
  if (typeof obj.mcpServers !== 'object' || obj.mcpServers === null || Array.isArray(obj.mcpServers)) {
    throw new TraceWikiError('CONFIG_INVALID', 'existing mcpServers is not an object');
  }
  const cmd = mcpCommandFor(root, opts);
  obj.mcpServers[name] = { command: cmd.node, args: cmd.args };
  return JSON.stringify(obj, null, 2) + '\n';
}

function removeClaudeJson(text: string, name: string): string {
  const obj = parseJsonConfig(text);
  if (obj.mcpServers && typeof obj.mcpServers === 'object') {
    delete obj.mcpServers[name];
        if (Object.keys(obj.mcpServers).length === 0) delete obj.mcpServers;
  }
  return JSON.stringify(obj, null, 2) + '\n';
}

function opencodeServers(obj: Record<string, any>): Record<string, any> {
  if (!obj.mcp || typeof obj.mcp !== 'object' || Array.isArray(obj.mcp)) obj.mcp = {};
  if (!obj.mcp.servers || typeof obj.mcp.servers !== 'object' || Array.isArray(obj.mcp.servers)) obj.mcp.servers = {};
  return obj.mcp.servers;
}

function updateOpencodeJson(text: string | null, root: string, name: string, opts: InstallOptions): string {
  const obj = parseJsonConfig(text);
  const servers = opencodeServers(obj);
  const cmd = mcpCommandFor(root, opts);
  // OpenCode 2 rejects `enabled`. Omit it; `disabled: true` is how that client turns a server off.
  servers[name] = { type: 'local', command: [cmd.node, ...cmd.args] };
  return JSON.stringify(obj, null, 2) + '\n';
}

function removeOpencodeJson(text: string, name: string): string {
  const obj = parseJsonConfig(text);
  if (obj.mcp && typeof obj.mcp === 'object' && obj.mcp.servers && typeof obj.mcp.servers === 'object') {
    delete obj.mcp.servers[name];
    if (Object.keys(obj.mcp.servers).length === 0) delete obj.mcp.servers;
    if (Object.keys(obj.mcp).length === 0) delete obj.mcp;
  }
  return JSON.stringify(obj, null, 2) + '\n';
}

function codexSection(name: string, root: string, opts: InstallOptions): string {
  const cmd = mcpCommandFor(root, opts);
  return `[mcp_servers.${name}]\ncommand = ${JSON.stringify(cmd.node)}\nargs = [${cmd.args.map((a) => JSON.stringify(a)).join(', ')}]\n`;
}

function updateCodexToml(text: string | null, root: string, name: string, opts: InstallOptions): string {
  const existing = text ?? '';
  const header = `[mcp_servers.${name}]`;
  const lines = existing.split('\n');
  const start = lines.findIndex((l) => l.trim() === header);
  const block = codexSection(name, root, opts);
  if (start >= 0) {
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i++) {
      if (/^\s*\[[^\]]+\]\s*$/.test(lines[i])) { end = i; break; }
    }
    const before = lines.slice(0, start).join('\n');
    const after = lines.slice(end).join('\n');
    return [before, block.trimEnd(), after].filter((x) => x !== '').join('\n') + '\n';
  }
  const trimmed = existing.replace(/\s+$/, '');
  return (trimmed ? trimmed + '\n\n' : '') + block;
}

function removeCodexToml(text: string, name: string): string {
  const header = `[mcp_servers.${name}]`;
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.trim() === header);
  if (start < 0) return text;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*\[[^\]]+\]\s*$/.test(lines[i])) { end = i; break; }
  }
  const before = lines.slice(0, start);
  const after = lines.slice(end);
  return [...before, ...after].join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '');
}

function transformForClient(client: string, text: string | null, root: string, name: string, opts: InstallOptions): string {
  if (client === 'claude-code') return updateClaudeJson(text, root, name, opts);
  if (client === 'codex') return updateCodexToml(text, root, name, opts);
  if (client === 'opencode') return updateOpencodeJson(text, root, name, opts);
  throw new TraceWikiError('USAGE', `unsupported client: ${client}`);
}

function removeFromClient(client: string, text: string, name: string): string {
  if (client === 'claude-code') return removeClaudeJson(text, name);
  if (client === 'codex') return removeCodexToml(text, name);
  if (client === 'opencode') return removeOpencodeJson(text, name);
  throw new TraceWikiError('USAGE', `unsupported client: ${client}`);
}

function pointerFor(client: string, name: string): string {
  if (client === 'claude-code') return `/mcpServers/${name}`;
  if (client === 'codex') return `/mcp_servers/${name}`;
  if (client === 'opencode') return `/mcp/servers/${name}`;
  return `/${name}`;
}

function skillPointer(): string {
  return '/skills/tracewiki/SKILL.md';
}

function kindOf(change: InstallChange): InstallKind {
  if (change.kind === 'skill' || change.kind === 'mcp') return change.kind;
  if (change.pointer === skillPointer() || change.pointer?.startsWith('/skills/')) return 'skill';
  return 'mcp';
}

function loadSkillContent(opts: InstallOptions): string {
  const source = opts.skillPath ? path.resolve(opts.skillPath) : resolveSkillSourcePath();
  try {
    return fs.readFileSync(source, 'utf8');
  } catch (err: any) {
    throw new TraceWikiError('SKILL_SOURCE_MISSING', `cannot read skill source ${source}: ${err.message}`);
  }
}

export function manifestPath(root: string): string {
  return path.join(root, 'install-manifest.json');
}

export function loadManifest(root: string): any {
  return readJsonIfExists(manifestPath(root)) || { manifest_version: 1, package_version: '0.1.0', root: path.resolve(root), changes: [] };
}

export function installIntegrations(opts: InstallOptions): any {
  const root = path.resolve(opts.root);
  const home = path.resolve(opts.clientHome || os.homedir());
  const name = opts.name || 'tracewiki';
  const agents = (opts.agents && opts.agents.length ? opts.agents : ['claude-code', 'codex', 'opencode']).map(normalizeAgent);
  const manifest = loadManifest(root);
  const changes: InstallChange[] = Array.isArray(manifest.changes) ? manifest.changes.slice() : [];
  const results: any[] = [];
  const stamp = nowIso();
  const cmd = mcpCommandFor(root, opts);
  const skillContent = loadSkillContent(opts);
  const skillHash = sha256Hex(skillContent);
  const skillSource = opts.skillPath ? path.resolve(opts.skillPath) : resolveSkillSourcePath();

  for (const client of agents) {
    // 1) Skill file (always installed; default integration mode).
    const skillFile = clientSkillPath(client, home);
    const skillPointerVal = skillPointer();
    const skillOriginal = readTextIfExists(skillFile);
    const skillCurrentHash = skillOriginal === null ? null : sha256Hex(skillOriginal);
    const skillIdx = changes.findIndex((c) => kindOf(c) === 'skill' && c.client === client && c.file === skillFile && c.pointer === skillPointerVal);
    const prevSkill = skillIdx >= 0 ? changes[skillIdx] : null;
    const skillRel = path.relative(root, skillFile).startsWith('..') ? skillFile : path.relative(root, skillFile);
    const skillDiff = unifiedDiff(`a/${skillRel}`, skillOriginal ?? '', `b/${skillRel}`, skillContent);
    const skillPreexistingDifferent = skillOriginal !== null && skillCurrentHash !== skillHash;
    const managedUnmodified = !!prevSkill && skillCurrentHash === prevSkill.installed_sha256;
    const skillConflict = skillPreexistingDifferent && !managedUnmodified;

    if (skillConflict) {
      const backupFile = opts.dryRun ? null : backupOriginal(root, skillFile, skillOriginal!, skillCurrentHash!, stamp);
      results.push({
        kind: 'skill',
        client,
        file: skillFile,
        pointer: skillPointerVal,
        status: 'error',
        code: prevSkill ? 'SKILL_MODIFIED' : 'SKILL_EXISTS_CONFLICT',
        message: prevSkill
          ? `existing SKILL.md was modified after install; left untouched${backupFile ? ` (backup: ${backupFile})` : ''}. Manually merge/remove it, or restore the installed version, then re-run install.`
          : `existing user SKILL.md differs from TraceWiki skill; left untouched${backupFile ? ` (backup: ${backupFile})` : ''}. Move/remove the existing file, or merge manually, then re-run install.`,
        backup: backupFile,
      });
    } else {
      const skillUnchanged = skillOriginal !== null && skillCurrentHash === skillHash;
      const skillBaseSha = prevSkill ? prevSkill.base_sha256 : (skillOriginal !== null ? skillCurrentHash : null);
      if (!opts.dryRun) {
        if (!skillUnchanged) {
          ensureDirSafe(path.dirname(skillFile), 0o755);
          if (skillOriginal !== null) {
            backupOriginal(root, skillFile, skillOriginal, skillCurrentHash!, stamp);
          }
          const mode = skillOriginal !== null ? (fs.statSync(skillFile).mode & 0o777) : 0o644;
          writeFileAtomic(skillFile, skillContent, mode);
        }
        const entry: InstallChange = {
          kind: 'skill',
          client,
          file: skillFile,
          pointer: skillPointerVal,
          base_sha256: skillBaseSha,
          installed_sha256: skillHash,
          created_at: prevSkill?.created_at || stamp,
        };
        if (skillIdx >= 0) changes[skillIdx] = entry;
        else changes.push(entry);
      }
      results.push({
        kind: 'skill',
        client,
        file: skillFile,
        pointer: skillPointerVal,
        status: skillUnchanged ? 'unchanged' : (opts.dryRun ? 'dry-run' : 'installed'),
        base_sha256: skillBaseSha,
        installed_sha256: skillHash,
        diff: skillDiff,
      });
    }

    // 2) MCP config (optional; only with --with-mcp).
    if (!opts.withMcp) continue;
    const file = clientConfigPath(client, home);
    const original = readTextIfExists(file);
    const baseHashCurrent = original === null ? null : sha256Hex(original);
    let next: string;
    try {
      next = transformForClient(client, original, root, name, opts);
    } catch (err: any) {
      results.push({ kind: 'mcp', client, file, status: 'error', code: err.code || 'CONFIG_INVALID', message: err.message });
      continue;
    }
    const installedHash = sha256Hex(next);
    const pointer = pointerFor(client, name);
    const existingIdx = changes.findIndex((c) => kindOf(c) === 'mcp' && c.client === client && c.file === file && c.pointer === pointer);
    const previous = existingIdx >= 0 ? changes[existingIdx] : null;
    const baseSha = previous ? previous.base_sha256 : baseHashCurrent;
    const diff = unifiedDiff(`a/${path.basename(file)}`, original ?? '', `b/${path.basename(file)}`, next);
    const unchanged = original !== null && baseHashCurrent === installedHash;
    if (!opts.dryRun) {
      if (!unchanged) {
        ensureDirSafe(path.dirname(file), 0o700);
        // Backup original before first modification.
        if (original !== null) {
          const backupDir = path.join(root, '.tracewiki', 'backups', 'install', stamp.replace(/[:.]/g, '-'));
          ensureDirSafe(backupDir, 0o700);
          const backupFile = path.join(backupDir, `${baseHashCurrent!.slice(0, 12)}-${path.basename(file)}`);
          if (!fs.existsSync(backupFile)) writeFileAtomic(backupFile, original, 0o600);
        }
        const mode = original !== null ? (fs.statSync(file).mode & 0o777) : 0o644;
        writeFileAtomic(file, next, mode);
      }
      const entry: InstallChange = {
        kind: 'mcp', client, file, pointer, base_sha256: baseSha, installed_sha256: installedHash, created_at: previous?.created_at || stamp,
      };
      if (existingIdx >= 0) changes[existingIdx] = entry;
      else changes.push(entry);
    }
    results.push({ kind: 'mcp', client, file, pointer, status: unchanged ? 'unchanged' : (opts.dryRun ? 'dry-run' : 'installed'), base_sha256: baseSha, installed_sha256: installedHash, diff });
  }
  if (!opts.dryRun) {
    const nextManifest = {
      manifest_version: 1,
      package_version: '0.1.0',
      root,
      name,
      node: cmd.node,
      cli: cmd.cli,
      skill_source: skillSource,
      with_mcp: !!opts.withMcp,
      service: { kind: null, name: null, cwd: root },
      environment: { path_entries: [path.dirname(cmd.node)], env_refs: ['OPENCODE_API_KEY'] },
      changes,
      updated_at: stamp,
    };
    writeJsonAtomic(manifestPath(root), nextManifest, 0o600);
    return { ok: results.every((r) => r.status !== 'error'), root, manifest: manifestPath(root), changes: results, dry_run: false, with_mcp: !!opts.withMcp };
  }
  return { ok: results.every((r) => r.status !== 'error'), root, changes: results, dry_run: true, with_mcp: !!opts.withMcp };
}

export function uninstallIntegrations(opts: { root: string; agents?: string[]; clientHome?: string; name?: string; dryRun?: boolean }): any {
  const root = path.resolve(opts.root);
  const home = path.resolve(opts.clientHome || os.homedir());
  const manifest = loadManifest(root);
  const changes: InstallChange[] = Array.isArray(manifest.changes) ? manifest.changes.slice() : [];
  const agents = opts.agents && opts.agents.length ? new Set(opts.agents.map(normalizeAgent)) : null;
  const remaining: InstallChange[] = [];
  const results: any[] = [];
  let conflict = false;
  for (const change of changes) {
    if (agents && !agents.has(change.client)) {
      remaining.push(change);
      continue;
    }
    const kind = kindOf(change);
    const current = readTextIfExists(change.file);
    if (current === null) {
      results.push({ kind, client: change.client, file: change.file, pointer: change.pointer, status: 'already_absent' });
      continue;
    }
    const currentSha = sha256Hex(current);
    if (currentSha !== change.installed_sha256) {
      conflict = true;
      remaining.push(change);
      results.push({
        kind,
        client: change.client,
        file: change.file,
        pointer: change.pointer,
        status: 'UNINSTALL_MODIFIED',
        message: kind === 'skill'
          ? 'SKILL.md changed since install; left untouched'
          : 'client config changed since install; left untouched',
      });
      continue;
    }
    if (kind === 'skill') {
      // Skill file was pre-existing with identical content: never delete a user-owned file.
      if (change.base_sha256 !== null) {
        results.push({ kind, client: change.client, file: change.file, pointer: change.pointer, status: opts.dryRun ? 'dry-run-preserve' : 'preserved_preexisting' });
        continue;
      }
      if (!opts.dryRun) {
        removeFileIfExists(change.file);
        try { fs.rmdirSync(path.dirname(change.file)); } catch { /* keep non-empty dir */ }
      }
      results.push({ kind, client: change.client, file: change.file, pointer: change.pointer, status: opts.dryRun ? 'dry-run-remove' : 'removed' });
      continue;
    }
    let next: string;
    try {
      const name = opts.name || manifest.name || 'tracewiki';
      next = removeFromClient(change.client, current, name);
    } catch (err: any) {
      results.push({ kind, client: change.client, file: change.file, status: 'error', code: err.code || 'UNINSTALL_ERROR', message: err.message });
      conflict = true;
      remaining.push(change);
      continue;
    }
    if (!opts.dryRun) {
      const isEffectivelyEmpty = next.trim() === '' || next.trim() === '{}';
      if (change.base_sha256 === null && isEffectivelyEmpty) {
        removeFileIfExists(change.file);
      } else {
        writeFileAtomic(change.file, next, 0o644);
      }
    }
    results.push({ kind, client: change.client, file: change.file, pointer: change.pointer, status: opts.dryRun ? 'dry-run-remove' : 'removed' });
  }
  if (!opts.dryRun) {
    const nextManifest = { ...manifest, changes: remaining, updated_at: nowIso() };
    writeJsonAtomic(manifestPath(root), nextManifest, 0o600);
  }
  return { ok: !conflict, root, results, remaining_changes: remaining.length, dry_run: !!opts.dryRun };
}
