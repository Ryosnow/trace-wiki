import fs from 'node:fs';
import path from 'node:path';
import { TraceWikiError } from '../util/errors.ts';
import { ensureDirSafe, safeResolve, normalizeRelPath } from '../util/paths.ts';
import { readJsonIfExists, writeJsonAtomic, readTextIfExists, fileSha256 } from '../util/fs.ts';
import { canonicalHash, sha256Hex, stableStringify, newApprovalId, randomId } from '../util/ids.ts';
import { nowIso, parseDurationMs } from '../util/time.ts';
import { parseFrontmatter, stringifyFrontmatter } from './frontmatter.ts';
import { validatePageData, validatePagePath, pagePathForId, layerOfType, hasDisallowedControlChars } from './schema.ts';
import type { PageData } from './schema.ts';
import { computeReviewAfter } from './lifecycle.ts';
import { loadConfig } from '../config/config.ts';
import { baseFileFor, commitFileSet, recoverJournals } from './transaction.ts';
import type { BaseFile, FileChange } from './transaction.ts';
import { buildLayerIndexContent, formatLogLine, appendLogOperation, readLog, readPageFile } from './store.ts';
import { openState, closeState } from '../state/db.ts';
import { unifiedDiff } from '../util/diff.ts';
import { activeOverridesForPage } from './overrides.ts';

export interface ProposalFile {
  path: string;
  before: string | null;
  after: string | null;
  mode: number;
}

export interface Proposal {
  proposal_id: string;
  operation_id: string;
  revision: number;
  kind: string;
  action: string;
  status: 'pending' | 'applied' | 'rejected' | 'quarantined';
  mode: string;
  target_layer: string;
  target_page_id: string;
  page_type: string;
  source_type: string;
  title: string;
  claim_type: string;
  confidence: number;
  reason: string;
  policy_evaluation: any;
  base_files: BaseFile[];
  files: ProposalFile[];
  proposal_sha256: string;
  created_at: string;
  updated_at: string;
  applied_at?: string | null;
  rejected_at?: string | null;
  rejection_reason?: string | null;
  approval_id?: string | null;
  candidate?: any;
  manual_record?: any;
  fingerprint?: string | null;
  [key: string]: any;
}

export interface Approval {
  approval_id: string;
  actor: string;
  uid: number | null;
  operation_id: string;
  proposal_id: string;
  proposal_revision: number;
  proposal_sha256: string;
  base_files: BaseFile[];
  action: string;
  created_at: string;
  expires_at: string;
  nonce: string;
  consumed: boolean;
  consumed_at?: string | null;
  consumed_operation_id?: string | null;
}

export function proposalsDir(root: string): string {
  return path.join(root, '.tracewiki', 'proposals');
}

export function approvalsDir(root: string): string {
  return path.join(root, '.tracewiki', 'approvals');
}

export function manualDir(root: string): string {
  return path.join(root, '.tracewiki', 'manual');
}

export function proposalFilePath(root: string, proposalId: string): string {
  return path.join(proposalsDir(root), `${proposalId}.json`);
}

export function approvalFilePath(root: string, approvalId: string): string {
  return path.join(approvalsDir(root), `${approvalId}.json`);
}

export interface NewProposalInput {
  root: string;
  operationId: string;
  kind: string;
  action?: 'add' | 'update' | 'merge';
  mode?: string;
  targetLayer: string;
  targetPageId: string;
  pageType: string;
  sourceType: string;
  title: string;
  claimType?: string;
  confidence?: number;
  scope?: 'project' | 'global';
  projectId?: string | null;
  projectAlias?: string | null;
  aliases?: string[];
  tags?: string[];
  entities?: string[];
  sources: any[];
  body: string;
  reason?: string;
  policyEvaluation?: any;
  candidate?: any;
  manualRecord?: any;
  fingerprint?: string | null;
  extraPageData?: Record<string, any>;
}

