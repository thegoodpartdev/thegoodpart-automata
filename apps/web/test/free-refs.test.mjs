// The build-output check behind `pnpm check:build` (scripts/check-free-refs.mjs).
// Two directions matter: a name nothing binds must be reported (that is the
// production failure it exists for), and nothing JavaScript actually binds may
// be — a false positive fails every image build.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { freeReferences } from '../scripts/check-free-refs.mjs'

const names = src => [...freeReferences(src).keys()].sort()

test('reports the shape #456 shipped: a call to a name no scope declares', () => {
  const bundle = `
    async function getTelegramStatus$1(instance) { return instance }
    export async function connectionState(instance) {
      switch (instance.kind) {
        case 'telegram':
          return await getTelegramStatus(instance, { freshCounts: true })
      }
    }
  `
  assert.deepEqual(names(bundle), ['getTelegramStatus'])
})

test('reports every unbound name once, with where it first appears', () => {
  const free = freeReferences('const a = 1\nfoo(a)\nfoo(bar)\n')
  assert.deepEqual([...free.keys()], ['foo', 'bar'])
  assert.equal(free.get('foo'), '2:1')
})

test('runtime globals are not reported', () => {
  assert.deepEqual(names('console.log(process.env.X, new URL("x"), JSON.stringify({}), $fetch, globalThis, undefined)'), [])
})

test('imports, hoisted functions and vars, classes', () => {
  const src = `
    import def, { a as b } from 'x'
    import * as ns from 'y'
    use(def, b, ns, later(), Klass, hoisted)
    function later() { return v }
    var v = 1
    class Klass {}
    if (true) { var hoisted = 2 }
  `
  assert.deepEqual(names(src).filter(n => n !== 'use'), [])
})

test('parameters, destructuring, defaults, rest', () => {
  const src = `
    const { a, b: { c }, ...rest } = obj0
    const [d, , [e] = [], ...more] = arr0
    function f(p, { q, r: [s] } = {}, t = p, ...u) { return p + q + s + t + u.length }
    const g = ({ x = a }, [y]) => x + y + c + d + e + rest + more
  `
  assert.deepEqual(names(src), ['arr0', 'obj0'])
})

test('block scopes, loops, catch, switch cases', () => {
  const src = `
    for (let i = 0; i < 3; i++) use(i)
    for (const k of list0) use(k)
    for (const key in obj0) use(key)
    try { risky0() } catch ({ message }) { use(message) }
    try {} catch (err) { use(err) }
    switch (x0) { case 1: { const inner = 1; use(inner) } case 2: const shared = 2; use(shared) }
    { const scoped = 1; use(scoped) }
  `
  assert.deepEqual(names(src).filter(n => n !== 'use'), ['list0', 'obj0', 'risky0', 'x0'])
})

test('block-scoped names do not leak out of their block', () => {
  assert.deepEqual(names('{ const inside = 1 }\nuse(inside)'), ['inside', 'use'])
  assert.deepEqual(names('for (let i = 0; i < 1; i++) {}\nuse(i)'), ['i', 'use'])
})

test('property keys, member names, labels, shorthand and methods are not references', () => {
  const src = `
    const value = 1
    const o = { key: value, value, [computed0]: 1, method() { return this.other }, get g() { return 1 } }
    o.notAVariable.alsoNot
    o?.optional
    outer: for (const z of o.list) { break outer }
    class C extends Base0 { field = value; static s = 1; #priv = 2; m() { return this.#priv + super.m() } }
  `
  assert.deepEqual(names(src), ['Base0', 'computed0'])
})

test('named function and class expressions bind their own name inside', () => {
  assert.deepEqual(names('const f = function self(n) { return n ? self(n - 1) : 0 }\nconst K = class Me { m() { return Me } }'), [])
})

test('exports: local specifiers resolve, re-exports name nothing here', () => {
  // (exporting an undeclared local is a parse error in acorn, so it never gets this far)
  assert.deepEqual(names('const a = 1\nexport { a, a as b }\nexport { c } from "x"\nexport * from "y"'), [])
})

test('import.meta and dynamic import are fine', () => {
  assert.deepEqual(names('const u = import.meta.url\nconst m = await import(u)'), [])
})
