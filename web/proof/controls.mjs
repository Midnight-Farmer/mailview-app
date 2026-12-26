// node web/proof/controls.mjs [--json file] [--table file]
// Lists every control from the code: one entry per thing a person can press, type or drag.
// buttons.mjs presses them and marks an entry only when its own code ran.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { parseArgs } from 'node:util'

const root = path.resolve(import.meta.dirname, '../..')
const ts = createRequire(path.join(root, 'web/package.json'))('typescript')
const K = ts.SyntaxKind

// Events that the browser or the app fires. No person causes them.
const PASSIVE = new Set(['load', 'error', 'resize', 'visibilitychange', 'pageshow', 'online', 'offline', 'message',
  'scroll', 'selectionchange', 'DOMContentLoaded', 'composer-ready', 'animationend', 'transitionend', 'popstate'])
const JSX_EVENTS = { onClick: ['click'], onInput: ['input'], onChange: ['input', 'change'], onKeyDown: ['keydown'], onFocus: ['focusin'],
  onBlur: ['focusout'], onMouseDown: ['mousedown'], onPointerDown: ['pointerdown'], onPointerMove: ['pointermove'], onSubmit: ['submit'],
  onDrop: ['drop'], onDragOver: ['dragover'], onPaste: ['paste'], onCancel: ['cancel'] }
// Tables that become one control for each row. The press must hit that row's element or key, and
// `effect` must become true: a selector, or `!` and a selector that must be gone.
const TABLES = [
  ['ui/shell.js', 'views', k => ({ selector: `[data-view="${k}"]`, effect: `[data-view="${k}"][aria-current="true"]` })],
  ['ui/settings.js', 'sections', k => ({ selector: `[data-section="${k}"]`, effect: `[data-section="${k}"][aria-current]` })],
  ['ui/state.js', 'ACCENTS', k => ({ selector: `[data-accent="${k}"]`, effect: `[data-accent="${k}"][aria-pressed="true"]` })],
  ['ui/state.js', 'SURFACES.night', k => ({ selector: `[data-bg="${k}"]`, effect: `[data-bg="${k}"][aria-pressed="true"]` })],
  ['ui/state.js', 'SURFACES.light', k => ({ selector: `[data-bg="${k}"]`, effect: `[data-bg="${k}"][aria-pressed="true"]` })],
  ['ui/cal.js', 'VIEWS', k => ({ selector: `#cvViews [data-v="${k}"]`, effect: `#cvViews [data-v="${k}"][aria-pressed="true"]` })],
  ['ui/keys.js', 'GO_VIEW', (k, v) => ({ key: k, after: 'g', effect: `[data-view="${v}"][aria-current="true"]` })],
  ['ui/keys.js', 'GO_MODE', (k, v) => ({ key: k, after: 'g', effect: `[data-mode="${v}"][aria-current="true"]` })],
]
// Handlers that only pass on what they were given. `skip`: where the control is listed instead.
// `selector` and `effect`: the control itself. Any other handler that this file cannot follow is an error.
const PASSED = {
  'ui/actions.js run: retry': { skip: 'each call of plainError with a function' },
  'ui/commands.js run': { skip: 'each row of the command tables' },
  'web/src/composer.tsx onInput': { skip: 'each <Field>' },
  'web/src/grammar-popover.tsx run': { skip: 'each run: of choices()' },
  'ui/welcome.js finish': { selector: '#welcomeInbox', effect: '!#welcome' },
  'web/src/palette.tsx close': { selector: '#paletteRoot [data-key="Esc"]', effect: '!#mv-react >>> #paletteRoot' },
}
// Markup whose handler is on the box around it: what must change.
const EFFECTS = { '[data-src]': '!#chatGroups' }
const passed = new Set()
function pass(node, value) {
  const f = fileOf(node), name = `${f.file} ${value.getText()}`, to = PASSED[name]
  if (!to) throw Error(`${f.file}:${at(f, node.getStart())}: cannot follow this handler: ${value.getText().slice(0, 80)}`)
  passed.add(name)
  if (to.selector) entries.push({ file: f.file, line: at(f, node.getStart()), events: ['click'], name: `${to.selector} click`, selector: to.selector, effect: to.effect })
}

