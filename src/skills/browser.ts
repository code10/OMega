/**
 * Real-time headless browser / UI preview and visual verification skills (Playwright-backed).
 */
import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { SkillContext, SkillDefinition } from '../types.js';
import { resolveSafePath } from './filesystem.js';

interface BrowserSession {
  browser: any;
  context: any;
  page: any;
  consoleErrors: string[];
  pageErrors: string[];
  failedRequests: string[];
}

let activeSession: BrowserSession | null = null;

function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

function isNonLoopbackPrivateIp(ip: string): boolean {
  const normalized = ip.replace(/^::ffff:/i, '');
  if (net.isIPv4(normalized)) {
    const [a, b] = normalized.split('.').map(Number);
    if (a === 10 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  if (net.isIPv6(normalized)) {
    const low = normalized.toLowerCase();
    if (low === '::' || low.startsWith('fc') || low.startsWith('fd') || low.startsWith('fe80:')) {
      return true;
    }
  }
  return false;
}

export function validateBrowserUrl(rawUrl: string, context: SkillContext = {}): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// URLs are supported by browser tools.');
  }
  const security = context.config?.security || {};
  if (security.allowPrivateNetwork === true) {
    return parsed;
  }
  const host = parsed.hostname.toLowerCase();
  if (isLoopbackHost(host)) {
    if (security.allowLocalBrowserPreview === false) {
      throw new Error(`Browser preview of loopback host '${host}' is disabled by security.allowLocalBrowserPreview.`);
    }
    return parsed;
  }
  if (net.isIP(host.replace(/^\[|\]$/g, '')) && isNonLoopbackPrivateIp(host)) {
    throw new Error(`SSRF protection: Access to private IP '${host}' is blocked.`);
  }
  return parsed;
}

export async function validateBrowserUrlAsync(rawUrl: string, context: SkillContext = {}): Promise<URL> {
  const parsed = validateBrowserUrl(rawUrl, context);
  const security = context.config?.security || {};
  if (security.allowPrivateNetwork === true) return parsed;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isLoopbackHost(host) || net.isIP(host)) return parsed;
  try {
    const records = await dns.promises.lookup(host, { all: true });
    for (const rec of records) {
      if (isNonLoopbackPrivateIp(rec.address)) {
        throw new Error(`SSRF protection: '${host}' resolved to private IP '${rec.address}'.`);
      }
    }
  } catch (err: any) {
    if (/SSRF protection/i.test(err?.message || '')) throw err;
  }
  return parsed;
}

async function ensureBrowserSession(cdpUrl?: string): Promise<BrowserSession> {
  if (activeSession?.page && !activeSession.page.isClosed()) {
    return activeSession;
  }
  let pw: any;
  try {
    pw = await import('playwright');
  } catch (err: any) {
    throw new Error(`Playwright is not available (${err.message}). Install playwright to use browser verification tools.`);
  }
  const effectiveCdp = cdpUrl || process.env.OM_CHROME_CDP_URL;
  let browser: any;
  let context: any;
  let page: any;
  if (effectiveCdp) {
    browser = await pw.chromium.connectOverCDP(String(effectiveCdp));
    context = browser.contexts?.()[0] || (await browser.newContext({ viewport: { width: 1280, height: 800 } }));
    page = context.pages?.()[0] || (await context.newPage());
  } else {
    browser = await pw.chromium.launch({ headless: true });
    context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    page = await context.newPage();
  }

  const session: BrowserSession = {
    browser,
    context,
    page,
    consoleErrors: [],
    pageErrors: [],
    failedRequests: []
  };

  page.on('console', (msg: any) => {
    if (msg.type() === 'error') {
      session.consoleErrors.push(msg.text());
    }
  });
  page.on('pageerror', (err: any) => {
    session.pageErrors.push(String(err?.message || err));
  });
  page.on('response', (res: any) => {
    if (res.status() >= 400) {
      session.failedRequests.push(`${res.status()} ${res.url()}`);
    }
  });

  activeSession = session;
  return session;
}

