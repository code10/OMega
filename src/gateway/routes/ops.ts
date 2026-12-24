import type http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { readJsonBody } from '../httpUtils.js';
import type { AuthenticatedUser } from '../auth.js';

export interface OpsRouteContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  pathname: string;
  url: URL;
  agent: any;
  authUser?: AuthenticatedUser | null;
}

/**
 * Workspace snapshots, artifacts/cleanup, audit ledger, cost summary, and bug report routes.
 */
export async function handleOpsRoutes(ctx: OpsRouteContext): Promise<boolean> {
  const { req, res, pathname, url, agent: reqAgent, authUser } = ctx;

  // Workspace Snapshots & Rollback (/api/snapshots)
  if (pathname === '/api/snapshots' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, snapshots: reqAgent.snapshots.listRuns() }, null, 2));
    return true;
  }

  const snapDiffMatch = pathname.match(/^\/api\/snapshots\/([^/]+)\/diff$/);
  if (snapDiffMatch && req.method === 'GET') {
    const runId = decodeURIComponent(snapDiffMatch[1]);
    const diff = reqAgent.snapshots.diff(runId);
    res.writeHead(diff ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(diff ? { success: true, ...diff } : { success: false, error: 'Snapshot not found' }, null, 2));
    return true;
  }

  const snapRollbackMatch = pathname.match(/^\/api\/snapshots\/([^/]+)\/rollback$/);
  if (snapRollbackMatch && req.method === 'POST') {
    const runId = decodeURIComponent(snapRollbackMatch[1]);
    const rb = reqAgent.snapshots.rollback(runId);
    res.writeHead(rb.success ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(rb, null, 2));
    return true;
  }

  // Workspace Maintenance: inspect & clear .om_snapshots and .om-worktrees
  if (pathname === '/api/workspace/artifacts' && req.method === 'GET') {
    const snapshotsCount = reqAgent.snapshots.listRuns().length;
    const worktreesCount = typeof reqAgent.git?.listWorktreeDirs === 'function'
      ? reqAgent.git.listWorktreeDirs().length
      : 0;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, snapshotsCount, worktreesCount }, null, 2));
    return true;
  }

  if (pathname === '/api/workspace/cleanup' && req.method === 'POST') {
    const data: Record<string, any> = (await readJsonBody(req, res)) || {};
    const clearSnapshots = data.snapshots !== false;
    const clearWorktrees = data.worktrees !== false;
    const snapRes = clearSnapshots ? reqAgent.snapshots.clearAll() : { removedSnapshots: 0 };
    const wtRes = clearWorktrees && typeof reqAgent.git?.clearWorktrees === 'function'
      ? reqAgent.git.clearWorktrees()
      : { removedWorktrees: 0, prunedBranches: 0 };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      success: true,
      removedSnapshots: snapRes.removedSnapshots,
      removedWorktrees: wtRes.removedWorktrees,
      prunedBranches: wtRes.prunedBranches
    }, null, 2));
    return true;
  }

  // GET /api/audit & GET /api/audit/costs (Tamper-evident audit ledger & cost summary)
  if (pathname === '/api/audit' && req.method === 'GET') {
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit') || 100)));
    const type = url.searchParams.get('type') as any;
    const sessionId = url.searchParams.get('sessionId') || undefined;
    const daemonId = url.searchParams.get('daemonId') || undefined;
    const ownerFilter = url.searchParams.get('ownerId') || undefined;
    const ledger = reqAgent.audit;
    const entries = ledger.query({
      ownerId: ownerFilter,
      sessionId,
      daemonId,
      type: type || undefined,
      limit
    });
    const chain = ledger.verifyChain();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ chain, count: entries.length, entries }));
    return true;
  }

  if (pathname === '/api/audit/costs' && req.method === 'GET') {
    const sessionId = url.searchParams.get('sessionId') || undefined;
    const daemonId = url.searchParams.get('daemonId') || undefined;
    const since = url.searchParams.get('since') || undefined;
    const ownerFilter = url.searchParams.get('ownerId') || undefined;
    const summary = reqAgent.audit.getCostSummary({ ownerId: ownerFilter, sessionId, daemonId, since });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(summary));
    return true;
  }

  if (pathname === '/api/audit' && req.method === 'DELETE') {
    const result = reqAgent.audit.clear();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, ...result }));
    return true;
  }

  if (pathname === '/api/bug-reports' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const category = String(body.category || '').trim().slice(0, 64);
      const description = String(body.description || '').trim().slice(0, 2000);
      if (!category || !description) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'Category and description are required.' }));
        return true;
      }
      const id = `bug_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const entry = {
        id,
        timestamp: new Date().toISOString(),
        category,
        description,
        provider: reqAgent.config.provider,
        model: reqAgent.config.model,
        ownerId: authUser?.id || 'local'
      };
      const memDir = reqAgent.config.memoryDir || path.join(process.cwd(), 'memory');
      fs.mkdirSync(memDir, { recursive: true });
      fs.appendFileSync(path.join(memDir, 'bug-reports.jsonl'), JSON.stringify(entry) + '\n', 'utf8');

      const title = encodeURIComponent(`[Bug] ${category}: ${description.slice(0, 60)}`);
      const issueBody = encodeURIComponent(
        `**Category:** ${category}\n**Provider / Model:** ${reqAgent.config.provider} / ${reqAgent.config.model}\n\n**What happened:**\n${description}\n`
      );
      const githubIssueUrl = `https://github.com/code10/OMega/issues/new?title=${title}&body=${issueBody}`;

      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, id, githubIssueUrl }));
    } catch (err: any) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err?.message || 'Failed to save bug report' }));
    }
    return true;
  }

  return false;
}
