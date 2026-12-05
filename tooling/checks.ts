import ts from 'typescript';
import { builtinModules } from 'node:module';
import { posix } from 'node:path';
import { createHash } from 'node:crypto';

export type Finding = { path: string; rule: string; detail: string };
export type Sources = Record<string, string>;

export function checkTrackedEnvironmentFiles(paths: readonly string[]): Finding[] {
  return paths
    .filter((path) => /(^|\/)\.env(?:\.|$)/.test(path) && !path.endsWith('.example'))
    .map((path) => ({
      path,
      rule: 'tracked-environment',
      detail: 'Runtime environment files must not be tracked.',
    }));
}

export function checkNotices(expected: Record<string, string>, contents: Sources): Finding[] {
  return Object.entries(expected).flatMap(([path, digest]) =>
    contents[path] !== undefined &&
    createHash('sha256').update(contents[path]).digest('hex') === digest
      ? []
      : [
          {
            path,
            rule: 'license-notice',
            detail: 'Required third-party notice is missing or changed.',
          },
        ],
  );
}

function imports(file: ts.SourceFile) {
  const result: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      const typesOnly =
        clause?.isTypeOnly ||
        (!clause?.name &&
          bindings &&
          ts.isNamedImports(bindings) &&
          bindings.elements.length > 0 &&
          bindings.elements.every((item) => item.isTypeOnly));
      if (!typesOnly && ts.isStringLiteral(node.moduleSpecifier))
        result.push(node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      !node.isTypeOnly &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const typesOnly =
        node.exportClause &&
        ts.isNamedExports(node.exportClause) &&
        node.exportClause.elements.length > 0 &&
        node.exportClause.elements.every((item) => item.isTypeOnly);
      if (!typesOnly) result.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      const arg = node.arguments[0];
      if (arg && ts.isStringLiteralLike(arg)) result.push(arg.text);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      !node.isTypeOnly &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression &&
      ts.isStringLiteral(node.moduleReference.expression)
    )
      result.push(node.moduleReference.expression.text);
    ts.forEachChild(node, visit);
  }
  visit(file);
  return result;
}

