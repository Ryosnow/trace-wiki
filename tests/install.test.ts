import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initHome, mustCli, runCli, tempDir, readJson, REPO_ROOT } from './harness.ts';

function setupClientHome(t: any): { home: string; files: Record<string, string> } {
  const home = path.join(tempDir(t, 'tracewiki-clienthome-'), 'home with space');
  const claude = path.join(home, '.claude.json');
  const codex = path.join(home, '.codex', 'config.toml');
  const opencode = path.join(home, '.config', 'opencode', 'opencode.json');
  fs.mkdirSync(path.dirname(codex), { recursive: true });
  fs.mkdirSync(path.dirname(opencode), { recursive: true });
  fs.writeFileSync(claude, JSON.stringify({ theme: 'dark', mcpServers: { other: { command: 'other' } } }, null, 2) + '\n');
  fs.writeFileSync(codex, 'model = "o3"\n\n[mcp_servers.other]\ncommand = "other"\n');
  fs.writeFileSync(opencode, JSON.stringify({ theme: 'x', mcp: { servers: { other: { type: 'local', command: ['other'] } } } }, null, 2) + '\n');
  return { home, files: { claude, codex, opencode } };
}

test('install generates idempotent client-specific configs with absolute paths, dry-run and manifest', (t) => {
  const root = initHome(t);
  const { home, files } = setupClientHome(t);
  const origClaude = fs.readFileSync(files.claude, 'utf8');
  const origCodex = fs.readFileSync(files.codex, 'utf8');
  const origOpencode = fs.readFileSync(files.opencode, 'utf8');
  // dry run writes nothing
  const dry = mustCli(root, ['install', '--agents', 'claude-code,codex,opencode', '--client-home', home, '--with-mcp', '--dry-run', '--json']).json();
  assert.equal(dry.dry_run, true);
  assert.equal(dry.changes.length, 6);
  assert.ok(dry.changes.every((c: any) => c.status === 'dry-run' && c.diff.includes('tracewiki')));
  assert.equal(fs.readFileSync(files.claude, 'utf8'), origClaude);
  assert.equal(fs.existsSync(path.join(root, 'install-manifest.json')), false);
  // real install
  const inst = mustCli(root, ['install', '--agents', 'claude-code,codex,opencode', '--client-home', home, '--with-mcp', '--json']).json();
  assert.equal(inst.ok, true);
  assert.equal(inst.changes.length, 6);
  assert.equal(inst.changes.filter((c: any) => c.kind === 'skill').length, 3);
  assert.equal(inst.changes.filter((c: any) => c.kind === 'mcp').length, 3);
  const claude = JSON.parse(fs.readFileSync(files.claude, 'utf8'));
  assert.equal(claude.theme, 'dark');
  assert.deepEqual(claude.mcpServers.other, { command: 'other' });
  const entry = claude.mcpServers.tracewiki;
  assert.ok(path.isAbsolute(entry.command));
  assert.ok(fs.existsSync(entry.command));
  assert.ok(entry.args.includes('mcp'));
  assert.ok(entry.args.includes('--root'));
  assert.equal(entry.args[entry.args.indexOf('--root') + 1], path.resolve(root));
  const codexText = fs.readFileSync(files.codex, 'utf8');
  assert.match(codexText, /model = "o3"/);
  assert.match(codexText, /\[mcp_servers\.other\]/);
  assert.match(codexText, /\[mcp_servers\.tracewiki\]/);
  assert.match(codexText, /command = /);
  assert.match(codexText, /args = \[/);
  assert.ok(codexText.includes('--root'));
  const oc = JSON.parse(fs.readFileSync(files.opencode, 'utf8'));
  assert.equal(oc.theme, 'x');
  assert.deepEqual(oc.mcp.servers.other, { type: 'local', command: ['other'] });
  assert.equal(oc.mcp.servers.tracewiki.type, 'local');
  assert.equal(oc.mcp.servers.tracewiki.enabled, undefined);
  assert.equal(Array.isArray(oc.mcp.servers.tracewiki.command), true);
  assert.ok(path.isAbsolute(oc.mcp.servers.tracewiki.command[0]));
  assert.deepEqual(oc.mcp.servers.tracewiki.command.slice(2), ['mcp', 'serve', '--root', path.resolve(root)]);
  assert.ok(oc.mcp.servers.tracewiki.command.includes(path.resolve(root)));
  const manifest = readJson(path.join(root, 'install-manifest.json'));
  assert.equal(manifest.changes.length, 6);
  assert.equal(manifest.changes.filter((c: any) => c.kind === 'skill').length, 3);
  assert.equal(manifest.changes.filter((c: any) => c.kind === 'mcp').length, 3);
  for (const c of manifest.changes) {
    assert.ok(c.base_sha256 === null || typeof c.base_sha256 === 'string');
    assert.equal(typeof c.installed_sha256, 'string');
    assert.ok(path.isAbsolute(c.file));
  }
  // Second install is idempotent.
  const claudeHash = fs.readFileSync(files.claude, 'utf8');
  const inst2 = mustCli(root, ['install', '--agents', 'claude-code,codex,opencode', '--client-home', home, '--with-mcp', '--json']).json();
  assert.ok(inst2.changes.every((c: any) => c.status === 'unchanged'));
  assert.equal(fs.readFileSync(files.claude, 'utf8'), claudeHash);
  const manifest2 = readJson(path.join(root, 'install-manifest.json'));
  assert.equal(manifest2.changes.length, 6);
});

test('uninstall removes only unchanged entries, preserves user edits, and keeps unrelated config', (t) => {
  const root = initHome(t);
  const { home, files } = setupClientHome(t);
  mustCli(root, ['install', '--agents', 'claude-code,codex,opencode', '--client-home', home, '--with-mcp', '--json']);
  // User edits Claude config after install: uninstall must refuse to touch it.
  const claude = JSON.parse(fs.readFileSync(files.claude, 'utf8'));
  claude.userAdded = true;
  fs.writeFileSync(files.claude, JSON.stringify(claude, null, 2) + '\n');
  const un1 = runCli(root, ['uninstall', '--agents', 'claude-code,codex,opencode', '--client-home', home, '--json']);
  assert.notEqual(un1.status, 0);
  const body1 = un1.json();
  assert.equal(body1.ok, false);
  const claudeRes = body1.results.find((r: any) => r.client === 'claude-code' && r.kind === 'mcp');
  assert.equal(claudeRes.status, 'UNINSTALL_MODIFIED');
  const claudeAfter = JSON.parse(fs.readFileSync(files.claude, 'utf8'));
  assert.equal(claudeAfter.userAdded, true);
  assert.ok(claudeAfter.mcpServers.tracewiki);
  // Codex and OpenCode were unchanged and are removed; unrelated tables/fields remain.
  const codexText = fs.readFileSync(files.codex, 'utf8');
  assert.match(codexText, /model = "o3"/);
  assert.match(codexText, /\[mcp_servers\.other\]/);
  assert.ok(!codexText.includes('[mcp_servers.tracewiki]'));
  const oc = JSON.parse(fs.readFileSync(files.opencode, 'utf8'));
  assert.equal(oc.theme, 'x');
  assert.deepEqual(oc.mcp.servers.other, { type: 'local', command: ['other'] });
  assert.equal(oc.mcp.servers.tracewiki, undefined);
  const manifest = readJson(path.join(root, 'install-manifest.json'));
  assert.equal(manifest.changes.length, 1);
  assert.equal(manifest.changes[0].client, 'claude-code');
  // Wiki data intentionally remains.
  assert.ok(fs.existsSync(path.join(root, 'wiki/log.md')));
});

test('uninstall on untouched installs restores unrelated fields and deletes newly created empty config', (t) => {
  const root = initHome(t);
  const { home, files } = setupClientHome(t);
  const origClaude = JSON.parse(fs.readFileSync(files.claude, 'utf8'));
  const origOpencode = JSON.parse(fs.readFileSync(files.opencode, 'utf8'));
  // Also test a missing Claude config -> created on install, deleted on uninstall when empty.
  fs.unlinkSync(files.claude);
  mustCli(root, ['install', '--agents', 'claude-code,codex,opencode', '--client-home', home, '--with-mcp', '--json']);
  assert.ok(fs.existsSync(files.claude));
  const un = mustCli(root, ['uninstall', '--agents', 'claude-code,codex,opencode', '--client-home', home, '--json']).json();
  assert.equal(un.ok, true);
  assert.equal(fs.existsSync(files.claude), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(files.opencode, 'utf8')), origOpencode);
  const codexText = fs.readFileSync(files.codex, 'utf8');
  assert.ok(!codexText.includes('tracewiki'));
  assert.match(codexText, /\[mcp_servers\.other\]/);
  // Clean install over existing claude config then uninstall preserves unrelated fields.
  const home2 = path.join(tempDir(t, 'tracewiki-clienthome-'), 'home2');
  fs.mkdirSync(home2, { recursive: true });
  const claude2 = path.join(home2, '.claude.json');
  fs.writeFileSync(claude2, JSON.stringify(origClaude, null, 2) + '\n');
  const r2 = initHome(t);
  mustCli(r2, ['install', '--agents', 'claude-code', '--client-home', home2, '--with-mcp', '--json']);
  mustCli(r2, ['uninstall', '--agents', 'claude-code', '--client-home', home2, '--json']);
  assert.deepEqual(JSON.parse(fs.readFileSync(claude2, 'utf8')), origClaude);
});

