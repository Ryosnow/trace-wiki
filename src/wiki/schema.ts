import { TraceWikiError } from '../util/errors.ts';
import { isIsoDate, shortHash } from '../util/ids.ts';

export const KNOWLEDGE_TYPES = ['concept', 'guide', 'entity', 'synthesis'] as const;
export const MEMORY_TYPES = ['decision', 'pitfall', 'playbook', 'session-handoff'] as const;
export const ALL_TYPES = [...KNOWLEDGE_TYPES, ...MEMORY_TYPES] as const;
export type KnowledgeType = typeof KNOWLEDGE_TYPES[number];
export type MemoryType = typeof MEMORY_TYPES[number];
export type PageType = typeof ALL_TYPES[number];
export type Layer = 'knowledge' | 'memory';
export type ClaimType = 'fact' | 'decision' | 'hypothesis';
export type SourceType = 'doc' | 'trace' | 'manual';

export const TYPE_TO_LAYER: Record<string, Layer> = {
  concept: 'knowledge',
  guide: 'knowledge',
  entity: 'knowledge',
  synthesis: 'knowledge',
  decision: 'memory',
  pitfall: 'memory',
  playbook: 'memory',
  'session-handoff': 'memory',
};

export const TYPE_TO_DIR: Record<string, string> = {
  concept: 'concepts',
  guide: 'guides',
  entity: 'entities',
  synthesis: 'syntheses',
  decision: 'decisions',
  pitfall: 'pitfalls',
  playbook: 'playbooks',
  'session-handoff': 'session-handoffs',
};

export const DIR_TO_TYPE: Record<string, string> = {
  concepts: 'concept',
  guides: 'guide',
  entities: 'entity',
  syntheses: 'synthesis',
  decisions: 'decision',
  pitfalls: 'pitfall',
  playbooks: 'playbook',
  'session-handoffs': 'session-handoff',
};

export const REVIEW_REASONS = [
  'ttl_expired',
  'source_erased',
  'verification_target_changed',
  'contradiction',
  'manual_review',
  'approval_revoked',
] as const;

export const STATUSES = ['active', 'needs_review', 'deprecated'] as const;
export const CLAIM_TYPES = ['fact', 'decision', 'hypothesis'] as const;
export const SOURCE_TYPES = ['doc', 'trace', 'manual'] as const;
export const SOURCE_KINDS = ['trace', 'doc', 'manual'] as const;
export const SOURCE_ROLES = ['observation', 'verification', 'decision', 'context'] as const;

export const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+){0,7}$/;
export const DISALLOWED_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u200B-\u200F\u202A-\u202E\u2066-\u2069]/;
export function hasDisallowedControlChars(text: string): boolean {
  return typeof text === 'string' && DISALLOWED_CONTROL_RE.test(text);
}
export const TAG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface PageSource {
  kind: 'trace' | 'doc' | 'manual';
  ref: string;
  sha256: string;
  role: 'observation' | 'verification' | 'decision' | 'context';
  [key: string]: any;
}

export interface PageData {
  schema_version: number;
  id: string;
  title: string;
  type: PageType;
  layer: Layer;
  scope: 'project' | 'global';
  source_type: SourceType;
  created_by_operation: string;
  aliases: string[];
  tags: string[];
  entities: string[];
  project_id: string | null;
  project: string | null;
  sources: PageSource[];
  claim_type: ClaimType;
  verified_at: string | null;
  verified_by: string | null;
  verified_against: Record<string, any> | null;
  approved_by: string | null;
  approval_id: string | null;
  review_after: string;
  status: 'active' | 'needs_review' | 'deprecated';
  review_reasons: string[];
  conflict_with: string[];
  superseded_by: string | null;
  deprecation_reason: string | null;
  promoted_from: string | null;
  confidence: number;
  created_at: string;
  updated_at: string;
  semantic_updated_at: string;
  last_reviewed_at: string;
  [key: string]: any;
}

export interface LoadedPage {
  relPath: string;
  absPath: string;
  data: PageData;
  body: string;
  raw: string;
  sha256: string;
}

export function splitPageId(id: string): { type: string; slug: string } {
  const idx = id.indexOf(':');
  if (idx <= 0) throw new TraceWikiError('SCHEMA_INVALID', `invalid page id: ${id}`);
  return { type: id.slice(0, idx), slug: id.slice(idx + 1) };
}

export function pagePathFor(type: string, slug: string): string {
  const layer = TYPE_TO_LAYER[type];
  const dir = TYPE_TO_DIR[type];
  if (!layer || !dir) throw new TraceWikiError('SCHEMA_INVALID', `unknown page type: ${type}`);
  if (!SLUG_RE.test(slug) || slug.length > 80) {
    throw new TraceWikiError('SCHEMA_INVALID', `invalid slug: ${slug}`);
  }
  return `wiki/${layer}/${dir}/${slug}.md`;
}

export function pagePathForId(id: string): string {
  const { type, slug } = splitPageId(id);
  return pagePathFor(type, slug);
}

