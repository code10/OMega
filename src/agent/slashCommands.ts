import fs from 'node:fs';
import path from 'node:path';
import { detectSystemHardware } from '../deviceSpecs.js';
import {
  buildLocalRecommendationReport,
  inspectHuggingFaceRepoForHardware
} from '../modelAdvisor.js';

/**
 * Slash control command handler for OMAgent (/cloud, /local, /clear, /new, /plan, /recommend).
 * @param {any} agent
 * @param {string} trimmedPrompt
 * @returns {Promise<{ content: string, answer?: string, provider?: string, model?: string, sessionId?: string, steps: Array<any>, success: boolean } | null> | { content: string, answer?: string, provider?: string, model?: string, sessionId?: string, steps: Array<any>, success: boolean } | null}
 */
export function handleSlashControl(agent: any, trimmedPrompt: string) {
  const modeMatch = trimmedPrompt.match(/^\/(cloud|local)(?:\s+([\s\S]*))?$/i);
  if (modeMatch) {
    const targetMode = modeMatch[1].toLowerCase();
    const modelArg = (modeMatch[2] || '').trim();
    let targetProvider = targetMode === 'cloud'
      ? (agent.config.providers?.gemini?.apiKey || process.env.GEMINI_API_KEY
        ? 'gemini'
        : (agent.config.providers?.openai?.apiKey || process.env.OPENAI_API_KEY ? 'openai' : 'gemini'))
      : (agent.config.provider === 'vllm' || agent.config.provider === 'lmstudio' ? agent.config.provider : 'local');
    const targetModel = modelArg || undefined;

    if (modelArg) {
      if (targetMode === 'local') {
        if (/^mock-/i.test(modelArg)) {
          targetProvider = 'mock';
        } else if (agent.config.provider === 'vllm' || agent.config.provider === 'lmstudio') {
          targetProvider = agent.config.provider;
        } else {
          targetProvider = 'local';
        }
      } else {
        if (/^gemini/i.test(modelArg)) targetProvider = 'gemini';
        else if (/^(gpt|o1|o3|chatgpt)/i.test(modelArg)) targetProvider = 'openai';
        else if (/^claude/i.test(modelArg)) targetProvider = 'anthropic';
        else if (/^deepseek/i.test(modelArg)) targetProvider = 'deepseek';
        else if (/^(kimi|moonshot)/i.test(modelArg)) targetProvider = 'kimi';
        else if (/^(qwen|qwq)/i.test(modelArg)) targetProvider = 'qwen';
        else if (/^glm/i.test(modelArg)) targetProvider = 'glm';
        else if (/^mock-/i.test(modelArg)) targetProvider = 'mock';
      }
    }

    try {
      agent.setProvider(targetProvider, targetModel);
      const modeLabel = targetMode === 'cloud' ? 'Cloud' : 'Local';
      return {
        content: `Switched to **${modeLabel}** inference using provider \`${agent.config.provider}\` [**${agent.config.model}**].`,
        steps: [],
        success: true
      };
    } catch (err: any) {
      return {
        content: `Could not switch to **${targetMode.toUpperCase()}**: ${err.message}`,
        steps: [],
        success: false
      };
    }
  }

  if (trimmedPrompt === '/clear') {
    agent.clearCurrentSession();
    const completion = {
      content: 'Page cleared.',
      answer: 'Page cleared.',
      provider: agent.config.provider,
      model: agent.config.model,
      sessionId: agent.sessionId,
      steps: [],
      success: true
    };
    agent.emit('done', completion);
    return completion;
  }

  if (trimmedPrompt === '/cleanup' || trimmedPrompt === '/clean') {
    const snapRes = typeof agent.snapshots?.clearAll === 'function'
      ? agent.snapshots.clearAll()
      : { removedSnapshots: 0 };
    const wtRes = typeof agent.git?.clearWorktrees === 'function'
      ? agent.git.clearWorktrees()
      : { removedWorktrees: 0, prunedBranches: 0 };
    const msg = `Workspace cleaned: removed ${snapRes.removedSnapshots} snapshot(s), ${wtRes.removedWorktrees} worktree(s), and pruned ${wtRes.prunedBranches} orphaned branch(es).`;
    const completion = {
      content: msg,
      answer: msg,
      provider: agent.config.provider,
      model: agent.config.model,
      sessionId: agent.sessionId,
      steps: [],
      success: true
    };
    agent.emit('done', completion);
    return completion;
  }

  if (trimmedPrompt === '/new') {
    agent.reset();
    const msg = `Started new session: ${agent.sessionId}.`;
    const completion = {
      content: msg,
      answer: msg,
      provider: agent.config.provider,
      model: agent.config.model,
      sessionId: agent.sessionId,
      steps: [],
      success: true
    };
    agent.emit('done', completion);
    return completion;
  }

  const planMatch = trimmedPrompt.match(/^\/plan(?:\s+(on|off))?$/i);
  if (planMatch || trimmedPrompt.toLowerCase() === '/execute') {
    const nextPlan = trimmedPrompt.toLowerCase() === '/execute'
      ? false
      : planMatch?.[1]
        ? planMatch[1].toLowerCase() === 'on'
        : !agent.config.planMode;
    agent.config.planMode = nextPlan;
    const msg = nextPlan
      ? '**Plan Mode ON** (read-only exploration; no file mutations will be executed). Run `/execute` or `/plan off` when ready to implement.'
      : '**Plan Mode OFF** — execution mode active. Tools can now edit files and run commands.';
    const completion = {
      content: msg,
      answer: msg,
      provider: agent.config.provider,
      model: agent.config.model,
      sessionId: agent.sessionId,
      planMode: nextPlan,
      steps: [],
      success: true
    };
    agent.emit('done', completion);
    return completion;
  }

  const specMatch = trimmedPrompt.match(/^\/spec(?:\s+([\s\S]*))?$/i);
  if (specMatch) {
    const arg = (specMatch[1] || '').trim();
    const wsDir = agent.config.workspaceDir || process.cwd();
    const specsDir = path.join(wsDir, '.omega', 'specs');

    if (!arg || arg.toLowerCase() === 'status' || arg.toLowerCase() === 'list') {
      const files = fs.existsSync(specsDir)
        ? fs.readdirSync(specsDir).filter((f) => f.endsWith('.md')).sort()
        : [];
      const content = files.length > 0
        ? `**Active Specs (\`.omega/specs/\`):**\n${files.map((f) => `- ${f}`).join('\n')}`
        : 'No specs found in `.omega/specs/`. Create one with `/spec <feature or goal>`.';
      const completion = { content, answer: content, provider: agent.config.provider, model: agent.config.model, sessionId: agent.sessionId, steps: [], success: true };
      agent.emit('done', completion);
      return completion;
    }

    fs.mkdirSync(specsDir, { recursive: true });
    const slug = arg.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || `spec-${Date.now().toString(36)}`;
    const specFile = path.join(specsDir, `${slug}.md`);
    if (!fs.existsSync(specFile)) {
      const template = `# Spec: ${arg}\n\n## 1. Requirements\n- [ ] Clarify acceptance criteria and non-goals\n\n## 2. Design\n- [ ] Identify target files, interfaces, and edge cases\n\n## 3. Tasks\n- [ ] Implement minimal, surgical changes\n- [ ] Add unit/integration tests\n\n## 4. Verification\n- [ ] Run type-check, lint, and test suite\n`;
      fs.writeFileSync(specFile, template, 'utf8');
    }
    const content = `Created Spec-Driven workflow at \`.omega/specs/${slug}.md\` (stages: **Requirements → Design → Tasks → Verification**). Run your next prompt referencing this spec to execute it.`;
    const completion = { content, answer: content, specPath: specFile, provider: agent.config.provider, model: agent.config.model, sessionId: agent.sessionId, steps: [], success: true };
    agent.emit('done', completion);
    return completion;
  }

  const learnMatch = trimmedPrompt.match(/^\/learn(?:\s+([\s\S]*))?$/i);
  if (learnMatch) {
    const ruleText = (learnMatch[1] || '').trim();
    const wsDir = agent.config.workspaceDir || process.cwd();
    const rulesDir = path.join(wsDir, '.omega', 'rules');
    if (!ruleText) {
      const content = 'Usage: `/learn <rule or convention>` — persists a scoped project rule into `.omega/rules/learned.md` so OMega follows it across all future sessions.';
      const completion = { content, answer: content, provider: agent.config.provider, model: agent.config.model, sessionId: agent.sessionId, steps: [], success: true };
      agent.emit('done', completion);
      return completion;
    }
    fs.mkdirSync(rulesDir, { recursive: true });
    const ruleFile = path.join(rulesDir, 'learned.md');
    const header = fs.existsSync(ruleFile) ? '' : '# Learned Project Conventions\n\n';
    fs.appendFileSync(ruleFile, `${header}- [${new Date().toISOString().slice(0, 10)}] ${ruleText}\n`, 'utf8');
    const content = `Saved project rule to \`.omega/rules/learned.md\`: "${ruleText}". It will be automatically loaded on all future sessions.`;
    const completion = { content, answer: content, rulePath: ruleFile, provider: agent.config.provider, model: agent.config.model, sessionId: agent.sessionId, steps: [], success: true };
    agent.emit('done', completion);
    return completion;
  }

  const recommendMatch = trimmedPrompt.match(/^(?:\/recommend|om\s+recommend)(?:\s+([^\s]+))?$/i);
  if (recommendMatch) {
    const repoArg = (recommendMatch[1] || '').trim();
    return (async () => {
      try {
        const hw = await detectSystemHardware(agent);
        let md = '';
        if (repoArg) {
          const res = await inspectHuggingFaceRepoForHardware(repoArg, hw);
          const lines: string[] = [
            `### Hugging Face Repo Fit: \`${res.repoId}\`${res.isTrustedUploader ? ' *(Trusted Uploader)*' : ''}`,
            '',
            `- **Your Hardware:** ${hw.summary}`,
            `- **Best Format / Quant:** **${hw.recommendedFormat.toUpperCase()}** (${hw.recommendedQuant}) · **Safe Budget:** ~${hw.safeModelBudgetGb} GB`,
            ''
          ];
          if (res.topPick) {
            const top = res.topPick;
            lines.push(
              `**Top Pick:** \`${top.displayName}\` — **${top.verdictLabel}** (${top.score}/100 · ${top.format.toUpperCase()} · ${top.quant} · ${top.sizeGb} GB)`,
              ''
            );
            for (const r of top.reasons) lines.push(`- ${r}`);
            for (const w of top.warnings) lines.push(`- **Note:** ${w}`);
            lines.push('');
          }
          if (res.candidates.length > 0) {
            lines.push('| File | Format | Quant | Size | Verdict | Score |');
            lines.push('| :--- | :--- | :--- | :--- | :--- | :--- |');
            for (const c of res.candidates.slice(0, 8)) {
              lines.push(`| \`${c.displayName}\` | ${c.format.toUpperCase()} | ${c.quant} | ${c.sizeGb} GB | ${c.verdictLabel} | ${c.score}/100 |`);
            }
            lines.push('');
          }
          if (res.advisories.length > 0) {
            for (const adv of res.advisories) lines.push(`> ${adv}`);
          }
          md = lines.join('\n').trim();
        } else {
          const report = buildLocalRecommendationReport(hw);
          const lines: string[] = [
            '### OMega Local Model Advisor',
            '',
            `- **Hardware:** ${hw.summary}`,
            `- **Recommended Format:** **${report.recommendedFormat.toUpperCase()}**${report.fallbackFormats.length ? ` (fallback: ${report.fallbackFormats.map((f) => f.toUpperCase()).join(', ')})` : ''}`,
            `- **Recommended Quantization:** \`${report.recommendedQuant}\``,
            `- **Safe Model Budget:** **~${report.safeModelBudgetGb} GB** *(reserves ~${report.contextHeadroomGb} GB for active conversation KV cache)*`,
            `- **Best Local Apps:** ${report.recommendedApps.join(', ')}`,
            '',
            `> ${report.formatReason}`,
            '',
            '| Model | Format | Quant | Est. Size | Fit | Hugging Face Repo |',
            '| :--- | :--- | :--- | :--- | :--- | :--- |'
          ];
          for (const rec of report.recommendations) {
            lines.push(`| **${rec.name}** | ${rec.format.toUpperCase()} | ${rec.quant} | ~${rec.estimatedSizeGb} GB | ${rec.fit.toUpperCase()} | \`${rec.recommendedRepo}\` |`);
          }
          lines.push('', `Tip: Run \`/recommend unsloth/Qwen3-8B-GGUF\` (or any Hugging Face repo) to inspect exact files for your machine.`);
          md = lines.join('\n').trim();
        }

        const completion = {
          content: md,
          answer: md,
          provider: agent.config.provider,
          model: agent.config.model,
          sessionId: agent.sessionId,
          steps: [],
          success: true
        };
        agent.emit('done', completion);
        return completion;
      } catch (err: any) {
        const msg = `Could not run model recommendation: ${err?.message || String(err)}`;
        const completion = {
          content: msg,
          answer: msg,
          provider: agent.config.provider,
          model: agent.config.model,
          sessionId: agent.sessionId,
          steps: [],
          success: false
        };
        agent.emit('done', completion);
        return completion;
      }
    })();
  }

  return null;
}