test('opencode install prefers jsonc, drops enabled, and uninstall keeps user fields', (t) => {
  const root = initHome(t);
  const home = path.join(tempDir(t, 'tracewiki-clienthome-'), 'home with space');
  const dir = path.join(home, '.config', 'opencode');
  const jsonc = path.join(dir, 'opencode.jsonc');
  const json = path.join(dir, 'opencode.json');
  fs.mkdirSync(dir, { recursive: true });
  const userJson = JSON.stringify({ leftover: true }, null, 2) + '\n';
  fs.writeFileSync(json, userJson);
  fs.writeFileSync(jsonc, `{
  // keep provider
  "$schema": "https://opencode.ai/config.json",
  "provider": { "opencode-go": {} },
  "mcp": {
    "servers": {
      "other": { "type": "local", "command": ["other"], },
      "tracewiki": { "type": "local", "command": ["stale"], "enabled": true },
    },
  },
}
`);
  const inst = mustCli(root, ['install', '--agents', 'opencode', '--client-home', home, '--with-mcp', '--json']).json();
  assert.equal(inst.changes.find((c: any) => c.kind === 'mcp').file, jsonc);
  assert.equal(inst.changes.find((c: any) => c.kind === 'mcp').status, 'installed');
  assert.equal(fs.readFileSync(json, 'utf8'), userJson);
  const oc = JSON.parse(fs.readFileSync(jsonc, 'utf8'));
  assert.equal(oc.$schema, 'https://opencode.ai/config.json');
  assert.deepEqual(oc.provider, { 'opencode-go': {} });
  assert.deepEqual(oc.mcp.servers.other, { type: 'local', command: ['other'] });
  const cmd = oc.mcp.servers.tracewiki.command;
  assert.equal(oc.mcp.servers.tracewiki.type, 'local');
  assert.equal(oc.mcp.servers.tracewiki.enabled, undefined);
  assert.equal(Object.hasOwn(oc.mcp.servers.tracewiki, 'enabled'), false);
  assert.ok(path.isAbsolute(cmd[0]));
  assert.ok(path.isAbsolute(cmd[1]));
  assert.ok(fs.existsSync(cmd[1]));
  assert.deepEqual(cmd.slice(2), ['mcp', 'serve', '--root', path.resolve(root)]);
  const bytes = fs.readFileSync(jsonc, 'utf8');
  const inst2 = mustCli(root, ['install', '--agents', 'opencode', '--client-home', home, '--with-mcp', '--json']).json();
  assert.equal(inst2.changes.find((c: any) => c.kind === 'mcp').status, 'unchanged');
  assert.equal(inst2.changes.find((c: any) => c.kind === 'mcp').file, jsonc);
  assert.equal(fs.readFileSync(jsonc, 'utf8'), bytes);
  const un = mustCli(root, ['uninstall', '--agents', 'opencode', '--client-home', home, '--json']).json();
  assert.equal(un.ok, true);
  const after = JSON.parse(fs.readFileSync(jsonc, 'utf8'));
  assert.equal(after.$schema, 'https://opencode.ai/config.json');
  assert.deepEqual(after.provider, { 'opencode-go': {} });
  assert.deepEqual(after.mcp.servers.other, { type: 'local', command: ['other'] });
  assert.equal(after.mcp.servers.tracewiki, undefined);
  assert.equal(fs.readFileSync(json, 'utf8'), userJson);
});

