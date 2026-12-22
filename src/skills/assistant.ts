import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import type { SkillContext, SkillDefinition } from '../types.js';
import { assertWritablePath, resolveSafePath } from './filesystem/pathGuards.js';
import { openSystemTarget } from '../utils/notify.js';
import { buildMcpConfigSnippet, getConnectorPreset, listConnectorPresets } from '../mcp/presets.js';

function sanitizeHeader(val: string): string {
  return String(val || '').replace(/[\r\n]+/g, ' ').trim();
}

export function formatRfc2822Email(params: {
  from?: string;
  to: string;
  cc?: string;
  subject: string;
  body: string;
}): string {
  const lines = [
    `Date: ${new Date().toUTCString()}`,
    ...(params.from ? [`From: ${sanitizeHeader(params.from)}`] : []),
    `To: ${sanitizeHeader(params.to)}`,
    ...(params.cc ? [`Cc: ${sanitizeHeader(params.cc)}`] : []),
    `Subject: ${sanitizeHeader(params.subject)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    '',
    String(params.body || '').replace(/\r?\n/g, '\r\n')
  ];
  return lines.join('\r\n');
}

export function buildMailtoUri(params: { to: string; cc?: string; subject?: string; body?: string }): string {
  const qs: string[] = [];
  if (params.cc) qs.push(`cc=${encodeURIComponent(params.cc)}`);
  if (params.subject) qs.push(`subject=${encodeURIComponent(params.subject)}`);
  if (params.body) qs.push(`body=${encodeURIComponent(params.body)}`);
  const query = qs.length > 0 ? `?${qs.join('&')}` : '';
  return `mailto:${encodeURIComponent(params.to)}${query}`;
}

function escapeIcsText(str: string): string {
  return String(str || '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

function toIcsUtcDate(isoOrDate: string): string {
  const d = new Date(isoOrDate);
  if (Number.isNaN(d.getTime())) {
    throw new Error(`Invalid date/time: '${isoOrDate}'. Use ISO 8601 format (e.g. 2026-12-15T14:00:00Z).`);
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
  );
}

export function formatIcsCalendarEvent(params: {
  title: string;
  start: string;
  end?: string;
  location?: string;
  description?: string;
  uid?: string;
}): string {
  const startDate = new Date(params.start);
  if (Number.isNaN(startDate.getTime())) {
    throw new Error(`Invalid start time: '${params.start}'. Use ISO 8601 format.`);
  }
  const endIso = params.end || new Date(startDate.getTime() + 60 * 60 * 1000).toISOString();
  const uid = params.uid || `omega-${Date.now().toString(36)}@local`;
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//OMega Harness//Assistant//EN',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${toIcsUtcDate(new Date().toISOString())}`,
    `DTSTART:${toIcsUtcDate(startDate.toISOString())}`,
    `DTEND:${toIcsUtcDate(endIso)}`,
    `SUMMARY:${escapeIcsText(params.title)}`,
    ...(params.location ? [`LOCATION:${escapeIcsText(params.location)}`] : []),
    ...(params.description ? [`DESCRIPTION:${escapeIcsText(params.description)}`] : []),
    'END:VEVENT',
    'END:VCALENDAR',
    ''
  ];
  return lines.join('\r\n');
}

async function sendSmtpDirect(opts: {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  pass?: string;
  from: string;
  to: string;
  cc?: string;
  subject: string;
  body: string;
  timeoutMs?: number;
}): Promise<{ accepted: boolean; response: string }> {
  const timeoutMs = opts.timeoutMs ?? 15000;
  let socket: net.Socket | tls.TLSSocket = opts.secure
    ? tls.connect({ host: opts.host, port: opts.port, servername: opts.host })
    : net.connect({ host: opts.host, port: opts.port });

  socket.setTimeout(timeoutMs);

  const readReply = (): Promise<{ code: number; text: string }> =>
    new Promise((resolve, reject) => {
      let buf = '';
      const onData = (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        const lines = buf.split(/\r?\n/).filter(Boolean);
        const last = lines[lines.length - 1] || '';
        if (/^\d{3}\s/.test(last)) {
          cleanup();
          resolve({ code: Number(last.slice(0, 3)), text: buf.trim() });
        }
      };
      const onErr = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onTimeout = () => {
        cleanup();
        reject(new Error('SMTP connection timed out'));
      };
      const cleanup = () => {
        socket.off('data', onData);
        socket.off('error', onErr);
        socket.off('timeout', onTimeout);
      };
      socket.on('data', onData);
      socket.once('error', onErr);
      socket.once('timeout', onTimeout);
    });

  const sendCmd = async (cmd: string, expectedCodes: number[]): Promise<{ code: number; text: string }> => {
    socket.write(`${cmd}\r\n`);
    const reply = await readReply();
    if (!expectedCodes.includes(reply.code)) {
      throw new Error(`SMTP error (${reply.code}): ${reply.text}`);
    }
    return reply;
  };

  try {
    const greeting = await readReply();
    if (greeting.code !== 220) throw new Error(`Unexpected SMTP greeting (${greeting.code}): ${greeting.text}`);

    const ehlo = await sendCmd('EHLO omega.local', [250]);
    if (!opts.secure && /STARTTLS/i.test(ehlo.text)) {
      await sendCmd('STARTTLS', [220]);
      socket = tls.connect({ socket, servername: opts.host });
      socket.setTimeout(timeoutMs);
      await sendCmd('EHLO omega.local', [250]);
    }

    if (opts.user && opts.pass) {
      const token = Buffer.from(`\u0000${opts.user}\u0000${opts.pass}`, 'utf8').toString('base64');
      await sendCmd(`AUTH PLAIN ${token}`, [235]);
    }

    await sendCmd(`MAIL FROM:<${sanitizeHeader(opts.from)}>`, [250]);
    const recipients = [opts.to, ...(opts.cc ? [opts.cc] : [])]
      .join(',')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const rcpt of recipients) {
      await sendCmd(`RCPT TO:<${sanitizeHeader(rcpt)}>`, [250, 251]);
    }

    await sendCmd('DATA', [354]);
    const rawEmail = formatRfc2822Email({
      from: opts.from,
      to: opts.to,
      cc: opts.cc,
      subject: opts.subject,
      body: opts.body
    }).replace(/^\./gm, '..');
    const finalReply = await sendCmd(`${rawEmail}\r\n.`, [250]);
    try { await sendCmd('QUIT', [221]); } catch {}
    socket.end();
    return { accepted: true, response: finalReply.text };
  } catch (err) {
    try { socket.destroy(); } catch {}
    throw err;
  }
}

