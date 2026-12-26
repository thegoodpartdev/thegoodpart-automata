// Fails the build when the server bundle references a name nothing declares.
//
// Why this exists: Nitro's auto-imports are injected by unimport at build time.
// When it misses one, nothing complains — typecheck passes (the .nuxt type
// declarations make every auto-import look global) and the bundle builds — but
// the call site is left pointing at an unbound name, and the first request that
// reaches it throws `ReferenceError: X is not defined`. That is how #456 took
// down the dashboard, signup, logout and connection delete in production
// (unjs/unimport#602). In the bundle the miss is visible: rollup renames the real
// declaration to `X$1` to keep it from shadowing what it takes to be a global.
//
// So: parse every emitted module, walk its scopes, and report each identifier
// that no enclosing scope declares and that is not a runtime global. Static, no
// database, no boot — cheap enough to run on every image build.
//
// Usage: node scripts/check-free-refs.mjs [dir]   (default: .output/server)
// Exit 1 when anything is found.

import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { parse } from 'acorn'

// Names that are legitimately global at runtime. Everything on Node's globalThis,
// plus names bundled libraries only touch behind a `typeof` check for another
// runtime or the browser. Add here only after confirming the reference is guarded.
export const RUNTIME_GLOBALS = new Set([
  ...Object.getOwnPropertyNames(globalThis),
  'arguments', 'undefined', 'require', 'module', 'exports', '__dirname', '__filename',
  // set on globalThis by Nitro at startup
  '$fetch',
  // other runtimes and the browser, guarded in the libraries that mention them
  'Deno', 'Bun', 'self', 'window', 'document', 'Document', 'Element', 'HTMLElement', 'HTMLStyleElement',
  'SVGElement', 'MathMLElement', 'ShadowRoot', 'getComputedStyle', 'requestAnimationFrame',
  'IntersectionObserver', 'MutationObserver', 'matchMedia',
])

function patternNames(p, out = []) {
  if (!p) return out
  switch (p.type) {
    case 'Identifier': out.push(p.name); break
    case 'ObjectPattern':
      for (const q of p.properties) patternNames(q.type === 'RestElement' ? q.argument : q.value, out)
      break
    case 'ArrayPattern': for (const q of p.elements) patternNames(q, out); break
    case 'RestElement': patternNames(p.argument, out); break
    case 'AssignmentPattern': patternNames(p.left, out); break
  }
  return out
}

const isFunction = node => node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression'

/** `var` hoists to the enclosing function: collect through nested blocks, never into nested functions. */
function hoistVars(node, scope) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const child of node) hoistVars(child, scope)
    return
  }
  if (isFunction(node)) return
  if (node.type === 'VariableDeclaration' && node.kind === 'var') {
    for (const d of node.declarations) for (const n of patternNames(d.id)) scope.add(n)
  }
  for (const key in node) {
    if (key !== 'type' && node[key] && typeof node[key] === 'object') hoistVars(node[key], scope)
  }
}

/** Block-level declarations: let/const/class/function and imports, all visible across the whole block. */
function blockDecls(statements, scope) {
  for (const s of statements) {
    if (s.type === 'ImportDeclaration') {
      for (const sp of s.specifiers) scope.add(sp.local.name)
      continue
    }
    const d = s.type === 'ExportNamedDeclaration' || s.type === 'ExportDefaultDeclaration' ? s.declaration : s
    if (!d) continue
    if (d.type === 'VariableDeclaration' && d.kind !== 'var') {
      for (const x of d.declarations) for (const n of patternNames(x.id)) scope.add(n)
    }
    if ((d.type === 'FunctionDeclaration' || d.type === 'ClassDeclaration') && d.id) scope.add(d.id.name)
  }
}

/**
 * Every identifier in `source` (an ES module) that no scope declares and that is
 * not in `globals`, mapped to where it first appears (`line:column`).
 */