function localTarget(path: string, specifier: string, sources: Sources) {
  const workspace = /^@r2cloud\/([^/]+)(?:\/(.+))?$/.exec(specifier);
  const base = workspace
    ? `packages/${workspace[1]}/src/${workspace[2] ?? 'index'}`
    : specifier.startsWith('.')
      ? posix.normalize(posix.join(posix.dirname(path), specifier))
      : null;
  if (!base) return undefined;
  return [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`].find(
    (candidate) => Object.hasOwn(sources, candidate),
  );
}

const serverModules = new Set([
  ...builtinModules,
  ...builtinModules.map((name) => `node:${name}`),
  'bun',
  'pg',
  '@prisma/client',
  '@prisma/adapter-pg',
  '@vercel/sandbox',
  'express',
]);

export function checkSources(sources: Sources): Finding[] {
  const findings: Finding[] = [];
  const graph = new Map<string, string[]>();
  for (const [path, content] of Object.entries(sources)) {
    if (!/\.[cm]?[jt]sx?$/.test(path)) continue;
    const file = ts.createSourceFile(path, content, ts.ScriptTarget.Latest, true);
    const dependencies = imports(file);
    graph.set(path, dependencies);
    for (const specifier of dependencies) {
      const target = localTarget(path, specifier, sources);
      const layer = /^packages\/(contracts|database|adapters)\//.exec(path)?.[1];
      const allowed =
        layer === 'contracts'
          ? ['contracts']
          : layer === 'database'
            ? ['database', 'contracts']
            : ['adapters', 'contracts'];
      if (layer && target && !allowed.some((name) => target.startsWith(`packages/${name}/`)))
        findings.push({
          path,
          rule: 'dependency-direction',
          detail: `${layer} cannot depend on ${target}`,
        });
      if (specifier.startsWith('@r2cloud/') && !target)
        findings.push({ path, rule: 'workspace-import', detail: `Unresolved ${specifier}` });
    }
    if (!path.startsWith('apps/web/')) continue;
    function visit(node: ts.Node) {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const attrs = node.attributes.properties.filter(ts.isJsxAttribute);
        const tag = node.tagName.getText(file);
        function literal(name: string): string | boolean | number | undefined {
          const attr = attrs.find((item) => item.name.getText(file) === name);
          if (!attr) return undefined;
          if (!attr.initializer) return true;
          let value: ts.Node | undefined = attr.initializer;
          if (ts.isJsxExpression(value)) value = value.expression;
          if (!value) return undefined;
          if (ts.isStringLiteral(value)) return value.text;
          if (value.kind === ts.SyntaxKind.TrueKeyword) return true;
          if (value.kind === ts.SyntaxKind.FalseKeyword) return false;
          if (ts.isNumericLiteral(value)) return Number(value.text);
          if (
            ts.isPrefixUnaryExpression(value) &&
            value.operator === ts.SyntaxKind.MinusToken &&
            ts.isNumericLiteral(value.operand)
          )
            return -Number(value.operand.text);
          return undefined;
        }
        const tabIndex = literal('tabIndex');
        const has = (name: string) => attrs.some((attr) => attr.name.getText(file) === name);
        if (['div', 'span', 'section', 'article', 'p', 'li'].includes(tag) && has('onClick')) {
          if (!has('role'))
            findings.push({
              path,
              rule: 'interactive-semantics',
              detail:
                'Clickable generic content needs a native control or explicit widget semantics.',
            });
          else if (
            literal('role') === 'button' &&
            (!has('tabIndex') || (!has('onKeyDown') && !has('onKeyUp')))
          )
            findings.push({
              path,
              rule: 'keyboard-button',
              detail: 'A custom button requires focus participation and keyboard activation.',
            });
        }
        const nativeControl = ['button', 'input', 'select', 'textarea'].includes(tag);
        const disabled = nativeControl && literal('disabled') === true;
        const tabbable =
          tag === tag.toLowerCase() &&
          !disabled &&
          !(tag === 'input' && literal('type') === 'hidden') &&
          !(tabIndex !== undefined && Number(tabIndex) < 0) &&
          (nativeControl ||
            (tag === 'a' && attrs.some((attr) => attr.name.getText(file) === 'href')) ||
            (tabIndex !== undefined && Number(tabIndex) >= 0));
        if (
          tabbable &&
          ([true, 'true'].includes(literal('aria-hidden') as boolean | string) ||
            ['presentation', 'none'].includes(String(literal('role'))))
        )
          findings.push({
            path,
            rule: 'hidden-keyboard-control',
            detail: 'A keyboard control cannot explicitly hide its accessible semantics.',
          });
        if (tag === 'img' && !attrs.some((attr) => attr.name.getText(file) === 'alt'))
          findings.push({
            path,
            rule: 'image-alternative',
            detail: 'Images require an explicit alt attribute (empty for decorative images).',
          });
        for (const attr of attrs) {
          if (attr.name.getText(file) !== 'tabIndex' || !attr.initializer) continue;
          function positive(value: ts.Node): boolean {
            if (ts.isJsxExpression(value)) return !!value.expression && positive(value.expression);
            if (ts.isConditionalExpression(value))
              return positive(value.whenTrue) || positive(value.whenFalse);
            if (ts.isParenthesizedExpression(value)) return positive(value.expression);
            if (ts.isPrefixUnaryExpression(value))
              return value.operator === ts.SyntaxKind.PlusToken && positive(value.operand);
            return (
              (ts.isStringLiteral(value) || ts.isNumericLiteral(value)) && Number(value.text) > 0
            );
          }
          if (positive(attr.initializer))
            findings.push({
              path,
              rule: 'focus-order',
              detail: 'Positive tabIndex overrides document reading order.',
            });
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
  }
  for (const entry of graph.keys()) {
    if (!entry.startsWith('apps/web/')) continue;
    const visited = new Set<string>();
    function walk(path: string) {
      if (visited.has(path)) return;
      visited.add(path);
      for (const specifier of graph.get(path) ?? []) {
        const target = localTarget(path, specifier, sources);
        if (
          serverModules.has(specifier) ||
          (target && /^(apps\/api|packages\/(core|database|adapters))\//.test(target))
        )
          findings.push({
            path: entry,
            rule: 'browser-boundary',
            detail: `${path} imports server module ${specifier}`,
          });
        else if (target) walk(target);
      }
    }
    walk(entry);
  }
  return findings;
}

export function checkStyles(path: string, content: string): Finding[] {
  const css = content.replace(/\/\*[\s\S]*?\*\//g, '');
  const findings: Finding[] = [];
  for (const match of css.matchAll(
    /(?:^|[;{])\s*(font-variation-settings|font-feature-settings)\s*:\s*([^;}]+)/gi,
  )) {
    const alternatives =
      match[1]!.toLowerCase() === 'font-variation-settings'
        ? { wght: 'font-weight' }
        : { tnum: 'font-variant-numeric' };
    for (const [tag, property] of Object.entries(alternatives)) {
      if (new RegExp(`['"]${tag}['"]`).test(match[2]!))
        findings.push({
          path,
          rule: 'portable-font-properties',
          detail: `Use ${property} instead of the raw ${tag} font tag.`,
        });
    }
  }
  for (const match of css.matchAll(
    /(?:^|[;{])\s*(transition(?:-property)?|will-change)\s*:\s*([^;}]+)/g,
  )) {
    if (match[2]!.split(',').some((value) => /(?:^|\s)all(?:\s|$)/.test(value.trim())))
      findings.push({
        path,
        rule: match[1] === 'will-change' ? 'explicit-compositing-hint' : 'explicit-transitions',
        detail: `${match[1]} must list the properties that change.`,
      });
  }
  return findings;
}

