import { createServer } from 'node:http'
import { readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.ttf': 'font/ttf', '.woff': 'font/woff', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.wasm': 'application/wasm', '.pdf': 'application/pdf',
}

export async function serve({ port = 8790, ui = path.resolve(import.meta.dirname, '../../ui') } = {}) {
  const root = await realpath(ui)
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    const stop = code => res.writeHead(code).end()
    if (req.headers.host !== `127.0.0.1:${server.address().port}`) return stop(403)
    if (!['GET', 'HEAD'].includes(req.method)) return stop(405)
    // Check the request target before URL parsing can remove dot segments.
    let pathname
    try { pathname = decodeURIComponent(req.url.split('?')[0]) } catch { return stop(400) }
    if (!pathname.startsWith('/') || /[\\\0]|\/\/|\/\.{1,2}(?:\/|$)/.test(pathname)) return stop(403)
    const query = new URL(req.url, 'http://127.0.0.1').searchParams
    if (pathname === '/') pathname = '/index.html'
    if (pathname === '/index.html' && query.get('fresh') === 'setup') pathname = '/setup.html'
    try {
      const file = pathname === '/remote.js' ? new URL('./mail.js', import.meta.url) : await realpath(root + pathname)
      if (typeof file === 'string' && !file.startsWith(root + path.sep)) return stop(403)
      let data = await readFile(file)
      if (pathname === '/setup.html') {
        // In production this is a separate Tauri entry point with no remote bridge.
        data = data.toString()
          .replace('</head>', '<script src="/remote.js"></script></head>')
          .replace(/<main\b[^>]*>/, '$&<p role="note">Demo only. Never enter real credentials.</p>')
      }
      if (pathname === '/setup.js') {
        // Keep the next page in the signed-out state without persisting anything.
        data = data.toString().replace(/location\.replace\(['"]index\.html['"]\)/,
          `location.replace('index.html?fresh=1&theme=' + document.documentElement.dataset.theme)`)
      }
      if (pathname === '/pair.html' || pathname === '/setup.html') {
        const theme = query.get('theme') === 'light' ? 'light' : 'night'
        data = data.toString().replace(/<html\b[^>]*>/, tag => tag.replace(/ data-theme="[^"]*"/, '').replace('<html', `<html data-theme="${theme}"`))
      }
      res.writeHead(200, { 'Content-Type': types[path.extname(pathname)] || 'application/octet-stream' }).end(data)
    } catch (error) {
      if (error.code === 'ENOENT' && pathname === '/favicon.ico') return stop(204)
      stop(['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code) ? 404 : 500)
    }
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(Number(port), '127.0.0.1', resolve)
  })
  const url = `http://127.0.0.1:${server.address().port}/`
  console.log(`Mailview demo: ${url}`)
  return { server, url }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { port: { type: 'string' }, ui: { type: 'string' } } })
  await serve(values)
}