async function capturePageState(session: BrowserSession) {
  const { page } = session;
  const title = await page.title().catch(() => '');
  const url = page.url();
  const snapshot = await page.evaluate(() => {
    const text = (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 4000);
    const interactive = Array.from(document.querySelectorAll('a, button, input, select, textarea, [role="button"]'))
      .slice(0, 40)
      .map((el: any) => ({
        tag: el.tagName.toLowerCase(),
        id: el.id || undefined,
        name: el.getAttribute('name') || undefined,
        type: el.getAttribute('type') || undefined,
        text: (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').trim().slice(0, 80)
      }));
    return { text, interactive };
  });

  return {
    title,
    url,
    textSnippet: snapshot.text,
    interactiveElements: snapshot.interactive,
    consoleErrors: session.consoleErrors.slice(-20),
    pageErrors: session.pageErrors.slice(-20),
    failedRequests: session.failedRequests.slice(-20)
  };
}

async function closeBrowserSession(): Promise<void> {
  if (activeSession) {
    try {
      await activeSession.browser.close();
    } catch (_) {
      // Ignore close errors
    }
    activeSession = null;
  }
}

export const browserSkills: SkillDefinition[] = [
  {
    name: 'browser_inspect',
    description: 'Open or inspect a web page in a real headless Chromium browser to verify rendered UI, DOM text, interactive elements, console/runtime errors, and optionally capture a screenshot.',
    parameters: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'URL to navigate to (e.g. http://127.0.0.1:3000). Omit to inspect the currently open page.'
        },
        waitForSelector: {
          type: 'string',
          description: 'Optional CSS selector to wait for before inspecting'
        },
        screenshot: {
          type: 'boolean',
          description: 'If true, save a PNG screenshot to .om-screenshots/ in the workspace'
        },
        fullPage: {
          type: 'boolean',
          description: 'Capture full scrollable page when screenshot is true (default: false)'
        },
        cdpUrl: {
          type: 'string',
          description: 'Optional Chrome DevTools Protocol URL (e.g. http://127.0.0.1:9222) to attach to an existing authenticated browser session'
        },
        annotateRefs: {
          type: 'boolean',
          description: 'When true with screenshot, overlays numbered bounding boxes [1]..[N] on interactive elements and returns a ref-to-selector map'
        }
      }
    },
    execute: async ({ url, waitForSelector, screenshot = false, fullPage = false, cdpUrl, annotateRefs = false }: Record<string, any>, context: SkillContext = {}) => {
      try {
        if (url) {
          await validateBrowserUrlAsync(String(url), context);
        }
        const session = await ensureBrowserSession(cdpUrl);
        if (url) {
          session.consoleErrors = [];
          session.pageErrors = [];
          session.failedRequests = [];
          await session.page.goto(String(url), { waitUntil: 'domcontentloaded', timeout: 20000 });
          await session.page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
        }
        if (waitForSelector) {
          await session.page.waitForSelector(String(waitForSelector), { timeout: 10000 });
        }

        const state = await capturePageState(session);
        let screenshotPath: string | undefined;
        let annotatedRefs: Array<{ ref: number; tag: string; text: string; selector: string }> | undefined;

        if (annotateRefs) {
          annotatedRefs = await session.page.evaluate(() => {
            const existing = document.getElementById('__om_vision_overlay__');
            if (existing) existing.remove();
            const overlay = document.createElement('div');
            overlay.id = '__om_vision_overlay__';
            overlay.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
            document.body.appendChild(overlay);

            const els = Array.from(document.querySelectorAll('a, button, input, select, textarea, [role="button"]')).slice(0, 40);
            const refs: Array<{ ref: number; tag: string; text: string; selector: string }> = [];
            let refId = 1;
            for (const el of els) {
              const rect = el.getBoundingClientRect();
              if (rect.width <= 0 || rect.height <= 0) continue;
              const id = refId++;
              el.setAttribute('data-om-ref', String(id));
              const badge = document.createElement('div');
              badge.textContent = String(id);
              badge.style.cssText = `position:fixed;left:${Math.max(0, rect.left)}px;top:${Math.max(0, rect.top)}px;background:#e11d48;color:#fff;font:bold 11px monospace;padding:1px 4px;border-radius:3px;border:1px solid #fff;`;
              overlay.appendChild(badge);
              refs.push({
                ref: id,
                tag: el.tagName.toLowerCase(),
                text: ((el as HTMLElement).innerText || (el as HTMLInputElement).value || el.getAttribute('aria-label') || '').trim().slice(0, 60),
                selector: `[data-om-ref="${id}"]`
              });
            }
            return refs;
          });
        }

        if (screenshot || annotateRefs) {
          const baseWorkspace = context.config?.workspaceDir || process.cwd();
          const shotsDir = resolveSafePath('.om-screenshots', baseWorkspace, context);
          fs.mkdirSync(shotsDir, { recursive: true });
          const filePath = path.join(shotsDir, `shot_${Date.now().toString(36)}.png`);
          await session.page.screenshot({ path: filePath, fullPage: Boolean(fullPage) });
          screenshotPath = path.relative(baseWorkspace, filePath);
        }

        if (annotateRefs) {
          await session.page.evaluate(() => {
            document.getElementById('__om_vision_overlay__')?.remove();
          }).catch(() => {});
        }

        return {
          success: true,
          ...state,
          ...(screenshotPath ? { screenshotPath } : {}),
          ...(annotatedRefs ? { annotatedRefs } : {})
        };
      } catch (err: any) {
        return { success: false, error: err.message };
      }
    }
  },
  {
    name: 'browser_act',
    description: 'Interact with the currently open browser page (click, fill, select, press, scroll) and return updated DOM state and console/page errors.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['click', 'fill', 'select', 'press', 'scroll'],
          description: 'Interaction to perform'
        },
        selector: {
          type: 'string',
          description: 'CSS selector for click, fill, select, or press'
        },
        value: {
          type: 'string',
          description: 'Value for fill or select'
        },
        key: {
          type: 'string',
          description: 'Key name for press (e.g. Enter, Escape)'
        },
        waitMs: {
          type: 'number',
          description: 'Optional milliseconds to wait after action (max 5000)'
        }
      },
      required: ['action']
    },
    execute: async ({ action, selector, value, key, waitMs = 250 }: Record<string, any>) => {
      try {
        const session = await ensureBrowserSession();
        const { page } = session;
        if (action === 'click') {
          if (!selector) return { success: false, error: 'selector is required for click' };
          await page.click(String(selector), { timeout: 10000 });
        } else if (action === 'fill') {
          if (!selector) return { success: false, error: 'selector is required for fill' };
          await page.fill(String(selector), String(value ?? ''), { timeout: 10000 });
        } else if (action === 'select') {
          if (!selector) return { success: false, error: 'selector is required for select' };
          await page.selectOption(String(selector), String(value ?? ''), { timeout: 10000 });
        } else if (action === 'press') {
          const target = selector ? page.locator(String(selector)) : page.keyboard;
          await target.press(String(key || 'Enter'));
        } else if (action === 'scroll') {
          await page.evaluate((px: number) => window.scrollBy(0, px), Number(value || 500));
        } else {
          return { success: false, error: `Unsupported action '${action}'` };
        }
        const boundedWait = Math.min(Math.max(0, Number(waitMs) || 0), 5000);
        if (boundedWait > 0) {
          await page.waitForTimeout(boundedWait);
        }
        const state = await capturePageState(session);
        return { success: true, action, ...state };
      } catch (err: any) {
        return { success: false, error: err.message };
      }
    }
  },
  {
    name: 'browser_close',
    description: 'Close the active headless browser session.',
    parameters: {
      type: 'object',
      properties: {}
    },
    execute: async () => {
      await closeBrowserSession();
      return { success: true, closed: true };
    }
  }
];
