import type { CaptureAdapter } from './types.ts';
import { claudeCodeAdapter } from './claude-code.ts';
import { codexAdapter } from './codex.ts';
import { opencodeAdapter } from './opencode.ts';

export const ADAPTERS: Record<string, CaptureAdapter> = {
  'claude-code': claudeCodeAdapter,
  codex: codexAdapter,
  opencode: opencodeAdapter,
};

export function getAdapter(agent: string): CaptureAdapter {
  const a = ADAPTERS[agent];
  if (!a) throw new Error(`unknown capture agent: ${agent}`);
  return a;
}

export function inferAgentFromPath(p: string): string | null {
  const lower = p.toLowerCase();
  if (lower.includes('/.claude/') || lower.endsWith('.claude.json')) return 'claude-code';
  if (lower.includes('/.codex/')) return 'codex';
  if (lower.includes('opencode')) return 'opencode';
  return null;
}