export function layerOfType(type: string): Layer {
  const layer = TYPE_TO_LAYER[type];
  if (!layer) throw new TraceWikiError('SCHEMA_INVALID', `unknown page type: ${type}`);
  return layer;
}

export function normalizeTag(tag: string): string {
  return tag.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}

export function slugify(text: string, fallbackPrefix = 'note'): string {
  const ascii = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .split('-')
    .filter(Boolean)
    .slice(0, 7);
  if (ascii.length === 0) return hashedSlug(text, fallbackPrefix);
  if (ascii.length === 1) return `${ascii[0]}-note`;
  return ascii.join('-').slice(0, 80).replace(/-+$/g, '');
}

// Chinese and other non-ASCII titles produce no [a-z0-9] tokens. A shared `<prefix>-item`
// would make every such page the same id, so bind a short sha256 of the original title.
function hashedSlug(text: string, fallbackPrefix: string): string {
  const prefix = (fallbackPrefix || 'note').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'note';
  const parts = prefix.split('-').filter(Boolean).slice(0, 7);
  const hash = shortHash(text, 8);
  let base = parts.join('-');
  const budget = 80 - hash.length - 1;
  if (base.length > budget) base = base.slice(0, budget).replace(/-+$/g, '');
  if (!base) base = 'note';
  return `${base}-${hash}`;
}

export function validateVerifiedTriple(data: Record<string, any>, errors: string[]): void {
  const has = [data.verified_at, data.verified_by, data.verified_against].map((v) => v !== null && v !== undefined);
  if (has.some((x) => x) && !has.every((x) => x)) {
    errors.push('verified_at/verified_by/verified_against must be all null or all non-null');
  }
  if (data.verified_at !== null && data.verified_at !== undefined && !isIsoDate(data.verified_at)) {
    errors.push('verified_at must be an RFC3339 timestamp');
  }
  if (data.claim_type === 'fact' && has.some((x) => !x)) {
    errors.push('claim_type=fact requires verified_at/verified_by/verified_against');
  }
}