function upsertProposalSummary(root: string, proposal: Proposal): void {
  const db = openState(root);
  try {
    db.prepare(`
      INSERT INTO proposals(proposal_id, operation_id, status, revision, action, kind, target_layer, target_page_id, page_type, source_type, title, claim_type, mode, proposal_sha256, base_files_json, payload_json, created_at, updated_at, reason)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(proposal_id) DO UPDATE SET
        status = excluded.status,
        revision = excluded.revision,
        action = excluded.action,
        kind = excluded.kind,
        target_layer = excluded.target_layer,
        target_page_id = excluded.target_page_id,
        page_type = excluded.page_type,
        source_type = excluded.source_type,
        title = excluded.title,
        claim_type = excluded.claim_type,
        mode = excluded.mode,
        proposal_sha256 = excluded.proposal_sha256,
        base_files_json = excluded.base_files_json,
        payload_json = excluded.payload_json,
        updated_at = excluded.updated_at,
        reason = excluded.reason
    `).run(
      proposal.proposal_id,
      proposal.operation_id,
      proposal.status,
      proposal.revision,
      proposal.action,
      proposal.kind,
      proposal.target_layer,
      proposal.target_page_id,
      proposal.page_type,
      proposal.source_type,
      proposal.title,
      proposal.claim_type,
      proposal.mode,
      proposal.proposal_sha256,
      JSON.stringify(proposal.base_files),
      JSON.stringify({ ...proposal, files: undefined, base_files: undefined }),
      proposal.created_at,
      proposal.updated_at,
      proposal.reason ?? null,
    );
  } finally {
    closeState(db);
  }
}

function buildPageData(input: NewProposalInput, config: any, now: string, existing?: PageData | null): PageData {
  const layer = layerOfType(input.pageType);
  if (input.targetLayer !== layer) {
    throw new TraceWikiError('LAYER_VIOLATION', `page type ${input.pageType} belongs to ${layer}, not ${input.targetLayer}`);
  }
  const scope = input.scope ?? (existing ? existing.scope : 'global');
  let projectId = input.projectId ?? null;
  let projectAlias = input.projectAlias ?? null;
  if (scope === 'project' && !projectId) throw new TraceWikiError('SCHEMA_INVALID', 'project scope requires project_id');
  if (scope === 'global') {
    projectId = null;
    projectAlias = null;
  }
  const claimType = input.claimType ?? (input.pageType === 'decision' ? 'decision' : 'hypothesis');
  const sourceType = input.sourceType;
  if (existing) {
    const mergedSources = [...existing.sources];
    const seen = new Set(mergedSources.map((s: any) => `${s.kind}|${s.ref}|${s.role}`));
    for (const s of input.sources) {
      const key = `${s.kind}|${s.ref}|${s.role}`;
      if (!seen.has(key)) {
        mergedSources.push(s);
        seen.add(key);
      }
    }
    const aliases = Array.from(new Set([...(existing.aliases || []), ...(input.aliases || [])])).slice(0, 12);
    const tags = Array.from(new Set([...(existing.tags || []), ...(input.tags || [])])).slice(0, 8);
    const entities = Array.from(new Set([...(existing.entities || []), ...(input.entities || [])]));
    return {
      ...existing,
      ...(input.extraPageData || {}),
      title: input.title || existing.title,
      source_type: existing.source_type, // immutable creation path
      aliases,
      tags,
      entities,
      project_id: existing.project_id,
      project: existing.project,
      sources: mergedSources,
      claim_type: existing.claim_type === 'fact' && claimType === 'hypothesis' ? 'fact' : claimType,
      confidence: input.confidence ?? existing.confidence,
      updated_at: now,
      semantic_updated_at: now,
    };
  }
  const ttl = {
    knowledge: config.layers.knowledge.default_review_ttl,
    memory: config.layers.memory.default_review_ttl,
    handoff: config.layers.memory.handoff_review_ttl,
  };
  const page: PageData = {
    schema_version: 2,
    id: input.targetPageId,
    title: input.title,
    type: input.pageType as any,
    layer: layer as any,
    scope,
    source_type: sourceType as any,
    created_by_operation: input.operationId,
    aliases: input.aliases ?? [],
    tags: input.tags ?? [],
    entities: input.entities ?? [],
    project_id: projectId,
    project: projectAlias,
    sources: input.sources,
    claim_type: claimType as any,
    verified_at: null,
    verified_by: null,
    verified_against: null,
    approved_by: null,
    approval_id: null,
    review_after: computeReviewAfter(layer, input.pageType, now, ttl),
    status: 'active',
    review_reasons: [],
    conflict_with: [],
    superseded_by: null,
    deprecation_reason: null,
    promoted_from: null,
    confidence: input.confidence ?? 0.5,
    created_at: now,
    updated_at: now,
    semantic_updated_at: now,
    last_reviewed_at: now,
  };
  if (input.extraPageData) Object.assign(page, input.extraPageData);
  return page;
}

