import fs from 'node:fs';
import path from 'node:path';
import { readJsonIfExists } from '../util/fs.ts';
import { wikiPath } from './store.ts';

export function overridesDir(root: string): string {
  return wikiPath(root, 'governance', 'overrides');
}

export function listOverrides(root: string): any[] {
  const dir = overridesDir(root);
  if (!fs.existsSync(dir)) return [];
  const out: any[] = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith('.json')) continue;
    const data = readJsonIfExists<any>(path.join(dir, name));
    if (data) out.push({ ...data, _file: `wiki/governance/overrides/${name}` });
  }
  return out;
}

export function activeOverridesForPage(root: string, pageId: string): any[] {
  return listOverrides(root).filter((o) => o.page_id === pageId && o.active !== false && !o.superseded_by);
}
