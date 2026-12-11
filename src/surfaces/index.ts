import fs from 'node:fs';
import path from 'node:path';
import { PACKAGE_ROOT_DIR } from '../config.js';

export type OptionalSurfaceId = 'gateway-ui' | 'desktop-automation' | 'local-python-worker';

export interface OptionalSurfaceDescriptor {
  id: OptionalSurfaceId;
  name: string;
  description: string;
  subpathExport: string;
  runtimeEntry: string;
  optional: true;
}

/**
 * Bounded manifest of optional OMega surfaces that sit outside the core
 * autonomous agent loop (Web Gateway UI, Desktop GUI automation, and the
 * zero-port local Python inference worker).
 */
export const OPTIONAL_SURFACES: Readonly<Record<OptionalSurfaceId, OptionalSurfaceDescriptor>> = Object.freeze({
  'gateway-ui': {
    id: 'gateway-ui',
    name: 'Web Gateway & Dashboard UI',
    description: 'HTTP/SSE gateway server and browser dashboard under src/gateway/.',
    subpathExport: 'omega-harness/gateway',
    runtimeEntry: 'dist/gateway/server.js',
    optional: true
  },
  'desktop-automation': {
    id: 'desktop-automation',
    name: 'Desktop GUI Automation',
    description: 'Screen capture, window listing, and mouse/keyboard automation under src/skills/desktop.ts.',
    subpathExport: 'omega-harness/desktop',
    runtimeEntry: 'dist/skills/desktop.js',
    optional: true
  },
  'local-python-worker': {
    id: 'local-python-worker',
    name: 'Zero-Port Local Python Inference Worker',
    description: 'Direct stdin/stdout PyTorch/MLX/llama.cpp local inference provider and scripts/local_worker.py.',
    subpathExport: 'omega-harness/local-worker',
    runtimeEntry: 'dist/providers/localDirect.js',
    optional: true
  }
});

export function listOptionalSurfaces(): OptionalSurfaceDescriptor[] {
  return Object.values(OPTIONAL_SURFACES);
}

export function isOptionalSurfaceAvailable(id: OptionalSurfaceId): boolean {
  const spec = OPTIONAL_SURFACES[id];
  if (!spec) return false;
  if (id === 'local-python-worker') {
    return fs.existsSync(path.join(PACKAGE_ROOT_DIR, 'scripts', 'local_worker.py'));
  }
  return fs.existsSync(path.join(PACKAGE_ROOT_DIR, spec.runtimeEntry));
}

/** Lazily load the Web Gateway server surface. */
export async function loadGatewaySurface() {
  return import('../gateway/server.js');
}

/** Lazily load the Desktop GUI automation skill surface. */
export async function loadDesktopAutomationSurface() {
  return import('../skills/desktop.js');
}

/** Lazily load the zero-port local Python worker provider surface. */
export async function loadLocalPythonWorkerSurface() {
  return import('../providers/localDirect.js');
}