export function createProposal(input: NewProposalInput): Proposal {
  const root = input.root;
  const config = loadConfig(root);
  recoverJournals(root);
  ensureDirSafe(proposalsDir(root), 0o700);
  const now = nowIso();
  const action = input.action ?? 'add';
  const mode = input.mode ?? config.policy.mode;
  const relTarget = pagePathForId(input.targetPageId);
  const absTarget = safeResolve(root, relTarget);
  const existingText = readTextIfExists(absTarget);
  let existingData: PageData | null = null;
  if (existingText !== null) {
    if (action === 'add') {
      // Same target already exists; update proposal should be explicit, but avoid overwriting silently.
      const parsedExisting = parseFrontmatter(existingText);
      existingData = parsedExisting.data as PageData;
    } else {
      const parsedExisting = parseFrontmatter(existingText);
      existingData = parsedExisting.data as PageData;
    }
  }
  const effectiveAction = existingData && action === 'add' ? 'update' : action;
  if (existingData && (input.kind.startsWith('trace') || input.sourceType === 'trace') && activeOverridesForPage(root, input.targetPageId).length > 0) {
    throw new TraceWikiError('OVERRIDE_PROTECTED', `page has an active manual override: ${input.targetPageId}`);
  }
  const pageData = buildPageData(input, config, now, existingData);
  if (effectiveAction === 'add' && existingData) {
    throw new TraceWikiError('PAGE_EXISTS', `page already exists: ${input.targetPageId}; use an update proposal`);
  }
  // For trace writer, enforce layer=memory and source_type=trace; no knowledge writes.
  if (input.kind.startsWith('trace') || sourceTypeIsTrace(input)) {
    if (pageData.layer !== 'memory') throw new TraceWikiError('LAYER_VIOLATION', 'trace writer may only target memory');
  }
  const errors = validatePageData(pageData, relTarget);
  if (errors.length) throw new TraceWikiError('SCHEMA_INVALID', errors.join('; '), { errors });
  const pageText = stringifyFrontmatter(pageData, input.body);

  const overlay = new Map<string, PageData>([[relTarget, pageData]]);
  const indexRel = `wiki/${pageData.layer}/index.md`;
  const indexAfter = buildLayerIndexContent(root, pageData.layer, overlay);
  const logBefore = readLog(root);
  const logLine = formatLogLine({
    timestamp: now,
    op: effectiveAction === 'add' ? 'add' : effectiveAction,
    operation: input.operationId,
    proposal_revision: 1,
    layer: pageData.layer,
    source_type: pageData.source_type,
    page: relTarget.replace(/^wiki\//, ''),
    base_sha256: existingText !== null ? sha256Hex(existingText).slice(0, 12) : 'null',
    after_sha256: sha256Hex(pageText).slice(0, 12),
    mode,
    result: 'applied',
  });
  const logAfter = appendLogOperation(logBefore, logLine, input.operationId);

  const files: ProposalFile[] = [
    { path: relTarget, before: existingText, after: pageText, mode: 0o644 },
    { path: indexRel, before: readTextIfExists(safeResolve(root, indexRel)), after: indexAfter, mode: 0o644 },
    { path: 'wiki/log.md', before: logBefore, after: logAfter, mode: 0o644 },
  ];
  const baseFiles: BaseFile[] = files.map((f) => baseFileFor(root, f.path));
  // Ensure base files read once are consistent.
  for (const f of files) {
    const bf = baseFiles.find((b) => b.path === f.path)!;
    const expected = f.before === null ? null : sha256Hex(f.before);
    if (bf.sha256 !== expected) {
      throw new TraceWikiError('BASE_CONTENT_CHANGED', `content changed while preparing proposal: ${f.path}`);
    }
  }
  const hashInput = {
    operation_id: input.operationId,
    revision: 1,
    action: effectiveAction,
    target_page_id: input.targetPageId,
    base_files: baseFiles,
    files: files.map((f) => ({ path: f.path, after_sha256: f.after === null ? null : sha256Hex(f.after) })),
  };
  const proposalSha = canonicalHash(hashInput);
  const proposalId = randomId('prop', 6);
  const policyEval = input.policyEvaluation ?? {
    mode,
    requires_review: true,
    eligible_auto: false,
    reasons: ['MVP_REVIEW_MODE'],
  };
  if (policyEval.requires_review !== true) policyEval.requires_review = true;
  if (policyEval.eligible_auto !== false) policyEval.eligible_auto = false;
  if (!Array.isArray(policyEval.reasons)) policyEval.reasons = [];
  if (!policyEval.reasons.includes('MVP_REVIEW_MODE')) policyEval.reasons.push('MVP_REVIEW_MODE');
  const proposal: Proposal = {
    proposal_id: proposalId,
    operation_id: input.operationId,
    revision: 1,
    kind: input.kind,
    action: effectiveAction,
    status: 'pending',
    mode,
    target_layer: pageData.layer,
    target_page_id: input.targetPageId,
    page_type: input.pageType,
    source_type: input.sourceType,
    title: input.title,
    claim_type: pageData.claim_type,
    confidence: pageData.confidence,
    reason: input.reason ?? '',
    policy_evaluation: policyEval,
    base_files: baseFiles,
    files,
    proposal_sha256: proposalSha,
    created_at: now,
    updated_at: now,
    candidate: input.candidate ?? null,
    manual_record: input.manualRecord ?? null,
    fingerprint: input.fingerprint ?? null,
  };
  // Persist proposal JSON before SQLite so state can be rebuilt from private proposal store.
  writeJsonAtomic(proposalFilePath(root, proposalId), proposal, 0o600);
  upsertProposalSummary(root, proposal);
  // Record operation intent in sqlite (operation row status queued).
  const db = openState(root);
  try {
    db.prepare(`
      INSERT INTO operations(operation_id, proposal_id, kind, status, proposal_revision, proposal_sha256, target_page_id, mode, base_files_json, created_at)
      VALUES(?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?)
      ON CONFLICT(operation_id) DO UPDATE SET
        proposal_id = excluded.proposal_id,
        status = 'queued',
        proposal_revision = excluded.proposal_revision,
        proposal_sha256 = excluded.proposal_sha256,
        base_files_json = excluded.base_files_json
    `).run(
      proposal.operation_id,
      proposal.proposal_id,
      proposal.kind,
      proposal.revision,
      proposal.proposal_sha256,
      proposal.target_page_id,
      proposal.mode,
      JSON.stringify(proposal.base_files),
      proposal.created_at,
    );
  } finally {
    closeState(db);
  }
  return proposal;
}

function sourceTypeIsTrace(input: NewProposalInput): boolean {
  return input.sourceType === 'trace' || (Array.isArray(input.sources) && input.sources.length > 0 && input.sources.every((s) => s.kind === 'trace'));
}

export function loadProposal(root: string, proposalIdOrOperationId: string): Proposal {
  const direct = proposalFilePath(root, proposalIdOrOperationId);
  const fileProposal = readJsonIfExists<Proposal>(direct);
  if (fileProposal) return fileProposal;
  // Search files for operation id match.
  const dir = proposalsDir(root);
  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      const p = readJsonIfExists<Proposal>(path.join(dir, name));
      if (p && (p.proposal_id === proposalIdOrOperationId || p.operation_id === proposalIdOrOperationId)) return p;
    }
  }
  throw new TraceWikiError('NOT_FOUND', `proposal not found: ${proposalIdOrOperationId}`);
}

