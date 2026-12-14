import { spawn } from 'node:child_process';

export interface NotificationCommand {
  command: string;
  args: string[];
  platform: NodeJS.Platform;
}

export interface NotificationResult {
  sent: boolean;
  platform: NodeJS.Platform;
  command: string;
  error?: string;
}

function escapeAppleScript(str: string): string {
  return str.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, ' ');
}

function escapePowerShellSingle(str: string): string {
  return str.replace(/'/g, "''").replace(/\r?\n/g, ' ');
}

/**
 * Pure, cross-platform command builder for native OS desktop notifications.
 * - Linux: `notify-send`
 * - macOS: `osascript` (`display notification`)
 * - Windows: PowerShell `System.Windows.Forms.NotifyIcon` balloon tip (no external modules)
 */
export function buildNotificationCommand(
  title: string,
  message: string,
  platform: NodeJS.Platform = process.platform
): NotificationCommand {
  const safeTitle = String(title || 'OMega').trim().slice(0, 120);
  const safeMsg = String(message || '').trim().slice(0, 500);

  if (platform === 'darwin') {
    const script = `display notification "${escapeAppleScript(safeMsg)}" with title "${escapeAppleScript(safeTitle)}"`;
    return { command: 'osascript', args: ['-e', script], platform };
  }

  if (platform === 'win32') {
    const psTitle = escapePowerShellSingle(safeTitle);
    const psMsg = escapePowerShellSingle(safeMsg);
    const psScript = [
      'Add-Type -AssemblyName System.Windows.Forms;',
      '$n = New-Object System.Windows.Forms.NotifyIcon;',
      '$n.Icon = [System.Drawing.SystemIcons]::Information;',
      '$n.Visible = $true;',
      `$n.ShowBalloonTip(5000, '${psTitle}', '${psMsg}', [System.Windows.Forms.ToolTipIcon]::Info);`,
      'Start-Sleep -Milliseconds 1200;',
      '$n.Dispose();'
    ].join(' ');
    return {
      command: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
      platform
    };
  }

  return {
    command: 'notify-send',
    args: ['--app-name=OMega', safeTitle, safeMsg],
    platform
  };
}

/**
 * Pure, cross-platform command builder for opening a file path or URI (e.g. `mailto:`, `.ics`, URL)
 * in the user's default OS application.
 */
export function buildOpenTargetCommand(
  target: string,
  platform: NodeJS.Platform = process.platform
): NotificationCommand {
  if (platform === 'darwin') {
    return { command: 'open', args: [target], platform };
  }
  if (platform === 'win32') {
    return { command: 'cmd.exe', args: ['/c', 'start', '', target], platform };
  }
  return { command: 'xdg-open', args: [target], platform };
}

/**
 * Send a native OS desktop notification on Linux, macOS, or Windows.
 * Non-blocking and fails gracefully in headless environments.
 */
export async function sendOsNotification(
  title: string,
  message: string,
  options: { platform?: NodeJS.Platform; dryRun?: boolean; timeoutMs?: number } = {}
): Promise<NotificationResult> {
  const spec = buildNotificationCommand(title, message, options.platform || process.platform);
  if (options.dryRun) {
    return { sent: true, platform: spec.platform, command: spec.command };
  }

  return new Promise<NotificationResult>((resolve) => {
    try {
      const child = spawn(spec.command, spec.args, {
        stdio: 'ignore',
        windowsHide: true
      });
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        resolve({ sent: true, platform: spec.platform, command: spec.command });
      }, options.timeoutMs ?? 4000);

      child.once('error', (err) => {
        clearTimeout(timer);
        resolve({ sent: false, platform: spec.platform, command: spec.command, error: err.message });
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        resolve({
          sent: code === 0 || code === null,
          platform: spec.platform,
          command: spec.command,
          ...(code && code !== 0 ? { error: `${spec.command} exited with code ${code}` } : {})
        });
      });
    } catch (err: any) {
      resolve({ sent: false, platform: spec.platform, command: spec.command, error: err?.message || String(err) });
    }
  });
}

/**
 * Open a local file or URI (`mailto:`, `.ics`, `https://...`) in the OS default handler.
 */
export async function openSystemTarget(
  target: string,
  options: { platform?: NodeJS.Platform; dryRun?: boolean } = {}
): Promise<{ opened: boolean; platform: NodeJS.Platform; command: string; error?: string }> {
  const spec = buildOpenTargetCommand(target, options.platform || process.platform);
  if (options.dryRun) {
    return { opened: true, platform: spec.platform, command: spec.command };
  }
  return new Promise((resolve) => {
    try {
      const child = spawn(spec.command, spec.args, {
        stdio: 'ignore',
        detached: true,
        windowsHide: true
      });
      child.unref();
      child.once('error', (err) => {
        resolve({ opened: false, platform: spec.platform, command: spec.command, error: err.message });
      });
      setTimeout(() => {
        resolve({ opened: true, platform: spec.platform, command: spec.command });
      }, 150);
    } catch (err: any) {
      resolve({ opened: false, platform: spec.platform, command: spec.command, error: err?.message || String(err) });
    }
  });
}