const files = {}
function parse(file) {
  const text = readFileSync(path.join(root, file), 'utf8')
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS
  return files[file] = { file, text, ast: ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind) }
}
const at = (f, pos) => f.ast.getLineAndCharacterOfPosition(pos).line + 1
const each = (node, fn) => { fn(node); node.forEachChild(n => each(n, fn)) }
const isFn = n => n && (ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n))
const bare = n => { while (n && (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) || ts.isAwaitExpression(n) || ts.isVoidExpression(n))) n = n.expression; return n }
const fileOf = n => files[n.getSourceFile().fileName]

// The declaration of a name: enclosing scopes first, then the import it came from.
function declaration(id) {
  const name = id.text
  for (let scope = id.parent; scope; scope = scope.parent) {
    if (isFn(scope)) for (const p of scope.parameters) {
      let hit = false
      each(p.name, n => { if (ts.isIdentifier(n) && n.text === name) hit = true })
      if (hit) return p
    }
    if (ts.isForOfStatement(scope) && ts.isVariableDeclarationList(scope.initializer)) {
      const d = scope.initializer.declarations[0]
      if (ts.isIdentifier(d.name) && d.name.text === name) return { loop: scope }
      if (ts.isArrayBindingPattern(d.name)) {
        const index = d.name.elements.findIndex(e => e.name?.text === name)
        if (index >= 0) return { loop: scope, index }
      }
    }
    for (const s of scope.statements || []) {
      if (ts.isFunctionDeclaration(s) && s.name?.text === name) return s
      if (ts.isVariableStatement(s)) for (const d of s.declarationList.declarations) if (ts.isIdentifier(d.name) && d.name.text === name) return d
      if (ts.isImportDeclaration(s)) for (const e of s.importClause?.namedBindings?.elements || []) {
        if (e.name.text === name) return exported(id, s.moduleSpecifier.text, (e.propertyName || e.name).text)
      }
    }
  }
}
function exported(from, spec, name) {
  const base = path.join(path.dirname(from.getSourceFile().fileName), spec)
  const f = files[base] || files[base + '.ts'] || files[base + '.tsx']
  for (const s of f?.ast.statements || []) {
    if (ts.isFunctionDeclaration(s) && s.name?.text === name) return s
    if (ts.isVariableStatement(s)) for (const d of s.declarationList.declarations) if (ts.isIdentifier(d.name) && d.name.text === name) return d
  }
}
// One name can stand for more than one function: a choice, or what another function returns.
function resolveFns(n) {
  n = bare(n)
  if (!n) return []
  if (ts.isConditionalExpression(n)) {
    const both = [n.whenTrue, n.whenFalse].map(resolveFns)
    return both.every(b => b.length) ? both.flat() : [] // Half an answer is none.
  }
  const fn = resolveFn(n)
  if (fn) return [fn]
  if (ts.isIdentifier(n)) { const d = declaration(n)
    if (d?.initializer) return resolveFns(d.initializer)
    // `let start;` gets its function later.
    const out = []
    if (d && ts.isVariableDeclaration(d)) each(d.getSourceFile(), x => { if (ts.isBinaryExpression(x) && x.operatorToken.kind === K.EqualsToken && ts.isIdentifier(x.left) && x.left.text === n.text && declaration(x.left) === d) out.push(...resolveFns(x.right)) })
    // A parameter: what the callers give.
    if (d && ts.isParameter(d) && d.parent.name) for (const f of Object.values(files)) each(f.ast, x => {
      if (ts.isCallExpression(x) && ts.isIdentifier(x.expression) && x.expression.text === d.parent.name.text && resolveFn(x.expression) === d.parent) out.push(...resolveFns(x.arguments[d.parent.parameters.indexOf(d)]))
    })
    return out
  }
  // `made.run`, where made = make(…) and make returns { run() … }.
  if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression)) {
    let made = declaration(n.expression)?.initializer
    while (made && !ts.isCallExpression(bare(made))) made = ts.isBinaryExpression(bare(made)) ? bare(made).right : null
    const maker = made && resolveFn(bare(made).expression), out = []
    if (maker) each(maker.body, x => { if ((ts.isMethodDeclaration(x) || ts.isPropertyAssignment(x)) && x.name.getText() === n.name.text) out.push(ts.isMethodDeclaration(x) ? x : resolveFn(x.initializer)) })
    return out.filter(Boolean)
  }
  return []
}
function resolveFn(n) {
  n = bare(n)
  if (isFn(n)) return n
  if (n && ts.isIdentifier(n)) {
    const d = declaration(n)
    if (d?.body) return d
    if (d?.initializer) return resolveFn(d.initializer)
  }
  if (n && ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression)) { // Cal.calKey
    for (const s of n.getSourceFile().statements) {
      if (ts.isImportDeclaration(s) && s.importClause?.namedBindings?.name?.text === n.expression.text) return resolveFn(exported(n, s.moduleSpecifier.text, n.name.text))
    }
  }
}
// Selectors that a receiver can stand for: $('#x'), a const of it, or a loop over a list of them.
function selectors(n, index) {
  n = bare(n)
  if (!n) return []
  if (ts.isStringLiteralLike(n)) return [n.text]
  if (ts.isConditionalExpression(n)) return [...selectors(n.whenTrue, index), ...selectors(n.whenFalse, index)]
  if (ts.isBinaryExpression(n) && n.operatorToken.kind === K.PlusToken) {
    const left = selectors(n.left), right = selectors(n.right, index)
    return left.flatMap(a => right.map(b => a + b))
  }
  if (ts.isArrayLiteralExpression(n)) return index == null ? n.elements.flatMap(e => selectors(e)) : selectors(n.elements[index])
  if (ts.isCallExpression(n)) {
    const name = n.expression.name?.text || n.expression.text
    if (['$', 'querySelector', 'querySelectorAll'].includes(name)) {
      const own = selectors(n.arguments[0], index), base = name === '$' ? [] : selectors(n.expression.expression)
      return base.length ? base.flatMap(b => own.map(s => `${b} ${s}`)) : own
    }
    if (name === 'getElementById') return selectors(n.arguments[0], index).map(s => '#' + s)
    return []
  }
  if (ts.isIdentifier(n)) {
    const d = declaration(n)
    if (d?.loop) {
      const list = bare(d.loop.expression)
      return ts.isArrayLiteralExpression(list) ? list.elements.flatMap(e => selectors(e, d.index)) : selectors(list)
    }
    if (d?.initializer) return selectors(d.initializer)
    // list.forEach(b => b.onclick = …)
    const each = d && ts.isParameter(d) && d.parent.parent
    if (each && ts.isCallExpression(each) && each.expression.name?.text === 'forEach') return selectors(each.expression.expression)
  }
  return []
}