export function saveProposal(root: string, proposal: Proposal): void {
  proposal.updated_at = nowIso();
  writeJsonAtomic(proposalFilePath(root, proposal.proposal_id), proposal, 0o600);
  upsertProposalSummary(root, proposal);
}

export function listProposals(root: string, status: string | null = null): Proposal[] {
  const dir = proposalsDir(root);
  const out: Proposal[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith('.json')) continue;
    const p = readJsonIfExists<Proposal>(path.join(dir, name));
    if (!p) continue;
    if (status && status !== 'all' && p.status !== status) continue;
    out.push(p);
  }
  out.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || a.proposal_id.localeCompare(b.proposal_id));
  return out;
}

export function proposalDiff(root: string, proposal: Proposal): string {
  const parts: string[] = [];
  for (const f of proposal.files) {
    const diff = unifiedDiff(`a/${f.path}`, f.before ?? '', `b/${f.path}`, f.after ?? '');
    if (diff) parts.push(diff);
  }
  return parts.join('\n');
}


function validateProposalShape(proposal: Proposal): void {
  if (!/^[a-z-]+:[a-z0-9-]+$/.test(proposal.target_page_id || '')) {
    throw new TraceWikiError('PATH_ESCAPE', `invalid target_page_id in proposal: ${proposal.target_page_id}`);
  }
  if (!Array.isArray(proposal.files) || proposal.files.length === 0) throw new TraceWikiError('SCHEMA_INVALID', 'proposal has no files');
  for (const f of proposal.files) {
    const normalized = normalizeRelPath(f.path);
    if (!normalized.startsWith('wiki/')) throw new TraceWikiError('PATH_ESCAPE', `proposal path escapes wiki: ${f.path}`);
  }
}