test('opencode install creates opencode.jsonc when neither config exists', (t) => {
  const root = initHome(t);
  const home = path.join(tempDir(t, 'tracewiki-clienthome-'), 'empty-home');
  fs.mkdirSync(home, { recursive: true });
  const jsonc = path.join(home, '.config', 'opencode', 'opencode.jsonc');
  const json = path.join(home, '.config', 'opencode', 'opencode.json');
  const dry = mustCli(root, ['install', '--agents', 'opencode', '--client-home', home, '--with-mcp', '--dry-run', '--json']).json();
  assert.equal(dry.changes.find((c: any) => c.kind === 'mcp').file, jsonc);
  assert.equal(fs.existsSync(jsonc), false);
  assert.equal(fs.existsSync(json), false);
  const inst = mustCli(root, ['install', '--agents', 'opencode', '--client-home', home, '--with-mcp', '--json']).json();
  assert.equal(inst.changes.find((c: any) => c.kind === 'mcp').file, jsonc);
  assert.equal(fs.existsSync(json), false);
  const oc = JSON.parse(fs.readFileSync(jsonc, 'utf8'));
  assert.equal(oc.mcp.servers.tracewiki.type, 'local');
  assert.equal(oc.mcp.servers.tracewiki.enabled, undefined);
  assert.deepEqual(oc.mcp.servers.tracewiki.command.slice(2), ['mcp', 'serve', '--root', path.resolve(root)]);
  mustCli(root, ['uninstall', '--agents', 'opencode', '--client-home', home, '--json']);
  assert.equal(fs.existsSync(jsonc), false);
});

