// One way for the proof scripts to start a headless browser, and to always stop it.
//
// Why: the scripts used to start the real Google Chrome. Each start that was not
// quit cleanly left a full copy of Chrome in /private/var/folders/.../X/
// com.google.Chrome.code_sign_clone (178 copies, 100+ GB on 2026-12-17), and some
// runs lived for days. Now:
//   - the browser is Chrome for Testing from Playwright's cache (or MAILVIEW_CHROME),
//     never the installed Google Chrome app;
//   - every browser and its profile sit in one temp folder per run, removed at the end;
//   - the browser is stopped on normal exit, on an error, on Ctrl-C / SIGTERM / SIGHUP,
//     and by a small watcher process if node itself is killed;
//   - a run has a time limit (MAILVIEW_PROOF_TIMEOUT_MIN, default 15 minutes).
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, rmSync, mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const FORBIDDEN = /Google Chrome\.app\//

// Finds the browser. Throws if it would be the real Google Chrome or none is installed.
export function chromePath(env = process.env, cache = playwrightCache(env)) {
  const pick = env.MAILVIEW_CHROME
  if (pick) {
    if (FORBIDDEN.test(pick)) throw new Error('MAILVIEW_CHROME points at Google Chrome.app. Use Chrome for Testing (npx playwright install chromium).')
    if (!existsSync(pick)) throw new Error(`MAILVIEW_CHROME not found: ${pick}`)
    return pick
  }
  const found = []
  for (const kind of ['chromium', 'chromium_headless_shell']) {
    let dirs = []
    try { dirs = readdirSync(cache).filter(d => d.startsWith(kind + '-') && /^\d+$/.test(d.slice(kind.length + 1))) } catch {}
    dirs.sort((a, b) => +b.slice(kind.length + 1) - +a.slice(kind.length + 1))
    for (const d of dirs) {
      for (const rel of [
        'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
        'chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
        'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
        'chrome-linux64/chrome',
        'chrome-linux/chrome',
        'chrome-headless-shell-mac-arm64/chrome-headless-shell',
        'chrome-headless-shell-mac-x64/chrome-headless-shell',
        'chrome-headless-shell-linux64/chrome-headless-shell',
      ]) found.push(path.join(cache, d, rel))
    }
  }
  const hit = found.find(p => existsSync(p) && !FORBIDDEN.test(p))
  if (!hit) throw new Error(`No Chrome for Testing in ${cache}. Run: npx playwright install chromium (or set MAILVIEW_CHROME).`)
  return hit
}

function playwrightCache(env) {
  if (env.PLAYWRIGHT_BROWSERS_PATH && env.PLAYWRIGHT_BROWSERS_PATH !== '0') return env.PLAYWRIGHT_BROWSERS_PATH
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library/Caches/ms-playwright')
  return path.join(env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'ms-playwright')
}

// --- one temp folder and one cleanup for the whole run ---
let root = null
const live = new Set() // { proc, kill() }
const children = new Set()
let armed = false

function runRoot() {
  if (!root) root = mkdtempSync(path.join(os.tmpdir(), 'mailview-proof-'))
  return root
}

function killAllNow() {
  for (const b of live) b.killNow()
  live.clear()
  for (const c of children) { try { c.kill('SIGKILL') } catch {} }
  children.clear()
  if (root) { try { rmSync(root, { recursive: true, force: true }) } catch {} ; root = null }
}

function arm() {
  if (armed) return
  armed = true
  process.on('exit', killAllNow)
  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
    process.on(sig, () => { console.error(`proof: ${sig}, stopping the browser`); killAllNow(); process.exit(code) })
  }
  process.on('uncaughtException', e => { console.error(e); killAllNow(); process.exit(1) })
  process.on('unhandledRejection', e => { console.error(e); killAllNow(); process.exit(1) })
  const min = Number(process.env.MAILVIEW_PROOF_TIMEOUT_MIN) || 15
  const t = setTimeout(() => { console.error(`proof: still running after ${min} min, stopping`); killAllNow(); process.exit(124) }, min * 60e3)
  t.unref()
}

export function timeoutSeconds() {
  return Math.round((Number(process.env.MAILVIEW_PROOF_TIMEOUT_MIN) || 15) * 60) + 30
}

// Also stop this child process (for example a helper server) when the run ends.
export function trackChild(proc) {
  arm()
  children.add(proc)
  proc.once('exit', () => children.delete(proc))
  return proc
}

// Starts a headless browser with a remote debugging port. Returns { proc, profile, close }.
// close() quits it, waits for it, and removes its profile. Safe to call twice.
export async function launchChrome({ debugPort, args = [] }) {
  arm()
  const bin = chromePath()
  const profile = mkdtempSync(path.join(runRoot(), 'profile-'))
  const proc = spawn(bin, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-features=MacAppCodeSignClone', '--disable-background-networking',
    ...args,
    `--user-data-dir=${profile}`, `--remote-debugging-port=${debugPort}`, 'about:blank',
  ], { stdio: 'ignore', detached: true })
  // Watcher: if node dies (even kill -9) or the time limit passes, stop the browser
  // group and remove its profile. It ends by itself when the browser ends.
  const guard = spawn('/bin/sh', ['-c', `
    n=0
    while kill -0 "$1" 2>/dev/null && kill -0 "$2" 2>/dev/null && [ "$n" -lt "$3" ]; do sleep 1; n=$((n+1)); done
    if kill -0 "$2" 2>/dev/null; then
      kill -TERM -"$2" 2>/dev/null; sleep 2; kill -KILL -"$2" 2>/dev/null
      [ "$n" -ge "$3" ] && kill -TERM "$1" 2>/dev/null
    fi
    rm -rf "$4"
  `, 'guard', String(process.pid), String(proc.pid), String(timeoutSeconds()), profile], { stdio: 'ignore', detached: true })
  guard.unref()
  let done = false
  const exited = new Promise(r => { if (proc.exitCode !== null || proc.signalCode) r(); else { proc.once('exit', r); proc.once('error', r) } })
  const entry = {
    proc,
    killNow() { try { process.kill(-proc.pid, 'SIGKILL') } catch {} ; try { rmSync(profile, { recursive: true, force: true }) } catch {} },
  }
  live.add(entry)
  proc.once('error', e => console.error(`proof: browser did not start: ${e.message}`))
  const close = async () => {
    if (done) return
    done = true
    try { process.kill(-proc.pid, 'SIGTERM') } catch {}
    const late = setTimeout(() => { try { process.kill(-proc.pid, 'SIGKILL') } catch {} }, 3000)
    await exited
    clearTimeout(late)
    live.delete(entry)
    rmSync(profile, { recursive: true, force: true })
  }
  return { proc, profile, close }
}