const entries = []
// Selectors in the text of a condition, after its short names are written out.
const selText = text => [...[...text.matchAll(/\.(?:closest|matches)\((['"`])(.*?)\1\)/g)].map(m => m[2]), ...[...text.matchAll(/hasAttribute\((['"`])(.*?)\1\)/g)].map(m => `[${m[2]}]`), ...[...text.matchAll(/dataset\.(\w+)/g)].map(m => `[data-${dash(m[1])}]`)].filter(s => !s.includes('$'))
const label = s => s.replace(/\s+/g, ' ').trim().slice(0, 90)
function add(node, probe, events, name, extra = {}) {
  const f = fileOf(node)
  probe = bare(probe) || probe
  if (isFn(probe)) probe = bodyProbe(probe)
  if (ts.isBlock(probe) && probe.statements.length) probe = probe.statements[0]
  const p = fileOf(probe)
  const entry = { file: f.file, line: at(f, node.getStart()), events, name: label(name), probe: { file: p.file, start: probe.getStart(), end: probe.end }, ...extra }
  const same = e => e.probe?.file === p.file && e.probe.start === entry.probe.start && e.events.join() === events.join() && e.selector === entry.selector && e.key === entry.key && String(e.texts) === String(entry.texts)
  if (!entries.some(same)) entries.push(entry)
}
// The statement that keeps the handler's promise: the last one that the guards
// can still stop, but not one that waits for an answer first.
function bodyProbe(fn) {
  if (!fn.body || !ts.isBlock(fn.body)) return fn.body
  const waits = s => { let hit = false; each(s, n => { if (ts.isAwaitExpression(n)) hit = true }); return hit }
  const wait = fn.body.statements.findIndex(waits)
  // A loop that returns what it finds often ends the function: what follows is the case of nothing found.
  const finds = fn.body.statements.findIndex(s => { let hit = false; if (ts.isIterationStatement(s, false)) each(s, n => { if (ts.isReturnStatement(n)) hit = true }); return hit })
  const end = Math.min(...[wait, finds].map(i => i < 0 ? Infinity : i + 1))
  const now = fn.body.statements.slice(0, end)
  const real = now.filter(s => !ts.isIfStatement(s) && !ts.isFunctionDeclaration(s) && !ts.isSwitchStatement(s) && !ts.isReturnStatement(s))
  return real.at(-1) || now.at(-1) || fn.body
}

const TAINT = /\.(target|currentTarget|closest|dataset|key|id|matches|hasAttribute|metaKey|ctrlKey|shiftKey|altKey|composedPath|parentElement|button|relatedTarget|dataTransfer|clipboardData|touches|deltaY|code|type|checked)\b|\brealTarget\(/
const mentions = (n, names) => {
  let hit = false
  each(n, x => {
    if (ts.isIdentifier(x) && names.has(x.text) && !(ts.isPropertyAccessExpression(x.parent) && x.parent.name === x) && !(ts.isPropertyAssignment(x.parent) && x.parent.name === x)) hit = true
  })
  return hit
}
const trivial = n => {
  if (ts.isBlock(n)) return n.statements.every(trivial)
  if (ts.isReturnStatement(n)) return !n.expression || [K.FalseKeyword, K.TrueKeyword, K.NullKeyword].includes(n.expression.kind) || ts.isIdentifier(n.expression)
  if (n.kind === K.ContinueStatement || n.kind === K.BreakStatement) return true
  const x = bare(ts.isExpressionStatement(n) ? n.expression : n)
  return ts.isCallExpression(x) && ['preventDefault', 'stopPropagation'].includes(x.expression.name?.text)
}
// Element selectors and keys that a condition names.
function names(test, event) {
  const keys = [], sel = []
  each(test, n => {
    if (ts.isBinaryExpression(n) && [K.EqualsEqualsEqualsToken, K.EqualsEqualsToken].includes(n.operatorToken.kind)) {
      const [a, b] = ts.isStringLiteralLike(n.right) ? [n.left, n.right] : [n.right, n.left]
      if (!ts.isStringLiteralLike(b)) return
      const t = a.getText()
      if (/\.id$|^id$/.test(t)) sel.push('#' + b.text)
      else if (/dataset\.(\w+)$/.test(t)) sel.push(`[data-${dash(t.match(/(\w+)$/)[1])}="${b.text}"]`)
      else if (event.startsWith('key') && /(\.key|^k|^key)(\.toLowerCase\(\))?$/.test(t)) keys.push(b.text)
    }
    if (ts.isCallExpression(n)) {
      const f = n.expression.name?.text, arg = n.arguments[0]
      if (['closest', 'matches'].includes(f) && arg && ts.isStringLiteralLike(arg)) sel.push(arg.text)
      if (f === 'hasAttribute' && arg && ts.isStringLiteralLike(arg)) sel.push(`[${arg.text}]`)
      if (f === 'includes' && event.startsWith('key') && ts.isArrayLiteralExpression(n.expression.expression)) keys.push(...selectors(n.expression.expression))
    }
    if (ts.isPropertyAccessExpression(n) && n.expression.name?.text === 'dataset') sel.push(`[data-${dash(n.name.text)}]`)
  })
  return { keys: [...new Set(keys)], sel: [...new Set(sel)] }
}
const dash = s => s.replace(/[A-Z]/g, c => '-' + c.toLowerCase())

// The branches of a delegated handler: each one that depends on the event is a control.
const scanned = new Set()
function scan(fn, tainted, events, where, depth = 0) {
  const id = `${fileOf(fn).file}:${fn.pos}:${events.join()}:${where}`
  if (scanned.has(id) || depth > 4 || !fn.body) return
  scanned.add(id)
  const names0 = new Set(tainted), aliases = {}
  const branch = (test, then, other = '') => {
    if (!mentions(test, names0) || trivial(then)) return
    let expanded = test.getText()
    for (const [name, text] of Object.entries(aliases)) expanded = expanded.replace(new RegExp(`(?<![.\\w])${name}\\b`, 'g'), text)
    if (!TAINT.test(expanded)) return
    const { keys, sel: named } = names(test, events[0]), sel = [...new Set([...named, ...selText(expanded)])]
    const title = `${where} ${other}${test.getText()}`
    if (!other && keys.length > 1) for (const key of keys) add(then, then, events, `${where} key ${key}`, { key, selectors: sel })
    else add(then, then, events, title, { selectors: sel, ...(!other && keys.length === 1 ? { key: keys[0] } : {}) })
  }
  const visit = n => {
    if (n !== fn && isFn(n)) return
    if (ts.isVariableDeclaration(n) && n.initializer && mentions(n.initializer, names0) && TAINT.test(n.initializer.getText().replace(/^(\w+)$/, '$1.dataset'))) {
      each(n.name, x => { if (ts.isIdentifier(x)) { names0.add(x.text); aliases[x.text] = ts.isIdentifier(n.name) ? n.initializer.getText().replace(/\$/g, '$$$$') : `b.dataset.${x.text}` } })
    }
    if (ts.isIfStatement(n)) {
      branch(n.expression, n.thenStatement)
      if (n.elseStatement && !ts.isIfStatement(n.elseStatement)) branch(n.expression, n.elseStatement, 'not ')
    } else if (ts.isConditionalExpression(n) && [n.whenTrue, n.whenFalse].every(x => ts.isCallExpression(bare(x)) && resolveFn(bare(x).expression))) {
      branch(n.condition, n.whenTrue); branch(n.condition, n.whenFalse, 'not ')
    } else if (ts.isBinaryExpression(n) && n.operatorToken.kind === K.AmpersandAmpersandToken && ts.isExpressionStatement(n.parent)) branch(n.left, n.right)
    else if (ts.isSwitchStatement(n) && mentions(n.expression, names0)) {
      let wait = []
      const byId = /\.id$|^id$/.test(n.expression.getText())
      for (const c of n.caseBlock.clauses) {
        if (c.expression) wait.push(c.expression.text)
        if (!c.statements.length) continue
        for (const v of wait) add(c, c.statements[0], events, `${where} ${byId ? '#' : ''}${v}`, byId ? { selector: '#' + v, selectors: ['#' + v] } : events[0].startsWith('key') ? { key: v } : { selectors: [] })
        wait = []
      }
    } else if (ts.isObjectLiteralExpression(n) && events[0] === 'keydown' && n.properties.length > 2) {
      const list = n.properties.map(p => [p, ts.isPropertyAssignment(p) ? resolveFn(p.initializer) : null])
      if (list.every(([, f]) => f)) for (const [p, f] of list) add(p, f, events, `${where} key ${p.name.text}`, { key: p.name.text })
    } else if (ts.isCallExpression(n)) {
      const target = resolveFn(n.expression)
      if (target) n.arguments.forEach((a, i) => {
        const x = bare(a), direct = ts.isIdentifier(x) && names0.has(x.text)
        if (!direct && !(ts.isPropertyAccessExpression(x) && /^(target|currentTarget|key)$/.test(x.name.text) && mentions(x, names0))) return
        const p = target.parameters[i]
        if (p) { const set = new Set(); each(p.name, y => { if (ts.isIdentifier(y)) set.add(y.text) }); scan(target, set, events, where, depth + 1) }
      })
    }
    n.forEachChild(visit)
  }
  visit(fn.body)
}
function register(node, receiver, events, value, extra = {}) {
  events = events.filter(e => !PASSIVE.has(e))
  if (!events.length || value.kind === K.NullKeyword) return
  if (receiver && /^(narrow|wide|sysDark|media|coarse|matchMedia|visualViewport|window\.visualViewport|net|listener)\b/.test(receiver.getText())) return
  const fns = resolveFns(value)
  if (!fns.length) return pass(node, value)
  for (const fn of fns) registerFn(node, receiver, events, fn, extra)
}
function registerFn(node, receiver, events, fn, extra) {
  const list = receiver ? selectors(receiver) : []
  const where = extra.name || (list.length ? '' : receiver ? receiver.getText() : 'window')
  const before = entries.length
  const params = new Set()
  for (const p of fn.parameters) each(p.name, x => { if (ts.isIdentifier(x)) params.add(x.text) })
  if (params.size) scan(fn, params, events, `${list[0] || where} ${events[0]}`)
  // `const b = e.target.closest('[data-x]'); if (!b) return;`: the rest belongs to [data-x].
  const lines = ts.isBlock(fn.body) ? fn.body.statements.map(s => s.getText()) : []
  const guards = lines.flatMap(s => { const name = s.match(/^const (\w+) = [\w.]+\.closest\(/)?.[1]; return name && lines.some(l => l.startsWith(`if (!${name}) return`)) ? selText(s) : [] })
  const tail = !ts.isBlock(fn.body) || !fn.body.statements.length || fn.body.statements.some(s => ts.isExpressionStatement(s) && !trivial(s) && !(ts.isBinaryExpression(s.expression) && s.expression.operatorToken.kind === K.AmpersandAmpersandToken))
  if (entries.length > before && !tail) return
  for (const selector of list.length ? list : [undefined]) add(node, fn, events, `${selector || where} ${events.join('/')}`, { ...extra, ...(guards.length ? { guards } : {}), name: label(`${selector || where} ${events.join('/')}`), selector: selector || extra.selector })
}

const markup = []
function tags(f, text, offset) {
  // The values of a segmented choice repeat between settings: name the setting too.
  const group = i => [...text.slice(0, i).matchAll(/class="seg"[^>]*?(data-(?:pref|conf|sort)="[^"]+")/g)].at(-1)?.[1]
  for (const m of text.matchAll(/<(button|input|select|textarea|summary|a)\b([^>]*)>/g)) {
    const attrs = {}
    for (const a of m[2].matchAll(/([\w-]+)(?:="([^"]*)")?/g)) attrs[a[1]] ??= a[2] ?? ''
    if (attrs.type === 'hidden' || (m[1] === 'a' && !('href' in attrs))) continue
    markup.push({ file: f.file, line: at(f, offset + m.index), tag: m[1], attrs, group: 'data-v' in attrs && group(m.index) })
  }
}

function walk(f) {
  each(f.ast, n => {
    if (ts.isCallExpression(n)) {
      const name = n.expression.name?.text || n.expression.text
      if (name === 'addEventListener' && n.arguments.length > 1) {
        const type = n.arguments[0], events = ts.isStringLiteralLike(type) ? [type.text] : selectors(type)
        const receiver = n.expression.expression
        for (const e of events) register(n, receiver, [e], n.arguments[1])
      }
      // Helpers that take the element and what a gesture on it does.
      if (['dragSheet', 'touchList'].includes(name) && resolveFn(n.arguments[1])) {
        for (const selector of selectors(n.arguments[0])) add(n, resolveFn(n.arguments[1]), ['touchend'], `${selector} ${name === 'dragSheet' ? 'drag down to close' : 'pull to refresh'}`, { selector, phone: true })
      }
      if (name === 'push' && n.expression.expression?.getText() === 'layers' && isFn(n.arguments[0])) add(n, n.arguments[0], ['popstate'], `Back: ${n.arguments[0].body.getText()}`, { phone: true })
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === K.EqualsToken && ts.isPropertyAccessExpression(n.left) && /^on[a-z]+$/.test(n.left.name.text)) {
      let value = n.right
      while (ts.isBinaryExpression(value) && value.operatorToken.kind === K.EqualsToken) value = value.right
      if (!/^(online|offline)$/.test(n.left.name.text.slice(2))) register(n, n.left.expression, [n.left.name.text.slice(2)], value)
    }
    if (ts.isJsxAttribute(n) && JSX_EVENTS[n.name.text] && n.initializer?.expression) {
      const tag = n.parent.parent, get = k => n.parent.properties.find(p => p.name?.text === k)?.initializer
      const literal = k => { const v = get(k); return v?.text ?? (v?.expression && ts.isStringLiteralLike(v.expression) ? v.expression.text : '') }
      const id = literal('id'), text = literal('aria-label') || literal('label') || literal('title')
      const tagName = tag.tagName.getText()
      if (/^[a-z]/.test(tagName) || ['IconButton', 'Field'].includes(tagName)) {
        register(n, null, JSX_EVENTS[n.name.text], n.initializer.expression, { name: `${id ? '#' + id : text || tagName}`, ...(id ? { selector: '#' + id } : {}) })
      }
    }
    // A menu row, a toast action or a palette command.
    if ((ts.isPropertyAssignment(n) || ts.isMethodDeclaration(n) || ts.isShorthandPropertyAssignment(n)) && n.name.getText() === 'run') {
      const fn = ts.isMethodDeclaration(n) ? n : resolveFn(ts.isPropertyAssignment(n) ? n.initializer : n.name)
      const prop = n.parent.properties.find(p => p.name?.getText() === 'label')?.initializer
      const texts = prop ? [...new Set(literals(prop))] : []
      if (!fn) pass(n, n)
      else add(n, fn, ['click', 'keydown'], `${prop ? prop.getText() : 'action'} (menu or toast)`, texts.length && !isFn(n.initializer) && !ts.isMethodDeclaration(n) ? { texts } : {})
    }
    // plainError(error, what, again): the message has a Retry button that runs `again`.
    if (ts.isCallExpression(n) && n.expression.text === 'plainError' && n.arguments[2]) {
      const what = bare(n.arguments[1]), named = ts.isIdentifier(what) ? declaration(what)?.initializer : what
      const again = bare(n.arguments[2]), fns = resolveFns(again), made = ts.isObjectLiteralExpression(again) || ts.isBinaryExpression(again) // { label, run } is listed by its run.
      if (!fns.length && !made) pass(n, again)
      for (const fn of fns) add(n, fn, ['click'], `Retry: ${what.getText()}`, { selector: '#toast button', texts: ['Retry'], within: literals(named) })
    }
    if (f.file === 'ui/commands.js' && ts.isArrayLiteralExpression(n) && n.elements.length > 3 && resolveFn(n.elements[3])) {
      const texts = literals(n.elements[0])
      add(n, resolveFn(n.elements[3]), ['click', 'keydown'], `palette: ${n.elements[0].getText()}`, { selector: '#mv-commands [role="option"]', ...(ts.isIdentifier(n.elements[3]) ? { texts } : {}) })
    }
    if (ts.isTemplateExpression(n)) {
      let text = n.head.text
      for (const s of n.templateSpans) text += '\u0001' + s.literal.text
      if (/<(button|input|select|textarea|summary|a)\b/.test(text)) tags(f, text, n.getStart())
    } else if (ts.isNoSubstitutionTemplateLiteral(n) || (ts.isStringLiteral(n) && n.text.includes('<'))) tags(f, n.text, n.getStart())
  })
}
const literals = n => { const out = []; each(n, x => { if (ts.isStringLiteralLike(x) && !(ts.isBinaryExpression(x.parent) && x.parent.operatorToken.kind !== K.PlusToken)) out.push(x.text) }); return out }

function table(f, name) {
  const [first, second] = name.split('.')
  let list
  each(f.ast, n => { if (ts.isVariableDeclaration(n) && n.name.text === first) list = bare(n.initializer) })
  if (second) list = bare(list.properties.find(p => p.name.text === second).initializer)
  if (!list) throw Error(`${f.file}: no table ${name}`)
  return ts.isObjectLiteralExpression(list) ? list.properties.map(p => [p.name.text, p])
    : list.elements.map(e => [ts.isArrayLiteralExpression(e) ? e.elements[0].text : e.text, e])
}

export function listControls() {
  entries.length = markup.length = 0; scanned.clear(); passed.clear()
  const ui = readdirSync(path.join(root, 'ui')).filter(f => f.endsWith('.js') && f !== 'sw.js').map(f => 'ui/' + f)
  const react = readdirSync(path.join(root, 'web/src')).filter(f => /\.tsx?$/.test(f) && !/\.(test|d)\./.test(f)).map(f => 'web/src/' + f)
  for (const f of [...ui, ...react]) parse(f)
  for (const f of Object.values(files)) walk(f)
  for (const name of Object.keys(PASSED)) if (!passed.has(name)) throw Error(`PASSED names a handler that is gone: ${name}`)
  for (const [file, name, make] of TABLES) for (const [k, node] of table(files[file], name)) {
    const extra = make(k, node.initializer?.text)
    entries.push({ file, line: at(files[file], node.getStart()), events: [extra.key ? 'keydown' : 'click'], name: `${name}: ${k}`, ...extra })
  }
  for (const name of ['index.html', 'setup.html', 'pair.html']) {
    const text = readFileSync(path.join(root, 'ui', name), 'utf8')
    const f = { file: 'ui/' + name, ast: ts.createSourceFile(name, text, ts.ScriptTarget.Latest) }
    tags(f, text.replace(/<!--[\s\S]*?-->/g, s => ' '.repeat(s.length)), 0)
  }
  // Markup that a handler above already names is the same control. What is left is either
  // one value of a group, a field that a form reads, or a button that does nothing.
  const named = entries.flatMap(e => [e.selector, ...(e.selectors || [])]).filter(Boolean).join(' ')
  const seen = new Set()
  for (const m of markup) {
    const data = Object.keys(m.attrs).filter(k => k.startsWith('data-') && !/^data-(tip|key|label|i|title)/.test(k))
    const id = m.attrs.id && !m.attrs.id.includes('\u0001') ? '#' + m.attrs.id : ''
    const fixed = data.find(k => m.attrs[k] && !m.attrs[k].includes('\u0001'))
    const classes = (m.attrs.class || '').replace(/\S*\u0001\S*/g, '').split(/\s+/).filter(c => c && !['btn', 'icon-btn', 'field', 'quiet', 'primary', 'menu-item'].includes(c))
    // Without an id, a data attribute or a class of its own, the handler beside it is the entry.
    if (!id && !data.length && !classes.length && m.tag !== 'summary' && !m.file.endsWith('.html')) continue
    const selector = (m.group ? `[${m.group}] ` : '') + (id || (fixed ? `[${fixed}="${m.attrs[fixed]}"]` : data[0] ? `[${data[0]}]` : m.tag + classes.map(c => '.' + c).join('')))
    if (seen.has(selector)) continue
    seen.add(selector)
    const has = s => new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\w-])').test(named)
    if (has(selector) || (!id && !fixed && data.some(k => named.includes(`[${k}`)))) continue
    const field = m.tag === 'textarea' || m.tag === 'select' || (m.tag === 'input' && !['checkbox', 'radio', 'file', 'color', 'submit'].includes(m.attrs.type))
    entries.push({ file: m.file, line: m.line, events: field ? ['input', 'change'] : m.tag === 'input' ? ['change'] : ['click'], name: `${selector} ${m.tag}`, selector, tag: m.tag, ...('data-v' in m.attrs ? { effect: `${selector}[aria-pressed="true"]` } : EFFECTS[selector] ? { effect: EFFECTS[selector] } : 'data-mode' in m.attrs ? { effect: `${selector}[aria-current="true"]` } : {}) })
  }
  // The window itself: only macOS and Tauri can press these.
  const native = (file, rust, i, name) => entries.push({ file, line: rust.slice(0, i).split('\n').length, events: ['native'], name, native: true })
  for (const file of ['src-tauri/src/main.rs', 'src-tauri/src/zoom.rs']) {
    const rust = readFileSync(path.join(root, file), 'utf8')
    for (const m of rust.matchAll(/MenuItem::with_id\(app, "[\w-]+", "([^"]+)"/g)) native(file, rust, m.index, `Menu: ${m[1]}`)
    for (const [pattern, name] of [['WindowEvent::CloseRequested', 'Window close button'], ['RunEvent::Reopen', 'Dock icon']]) {
      const i = rust.indexOf(pattern)
      if (i >= 0) native(file, rust, i, name)
    }
  }
  const ids = new Map()
  for (const e of entries) {
    const base = `${e.file} ${e.name}`, n = ids.get(base) || 0
    ids.set(base, n + 1)
    e.id = n ? `${base} (${n + 1})` : base
  }
  return entries.map(e => ({ ...e }))
}

export function markdown(list, columns = {}) {
  const cell = s => String(s ?? '').replaceAll('|', '\\|').replaceAll('\n', ' ')
  const head = ['Control', 'Event', 'Code', ...Object.keys(columns)]
  return [head, head.map(() => '---'), ...list.map(e => [e.name, e.events.join('/'), `${e.file}:${e.line}`, ...Object.values(columns).map(f => f(e))])]
    .map(r => `| ${r.map(cell).join(' | ')} |`).join('\n') + '\n'
}

if (process.argv[1] === import.meta.filename) {
  const { values } = parseArgs({ options: { json: { type: 'string' }, table: { type: 'string' } } })
  const list = listControls()
  if (values.json) writeFileSync(values.json, JSON.stringify(list, null, 1) + '\n')
  if (values.table) writeFileSync(values.table, markdown(list))
  console.log(`${list.length} controls in the code`)
}
