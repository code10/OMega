/**
 * Lightweight, zero-dependency, XSS-safe syntax highlighter for fenced code blocks.
 * Expects HTML-escaped input (`&lt;`, `&gt;`, `&amp;`, `&quot;`) and wraps tokens
 * in `.tok-*` spans styled with OMega's dark-Arena palette.
 */

const KEYWORDS = new Set([
  // JS / TS
  'const', 'let', 'var', 'function', 'async', 'await', 'return', 'import', 'export', 'from',
  'default', 'class', 'interface', 'type', 'extends', 'implements', 'if', 'else', 'for',
  'while', 'do', 'switch', 'case', 'break', 'continue', 'try', 'catch', 'finally', 'throw',
  'new', 'typeof', 'instanceof', 'in', 'of', 'as', 'readonly', 'private', 'public', 'protected',
  'static', 'enum', 'namespace', 'true', 'false', 'null', 'undefined', 'this', 'super', 'void',
  // Python
  'def', 'lambda', 'with', 'yield', 'pass', 'raise', 'elif', 'and', 'or', 'not', 'is',
  'None', 'True', 'False', 'self', 'global', 'nonlocal', 'assert', 'del',
  // Rust / Go / C-family
  'fn', 'pub', 'mut', 'struct', 'impl', 'match', 'use', 'mod', 'crate', 'where', 'trait',
  'func', 'package', 'defer', 'go', 'chan', 'select', 'range', 'map', 'int', 'string', 'bool',
  'float', 'double', 'char', 'auto', 'virtual', 'override', 'final', 'abstract',
  // Shell
  'fi', 'then', 'done', 'esac', 'local', 'echo', 'exit', 'set', 'unset',
  // SQL
  'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'CREATE',
  'TABLE', 'INDEX', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'ON', 'ORDER', 'BY', 'GROUP', 'LIMIT',
  'AND', 'OR', 'NOT', 'NULL', 'PRIMARY', 'KEY', 'EXISTS', 'BEGIN', 'COMMIT', 'ROLLBACK'
]);

function highlightDiff(escapedCode: string): string {
  return escapedCode
    .split('\n')
    .map((line) => {
      if (line.startsWith('+') && !line.startsWith('+++')) return `<span class="tok-add">${line}</span>`;
      if (line.startsWith('-') && !line.startsWith('---')) return `<span class="tok-del">${line}</span>`;
      if (line.startsWith('@@') || line.startsWith('diff ') || line.startsWith('+++') || line.startsWith('---')) {
        return `<span class="tok-meta">${line}</span>`;
      }
      return line;
    })
    .join('\n');
}

function highlightJson(escapedCode: string): string {
  const re = /(&quot;(?:\\.|[^&]|&(?!quot;))*?&quot;)(\s*:)?|\b(true|false|null)\b|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/g;
  return escapedCode.replace(re, (match, str, colon, kw) => {
    if (str) {
      if (colon) return `<span class="tok-prop">${str}</span>${colon}`;
      return `<span class="tok-str">${str}</span>`;
    }
    if (kw) return `<span class="tok-kw">${kw}</span>`;
    return `<span class="tok-num">${match}</span>`;
  });
}

export function highlightCode(escapedCode: string, lang?: string): string {
  if (!escapedCode) return '';
  const l = (lang || '').trim().toLowerCase();

  if (l === 'diff' || l === 'patch') {
    return highlightDiff(escapedCode);
  }
  if (l === 'json' || l === 'jsonc') {
    return highlightJson(escapedCode);
  }

  const hashComment = ['py', 'python', 'sh', 'bash', 'zsh', 'shell', 'ps1', 'powershell', 'yaml', 'yml', 'toml', 'dockerfile', 'ruby', 'rb'].includes(l);
  const sqlComment = l === 'sql';

  // Single-pass tokenizer so comments and strings are never re-tokenized
  const pattern = hashComment
    ? /(#[^\n]*)|(&quot;(?:\\.|[^&\n]|&(?!quot;))*?&quot;|'(?:\\.|[^'\n])*?'|`(?:\\.|[^`])*?`)|\b(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|0x[0-9a-fA-F]+)\b|\b([A-Za-z_][A-Za-z0-9_]*)\b(?=\s*\()|\b([A-Za-z_][A-Za-z0-9_]*)\b/g
    : sqlComment
      ? /(--[^\n]*|\/\*[\s\S]*?\*\/)|(&quot;(?:\\.|[^&\n]|&(?!quot;))*?&quot;|'(?:\\.|[^'\n])*?')|\b(\d+(?:\.\d+)?)\b|\b([A-Za-z_][A-Za-z0-9_]*)\b(?=\s*\()|\b([A-Za-z_][A-Za-z0-9_]*)\b/g
      : /(\/\*[\s\S]*?\*\/|\/\/[^\n]*)|(&quot;(?:\\.|[^&\n]|&(?!quot;))*?&quot;|'(?:\\.|[^'\n])*?'|`(?:\\.|[^`])*?`)|\b(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|0x[0-9a-fA-F]+)\b|\b([A-Za-z_$][A-Za-z0-9_$]*)\b(?=\s*\()|\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g;

  return escapedCode.replace(pattern, (match, comment, str, num, fnCall, ident) => {
    if (comment) return `<span class="tok-com">${comment}</span>`;
    if (str) return `<span class="tok-str">${str}</span>`;
    if (num) return `<span class="tok-num">${num}</span>`;
    if (fnCall) {
      if (KEYWORDS.has(fnCall)) return `<span class="tok-kw">${fnCall}</span>`;
      return `<span class="tok-fn">${fnCall}</span>`;
    }
    if (ident) {
      if (KEYWORDS.has(ident)) return `<span class="tok-kw">${ident}</span>`;
      if (/^[A-Z][A-Za-z0-9_]{1,}$/.test(ident) && ident !== ident.toUpperCase()) {
        return `<span class="tok-type">${ident}</span>`;
      }
    }
    return match;
  });
}
