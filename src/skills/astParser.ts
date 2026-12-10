import { createRequire } from 'node:module';

export interface AstExtractionResult {
  symbols: string[];
  imports: string[];
  parser: 'ts-ast' | 'structural-ast';
}

let _tsMod: any | null | undefined;

function getTypeScript(): any | null {
  if (_tsMod !== undefined) return _tsMod;
  try {
    const req = createRequire(import.meta.url);
    const ts = req('typescript');
    _tsMod = typeof ts?.createSourceFile === 'function' ? ts : null;
  } catch {
    _tsMod = null;
  }
  return _tsMod ?? null;
}

const JS_TS_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);

function extractJsTsWithTsCompiler(text: string, ext: string): AstExtractionResult | null {
  const ts = getTypeScript();
  if (!ts) return null;

  const scriptKind =
    ext === '.tsx' ? ts.ScriptKind.TSX
      : ext === '.jsx' ? ts.ScriptKind.JSX
        : ext === '.js' || ext === '.mjs' || ext === '.cjs' ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;

  const sf = ts.createSourceFile(`file${ext}`, text, ts.ScriptTarget.Latest, false, scriptKind);
  const symbols: string[] = [];
  const imports: string[] = [];
  const seenSym = new Set<string>();
  const seenImp = new Set<string>();

  const addSym = (label: string) => {
    if (!label || seenSym.has(label) || symbols.length >= 40) return;
    seenSym.add(label);
    symbols.push(label);
  };
  const addImp = (spec: string) => {
    const clean = String(spec || '').trim();
    if (!clean || seenImp.has(clean) || imports.length >= 25) return;
    seenImp.add(clean);
    imports.push(clean);
  };

  const hasExportModifier = (node: any): boolean => {
    const mods = ts.canHaveModifiers?.(node) ? ts.getModifiers(node) : node.modifiers;
    return Array.isArray(mods) && mods.some((m: any) => m.kind === ts.SyntaxKind.ExportKeyword);
  };

  const visit = (node: any) => {
    if (ts.isImportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      addImp(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      addImp(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'require' &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      addImp(node.arguments[0].text);
    } else if (ts.isClassDeclaration(node) && node.name) {
      const className = node.name.text;
      addSym(`class ${className}`);
      for (const member of node.members || []) {
        if ((ts.isMethodDeclaration(member) || ts.isGetAccessorDeclaration(member)) && member.name) {
          const mName = ts.isIdentifier(member.name) || ts.isStringLiteral(member.name) ? member.name.text : '';
          if (mName && !mName.startsWith('_')) {
            addSym(`method ${className}.${mName}`);
          }
        }
      }
    } else if (ts.isFunctionDeclaration(node) && node.name) {
      addSym(`function ${node.name.text}`);
    } else if (ts.isInterfaceDeclaration(node) && node.name) {
      addSym(`interface ${node.name.text}`);
    } else if (ts.isTypeAliasDeclaration(node) && node.name) {
      addSym(`type ${node.name.text}`);
    } else if (ts.isEnumDeclaration(node) && node.name) {
      addSym(`enum ${node.name.text}`);
    } else if (ts.isVariableStatement(node)) {
      const exported = hasExportModifier(node);
      for (const decl of node.declarationList?.declarations || []) {
        if (ts.isIdentifier(decl.name) && decl.initializer) {
          const isFn = ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer);
          if (isFn || exported) {
            addSym(`${isFn ? 'function' : 'const'} ${decl.name.text}`);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return { symbols, imports, parser: 'ts-ast' };
}

/**
 * Character-level lexical stripper that removes line comments, block comments,
 * and (optionally) string literal bodies while preserving line structure.
 */
function stripCommentsAndStrings(text: string, mode: 'c-like' | 'python', blankStrings = false): string {
  const out: string[] = [];
  let i = 0;
  const n = text.length;

  while (i < n) {
    const ch = text[i];
    const next = i + 1 < n ? text[i + 1] : '';

    if (mode === 'python' && ch === '#') {
      while (i < n && text[i] !== '\n') i++;
      continue;
    }

    if (mode === 'c-like' && ch === '/' && next === '/') {
      i += 2;
      while (i < n && text[i] !== '\n') i++;
      continue;
    }

    if (mode === 'c-like' && ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] === '\n') out.push('\n');
        i++;
      }
      i += 2;
      continue;
    }

    // String / template literals
    if (ch === '"' || ch === "'" || (mode === 'c-like' && ch === '`')) {
      const quote = ch;
      out.push(quote);
      i++;
      while (i < n) {
        const c = text[i];
        if (c === '\\') {
          if (!blankStrings) out.push(c, text[i + 1] || '');
          i += 2;
          continue;
        }
        if (c === quote) {
          out.push(quote);
          i++;
          break;
        }
        if (c === '\n') out.push('\n');
        else if (!blankStrings) out.push(c);
        i++;
      }
      continue;
    }

    out.push(ch);
    i++;
  }

  return out.join('');
}

function extractJsTsStructural(text: string): AstExtractionResult {
  const symbols: string[] = [];
  const imports: string[] = [];
  const seenSym = new Set<string>();
  const seenImp = new Set<string>();

  const addSym = (label: string) => {
    if (!label || seenSym.has(label) || symbols.length >= 40) return;
    seenSym.add(label);
    symbols.push(label);
  };
  const addImp = (spec: string) => {
    const clean = String(spec || '').trim();
    if (!clean || seenImp.has(clean) || imports.length >= 25) return;
    seenImp.add(clean);
    imports.push(clean);
  };

  // Pass 1: Extract real imports from comment-stripped code (preserving import string literals)
  const noComments = stripCommentsAndStrings(text, 'c-like', false);
  for (const m of noComments.matchAll(/(?:import|export)\s+(?:type\s+)?[\s\S]*?\s+from\s+['"]([^'"]+)['"]/g)) {
    addImp(m[1]);
  }
  for (const m of noComments.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    addImp(m[1]);
  }

  // Pass 2: Extract symbols from comment+string-stripped code with brace-depth class scope tracking
  const codeOnly = stripCommentsAndStrings(text, 'c-like', true);
  const lines = codeOnly.split(/\r?\n/);
  let braceDepth = 0;
  let activeClass: { name: string; depth: number } | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed) {
      const clsMatch = trimmed.match(/^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/);
      if (clsMatch) {
        addSym(`class ${clsMatch[1]}`);
        activeClass = { name: clsMatch[1], depth: braceDepth + 1 };
      } else if (activeClass && braceDepth === activeClass.depth) {
        const methMatch = trimmed.match(/^(?:public\s+|protected\s+|private\s+|static\s+|readonly\s+|async\s+|get\s+|set\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/);
        if (methMatch && !['constructor', 'if', 'for', 'while', 'switch', 'catch', 'return'].includes(methMatch[1]) && !methMatch[1].startsWith('_')) {
          addSym(`method ${activeClass.name}.${methMatch[1]}`);
        }
      } else {
        const declMatch = trimmed.match(/^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?(function|interface|type|enum)\s+([A-Za-z_$][\w$]*)/);
        if (declMatch) {
          addSym(`${declMatch[1]} ${declMatch[2]}`);
        } else {
          const arrowMatch = trimmed.match(/^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/);
          if (arrowMatch) {
            addSym(`function ${arrowMatch[1]}`);
          } else {
            const expConst = trimmed.match(/^export\s+(?:const|let)\s+([A-Za-z_$][\w$]*)/);
            if (expConst) addSym(`const ${expConst[1]}`);
          }
        }
      }
    }

    for (const ch of line) {
      if (ch === '{') braceDepth++;
      else if (ch === '}') {
        braceDepth = Math.max(0, braceDepth - 1);
        if (activeClass && braceDepth < activeClass.depth) {
          activeClass = null;
        }
      }
    }
  }

  return { symbols, imports, parser: 'structural-ast' };
}

function extractOtherLanguages(text: string, ext: string): AstExtractionResult {
  const symbols: string[] = [];
  const imports: string[] = [];
  const seenSym = new Set<string>();
  const seenImp = new Set<string>();

  const addSym = (label: string) => {
    if (!label || seenSym.has(label) || symbols.length >= 40) return;
    seenSym.add(label);
    symbols.push(label);
  };
  const addImp = (spec: string) => {
    const clean = String(spec || '').trim();
    if (!clean || seenImp.has(clean) || imports.length >= 25) return;
    seenImp.add(clean);
    imports.push(clean);
  };

  const cleaned = stripCommentsAndStrings(text, ext === '.py' ? 'python' : 'c-like', false);
  const lines = cleaned.split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (ext === '.py') {
      const cls = trimmed.match(/^class\s+([A-Za-z_]\w*)/);
      if (cls) { addSym(`class ${cls[1]}`); continue; }
      const fn = trimmed.match(/^(?:async\s+)?def\s+([A-Za-z_]\w*)/);
      if (fn && !fn[1].startsWith('_')) { addSym(`def ${fn[1]}`); continue; }
      const fromImp = trimmed.match(/^from\s+([\w.]+)\s+import\b/);
      if (fromImp) { addImp(fromImp[1]); continue; }
      const imp = trimmed.match(/^import\s+([\w.]+)/);
      if (imp) { addImp(imp[1]); continue; }
    } else if (ext === '.go') {
      const fn = trimmed.match(/^func\s+(?:\([^)]*\)\s+)?([A-Za-z_]\w*)/);
      if (fn) { addSym(`func ${fn[1]}`); continue; }
      const typ = trimmed.match(/^type\s+([A-Za-z_]\w*)\s+(?:struct|interface)\b/);
      if (typ) { addSym(`type ${typ[1]}`); continue; }
      const imp = trimmed.match(/^(?:import\s+)?"([^"]+)"/);
      if (imp) { addImp(imp[1]); continue; }
    } else if (ext === '.rs') {
      const fn = trimmed.match(/^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/);
      if (fn) { addSym(`fn ${fn[1]}`); continue; }
      const st = trimmed.match(/^(?:pub(?:\([^)]*\))?\s+)?(struct|enum|trait)\s+([A-Za-z_]\w*)/);
      if (st) { addSym(`${st[1]} ${st[2]}`); continue; }
      const useM = trimmed.match(/^use\s+([^;]+);/);
      if (useM) { addImp(useM[1]); continue; }
    }
  }

  return { symbols, imports, parser: 'structural-ast' };
}

/**
 * Extract exact symbols and imports for repo-map indexing.
 * Uses TypeScript's Compiler API AST when available, falling back to a lexical
 * comment/string-stripped structural AST parser (immune to comments & string literals).
 */
export function extractAstSymbolsAndImports(text: string, ext: string): AstExtractionResult {
  const lowerExt = String(ext || '').toLowerCase();
  if (JS_TS_EXTS.has(lowerExt)) {
    return extractJsTsWithTsCompiler(text, lowerExt) || extractJsTsStructural(text);
  }
  return extractOtherLanguages(text, lowerExt);
}
