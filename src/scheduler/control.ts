import path from 'node:path';
import { readJsonIfExists, writeJsonAtomic, appendFileDurable } from '../util/fs.ts';
import { ensureDirSafe } from '../util/paths.ts';
import { nowIso } from '../util/time.ts';
import { parseDurationMs } from '../util/time.ts';

export interface ControlState {
  paused: boolean;
  paused_at?: string | null;
  pause_reason?: string | null;
  heartbeat_at?: string | null;
  daemon?: string;
}

export function controlPath(root: string): string {
  return path.join(root, '.tracewiki', 'state', 'control.json');
}

export function getControl(root: string): ControlState {
  const c = readJsonIfExists<ControlState>(controlPath(root));
  return c ? { paused: !!c.paused, ...c } : { paused: false };
}

export function saveControl(root: string, state: ControlState): void {
  ensureDirSafe(path.dirname(controlPath(root)), 0o700);
  writeJsonAtomic(controlPath(root), state, 0o600);
}

export function setPaused(root: string, paused: boolean, reason: string | null = null): ControlState {
  const cur = getControl(root);
  const next: ControlState = {
    ...cur,
    paused,
    paused_at: paused ? nowIso() : null,
    pause_reason: paused ? reason : null,
  };
  saveControl(root, next);
  return next;
}

export function heartbeat(root: string, daemon = 'running'): void {
  const cur = getControl(root);
  saveControl(root, { ...cur, heartbeat_at: nowIso(), daemon });
}

export function daemonLogPath(root: string): string {
  return path.join(root, '.tracewiki', 'logs', 'daemon.jsonl');
}

export function appendDaemonLog(root: string, entry: Record<string, any>): void {
  try {
    ensureDirSafe(path.dirname(daemonLogPath(root)), 0o700);
    appendFileDurable(daemonLogPath(root), JSON.stringify({ timestamp: nowIso(), ...entry }) + '\n', 0o600);
  } catch { /* logging must not break main flow */ }
}

export function daemonStatus(root: string, interval: string): string {
  const c = getControl(root);
  if (!c.heartbeat_at) return 'stopped';
  try {
    const t = Date.parse(c.heartbeat_at);
    const limit = parseDurationMs(interval) * 2;
    if (Date.now() - t > limit) return 'stale';
  } catch {
    return c.daemon || 'stopped';
  }
  return c.daemon || 'running';
}