export function checkColorTokenBoundary(tokenPath: string, sources: Sources): Finding[] {
  const tokens = (sources[tokenPath] ?? '').replace(/\/\*[\s\S]*?\*\//g, '');
  const primitives = new Set(
    Array.from(tokens.matchAll(/(--[\w-]+-\d+)\s*:\s*#[\da-f]{3,8}\s*;/gi), (match) => match[1]!),
  );
  return Object.entries(sources).flatMap(([path, content]) => {
    if (path === tokenPath || !path.startsWith('apps/web/') || !path.endsWith('.css')) return [];
    const css = content.replace(/\/\*[\s\S]*?\*\//g, '');
    return Array.from(css.matchAll(/var\(\s*(--[\w-]+)/g))
      .filter((match) => primitives.has(match[1]!))
      .map((match) => ({
        path,
        rule: 'semantic-color-token',
        detail: `Component CSS references primitive ${match[1]}; use a semantic color token.`,
      }));
  });
}

export function checkTokenContrast(path: string, content: string): Finding[] {
  const tokens = new Map(
    Array.from(content.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g), (match) => [
      match[1]!,
      match[2]!.trim(),
    ]),
  );
  function luminance(name: string, seen = new Set<string>()): number {
    if (seen.has(name)) throw new Error(`Cyclic token ${name}`);
    seen.add(name);
    const value = tokens.get(name);
    if (!value) throw new Error(`Missing token ${name}`);
    const alias = /^var\((--[\w-]+)\)$/.exec(value);
    if (alias) return luminance(alias[1]!, seen);
    if (!/^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(value))
      throw new Error(`Unsupported color ${name}: ${value}`);
    const hex =
      value.length === 4
        ? value
            .slice(1)
            .split('')
            .map((x) => x + x)
            .join('')
        : value.slice(1);
    return [0.2126, 0.7152, 0.0722].reduce((sum, weight, i) => {
      const channel = parseInt(hex.slice(i * 2, i * 2 + 2), 16) / 255;
      return (
        sum + weight * (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
      );
    }, 0);
  }
  const pairs: [string, string, number][] = [
    ['text', 'canvas', 4.5],
    ['text', 'surface', 4.5],
    ['text-secondary', 'surface', 4.5],
    ['text-secondary', 'surface-muted', 4.5],
    ['on-accent', 'accent', 4.5],
    ['on-accent', 'accent-hover', 4.5],
    ['accent', 'accent-soft', 4.5],
    ['todo-ink', 'todo', 4.5],
    ['ongoing-ink', 'ongoing', 4.5],
    ['completed-ink', 'completed', 4.5],
    ['danger-ink', 'danger', 4.5],
    ['focus', 'surface', 3],
    ['focus', 'canvas', 3],
  ];
  return pairs.flatMap(([foreground, background, minimum]) => {
    try {
      const a = luminance(`--color-${foreground}`),
        b = luminance(`--color-${background}`);
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      return ratio < minimum
        ? [
            {
              path,
              rule: 'token-contrast',
              detail: `${foreground}/${background}: ${ratio.toFixed(2)} < ${minimum}`,
            },
          ]
        : [];
    } catch (error) {
      return [{ path, rule: 'token-contrast', detail: String(error) }];
    }
  });
}
