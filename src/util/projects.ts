export interface ProjectFilter {
  allowedProjects?: string[] | null;
  denyProjects?: string[] | null;
}

// Shared project visibility predicate used by search, MCP get/source and context.
// Denylist always wins; a non-empty allowedProjects whitelist excludes pages/events
// that have no project identity matching the whitelist (including global pages).
export function isProjectAllowed(project: string | null | undefined, projectId: string | null | undefined, filter: ProjectFilter = {}): boolean {
  const deny = filter.denyProjects || [];
  const p = project === null || project === undefined ? null : String(project);
  const pid = projectId === null || projectId === undefined ? null : String(projectId);
  if (p && deny.includes(p)) return false;
  if (pid && deny.includes(pid)) return false;
  const allowedRaw = filter.allowedProjects;
  if (allowedRaw && allowedRaw.length > 0) {
    const allowed = new Set(allowedRaw.map((v) => String(v)));
    const okP = !!p && allowed.has(p);
    const okId = !!pid && allowed.has(pid);
    if (!okP && !okId) return false;
  }
  return true;
}
