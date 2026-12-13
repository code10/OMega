import type http from 'node:http';
import path from 'node:path';
import { readJsonBody, sendJson } from '../httpUtils.js';

export interface SessionRouteContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  pathname: string;
  agent: any;
  sessionManager?: any;
}

export async function handleSessionRoutes(ctx: SessionRouteContext): Promise<boolean> {
  const { req, res, pathname, agent, sessionManager } = ctx;

  // POST /api/reset
  if (pathname === '/api/reset' && req.method === 'POST') {
    if (sessionManager?.createNewSession) {
      const { sessionId: newId, agent: newAgent } = sessionManager.createNewSession();
      sendJson(res, 200, {
        success: true,
        sessionId: newId,
        contextUsage: typeof newAgent.getContextUsage === 'function' ? newAgent.getContextUsage() : undefined
      });
      return true;
    }
    agent.reset();
    sendJson(res, 200, {
      success: true,
      sessionId: agent.sessionId,
      contextUsage: typeof agent.getContextUsage === 'function' ? agent.getContextUsage() : undefined
    });
    return true;
  }

  // POST /api/clear or POST /api/sessions/clear
  if ((pathname === '/api/clear' || pathname === '/api/sessions/clear') && req.method === 'POST') {
    const activeAgent = sessionManager?.getAgent ? sessionManager.getAgent() : agent;
    const cleared = activeAgent.clearCurrentSession();
    sendJson(res, 200, {
      ...cleared,
      contextUsage: typeof activeAgent.getContextUsage === 'function' ? activeAgent.getContextUsage() : undefined
    });
    return true;
  }

  // GET /api/sessions
  if (pathname === '/api/sessions' && req.method === 'GET') {
    try {
      /** @type {Array<Record<string, any>>} */
      const sessions = agent.memory.listSessions();
      const currentSessionId = sessionManager?.activeSessionId || agent.sessionId;
      const seenIds = new Set(sessions.map((s: any) => s.sessionId));

      // Include all in-memory / running sessions from SessionManager so new or active sessions never disappear
      const inMemoryAgents: Array<[string, any]> = sessionManager?.sessions
        ? Array.from(sessionManager.sessions.entries())
        : (agent.sessionId ? [[agent.sessionId, agent]] : []);

      for (const [sid, sAgent] of inMemoryAgents) {
        if (!sid || seenIds.has(sid)) continue;
        const isEmpty = (sAgent.history?.length || 0) === 0 && (sAgent.answers?.length || 0) === 0;
        const isRunning = Boolean(sessionManager?.locks?.has(sid));
        if (isEmpty && sid !== currentSessionId && !isRunning) continue;
        seenIds.add(sid);
        const match = sid.match(/^session_(\d+)$/);
        const num = match ? parseInt(match[1], 10) : Infinity;
        sessions.push({
          file: `${sid}.json`,
          sessionId: sid,
          sessionNumber: num,
          timestamp: new Date().toISOString(),
          provider: sAgent.config.provider,
          model: sAgent.config.model,
          target: sAgent._getTarget?.() || 'local',
          historyLength: sAgent.history?.length || 0,
          answersCount: sAgent.answers?.length || 0,
          firstTask: sAgent.history?.[0]?.content || '(New conversation)',
          latestAnswer: sAgent.answers?.slice(-1)[0]?.answer || '',
          isCurrent: sid === currentSessionId,
          isNew: (sAgent.history?.length || 0) === 0
        });
      }
      sessions.sort((a: any, b: any) => a.sessionNumber - b.sessionNumber);
      sendJson(res, 200, { success: true, currentSessionId, sessions });
    } catch (err: any) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // POST /api/sessions/switch
  if (pathname === '/api/sessions/switch' && req.method === 'POST') {
    const data: Record<string, any> | null = await readJsonBody(req, res);
    if (!data) return true;
    const { sessionId } = data;
    if (!sessionId || !/^[a-zA-Z0-9_-]+$/.test(sessionId)) {
      sendJson(res, 400, { error: 'Valid sessionId is required' });
      return true;
    }
    try {
      if (sessionManager?.switchToSession) {
        const { sessionId: switchedId, agent: switchedAgent, sessionData } = sessionManager.switchToSession(sessionId);
        sendJson(res, 200, {
          success: true,
          sessionId: switchedId,
          provider: switchedAgent.config.provider,
          model: switchedAgent.config.model,
          target: switchedAgent._getTarget?.() || 'local',
          session: sessionData,
          contextUsage: typeof switchedAgent.getContextUsage === 'function' ? switchedAgent.getContextUsage() : undefined
        });
        return true;
      }
      const sessionData = agent.resumeSession(sessionId);
      sendJson(res, 200, {
        success: true,
        sessionId: agent.sessionId,
        session: sessionData,
        contextUsage: typeof agent.getContextUsage === 'function' ? agent.getContextUsage() : undefined
      });
    } catch (err: any) {
      sendJson(res, 400, { error: err.message });
    }
    return true;
  }

  // POST /api/sessions/reset-counter or /api/sessions/clear-all
  if ((pathname === '/api/sessions/reset-counter' || pathname === '/api/sessions/clear-all') && req.method === 'POST') {
    try {
      const resetRes = sessionManager?.resetAllSessions
        ? sessionManager.resetAllSessions()
        : agent.resetSessionCounter();
      sendJson(res, 200, {
        ...resetRes,
        contextUsage: typeof agent.getContextUsage === 'function' ? agent.getContextUsage() : undefined
      });
    } catch (err: any) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // GET /api/sessions/:sessionId/export
  if (pathname.startsWith('/api/sessions/') && pathname.endsWith('/export') && req.method === 'GET') {
    try {
      const segments = pathname.replace('/api/sessions/', '').split('/');
      const sessionId = path.basename(segments[0]);
      if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) {
        sendJson(res, 400, { error: 'Invalid session ID' });
        return true;
      }

      const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const format = (urlObj.searchParams.get('format') || 'markdown').toLowerCase();

      const sessionData = sessionId === agent.sessionId
        ? {
            sessionId: agent.sessionId,
            history: agent.history,
            answers: agent.answers || [],
            provider: agent.config.provider,
            model: agent.config.model,
            target: agent._getTarget(),
            timestamp: new Date().toISOString()
          }
        : agent.memory.loadSession(sessionId);

      if (!sessionData) {
        sendJson(res, 404, { error: `Session '${sessionId}' not found` });
        return true;
      }

      if (format === 'json') {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${sessionId}_transcript.json"`);
        res.writeHead(200);
        res.end(JSON.stringify(sessionData, null, 2));
        return true;
      }

      const history = sessionData.history || [];
      let md = `# OMega Session Transcript: ${sessionId}\n\n`;
      md += `**Date:** ${sessionData.timestamp || new Date().toISOString()}\n`;
      md += `**Provider:** ${sessionData.provider || agent.config.provider} [${sessionData.model || agent.config.model}]\n`;
      if (sessionData.target) md += `**Target:** ${sessionData.target}\n`;
      if (Array.isArray(sessionData.answers)) md += `**Model Answers Logged:** ${sessionData.answers.length}\n`;
      md += `**Total Messages:** ${history.length}\n\n---\n\n`;

      for (const msg of history) {
        let roleTitle = msg.role === 'user' ? 'User' : (msg.role === 'assistant' ? 'Agent' : msg.role);
        if (msg.role === 'assistant' && (msg.model || msg.provider)) {
          roleTitle += ` (${msg.provider || sessionData.provider || ''}: ${msg.model || sessionData.model || ''})`;
        }
        md += `### ${roleTitle}\n\n${msg.content || ''}\n\n`;
      }

      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${sessionId}_transcript.md"`);
      res.writeHead(200);
      res.end(md);
    } catch (err: any) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  return false;
}