export function createApproval(root: string, proposalId: string, ttl = '15m'): Approval {
  const proposal = loadProposal(root, proposalId);
  validateProposalShape(proposal);
  if (proposal.status !== 'pending') {
    throw new TraceWikiError('PROPOSAL_NOT_PENDING', `proposal is ${proposal.status}: ${proposalId}`);
  }
  ensureDirSafe(approvalsDir(root), 0o700);
  const now = nowIso();
  const expires = new Date(Date.parse(now) + parseDurationMs(ttl)).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const approval: Approval = {
    approval_id: newApprovalId(),
    actor: 'user:local',
    uid: typeof process.getuid === 'function' ? process.getuid() : null,
    operation_id: proposal.operation_id,
    proposal_id: proposal.proposal_id,
    proposal_revision: proposal.revision,
    proposal_sha256: proposal.proposal_sha256,
    base_files: proposal.base_files,
    action: proposal.action,
    created_at: now,
    expires_at: expires,
    nonce: randomId('nonce', 12),
    consumed: false,
    consumed_at: null,
    consumed_operation_id: null,
  };
  writeJsonAtomic(approvalFilePath(root, approval.approval_id), approval, 0o600);
  return approval;
}

export function loadApproval(root: string, approvalId: string): Approval {
  const a = readJsonIfExists<Approval>(approvalFilePath(root, approvalId));
  if (!a) throw new TraceWikiError('APPROVAL_NOT_FOUND', `approval not found: ${approvalId}`);
  return a;
}

function validateApproval(approval: Approval, proposal: Proposal): void {
  if (approval.consumed) throw new TraceWikiError('APPROVAL_CONSUMED', `approval already consumed: ${approval.approval_id}`);
  if (Date.parse(approval.expires_at) <= Date.now()) throw new TraceWikiError('APPROVAL_EXPIRED', 'approval has expired');
  if (approval.proposal_id !== proposal.proposal_id || approval.operation_id !== proposal.operation_id) {
    throw new TraceWikiError('APPROVAL_MISMATCH', 'approval does not match proposal identity');
  }
  if (approval.proposal_revision !== proposal.revision) {
    throw new TraceWikiError('APPROVAL_MISMATCH', 'approval revision does not match proposal revision');
  }
  if (approval.proposal_sha256 !== proposal.proposal_sha256) {
    throw new TraceWikiError('APPROVAL_MISMATCH', 'approval hash does not match proposal hash');
  }
  if (approval.action !== proposal.action) throw new TraceWikiError('APPROVAL_MISMATCH', 'approval action mismatch');
  if (stableStringify(approval.base_files) !== stableStringify(proposal.base_files)) {
    throw new TraceWikiError('APPROVAL_MISMATCH', 'approval base files do not match proposal base files');
  }
  if (typeof process.getuid === 'function' && approval.uid !== null && approval.uid !== process.getuid()) {
    throw new TraceWikiError('APPROVAL_MISMATCH', 'approval uid does not match current user');
  }
}

