/**
 * Routing & Context UI controls wired to GET/POST /api/routing.
 * Controls routing strategy, output style preset, session stickiness, and tool compression.
 */

export interface RoutingControlsHandle {
  loadRoutingControls: () => Promise<void>;
}

export function initRoutingControls(): RoutingControlsHandle {
  const strategyEl = document.getElementById('paramRoutingStrategy') as HTMLSelectElement | null;
  const privacyEl = document.getElementById('paramPrivacyMode') as HTMLSelectElement | null;
  const styleEl = document.getElementById('paramOutputStyle') as HTMLSelectElement | null;
  const stickyEl = document.getElementById('paramSessionStickiness') as HTMLInputElement | null;
  const compressionEl = document.getElementById('paramToolCompression') as HTMLInputElement | null;

  function applyState(data: Record<string, unknown>) {
    if (strategyEl && typeof data.strategy === 'string') {
      strategyEl.value = data.strategy.replace(/-/g, '_');
    }
    if (privacyEl && typeof data.privacyMode === 'string') {
      privacyEl.value = data.privacyMode.replace(/-/g, '_');
    }
    if (styleEl && typeof data.outputStyle === 'string') {
      styleEl.value = data.outputStyle;
    }
    if (stickyEl && typeof data.sessionStickiness === 'boolean') {
      stickyEl.checked = data.sessionStickiness;
    }
    if (compressionEl && typeof data.toolCompression === 'boolean') {
      compressionEl.checked = data.toolCompression;
    }
  }

  async function savePatch(patch: Record<string, unknown>) {
    try {
      const res = await fetch('/api/routing', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch)
      });
      if (res.ok) {
        const data = await res.json();
        applyState(data);
      }
    } catch {
      // ignore transient network errors
    }
  }

  if (strategyEl) {
    strategyEl.addEventListener('change', () => {
      void savePatch({ strategy: strategyEl.value });
    });
  }
  if (privacyEl) {
    privacyEl.addEventListener('change', () => {
      void savePatch({ privacyMode: privacyEl.value });
    });
  }
  if (styleEl) {
    styleEl.addEventListener('change', () => {
      void savePatch({ outputStyle: styleEl.value });
    });
  }
  if (stickyEl) {
    stickyEl.addEventListener('change', () => {
      void savePatch({ sessionStickiness: stickyEl.checked });
    });
  }
  if (compressionEl) {
    compressionEl.addEventListener('change', () => {
      void savePatch({ toolCompression: compressionEl.checked });
    });
  }

  async function loadRoutingControls() {
    try {
      const res = await fetch('/api/routing');
      if (res.ok) {
        const data = await res.json();
        applyState(data);
      }
    } catch {
      // ignore
    }
  }

  return { loadRoutingControls };
}
