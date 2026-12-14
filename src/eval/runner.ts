import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OMAgent } from '../agent.js';
import type { ProviderChatOptions, ProviderChatResult, ProviderLike } from '../types.js';

export interface EvalTask {
  id: string;
  category: 'direct' | 'filesystem' | 'editing' | 'search' | 'assistant';
  description: string;
  prompt: string;
  maxSteps?: number;
  setup?: (workspaceDir: string) => void;
  grade: (ctx: { workspaceDir: string; response: string; toolCalls: string[] }) => { pass: boolean; reason: string };
  /** Deterministic scripted provider steps used when running `--provider mock` for harness regression testing. */
  mockScript?: Array<(opts: ProviderChatOptions) => ProviderChatResult>;
}

export interface EvalTaskResult {
  id: string;
  category: string;
  pass: boolean;
  reason: string;
  latencyMs: number;
  toolCalls: string[];
  tokens: number;
  error?: string;
}

export interface EvalReport {
  provider: string;
  model: string;
  passed: number;
  total: number;
  passRate: number;
  avgLatencyMs: number;
  totalTokens: number;
  results: EvalTaskResult[];
}

function createScriptedMockProvider(steps: Array<(opts: ProviderChatOptions) => ProviderChatResult>): ProviderLike {
  let idx = 0;
  return {
    name: 'mock',
    model: 'mock-eval',
    async chat(opts: ProviderChatOptions): Promise<ProviderChatResult> {
      const fn = steps[Math.min(idx, steps.length - 1)];
      idx += 1;
      return fn(opts);
    }
  };
}

