import fs from 'node:fs';
import path from 'node:path';
import { TraceWikiError } from '../util/errors.ts';
import { ensureDirSafe } from '../util/paths.ts';
import { writeJsonAtomic, writeFileAtomic } from '../util/fs.ts';
import { sha256Hex, canonicalContentHash, newOperationId } from '../util/ids.ts';
import { nowIso } from '../util/time.ts';
import { loadConfig } from '../config/config.ts';
import { createProposal } from '../wiki/proposal.ts';
import type { Proposal } from '../wiki/proposal.ts';
import { MEMORY_TYPES, KNOWLEDGE_TYPES, SLUG_RE, slugify, normalizeTag } from '../wiki/schema.ts';
import { memoryTemplate, knowledgeTemplate } from '../wiki/templates.ts';
import { listPages, findPageById } from '../wiki/store.ts';

function pageHasDocument(page: { data: { sources?: any[] } }, docHash: string): boolean {
  const sources = page.data.sources;
  if (!Array.isArray(sources)) return false;
  return sources.some((s) => s && s.kind === 'doc' && (s.sha256 === docHash || s.ref === `file:${docHash}`));
}

function withContentSuffix(slug: string, docHash: string): string {
  const suffix = docHash.slice(0, 6);
  const parts = slug.split('-').filter(Boolean).slice(0, 7);
  let base = parts.join('-');
  const budget = 80 - suffix.length - 1;
  if (base.length > budget) base = base.slice(0, budget).replace(/-+$/g, '');
  const candidate = base ? `${base}-${suffix}` : `doc-${suffix}`;
  if (SLUG_RE.test(candidate) && candidate.length <= 80) return candidate;
  return `doc-${suffix}`;
}

// shortcut: only applied pages are checked; upgrade when pending proposals must reserve ids too.
function resolveIngestPageId(root: string, type: string, slug: string, docHash: string): string {
  const baseId = `${type}:${slug}`;
  const existing = findPageById(root, baseId);
  if (!existing || pageHasDocument(existing, docHash)) return baseId;
  const altId = `${type}:${withContentSuffix(slug, docHash)}`;
  const alt = findPageById(root, altId);
  if (!alt || pageHasDocument(alt, docHash)) return altId;
  throw new TraceWikiError('PAGE_EXISTS', `page ${baseId} already holds a different document and ${altId} is also taken; pass --slug`);
}

function resolveProject(root: string, projectAlias: string | null, projectId: string | null): { projectId: string | null; projectAlias: string | null } {
  if (!projectAlias && !projectId) return { projectId: null, projectAlias: null };
  if (projectId) return { projectId, projectAlias: projectAlias ?? null };
  const alias = projectAlias!;
  const existing = listPages(root).find((p) => p.data.project === alias && p.data.project_id);
  if (existing) return { projectId: existing.data.project_id, projectAlias: alias };
  return { projectId: 'prj_' + sha256Hex('project:' + alias).slice(0, 8), projectAlias: alias };
}

export function rememberManual(root: string, input: {
  text: string;
  type?: string;
  title?: string | null;
  project?: string | null;
  projectId?: string | null;
  aliases?: string[];
  tags?: string[];
}): Proposal {
  const cfg = loadConfig(root);
  const text = (input.text || '').trim();
  if (!text) throw new TraceWikiError('USAGE', 'remember text is empty');
  const type = input.type || 'pitfall';
  if (!MEMORY_TYPES.includes(type)) {
    throw new TraceWikiError('LAYER_VIOLATION', `remember only writes memory types (${MEMORY_TYPES.join('|')}); got ${type}`);
  }
  const operationId = newOperationId();
  const now = nowIso();
  const contentHash = canonicalContentHash(text);
  const manualDir = path.join(root, '.tracewiki', 'manual');
  ensureDirSafe(manualDir, 0o700);
  const record = {
    operation_id: operationId,
    kind: 'remember',
    actor: 'user:local',
    created_at: now,
    text,
    canonical_sha256: contentHash,
    locator: `manual:${operationId}`,
    request: { type, project: input.project ?? null, title: input.title ?? null },
  };
  writeJsonAtomic(path.join(manualDir, `${operationId}.json`), record, 0o600);
  const title = (input.title && input.title.trim()) || text.split('\n')[0].trim().slice(0, 80) || `${type} note`;
  const slug = slugify(title, type);
  let targetPageId = `${type}:${slug}`;
  if (findPageById(root, targetPageId)) {
    // regenerate slug with content hash suffix to avoid silently overwriting an existing manual page
    const suffix = contentHash.slice(0, 6);
    const altSlug = `${slug.slice(0, Math.max(0, 80 - 7))}-${suffix}`.replace(/-+$/g, '');
    targetPageId = `${type}:${altSlug}`;
  }
  const project = resolveProject(root, input.project ?? null, input.projectId ?? null);
  const scope = project.projectId ? 'project' : 'global';
  const sources = [{ kind: 'manual', ref: `manual:${operationId}`, sha256: contentHash, role: type === 'decision' ? 'decision' : 'observation' }];
  const evidence = [`\`manual:${operationId}\` — 人工输入记录（私有原始陈述保存在 \`.tracewiki/manual/${operationId}.json\`）。`];
  const body = memoryTemplate(type, title, text, evidence, 'Manual statement; not independently verified. Review scope and freshness before relying on it.');
  return createProposal({
    root,
    operationId,
    kind: 'manual-remember',
    action: 'add',
    mode: cfg.policy.mode,
    targetLayer: 'memory',
    targetPageId,
    pageType: type,
    sourceType: 'manual',
    title,
    claimType: type === 'decision' ? 'decision' : 'hypothesis',
    confidence: 0.6,
    scope,
    projectId: project.projectId,
    projectAlias: project.projectAlias,
    aliases: (input.aliases || []).map((a) => String(a)).filter(Boolean).slice(0, 12),
    tags: (input.tags || []).map((t) => normalizeTag(String(t))).filter(Boolean).slice(0, 8),
    entities: [],
    sources,
    body,
    reason: 'manual remember',
    policyEvaluation: {
      mode: cfg.policy.mode,
      requires_review: true,
      eligible_auto: false,
      reasons: ['MVP_REVIEW_MODE', 'MANUAL_REMEMBER'],
    },
    manualRecord: { operation_id: operationId, sha256: contentHash },
  });
}