export function checkBaseFiles(root: string, proposal: Proposal): { ok: boolean; changed: BaseFile[] } {
  const changed: BaseFile[] = [];
  for (const bf of proposal.base_files) {
    const cur = baseFileFor(root, bf.path);
    if (cur.existed !== bf.existed || cur.sha256 !== bf.sha256) changed.push(bf);
  }
  return { ok: changed.length === 0, changed };
}

function isProposalPagePath(f: ProposalFile): boolean {
  return /^wiki\/(knowledge|memory)\/(concepts|guides|entities|syntheses|decisions|pitfalls|playbooks|session-handoffs)\/[a-z0-9-]+\.md$/.test(f.path);
}

function validateAfterFiles(root: string, proposal: Proposal, files: ProposalFile[] = proposal.files): void {
  for (const f of files) {
    if (!f.path.startsWith('wiki/')) throw new TraceWikiError('PATH_ESCAPE', `unsafe proposal path: ${f.path}`);
    if (f.path.startsWith('wiki/knowledge/') || f.path.startsWith('wiki/memory/')) {
      if (f.path.endsWith('index.md')) continue;
      if (f.after === null) continue;
      if (!f.after) continue;
      if (hasDisallowedControlChars(f.after)) throw new TraceWikiError('SCHEMA_INVALID', `proposal page contains disallowed control characters: ${f.path}`);
      if (!isProposalPagePath(f)) {
        throw new TraceWikiError('PATH_ESCAPE', `invalid page path in proposal: ${f.path}`);
      }
      const parsed = parseFrontmatter(f.after);
      const errs = validatePageData(parsed.data, f.path);
      if (errs.length) throw new TraceWikiError('SCHEMA_INVALID', errs.join('; '), { path: f.path, errors: errs });
      const errorsPath = validatePagePath(parsed.data, f.path);
      if (errorsPath.length) throw new TraceWikiError('SCHEMA_INVALID', errorsPath.join('; '));
      if (proposal.source_type === 'trace' && (parsed.data.layer !== 'memory' || parsed.data.source_type !== 'trace')) {
        throw new TraceWikiError('LAYER_VIOLATION', 'trace proposal must target memory page with source_type=trace');
      }
    }
  }
}

function applyApprovalAttribution(proposal: Proposal, approval: Approval): ProposalFile[] {
  const attributed = proposal.files.map((f) => {
    if (!isProposalPagePath(f) || f.after === null) return f;
    const parsed = parseFrontmatter(f.after);
    parsed.data.approved_by = approval.actor;
    parsed.data.approval_id = approval.approval_id;
    return { ...f, after: stringifyFrontmatter(parsed.data, parsed.body) };
  });
  return syncLogAfterHashes(proposal, attributed);
}

