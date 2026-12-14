/**
 * Web inspection and network skills (SSRF-safe, multi-modal, SSE-capable)
 */
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { HttpFileInput, HttpImageInput, SkillContext, SkillDefinition, SSEParsedEvent } from '../types.js';
import { consumeSSEStream, extractSSEToken } from '../utils/http.js';
import { resolveSafePath } from './filesystem.js';

const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024; // 10MB cap to prevent OOM on huge responses

export async function readResponseBufferBounded(res: Response, maxBytes = DEFAULT_MAX_RESPONSE_BYTES): Promise<Buffer> {
  const contentLength = Number(res.headers?.get?.('content-length') || 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error(`Response body (${contentLength} bytes) exceeds maximum allowed size (${maxBytes} bytes).`);
  }
  const reader = res.body?.getReader?.();
  if (!reader) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new Error(`Response body (${buf.length} bytes) exceeds maximum allowed size (${maxBytes} bytes).`);
    }
    return buf;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Response body exceeded maximum allowed size (${maxBytes} bytes).`);
      }
      chunks.push(value);
    }
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
}

export async function readResponseTextBounded(res: Response, maxBytes = DEFAULT_MAX_RESPONSE_BYTES): Promise<string> {
  const buf = await readResponseBufferBounded(res, maxBytes);
  return buf.toString('utf8');
}

function normalizeIpv4Mapped(ip: string): string {
  const low = ip.trim().toLowerCase();
  // Dotted form: ::ffff:127.0.0.1
  if (/^::ffff:\d+\.\d+\.\d+\.\d+$/.test(low)) {
    return low.slice(7);
  }
  // Hex form produced by WHATWG URL parser: ::ffff:7f00:1 -> 127.0.0.1
  const hexMatch = low.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hexMatch) {
    const hi = parseInt(hexMatch[1], 16);
    const lo = parseInt(hexMatch[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return low;
}

function isPrivateIp(ip: string): boolean {
  if (!ip) return false;
  const normalized = normalizeIpv4Mapped(ip);
  if (net.isIPv4(normalized)) {
    const parts = normalized.split('.').map(Number);
    const [a, b] = parts;
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    return false;
  }
  if (net.isIPv6(normalized)) {
    const low = normalized.toLowerCase();
    if (low === '::1' || low === '::') return true;
    if (low.startsWith('fc') || low.startsWith('fd')) return true; // Unique local
    if (low.startsWith('fe80:')) return true; // Link-local
    return false;
  }
  return false;
}

export async function validateExternalUrl(rawUrl: string, context: SkillContext = {}): Promise<URL> {
  const parsedUrl = new URL(rawUrl);
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error('Only HTTP and HTTPS protocols are supported');
  }

  if (context?.config?.security?.allowPrivateNetwork === true) {
    return parsedUrl;
  }

  // URL.hostname keeps brackets around IPv6 literals ([::1]); strip before net.isIP
  const host = parsedUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw new Error(`SSRF protection: Access to local hostname '${host}' is blocked`);
  }

  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      throw new Error(`SSRF protection: Access to private/loopback IP '${host}' is blocked`);
    }
    return parsedUrl;
  }

  try {
    const records = await dns.lookup(host, { all: true });
    if (!records || records.length === 0) {
      throw new Error(`SSRF protection: DNS lookup returned no addresses for '${host}'`);
    }
    for (const rec of records) {
      if (isPrivateIp(rec.address)) {
        throw new Error(`SSRF protection: Host '${host}' resolves to private IP '${rec.address}'`);
      }
    }
  } catch (err: any) {
    if (String(err?.message || '').startsWith('SSRF protection:')) throw err;
    // Fail closed on DNS lookup failures to prevent unverified SSRF targets
    throw new Error(`SSRF protection: DNS resolution failed for '${host}': ${err?.message || err}`);
  }

  return parsedUrl;
}

/**
 * Perform fetch() with redirect:'manual' and SSRF re-validation on every redirect hop.
 */
export async function safeExternalFetch(
  rawUrl: string,
  init: RequestInit = {},
  context: SkillContext = {},
  maxRedirects = 5
): Promise<Response> {
  let currentUrl = (await validateExternalUrl(rawUrl, context)).href;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const res = await fetch(currentUrl, { ...init, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) return res;
      if (hop === maxRedirects) {
        throw new Error(`Too many redirects (>${maxRedirects}) while fetching ${rawUrl}`);
      }
      const nextUrl = new URL(loc, currentUrl).href;
      currentUrl = (await validateExternalUrl(nextUrl, context)).href;
      continue;
    }
    return res;
  }
  throw new Error(`Too many redirects while fetching ${rawUrl}`);
}

// Simple HTML to readable text / markdown stripper with safe regex patterns
function htmlToMarkdown(html: string) {
  let text = html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, '\n# $1\n')
    .replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, '\n## $1\n')
    .replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, '\n### $1\n')
    .replace(/<p[^>]*>([\s\S]*?)<\/p>/gi, '\n$1\n')
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, '- $1\n')
    .replace(/<a\s+(?:[^>]*?\s+)?href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, '[$2]($1)')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\n\s*\n\s*\n/g, '\n\n')
    .trim();

  return text;
}

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.json': 'application/json',
  '.txt': 'text/plain'
};

function inferMimeType(filePath?: string, explicit?: string): string {
  if (explicit) return explicit;
  if (!filePath) return 'application/octet-stream';
  return MIME_BY_EXT[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

export const webSkills: SkillDefinition[] = [
  {
    name: 'search_web',
    description: 'Search the web for real-time information, documentation, news, or answers to general knowledge questions.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query string' },
        maxResults: { type: 'number', description: 'Maximum number of search results to return (default: 5)' }
      },
      required: ['query']
    },
    execute: async ({ query, maxResults = 5 }) => {
      const q = String(query || '').trim();
      if (!q) {
        return { success: false, query: '', error: 'Search query must be a non-empty string.' };
      }
      const limit = Math.min(Math.max(1, Number(maxResults) || 5), 20);
      const decodeHtml = (s: string) =>
        String(s || '')
          .replace(/<[^>]+>/g, '')
          .replace(/&amp;/g, '&')
          .replace(/&quot;/g, '"')
          .replace(/&#x27;|&#39;/g, "'")
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/&nbsp;/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();

      try {
        // 1. Official Search APIs when configured (Tavily, Brave, Serper, SearXNG)
        const tavilyKey = process.env.TAVILY_API_KEY?.trim();
        if (tavilyKey) {
          const res = await fetch('https://api.tavily.com/search', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ api_key: tavilyKey, query: q, max_results: limit }),
            signal: AbortSignal.timeout(12000)
          });
          if (res.ok) {
            const data: any = await res.json();
            const results = (data?.results || []).slice(0, limit).map((r: any) => ({
              title: String(r.title || ''),
              url: String(r.url || ''),
              snippet: String(r.content || '').slice(0, 400)
            }));
            if (results.length > 0) return { success: true, provider: 'tavily', query: q, count: results.length, results };
          }
        }

        const braveKey = process.env.BRAVE_API_KEY?.trim();
        if (braveKey) {
          const res = await fetch(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(q)}&count=${limit}`, {
            headers: { Accept: 'application/json', 'X-Subscription-Token': braveKey },
            signal: AbortSignal.timeout(12000)
          });
          if (res.ok) {
            const data: any = await res.json();
            const results = (data?.web?.results || []).slice(0, limit).map((r: any) => ({
              title: String(r.title || ''),
              url: String(r.url || ''),
              snippet: decodeHtml(r.description || '').slice(0, 400)
            }));
            if (results.length > 0) return { success: true, provider: 'brave', query: q, count: results.length, results };
          }
        }

        const serperKey = process.env.SERPER_API_KEY?.trim();
        if (serperKey) {
          const res = await fetch('https://google.serper.dev/search', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-KEY': serperKey },
            body: JSON.stringify({ q, num: limit }),
            signal: AbortSignal.timeout(12000)
          });
          if (res.ok) {
            const data: any = await res.json();
            const results = (data?.organic || []).slice(0, limit).map((r: any) => ({
              title: String(r.title || ''),
              url: String(r.link || ''),
              snippet: String(r.snippet || '').slice(0, 400)
            }));
            if (results.length > 0) return { success: true, provider: 'serper', query: q, count: results.length, results };
          }
        }

        const searxngUrl = process.env.SEARXNG_URL?.trim().replace(/\/+$/, '');
        if (searxngUrl) {
          const res = await fetch(`${searxngUrl}/search?q=${encodeURIComponent(q)}&format=json`, {
            headers: { Accept: 'application/json' },
            signal: AbortSignal.timeout(12000)
          });
          if (res.ok) {
            const data: any = await res.json();
            const results = (data?.results || []).slice(0, limit).map((r: any) => ({
              title: String(r.title || ''),
              url: String(r.url || ''),
              snippet: decodeHtml(r.content || '').slice(0, 400)
            }));
            if (results.length > 0) return { success: true, provider: 'searxng', query: q, count: results.length, results };
          }
        }

        // 2. Zero-config DuckDuckGo HTML (only accept HTTP 200 with parsed results)
        const ddgUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`;
        const ddgRes = await fetch(ddgUrl, {
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) OM-Agent/1.0' },
          signal: AbortSignal.timeout(10000)
        }).catch(() => null);

        if (ddgRes && ddgRes.status === 200) {
          const html = await ddgRes.text();
          const results: Array<{ title: string; url: string; snippet: string }> = [];
          const regex = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<(?:a|div|span)[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/gi;
          let match;
          while ((match = regex.exec(html)) !== null && results.length < limit) {
            let link = match[1];
            const uddgMatch = link.match(/[?&]uddg=([^&]+)/);
            if (uddgMatch) link = decodeURIComponent(uddgMatch[1]);
            const title = decodeHtml(match[2]);
            const snippet = decodeHtml(match[3]);
            if (title && link) results.push({ title, url: link, snippet });
          }
          if (results.length > 0) {
            return { success: true, provider: 'duckduckgo', query: q, count: results.length, results };
          }
        }

        // 3. Zero-config official JSON APIs fallback: DuckDuckGo Instant Answer + Wikipedia Full-Text + Hacker News Algolia
        const combined: Array<{ title: string; url: string; snippet: string }> = [];
        const seenUrls = new Set<string>();
        const pushUnique = (item: { title: string; url: string; snippet: string }) => {
          if (!item.title || !item.url || seenUrls.has(item.url)) return;
          seenUrls.add(item.url);
          combined.push(item);
        };

        const [ddgApiRes, wikiRes, hnRes] = await Promise.all([
          fetch(`https://api.duckduckgo.com/?q=${encodeURIComponent(q)}&format=json&no_html=1&skip_disambig=1`, {
            headers: { 'User-Agent': 'OMegaHarness/1.2' },
            signal: AbortSignal.timeout(8000)
          }).catch(() => null),
          fetch(`https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&srlimit=${limit}&format=json`, {
            headers: { 'User-Agent': 'OMegaHarness/1.2' },
            signal: AbortSignal.timeout(8000)
          }).catch(() => null),
          fetch(`https://hn.algolia.com/api/v1/search?tags=story&hitsPerPage=${limit}&query=${encodeURIComponent(q)}`, {
            headers: { 'User-Agent': 'OMegaHarness/1.2' },
            signal: AbortSignal.timeout(8000)
          }).catch(() => null)
        ]);

        if (ddgApiRes?.ok) {
          const ddgData: any = await ddgApiRes.json().catch(() => null);
          if (ddgData?.AbstractText && ddgData?.AbstractURL) {
            pushUnique({
              title: String(ddgData.Heading || q),
              url: String(ddgData.AbstractURL),
              snippet: String(ddgData.AbstractText).slice(0, 400)
            });
          }
          for (const topic of ddgData?.RelatedTopics || []) {
            if (topic?.Text && topic?.FirstURL) {
              pushUnique({
                title: String(topic.Text).split(' - ')[0].slice(0, 120),
                url: String(topic.FirstURL),
                snippet: String(topic.Text).slice(0, 300)
              });
            }
          }
        }

        if (hnRes?.ok) {
          const hnData: any = await hnRes.json().catch(() => null);
          for (const hit of hnData?.hits || []) {
            const title = String(hit?.title || '').trim();
            const url = String(hit?.url || (hit?.objectID ? `https://news.ycombinator.com/item?id=${hit.objectID}` : ''));
            const snippet = hit?.story_text
              ? decodeHtml(hit.story_text).slice(0, 300)
              : `Hacker News discussion (${hit?.points ?? 0} points, ${hit?.num_comments ?? 0} comments)`;
            pushUnique({ title, url, snippet });
          }
        }

        if (wikiRes?.ok) {
          const wikiData: any = await wikiRes.json().catch(() => null);
          for (const item of wikiData?.query?.search || []) {
            const title = String(item?.title || '').trim();
            if (!title) continue;
            pushUnique({
              title,
              url: `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`,
              snippet: decodeHtml(item?.snippet || '')
            });
          }
        }

        if (combined.length > 0) {
          const results = combined.slice(0, limit);
          return {
            success: true,
            provider: 'fallback-json',
            query: q,
            count: results.length,
            results
          };
        }

        return {
          success: false,
          query: q,
          count: 0,
          results: [],
          error: 'No search results returned. For full general web search, configure TAVILY_API_KEY, BRAVE_API_KEY, SERPER_API_KEY, or SEARXNG_URL in .env.'
        };
      } catch (err: any) {
        return { success: false, query: q, error: err.message };
      }
    }
  },

  {
    name: 'fetch_page',
    description: 'Fetch a web page by URL and extract its text/markdown content.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The HTTP or HTTPS URL to fetch' },
        maxChars: { type: 'number', description: 'Max characters to return (default: 8000)' }
      },
      required: ['url']
    },
    execute: async ({ url, maxChars = 8000 }, context = {}) => {
      try {
        if (!url) return { success: false, error: 'URL is required' };
        const res = await safeExternalFetch(url, {
          headers: {
            'User-Agent': 'OM-Agent/1.0 (Agent Harness)'
          },
          signal: AbortSignal.timeout(15000)
        }, context);

        if (!res.ok) {
          return { success: false, status: res.status, error: `HTTP ${res.status}: ${res.statusText}` };
        }

        const raw = await readResponseTextBounded(res);
        const cleaned = htmlToMarkdown(raw);
        const truncated = cleaned.slice(0, maxChars);

        return {
          success: true,
          url,
          status: res.status,
          totalChars: cleaned.length,
          content: truncated + (cleaned.length > maxChars ? '\n\n...[Truncated]' : '')
        };
      } catch (err: any) {
        return { success: false, url, error: err.message };
      }
    }
  },

  {
    name: 'http_request',
    description: 'Perform an HTTP request (GET, POST, PUT, DELETE) with optional multi-modal files/images and SSE token streaming.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Target URL' },
        method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'DELETE'], description: 'HTTP method (default: GET)' },
        headers: { type: 'object', description: 'Optional key-value object of headers' },
        body: { type: 'string', description: 'Optional JSON or string payload for POST/PUT' },
        files: {
          type: 'array',
          description: 'Optional workspace files to upload via multipart/form-data',
          items: {
            type: 'object',
            properties: {
              field: { type: 'string' },
              path: { type: 'string' },
              filename: { type: 'string' },
              mimeType: { type: 'string' }
            }
          }
        },
        images: {
          type: 'array',
          description: 'Optional images (workspace path, base64, or url) for multi-modal requests',
          items: {
            type: 'object',
            properties: {
              field: { type: 'string' },
              path: { type: 'string' },
              base64: { type: 'string' },
              url: { type: 'string' },
              filename: { type: 'string' },
              mimeType: { type: 'string' }
            }
          }
        },
        multipart: { type: 'boolean', description: 'Force multipart/form-data encoding (auto-enabled for files/images)' },
        stream: { type: 'boolean', description: 'Stream SSE/token responses when true or when server returns text/event-stream' }
      },
      required: ['url']
    },
    execute: async (
      {
        url,
        method = 'GET',
        headers = {},
        body,
        files,
        images,
        multipart,
        stream = false
      }: {
        url?: string;
        method?: string;
        headers?: Record<string, string>;
        body?: any;
        files?: HttpFileInput[];
        images?: HttpImageInput[];
        multipart?: boolean;
        stream?: boolean;
      },
      context: SkillContext = {}
    ) => {
      try {
        if (!url) return { success: false, error: 'URL is required' };
        await validateExternalUrl(url, context);

        const upperMethod = method.toUpperCase();
        const hasAttachments = (Array.isArray(files) && files.length > 0) || (Array.isArray(images) && images.length > 0);
        const useMultipart = multipart ?? hasAttachments;
        const reqHeaders: Record<string, string> = {
          'User-Agent': 'OM-Agent/1.0',
          ...(useMultipart ? {} : { 'Content-Type': 'application/json' }),
          ...(stream ? { Accept: 'text/event-stream, application/json' } : {}),
          ...headers
        };

        const options: RequestInit = {
          method: upperMethod,
          headers: reqHeaders,
          signal: context.signal
            ? AbortSignal.any([context.signal, AbortSignal.timeout(30000)])
            : AbortSignal.timeout(30000)
        };

        if (['POST', 'PUT', 'PATCH'].includes(upperMethod)) {
          if (useMultipart) {
            const form = new FormData();
            if (body !== undefined && body !== null) {
              if (typeof body === 'object') {
                for (const [k, v] of Object.entries(body)) {
                  form.append(k, typeof v === 'string' ? v : JSON.stringify(v));
                }
              } else {
                form.append('body', String(body));
              }
            }
            const baseDir = context.config?.workspaceDir || process.cwd();
            for (const f of files || []) {
              const safePath = resolveSafePath(f.path, baseDir, context);
              const bytes = fs.readFileSync(safePath);
              const mime = inferMimeType(safePath, f.mimeType);
              form.append(f.field || 'file', new Blob([bytes], { type: mime }), f.filename || path.basename(safePath));
            }
            for (const img of images || []) {
              if (img.path) {
                const safePath = resolveSafePath(img.path, baseDir, context);
                const bytes = fs.readFileSync(safePath);
                const mime = inferMimeType(safePath, img.mimeType);
                form.append(img.field || 'image', new Blob([bytes], { type: mime }), img.filename || path.basename(safePath));
              } else if (img.base64) {
                const cleanB64 = img.base64.replace(/^data:[^;]+;base64,/, '');
                const bytes = Buffer.from(cleanB64, 'base64');
                const mime = img.mimeType || 'image/png';
                form.append(img.field || 'image', new Blob([bytes], { type: mime }), img.filename || 'image.png');
              } else if (img.url) {
                form.append(img.field || 'image_url', img.url);
              }
            }
            options.body = form;
          } else if (body !== undefined) {
            options.body = typeof body === 'object' ? JSON.stringify(body) : String(body);
          }
        }

        const res = await safeExternalFetch(url, options as RequestInit, context);
        const contentType = res.headers.get('content-type') || '';

        if (stream || contentType.includes('text/event-stream')) {
          const events: SSEParsedEvent[] = [];
          let text = '';
          await consumeSSEStream(res, (dataStr, eventName, id) => {
            const { token, json } = extractSSEToken(dataStr);
            if (token) text += token;
            const ev: SSEParsedEvent = {
              event: eventName,
              ...(id ? { id } : {}),
              data: dataStr,
              ...(json !== undefined ? { json } : {}),
              ...(token ? { token } : {})
            };
            events.push(ev);
            context.onStreamEvent?.(ev);
            context.agent?.emit?.('http_stream', { url, ...ev });
          });
          return {
            success: res.ok,
            status: res.status,
            statusText: res.statusText,
            contentType,
            streamed: true,
            events,
            text
          };
        }

        if (/^(image|audio|video)\/|application\/(octet-stream|pdf)/i.test(contentType)) {
          const buf = await readResponseBufferBounded(res);
          return {
            success: res.ok,
            status: res.status,
            statusText: res.statusText,
            contentType,
            isBinary: true,
            sizeBytes: buf.length,
            base64: buf.toString('base64')
          };
        }

        const rawText = await readResponseTextBounded(res);
        const data = contentType.includes('application/json')
          ? JSON.parse(rawText)
          : rawText;

        return {
          success: res.ok,
          status: res.status,
          statusText: res.statusText,
          contentType,
          data
        };
      } catch (err: any) {
        return { success: false, error: err.message };
      }
    }
  }
];
