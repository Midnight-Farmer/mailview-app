// Proof scripts must never start the real Google Chrome (each unclean start leaves a
// full Chrome copy in com.google.Chrome.code_sign_clone). They start the browser only
// through web/proof/chrome.mjs, which uses Chrome for Testing.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromePath } from '../web/proof/chrome.mjs'

const proof = path.join(path.dirname(fileURLToPath(import.meta.url)), '../web/proof')
const scripts = readdirSync(proof).filter(f => /\.m?js$/.test(f))

test('no proof script points at Google Chrome.app', () => {
  for (const f of scripts) {
    const src = readFileSync(path.join(proof, f), 'utf8')
    const code = f === 'chrome.mjs' ? src.replace(/const FORBIDDEN = .*\n/, '') : src
    assert.doesNotMatch(code, /Applications\/Google Chrome|Google Chrome\.app\/Contents/, `${f} names the real Google Chrome`)
  }
})

test('only chrome.mjs starts a browser', () => {
  for (const f of scripts) {
    if (f === 'chrome.mjs') continue
    const src = readFileSync(path.join(proof, f), 'utf8')
    assert.doesNotMatch(src, /--remote-debugging-port|--user-data-dir|--headless/, `${f} starts a browser itself; use launchChrome from chrome.mjs`)
  }
})

test('chromePath refuses Google Chrome.app in MAILVIEW_CHROME', () => {
  assert.throws(() => chromePath({ MAILVIEW_CHROME: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' }), /Google Chrome\.app/)
})

test('chromePath picks the newest Chrome for Testing from the Playwright cache', () => {
  const cache = mkdtempSync(path.join(os.tmpdir(), 'mv-pw-'))
  for (const v of ['1243', '1255']) {
    const dir = path.join(cache, `chromium-${v}`, 'chrome-linux64')
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, 'chrome'), '')
  }
  assert.equal(chromePath({}, cache), path.join(cache, 'chromium-1255', 'chrome-linux64', 'chrome'))
  assert.throws(() => chromePath({}, path.join(cache, 'none')), /No Chrome for Testing/)
})
