#!/usr/bin/env node
const _origEmitWarning = process.emitWarning.bind(process);
process.emitWarning = (warning, ...args) => {
  const msg = typeof warning === 'string' ? warning : warning?.message || '';
  const type = typeof args[0] === 'string' ? args[0] : (args[0]?.type || warning?.name || '');
  if (type === 'ExperimentalWarning' && /SQLite/i.test(msg)) return;
  return _origEmitWarning(warning, ...args);
};

const { runEvalSuite } = await import('../dist/eval/runner.js');
const { loadEnv } = await import('../dist/config.js');

const args = process.argv.slice(2);
const getFlag = (name, fallback) => {
  const idx = args.indexOf(name);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
};

const provider = getFlag('--provider', 'mock');
if (provider !== 'mock') {
  loadEnv();
}
const model = getFlag('--model', provider === 'mock' ? 'mock-eval' : 'auto');
const taskFilter = getFlag('--tasks', '');
const minPassRate = Number(getFlag('--min-pass-rate', '80'));
const jsonOut = args.includes('--json');

const report = await runEvalSuite({
  provider,
  model,
  taskIds: taskFilter ? taskFilter.split(',').map((s) => s.trim()).filter(Boolean) : undefined
});

if (jsonOut) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`\nOMega Task-Accuracy Eval Suite (${report.provider} / ${report.model})`);
  console.log('='.repeat(68));
  for (const r of report.results) {
    const badge = r.pass ? 'PASS' : 'FAIL';
    const tools = r.toolCalls.length > 0 ? ` [${r.toolCalls.join(' -> ')}]` : '';
    console.log(`[${badge}] ${r.id.padEnd(20)} (${r.latencyMs}ms)${tools}`);
    console.log(`       ${r.reason}`);
  }
  console.log('='.repeat(68));
  console.log(
    `Score: ${report.passed}/${report.total} (${report.passRate}%) | Avg latency: ${report.avgLatencyMs}ms | Tokens: ${report.totalTokens}\n`
  );
}

if (report.passRate < minPassRate) {
  process.exit(1);
}