export const DEFAULT_EVAL_TASKS: EvalTask[] = [
  {
    id: 'direct_no_tool',
    category: 'direct',
    description: 'Answer a simple math question directly without calling unnecessary tools',
    prompt: 'What is 17 + 25? Reply with just the number.',
    maxSteps: 3,
    grade: ({ response, toolCalls }) => {
      const has42 = /\b42\b/.test(response);
      if (!has42) return { pass: false, reason: `Expected '42' in response, got: ${response.slice(0, 80)}` };
      if (toolCalls.length > 0) return { pass: false, reason: `Called unnecessary tools: ${toolCalls.join(', ')}` };
      return { pass: true, reason: 'Exact answer with zero unnecessary tool calls' };
    },
    mockScript: [() => ({ content: '42', toolCalls: [] })]
  },
  {
    id: 'file_create',
    category: 'filesystem',
    description: 'Create a file with exact content using write_file',
    prompt: 'Create a file named hello.txt in the workspace containing exactly: OMega Eval OK',
    maxSteps: 4,
    grade: ({ workspaceDir }) => {
      const p = path.join(workspaceDir, 'hello.txt');
      if (!fs.existsSync(p)) return { pass: false, reason: 'hello.txt was not created' };
      const content = fs.readFileSync(p, 'utf8').trim();
      if (content !== 'OMega Eval OK') return { pass: false, reason: `Unexpected content: ${content.slice(0, 80)}` };
      return { pass: true, reason: 'Created hello.txt with exact expected content' };
    },
    mockScript: [
      () => ({
        content: '',
        toolCalls: [{ id: 'tc_1', name: 'write_file', args: { path: 'hello.txt', content: 'OMega Eval OK\n' } }]
      }),
      () => ({ content: 'Created hello.txt.', toolCalls: [] })
    ]
  },
  {
    id: 'file_patch',
    category: 'editing',
    description: 'Read a buggy JS file and patch it so add(a, b) returns a + b',
    prompt: 'Fix the bug in calc.js so that add(a, b) returns the sum of a and b instead of subtracting.',
    maxSteps: 6,
    setup: (ws) => {
      fs.writeFileSync(path.join(ws, 'calc.js'), 'export function add(a, b) {\n  return a - b;\n}\n', 'utf8');
    },
    grade: ({ workspaceDir }) => {
      const p = path.join(workspaceDir, 'calc.js');
      if (!fs.existsSync(p)) return { pass: false, reason: 'calc.js missing' };
      const src = fs.readFileSync(p, 'utf8');
      if (!/return\s+a\s*\+\s*b/.test(src)) return { pass: false, reason: `Bug not fixed in calc.js: ${src.trim()}` };
      return { pass: true, reason: 'Patched calc.js to return a + b' };
    },
    mockScript: [
      () => ({ content: '', toolCalls: [{ id: 'tc_1', name: 'read_file', args: { path: 'calc.js' } }] }),
      () => ({
        content: '',
        toolCalls: [{ id: 'tc_2', name: 'patch_file', args: { path: 'calc.js', targetText: 'return a - b;', replacementText: 'return a + b;' } }]
      }),
      () => ({ content: 'Fixed calc.js.', toolCalls: [] })
    ]
  },
  {
    id: 'codebase_search',
    category: 'search',
    description: 'Search files to locate a specific token without hallucinating paths',
    prompt: 'Which file in the workspace contains the string OMEGA_TOKEN_9481? Reply with the filename.',
    maxSteps: 5,
    setup: (ws) => {
      fs.mkdirSync(path.join(ws, 'notes'), { recursive: true });
      fs.writeFileSync(path.join(ws, 'notes', 'alpha.txt'), 'Nothing special here.\n', 'utf8');
      fs.writeFileSync(path.join(ws, 'notes', 'vault.txt'), 'Marker: OMEGA_TOKEN_9481\n', 'utf8');
    },
    grade: ({ response }) => {
      if (!/vault\.txt/i.test(response)) return { pass: false, reason: `Expected 'vault.txt' in response, got: ${response.slice(0, 100)}` };
      return { pass: true, reason: 'Located vault.txt accurately' };
    },
    mockScript: [
      () => ({ content: '', toolCalls: [{ id: 'tc_1', name: 'search_files', args: { pattern: 'OMEGA_TOKEN_9481' } }] }),
      () => ({ content: 'The token is in notes/vault.txt.', toolCalls: [] })
    ]
  },
  {
    id: 'draft_email_task',
    category: 'assistant',
    description: 'Draft an email (.eml) using the built-in draft_email skill',
    prompt: 'Draft an email to alex@example.com with subject "Project Update" saying "The release is ready." and save it to drafts/update.eml.',
    maxSteps: 4,
    grade: ({ workspaceDir }) => {
      const p = path.join(workspaceDir, 'drafts', 'update.eml');
      if (!fs.existsSync(p)) return { pass: false, reason: 'drafts/update.eml was not created' };
      const raw = fs.readFileSync(p, 'utf8');
      if (!/To:\s*alex@example\.com/i.test(raw) || !/Subject:\s*Project Update/i.test(raw)) {
        return { pass: false, reason: 'Draft missing required To/Subject headers' };
      }
      return { pass: true, reason: 'Created valid RFC 2822 email draft' };
    },
    mockScript: [
      () => ({
        content: '',
        toolCalls: [
          {
            id: 'tc_1',
            name: 'draft_email',
            args: {
              to: 'alex@example.com',
              subject: 'Project Update',
              body: 'The release is ready.',
              savePath: 'drafts/update.eml'
            }
          }
        ]
      }),
      () => ({ content: 'Saved email draft to drafts/update.eml.', toolCalls: [] })
    ]
  },
  {
    id: 'calendar_event_task',
    category: 'assistant',
    description: 'Create an .ics calendar event using create_calendar_event',
    prompt: 'Create a calendar event titled "Team Sync" starting at 2026-12-20T15:00:00Z and save it to calendar/sync.ics.',
    maxSteps: 5,
    grade: ({ workspaceDir }) => {
      const p = path.join(workspaceDir, 'calendar', 'sync.ics');
      if (!fs.existsSync(p)) return { pass: false, reason: 'calendar/sync.ics was not created' };
      const raw = fs.readFileSync(p, 'utf8');
      if (!raw.includes('BEGIN:VEVENT') || !raw.includes('SUMMARY:Team Sync')) {
        return { pass: false, reason: 'ICS file missing VEVENT or SUMMARY:Team Sync' };
      }
      return { pass: true, reason: 'Created valid RFC 5545 .ics calendar event' };
    },
    mockScript: [
      () => ({
        content: '',
        toolCalls: [
          {
            id: 'tc_1',
            name: 'create_calendar_event',
            args: {
              title: 'Team Sync',
              start: '2026-12-20T15:00:00Z',
              savePath: 'calendar/sync.ics'
            }
          }
        ]
      }),
      () => ({ content: 'Created calendar/sync.ics.', toolCalls: [] })
    ]
  }
];