export const assistantSkills: SkillDefinition<any>[] = [
  {
    name: 'draft_email',
    description:
      'Create a formatted email draft (.eml) on disk and optionally open it in the default OS mail client (works cross-platform on Windows, macOS, and Linux).',
    parameters: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Recipient email address (comma-separated for multiple)' },
        subject: { type: 'string', description: 'Email subject line' },
        body: { type: 'string', description: 'Plain-text email body' },
        cc: { type: 'string', description: 'Optional CC email address(es)' },
        savePath: { type: 'string', description: 'Optional path to save the .eml draft file' },
        openInMailApp: { type: 'boolean', description: 'If true, open a mailto: compose window in the default mail client' }
      },
      required: ['to', 'subject', 'body']
    },
    execute: async (
      { to, subject, body, cc, savePath, openInMailApp }: { to: string; subject: string; body: string; cc?: string; savePath?: string; openInMailApp?: boolean },
      context: SkillContext = {}
    ) => {
      const slug = sanitizeHeader(subject).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'email';
      const defaultPath = path.join('drafts', `${slug}-${Date.now().toString(36)}.eml`);
      let target: string;
      try {
        target = resolveSafePath(savePath || defaultPath, context.config?.workspaceDir, context);
        assertWritablePath(target, context);
      } catch (err: any) {
        return { success: false, error: err?.message || String(err) };
      }
      const eml = formatRfc2822Email({
        from: process.env.SMTP_FROM || process.env.SMTP_USER,
        to,
        cc,
        subject,
        body
      });
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, eml, 'utf8');

      const mailto = buildMailtoUri({ to, cc, subject, body });
      let opened = false;
      if (openInMailApp) {
        const res = await openSystemTarget(mailto);
        opened = res.opened;
      }

      return {
        success: true,
        draftPath: target,
        to,
        subject,
        mailto,
        openedInMailApp: opened
      };
    }
  },
  {
    name: 'send_email',
    description:
      'Send an email directly via SMTP (using SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM). Requires SMTP env vars; use draft_email if SMTP is not configured.',
    parameters: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Recipient email address' },
        subject: { type: 'string', description: 'Email subject line' },
        body: { type: 'string', description: 'Plain-text email body' },
        cc: { type: 'string', description: 'Optional CC address(es)' }
      },
      required: ['to', 'subject', 'body']
    },
    execute: async ({ to, subject, body, cc }: { to: string; subject: string; body: string; cc?: string }) => {
      const host = process.env.SMTP_HOST?.trim();
      const port = Number(process.env.SMTP_PORT || 587);
      const user = process.env.SMTP_USER?.trim();
      const pass = process.env.SMTP_PASS;
      const from = process.env.SMTP_FROM?.trim() || user;

      if (!host || !from) {
        return {
          success: false,
          error:
            'SMTP is not configured. Set SMTP_HOST, SMTP_PORT (465 or 587), SMTP_USER, SMTP_PASS, and SMTP_FROM in .env — or use draft_email to create a draft / open your mail app.'
        };
      }

      try {
        const res = await sendSmtpDirect({
          host,
          port,
          secure: port === 465 || process.env.SMTP_SECURE === 'true',
          user,
          pass,
          from,
          to,
          cc,
          subject,
          body
        });
        return { success: true, to, subject, smtpResponse: res.response };
      } catch (err: any) {
        return { success: false, error: `Failed to send email: ${err?.message || String(err)}` };
      }
    }
  },
  {
    name: 'create_calendar_event',
    description:
      'Create a cross-platform .ics (iCalendar) event file compatible with Apple Calendar, Outlook, Google Calendar, and Thunderbird, and optionally open it.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Event title / summary' },
        start: { type: 'string', description: 'Start date-time in ISO 8601 format (e.g. 2026-12-15T14:00:00Z)' },
        end: { type: 'string', description: 'Optional end date-time in ISO 8601 format (defaults to +1 hour)' },
        location: { type: 'string', description: 'Optional location or meeting link' },
        description: { type: 'string', description: 'Optional event notes' },
        savePath: { type: 'string', description: 'Optional output .ics file path' },
        openInCalendarApp: { type: 'boolean', description: 'If true, open the .ics file in the default OS calendar app' }
      },
      required: ['title', 'start']
    },
    execute: async (
      { title, start, end, location, description, savePath, openInCalendarApp }: { title: string; start: string; end?: string; location?: string; description?: string; savePath?: string; openInCalendarApp?: boolean },
      context: SkillContext = {}
    ) => {
      try {
        const ics = formatIcsCalendarEvent({ title, start, end, location, description });
        const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'event';
        const target = resolveSafePath(savePath || path.join('calendar', `${slug}-${Date.now().toString(36)}.ics`), context.config?.workspaceDir, context);
        assertWritablePath(target, context);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, ics, 'utf8');

        let opened = false;
        if (openInCalendarApp) {
          const res = await openSystemTarget(target);
          opened = res.opened;
        }
        return { success: true, icsPath: target, title, start, openedInCalendarApp: opened };
      } catch (err: any) {
        return { success: false, error: err?.message || String(err) };
      }
    }
  },
  {
    name: 'open_url_or_file',
    description:
      'Open an http(s) URL, mailto: link, or existing local file in the user\'s default OS application (cross-platform: xdg-open on Linux, open on macOS, start on Windows).',
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'URL (https://..., mailto:...) or local file path to open' },
        dryRun: { type: 'boolean', description: 'Validate the target without launching the external app' }
      },
      required: ['target']
    },
    execute: async ({ target, dryRun }: { target: string; dryRun?: boolean }, context: SkillContext = {}) => {
      const raw = String(target || '').trim();
      if (!raw) return { success: false, error: 'Target URL or file path is required.' };
      if (/[\r\n\0]/.test(raw)) {
        return { success: false, error: 'Target contains invalid control characters.' };
      }

      const isUri = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) && !/^[A-Za-z]:[\\/]/.test(raw);
      let resolvedTarget = raw;
      if (isUri) {
        const lower = raw.toLowerCase();
        if (!lower.startsWith('https://') && !lower.startsWith('http://') && !lower.startsWith('mailto:')) {
          return {
            success: false,
            error: `Blocked URI scheme in '${raw}'. Only http://, https://, and mailto: URIs are allowed.`
          };
        }
      } else {
        try {
          resolvedTarget = resolveSafePath(raw, context.config?.workspaceDir, context);
        } catch (err: any) {
          return { success: false, error: err?.message || String(err) };
        }
        if (!fs.existsSync(resolvedTarget)) {
          return { success: false, error: `File or directory not found: ${raw}` };
        }
      }

      const res = await openSystemTarget(resolvedTarget, { dryRun: Boolean(dryRun) });
      return {
        success: res.opened,
        target: resolvedTarget,
        platform: res.platform,
        command: res.command,
        ...(res.error ? { error: res.error } : {})
      };
    }
  },
  {
    name: 'list_connector_presets',
    description:
      'List ready-to-use MCP connector presets (Gmail, Google Calendar, Slack, Discord, Notion, GitHub, Linear) and generate om.config.json snippets.',
    parameters: {
      type: 'object',
      properties: {
        category: { type: 'string', description: 'Optional filter: email | calendar | messaging | notes | dev | all' },
        presetId: { type: 'string', description: 'Optional specific preset ID to get its ready-to-paste om.config.json snippet' }
      }
    },
    execute: async ({ category, presetId }: { category?: string; presetId?: string }) => {
      if (presetId) {
        const preset = getConnectorPreset(presetId);
        if (!preset) {
          return {
            success: false,
            error: `Unknown preset '${presetId}'. Available: ${listConnectorPresets().map((p) => p.id).join(', ')}`
          };
        }
        return {
          success: true,
          preset,
          configSnippet: buildMcpConfigSnippet(presetId)
        };
      }
      const presets = listConnectorPresets(category);
      return {
        success: true,
        count: presets.length,
        presets: presets.map((p) => ({
          id: p.id,
          name: p.name,
          category: p.category,
          description: p.description,
          requiredEnv: p.requiredEnv,
          setupHint: p.setupHint
        }))
      };
    }
  }
];