export function validatePageData(data: Record<string, any>, relPath?: string): string[] {
  const errors: string[] = [];
  if (!data || typeof data !== 'object') return ['frontmatter is not an object'];
  if (data.schema_version !== 2) errors.push('schema_version must be 2');
  if (typeof data.id !== 'string' || !data.id.includes(':')) errors.push('id must be <type>:<slug>');
  if (typeof data.title !== 'string' || !data.title.trim()) errors.push('title is required');
  if (typeof data.title === 'string' && hasDisallowedControlChars(data.title)) errors.push('title contains disallowed control characters');
  if (!ALL_TYPES.includes(data.type)) errors.push(`type must be one of ${ALL_TYPES.join('|')}`);
  if (!['knowledge', 'memory'].includes(data.layer)) errors.push('layer must be knowledge|memory');
  if (ALL_TYPES.includes(data.type) && TYPE_TO_LAYER[data.type] !== data.layer) {
    errors.push(`layer ${data.layer} does not match type ${data.type}`);
  }
  if (data.id && data.type && typeof data.id === 'string') {
    const { type, slug } = splitPageIdSafe(data.id);
    if (type !== data.type) errors.push('id type prefix must match type');
    if (!slug || !SLUG_RE.test(slug) || slug.length > 80) errors.push(`invalid slug in id: ${slug}`);
  }
  if (data.scope !== 'project' && data.scope !== 'global') errors.push('scope must be project|global');
  if (data.scope === 'project' && !data.project_id) errors.push('scope=project requires project_id');
  if (data.scope === 'global' && (data.project_id !== null || data.project !== null)) {
    errors.push('scope=global requires project_id=null and project=null');
  }
  if (!SOURCE_TYPES.includes(data.source_type)) errors.push('source_type must be doc|trace|manual');
  if (data.source_type === 'doc' && data.layer !== 'knowledge') {
    errors.push('source_type=doc may only directly create knowledge pages');
  }
  if (data.layer === 'knowledge' && data.source_type === 'trace' && !data.promoted_from) {
    errors.push('knowledge page with source_type=trace requires promoted_from');
  }
  if (data.source_type === 'trace' && data.layer !== 'memory' && !data.promoted_from) {
    errors.push('trace writer target must be memory');
  }
  if (typeof data.created_by_operation !== 'string' || !data.created_by_operation) {
    errors.push('created_by_operation is required');
  }
  if (!Array.isArray(data.aliases) || data.aliases.length > 12) errors.push('aliases must be an array of at most 12 items');
  if (!Array.isArray(data.tags) || data.tags.length > 8) errors.push('tags must be an array of at most 8 items');
  if (Array.isArray(data.tags)) {
    for (const t of data.tags) {
      if (typeof t !== 'string' || !TAG_RE.test(t)) errors.push(`invalid tag: ${String(t)}`);
    }
  }
  if (!Array.isArray(data.entities)) errors.push('entities must be an array');
  if (!Array.isArray(data.sources) || data.sources.length === 0) {
    errors.push('sources must contain at least one source');
  } else {
    for (const src of data.sources) {
      if (!src || typeof src !== 'object') {
        errors.push('source entry must be an object');
        continue;
      }
      if (!SOURCE_KINDS.includes(src.kind)) errors.push(`invalid source kind: ${src.kind}`);
      if (typeof src.ref !== 'string' || !src.ref) errors.push('source ref is required');
      if (typeof src.sha256 !== 'string' || !src.sha256) errors.push('source sha256 is required');
      if (!SOURCE_ROLES.includes(src.role)) errors.push(`invalid source role: ${src.role}`);
    }
  }
  if (!CLAIM_TYPES.includes(data.claim_type)) errors.push('claim_type must be fact|decision|hypothesis');
  if (data.layer === 'knowledge' && data.claim_type === 'decision') {
    errors.push('knowledge pages may not use claim_type=decision');
  }
  if (data.type === 'decision' && data.claim_type !== 'decision') {
    errors.push('decision pages must use claim_type=decision');
  }
  if (data.type !== 'decision' && data.claim_type === 'decision') {
    errors.push('claim_type=decision is only valid for decision pages');
  }
  validateVerifiedTriple(data, errors);
  const hasApprovedBy = data.approved_by !== null && data.approved_by !== undefined;
  const hasApprovalId = data.approval_id !== null && data.approval_id !== undefined;
  if (hasApprovedBy !== hasApprovalId) {
    errors.push('approved_by and approval_id must be both null or both non-null');
  }
  if (hasApprovedBy) {
    if (typeof data.approved_by !== 'string' || !data.approved_by) errors.push('approved_by must be a non-empty string');
    else if (!/^(user|agent):/.test(data.approved_by)) errors.push('approved_by must be user:* or agent:*');
  }
  if (hasApprovalId && (typeof data.approval_id !== 'string' || !data.approval_id)) {
    errors.push('approval_id must be a non-empty string');
  }
  if (data.claim_type === 'fact' && data.layer === 'knowledge') {
    if (typeof data.verified_by !== 'string' || !data.verified_by.startsWith('user:')) {
      errors.push('knowledge fact requires verified_by=user:*');
    }
    if (typeof data.approved_by !== 'string' || !data.approved_by.startsWith('user:')) {
      errors.push('knowledge fact requires approved_by=user:*');
    }
    if (!data.approval_id) errors.push('knowledge fact requires approval_id');
    if (data.verified_by && data.approved_by && data.verified_by !== data.approved_by) {
      errors.push('knowledge fact verified_by and approved_by actor must match');
    }
  }
  if (!isIsoDate(data.review_after)) errors.push('review_after must be an RFC3339 timestamp');
  if (!STATUSES.includes(data.status)) errors.push('status must be active|needs_review|deprecated');
  if (!Array.isArray(data.review_reasons) || data.review_reasons.some((r: any) => !REVIEW_REASONS.includes(r))) {
    errors.push('review_reasons contains invalid reason');
  }
  if (!Array.isArray(data.conflict_with)) errors.push('conflict_with must be an array');
  if (typeof data.confidence !== 'number' || data.confidence < 0 || data.confidence > 1) {
    errors.push('confidence must be a number between 0 and 1');
  }
  for (const field of ['created_at', 'updated_at', 'semantic_updated_at', 'last_reviewed_at']) {
    if (!isIsoDate(data[field])) errors.push(`${field} must be an RFC3339 timestamp`);
  }
  if (relPath) {
    const pathErrors = validatePagePath(data, relPath);
    errors.push(...pathErrors);
  }
  return errors;
}

function splitPageIdSafe(id: string): { type: string; slug: string } {
  const idx = id.indexOf(':');
  if (idx < 0) return { type: id, slug: '' };
  return { type: id.slice(0, idx), slug: id.slice(idx + 1) };
}

export function validatePagePath(data: Record<string, any>, relPath: string): string[] {
  const errors: string[] = [];
  const normalized = relPath.replace(/\\/g, '/');
  const parts = normalized.split('/');
  if (parts.length !== 4 || parts[0] !== 'wiki') {
    return [`invalid page path: ${relPath}`];
  }
  const [, layer, dir, file] = parts;
  if (layer !== data.layer) errors.push(`path layer ${layer} does not match frontmatter layer ${data.layer}`);
  const expectedDir = TYPE_TO_DIR[data.type];
  if (expectedDir && dir !== expectedDir) errors.push(`path directory ${dir} does not match type ${data.type}`);
  const slug = parts[3].replace(/\.md$/, '');
  const idSlug = typeof data.id === 'string' && data.id.includes(':') ? data.id.slice(data.id.indexOf(':') + 1) : '';
  if (slug !== idSlug) errors.push(`filename slug ${slug} does not match id slug ${idSlug}`);
  if (!file.endsWith('.md')) errors.push('page path must end with .md');
  return errors;
}