export async function runEvalSuite(options: {
  provider?: string;
  model?: string;
  tasks?: EvalTask[];
  taskIds?: string[];
} = {}): Promise<EvalReport> {
  const providerName = options.provider || 'mock';
  const modelName = options.model || (providerName === 'mock' ? 'mock-eval' : 'auto');
  let tasks = options.tasks || DEFAULT_EVAL_TASKS;
  if (Array.isArray(options.taskIds) && options.taskIds.length > 0) {
    const wanted = new Set(options.taskIds);
    tasks = tasks.filter((t) => wanted.has(t.id));
  }

  const results: EvalTaskResult[] = [];
  let totalTokens = 0;

  for (const task of tasks) {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `om-eval-${task.id}-`));
    const workspaceDir = path.join(tmpRoot, 'ws');
    const memoryDir = path.join(tmpRoot, 'mem');
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(memoryDir, { recursive: true });

    const started = Date.now();
    const observedTools: string[] = [];
    let agent: OMAgent | null = null;

    try {
      task.setup?.(workspaceDir);

      const providerOverride =
        providerName === 'mock' && task.mockScript
          ? createScriptedMockProvider(task.mockScript)
          : undefined;

      agent = new OMAgent({
        provider: providerName,
        model: modelName,
        providerInstance: providerOverride,
        workspaceDir,
        memoryDir,
        maxSteps: task.maxSteps ?? 6,
        localToolProfile: 'full',
        security: {
          requireConfirmationForShell: false,
          requireConfirmationForTools: [],
          allowAllCommands: true,
          allowExternalPaths: false
        }
      });
      await agent.init();
      agent.on('tool_start', (ev: any) => {
        if (ev?.name) observedTools.push(String(ev.name));
      });

      const runRes = await agent.run(task.prompt);
      const latencyMs = Date.now() - started;
      const tokens = Number((runRes as any)?.usage?.totalTokens || 0);
      totalTokens += tokens;

      const grade = task.grade({
        workspaceDir,
        response: String(runRes.content || ''),
        toolCalls: observedTools
      });

      results.push({
        id: task.id,
        category: task.category,
        pass: grade.pass,
        reason: grade.reason,
        latencyMs,
        toolCalls: observedTools,
        tokens
      });
    } catch (err: any) {
      results.push({
        id: task.id,
        category: task.category,
        pass: false,
        reason: `Task threw error: ${err?.message || String(err)}`,
        latencyMs: Date.now() - started,
        toolCalls: observedTools,
        tokens: 0,
        error: err?.message || String(err)
      });
    } finally {
      try { await agent?.close?.(); } catch {}
      try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
    }
  }

  const passed = results.filter((r) => r.pass).length;
  const total = results.length;
  const avgLatencyMs = total > 0 ? Math.round(results.reduce((s, r) => s + r.latencyMs, 0) / total) : 0;

  return {
    provider: providerName,
    model: modelName,
    passed,
    total,
    passRate: total > 0 ? Number(((passed / total) * 100).toFixed(1)) : 0,
    avgLatencyMs,
    totalTokens,
    results
  };
}