test('default install writes skill files for all agents and does not touch MCP config', (t) => {
  const root = initHome(t);
  const { home, files } = setupClientHome(t);
  const origClaude = fs.readFileSync(files.claude, 'utf8');
  const origCodex = fs.readFileSync(files.codex, 'utf8');
  const origOpencode = fs.readFileSync(files.opencode, 'utf8');
  const skillSource = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'tracewiki', 'SKILL.md'), 'utf8');
  const expected = {
    'claude-code': path.join(home, '.claude', 'skills', 'tracewiki', 'SKILL.md'),
    codex: path.join(home, '.codex', 'skills', 'tracewiki', 'SKILL.md'),
    opencode: path.join(home, '.config', 'opencode', 'skills', 'tracewiki', 'SKILL.md'),
  };
  const dry = mustCli(root, ['install', '--agents', 'claude-code,codex,opencode', '--client-home', home, '--dry-run', '--json']).json();
  assert.equal(dry.dry_run, true);
  assert.equal(dry.with_mcp, false);
  assert.equal(dry.changes.length, 3);
  assert.ok(dry.changes.every((c: any) => c.kind === 'skill' && c.status === 'dry-run'));
  assert.ok(dry.changes.every((c: any) => c.diff.includes('name: tracewiki')));
  for (const file of Object.values(expected)) assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(path.join(root, 'install-manifest.json')), false);

  const inst = mustCli(root, ['install', '--agents', 'claude-code,codex,opencode', '--client-home', home, '--json']).json();
  assert.equal(inst.ok, true);
  assert.equal(inst.with_mcp, false);
  assert.equal(inst.changes.length, 3);
  for (const [client, file] of Object.entries(expected)) {
    const change = inst.changes.find((c: any) => c.kind === 'skill' && c.client === client);
    assert.equal(change.file, file);
    assert.equal(fs.readFileSync(file, 'utf8'), skillSource);
  }
  assert.equal(fs.readFileSync(files.claude, 'utf8'), origClaude);
  assert.equal(fs.readFileSync(files.codex, 'utf8'), origCodex);
  assert.equal(fs.readFileSync(files.opencode, 'utf8'), origOpencode);
  const manifest = readJson(path.join(root, 'install-manifest.json'));
  assert.equal(manifest.with_mcp, false);
  assert.equal(manifest.changes.length, 3);
  assert.ok(manifest.changes.every((c: any) => c.kind === 'skill'));
  assert.ok(manifest.changes.every((c: any) => c.base_sha256 === null && typeof c.installed_sha256 === 'string'));

  const inst2 = mustCli(root, ['install', '--agents', 'claude-code,codex,opencode', '--client-home', home, '--json']).json();
  assert.ok(inst2.changes.every((c: any) => c.kind === 'skill' && c.status === 'unchanged'));
  assert.equal(readJson(path.join(root, 'install-manifest.json')).changes.length, 3);
});

