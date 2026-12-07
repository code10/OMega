#!/usr/bin/env node
/**
 * Build a standalone single-file native binary for OMega (`omega` / `omega.exe`).
 * Supports Bun (`bun build --compile`) and Node.js SEA (`--experimental-sea-config`).
 *
 * Usage:
 *   node scripts/build-binary.js [--engine=auto|bun|node-sea] [--target=bun-linux-x64] [--outfile=dist/bin/omega] [--dry-run]
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const opts = { engine: 'auto', target: '', outfile: '', dryRun: false };
  for (const arg of argv) {
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg.startsWith('--engine=')) opts.engine = arg.slice('--engine='.length);
    else if (arg.startsWith('--target=')) opts.target = arg.slice('--target='.length);
    else if (arg.startsWith('--outfile=')) opts.outfile = arg.slice('--outfile='.length);
  }
  return opts;
}

function hasBinary(cmd) {
  const checker = process.platform === 'win32' ? 'where' : 'which';
  const res = spawnSync(checker, [cmd], { stdio: 'ignore', windowsHide: true });
  return res.status === 0;
}

export function buildBinaryPlan(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const ext = (opts.target.includes('windows') || (!opts.target && os.platform() === 'win32')) ? '.exe' : '';
  const defaultName = opts.target ? `omega-${opts.target}${ext}` : `omega-${os.platform()}-${os.arch()}${ext}`;
  const outfile = path.resolve(ROOT, opts.outfile || path.join('dist', 'bin', defaultName));
  const entry = path.resolve(ROOT, 'bin', 'om.js');

  let engine = opts.engine;
  if (engine === 'auto') {
    engine = hasBinary('bun') ? 'bun' : 'node-sea';
  }

  if (engine === 'bun') {
    const args = ['build', '--compile', '--minify', entry, '--outfile', outfile];
    if (opts.target) args.push('--target', opts.target);
    return { engine: 'bun', command: 'bun', args, entry, outfile, dryRun: opts.dryRun };
  }

  const seaConfigPath = path.resolve(ROOT, 'dist', 'bin', 'sea-config.json');
  const seaBlobPath = path.resolve(ROOT, 'dist', 'bin', 'sea-prep.blob');
  return {
    engine: 'node-sea',
    command: process.execPath,
    args: ['--experimental-sea-config', seaConfigPath],
    entry,
    outfile,
    seaConfigPath,
    seaBlobPath,
    dryRun: opts.dryRun
  };
}

function main() {
  const plan = buildBinaryPlan();
  if (plan.dryRun) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }

  fs.mkdirSync(path.dirname(plan.outfile), { recursive: true });

  if (plan.engine === 'bun') {
    console.log(`[build-binary] Compiling standalone binary via Bun -> ${plan.outfile}`);
    const res = spawnSync(plan.command, plan.args, { cwd: ROOT, stdio: 'inherit' });
    if (res.status !== 0) process.exit(res.status || 1);
    console.log(`[build-binary] Ready: ${plan.outfile}`);
    return;
  }

  // Node.js Single Executable Application (SEA) prep blob generation
  const seaConfig = {
    main: plan.entry,
    output: plan.seaBlobPath,
    disableExperimentalSEAWarning: true
  };
  fs.writeFileSync(plan.seaConfigPath, JSON.stringify(seaConfig, null, 2), 'utf8');
  console.log(`[build-binary] Generating Node.js SEA blob -> ${plan.seaBlobPath}`);
  const res = spawnSync(plan.command, plan.args, { cwd: ROOT, stdio: 'inherit' });
  if (res.status !== 0) process.exit(res.status || 1);
  fs.copyFileSync(process.execPath, plan.outfile);
  console.log(`[build-binary] SEA blob ready (${plan.seaBlobPath}) and Node binary copied to ${plan.outfile}.`);
  console.log(`[build-binary] Inject blob with: npx postject "${plan.outfile}" NODE_SEA_BLOB "${plan.seaBlobPath}" --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main();
}