export function freeReferences(source, globals = RUNTIME_GLOBALS) {
  const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true })
  const free = new Map()
  const scopes = []
  const declared = name => globals.has(name) || scopes.some(s => s.has(name))
  const inScope = (scope, fn) => {
    scopes.push(scope)
    fn()
    scopes.pop()
  }

  function visit(node, parent) {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const child of node) visit(child, parent)
      return
    }
    switch (node.type) {
      case 'Program': {
        const scope = new Set()
        hoistVars(node.body, scope)
        blockDecls(node.body, scope)
        return inScope(scope, () => visit(node.body, node))
      }
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression': {
        const scope = new Set()
        if (node.type === 'FunctionExpression' && node.id) scope.add(node.id.name)
        for (const p of node.params) for (const n of patternNames(p)) scope.add(n)
        if (node.body.type === 'BlockStatement') {
          hoistVars(node.body.body, scope)
          blockDecls(node.body.body, scope)
        }
        return inScope(scope, () => {
          for (const p of node.params) visitPattern(p)
          visit(node.body.type === 'BlockStatement' ? node.body.body : node.body, node)
        })
      }
      case 'ClassDeclaration':
      case 'ClassExpression': {
        const scope = new Set(node.id ? [node.id.name] : [])
        return inScope(scope, () => {
          visit(node.superClass, node)
          visit(node.body, node)
        })
      }
      case 'BlockStatement':
      case 'StaticBlock': {
        const scope = new Set()
        blockDecls(node.body, scope)
        return inScope(scope, () => visit(node.body, node))
      }
      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement': {
        const scope = new Set()
        const head = node.init ?? node.left
        if (head?.type === 'VariableDeclaration' && head.kind !== 'var') {
          for (const d of head.declarations) for (const n of patternNames(d.id)) scope.add(n)
        }
        return inScope(scope, () => {
          for (const key of ['init', 'test', 'update', 'left', 'right', 'body']) visit(node[key], node)
        })
      }
      case 'SwitchStatement': {
        visit(node.discriminant, node)
        const scope = new Set()
        for (const c of node.cases) blockDecls(c.consequent, scope)
        return inScope(scope, () => visit(node.cases, node))
      }
      case 'CatchClause': {
        const scope = new Set(patternNames(node.param))
        return inScope(scope, () => {
          visitPattern(node.param)
          visit(node.body, node)
        })
      }
      case 'VariableDeclarator':
        visitPattern(node.id)
        return visit(node.init, node)
      case 'Identifier':
        if (!declared(node.name) && !free.has(node.name)) {
          free.set(node.name, `${node.loc.start.line}:${node.loc.start.column + 1}`)
        }
        return
      case 'MemberExpression':
        visit(node.object, node)
        if (node.computed) visit(node.property, node)
        return
      case 'Property':
      case 'PropertyDefinition':
      case 'MethodDefinition':
        if (node.computed) visit(node.key, node)
        if (node.type === 'Property' && node.shorthand && parent?.type === 'ObjectPattern') return
        return visit(node.value, node)
      case 'LabeledStatement':
        return visit(node.body, node)
      case 'BreakStatement':
      case 'ContinueStatement':
      case 'MetaProperty':
      case 'ImportDeclaration':
      case 'ExportAllDeclaration':
        return
      case 'ExportNamedDeclaration':
        if (node.source) return
        if (node.declaration) return visit(node.declaration, node)
        for (const sp of node.specifiers) visit(sp.local, sp)
        return
    }
    for (const key in node) {
      if (key !== 'type' && key !== 'loc' && node[key] && typeof node[key] === 'object') visit(node[key], node)
    }
  }

  // In a binding pattern the bound names are not references; defaults and computed keys are.
  function visitPattern(p) {
    if (!p) return
    switch (p.type) {
      case 'Identifier': return
      case 'ObjectPattern':
        for (const q of p.properties) {
          if (q.type === 'RestElement') visitPattern(q.argument)
          else {
            if (q.computed) visit(q.key, q)
            visitPattern(q.value)
          }
        }
        return
      case 'ArrayPattern': for (const q of p.elements) visitPattern(q); return
      case 'RestElement': return visitPattern(p.argument)
      case 'AssignmentPattern':
        visitPattern(p.left)
        return visit(p.right, p)
      default: return visit(p, null) // a member expression as a for-of target
    }
  }

  visit(ast, null)
  return free
}

async function main(dir) {
  const found = []
  let files = 0
  // Traced dependencies under node_modules are published packages, not our bundle.
  const modules = readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter(f => f.endsWith('.mjs') && !f.split(/[\\/]/).includes('node_modules'))
  for (const file of modules) {
    files++
    for (const [name, at] of freeReferences(readFileSync(join(dir, file), 'utf8'))) {
      found.push(`  ${relative(process.cwd(), join(dir, file))}:${at}  ${name}`)
    }
  }
  if (files === 0) {
    console.error(`check-free-refs: no .mjs files under ${dir} — build first`)
    process.exit(1)
  }
  if (found.length) {
    console.error(`check-free-refs: ${found.length} unbound name(s) in the server bundle:\n${found.join('\n')}`)
    console.error(
      '\nEach throws `ReferenceError: <name> is not defined` when reached at runtime. Usually an'
      + '\nauto-import unimport failed to inject (see nitro.imports in nuxt.config.ts); add an'
      + '\nexplicit import at the call site, or add the name to RUNTIME_GLOBALS only if it is a'
      + '\nreal global that the referencing code guards.',
    )
    process.exit(1)
  }
  console.log(`check-free-refs: ${files} modules, no unbound names`)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await main(process.argv[2] ?? '.output/server')
}
