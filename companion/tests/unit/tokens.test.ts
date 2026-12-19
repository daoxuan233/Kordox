import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'postcss'; // Vite already uses this parser for stylesheets.
import ts from 'typescript';
import { expect, it } from 'vitest';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
const TOKENS = 'styles/tokens.css';
const BINDINGS = 'ccp/bindings';
const sourcePath = (file: string): string => relative(SRC, file).split(sep).join('/');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = join(dir, entry.name);
    const path = sourcePath(file);
    if (path === TOKENS || path === BINDINGS) return [];
    if (entry.isDirectory()) return sourceFiles(file);
    return entry.isFile() && /\.(css|tsx?)$/.test(entry.name) ? [file] : [];
  });
}

const colorProbe = document.createElement('span').style;
const nonLiteralKeywords = new Set(['currentcolor', 'inherit', 'initial', 'unset', 'revert', 'revert-layer']);

function isNamedColor(word: string): boolean {
  if (nonLiteralKeywords.has(word.toLowerCase())) return false;
  colorProbe.color = '';
  colorProbe.color = word;
  return colorProbe.color !== '';
}

// Ignore comments, CSS strings, and URLs; match complete identifiers, not parts of token names.
function colorLiterals(value: string): string[] {
  const tokens = /\/\*[\s\S]*?\*\/|\burl\((?:\\.|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^)"'\\])*\)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(#[0-9a-f]{3,8}(?![\w-])|(?<![\w-])(?:rgba?|hsla?)\s*\()|([\w-]+)/gi;
  const hits: string[] = [];
  for (const [, literal, word] of value.matchAll(tokens)) {
    if (literal) hits.push(literal);
    else if (word && isNamedColor(word)) hits.push(word);
  }
  return hits;
}

function scan(file: string, text: string): string[] {
  const hits: string[] = [];
  const add = (line: number, value: string): void => {
    hits.push(...colorLiterals(value).map((literal) => `${file}:${line}: ${literal}`));
  };

  if (file.endsWith('.css')) {
    const css = parse(text, { from: file });
    css.walkDecls((decl) => add(decl.source?.start?.line ?? 1, decl.value));
    css.walkAtRules(/^(?:supports|media|container)$/i, (rule) => add(rule.source?.start?.line ?? 1, rule.params));
    return hits;
  }

  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true);
  const visit = (node: ts.Node): void => {
    if (ts.isTypeNode(node)) return;
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
      const parent = node.parent;
      const isKey = (ts.isPropertyAssignment(parent) || ts.isPropertySignature(parent)) && parent.name === node;
      if (!isKey) add(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hits;
}

it('defines the same custom properties in the light, system dark, and explicit dark themes', () => {
  const css = parse(readFileSync(join(SRC, TOKENS), 'utf8'));
  const customProperties = (selector: string, systemDark = false): Map<string, string> => {
    const props = new Map<string, string>();
    let found = 0;
    css.walkRules((rule) => {
      if (rule.selector !== selector) return;
      const parent = rule.parent;
      if (systemDark) {
        if (parent?.type !== 'atrule' || parent.name !== 'media' || parent.params !== '(prefers-color-scheme: dark)') return;
      } else if (parent?.type !== 'root') return;
      found += 1;
      for (const node of rule.nodes) {
        if (node.type === 'decl' && node.prop.startsWith('--')) props.set(node.prop, node.value);
      }
    });
    expect(found, selector).toBe(1);
    return props;
  };

  const light = customProperties(':root');
  const systemDark = customProperties(":root:not([data-theme='light'])", true);
  const explicitDark = customProperties(":root[data-theme='dark']");
  expect(light.has('--color-bg')).toBe(true);
  expect(light.has('--shadow-card')).toBe(true);
  expect(new Set(systemDark.keys())).toEqual(new Set(light.keys()));
  expect(explicitDark).toEqual(systemDark);
});

it('keeps color literals out of all source CSS, TS, and TSX outside the token file and generated bindings', () => {
  const files = sourceFiles(SRC).sort();
  expect(files.map(sourcePath)).toEqual(expect.arrayContaining(['styles/base.css', 'components/AppShell.tsx', 'main.tsx']));
  const hits = files.flatMap((file) => scan(sourcePath(file), readFileSync(file, 'utf8')));
  expect(hits).toEqual([]);
});

it('detects color values without confusing comments, type names, selectors, or variable references for colors', () => {
  expect(scan('sample.css', `
    /* color: black; */
    #abc, .red { fill: url(#abc); color: var(--color-blue); }
    .sample { color: #1234abcd; border: 1px solid rebeccapurple; }
    @supports (color: rgb(0, 0, 0)) {}
  `)).toEqual(['sample.css:4: #1234abcd', 'sample.css:4: rebeccapurple', 'sample.css:5: rgb(']);
  expect(scan('sample.tsx', [
    '// const sample = "#abc";',
    'type Red = "white";',
    'const fallback = "#abc";',
    'const pattern = /rgba?\\(/;',
    'const view = <div style={{ color: "RED", background: `var(--shade, hsla(${angle}, 0%, 0%, 0.5))` }} />;',
    'const css = `box-shadow: 0 0 1px ${offset} rgba(0, 0, 0, 0.2); color: hsl(0 0% 0%);`;',
  ].join('\n'))).toEqual([
    'sample.tsx:3: #abc', 'sample.tsx:5: RED', 'sample.tsx:5: hsla(', 'sample.tsx:6: rgba(', 'sample.tsx:6: hsl(',
  ]);
});