export function ingestDocument(root: string, input: {
  file: string;
  type?: string;
  title?: string | null;
  slug?: string | null;
  scope?: string | null;
  project?: string | null;
  projectId?: string | null;
  aliases?: string[];
  tags?: string[];
}): Proposal {
  const cfg = loadConfig(root);
  const file = path.resolve(input.file);
  if (!fs.existsSync(file)) throw new TraceWikiError('NOT_FOUND', `ingest file not found: ${input.file}`);
  const stat = fs.statSync(file);
  if (!stat.isFile()) throw new TraceWikiError('USAGE', `ingest path is not a file: ${input.file}`);
  if (stat.size > 10 * 1024 * 1024) throw new TraceWikiError('USAGE', 'ingest file exceeds 10 MiB');
  const ext = path.extname(file).toLowerCase();
  if (!['.md', '.markdown', '.txt', '.text', ''].includes(ext)) {
    throw new TraceWikiError('USAGE', `MVP ingest supports Markdown/plain text only: ${ext}`);
  }
  const original = fs.readFileSync(file, 'utf8');
  // Strip existing YAML frontmatter from the body copy.
  let content = original;
  if (content.startsWith('---\n')) {
    const end = content.indexOf('\n---\n', 4);
    if (end > 0) content = content.slice(end + 5);
  }
  const docHash = sha256Hex(Buffer.from(original, 'utf8'));
  const docDir = path.join(root, '.tracewiki', 'documents', docHash);
  ensureDirSafe(docDir, 0o700);
  const baseName = path.basename(file).replace(/[^A-Za-z0-9._-]/g, '_');
  if (!fs.existsSync(path.join(docDir, 'content'))) {
    writeFileAtomic(path.join(docDir, 'content'), original, 0o600);
  }
  writeJsonAtomic(path.join(docDir, 'meta.json'), {
    sha256: docHash,
    filename: baseName,
    bytes: Buffer.byteLength(original, 'utf8'),
    ingested_at: nowIso(),
    locator: `file:${docHash}`,
  }, 0o600);
  const type = input.type || 'guide';
  if (!KNOWLEDGE_TYPES.includes(type)) {
    throw new TraceWikiError('LAYER_VIOLATION', `ingest only writes knowledge types (${KNOWLEDGE_TYPES.join('|')}); got ${type}`);
  }
  const firstHeading = content.match(/^#\s+(.+)$/m)?.[1]?.trim();
  const title = (input.title && input.title.trim()) || firstHeading || path.basename(file).replace(/\.[^.]+$/, '');
  const explicitSlug = (input.slug ?? '').trim();
  const slug = explicitSlug || slugify(title, type);
  if (!SLUG_RE.test(slug) || slug.length > 80) {
    throw new TraceWikiError('SCHEMA_INVALID', `invalid slug: ${slug}`);
  }
  // Explicit --slug may update that id. Auto slugs reuse the page only for the same document hash.
  const targetPageId = explicitSlug ? `${type}:${slug}` : resolveIngestPageId(root, type, slug, docHash);
  const operationId = newOperationId();
  const project = resolveProject(root, input.project ?? null, input.projectId ?? null);
  const scope = input.scope || (project.projectId ? 'project' : 'global');
  if (scope !== 'global' && scope !== 'project') throw new TraceWikiError('SCHEMA_INVALID', 'scope must be global|project');
  if (scope === 'project' && !project.projectId) throw new TraceWikiError('SCHEMA_INVALID', 'project scope requires --project or --project-id');
  const sources = [{ kind: 'doc', ref: `file:${docHash}`, sha256: docHash, role: 'observation' }];
  const evidence = [`\`file:${docHash}\` — 导入文档 \`${baseName}\`（私有副本保存于 \`.tracewiki/documents/${docHash}/\`）。`];
  const bodyText = content.trim() || '(empty document)';
  const body = knowledgeTemplate(type, title, bodyText.slice(0, 20000), evidence, `Document source: file:${docHash}; imported as hypothesis pending human review.`);
  return createProposal({
    root,
    operationId,
    kind: 'ingest-doc',
    action: 'add',
    mode: cfg.policy.mode,
    targetLayer: 'knowledge',
    targetPageId,
    pageType: type,
    sourceType: 'doc',
    title,
    claimType: 'hypothesis',
    confidence: 0.5,
    scope: scope as 'global' | 'project',
    projectId: scope === 'project' ? project.projectId : null,
    projectAlias: scope === 'project' ? project.projectAlias : null,
    aliases: (input.aliases || []).map((a) => String(a)).filter(Boolean).slice(0, 12),
    tags: (input.tags || []).map((t) => normalizeTag(String(t))).filter(Boolean).slice(0, 8),
    entities: [],
    sources,
    body,
    reason: 'explicit document ingest',
    policyEvaluation: {
      mode: cfg.policy.mode,
      requires_review: true,
      eligible_auto: false,
      reasons: ['MVP_REVIEW_MODE', 'MACHINE_INGEST_HYPOTHESIS'],
    },
  });
}