function syncLogAfterHashes(proposal: Proposal, files: ProposalFile[]): ProposalFile[] {
  const targetRel = pagePathForId(proposal.target_page_id);
  const target = files.find((f) => f.path === targetRel && f.after !== null)
    || files.find((f) => isProposalPagePath(f) && f.after !== null);
  if (!target || target.after === null) return files;
  const afterHash12 = sha256Hex(target.after).slice(0, 12);
  return files.map((f) => {
    if (f.path !== 'wiki/log.md' || f.after === null) return f;
    let changed = false;
    const lines = f.after.split('\n').map((line) => {
      const parts = line.split(' | ');
      if (!parts.includes(`operation=${proposal.operation_id}`)) return line;
      let found = false;
      const nextParts = parts.map((part) => {
        if (!part.startsWith('after_sha256=')) return part;
        found = true;
        if (part === `after_sha256=${afterHash12}`) return part;
        changed = true;
        return `after_sha256=${afterHash12}`;
      });
      if (!found) {
        changed = true;
        nextParts.push(`after_sha256=${afterHash12}`);
      }
      return nextParts.join(' | ');
    });
    return changed ? { ...f, after: lines.join('\n') } : f;
  });
}

export function applyProposal(root: string, proposalId: string, approvalId: string): any {
  recoverJournals(root);
  let proposal = loadProposal(root, proposalId);
  if (proposal.status === 'applied') {
    return { applied: false, already_applied: true, proposal_id: proposal.proposal_id, operation_id: proposal.operation_id };
  }
  if (proposal.status !== 'pending') {
    throw new TraceWikiError('PROPOSAL_NOT_PENDING', `proposal is ${proposal.status}, cannot apply`);
  }
  validateProposalShape(proposal);
  const approval = loadApproval(root, approvalId);
  validateApproval(approval, proposal);
  validateAfterFiles(root, proposal);
  const attributedFiles = applyApprovalAttribution(proposal, approval);
  validateAfterFiles(root, proposal, attributedFiles);
  const files: FileChange[] = attributedFiles.map((f) => ({ path: f.path, after: f.after, mode: f.mode }));
  const result = commitFileSet({
    root,
    operationId: proposal.operation_id,
    kind: proposal.kind,
    actor: 'user:local',
    mode: proposal.mode,
    approvalId: approval.approval_id,
    proposalId: proposal.proposal_id,
    proposalRevision: proposal.revision,
    proposalSha256: proposal.proposal_sha256,
    targetPageId: proposal.target_page_id,
    files,
    expectedBaseFiles: proposal.base_files,
  });
  // Reload proposal in case recovery already marked it applied.
  proposal = loadProposal(root, proposal.proposal_id);
  proposal.status = 'applied';
  proposal.applied_at = proposal.applied_at || nowIso();
  proposal.approval_id = approval.approval_id;
  saveProposal(root, proposal);
  // Consume approval (single use, retained for audit).
  approval.consumed = true;
  approval.consumed_at = nowIso();
  approval.consumed_operation_id = proposal.operation_id;
  writeJsonAtomic(approvalFilePath(root, approval.approval_id), approval, 0o600);
  return {
    applied: result.applied,
    already_applied: result.already_applied,
    proposal_id: proposal.proposal_id,
    operation_id: proposal.operation_id,
    git_revision: result.git_revision,
    git_error: result.git_error ?? null,
    files: proposal.files.map((f) => f.path),
  };
}

export function rejectProposal(root: string, proposalId: string, reason: string): Proposal {
  const proposal = loadProposal(root, proposalId);
  if (proposal.status !== 'pending') {
    throw new TraceWikiError('PROPOSAL_NOT_PENDING', `proposal is ${proposal.status}, cannot reject`);
  }
  proposal.status = 'rejected';
  proposal.rejected_at = nowIso();
  proposal.rejection_reason = reason || 'rejected by user';
  proposal.updated_at = proposal.rejected_at;
  saveProposal(root, proposal);
  if (proposal.fingerprint) {
    const db = openState(root);
    try {
      const expires = new Date(Date.now() + 30 * 86400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
      db.prepare(`
        INSERT INTO skip_cache(fingerprint, reason, expires_at, created_at, detail_json)
        VALUES(?, 'rejected', ?, ?, ?)
        ON CONFLICT(fingerprint) DO UPDATE SET reason = excluded.reason, expires_at = excluded.expires_at, created_at = excluded.created_at, detail_json = excluded.detail_json
      `).run(proposal.fingerprint, expires, proposal.rejected_at, JSON.stringify({ proposal_id: proposal.proposal_id }));
    } finally {
      closeState(db);
    }
  }
  return proposal;
}