test('uninstall removes unchanged skill files and keeps user-edited SKILL.md', (t) => {
  const root = initHome(t);
  const home = path.join(tempDir(t, 'tracewiki-clienthome-'), 'home');
  fs.mkdirSync(home, { recursive: true });
  mustCli(root, ['install', '--agents', 'claude-code,codex,opencode', '--client-home', home, '--json']);
  const claudeSkill = path.join(home, '.claude', 'skills', 'tracewiki', 'SKILL.md');
  const codexSkill = path.join(home, '.codex', 'skills', 'tracewiki', 'SKILL.md');
  const opencodeSkill = path.join(home, '.config', 'opencode', 'skills', 'tracewiki', 'SKILL.md');
  assert.ok(fs.existsSync(claudeSkill) && fs.existsSync(codexSkill) && fs.existsSync(opencodeSkill));
  fs.appendFileSync(codexSkill, '\n# user customization\n');
  fs.unlinkSync(opencodeSkill);
  const un = runCli(root, ['uninstall', '--agents', 'claude-code,codex,opencode', '--client-home', home, '--json']);
  assert.notEqual(un.status, 0);
  const body = un.json();
  assert.equal(body.ok, false);
  assert.equal(body.results.find((r: any) => r.client === 'claude-code').status, 'removed');
  assert.equal(body.results.find((r: any) => r.client === 'opencode').status, 'already_absent');
  const codexRes = body.results.find((r: any) => r.client === 'codex');
  assert.equal(codexRes.status, 'UNINSTALL_MODIFIED');
  assert.match(codexRes.message, /left untouched/);
  assert.equal(fs.existsSync(claudeSkill), false);
  assert.equal(fs.readFileSync(codexSkill, 'utf8').includes('# user customization'), true);
  const manifest = readJson(path.join(root, 'install-manifest.json'));
  assert.equal(manifest.changes.length, 1);
  assert.equal(manifest.changes[0].client, 'codex');
  assert.equal(manifest.changes[0].kind, 'skill');
  // Re-running uninstall is safe and still preserves the user's edit.
  const un2 = runCli(root, ['uninstall', '--agents', 'codex', '--client-home', home, '--json']);
  assert.notEqual(un2.status, 0);
  assert.equal(fs.existsSync(codexSkill), true);
});

test('install refuses to overwrite a pre-existing user SKILL.md and explains the conflict', (t) => {
  const root = initHome(t);
  const home = path.join(tempDir(t, 'tracewiki-clienthome-'), 'home');
  const claudeSkill = path.join(home, '.claude', 'skills', 'tracewiki', 'SKILL.md');
  fs.mkdirSync(path.dirname(claudeSkill), { recursive: true });
  const userContent = '---\nname: tracewiki\ndescription: my hand-written skill\n---\n\n# custom\n';
  fs.writeFileSync(claudeSkill, userContent);
  const res = runCli(root, ['install', '--agents', 'claude-code,codex', '--client-home', home, '--json']);
  assert.notEqual(res.status, 0);
  const body = res.json();
  assert.equal(body.ok, false);
  const conflict = body.changes.find((c: any) => c.client === 'claude-code');
  assert.equal(conflict.status, 'error');
  assert.equal(conflict.code, 'SKILL_EXISTS_CONFLICT');
  assert.match(conflict.message, /left untouched/);
  assert.equal(fs.readFileSync(claudeSkill, 'utf8'), userContent);
  const codex = body.changes.find((c: any) => c.client === 'codex');
  assert.equal(codex.status, 'installed');
  assert.equal(fs.existsSync(path.join(home, '.codex', 'skills', 'tracewiki', 'SKILL.md')), true);
  const manifest = readJson(path.join(root, 'install-manifest.json'));
  assert.equal(manifest.changes.length, 1);
  assert.equal(manifest.changes[0].client, 'codex');
});
