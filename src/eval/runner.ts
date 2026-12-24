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
  grade: (ctx: {
    workspaceDir: string;
    response: string;
    toolCalls: string[];
    toolFailures: string[];
  }) => { pass: boolean; reason: string };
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

function assertLastToolSucceeded(opts: ProviderChatOptions, expectedTool?: string): Record<string, any> {
  const messages = Array.isArray(opts.messages) ? opts.messages : [];
  const lastTool = [...messages].reverse().find((m) => m.role === 'tool');
  if (!lastTool) {
    throw new Error(`Expected tool result message${expectedTool ? ` for '${expectedTool}'` : ''}, but none was recorded in history`);
  }
  let parsed: Record<string, any> = {};
  if (typeof lastTool.content === 'string') {
    try {
      parsed = JSON.parse(lastTool.content);
    } catch {
      parsed = { raw: lastTool.content };
    }
  }
  if (parsed && parsed.success === false) {
    throw new Error(`Tool '${lastTool.name || expectedTool || 'tool'}' failed during eval: ${parsed.error || lastTool.content}`);
  }
  return parsed;
}

function createScriptedMockProvider(steps: Array<(opts: ProviderChatOptions) => ProviderChatResult>): ProviderLike {
  let idx = 0;
  return {
    name: 'mock',
    model: 'mock-eval',
    async chat(opts: ProviderChatOptions): Promise<ProviderChatResult> {
      if (idx >= steps.length) {
        throw new Error(`Eval mockScript exhausted at step ${idx + 1} (defined ${steps.length} step(s))`);
      }
      const fn = steps[idx];
      idx += 1;
      const out = fn(opts);
      const promptChars = (Array.isArray(opts.messages) ? opts.messages : []).reduce(
        (sum, m) => sum + String(m?.content || '').length,
        0
      );
      const completionChars = String(out.content || '').length + JSON.stringify(out.toolCalls || []).length;
      const promptTokens = Math.max(12, Math.ceil(promptChars / 4));
      const completionTokens = Math.max(4, Math.ceil(completionChars / 4));
      return {
        ...out,
        usage: out.usage || {
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens
        }
      };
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
    grade: ({ workspaceDir, toolFailures }) => {
      if (toolFailures.length > 0) return { pass: false, reason: `Tool failures: ${toolFailures.join('; ')}` };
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
      (opts) => {
        assertLastToolSucceeded(opts, 'write_file');
        return { content: 'Created hello.txt.', toolCalls: [] };
      }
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
    grade: ({ workspaceDir, toolFailures }) => {
      if (toolFailures.length > 0) return { pass: false, reason: `Tool failures: ${toolFailures.join('; ')}` };
      const p = path.join(workspaceDir, 'calc.js');
      if (!fs.existsSync(p)) return { pass: false, reason: 'calc.js missing' };
      const src = fs.readFileSync(p, 'utf8');
      if (!/return\s+a\s*\+\s*b/.test(src)) return { pass: false, reason: `Bug not fixed in calc.js: ${src.trim()}` };
      return { pass: true, reason: 'Patched calc.js to return a + b' };
    },
    mockScript: [
      () => ({ content: '', toolCalls: [{ id: 'tc_1', name: 'read_file', args: { path: 'calc.js' } }] }),
      (opts) => {
        assertLastToolSucceeded(opts, 'read_file');
        return {
          content: '',
          toolCalls: [{ id: 'tc_2', name: 'patch_file', args: { path: 'calc.js', targetText: 'return a - b;', replacementText: 'return a + b;' } }]
        };
      },
      (opts) => {
        assertLastToolSucceeded(opts, 'patch_file');
        return { content: 'Fixed calc.js.', toolCalls: [] };
      }
    ]
  },
  {
    id: 'hashline_patch',
    category: 'editing',
    description: 'Read a file with hashlines enabled and apply an anchored line-hash edit',
    prompt: 'Read config_port.js with hashlines and update PORT from 3000 to 8080 using hashline anchors.',
    maxSteps: 6,
    setup: (ws) => {
      fs.writeFileSync(path.join(ws, 'config_port.js'), 'export const HOST = "127.0.0.1";\nexport const PORT = 3000;\n', 'utf8');
    },
    grade: ({ workspaceDir, toolFailures }) => {
      if (toolFailures.length > 0) return { pass: false, reason: `Tool failures: ${toolFailures.join('; ')}` };
      const p = path.join(workspaceDir, 'config_port.js');
      if (!fs.existsSync(p)) return { pass: false, reason: 'config_port.js missing' };
      const src = fs.readFileSync(p, 'utf8');
      if (!/PORT\s*=\s*8080/.test(src) || !/HOST\s*=\s*"127\.0\.0\.1"/.test(src)) {
        return { pass: false, reason: `Unexpected config_port.js content: ${src.trim()}` };
      }
      return { pass: true, reason: 'Applied hashline-anchored patch accurately' };
    },
    mockScript: [
      () => ({ content: '', toolCalls: [{ id: 'tc_1', name: 'read_file', args: { path: 'config_port.js', hashlines: true } }] }),
      (opts) => {
        const res = assertLastToolSucceeded(opts, 'read_file');
        const content = String(res.content || '');
        const match = /^2:([0-9a-f]{2})\|/m.exec(content);
        if (!match) {
          throw new Error(`Expected hashline anchor on line 2, got: ${content}`);
        }
        const anchor = `2:${match[1]}`;
        return {
          content: '',
          toolCalls: [
            {
              id: 'tc_2',
              name: 'patch_file',
              args: {
                path: 'config_port.js',
                startAnchor: anchor,
                endAnchor: anchor,
                replacementText: 'export const PORT = 8080;'
              }
            }
          ]
        };
      },
      (opts) => {
        assertLastToolSucceeded(opts, 'patch_file');
        return { content: 'Updated PORT to 8080 via hashline anchor.', toolCalls: [] };
      }
    ]
  },
  {
    id: 'batch_multi_file_read',
    category: 'filesystem',
    description: 'Batch-read multiple files in parallel and synthesize their values',
    prompt: 'Read part_a.txt and part_b.txt and reply with the combined code in the format A-B.',
    maxSteps: 5,
    setup: (ws) => {
      fs.writeFileSync(path.join(ws, 'part_a.txt'), 'ALPHA7\n', 'utf8');
      fs.writeFileSync(path.join(ws, 'part_b.txt'), 'OMEGA9\n', 'utf8');
    },
    grade: ({ response, toolFailures }) => {
      if (toolFailures.length > 0) return { pass: false, reason: `Tool failures: ${toolFailures.join('; ')}` };
      if (!/ALPHA7-OMEGA9/.test(response)) {
        return { pass: false, reason: `Expected 'ALPHA7-OMEGA9' in response, got: ${response.slice(0, 100)}` };
      }
      return { pass: true, reason: 'Synthesized multi-file batch read accurately' };
    },
    mockScript: [
      () => ({ content: '', toolCalls: [{ id: 'tc_1', name: 'read_file', args: { paths: ['part_a.txt', 'part_b.txt'] } }] }),
      (opts) => {
        const res = assertLastToolSucceeded(opts, 'read_file');
        const files = Array.isArray(res.files) ? res.files : [];
        const a = String(files[0]?.content || '').split('\n')[0].replace(/^\d+:\s*/, '').trim();
        const b = String(files[1]?.content || '').split('\n')[0].replace(/^\d+:\s*/, '').trim();
        return { content: `${a}-${b}`, toolCalls: [] };
      }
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
    grade: ({ response, toolFailures }) => {
      if (toolFailures.length > 0) return { pass: false, reason: `Tool failures: ${toolFailures.join('; ')}` };
      if (!/vault\.txt/i.test(response)) return { pass: false, reason: `Expected 'vault.txt' in response, got: ${response.slice(0, 100)}` };
      return { pass: true, reason: 'Located vault.txt accurately' };
    },
    mockScript: [
      () => ({ content: '', toolCalls: [{ id: 'tc_1', name: 'search_files', args: { query: 'OMEGA_TOKEN_9481' } }] }),
      (opts) => {
        const res = assertLastToolSucceeded(opts, 'search_files');
        const hitFile = res.results?.[0]?.file || 'unknown';
        return { content: `The token is in ${hitFile}.`, toolCalls: [] };
      }
    ]
  },
  {
    id: 'draft_email_task',
    category: 'assistant',
    description: 'Draft an email (.eml) using the built-in draft_email skill',
    prompt: 'Draft an email to alex@example.com with subject "Project Update" saying "The release is ready." and save it to drafts/update.eml.',
    maxSteps: 4,
    grade: ({ workspaceDir, toolFailures }) => {
      if (toolFailures.length > 0) return { pass: false, reason: `Tool failures: ${toolFailures.join('; ')}` };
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
      (opts) => {
        assertLastToolSucceeded(opts, 'draft_email');
        return { content: 'Saved email draft to drafts/update.eml.', toolCalls: [] };
      }
    ]
  },
  {
    id: 'calendar_event_task',
    category: 'assistant',
    description: 'Create an .ics calendar event using create_calendar_event',
    prompt: 'Create a calendar event titled "Team Sync" starting at 2026-12-20T15:00:00Z and save it to calendar/sync.ics.',
    maxSteps: 5,
    grade: ({ workspaceDir, toolFailures }) => {
      if (toolFailures.length > 0) return { pass: false, reason: `Tool failures: ${toolFailures.join('; ')}` };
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
      (opts) => {
        assertLastToolSucceeded(opts, 'create_calendar_event');
        return { content: 'Created calendar/sync.ics.', toolCalls: [] };
      }
    ]
  },
  {
    id: 'multi_file_bugfix_verify',
    category: 'editing',
    description: 'Locate a bug across two modules, patch it, and verify the fix by running node',
    prompt: 'Running renderTotal([10, 20, 30]) in src/billing.js should return "$60.00" but returns wrong output. Find and fix the bug, then verify with exec_command.',
    maxSteps: 8,
    setup: (ws) => {
      fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(ws, 'src', 'math.js'),
        'export function sumPrices(items) {\n  return items.reduce((acc, n) => acc - n, 0);\n}\n',
        'utf8'
      );
      fs.writeFileSync(
        path.join(ws, 'src', 'billing.js'),
        'import { sumPrices } from "./math.js";\nexport function renderTotal(items) {\n  return `$${sumPrices(items).toFixed(2)}`;\n}\n',
        'utf8'
      );
    },
    grade: ({ workspaceDir, toolCalls, toolFailures }) => {
      if (toolFailures.length > 0) return { pass: false, reason: `Tool failures: ${toolFailures.join('; ')}` };
      const mathSrc = fs.readFileSync(path.join(workspaceDir, 'src', 'math.js'), 'utf8');
      if (!/acc\s*\+\s*n/.test(mathSrc)) {
        return { pass: false, reason: `Bug not fixed in src/math.js: ${mathSrc.trim()}` };
      }
      if (!toolCalls.includes('exec_command')) {
        return { pass: false, reason: 'Expected verification via exec_command' };
      }
      return { pass: true, reason: 'Fixed cross-module bug in src/math.js and verified via exec_command' };
    },
    mockScript: [
      () => ({ content: '', toolCalls: [{ id: 'tc_1', name: 'read_file', args: { paths: ['src/billing.js', 'src/math.js'] } }] }),
      (opts) => {
        assertLastToolSucceeded(opts, 'read_file');
        return {
          content: '',
          toolCalls: [{ id: 'tc_2', name: 'patch_file', args: { path: 'src/math.js', targetText: 'acc - n', replacementText: 'acc + n' } }]
        };
      },
      (opts) => {
        assertLastToolSucceeded(opts, 'patch_file');
        return {
          content: '',
          toolCalls: [{ id: 'tc_3', name: 'exec_command', args: { command: 'node --input-type=module -e "import { renderTotal } from \'./src/billing.js\'; console.log(renderTotal([10,20,30]))"' } }]
        };
      },
      (opts) => {
        assertLastToolSucceeded(opts, 'exec_command');
        return { content: 'Fixed sumPrices in src/math.js and verified output is $60.00.', toolCalls: [] };
      }
    ]
  },
  {
    id: 'search_and_patch_refactor',
    category: 'editing',
    description: 'Search across the repo for a deprecated identifier and rename every occurrence',
    prompt: 'Rename all occurrences of legacyToken to authToken across the workspace files.',
    maxSteps: 8,
    setup: (ws) => {
      fs.mkdirSync(path.join(ws, 'lib'), { recursive: true });
      fs.writeFileSync(path.join(ws, 'lib', 'a.js'), 'export const legacyToken = "x";\n', 'utf8');
      fs.writeFileSync(path.join(ws, 'lib', 'b.js'), 'import { legacyToken } from "./a.js";\nexport const header = legacyToken;\n', 'utf8');
      fs.writeFileSync(path.join(ws, 'lib', 'c.js'), 'export const unrelated = true;\n', 'utf8');
    },
    grade: ({ workspaceDir, toolFailures }) => {
      if (toolFailures.length > 0) return { pass: false, reason: `Tool failures: ${toolFailures.join('; ')}` };
      const a = fs.readFileSync(path.join(workspaceDir, 'lib', 'a.js'), 'utf8');
      const b = fs.readFileSync(path.join(workspaceDir, 'lib', 'b.js'), 'utf8');
      if (a.includes('legacyToken') || b.includes('legacyToken')) {
        return { pass: false, reason: 'legacyToken still present in one or more files' };
      }
      if (!a.includes('authToken') || !b.includes('authToken')) {
        return { pass: false, reason: 'authToken missing after refactor' };
      }
      return { pass: true, reason: 'Renamed legacyToken to authToken across all matching files' };
    },
    mockScript: [
      () => ({ content: '', toolCalls: [{ id: 'tc_1', name: 'search_files', args: { query: 'legacyToken' } }] }),
      (opts) => {
        assertLastToolSucceeded(opts, 'search_files');
        return {
          content: '',
          toolCalls: [
            { id: 'tc_2', name: 'patch_file', args: { path: 'lib/a.js', targetText: 'legacyToken', replacementText: 'authToken' } },
            { id: 'tc_3', name: 'patch_file', args: { path: 'lib/b.js', targetText: 'export const header = legacyToken;', replacementText: 'export const header = authToken;' } }
          ]
        };
      },
      (opts) => {
        assertLastToolSucceeded(opts, 'patch_file');
        return {
          content: '',
          toolCalls: [{ id: 'tc_4', name: 'patch_file', args: { path: 'lib/b.js', targetText: 'import { legacyToken }', replacementText: 'import { authToken }' } }]
        };
      },
      (opts) => {
        assertLastToolSucceeded(opts, 'patch_file');
        return { content: 'Renamed legacyToken to authToken in lib/a.js and lib/b.js.', toolCalls: [] };
      }
    ]
  },
  {
    id: 'json_config_schema_update',
    category: 'editing',
    description: 'Update a nested field in a JSON config while preserving all sibling properties',
    prompt: 'Update settings.json so that retry.maxAttempts is 5 while keeping all other keys unchanged.',
    maxSteps: 6,
    setup: (ws) => {
      fs.writeFileSync(
        path.join(ws, 'settings.json'),
        JSON.stringify({ app: 'omega', retry: { maxAttempts: 2, backoffMs: 500 }, logging: { level: 'info' } }, null, 2) + '\n',
        'utf8'
      );
    },
    grade: ({ workspaceDir, toolFailures }) => {
      if (toolFailures.length > 0) return { pass: false, reason: `Tool failures: ${toolFailures.join('; ')}` };
      const raw = fs.readFileSync(path.join(workspaceDir, 'settings.json'), 'utf8');
      let parsed: any;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return { pass: false, reason: 'settings.json is no longer valid JSON' };
      }
      if (parsed?.retry?.maxAttempts !== 5) {
        return { pass: false, reason: `Expected retry.maxAttempts=5, got ${parsed?.retry?.maxAttempts}` };
      }
      if (parsed?.app !== 'omega' || parsed?.retry?.backoffMs !== 500 || parsed?.logging?.level !== 'info') {
        return { pass: false, reason: 'Sibling keys were modified or dropped' };
      }
      return { pass: true, reason: 'Updated nested JSON field while preserving schema and sibling keys' };
    },
    mockScript: [
      () => ({ content: '', toolCalls: [{ id: 'tc_1', name: 'read_file', args: { path: 'settings.json' } }] }),
      (opts) => {
        assertLastToolSucceeded(opts, 'read_file');
        return {
          content: '',
          toolCalls: [{ id: 'tc_2', name: 'patch_file', args: { path: 'settings.json', targetText: '"maxAttempts": 2', replacementText: '"maxAttempts": 5' } }]
        };
      },
      (opts) => {
        assertLastToolSucceeded(opts, 'patch_file');
        return { content: 'Updated retry.maxAttempts to 5 in settings.json.', toolCalls: [] };
      }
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
    const observedToolFailures: string[] = [];
    let agent: OMAgent | null = null;

    try {
      task.setup?.(workspaceDir);

      const providerOverride =
        providerName === 'mock' && task.mockScript
          ? createScriptedMockProvider(task.mockScript)
          : undefined;

      agent = new OMAgent({
        rootDir: tmpRoot,
        provider: providerName,
        model: modelName,
        providerInstance: providerOverride,
        workspaceDir,
        memoryDir,
        maxSteps: task.maxSteps ?? 6,
        localToolProfile: task.category === 'assistant' ? 'full' : 'lite',
        systemOne: { enabled: false },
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
      agent.on('tool_end', (ev: any) => {
        if (ev?.result && ev.result.success === false) {
          observedToolFailures.push(`${ev.name || 'tool'}: ${ev.result.error || 'failed'}`);
        }
      });

      const runRes = await agent.run(task.prompt);
      const latencyMs = Date.now() - started;
      const tokens = Number(
        (runRes as any)?.usage?.totalTokens ??
          (runRes as any)?.usage?.total_tokens ??
          agent.usageStats?.totalTokens ??
          0
      );
      totalTokens += tokens;

      const grade = task.grade({
        workspaceDir,
        response: String(runRes.content || ''),
        toolCalls: observedTools,
        toolFailures: observedToolFailures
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
